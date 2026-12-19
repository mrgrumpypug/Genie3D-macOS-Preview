"""
smoothing.py — Morphological Boundary Smoothing & Edge Regularization for Genie3D.
Eliminates ragged specular fringe contours and staircase pixel artifacts.
"""

import cv2
import numpy as np


def smooth_contours(
    mask: np.ndarray,
    open_ksize: int = 5,
    blur_ksize: int = 3,
) -> np.ndarray:
    """
    Applies morphological edge smoothing and slight antialiasing:
    1. Morphological opening with elliptical kernel to round sharp contact shadow corners.
    2. Gaussian smoothing on the edge transition.
    """
    if mask is None or mask.size == 0:
        return mask

    cleaned = mask.copy()

    # 1. Morphological opening to prune thin spiky protrusions and boundary chatter
    if open_ksize > 1:
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (open_ksize, open_ksize))
        cleaned = cv2.morphologyEx(cleaned, cv2.MORPH_OPEN, kernel)

    # 2. Gaussian edge softening
    if blur_ksize > 1:
        if blur_ksize % 2 == 0:
            blur_ksize += 1
        cleaned = cv2.GaussianBlur(cleaned, (blur_ksize, blur_ksize), 0)

    return cleaned
