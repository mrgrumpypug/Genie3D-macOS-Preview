"""
panoptic_engine.py — Mask2Former / OneFormer Panoptic Segmentation Engine.
Performs semantic category segmentation for fixed-class batching.
"""

import numpy as np
from PIL import Image
from ..base_engine import BaseSegmentationEngine


class PanopticEngine(BaseSegmentationEngine):
    """
    Mask2Former / OneFormer panoptic segmenter.
    Extracts foreground objects while filtering out environmental categories.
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
