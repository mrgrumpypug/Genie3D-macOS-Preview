"""
normal_estimator.py — Genie 3D
Singleton wrapper for Marigold-Normals using HuggingFace diffusers.
Produces camera-space normal maps from RGB images.
"""

from typing import Optional
import numpy as np
import torch
from PIL import Image

class MarigoldNormalsWrapper:
    _instance: Optional["MarigoldNormalsWrapper"] = None

    def __init__(self, device: Optional[str] = None):
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        self.pipeline = None
        self._load()

    def _load(self):
        try:
            from diffusers import MarigoldNormalsPipeline
        except ImportError as e:
            raise RuntimeError(
                "[Marigold] Cannot import diffusers. "
                "Ensure diffusers is installed (python -m pip install diffusers).\n"
                f"Original error: {e}"
            )

        print("[Marigold] Loading MarigoldNormalsPipeline...")
        # Using a widely supported fp16 setup to save VRAM
        dtype = torch.float16 if self.device == "cuda" else torch.float32
        
        # Load from Hugging Face
        self.pipeline = MarigoldNormalsPipeline.from_pretrained(
            "prs-eth/marigold-normals-v1-1",
            torch_dtype=dtype,
        )
        self.pipeline = self.pipeline.to(self.device)
        print(f"[Marigold] Model ready on {self.device}.")

    @torch.inference_mode()
    def infer_normals(self, image_rgb: Image.Image) -> np.ndarray:
        """
        Run normal estimation on a single RGB PIL image.
        Returns float32 numpy array [H, W, 3] in [-1, 1] range.
        Z points towards the viewer (camera space).
        """
        print("[Marigold] Inferring normals...")
        output = self.pipeline(
            image_rgb,
            match_input_resolution=True, 
        )
        
        # diffusers Marigold normals pipeline returns a prediction which contains the normal map.
        # Format might be list of PIL Images or np arrays. diffusers 0.30 returns a list of PIL Images for normals
        prediction = output.prediction[0]
        
        if isinstance(prediction, np.ndarray):
            normals = prediction
        elif isinstance(prediction, torch.Tensor):
            normals = prediction.cpu().numpy()
            if normals.shape[0] == 3: # [3, H, W] -> [H, W, 3]
                normals = normals.transpose(1, 2, 0)
        elif isinstance(prediction, Image.Image):
            # If it's a PIL image, it's mapped to [0, 255]. Need it in [-1, 1]
            normals = (np.array(prediction).astype(np.float32) / 127.5) - 1.0
        else:
            normals = np.array(prediction)

        # diffusers Marigold outputs normals in camera space with Z pointing towards viewer.
        norm = np.linalg.norm(normals, axis=2, keepdims=True)
        norm[norm == 0] = 1.0
        normals = normals / norm
        
        # Make sure Z is positive
        if np.mean(normals[:, :, 2]) < 0:
            normals[:, :, 2] = -normals[:, :, 2]
            
        return normals.astype(np.float32)

def get_normal_estimator(device: Optional[str] = None) -> MarigoldNormalsWrapper:
    if MarigoldNormalsWrapper._instance is None:
        MarigoldNormalsWrapper._instance = MarigoldNormalsWrapper(device)
    return MarigoldNormalsWrapper._instance


def unload_normal_estimator() -> None:
    instance = MarigoldNormalsWrapper._instance
    MarigoldNormalsWrapper._instance = None
    if instance is not None:
        instance.pipeline = None
