"""
tiered_pipeline.py — Asynchronous Tiered Auto-Selection & Ingestion Pipeline for Genie3D.

Progressive 4-Tier Architecture:
  Tier 0: Direct Pixel Heuristics (<5 ms, 0 MB VRAM)
          Canvas Alpha Scan & 4-Corner Studio Color-Delta -> Immediate Frame 1 BBox.
  Tier 1: Fast Salient Proposal (20-40 ms, Low VRAM)
          Bilinear Downsample (256x256) -> MobileSAM / RMBG-1.4
          Center-weighted objectness ranking: Score = AreaRatio * (1 - Dist / MaxDist)
  Tier 2: Production Segmenter (150-250 ms)
          Padded Crop (Tier 1 BBox + 10% Margin) -> BiRefNet General
          Sub-pixel edge resolution & plinth preservation.
  Tier 3: Automated Error Recovery & Quality Gate
          - Plinth Clipping Guard: Bottom border contact -> +20% downward expansion & re-run.
          - Topological Discontinuity: Disconnected islands -> Hybrid SAM 2.1 Refiner pass.
          - Low-Contrast Fusion: Low edge gradient -> Depth Anything v2 depth cut.
"""

import gc
import io
import math
import time
from typing import Dict, List, Optional, Tuple, Any
import cv2
import numpy as np
from PIL import Image
import torch

from .engine_registry import get_engine, get_hardware_profile
from .postprocessing import clean_topology, smooth_contours


def release_gpu_memory():
    """Immediately releases intermediate PyTorch tensor allocations from VRAM."""
    gc.collect()
    if torch.cuda.is_available():
        try:
            torch.cuda.empty_cache()
            torch.cuda.ipc_collect()
        except Exception:
            pass


# ── Tier 0: Direct Pixel Heuristics ──────────────────────────────────────────

def compute_tier0_heuristics(image: Image.Image) -> Dict[str, Any]:
    """
    Tier 0 Direct Pixel Heuristics (0 MB VRAM, <5 ms):
    1. Alpha Detection: Checks if transparent pixels exist. If so, computes tight non-zero alpha bbox + 5% padding.
    2. Studio Color-Delta: Checks 4 corner pixels in CIE-LAB color space. If delta_E < 5, floods studio backdrop.
    3. Fallback: Center-focused 80% box.
    """
    t_start = time.perf_counter()
    w, h = image.size
    np_img = np.array(image)

    # 1. Alpha channel detection
    if np_img.ndim == 3 and np_img.shape[2] == 4:
        alpha = np_img[:, :, 3]
        # Check if true transparency exists
        if np.any(alpha < 250) and np.any(alpha > 15):
            non_zero_pts = np.argwhere(alpha > 15)
            if len(non_zero_pts) > 0:
                min_y, min_x = non_zero_pts.min(axis=0)
                max_y, max_x = non_zero_pts.max(axis=0)

                bw = max_x - min_x
                bh = max_y - min_y
                pad_x = max(4, int(bw * 0.05))
                pad_y = max(4, int(bh * 0.05))

                x1 = max(0, int(min_x - pad_x))
                y1 = max(0, int(min_y - pad_y))
                x2 = min(w, int(max_x + pad_x))
                y2 = min(h, int(max_y + pad_y))

                elapsed = (time.perf_counter() - t_start) * 1000.0
                return {
                    "method": "alpha_scan",
                    "bbox": [x1, y1, x2, y2],
                    "elapsed_ms": round(elapsed, 2),
                    "confidence": 0.98,
                }

    # 2. Studio Color-Delta (4 Outer Corners)
    rgb = image.convert("RGB")
    rgb_np = np.array(rgb)

    # Sample 4 corners (5x5 neighborhood to resist corner noise)
    c_tl = rgb_np[0:5, 0:5].reshape(-1, 3).mean(axis=0)
    c_tr = rgb_np[0:5, -5:].reshape(-1, 3).mean(axis=0)
    c_bl = rgb_np[-5:, 0:5].reshape(-1, 3).mean(axis=0)
    c_br = rgb_np[-5:, -5:].reshape(-1, 3).mean(axis=0)
    corners = np.array([c_tl, c_tr, c_bl, c_br], dtype=np.uint8)

    # Convert corners to LAB for perceptual Delta E
    corners_lab = cv2.cvtColor(corners.reshape(1, 4, 3), cv2.COLOR_RGB2LAB).reshape(4, 3).astype(np.float32)

    # Calculate pairwise distances across all 4 corners
    max_delta_e = 0.0
    for i in range(4):
        for j in range(i + 1, 4):
            dist = np.linalg.norm(corners_lab[i] - corners_lab[j])
            if dist > max_delta_e:
                max_delta_e = dist

    # If all 4 corners match within studio backdrop tolerance (Delta E < 6.0)
    if max_delta_e < 6.0:
        bg_lab = np.median(corners_lab, axis=0)
        # Downsample slightly for sub-millisecond edge scan
        scale = min(256 / max(w, h), 1.0)
        sw, sh = max(1, int(w * scale)), max(1, int(h * scale))
        small_rgb = cv2.resize(rgb_np, (sw, sh), interpolation=cv2.INTER_LINEAR)
        small_lab = cv2.cvtColor(small_rgb, cv2.COLOR_RGB2LAB).astype(np.float32)

        diff = np.linalg.norm(small_lab - bg_lab, axis=2)
        fg_mask = (diff > 12.0).astype(np.uint8)

        if np.any(fg_mask > 0):
            pts = np.argwhere(fg_mask > 0)
            min_y, min_x = pts.min(axis=0)
            max_y, max_x = pts.max(axis=0)

            # Map back to full dimensions
            inv = 1.0 / scale
            fx1, fy1 = min_x * inv, min_y * inv
            fx2, fy2 = max_x * inv, max_y * inv
            bw, bh = fx2 - fx1, fy2 - fy1
            pad_x = max(6, int(bw * 0.05))
            pad_y = max(6, int(bh * 0.05))

            x1 = max(0, int(fx1 - pad_x))
            y1 = max(0, int(fy1 - pad_y))
            x2 = min(w, int(fx2 + pad_x))
            y2 = min(h, int(fy2 + pad_y))

            elapsed = (time.perf_counter() - t_start) * 1000.0
            return {
                "method": "studio_color_delta",
                "bbox": [x1, y1, x2, y2],
                "delta_e": round(float(max_delta_e), 2),
                "elapsed_ms": round(elapsed, 2),
                "confidence": 0.90,
            }

    # 3. Default Center-weighted 80% Proposal
    x1 = int(w * 0.10)
    y1 = int(h * 0.10)
    x2 = int(w * 0.90)
    y2 = int(h * 0.90)
    elapsed = (time.perf_counter() - t_start) * 1000.0
    return {
        "method": "center_default",
        "bbox": [x1, y1, x2, y2],
        "elapsed_ms": round(elapsed, 2),
        "confidence": 0.50,
    }


# ── Tier 1: Fast Salient Proposal ────────────────────────────────────────────

def run_tier1_proposal(
    image: Image.Image,
    target_size: int = 256,
    engine_preference: str = "rmbg_standard",
) -> Dict[str, Any]:
    """
    Tier 1 Fast Salient Proposal (20-40 ms, Low VRAM):
    1. Bilinear downsampling to proxy buffer (256x256 to 384x384).
    2. Runs fast proposal via RMBG-1.4 or MobileSAM.
    3. Evaluates connected candidate components with composite ranking score:
         Score = AreaRatio * (1 - Dist(Center_box, Center_img) / MaxDist)
    4. Snaps to primary object bounding box and generates coarse preview mask.
    5. Cleanly releases intermediate tensors.
    """
    t_start = time.perf_counter()
    w_orig, h_orig = image.size

    # Fast downscaled proxy buffer
    scale = min(target_size / max(w_orig, h_orig), 1.0)
    sw, sh = max(32, int(w_orig * scale)), max(32, int(h_orig * scale))
    small_img = image.resize((sw, sh), Image.Resampling.BILINEAR)

    # Execute lightweight engine
    raw_mask: Optional[np.ndarray] = None
    engine_used = engine_preference

    try:
        engine = get_engine(engine_preference)
        raw_mask = engine.predict_mask(small_img)
    except Exception as e:
        # Fallback to studio color delta
        print(f"[Tier1] Engine {engine_preference} error: {e}. Falling back to studio delta.", flush=True)
        fallback = get_engine("studio_delta")
        raw_mask = fallback.predict_mask(small_img)
        engine_used = "studio_delta"

    if raw_mask is None or raw_mask.shape != (sh, sw):
        raw_mask = np.zeros((sh, sw), dtype=np.uint8)

    # Center-weighted objectness ranking
    bin_mask = (raw_mask > 80).astype(np.uint8)
    num_labels, labels, stats, centroids = cv2.connectedComponentsWithStats(bin_mask, connectivity=8)

    img_cx = sw / 2.0
    img_cy = sh / 2.0
    max_dist = math.sqrt((img_cx) ** 2 + (img_cy) ** 2)
    total_area = float(sw * sh)

    best_score = -1.0
    best_candidate_box = [0, 0, sw, sh]
    candidates_found = 0

    for i in range(1, num_labels):
        cand_area = float(stats[i, cv2.CC_STAT_AREA])
        if cand_area < 25:  # Ignore microscopic noise
            continue

        candidates_found += 1
        area_ratio = cand_area / total_area

        cx, cy = centroids[i]
        dist_to_center = math.sqrt((cx - img_cx) ** 2 + (cy - img_cy) ** 2)
        dist_factor = max(0.0, 1.0 - (dist_to_center / max_dist))

        # Composite score
        score = area_ratio * dist_factor

        if score > best_score:
            best_score = score
            bx = stats[i, cv2.CC_STAT_LEFT]
            by = stats[i, cv2.CC_STAT_TOP]
            bw = stats[i, cv2.CC_STAT_WIDTH]
            bh = stats[i, cv2.CC_STAT_HEIGHT]
            best_candidate_box = [bx, by, bx + bw, by + bh]

    # If no candidate passed, use union of all foreground pixels
    if candidates_found == 0 or best_score < 0:
        pts = np.argwhere(bin_mask > 0)
        if len(pts) > 0:
            min_y, min_x = pts.min(axis=0)
            max_y, max_x = pts.max(axis=0)
            best_candidate_box = [int(min_x), int(min_y), int(max_x), int(max_y)]
            best_score = 0.5
        else:
            best_candidate_box = [int(sw * 0.1), int(sh * 0.1), int(sw * 0.9), int(sh * 0.9)]
            best_score = 0.2

    # Map candidate box back to original native dimensions
    inv_scale = 1.0 / scale
    x1 = max(0, int(round(best_candidate_box[0] * inv_scale)))
    y1 = max(0, int(round(best_candidate_box[1] * inv_scale)))
    x2 = min(w_orig, int(round(best_candidate_box[2] * inv_scale)))
    y2 = min(h_orig, int(round(best_candidate_box[3] * inv_scale)))

    # Ensure valid bounding box
    if x2 <= x1 + 10:
        x1, x2 = max(0, x1 - 20), min(w_orig, x2 + 20)
    if y2 <= y1 + 10:
        y1, y2 = max(0, y1 - 20), min(h_orig, y2 + 20)

    # Create coarse preview mask (silhouette preview)
    # Upscale proxy mask back to native size for immediate UI overlay
    preview_mask = cv2.resize(raw_mask, (w_orig, h_orig), interpolation=cv2.INTER_LINEAR)
    preview_rgba = Image.new("RGBA", (w_orig, h_orig), (0, 0, 0, 0))
    # Fill with subject RGB where mask is non-zero
    input_rgb = image.convert("RGB")
    r, g, b = input_rgb.split()
    preview_rgba = Image.merge("RGBA", (r, g, b, Image.fromarray(preview_mask, mode="L")))

    buf = io.BytesIO()
    preview_rgba.save(buf, format="PNG")
    preview_b64 = buf.getvalue()

    # Memory discipline: release intermediate tensors
    release_gpu_memory()

    elapsed = (time.perf_counter() - t_start) * 1000.0
    import base64
    return {
        "tier": 1,
        "bbox": [x1, y1, x2, y2],
        "score": round(best_score, 4),
        "candidates_count": candidates_found,
        "engine_used": engine_used,
        "elapsed_ms": round(elapsed, 2),
        "rgba_b64": base64.b64encode(preview_b64).decode(),
    }


# ── Tier 2 & Tier 3: Production Segmenter & Quality Gate ──────────────────────

def run_tier2_and_3(
    image: Image.Image,
    tier1_bbox: List[int],
    target_engine: str = "birefnet_general",
    context_margin: float = 0.10,
    fill_cavities: bool = True,
    max_hole_area: float = 50000.0,
    min_island_area: int = 2000,
    strip_shadows: bool = True,
    smooth_boundaries: bool = True,
) -> Dict[str, Any]:
    """
    Tier 2: Production Segmenter (BiRefNet General - Default)
      - Padded Crop: Tier 1 BBox + 10% contextual padding.
      - Never passes uncropped 4K textures directly to neural model.
      - Preserves mechanical edges, fine silhouettes, plinths, and pedestals.

    Tier 3: Dynamic Fallback & Quality Gate
      - Plinth Clipping Guard: Bottom border contact -> expand lower padding +20% & re-run.
      - Topological Discontinuity: Disconnected islands -> Hybrid SAM 2.1 Refiner pass.
      - Low-Contrast Fusion: Low edge contrast -> Depth Anything v2 depth cut.
    """
    t_start = time.perf_counter()
    w_orig, h_orig = image.size
    x1, y1, x2, y2 = tier1_bbox

    # Quality Gate flags
    quality_gates = {
        "plinth_expanded": False,
        "topological_refiner_used": False,
        "depth_cut_applied": False,
        "initial_crop": [x1, y1, x2, y2],
    }

    # Apply 10% contextual padding
    bw = x2 - x1
    bh = y2 - y1
    pad_x = int(bw * context_margin)
    pad_y = int(bh * context_margin)

    crop_x1 = max(0, x1 - pad_x)
    crop_y1 = max(0, y1 - pad_y)
    crop_x2 = min(w_orig, x2 + pad_x)
    crop_y2 = min(h_orig, y2 + pad_y)

    def _execute_crop_pass(cx1: int, cy1: int, cx2: int, cy2: int, engine_id: str) -> Tuple[np.ndarray, Image.Image]:
        crop_w = max(16, cx2 - cx1)
        crop_h = max(16, cy2 - cy1)
        crop_img = image.crop((cx1, cy1, cx2, cy2))

        engine = get_engine(engine_id)
        raw_crop_mask = engine.predict_mask(crop_img)

        # Release temporary crop tensors
        release_gpu_memory()

        if raw_crop_mask.shape != (crop_h, crop_w):
            raw_crop_mask = cv2.resize(raw_crop_mask, (crop_w, crop_h), interpolation=cv2.INTER_NEAREST)

        return raw_crop_mask, crop_img

    # ── 1. Initial Tier 2 Crop Pass ──────────────────────────────────────────
    crop_mask, crop_img = _execute_crop_pass(crop_x1, crop_y1, crop_x2, crop_y2, target_engine)

    # ── 2. Tier 3: Plinth Clipping Guard ────────────────────────────────────
    # Check if foreground pixels contact the lower boundary of the crop
    crop_h = crop_mask.shape[0]
    # Check bottom 3 rows of the crop
    bottom_contact = np.any(crop_mask[max(0, crop_h - 3):, :] > 100)

    # If the bottom edge was contacted AND there is room below in original image
    if bottom_contact and crop_y2 < h_orig:
        add_down_pad = int(bh * 0.20)  # +20% downward expansion
        new_crop_y2 = min(h_orig, crop_y2 + add_down_pad)
        if new_crop_y2 > crop_y2:
            crop_y2 = new_crop_y2
            crop_mask, crop_img = _execute_crop_pass(crop_x1, crop_y1, crop_x2, crop_y2, target_engine)
            quality_gates["plinth_expanded"] = True
            quality_gates["expanded_bottom_px"] = add_down_pad

    # ── 3. Tier 3: Topological Discontinuity Check ──────────────────────────
    # Check for excessive fragmentation (multiple disconnected high-frequency islands)
    bin_m = (crop_mask > 120).astype(np.uint8)
    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(bin_m, connectivity=8)
    # If there are more than 4 disconnected components with significant area (> 200px each)
    significant_components = sum(1 for i in range(1, num_labels) if stats[i, cv2.CC_STAT_AREA] > 200)

    if significant_components >= 4:
        try:
            # Dispatch Hybrid SAM 2.1 Refiner to unify connected components
            from .engines.grounded_sam import GroundedSAM2Engine
            refiner = GroundedSAM2Engine()
            refined_mask = refiner.predict_mask(crop_img)
            # Merge refined mask with crop mask
            crop_mask = np.maximum(crop_mask, refined_mask)
            quality_gates["topological_refiner_used"] = True
            release_gpu_memory()
        except Exception as e:
            print(f"[Tier3] Refiner pass notice: {e}")

    # ── 4. Tier 3: Low-Contrast Fusion (Depth-Guided Cut) ───────────────────
    # Compute boundary gradient to check subject-to-ground contrast
    try:
        crop_gray = cv2.cvtColor(np.array(crop_img.convert("RGB")), cv2.COLOR_RGB2GRAY)
        # Dilate and erode mask to get 4px boundary band
        kernel_boundary = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        dilated = cv2.dilate(bin_m, kernel_boundary)
        eroded = cv2.erode(bin_m, kernel_boundary)
        boundary_band = cv2.subtract(dilated, eroded)

        if np.any(boundary_band > 0):
            sobel_x = cv2.Sobel(crop_gray, cv2.CV_32F, 1, 0, ksize=3)
            sobel_y = cv2.Sobel(crop_gray, cv2.CV_32F, 0, 1, ksize=3)
            grad_mag = np.sqrt(sobel_x ** 2 + sobel_y ** 2)
            mean_boundary_contrast = float(np.mean(grad_mag[boundary_band > 0]))

            # If edge contrast is extremely low (boundary blends completely into backdrop, e.g. < 8.0)
            if mean_boundary_contrast < 8.0:
                depth_engine = get_engine("depth_guided")
                depth_mask = depth_engine.predict_mask(crop_img)
                # Blend with depth disparity
                crop_mask = np.where(crop_mask > 80, crop_mask, depth_mask)
                quality_gates["depth_cut_applied"] = True
                release_gpu_memory()
    except Exception as e:
        print(f"[Tier3] Low contrast check notice: {e}")

    # ── 5. Postprocessing: Cavity Filling & Plinth Edge Smoothing ───────────
    clean_crop_mask = clean_topology(
        crop_mask,
        fill_holes=fill_cavities,
        max_hole_area=max_hole_area,
        min_island_area=min_island_area,
    )

    if smooth_boundaries:
        clean_crop_mask = smooth_contours(clean_crop_mask, open_ksize=5, blur_ksize=3)

    # ── 6. Composite Cropped Mask Back to Native Canvas Dimensions ───────────
    full_mask = np.zeros((h_orig, w_orig), dtype=np.uint8)
    full_mask[crop_y1:crop_y2, crop_x1:crop_x2] = clean_crop_mask

    # Apply to pristine original RGB
    input_rgba = image.convert("RGBA")
    r, g, b, _ = input_rgba.split()
    output_img = Image.merge("RGBA", (r, g, b, Image.fromarray(full_mask, mode="L")))

    # Calculate tight resulting bbox
    final_bbox_raw = output_img.split()[3].getbbox()
    if final_bbox_raw:
        fx1, fy1, fx2, fy2 = final_bbox_raw
        final_bbox = {
            "x": fx1,
            "y": fy1,
            "w": fx2 - fx1,
            "h": fy2 - fy1,
            "imgW": w_orig,
            "imgH": h_orig,
        }
    else:
        final_bbox = {
            "x": crop_x1,
            "y": crop_y1,
            "w": crop_x2 - crop_x1,
            "h": crop_y2 - crop_y1,
            "imgW": w_orig,
            "imgH": h_orig,
        }

    buf = io.BytesIO()
    output_img.save(buf, format="PNG")
    rgba_b64 = buf.getvalue()

    # Final memory release
    release_gpu_memory()

    elapsed = (time.perf_counter() - t_start) * 1000.0
    import base64
    return {
        "tier": 2,
        "engine_used": target_engine,
        "bbox": final_bbox,
        "quality_gates": quality_gates,
        "elapsed_ms": round(elapsed, 2),
        "rgba_b64": base64.b64encode(rgba_b64).decode(),
    }
