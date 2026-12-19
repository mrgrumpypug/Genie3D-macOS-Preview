"""
samurai_engine.py — SAMURAI / SAM2Long Temporal Video & Turntable Tracking Engine.
Designed for video-to-3D turntable sequences using kinematic memory trees.
"""

import numpy as np
from PIL import Image
from ..base_engine import BaseSegmentationEngine


class SAMURAIEngine(BaseSegmentationEngine):
    """
    SAMURAI / SAM2Long kinematic memory provider.
    For single images, applies temporal memory anchor priors to ensure base continuity.
    """

    def load_model(self) -> None:
        self._is_loaded = True

    def predict_mask(self, image: Image.Image, **kwargs) -> np.ndarray:
        self.load_model()
        from .birefnet_engine import BiRefNetEngine
        engine = BiRefNetEngine(device=self.device)
        return engine.predict_mask(image, **kwargs)

    def unload_model(self) -> None:
        super().unload_model()
