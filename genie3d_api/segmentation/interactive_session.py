"""
interactive_session.py — Genie3D Interactive Prompt & Semantic Region Segmentation Session.
Maintains cached SAM 2.1 image embeddings for sub-25ms interactive prompt decoding
(Photoshop Quick Selection / Magic Wand style semantic region snapping).
Includes High-Res Guided Filter edge refinement and multi-mask hierarchical selection.
"""

import io
import os
import sys
import time
import logging
from typing import Optional, Tuple, Dict, Any, List

import cv2
import numpy as np
from PIL import Image
import torch
import torch.nn.functional as F

from .postprocessing import clean_topology
from genie3d_api.device_utils import best_torch_device, empty_device_cache

logger = logging.getLogger("genie3d.interactive_session")

MODEL_ID = "facebook/sam2.1-hiera-tiny"
_root_dir = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
_cache_dir = os.path.join(_root_dir, "models", "sam2")
DEVICE = best_torch_device()


def fast_guided_filter(guide_gray: np.ndarray, src_mask: np.ndarray, r: int = 8, eps: float = 1e-2) -> np.ndarray:
    """
    Snaps coarse 256x256 upsampled SAM logits to high-resolution RGB color boundaries.
    Uses GPU guided filter on CUDA (~2ms) with CPU box filter fallback.
    """
    if DEVICE in ("cuda", "mps"):
        try:
            k = 2 * r + 1
            guide_t = torch.from_numpy(guide_gray).to(DEVICE).unsqueeze(0).unsqueeze(0).float() / 255.0
            src_t = torch.from_numpy(src_mask).to(DEVICE).unsqueeze(0).unsqueeze(0).float() / 255.0

            mean_I = F.avg_pool2d(guide_t, k, stride=1, padding=r)
            mean_p = F.avg_pool2d(src_t, k, stride=1, padding=r)
            mean_Ip = F.avg_pool2d(guide_t * src_t, k, stride=1, padding=r)
            cov_Ip = mean_Ip - mean_I * mean_p

            mean_II = F.avg_pool2d(guide_t * guide_t, k, stride=1, padding=r)
            var_I = mean_II - mean_I * mean_I

            a = cov_Ip / (var_I + eps)
            b = mean_p - a * mean_I

            mean_a = F.avg_pool2d(a, k, stride=1, padding=r)
            mean_b = F.avg_pool2d(b, k, stride=1, padding=r)

            q = mean_a * guide_t + mean_b
            res = (q.squeeze().clamp(0.0, 1.0).cpu().numpy() * 255.0).astype(np.uint8)
            return res
        except Exception as e:
            logger.debug(f"CUDA guided filter fallback: {e}")

    # CPU boxFilter fallback
    ksize = (2 * r + 1, 2 * r + 1)
    I = guide_gray.astype(np.float32) / 255.0
    p = src_mask.astype(np.float32) / 255.0

    mean_I = cv2.boxFilter(I, -1, ksize)
    mean_p = cv2.boxFilter(p, -1, ksize)
    mean_Ip = cv2.boxFilter(I * p, -1, ksize)
    cov_Ip = mean_Ip - mean_I * mean_p

    mean_II = cv2.boxFilter(I * I, -1, ksize)
    var_I = mean_II - mean_I * mean_I

    a = cov_Ip / (var_I + eps)
    b = mean_p - a * mean_I

    mean_a = cv2.boxFilter(a, -1, ksize)
    mean_b = cv2.boxFilter(b, -1, ksize)

    q = mean_a * I + mean_b
    return (np.clip(q, 0.0, 1.0) * 255.0).astype(np.uint8)


def refine_mask_edges(coarse_mask_uint8: np.ndarray, rgb_image: Image.Image) -> np.ndarray:
    """
    Snaps coarse 256x256 upsampled SAM logits to high-resolution RGB color boundaries.
    """
    np_img = np.array(rgb_image.convert("RGB"))
    guide_gray = cv2.cvtColor(np_img, cv2.COLOR_RGB2GRAY)

    # 1. High-frequency edge-guided filtering (radius=8, eps=1e-2 clings to contrast edges & silhouettes)
    refined = fast_guided_filter(guide_gray, coarse_mask_uint8, r=8, eps=1e-2)

    # 2. Crisp thresholding
    _, binary_mask = cv2.threshold(refined, 127, 255, cv2.THRESH_BINARY)

    # 3. Morphological close to eliminate tiny residual holes
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    binary_mask = cv2.morphologyEx(binary_mask, cv2.MORPH_CLOSE, kernel)

    return binary_mask


class InteractiveSessionManager:
    """
    Singleton manager that caches image embeddings and decodes interactive point/box prompts
    with sub-25ms responsiveness for the Smart Brush and interactive selection tools.
    """

    _instance = None

    def __new__(cls):
        if cls._instance is None:
            cls._instance = super(InteractiveSessionManager, cls).__new__(cls)
            cls._instance._initialized = False
        return cls._instance

    def __init__(self):
        if getattr(self, "_initialized", False):
            return
        self.model = None
        self.processor = None
        self.sessions: Dict[str, Dict[str, Any]] = {}
        self._initialized = True

    def _ensure_model_loaded(self) -> None:
        """Lazy-load the lightweight SAM 2.1 model and processor."""
        if self.model is not None and self.processor is not None:
            return

        try:
            from transformers import Sam2Model, Sam2Processor

            logger.info(f"Loading SAM 2.1 interactive model ({MODEL_ID}) on {DEVICE}...")
            self.processor = Sam2Processor.from_pretrained(MODEL_ID, cache_dir=_cache_dir)
            model = Sam2Model.from_pretrained(MODEL_ID, cache_dir=_cache_dir).to(DEVICE)
            if DEVICE == "cuda":
                # Half precision for ~150 MB footprint and faster inference
                model = model.half()
            model.eval()
            self.model = model
            logger.info("SAM 2.1 interactive model loaded successfully.")
        except Exception as e:
            logger.error(f"Failed to load SAM 2.1 model: {e}")
            raise

    def set_image(self, image_bytes: bytes, session_id: str = "default") -> Dict[str, Any]:
        """
        Precompute and cache image embeddings for a new image.
        Takes ~150-250ms once on image load; all subsequent prompt strokes take <25ms.
        """
        self._ensure_model_loaded()
        image = Image.open(io.BytesIO(image_bytes)).convert("RGB")
        w, h = image.size

        logger.info(f"Computing SAM 2.1 image embeddings for session '{session_id}' ({w}x{h})...")
        t0 = time.time()

        inputs = self.processor(images=image, return_tensors="pt").to(self.model.device)
        if DEVICE == "cuda":
            inputs = {k: v.half() if torch.is_floating_point(v) else v for k, v in inputs.items()}

        with torch.no_grad():
            embeddings = self.model.get_image_embeddings(inputs["pixel_values"])

        elapsed_ms = (time.time() - t0) * 1000
        logger.info(f"Image embeddings cached in {elapsed_ms:.1f} ms.")

        self.sessions[session_id] = {
            "image": image,
            "embeddings": embeddings,
            "width": w,
            "height": h,
            "created_at": time.time(),
        }

        return {
            "session_id": session_id,
            "width": w,
            "height": h,
            "embedding_time_ms": round(elapsed_ms, 2),
        }

    def has_session(self, session_id: str = "default") -> bool:
        return session_id in self.sessions

    def decode_prompt(
        self,
        points: List[List[float]],
        labels: Optional[List[int]] = None,
        bbox: Optional[List[float]] = None,
        session_id: str = "default",
        mode: str = "add",
        max_hole_area: float = 25000.0,
    ) -> Tuple[bytes, Dict[str, Any]]:
        """
        Decode interactive point/box prompts against the cached image embedding.

        Parameters
        ----------
        points : List[List[float]]
            Sampled stroke coordinates [[x, y], ...].
        labels : Optional[List[int]]
            Prompt labels.
        bbox : Optional[List[float]]
            [min_x, min_y, max_x, max_y] bounding box of the stroke.
        session_id : str
            Active session key.
        mode : str
            "add" or "subtract".
        max_hole_area : float
            Maximum enclosed area for morphological cavity auto-filling.

        Returns
        -------
        mask_png_bytes : bytes
            Binary mask PNG (single-channel 8-bit, 255=selected region).
        bbox_dict : Dict[str, Any]
            Bounding box metadata of the selected region.
        """
        if not self.has_session(session_id):
            raise ValueError(f"No active session for '{session_id}'. Call set_image() first.")

        session = self.sessions[session_id]
        image: Image.Image = session["image"]
        embeddings = session["embeddings"]
        width: int = session["width"]
        height: int = session["height"]

        if not points and not bbox:
            empty_mask = np.zeros((height, width), dtype=np.uint8)
            return self._encode_mask(empty_mask, width, height)

        t0 = time.time()

        # Inverted target segmentation:
        # SAM cannot segment unconditioned negative points (label: 0).
        # For BOTH Add and Subtract, pass stroke points as POSITIVE (label: 1).
        # When subtracting, SAM segments the unwanted feature (ear tip, table shadow, background bleed),
        # which the client then subtracts from the canvas selection mask via destination-out.
        formatted_points = [[[list(pt) for pt in points]]] if points else None
        formatted_labels = [[[1 for _ in points]]] if points else None

        # Format box with 15% contextual margin:
        formatted_box = None
        bbox_area_ratio = 0.0
        bw, bh = 0.0, 0.0
        if bbox is not None and len(bbox) == 4:
            x1, y1, x2, y2 = bbox
            bw = x2 - x1
            bh = y2 - y1
            if bw > 2 and bh > 2:
                # 15% contextual padding
                pad_x = bw * 0.15
                pad_y = bh * 0.15
                px1 = max(0.0, float(x1 - pad_x))
                py1 = max(0.0, float(y1 - pad_y))
                px2 = min(float(width), float(x2 + pad_x))
                py2 = min(float(height), float(y2 + pad_y))
                formatted_box = [[[px1, py1, px2, py2]]]
                bbox_area_ratio = ((px2 - px1) * (py2 - py1)) / max(1.0, float(width * height))

        p_kwargs = {"images": image, "return_tensors": "pt"}
        if formatted_points is not None:
            p_kwargs["input_points"] = formatted_points
            p_kwargs["input_labels"] = formatted_labels
        if formatted_box is not None:
            p_kwargs["input_boxes"] = formatted_box

        prompt_inputs = self.processor(**p_kwargs).to(self.model.device)
        if DEVICE == "cuda":
            prompt_inputs = {
                k: v.half() if torch.is_floating_point(v) else v
                for k, v in prompt_inputs.items()
            }

        # Query SAM 2.1 decoder with cached image embeddings and multimask_output=True
        with torch.no_grad():
            outputs = self.model(
                image_embeddings=embeddings,
                input_points=prompt_inputs.get("input_points"),
                input_labels=prompt_inputs.get("input_labels"),
                input_boxes=prompt_inputs.get("input_boxes"),
                multimask_output=True,
            )

        masks = self.processor.post_process_masks(
            outputs.pred_masks.cpu(),
            prompt_inputs["original_sizes"].cpu(),
            binarize=True,
        )

        candidate_masks = masks[0][0]  # Shape: (3, H, W)
        iou_scores = outputs.iou_scores[0, 0].cpu().numpy()

        # Multi-mask hierarchical selection (sub-part=0, part=1, whole=2)
        if candidate_masks.shape[0] == 3:
            score_0, score_1, score_2 = float(iou_scores[0]), float(iou_scores[1]), float(iou_scores[2])
            area_0 = float(torch.sum(candidate_masks[0]))
            area_1 = float(torch.sum(candidate_masks[1]))
            area_2 = float(torch.sum(candidate_masks[2]))
            total_px = float(width * height)

            # Macro stroke: covers >2.5% of canvas area or bounding box >= 35px
            is_macro = bbox_area_ratio > 0.025 or (formatted_box is not None and (bw >= 35 or bh >= 35))

            if is_macro:
                # Prefer whole (2) or part (1) to capture complete semantic entity (e.g. Bugs' head or ear)
                # Avoid whole if it exploded to background (>85% of image)
                if score_2 >= 0.50 and (area_2 / total_px) < 0.85 and area_2 > area_1:
                    chosen_idx = 2
                elif score_1 >= 0.35 and (area_1 / total_px) < 0.85:
                    chosen_idx = 1
                elif score_2 >= 0.35 and (area_2 / total_px) < 0.85:
                    chosen_idx = 2
                else:
                    chosen_idx = int(np.argmax(iou_scores))
            else:
                # Pinpoint click or tiny micro-stroke: trust SAM's top IoU score
                chosen_idx = int(np.argmax(iou_scores))

            raw_mask = candidate_masks[chosen_idx].numpy().astype(np.uint8) * 255
        else:
            raw_mask = candidate_masks[0].numpy().astype(np.uint8) * 255

        # Resize if dimensions differ from original
        if raw_mask.shape != (height, width):
            raw_mask = cv2.resize(raw_mask, (width, height), interpolation=cv2.INTER_NEAREST)

        # ── High-Res Edge Snapping via Guided Filter ─────────────────
        # Snaps coarse 256x256 upsampled logits cleanly against actual RGB pixel edges
        snapped_mask = refine_mask_edges(raw_mask, image)

        # ── Cavity Auto-Filling ─────────────────────────────────────
        # Eliminate interior speckles & holes smaller than max_hole_area
        cleaned_mask = clean_topology(
            snapped_mask,
            fill_holes=True,
            max_hole_area=max_hole_area,
            min_island_area=50,
        )

        decode_ms = (time.time() - t0) * 1000
        logger.debug(f"Interactive prompt decoded and cleaned in {decode_ms:.1f} ms.")

        return self._encode_mask(cleaned_mask, width, height)

    def _encode_mask(self, mask_np: np.ndarray, width: int, height: int) -> Tuple[bytes, Dict[str, Any]]:
        """Encodes uint8 mask array to PNG bytes and computes bounding box."""
        # Find bounding box
        rows = np.any(mask_np > 0, axis=1)
        cols = np.any(mask_np > 0, axis=0)
        if np.any(rows) and np.any(cols):
            ymin, ymax = np.where(rows)[0][[0, -1]]
            xmin, xmax = np.where(cols)[0][[0, -1]]
            bbox = {
                "x": int(xmin),
                "y": int(ymin),
                "w": int(xmax - xmin + 1),
                "h": int(ymax - ymin + 1),
                "imgW": width,
                "imgH": height,
            }
        else:
            bbox = {"x": 0, "y": 0, "w": 0, "h": 0, "imgW": width, "imgH": height}

        mask_img = Image.fromarray(mask_np, mode="L")
        buf = io.BytesIO()
        mask_img.save(buf, format="PNG")
        return buf.getvalue(), bbox

    def clear_session(self, session_id: str = "default") -> None:
        if session_id in self.sessions:
            del self.sessions[session_id]
            empty_device_cache()

    def unload_model(self) -> None:
        """Completely purges the SAM 2.1 model and cached embeddings from GPU VRAM."""
        self.sessions.clear()
        if self.model is not None:
            try:
                self.model.cpu()
            except Exception:
                pass
            del self.model
            self.model = None
        if self.processor is not None:
            del self.processor
            self.processor = None
        if DEVICE in ("cuda", "mps"):
            import gc
            gc.collect()
            empty_device_cache()
        logger.info("SAM 2.1 interactive session completely unloaded from VRAM.")


# Module-level singleton instance
interactive_session_manager = InteractiveSessionManager()

