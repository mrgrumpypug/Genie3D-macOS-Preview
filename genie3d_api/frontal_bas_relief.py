"""
frontal_bas_relief.py — Genie 3D
Post-processing step: bakes high-frequency frontal geometry into a Hunyuan3D mesh
using Depth Anything 3 (DA3, ByteDance-Seed) + deterministic NumPy/Trimesh operations.

Pipeline:
  1. DA3 monocular depth inference on SAM2-masked image
  2. Foreground-masked depth normalization (NumPy)
  3. Smoothstep distance-transform boundary falloff (prevents seam tearing)
  4. Front-face selective subdivision (extract -> subdivide -> seam-stitch merge)
  5. Orthographic UV projection + vectorized Z-displacement

All operations are in-memory. No file I/O is performed.
"""

from __future__ import annotations

import sys
import logging
from pathlib import Path
from typing import Optional, Union

import numpy as np
import scipy.ndimage
import torch
import trimesh
from PIL import Image

# ── DA3 path registration ────────────────────────────────────────────────────

_DA3_SRC = Path(__file__).parent.parent / "models" / "DepthAnythingV3" / "src"
if str(_DA3_SRC) not in sys.path and _DA3_SRC.exists():
    sys.path.insert(0, str(_DA3_SRC))

logger = logging.getLogger(__name__)

# ── DA3 Wrapper ──────────────────────────────────────────────────────────────


class DepthAnything3Wrapper:
    """
    Lightweight wrapper for Depth Anything 3 monocular depth inference.

    Uses the DA3 model backbone + InputProcessor/OutputProcessor directly,
    bypassing the full api.py which has heavy optional deps (pycolmap, open3d)
    that are not available on Python 3.14.

    Model auto-downloads from HuggingFace on first use (~700 MB for da3mono-large).

    Args:
        model_name: DA3 preset. 'da3mono-large' is best for single-image depth —
                    it predicts depth directly (not disparity), superior geometric accuracy.
        device: 'cuda' or 'cpu'. Defaults to CUDA if available.
    """

    _instance: Optional["DepthAnything3Wrapper"] = None  # module-level singleton

    def __init__(
        self,
        model_name: str = "da3mono-large",
        device: Optional[str] = None,
    ):
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        self.model_name = model_name
        self.model = None
        self.input_processor = None
        self.output_processor = None
        self._load()

    def _load(self):
        """Load DA3 model backbone + processors."""
        try:
            from depth_anything_3.cfg import load_config, create_object
            from depth_anything_3.registry import MODEL_REGISTRY
            from depth_anything_3.utils.io.input_processor import InputProcessor
            from depth_anything_3.utils.io.output_processor import OutputProcessor
            from huggingface_hub import hf_hub_download
        except ImportError as e:
            raise RuntimeError(
                "[DA3] Cannot import depth_anything_3. "
                "Ensure the repo is cloned at models/DepthAnythingV3 and installed via: "
                "python -m pip install -e models/DepthAnythingV3 --no-deps\n"
                f"Original error: {e}"
            )

        print(f"[DA3] Loading model '{self.model_name}'...")

        # Map preset to HuggingFace repo ID
        _HF_REPOS = {
            "da3mono-large":  "depth-anything/DA3MONO-LARGE",
            "da3-large":      "depth-anything/DA3-LARGE",
            "da3-base":       "depth-anything/DA3-BASE",
            "da3-small":      "depth-anything/DA3-SMALL",
        }
        hf_repo = _HF_REPOS.get(self.model_name, f"depth-anything/{self.model_name.upper()}")

        if self.model_name not in MODEL_REGISTRY:
            raise ValueError(
                f"Unknown model '{self.model_name}'. "
                f"Available: {list(MODEL_REGISTRY.keys())}"
            )

        config = load_config(MODEL_REGISTRY[self.model_name])
        net = create_object(config)

        print(f"[DA3] Fetching weights from '{hf_repo}'...")
        try:
            weights_path = hf_hub_download(repo_id=hf_repo, filename="model.safetensors")
        except Exception:
            weights_path = hf_hub_download(repo_id=hf_repo, filename="pytorch_model.bin")

        from safetensors.torch import load_file as load_safetensors
        state_dict = load_safetensors(weights_path, device="cpu")
        cleaned = {k.removeprefix("model."): v for k, v in state_dict.items()}
        net.load_state_dict(cleaned, strict=True)
        net.eval()
        net = net.to(self.device)

        self.model = net
        self.input_processor = InputProcessor()
        self.output_processor = OutputProcessor()
        print(f"[DA3] Model '{self.model_name}' ready on {self.device}.")

    @torch.inference_mode()
    def infer_depth(self, image_rgb: Image.Image) -> np.ndarray:
        """
        Run monocular depth inference on a single RGB PIL image.

        Returns:
            float32 numpy array [H, W].
            DA3 monocular series: higher value = CLOSER to camera.
        """
        imgs_cpu, _, _ = self.input_processor(
            [image_rgb],
            extrinsics=None,
            intrinsics=None,
            process_res=518,
            process_res_method="upper_bound_resize",
        )

        autocast_dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
        imgs = imgs_cpu.to(self.device, non_blocking=True)[None].float()  # (1,1,3,H,W)

        with torch.autocast(device_type=self.device, dtype=autocast_dtype):
            raw_output = self.model(imgs, None, None, [], False, False, "saddle_balanced")

        prediction = self.output_processor(raw_output)
        depth = prediction.depth[0].astype(np.float32)  # [H, W]

        # Resize to original image resolution if needed
        orig_h, orig_w = np.array(image_rgb).shape[:2]
        if depth.shape != (orig_h, orig_w):
            depth = np.array(
                Image.fromarray(depth).resize((orig_w, orig_h), Image.BILINEAR),
                dtype=np.float32,
            )

        return depth


# ── Public singleton accessor ────────────────────────────────────────────────


def get_depth_estimator(
    model_name: str = "da3mono-large",
    device: Optional[str] = None,
) -> DepthAnything3Wrapper:
    """Return a module-level singleton to avoid reloading the model per request."""
    if DepthAnything3Wrapper._instance is None:
        DepthAnything3Wrapper._instance = DepthAnything3Wrapper(model_name, device)
    return DepthAnything3Wrapper._instance


# ── Core geometry helpers ────────────────────────────────────────────────────

def unload_depth_estimator() -> None:
    instance = DepthAnything3Wrapper._instance
    DepthAnything3Wrapper._instance = None
    if instance is not None:
        instance.model = None
        instance.input_processor = None
        instance.output_processor = None


def _normalize_depth_foreground(raw_depth: np.ndarray, alpha_mask: np.ndarray) -> np.ndarray:
    """
    Normalize depth using only foreground pixel statistics.
    DA3 mono: higher = closer. Returns [0,1] float32, 1.0 = nearest point.
    """
    fg = raw_depth[alpha_mask > 127]
    if len(fg) == 0:
        return np.zeros_like(raw_depth)
    min_d, max_d = np.min(fg), np.max(fg)
    norm = (raw_depth - min_d) / (max_d - min_d + 1e-8)
    return np.clip(norm, 0.0, 1.0)


def _compute_boundary_falloff(alpha_mask: np.ndarray, falloff_pixels: int) -> np.ndarray:
    """
    Smoothstep [0,1] weight map via EDT distance transform.
    Vertices near the silhouette receive weight near 0 -> no tearing at seams.
    w = 3t^2 - 2t^3 (C1 continuous, no overshoot).
    """
    dist = scipy.ndimage.distance_transform_edt(alpha_mask > 127)
    t = np.clip(dist / max(falloff_pixels, 1), 0.0, 1.0)
    return (t ** 2) * (3.0 - 2.0 * t)


def _subdivide_front_faces(
    mesh: trimesh.Trimesh, normal_z_threshold: float = 0.1, max_edge: float = 0.02
) -> tuple:
    """
    Extract front-facing faces, subdivide them dynamically to match depth resolution, 
    then re-merge with back faces.
    """
    face_normals = mesh.face_normals
    front_mask = face_normals[:, 2] > normal_z_threshold
    back_mask = ~front_mask

    if not np.any(front_mask):
        return mesh.copy(), np.array([], dtype=int)

    # Subdivide front faces dynamically
    front_faces = mesh.faces[front_mask]
    front_verts_new, front_faces_new = trimesh.remesh.subdivide_to_size(
        mesh.vertices, front_faces, max_edge=max_edge, max_iter=8
    )

    # Keep back faces as-is using original vertices
    back_faces = mesh.faces[back_mask]
    back_mesh = trimesh.Trimesh(vertices=mesh.vertices, faces=back_faces, process=False)
    front_mesh = trimesh.Trimesh(vertices=front_verts_new, faces=front_faces_new, process=False)

    # Concatenate and stitch seam via merge_vertices (heals T-junctions)
    merged = trimesh.util.concatenate([back_mesh, front_mesh])
    merged.merge_vertices(digits_vertex=6)
    merged.fix_normals()

    front_vert_idx = np.where(merged.vertex_normals[:, 2] > normal_z_threshold)[0]
    return merged, front_vert_idx


def _project_depth_onto_vertices(
    mesh: trimesh.Trimesh,
    front_vert_idx: np.ndarray,
    final_depth: np.ndarray,
    extrusion_scale: float,
) -> trimesh.Trimesh:
    """
    Orthographic UV projection: map depth map onto front-facing vertices, then
    apply vectorized Z-displacement scaled by extrusion_scale.

    UV convention:
        u = normalize(X) -> image column  (left to right)
        v = 1-normalize(Y) -> image row   (Y-up 3D -> V-down image)
    """
    if len(front_vert_idx) == 0:
        return mesh

    verts_pos = mesh.vertices[front_vert_idx]
    min_x, max_x = verts_pos[:, 0].min(), verts_pos[:, 0].max()
    min_y, max_y = verts_pos[:, 1].min(), verts_pos[:, 1].max()

    H, W = final_depth.shape
    u = (verts_pos[:, 0] - min_x) / (max_x - min_x + 1e-8) * (W - 1)
    v = (1.0 - (verts_pos[:, 1] - min_y) / (max_y - min_y + 1e-8)) * (H - 1)

    # Bilinear sampling: scipy expects [row, col]
    sampled = scipy.ndimage.map_coordinates(
        final_depth, np.vstack([v, u]), order=1, mode="nearest"
    ).astype(np.float32)

    mesh.vertices[front_vert_idx, 2] += sampled * extrusion_scale
    return mesh


# ── Main public function ─────────────────────────────────────────────────────


def apply_frontal_bas_relief(
    mesh: trimesh.Trimesh,
    image_rgba: Union[Image.Image, np.ndarray],
    depth_estimator: Optional[DepthAnything3Wrapper] = None,
    extrusion_scale: float = 0.05,
    falloff_pixels: int = 20,
    normal_z_threshold: float = 0.1,
) -> trimesh.Trimesh:
    """
    Bake high-frequency frontal bas-relief into a Hunyuan3D mesh using DA3 depth.

    Args:
        mesh:              The Hunyuan3D base mesh (trimesh.Trimesh).
        image_rgba:        SAM 2 masked subject image. RGBA preferred (alpha = subject mask).
                           RGB is also accepted and treated as fully-opaque foreground.
        depth_estimator:   Pre-loaded DA3 wrapper. If None, loads singleton automatically.
        extrusion_scale:   Maximum Z-displacement relative to mesh size. Default 0.05 (5% of mesh max extent).
        falloff_pixels:    EDT boundary fade distance in pixels. Default 20.
        normal_z_threshold: Minimum vertex normal Z to be classified as "front-facing".

    Returns:
        trimesh.Trimesh with bas-relief geometry baked into the front surface.
    """
    # ── 0. Input normalization ────────────────────────────────────────────────
    if isinstance(image_rgba, np.ndarray):
        image_rgba = Image.fromarray(image_rgba)

    # Gracefully accept RGB by synthesizing full-opacity alpha
    if image_rgba.mode == "RGB":
        logger.warning("[BasRelief] No alpha channel — treating full image as foreground.")
        rgba_arr = np.array(image_rgba.convert("RGBA"))
        rgba_arr[:, :, 3] = 255
        image_rgba = Image.fromarray(rgba_arr, "RGBA")
    elif image_rgba.mode != "RGBA":
        image_rgba = image_rgba.convert("RGBA")

    image_rgb = image_rgba.convert("RGB")
    alpha_mask = np.array(image_rgba)[:, :, 3]

    # ── 1. DA3 depth inference ────────────────────────────────────────────────
    if depth_estimator is None:
        depth_estimator = get_depth_estimator()

    print("[BasRelief] Running Depth Anything 3 inference...")
    raw_depth = depth_estimator.infer_depth(image_rgb)

    if not np.any(alpha_mask > 127):
        logger.warning("[BasRelief] Alpha mask is fully transparent. Returning original mesh.")
        return mesh

    # ── 2. Normalize + boundary falloff ──────────────────────────────────────
    # DA3 mono: higher = closer. Preserve sign convention (no inversion needed).
    norm_depth = _normalize_depth_foreground(raw_depth, alpha_mask)

    print("[BasRelief] Computing smoothstep boundary falloff...")
    weight_map = _compute_boundary_falloff(alpha_mask, falloff_pixels)

    # Zero-out background to prevent invalid depth bleeding into mesh
    final_depth = norm_depth * weight_map
    final_depth[alpha_mask <= 127] = 0.0

    # ── 3. Selective subdivision ──────────────────────────────────────────────
    current_mesh = mesh.copy()

    print("[BasRelief] Subdividing front faces dynamically based on depth map resolution...")
    face_normals = mesh.face_normals
    front_mask = face_normals[:, 2] > normal_z_threshold
    if np.any(front_mask):
        front_verts_idx = np.unique(mesh.faces[front_mask])
        front_verts = mesh.vertices[front_verts_idx]
        w_3d = front_verts[:, 0].max() - front_verts[:, 0].min()
        h_3d = front_verts[:, 1].max() - front_verts[:, 1].min()
        
        H, W = final_depth.shape
        # Target ~2 pixels per 3D edge to capture detail without blowing up polycount
        max_edge = min(w_3d / W, h_3d / H) * 2.0
        # Bound to avoid infinite subdivision on tiny meshes
        max_edge = max(max_edge, mesh.extents.max() * 0.005)
    else:
        max_edge = 0.05

    current_mesh, front_vert_idx = _subdivide_front_faces(current_mesh, normal_z_threshold, max_edge=max_edge)

    if len(front_vert_idx) == 0:
        logger.warning("[BasRelief] No front-facing vertices found. Returning subdivided mesh.")
        return current_mesh

    # ── 4. Orthographic projection + Z-displacement ───────────────────────────
    relative_scale = extrusion_scale * current_mesh.extents.max()
    print(f"[BasRelief] Displacing {len(front_vert_idx)} vertices (scale={relative_scale:.4f})...")
    current_mesh = _project_depth_onto_vertices(
        current_mesh, front_vert_idx, final_depth, relative_scale
    )

    # ── 5. Final cleanup ──────────────────────────────────────────────────────
    current_mesh.fix_normals()
    print("[BasRelief] Frontal bas-relief complete.")
    return current_mesh


# ── Standalone smoke test ─────────────────────────────────────────────────────

if __name__ == "__main__":
    print("frontal_bas_relief.py — Genie 3D")
    print("Provides apply_frontal_bas_relief() for in-memory mesh post-processing.")
    try:
        from depth_anything_3.model.da3 import DepthAnything3Net
        from depth_anything_3.registry import MODEL_REGISTRY
        print(f"[OK] DA3 importable. Models: {list(MODEL_REGISTRY.keys())}")
    except ImportError as e:
        print(f"[WARN] DA3 not importable: {e}")
        print("       Run: python -m pip install -e models/DepthAnythingV3 --no-deps")
