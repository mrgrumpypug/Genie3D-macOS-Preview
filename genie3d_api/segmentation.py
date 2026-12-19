"""
segmentation.py — Genie 3D
Backward compatibility shim redirecting to the genie3d_api.segmentation package.
"""

from genie3d_api.segmentation import (
    regularize_mask,
    remove_background,
    apply_manual_mask,
    segment_image,
    get_engine,
    unload_active_engine,
    list_engines,
    get_hardware_profile,
    clean_topology,
    smooth_contours,
    ENGINE_CATALOG,
)

__all__ = [
    "regularize_mask",
    "remove_background",
    "apply_manual_mask",
    "segment_image",
    "get_engine",
    "unload_active_engine",
    "list_engines",
    "get_hardware_profile",
    "clean_topology",
    "smooth_contours",
    "ENGINE_CATALOG",
]
