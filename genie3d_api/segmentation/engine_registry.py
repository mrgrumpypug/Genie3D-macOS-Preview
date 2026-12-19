"""
engine_registry.py — Segmentation Engine Registry & VRAM Lifecycle Manager for Genie3D.
Provides dynamic model instantiation, hardware-aware capability profiling, and strict
pre-flight VRAM eviction to protect the GPU budget for Hunyuan3D 2.1.
"""

import gc
import threading
from typing import Dict, List, Optional, Tuple, Type
import cv2
import numpy as np
from PIL import Image
import torch

from .base_engine import BaseSegmentationEngine
from .engines import (
    BiRefNetEngine,
    StudioColorDeltaEngine,
    RMBGEngine,
    GroundedSAM2Engine,
    MobileSAMEngine,
    DepthGuidedCutEngine,
    SAM3Engine,
    SAMURAIEngine,
    PanopticEngine,
)
from .postprocessing import clean_topology, smooth_contours

# Thread lock for engine instantiation & lifecycle
_registry_lock = threading.Lock()
_active_engine_instance: Optional[BaseSegmentationEngine] = None
_active_engine_id: Optional[str] = None

# Engine metadata registry
ENGINE_CATALOG = {
    "birefnet_general": {
        "label": "BiRefNet General (Preserves Plinth/Base)",
        "class": BiRefNetEngine,
        "vram_mb": 1800,
        "recommended": True,
        "priority": "Phase 1",
        "description": "Preserves structural plinths, intricate flowers, and hard contact edges without treating them as floor.",
    },
    "studio_delta": {
        "label": "Studio Color-Delta (Monochrome Fallback)",
        "class": StudioColorDeltaEngine,
        "vram_mb": 0,
        "recommended": False,
        "priority": "Phase 1",
        "description": "Zero VRAM (CPU/NumPy). Perceptual LAB Delta-E floodfill for studio backdrops.",
    },
    "hybrid_rmbg_sam21": {
        "label": "Hybrid: RMBG-1.4 + SAM 2.1 Refiner",
        "class": GroundedSAM2Engine,
        "vram_mb": 1500,
        "recommended": False,
        "priority": "Phase 1",
        "description": "Fast salient matting with SAM 2.1 boundary refinement.",
    },
    "grounded_sam21": {
        "label": "Grounded SAM 2.1 (Multi-Part Union)",
        "class": GroundedSAM2Engine,
        "vram_mb": 3200,
        "recommended": False,
        "priority": "Phase 1",
        "description": "Multi-region prompt union for scenes with figures + separate platforms.",
    },
    "mobilesam": {
        "label": "MobileSAM (Real-Time Preview)",
        "class": MobileSAMEngine,
        "vram_mb": 400,
        "recommended": False,
        "priority": "Phase 2",
        "description": "Ultra-low latency (<100ms) interactive preview engine.",
    },
    "depth_guided": {
        "label": "Depth-Guided Cut (Depth Anything v2)",
        "class": DepthGuidedCutEngine,
        "vram_mb": 1200,
        "recommended": False,
        "priority": "Phase 2",
        "description": "Disparity-plane thresholding separating 3D subjects from backdrops.",
    },
    "rmbg_standard": {
        "label": "RMBG-1.4 (Fast Salient Matting)",
        "class": RMBGEngine,
        "vram_mb": 800,
        "recommended": False,
        "priority": "Legacy",
        "description": "Standard salient object detection.",
    },
    "sam3": {
        "label": "SAM 3 (Concept Segmenter)",
        "class": SAM3Engine,
        "vram_mb": 4500,
        "recommended": False,
        "priority": "Phase 3",
        "description": "Open-vocabulary concept extraction with presence verification.",
    },
    "samurai": {
        "label": "SAMURAI (Turntable Video Tracking)",
        "class": SAMURAIEngine,
        "vram_mb": 3800,
        "recommended": False,
        "priority": "Phase 3",
        "description": "Kinematic memory tracking for video and turntable multi-view sequences.",
    },
    "panoptic": {
        "label": "Panoptic Parser (Mask2Former)",
        "class": PanopticEngine,
        "vram_mb": 2500,
        "recommended": False,
        "priority": "Phase 3",
        "description": "Panoptic semantic category segmentation.",
    },
}


def get_hardware_profile() -> dict:
    """Returns detected GPU properties and tier for hardware-aware recommendations."""
    vram_gb = 0.0
    tier = "Low"
    gpu_name = ""
    try:
        if torch.cuda.is_available():
            mem_bytes = torch.cuda.get_device_properties(0).total_memory
            vram_gb = round(mem_bytes / (1024 ** 3), 1)
            gpu_name = torch.cuda.get_device_name(0)
            if vram_gb >= 15.0:
                tier = "High"
            elif vram_gb >= 11.0:
                tier = "Medium"
            else:
                tier = "Low"
    except Exception:
        pass
    return {"vram_gb": vram_gb, "tier": tier, "gpu_name": gpu_name}


def list_engines() -> List[dict]:
    """Returns engine catalog enriched with dynamic hardware safety ratings."""
    hw = get_hardware_profile()
    vram_gb = hw["vram_gb"]
    engines = []

    for engine_id, meta in ENGINE_CATALOG.items():
        req_mb = meta["vram_mb"]
        if req_mb == 0:
            safety = "zero_vram"
        elif vram_gb <= 8.0 and req_mb > 3000:
            safety = "caution"
        elif vram_gb <= 8.0 and req_mb > 4000:
            safety = "high_vram"
        else:
            safety = "safe"

        engines.append({
            "id": engine_id,
            "label": meta["label"],
            "vram_mb": req_mb,
            "recommended": meta["recommended"],
            "priority": meta["priority"],
            "description": meta["description"],
            "safety": safety,
        })
    return engines


def get_engine(engine_id: str = "birefnet_general") -> BaseSegmentationEngine:
    """Returns active engine instance, unloading previous if different."""
    global _active_engine_instance, _active_engine_id
    with _registry_lock:
        resolved_id = engine_id if engine_id in ENGINE_CATALOG else "birefnet_general"

        if _active_engine_instance is not None and _active_engine_id == resolved_id:
            return _active_engine_instance

        # Unload previous active engine to reclaim VRAM
        if _active_engine_instance is not None:
            _active_engine_instance.unload_model()
            _active_engine_instance = None
            _active_engine_id = None

        engine_cls: Type[BaseSegmentationEngine] = ENGINE_CATALOG[resolved_id]["class"]
        _active_engine_instance = engine_cls()
        _active_engine_id = resolved_id
        return _active_engine_instance


def unload_active_engine() -> None:
    """
    Purges any active segmentation model from GPU memory.
    Must be called before Hunyuan3D-2.1 starts shape generation.
    """
    global _active_engine_instance, _active_engine_id
    with _registry_lock:
        if _active_engine_instance is not None:
            try:
                _active_engine_instance.unload_model()
            except Exception as e:
                print(f"[EngineRegistry] Notice during unload: {e}")
            _active_engine_instance = None
            _active_engine_id = None
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
            torch.cuda.ipc_collect()


def purge_all_segmentation_vram(force_all: bool = False) -> None:
    """
    Dynamically reclaims segmentation VRAM based on detected hardware profile:
    - Low VRAM (<= 8.5 GB): Fully purges BOTH BiRefNet and SAM 2.1 to guarantee 100% headroom for Hunyuan3D.
    - Medium VRAM (8.5 - 15.0 GB): Purges heavy models (BiRefNet/RMBG), clears SAM 2 image embeddings.
    - High VRAM (>= 15.0 GB): Retains warm models in VRAM for instant switching.
    """
    hw = get_hardware_profile()
    vram = hw.get("vram_gb", 0.0)

    # Always unload heavy auto-segmentation engines (BiRefNet/RMBG) on < 15GB systems
    if vram < 15.0 or force_all:
        unload_active_engine()

    # On low VRAM systems (<= 8.5 GB), also evict SAM 2.1 interactive session completely
    if vram <= 8.5 or force_all:
        try:
            from .interactive_session import interactive_session_manager
            interactive_session_manager.unload_model()
        except Exception as e:
            print(f"[EngineRegistry] Notice during interactive session unload: {e}")
    else:
        # On medium/high VRAM, simply clear old image embeddings to free per-image cache
        try:
            from .interactive_session import interactive_session_manager
            interactive_session_manager.clear_session()
        except Exception:
            pass

    gc.collect()
    if torch.cuda.is_available():
        try:
            torch.cuda.empty_cache()
            torch.cuda.ipc_collect()
        except Exception:
            pass


def segment_image(
    image: Image.Image,
    engine_id: str = "birefnet_general",
    extraction_mode: str = "whole-object",
    fill_cavities: bool = True,
    max_hole_area: float = 50000.0,
    min_island_area: int = 2000,
    strip_shadows: bool = True,
    smooth_boundaries: bool = True,
    **kwargs,
) -> Tuple[Image.Image, dict]:
    """
    Complete segmentation pipeline execution:
    1. Selects engine & executes mask prediction.
    2. Applies topological island removal (wiping floor debris).
    3. Fills internal cavities & specular glares (preserving inner ears & flowers).
    4. Smooths boundaries and merges with pristine original RGB.
    5. Calculates tight bounding box.
    """
    engine = get_engine(engine_id)

    # In Solid Subject mode, use higher min_island_area to strip floor artifacts
    island_thresh = min_island_area if extraction_mode == "whole-object" else 0

    try:
        raw_mask = engine.predict_mask(image, **kwargs)
    except Exception as e:
        print(f"[EngineRegistry] Engine {engine_id} failed: {e}. Falling back to Studio Color-Delta.", flush=True)
        fallback = get_engine("studio_delta")
        raw_mask = fallback.predict_mask(image, tolerance=28)

    # Topology cleanup: prune floor blips & seal internal glares/ears
    clean_mask = clean_topology(
        raw_mask,
        fill_holes=fill_cavities,
        max_hole_area=max_hole_area,
        min_island_area=island_thresh,
    )

    # Edge smoothing
    if smooth_boundaries:
        clean_mask = smooth_contours(clean_mask, open_ksize=5, blur_ksize=3)

    # Apply clean mask to pristine input image
    input_rgba = image.convert("RGBA")
    r, g, b, _ = input_rgba.split()
    output_img = Image.merge("RGBA", (r, g, b, Image.fromarray(clean_mask, mode="L")))

    # Bounding box
    bbox_raw = output_img.split()[3].getbbox()
    w, h = output_img.size
    if bbox_raw:
        x, y, r_c, b_c = bbox_raw
        bbox = {"x": x, "y": y, "w": r_c - x, "h": b_c - y, "imgW": w, "imgH": h}
    else:
        bbox = {"x": 0, "y": 0, "w": w, "h": h, "imgW": w, "imgH": h}

    # Detect if multiple distinct salient objects exist in the scene
    multiple_objects = False
    object_count = 1
    try:
        bin_m = (clean_mask > 128).astype(np.uint8)
        num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(bin_m, connectivity=8)
        if num_labels > 2:
            areas = sorted([int(stats[i, cv2.CC_STAT_AREA]) for i in range(1, num_labels)], reverse=True)
            if len(areas) >= 2:
                largest = areas[0]
                second = areas[1]
                # If secondary object is substantial (>= 2500 px) AND at least 15% of largest object,
                # OR if secondary object is independently large (>= 8000 px)
                if (second >= 2500 and (second / max(largest, 1)) >= 0.15) or second >= 8000:
                    multiple_objects = True
                    object_count = sum(1 for a in areas if (a >= 2500 and (a / max(largest, 1)) >= 0.15) or a >= 8000)
    except Exception as e:
        print(f"[EngineRegistry] Warning during multi-object analysis: {e}")

    bbox["multiple_objects"] = multiple_objects
    bbox["object_count"] = object_count

    return output_img, bbox
