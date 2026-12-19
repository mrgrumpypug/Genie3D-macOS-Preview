"""
sam2_segmentation.py — Genie 3D
Implements SAM 2 backend inference for advanced image segmentation.
"""

import io
import json
import torch
import numpy as np
from PIL import Image
import os
from huggingface_hub import snapshot_download

from genie3d_api.device_utils import best_torch_device

# Global cache for models
_sam2_model = None
_sam2_processor = None
_sam2_pipeline = None

MODEL_ID = "facebook/sam2.1-hiera-tiny"
DEVICE = best_torch_device()

# Use ./models/sam2 relative to the repo root
_root_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
from genie3d_api.runtime_paths import cache, PACKAGED, model_location
_cache_dir = str(cache('sam2'))
os.makedirs(_cache_dir, exist_ok=True)

# Automatically download weights if not present
if not PACKAGED:
    snapshot_download(repo_id=MODEL_ID, cache_dir=_cache_dir)

def _init_sam2():
    global _sam2_model, _sam2_processor, _sam2_pipeline
    if _sam2_model is None:
        from transformers import SamModel, SamProcessor, pipeline
        # Fallback to SAM1 if SAM2 is not installed correctly, but try SAM2 first
        try:
            from transformers import Sam2Model, Sam2Processor
            _sam2_processor = Sam2Processor.from_pretrained(model_location(MODEL_ID, _cache_dir), cache_dir=_cache_dir)
            _sam2_model = Sam2Model.from_pretrained(model_location(MODEL_ID, _cache_dir), cache_dir=_cache_dir).to(DEVICE)
            img_proc = getattr(_sam2_processor, "image_processor", _sam2_processor)
            _sam2_pipeline = pipeline(
                "mask-generation",
                model=_sam2_model,
                image_processor=img_proc,
                device=0 if DEVICE == "cuda" else (DEVICE if DEVICE == "mps" else -1)
            )
        except ImportError:
            # Fallback for older transformers
            _sam2_processor = SamProcessor.from_pretrained(model_location(MODEL_ID, _cache_dir), cache_dir=_cache_dir)
            _sam2_model = SamModel.from_pretrained(model_location(MODEL_ID, _cache_dir), cache_dir=_cache_dir).to(DEVICE)
            img_proc = getattr(_sam2_processor, "image_processor", _sam2_processor)
            _sam2_pipeline = pipeline(
                "mask-generation",
                model=_sam2_model,
                image_processor=img_proc,
                device=0 if DEVICE == "cuda" else (DEVICE if DEVICE == "mps" else -1)
            )

def get_bbox(mask_array: np.ndarray, width: int, height: int) -> dict:
    # mask_array is a boolean numpy array
    rows = np.any(mask_array, axis=1)
    cols = np.any(mask_array, axis=0)
    if not np.any(rows) or not np.any(cols):
        return {"x": 0, "y": 0, "w": width, "h": height, "imgW": width, "imgH": height}
    ymin, ymax = np.where(rows)[0][[0, -1]]
    xmin, xmax = np.where(cols)[0][[0, -1]]
    return {
        "x": int(xmin),
        "y": int(ymin),
        "w": int(xmax - xmin + 1),
        "h": int(ymax - ymin + 1),
        "imgW": width,
        "imgH": height
    }

def apply_mask_to_image(image: Image.Image, mask_array: np.ndarray) -> tuple[bytes, dict]:
    from genie3d_api.segmentation import regularize_mask
    width, height = image.size
    rgba_image = image.convert("RGBA")
    
    # Regularize mask: fill internal cavities/glares and clean edges
    raw_alpha = (mask_array * 255).astype(np.uint8) if mask_array.dtype == bool else mask_array.astype(np.uint8)
    clean_alpha = regularize_mask(raw_alpha, min_alpha=40, max_hole_area=50000.0)
    
    # Create mask image
    mask_img = Image.fromarray(clean_alpha, mode='L')
    
    # Apply mask to alpha channel
    r, g, b, _ = rgba_image.split()
    output_img = Image.merge("RGBA", (r, g, b, mask_img))
    
    buf = io.BytesIO()
    output_img.save(buf, format="PNG")
    
    bbox = get_bbox(clean_alpha > 0, width, height)
    return buf.getvalue(), bbox

def segment_with_sam2_auto(image_bytes: bytes) -> tuple[bytes, dict]:
    """
    Automatic Mask Generation using SAM 2.
    Tuned for thin extremities (pantograph struts, wires) without over-selecting
    backgrounds. Higher point density and lower thresholds retain low-contrast
    thin structures that would otherwise be discarded.
    """
    _init_sam2()
    image = Image.open(io.BytesIO(image_bytes)).convert("RGB")

    # Build kwargs — points_per_side is only supported by some backends
    gen_kwargs: dict = dict(
        points_per_batch=128,
        pred_iou_thresh=0.80,
        stability_score_thresh=0.82,
    )
    try:
        gen_kwargs["points_per_side"] = 64
    except Exception:
        pass

    # Generate masks automatically
    outputs = _sam2_pipeline(image, **gen_kwargs)
    
    width, height = image.size
    cx, cy = width / 2, height / 2
    
    best_mask = None
    best_score = -1

    if isinstance(outputs, dict) and "masks" in outputs:
        mask_items = outputs["masks"]
    elif isinstance(outputs, list):
        mask_items = outputs
    else:
        mask_items = [outputs]
    
    for item in mask_items:
        if isinstance(item, dict) and "mask" in item:
            mask_raw = item["mask"]
        else:
            mask_raw = item
            
        if hasattr(mask_raw, "cpu"):
            mask_np = mask_raw.cpu().numpy()
        elif hasattr(mask_raw, "__array__"):
            mask_np = np.asarray(mask_raw)
        else:
            mask_np = np.array(mask_raw)

        if mask_np.ndim > 2:
            mask_np = mask_np.squeeze()

        mask_bool = mask_np > 0.5
        area = int(np.sum(mask_bool))
        area_ratio = area / (width * height)

        if area_ratio > 0.90 or area_ratio < 0.005:
            continue

        # Reject masks that touch significant portions of the image perimeter (backgrounds)
        top_edge = float(np.mean(mask_bool[0, :]))
        bottom_edge = float(np.mean(mask_bool[-1, :]))
        left_edge = float(np.mean(mask_bool[:, 0]))
        right_edge = float(np.mean(mask_bool[:, -1]))
        edge_touch = (top_edge + bottom_edge + left_edge + right_edge) / 4.0
        if edge_touch > 0.30:
            continue

        bbox = get_bbox(mask_bool, width, height)
        obj_cx = bbox["x"] + bbox["w"] / 2
        obj_cy = bbox["y"] + bbox["h"] / 2
        dist_to_center = ((obj_cx - cx) ** 2 + (obj_cy - cy) ** 2) ** 0.5
        
        score = (area * (1.0 - edge_touch * 2.0)) / (dist_to_center + 10.0)
        if score > best_score:
            best_score = score
            best_mask = mask_bool

    if best_mask is None:
        best_mask = np.ones((height, width), dtype=bool)

    return apply_mask_to_image(image, best_mask)

def segment_with_sam2_points(image_bytes: bytes, points: list[list[int]], labels: list[int]) -> tuple[bytes, dict]:
    """
    Prompted segmentation using points.
    points: [[x, y], [x, y], ...]
    labels: [1, 0, ...] (1=foreground, 0=background)
    """
    _init_sam2()
    image = Image.open(io.BytesIO(image_bytes)).convert("RGB")
    
    inputs = _sam2_processor(
        images=image,
        input_points=[[points]], 
        input_labels=[[labels]], 
        return_tensors="pt"
    ).to(DEVICE)
    
    with torch.no_grad():
        outputs = _sam2_model(**inputs)
    
    # Post-process masks
    masks = _sam2_processor.image_processor.post_process_masks(
        outputs.pred_masks.cpu(), 
        inputs["original_sizes"].cpu(), 
        inputs["reshaped_input_sizes"].cpu()
    )
    
    scores = outputs.iou_scores[0, 0].cpu().numpy()
    best_mask_idx = np.argmax(scores)
    
    best_mask = masks[0][0][best_mask_idx].numpy().astype(bool)
    
    return apply_mask_to_image(image, best_mask)
