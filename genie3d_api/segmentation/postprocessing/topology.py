"""
topology.py — Topological Mask Regularization for Genie3D.
Eliminates disconnected noise islands (e.g. floor blips) and seals enclosed internal
specular cavities/holes (e.g. high-gloss porcelain glares, inner ears, flower petal voids).
"""

import cv2
import numpy as np


def clean_topology(
    mask: np.ndarray,
    fill_holes: bool = True,
    max_hole_area: float = 50000.0,
    min_island_area: int = 500,
) -> np.ndarray:
    """
    Cleans binary mask topology for 3D asset generation:
    1. Prunes detached floating noise islands smaller than min_island_area.
    2. Fills enclosed interior holes/cavities whose area <= max_hole_area.

    Parameters
    ----------
    mask : np.ndarray
        uint8 mask (0 or 255) of shape (H, W).
    fill_holes : bool
        Whether to fill interior holes caused by specular reflections.
    max_hole_area : float
        Maximum area in pixels of an internal hole to fill.
    min_island_area : int
        Minimum area in pixels required for a connected foreground component to survive.
    """
    if mask is None or mask.size == 0:
        return mask

    # Ensure binary uint8 0/255
    cleaned = (mask > 128).astype(np.uint8) * 255

    # 1. Remove floating detached debris & floor shadow fragments
    if min_island_area > 0:
        num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(cleaned, connectivity=8)
        if num_labels > 1:
            # Sort components by area descending (excluding background label 0)
            component_areas = [(i, stats[i, cv2.CC_STAT_AREA]) for i in range(1, num_labels)]
            component_areas.sort(key=lambda x: x[1], reverse=True)
            largest_area = component_areas[0][1] if component_areas else 0

            for label_idx, area in component_areas:
                # Keep the largest component always; prune others if below min_island_area or relative ratio
                if area < min_island_area and area < (largest_area * 0.15):
                    cleaned[labels == label_idx] = 0

    # 2. Solid Subject Hole Filling (preserves glazed specular highlights on ears/cheeks/flowers)
    if fill_holes:
        contours, hierarchy = cv2.findContours(cleaned, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
        if hierarchy is not None:
            for idx, h in enumerate(hierarchy[0]):
                # If contour has a parent (h[3] != -1), it is an interior cavity/hole enclosed by foreground
                if h[3] != -1:
                    area = cv2.contourArea(contours[idx])
                    if area <= max_hole_area:
                        cv2.drawContours(cleaned, [contours[idx]], -1, 255, thickness=cv2.FILLED)

    return cleaned
