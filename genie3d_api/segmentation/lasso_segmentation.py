"""
lasso_segmentation.py — Google Circle-to-Search style Lasso Auto-Selection for Genie3D.
Enables localized, target-specific auto-selection:
1. Calculates ROI from user's drawn lasso/circle (with 15% context margin).
2. Crops sub-image so the circled subject is the sole salient object in frame.
3. Executes active segmentation engine (BiRefNet / SAM 2 / Studio Delta).
4. Composites back onto full-canvas and enforces polygon containment masking.
5. Cleans topology (fills inner specular cavities/ears) and regularizes boundaries.
"""

import io
import json
from typing import List, Optional, Tuple, Union
import cv2
import numpy as np
from PIL import Image

from .engine_registry import get_engine, segment_image
from .postprocessing import clean_topology, smooth_contours


def segment_with_lasso(
    image_bytes: bytes,
    polygon: Union[List[List[float]], str],
    box: Optional[Union[List[float], str]] = None,
    engine_id: str = "birefnet_general",
    extraction_mode: str = "whole-object",
    fill_cavities: bool = True,
    strip_shadows: bool = True,
    smooth_boundaries: bool = True,
    min_island_area: int = 1500,
    max_hole_area: float = 50000.0,
    margin_ratio: float = 0.15,
) -> Tuple[bytes, dict]:
    """
    Executes localized auto-selection inside the user-drawn circle/lasso.

    Parameters
    ----------
    image_bytes : bytes
        Raw PNG/JPEG bytes of input image.
    polygon : list of [x, y] coordinates or JSON string
    box : optional [x1, y1, x2, y2] bounding box or JSON string
    engine_id : str
        Active engine to run on the localized ROI crop.

    Returns
    -------
    rgba_bytes : bytes
        Cutout with background transparent and ONLY the circled subject selected.
    bbox : dict
        Tight subject bounding box for glow outline.
    """
    input_img = Image.open(io.BytesIO(image_bytes)).convert("RGBA")
    img_w, img_h = input_img.size

    # Parse polygon coordinates
    if isinstance(polygon, str):
        try:
            poly_points = json.loads(polygon or "[]")
        except Exception:
            poly_points = []
    else:
        poly_points = polygon or []

    # Parse or compute bounding box
    if isinstance(box, str) and box and box != "[]":
        try:
            parsed_box = json.loads(box)
        except Exception:
            parsed_box = None
    else:
        parsed_box = box

    if not parsed_box and poly_points:
        xs = [p[0] for p in poly_points]
        ys = [p[1] for p in poly_points]
        parsed_box = [min(xs), min(ys), max(xs), max(ys)]

    if not parsed_box:
        # Fallback to whole-image auto segmentation if no box or polygon provided
        from .engine_registry import segment_image
        output_img, bbox = segment_image(
            input_img.convert("RGB"),
            engine_id=engine_id,
            extraction_mode=extraction_mode,
            fill_cavities=fill_cavities,
            max_hole_area=max_hole_area,
            min_island_area=min_island_area,
            strip_shadows=strip_shadows,
            smooth_boundaries=smooth_boundaries,
        )
        buf = io.BytesIO()
        output_img.save(buf, format="PNG")
        return buf.getvalue(), bbox

    bx1, by1, bx2, by2 = parsed_box
    bw = max(10, bx2 - bx1)
    bh = max(10, by2 - by1)

    # 1. Expand ROI with contextual margin so the segmentation engine sees subject edges clearly
    pad_w = int(bw * margin_ratio)
    pad_h = int(bh * margin_ratio)
    roi_x1 = max(0, int(bx1 - pad_w))
    roi_y1 = max(0, int(by1 - pad_h))
    roi_x2 = min(img_w, int(bx2 + pad_w))
    roi_y2 = min(img_h, int(by2 + pad_h))

    # 2. Crop localized sub-image
    roi_img = input_img.crop((roi_x1, roi_y1, roi_x2, roi_y2)).convert("RGB")

    # 3. Execute active engine on the cropped ROI
    # Inside this crop, only the circled subject is present (surrounding scene items are excluded)
    engine = get_engine(engine_id)
    try:
        raw_roi_mask = engine.predict_mask(roi_img)
    except Exception as e:
        print(f"[LassoSeg] Engine {engine_id} failed on ROI: {e}. Falling back to Studio Delta.")
        fallback = get_engine("studio_delta")
        raw_roi_mask = fallback.predict_mask(roi_img, tolerance=28)

    # 4. Composite the predicted mask back onto the full canvas
    full_mask = np.zeros((img_h, img_w), dtype=np.uint8)
    full_mask[roi_y1:roi_y2, roi_x1:roi_x2] = raw_roi_mask

    # 5. Polygon Containment Filter:
    # Build a raster mask of the user's circle/lasso with slight morphological dilation (~12px)
    # to avoid clipping natural organic contours while guaranteeing zero bleed into other scene objects
    if len(poly_points) >= 3:
        poly_mask = np.zeros((img_h, img_w), dtype=np.uint8)
        pts_array = np.array(poly_points, dtype=np.int32).reshape((-1, 1, 2))
        cv2.fillPoly(poly_mask, [pts_array], 255)
        # Dilate polygon boundary slightly to be forgiving to user's rough hand gesture
        kernel_size = max(9, int(min(bw, bh) * 0.08))
        if kernel_size % 2 == 0:
            kernel_size += 1
        dilate_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (kernel_size, kernel_size))
        dilated_poly = cv2.dilate(poly_mask, dilate_kernel)
        full_mask = cv2.bitwise_and(full_mask, dilated_poly)

    # 6. Clean topology (fill inner specular cavities/ears and eliminate floating debris)
    clean_mask = clean_topology(
        full_mask,
        fill_holes=fill_cavities,
        max_hole_area=max_hole_area,
        min_island_area=min_island_area,
    )

    if smooth_boundaries:
        clean_mask = smooth_contours(clean_mask, open_ksize=5, blur_ksize=3)

    # 7. Merge clean mask with original pristine RGB
    r, g, b, _ = input_img.split()
    output_img = Image.merge("RGBA", (r, g, b, Image.fromarray(clean_mask, mode="L")))

    # 8. Compute tight bounding box of the isolated subject
    bbox_raw = output_img.split()[3].getbbox()
    if bbox_raw:
        x, y, r_c, b_c = bbox_raw
        bbox = {"x": x, "y": y, "w": r_c - x, "h": b_c - y, "imgW": img_w, "imgH": img_h}
    else:
        bbox = {"x": int(bx1), "y": int(by1), "w": int(bw), "h": int(bh), "imgW": img_w, "imgH": img_h}

    buf = io.BytesIO()
    output_img.save(buf, format="PNG")
    return buf.getvalue(), bbox
