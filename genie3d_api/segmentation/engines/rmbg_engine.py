"""
rmbg_engine.py — Standard Rembg (RMBG-1.4) Salient Matting Engine for Genie3D.
Fast retail-grade whole-object isolation.
"""

import io
import numpy as np
from PIL import Image
from ..base_engine import BaseSegmentationEngine


class RMBGEngine(BaseSegmentationEngine):
    """
    RMBG-1.4 / rembg salient object detection wrapper.
    Fast (~250ms) whole-subject isolation.
    """

    def load_model(self) -> None:
        self._is_loaded = True

    def predict_mask(self, image: Image.Image, alpha_cutoff: int = 32, **kwargs) -> np.ndarray:
        from rembg import remove

        self.load_model()
        input_rgba = image.convert("RGBA")
        cutout: Image.Image = remove(input_rgba)
        alpha = np.array(cutout.split()[3])

        # Convert alpha to binary mask
        binary_mask = np.where(alpha >= alpha_cutoff, 255, 0).astype(np.uint8)
        return binary_mask
