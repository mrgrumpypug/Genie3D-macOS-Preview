"""
birefnet_engine.py — High-Resolution Salient Object & Plinth Retention Engine.
Wraps ZhengPeng7/BiRefNet-general via Hugging Face.
Unlike retail/portrait models (RMBG-1.4), BiRefNet treats decorative bases, pedestals,
and complex contact geometry as part of the primary subject.
"""

import os
import cv2
import numpy as np
from PIL import Image
import torch
from torchvision import transforms
from ..base_engine import BaseSegmentationEngine
from genie3d_api.device_utils import best_torch_device

MODEL_ID = "ZhengPeng7/BiRefNet"


class BiRefNetEngine(BaseSegmentationEngine):
    """
    Bilateral Reference Network (BiRefNet) for high-fidelity salient object detection.
    Retains intricate details, pantograph wires, and decorative statue plinths.
    """

    def __init__(self, device: str | None = None):
        super().__init__(device=device or best_torch_device())
        self.transform = None

    def load_model(self) -> None:
        if self.model is None:
            from transformers import AutoModelForImageSegmentation

            root_dir = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
            from genie3d_api.runtime_paths import cache, model_location
            cache_dir = str(cache('birefnet', root_dir))
            os.makedirs(cache_dir, exist_ok=True)

            self.model = AutoModelForImageSegmentation.from_pretrained(
                model_location(MODEL_ID, cache_dir),
                trust_remote_code=True,
                cache_dir=cache_dir,
            )
            self.model.to(self.device).eval()

            self.transform = transforms.Compose([
                transforms.Resize((1024, 1024)),
                transforms.ToTensor(),
                transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225]),
            ])
            self._is_loaded = True

    def predict_mask(self, image: Image.Image, alpha_cutoff: int = 24, **kwargs) -> np.ndarray:
        self.load_model()
        w, h = image.size
        model_dtype = next(self.model.parameters()).dtype
        input_tensor = self.transform(image.convert("RGB")).unsqueeze(0).to(self.device, dtype=model_dtype)

        with torch.no_grad():
            preds = self.model(input_tensor)[-1].sigmoid().cpu().squeeze().float().numpy()

        # Resize predicted probability map back to original image dimensions
        prob_map = cv2.resize((preds * 255).astype(np.uint8), (w, h), interpolation=cv2.INTER_LINEAR)
        binary_mask = np.where(prob_map >= alpha_cutoff, 255, 0).astype(np.uint8)
        return binary_mask
