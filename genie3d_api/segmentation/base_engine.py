"""
base_engine.py — Unified Abstract Base Class for all Genie3D Segmentation Engines.
Defines a strict contract requiring lazy model loading and complete VRAM lifecycle reclamation.
"""

from abc import ABC, abstractmethod
import gc
from typing import Optional
import numpy as np
from PIL import Image
import torch

from genie3d_api.device_utils import best_torch_device, empty_device_cache


class BaseSegmentationEngine(ABC):
    """
    Abstract base class for segmentation engines in Genie 3D.
    Guarantees consistent input/output contracts and strict VRAM eviction.
    """

    def __init__(self, device: Optional[str] = None):
        if device is None:
            self.device = best_torch_device()
        else:
            self.device = device
        self.model = None
        self._is_loaded = False

    @property
    def is_loaded(self) -> bool:
        return self._is_loaded

    @abstractmethod
    def load_model(self) -> None:
        """Lazy load model weights into device memory only when selected."""
        pass

    @abstractmethod
    def predict_mask(self, image: Image.Image, **kwargs) -> np.ndarray:
        """
        Executes segmentation inference.
        Returns
        -------
        mask : np.ndarray
            uint8 binary mask of shape (H, W) with values 0 (background) or 255 (foreground).
        """
        pass

    def unload_model(self) -> None:
        """
        Completely purges model from VRAM and system memory before 3D generation.
        Essential for protecting GPU memory headroom on 8.0 GB laptop GPUs.
        """
        if self.model is not None:
            try:
                del self.model
            except Exception:
                pass
            self.model = None
        self._is_loaded = False
        gc.collect()
        empty_device_cache()
