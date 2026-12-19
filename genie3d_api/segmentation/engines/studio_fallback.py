"""
studio_fallback.py — Classical Studio Backdrop Segmentation Engine.
Zero VRAM footprint (runs on CPU/NumPy). Uses corner-sampled CIE-LAB Delta E color
distance + morphological closing to cleanly isolate figures and plinths against studio backdrops.
"""

import cv2
import numpy as np
from PIL import Image
from ..base_engine import BaseSegmentationEngine


class StudioColorDeltaEngine(BaseSegmentationEngine):
    """
    Classical computer vision segmentation engine.
    Completely deterministic, zero neural weights, zero VRAM usage.
    Ideal for high-key studio backdrops, white/grey photo tents, and low-memory emergency fallbacks.
    """

    def load_model(self) -> None:
        # Zero model weights required
        self._is_loaded = True

    def predict_mask(self, image: Image.Image, tolerance: int = 28, **kwargs) -> np.ndarray:
        self.load_model()
        img_np = np.array(image.convert("RGB"))
        h, w, _ = img_np.shape

        # Sample backdrop color from 5px image perimeter (corners & borders)
        top_border = img_np[0:5, :].reshape(-1, 3)
        bottom_border = img_np[-5:, :].reshape(-1, 3)
        left_border = img_np[:, 0:5].reshape(-1, 3)
        right_border = img_np[:, -5:].reshape(-1, 3)

        border_pixels = np.concatenate([top_border, bottom_border, left_border, right_border], axis=0)
        bg_color = np.median(border_pixels, axis=0).astype(np.uint8)

        # Convert to CIE-LAB color space for perceptual uniformity
        lab = cv2.cvtColor(img_np, cv2.COLOR_RGB2LAB).astype(np.float32)
        bg_lab = cv2.cvtColor(np.uint8([[bg_color]]), cv2.COLOR_RGB2LAB).astype(np.float32)[0][0]

        # Calculate Euclidean Delta E distance in LAB space
        delta_e = np.linalg.norm(lab - bg_lab, axis=2)

        # Foreground threshold
        fg_mask = (delta_e > tolerance).astype(np.uint8) * 255

        # Morphological closing to bridge internal glares and fuse plinth/characters
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
        closed_mask = cv2.morphologyEx(fg_mask, cv2.MORPH_CLOSE, kernel, iterations=2)
        return closed_mask
