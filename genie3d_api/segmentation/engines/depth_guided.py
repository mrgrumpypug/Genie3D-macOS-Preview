"""
depth_guided.py — Depth-Guided Cutout Engine for Genie3D.
Uses Depth Anything V2 to estimate monocular scene depth.
Isolates 3D foreground objects from flat studio backdrops and walls via depth disparity planes.
"""

import cv2
import numpy as np
from PIL import Image
import torch
from ..base_engine import BaseSegmentationEngine


class DepthGuidedCutEngine(BaseSegmentationEngine):
    """
    Monocular depth-plane disparity segmentation engine.
    Separates 3D figures from flat backdrops based on depth discontinuities.
    """

    def __init__(self, device: str = "cuda" if torch.cuda.is_available() else "cpu"):
        super().__init__(device=device)
        self.pipe = None

    def load_model(self) -> None:
        if self.pipe is None:
            from transformers import pipeline

            self.pipe = pipeline(
                task="depth-estimation",
                model="depth-anything/Depth-Anything-V2-Small-hf",
                device=0 if self.device == "cuda" else -1
            )
            self._is_loaded = True

    def predict_mask(self, image: Image.Image, depth_percentile: float = 75.0, **kwargs) -> np.ndarray:
        w, h = image.size
        try:
            self.load_model()
            depth_out = self.pipe(image)["depth"]
            depth_np = np.array(depth_out)
            if depth_np.shape != (h, w):
                depth_np = cv2.resize(depth_np, (w, h), interpolation=cv2.INTER_LINEAR)

            # Normalize depth to 0..255
            d_norm = cv2.normalize(depth_np, None, 0, 255, cv2.NORM_MINMAX, dtype=cv2.CV_8U)

            # Sample perimeter depth to establish background depth plane
            border = np.concatenate([d_norm[0:5, :].ravel(), d_norm[-5:, :].ravel(), d_norm[:, 0:5].ravel(), d_norm[:, -5:].ravel()])
            bg_depth = np.median(border)

            # Foreground is closer (higher disparity in Depth Anything)
            # Threshold where pixels are significantly closer than background
            diff = np.maximum(0, d_norm.astype(np.int32) - int(bg_depth))
            _, thresh = cv2.threshold(diff.astype(np.uint8), 25, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)

            kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
            closed = cv2.morphologyEx(thresh, cv2.MORPH_CLOSE, kernel, iterations=2)
            return closed
        except Exception:
            # Fallback to studio color-delta
            from .studio_fallback import StudioColorDeltaEngine
            fallback = StudioColorDeltaEngine(device=self.device)
            return fallback.predict_mask(image, tolerance=25)

    def unload_model(self) -> None:
        if self.pipe is not None:
            del self.pipe
            self.pipe = None
        super().unload_model()
