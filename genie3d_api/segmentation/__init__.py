"""
genie3d_api.segmentation — Modular multi-engine segmentation subsystem for Genie3D.
Exposes engine registry, hardware detection, topology postprocessing, and VRAM management.
Also maintains 100% backward-compatible wrappers for remove_background, regularize_mask, and apply_manual_mask.
"""

import io
import cv2
import numpy as np
from PIL import Image, ImageOps

from .engine_registry import (
    segment_image,
    get_engine,
    unload_active_engine,
    purge_all_segmentation_vram,
    list_engines,
    get_hardware_profile,
    ENGINE_CATALOG,
)
from .postprocessing import clean_topology, smooth_contours
from .base_engine import BaseSegmentationEngine
from .lasso_segmentation import segment_with_lasso
from .interactive_session import interactive_session_manager
from .tiered_pipeline import (
    compute_tier0_heuristics,
    run_tier1_proposal,
    run_tier2_and_3,
    release_gpu_memory,
)


def regularize_mask(alpha_array: np.ndarray, min_alpha: int = 40, max_hole_area: float = 50000.0) -> np.ndarray:
    """
    Regularizes an alpha matte for solid 3D asset generation:
    1. Binarizes alpha with cutoff threshold to strip ambient contact shadows and table smudges.
    2. Fills all internal cavities / holes (e.g. porcelain specular glares, inner ears, flower petal voids)
       whose area is under max_hole_area using topological contour hierarchy (cv2.RETR_CCOMP).
    3. Cleans contact shadow flares and tiny floating specks using morphological opening.
    4. Smooths outer boundaries slightly (3x3 Gaussian blur) to prevent jagged pixel staircase edges.
    """
    bin_mask = (alpha_array > min_alpha).astype(np.uint8) * 255

    cleaned = clean_topology(
        bin_mask,
        fill_holes=True,
        max_hole_area=max_hole_area,
        min_island_area=500,
    )
    return smooth_contours(cleaned, open_ksize=5, blur_ksize=3)


def remove_background(
    image_bytes: bytes,
    engine_id: str = "birefnet_general",
    extraction_mode: str = "whole-object",
    fill_cavities: bool = True,
    strip_shadows: bool = True,
    smooth_boundaries: bool = True,
    min_island_area: int = 2000,
    max_hole_area: float = 50000.0,
    **kwargs,
) -> tuple[bytes, dict]:
    """
    Segment the main subject from an image using the selected engine
    with cavity/glare recovery, plinth preservation, and contact shadow suppression.

    Returns
    -------
    rgba_bytes : bytes
        PNG bytes of the subject with transparent background.
    bbox : dict
        {"x": int, "y": int, "w": int, "h": int, "imgW": int, "imgH": int}
    """
    with Image.open(io.BytesIO(image_bytes)) as opened:
        input_img = ImageOps.exif_transpose(opened).convert("RGB")
    output_img, bbox = segment_image(
        input_img,
        engine_id=engine_id,
        extraction_mode=extraction_mode,
        fill_cavities=fill_cavities,
        max_hole_area=max_hole_area,
        min_island_area=min_island_area,
        strip_shadows=strip_shadows,
        smooth_boundaries=smooth_boundaries,
        **kwargs,
    )
    buf = io.BytesIO()
    output_img.save(buf, format="PNG")
    return buf.getvalue(), bbox


def apply_manual_mask(image_bytes: bytes, mask_png_bytes: bytes) -> tuple[bytes, dict]:
    """
    Apply a user-drawn binary mask (white = keep, black = remove) to the image.
    Used when the user switches to the Manual Brush tool.
    """
    with Image.open(io.BytesIO(image_bytes)) as opened:
        input_img = ImageOps.exif_transpose(opened).convert("RGBA")
    mask_img = Image.open(io.BytesIO(mask_png_bytes)).convert("L")

    # Resize mask to match image if needed
    if mask_img.size != input_img.size:
        mask_img = mask_img.resize(input_img.size, Image.LANCZOS)

    # Apply mask as alpha channel
    r, g, b, _ = input_img.split()
    output_img = Image.merge("RGBA", (r, g, b, mask_img))

    alpha = mask_img
    bbox_raw = alpha.getbbox()
    if bbox_raw:
        x, y, right, bottom = bbox_raw
        bbox = {
            "x": x,
            "y": y,
            "w": right - x,
            "h": bottom - y,
            "imgW": output_img.width,
            "imgH": output_img.height,
        }
    else:
        bbox = {
            "x": 0,
            "y": 0,
            "w": output_img.width,
            "h": output_img.height,
            "imgW": output_img.width,
            "imgH": output_img.height,
        }

    buf = io.BytesIO()
    output_img.save(buf, format="PNG")
    return buf.getvalue(), bbox


__all__ = [
    "segment_image",
    "get_engine",
    "unload_active_engine",
    "purge_all_segmentation_vram",
    "list_engines",
    "get_hardware_profile",
    "ENGINE_CATALOG",
    "clean_topology",
    "smooth_contours",
    "BaseSegmentationEngine",
    "regularize_mask",
    "remove_background",
    "apply_manual_mask",
    "segment_with_lasso",
    "interactive_session_manager",
    "compute_tier0_heuristics",
    "run_tier1_proposal",
    "run_tier2_and_3",
    "release_gpu_memory",
]
