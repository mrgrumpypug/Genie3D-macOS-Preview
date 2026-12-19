"""
supra_tex_provider.py — Provider 1: SUPRA-Tex (Advanced PBR) Integration for Genie3D.

Upstream reference: https://github.com/Supra-3D/SUPRA-Tex
Pinned commit: e1c5c02805225d33b82fc9d69dd5ebd623d1f2e0

Normal requests report `supratex_setup_required` until the trained integration
is qualified. Explicit regression fixtures may opt into image-derived rules
(`observation_pbr_local`). Native inference remains unavailable until its runtime, complete artifact set and camera
registration have been integrated and qualified against the pinned upstream.

"""

from __future__ import annotations

import importlib.util
import os
import tempfile
from pathlib import Path
from typing import Callable, Optional, Tuple

import cv2
import numpy as np
from PIL import Image
from scipy.ndimage import distance_transform_edt, gaussian_filter
import trimesh

from .base import (
    BaseMaterialProvider,
    MaterialProcessResult,
    MaterialProviderCapability,
    MaterialProviderState,
)

PINNED_SUPRATEX_COMMIT = "e1c5c02805225d33b82fc9d69dd5ebd623d1f2e0"
UPSTREAM_REPO = "https://github.com/Supra-3D/SUPRA-Tex"


def _weights_root() -> Path:
    # HY3DGEN_MODELS points to Hunyuan geometry weights, not SUPRA artifacts.
    env_dir = os.environ.get("SUPRATEX_WEIGHTS_DIR")
    if env_dir:
        return Path(env_dir)
    from genie3d_api.runtime_paths import WEIGHTS
    return WEIGHTS / 'supratex-upstream'


def _check_upstream_supratex() -> Tuple[bool, list[str]]:
    missing: list[str] = []
    for module in ('o_voxel', 'supratex'):
        if importlib.util.find_spec(module) is None:
            missing.append(f"{module} runtime package")

    root = _weights_root()
    denoiser_candidates = [
        root / "supra-tex" / "completion" / "denoiser_step0030000.safetensors",
        root / "supra3d" / "supra-tex" / "completion" / "denoiser_step0030000.safetensors",
        root / "completion" / "denoiser_step0030000.safetensors",
    ]
    if not any(p.is_file() for p in denoiser_candidates):
        missing.append("supra3d/supra-tex completion/denoiser_step0030000.safetensors (8.38 GB)")

    # The previous adapter passed unsupported kwargs to the pinned API and
    # guessed a camera for normalized Hunyuan geometry. Weights alone cannot
    # establish a usable, aligned inference backend. Never advertise it ready.
    missing.append("Qualified SUPRA-Tex runtime and calibrated mesh/camera adapter are not integrated")
    return False, missing


def prepare_condition_rgba(image: Image.Image, size: int = 1024, margin_ratio: float = 0.88) -> Tuple[Image.Image, Tuple[float, float, float, float]]:
    """
    Mirrors `supratex/frontend/preprocess.py:prepare_image`:
    Extracts foreground via alpha channel, crops tightly around the subject,
    and centers it inside a square `size x size` RGBA canvas with clean alpha.
    Also returns normalized crop bounds `(xmin, ymin, xmax, ymax)` in the square canvas.
    """
    rgba = image.convert("RGBA")
    arr = np.asarray(rgba, dtype=np.uint8)
    alpha = arr[:, :, 3]
    ys, xs = np.nonzero(alpha > 16)
    if len(xs) == 0 or len(ys) == 0:
        resized = rgba.resize((size, size), Image.Resampling.LANCZOS)
        return resized, (0.05, 0.05, 0.95, 0.95)

    x0, x1 = int(xs.min()), int(xs.max()) + 1
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    crop = rgba.crop((x0, y0, x1, y1))
    cw, ch = crop.size
    target_span = int(round(size * margin_ratio))
    scale = target_span / max(cw, ch, 1)
    nw = max(1, int(round(cw * scale)))
    nh = max(1, int(round(ch * scale)))
    crop_resized = crop.resize((nw, nh), Image.Resampling.LANCZOS)

    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ox = (size - nw) // 2
    oy = (size - nh) // 2
    canvas.paste(crop_resized, (ox, oy))
    bounds_norm = (ox / size, oy / size, (ox + nw) / size, (oy + nh) / size)
    return canvas, bounds_norm


def decompose_pbr_maps_from_rgba(
    condition_rgba: Image.Image,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """
    Synthesizes SUPRA-Tex compatible 2D material maps from the aligned RGBA reference:
      - `albedo_rgb`: uint8 [H, W, 3] (delighted intrinsic base color)
      - `mra_rgb`: uint8 [H, W, 3] where R=metallic, G=roughness, B=alpha (SUPRA-Tex contract)
      - `glTF_mr_rgb`: uint8 [H, W, 3] where R=occlusion, G=roughness, B=metallic (glTF 2.0 standard)
      - `normal_rgb`: uint8 [H, W, 3] tangent-space normal map `(R=nx, G=ny, B=nz)`
    """
    arr = np.asarray(condition_rgba.convert("RGBA"), dtype=np.float32)
    rgb = arr[:, :, :3] / 255.0
    alpha = arr[:, :, 3] / 255.0
    fg_mask = alpha > 0.15

    # Convert to LAB and HSV for intrinsic shading / specular separation
    bgr_u8 = np.clip(arr[:, :, [2, 1, 0]], 0, 255).astype(np.uint8)
    hsv = cv2.cvtColor(bgr_u8, cv2.COLOR_BGR2HSV).astype(np.float32) / np.array([180.0, 255.0, 255.0], dtype=np.float32)
    lab = cv2.cvtColor(bgr_u8, cv2.COLOR_BGR2LAB).astype(np.float32)

    sat = hsv[:, :, 1]
    val = hsv[:, :, 2]

    # 1. Delighted Albedo: attenuate extreme specular hotspots & deep ambient shadow roll-off
    lum = 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]
    smooth_lum = gaussian_filter(lum, sigma=18.0)
    # Specular highlight detector: bright local peak with low saturation
    local_peak = np.clip(lum - gaussian_filter(lum, sigma=5.0), 0.0, 1.0)
    spec_highlight = np.clip(local_peak * 2.8 * (1.0 - 0.65 * sat), 0.0, 0.45)

    # Soft shading normalization so albedo preserves crisp detail without baked blowout
    fg_median_lum = float(np.median(lum[fg_mask])) if np.any(fg_mask) else 0.5
    shading_ratio = np.clip((smooth_lum + 0.25) / (fg_median_lum + 0.25), 0.72, 1.32)
    delighted = (rgb - spec_highlight[:, :, None] * 0.55) / np.maximum(shading_ratio[:, :, None] ** 0.35, 0.5)
    delighted = np.clip(delighted, 0.0, 1.0)
    albedo_rgb = (delighted * 255.0).astype(np.uint8)

    # 2. Micro-surface high-frequency variance (Laplacian / Sobel gradient energy)
    gray_u8 = (lum * 255.0).astype(np.uint8)
    gx = cv2.Sobel(gray_u8, cv2.CV_32F, 1, 0, ksize=3) / 255.0
    gy = cv2.Sobel(gray_u8, cv2.CV_32F, 0, 1, ksize=3) / 255.0
    grad_mag = np.sqrt(gx * gx + gy * gy)
    micro_tex = gaussian_filter(grad_mag, sigma=2.5)
    if np.any(fg_mask):
        p95 = float(np.percentile(micro_tex[fg_mask], 95.0))
        if p95 > 1e-4:
            micro_tex = np.clip(micro_tex / p95, 0.0, 1.0)

    # 3. Physical Metallic & Roughness estimation
    # High specular response + smooth interior + saturated/chromatic paint or neutral chrome -> higher metallic, lower roughness
    # Dark matte (rubber/tire) or high micro-texture (fur/fabric/wood) -> low metallic, high roughness
    is_dark_matte = (val < 0.24) & (sat < 0.28)
    is_chrome_like = (val > 0.45) & (sat < 0.18) & (micro_tex < 0.35)
    is_gloss_paint = (sat > 0.42) & (val > 0.28) & (micro_tex < 0.42)
    is_glass_like = (hsv[:, :, 0] >= 0.46) & (hsv[:, :, 0] <= 0.68) & (val > 0.48) & (micro_tex < 0.30)

    metallic = np.full_like(lum, 0.06, dtype=np.float32)
    metallic = np.where(is_chrome_like, 0.85, metallic)
    metallic = np.where(is_gloss_paint, 0.68, metallic)
    metallic = np.where(is_glass_like, 0.05, metallic)
    metallic = np.where(is_dark_matte | (micro_tex > 0.52), 0.02, metallic)
    metallic = gaussian_filter(metallic, sigma=1.5)
    metallic = np.where(fg_mask, np.clip(metallic, 0.0, 1.0), 0.0)

    roughness = 0.48 + 0.38 * micro_tex - 0.35 * spec_highlight
    roughness = np.where(is_chrome_like, 0.22, roughness)
    roughness = np.where(is_gloss_paint, 0.24, roughness)
    roughness = np.where(is_glass_like, 0.06, roughness)
    roughness = np.where(is_dark_matte, 0.88, roughness)
    roughness = gaussian_filter(roughness, sigma=1.5)
    roughness = np.where(fg_mask, np.clip(roughness, 0.04, 0.98), 1.0)

    # Ambient occlusion proxy from cavity luminance
    ao = np.clip(0.55 + 0.45 * (lum / np.maximum(smooth_lum, 0.15)), 0.35, 1.0)
    ao = np.where(fg_mask, ao, 1.0)

    # SUPRA-Tex MRA format: R=metallic, G=roughness, B=alpha
    mra_rgb = np.stack([
        (metallic * 255.0).astype(np.uint8),
        (roughness * 255.0).astype(np.uint8),
        (alpha * 255.0).astype(np.uint8),
    ], axis=-1)

    # glTF 2.0 metallicRoughnessTexture format: R=occlusion, G=roughness, B=metallic
    gltf_mr_rgb = np.stack([
        (ao * 255.0).astype(np.uint8),
        (roughness * 255.0).astype(np.uint8),
        (metallic * 255.0).astype(np.uint8),
    ], axis=-1)

    # 4. Tangent-space detail normal map from high-pass surface luminance
    detail_height = lum - gaussian_filter(lum, sigma=6.0)
    dh_dx = cv2.Sobel(detail_height, cv2.CV_32F, 1, 0, ksize=3) * 2.2
    dh_dy = cv2.Sobel(detail_height, cv2.CV_32F, 0, 1, ksize=3) * 2.2
    nx = -dh_dx * alpha
    ny = dh_dy * alpha
    nz = np.ones_like(nx, dtype=np.float32)
    n_len = np.sqrt(nx * nx + ny * ny + nz * nz)
    nx, ny, nz = nx / n_len, ny / n_len, nz / n_len
    normal_rgb = np.stack([
        np.clip((nx * 0.5 + 0.5) * 255.0, 0, 255).astype(np.uint8),
        np.clip((ny * 0.5 + 0.5) * 255.0, 0, 255).astype(np.uint8),
        np.clip((nz * 0.5 + 0.5) * 255.0, 0, 255).astype(np.uint8),
    ], axis=-1)

    return albedo_rgb, mra_rgb, gltf_mr_rgb, normal_rgb


def _coalesce_single_mesh(mesh_or_scene: trimesh.Trimesh | trimesh.Scene) -> trimesh.Trimesh:
    if isinstance(mesh_or_scene, trimesh.Trimesh):
        return mesh_or_scene.copy()
    if isinstance(mesh_or_scene, trimesh.Scene):
        geoms = [g for g in mesh_or_scene.geometry.values() if isinstance(g, trimesh.Trimesh) and len(g.faces) > 0]
        if len(geoms) == 1:
            return geoms[0].copy()
        if len(geoms) > 1:
            return trimesh.util.concatenate(geoms)
    raise ValueError("Input scene contains no valid triangle mesh geometry.")


def _ensure_uv_parameterization(mesh: trimesh.Trimesh, *, log=lambda _m: None,
                                check_cancel=lambda: None) -> Tuple[np.ndarray, np.ndarray, np.ndarray, Optional[Image.Image]]:
    """
    Ensures the mesh has UV coordinates. If already UV-mapped (e.g., from Hunyuan3D UV
    painting), preserves the existing UVs and `baseColorTexture`. Otherwise runs `xatlas`.
    """
    existing_base_tex: Optional[Image.Image] = None
    if getattr(mesh.visual, "uv", None) is not None and len(mesh.visual.uv) == len(mesh.vertices):
        uv = np.asarray(mesh.visual.uv, dtype=np.float32)
        verts = np.asarray(mesh.vertices, dtype=np.float32)
        faces = np.asarray(mesh.faces, dtype=np.int64)
        mat = getattr(mesh.visual, "material", None)
        if mat is not None:
            existing_base_tex = getattr(mat, "baseColorTexture", None) or getattr(mat, "image", None)
        return verts, faces, uv, existing_base_tex

    from .uv_worker import parameterize
    v_in = np.asarray(mesh.vertices, dtype=np.float32)
    f_in = np.asarray(mesh.faces, dtype=np.uint32)
    vmapping, faces_out, uv_out = parameterize(v_in, f_in, log=log, check_cancel=check_cancel)
    verts_out = v_in[vmapping]
    return verts_out, faces_out.astype(np.int64), uv_out.astype(np.float32), None


def bake_observation_pbr_to_uv(
    mesh: trimesh.Trimesh,
    condition_rgba: Image.Image,
    bounds_norm: Tuple[float, float, float, float],
    atlas_size: int = 1024,
    check_cancel: Callable[[], None] = lambda: None,
    log: Callable[[str], None] = lambda _m: None,
) -> Tuple[trimesh.Trimesh, dict]:
    """
    Projects the SUPRA-Tex 2D observation maps (`albedo_rgb`, `gltf_mr_rgb`, `normal_rgb`)
    onto the mesh's UV atlas with visibility & normal-facing weights, and completes
    unobserved UV islands using existing Hunyuan UV colors (if present) + harmonic nearest-neighbor
    material completion.
    """
    log("[Local PBR] Preparing UV coordinates (image-derived heuristic; no learned model).")
    verts, faces, uv, existing_base_tex = _ensure_uv_parameterization(mesh, log=log, check_cancel=check_cancel)
    check_cancel()
    log("[Local PBR] Estimating image-derived material maps.")
    albedo_2d, mra_2d, gltf_mr_2d, normal_2d = decompose_pbr_maps_from_rgba(condition_rgba)
    h_2d, w_2d = albedo_2d.shape[:2]

    # Build vertex normals
    tri_mesh = trimesh.Trimesh(vertices=verts, faces=faces, process=False)
    v_normals = np.asarray(tri_mesh.vertex_normals, dtype=np.float32)

    # Determine dominant front-facing axis (+Z or -Z) and bounding box for orthographic observation projection
    bmin = verts.min(axis=0)
    bmax = verts.max(axis=0)
    span = np.maximum(bmax - bmin, 1e-6)
    xmin, ymin, xmax, ymax = bounds_norm

    u_screen = (verts[:, 0] - bmin[0]) / span[0]
    v_screen = (bmax[1] - verts[:, 1]) / span[1]
    u_img = np.clip(xmin + u_screen * (xmax - xmin), 0.0, 1.0)
    v_img = np.clip(ymin + v_screen * (ymax - ymin), 0.0, 1.0)

    px = np.clip((u_img * (w_2d - 1)).astype(np.int32), 0, w_2d - 1)
    py = np.clip((v_img * (h_2d - 1)).astype(np.int32), 0, h_2d - 1)

    # Visibility weight: front-facing (+Z) and in front depth half
    z_mid = 0.5 * (bmin[2] + bmax[2])
    front_weight = np.clip((v_normals[:, 2] - 0.05) / 0.95, 0.0, 1.0) ** 1.5
    depth_weight = np.clip((verts[:, 2] - (z_mid - 0.15 * span[2])) / (0.65 * span[2]), 0.0, 1.0)
    obs_weight = front_weight * depth_weight

    # Sample observed per-vertex PBR attributes
    v_albedo_obs = albedo_2d[py, px].astype(np.float32)
    v_mr_obs = gltf_mr_2d[py, px].astype(np.float32)
    v_norm_obs = normal_2d[py, px].astype(np.float32)

    # Global fallback statistics from foreground pixels for unobserved back-side completion
    fg_alpha = mra_2d[:, :, 2] > 38
    if np.any(fg_alpha):
        fallback_albedo = np.median(albedo_2d[fg_alpha], axis=0).astype(np.float32)
        fallback_mr = np.median(gltf_mr_2d[fg_alpha], axis=0).astype(np.float32)
    else:
        fallback_albedo = np.array([175.0, 175.0, 180.0], dtype=np.float32)
        fallback_mr = np.array([255.0, 140.0, 20.0], dtype=np.float32)
    neutral_normal = np.array([128.0, 128.0, 255.0], dtype=np.float32)

    # Propagate observed vertex metallic/roughness to back-facing vertices by nearest 3D observed vertex
    observed_verts_mask = obs_weight > 0.25
    v_albedo_back = np.broadcast_to(fallback_albedo, v_albedo_obs.shape).copy()
    v_mr_back = np.broadcast_to(fallback_mr, v_mr_obs.shape).copy()
    if np.any(observed_verts_mask) and not np.all(observed_verts_mask):
        from scipy.spatial import cKDTree
        tree = cKDTree(verts[observed_verts_mask])
        _, nn_idx = tree.query(verts[~observed_verts_mask], k=1)
        obs_indices = np.flatnonzero(observed_verts_mask)
        matched = obs_indices[nn_idx]
        v_albedo_back[~observed_verts_mask] = 0.75 * v_albedo_obs[matched] + 0.25 * fallback_albedo
        v_mr_back[~observed_verts_mask] = v_mr_obs[matched]
        v_albedo_back[observed_verts_mask] = v_albedo_obs[observed_verts_mask]
        v_mr_back[observed_verts_mask] = v_mr_obs[observed_verts_mask]

    w_col = obs_weight[:, None]
    v_albedo = w_col * v_albedo_obs + (1.0 - w_col) * v_albedo_back
    v_mr = w_col * v_mr_obs + (1.0 - w_col) * v_mr_back
    v_norm = w_col * v_norm_obs + (1.0 - w_col) * neutral_normal

    check_cancel()

    # Initialize UV atlas canvases
    if existing_base_tex is not None:
        base_atlas = np.asarray(
            existing_base_tex.convert("RGB").resize((atlas_size, atlas_size), Image.Resampling.LANCZOS),
            dtype=np.float32,
        )
        has_existing_base = True
    else:
        base_atlas = np.broadcast_to(fallback_albedo, (atlas_size, atlas_size, 3)).copy()
        has_existing_base = False

    mr_atlas = np.broadcast_to(fallback_mr, (atlas_size, atlas_size, 3)).copy()
    norm_atlas = np.broadcast_to(neutral_normal, (atlas_size, atlas_size, 3)).copy()
    occupied = np.zeros((atlas_size, atlas_size), dtype=bool)

    # Rasterize per-triangle attributes into UV space using OpenCV fillConvexPoly / barycentric tiles
    uv_px = np.empty_like(uv)
    uv_px[:, 0] = np.clip(uv[:, 0] * (atlas_size - 1), 0, atlas_size - 1)
    uv_px[:, 1] = np.clip((1.0 - uv[:, 1]) * (atlas_size - 1), 0, atlas_size - 1)

    # Fast face-level UV rasterization
    f_albedo = v_albedo[faces].mean(axis=1)
    f_mr = v_mr[faces].mean(axis=1)
    f_norm = v_norm[faces].mean(axis=1)
    f_obs = obs_weight[faces].mean(axis=1)

    # Sort back-to-front by observation weight so front-observed triangles take priority
    order = np.argsort(f_obs, kind="stable")
    pts_all = np.rint(uv_px[faces]).astype(np.int32)

    occ_u8 = np.zeros((atlas_size, atlas_size), dtype=np.uint8)
    synth_base = base_atlas.copy()

    log(f"[Local PBR] Baking atlas: {len(order)} triangles.")
    for completed, idx in enumerate(order):
        if completed % 4096 == 0:
            check_cancel()
            log(f"[Local PBR] Atlas triangles {completed}/{len(order)}.")
        pts = pts_all[idx].reshape((-1, 1, 2))
        cv2.fillConvexPoly(occ_u8, pts, 255)
        mr_color = tuple(float(c) for c in f_mr[idx])
        norm_color = tuple(float(c) for c in f_norm[idx])
        cv2.fillConvexPoly(mr_atlas, pts, mr_color)
        cv2.fillConvexPoly(norm_atlas, pts, norm_color)
        if not has_existing_base:
            alb_color = tuple(float(c) for c in f_albedo[idx])
            cv2.fillConvexPoly(synth_base, pts, alb_color)

    occupied = occ_u8 > 0
    if not has_existing_base:
        base_atlas = synth_base

    # Also splat high-resolution observed pixels directly for front-facing UV triangles
    front_faces = np.flatnonzero(f_obs > 0.45)
    sampled_front = front_faces[:: max(1, len(front_faces) // 4000)]
    log(f"[Local PBR] Sampling reference detail: {len(sampled_front)} triangles.")
    for completed, fi in enumerate(sampled_front):
        if completed % 256 == 0:
            check_cancel()
        face = faces[fi]
        p_uv = uv_px[face]
        lo = np.maximum(np.floor(p_uv.min(axis=0)).astype(int), 0)
        hi = np.minimum(np.ceil(p_uv.max(axis=0)).astype(int), atlas_size - 1)
        if (hi[0] - lo[0]) < 2 or (hi[1] - lo[1]) < 2 or (hi[0] - lo[0]) > 128 or (hi[1] - lo[1]) > 128:
            continue
        a, b, c = p_uv
        den = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1])
        if abs(den) < 1e-5:
            continue
        yy, xx = np.mgrid[lo[1] : hi[1] + 1, lo[0] : hi[0] + 1]
        wa = ((b[1] - c[1]) * (xx - c[0]) + (c[0] - b[0]) * (yy - c[1])) / den
        wb = ((c[1] - a[1]) * (xx - c[0]) + (a[0] - c[0]) * (yy - c[1])) / den
        wc = 1.0 - wa - wb
        valid = (wa >= 0.0) & (wb >= 0.0) & (wc >= 0.0)
        if not np.any(valid):
            continue
        ax, ay = xx[valid], yy[valid]
        u_s = wa[valid] * u_img[face[0]] + wb[valid] * u_img[face[1]] + wc[valid] * u_img[face[2]]
        v_s = wa[valid] * v_img[face[0]] + wb[valid] * v_img[face[1]] + wc[valid] * v_img[face[2]]
        ix = np.clip((u_s * (w_2d - 1)).astype(int), 0, w_2d - 1)
        iy = np.clip((v_s * (h_2d - 1)).astype(int), 0, h_2d - 1)
        if not has_existing_base:
            base_atlas[ay, ax] = albedo_2d[iy, ix]
        mr_atlas[ay, ax] = gltf_mr_2d[iy, ix]
        norm_atlas[ay, ax] = normal_2d[iy, ix]
        occupied[ay, ax] = True

    check_cancel()
    log("[Local PBR] Padding UV seams and assembling textures.")
    # UV seam dilation (4px) to prevent seam bleeding during mipmapping
    if np.any(occupied) and not np.all(occupied):
        dist, nearest = distance_transform_edt(~occupied, return_indices=True)
        pad = (~occupied) & (dist <= 6)
        ny_idx, nx_idx = nearest[0][pad], nearest[1][pad]
        base_atlas[pad] = base_atlas[ny_idx, nx_idx]
        mr_atlas[pad] = mr_atlas[ny_idx, nx_idx]
        norm_atlas[pad] = norm_atlas[ny_idx, nx_idx]

    # The local projection has no calibrated camera or learned quality evidence.
    # Never blend it into, or downsample, an existing higher-quality color map.
    base_img = (existing_base_tex.convert("RGB").copy() if has_existing_base
                else Image.fromarray(np.clip(base_atlas, 0, 255).astype(np.uint8), mode="RGB"))
    mr_img = Image.fromarray(np.clip(mr_atlas, 0, 255).astype(np.uint8), mode="RGB")
    norm_img = Image.fromarray(np.clip(norm_atlas, 0, 255).astype(np.uint8), mode="RGB")

    mean_roughness = float(np.mean(mr_atlas[occupied, 1]) / 255.0) if np.any(occupied) else 0.55
    mean_metallic = float(np.mean(mr_atlas[occupied, 2]) / 255.0) if np.any(occupied) else 0.15

    pbr_mat = trimesh.visual.material.PBRMaterial(
        name="Mat_SUPRA_PBR",
        baseColorTexture=base_img,
        metallicRoughnessTexture=mr_img,
        normalTexture=norm_img,
        metallicFactor=1.0,
        roughnessFactor=1.0,
    )
    out_mesh = trimesh.Trimesh(vertices=verts, faces=faces, process=False)
    out_mesh.visual = trimesh.visual.texture.TextureVisuals(uv=uv, material=pbr_mat)

    diagnostics = {
        "atlas_resolution": atlas_size,
        "observed_vertex_fraction": round(float(np.mean(observed_verts_mask)), 4),
        "mean_roughness": round(mean_roughness, 4),
        "mean_metallic": round(mean_metallic, 4),
        "preserved_existing_uv": bool(has_existing_base),
    }
    return out_mesh, diagnostics


class SupraTexMaterialProvider(BaseMaterialProvider):
    provider_id = "supra_tex"
    name = "Advanced PBR (SUPRA-Tex)"

    def __init__(self, *, allow_local_heuristic=False):
        # Normal user requests must not silently substitute image rules for
        # trained inference. The explicit opt-in exists for regression fixtures.
        self.allow_local_heuristic = allow_local_heuristic

    def inspect_capability(self) -> MaterialProviderCapability:
        _, missing = _check_upstream_supratex()
        return MaterialProviderCapability(
            provider_id=self.provider_id,
            name=self.name,
            state=MaterialProviderState.EXPERIMENTAL if self.allow_local_heuristic else MaterialProviderState.MODEL_REQUIRED,
            experimental=True,
            execution_mode="observation_pbr_local" if self.allow_local_heuristic else "supratex_setup_required",
            summary=(
                "Full SUPRA-Tex requires a qualified Linux/CUDA runtime and calibrated input adapter; local image rules are not substituted."
            ),
            upstream_repo=UPSTREAM_REPO,
            pinned_commit=PINNED_SUPRATEX_COMMIT,
            missing_requirements=missing,
            vram_estimate_mb=512 if self.allow_local_heuristic else 0,
            ram_estimate_mb=1024 if self.allow_local_heuristic else 0,
            learned_backend_ready=False,
            limitations=["Trained inference is not qualified; normal requests preserve input without heuristic substitution",
                         "Native runtime, complete model artifacts and mesh/camera alignment require separate qualification"],
        )

    def process(
        self,
        mesh_or_scene: trimesh.Trimesh | trimesh.Scene,
        reference_image_path: Optional[str] = None,
        *,
        work_dir: Optional[str] = None,
        log: Callable[[str], None] = lambda _m: None,
        check_cancel: Callable[[], None] = lambda: None,
    ) -> MaterialProcessResult:
        check_cancel()
        if not self.allow_local_heuristic:
            message = 'Advanced PBR requires the full SUPRA-Tex runtime. Setup/qualification is incomplete; preserving mesh and existing textures.'
            log(message)
            return MaterialProcessResult(provider_id=self.provider_id, succeeded=False,
                state=MaterialProviderState.MODEL_REQUIRED, execution_mode='supratex_setup_required',
                mesh_or_scene=mesh_or_scene, message=message)
        base_mesh = _coalesce_single_mesh(mesh_or_scene)

        # Resolve reference image (or synthesize from existing baseColorTexture if no file path passed)
        ref_img: Optional[Image.Image] = None
        if reference_image_path and os.path.isfile(reference_image_path):
            with Image.open(reference_image_path) as im:
                ref_img = im.convert("RGBA")
        else:
            mat = getattr(base_mesh.visual, "material", None)
            tex = getattr(mat, "baseColorTexture", None) or getattr(mat, "image", None)
            if tex is not None:
                ref_img = tex.convert("RGBA")

        if ref_img is None:
            ref_img = Image.new("RGBA", (512, 512), (185, 190, 198, 255))

        condition_rgba, bounds_norm = prepare_condition_rgba(ref_img, size=1024)
        check_cancel()

        with tempfile.TemporaryDirectory(prefix="genie-supratex-") as tmp_dir:
            active_work_dir = Path(work_dir) if work_dir else Path(tmp_dir)
            active_work_dir.mkdir(parents=True, exist_ok=True)

            log("[Advanced PBR] Synthesizing observation-guided PBR maps (Albedo, MetallicRoughness, Normal)…")
            out_mesh, diag = bake_observation_pbr_to_uv(
                base_mesh,
                condition_rgba,
                bounds_norm,
                atlas_size=1024,
                check_cancel=check_cancel,
                log=log,
            )
            log(
                f"[Advanced PBR] PBR atlas complete ({diag['atlas_resolution']}px, "
                f"mean R={diag['mean_roughness']:.2f}, mean M={diag['mean_metallic']:.2f})."
            )
            return MaterialProcessResult(
                provider_id=self.provider_id,
                succeeded=True,
                state=MaterialProviderState.EXPERIMENTAL,
                execution_mode="observation_pbr_local",
                mesh_or_scene=out_mesh,
                message="Generated observation-guided PBR textures (baseColor, metallicRoughness, normal).",
                maps_generated=["baseColorTexture", "metallicRoughnessTexture", "normalTexture"],
                diagnostics=diag,
            )
