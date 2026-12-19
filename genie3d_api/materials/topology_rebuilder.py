"""Semantic material classification, clean PBR synthesis, and 3D topology rebuilding."""
from __future__ import annotations

from typing import Any

import cv2
import numpy as np
from scipy.ndimage import distance_transform_edt
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra
import trimesh


SEMANTIC_MATERIAL_CATALOG: dict[str, dict[str, Any]] = {
    'fur': {
        'label': 'Fur',
        'roughness': 0.86,
        'metallic': 0.0,
        'opacity': 1.0,
        'default_relief': 0.65,
        'taubin_iterations': 0,
    },
    'metal': {
        'label': 'Metal',
        'roughness': 0.20,
        'metallic': 0.90,
        'opacity': 1.0,
        'default_relief': 0.0,
        'taubin_iterations': 3,
    },
    'painted_metal': {
        'label': 'Painted Metal',
        'roughness': 0.20,
        'metallic': 0.80,
        'opacity': 1.0,
        'default_relief': 0.0,
        'taubin_iterations': 3,
    },
    'plastic': {
        'label': 'Plastic',
        'roughness': 0.42,
        'metallic': 0.0,
        'opacity': 1.0,
        'default_relief': 0.0,
        'taubin_iterations': 2,
    },
    'glass': {
        'label': 'Glass',
        'roughness': 0.04,
        'metallic': 0.0,
        'opacity': 0.38,
        'default_relief': 0.0,
        'taubin_iterations': 3,
    },
    'rubber': {
        'label': 'Rubber',
        'roughness': 0.90,
        'metallic': 0.0,
        'opacity': 1.0,
        'default_relief': 0.10,
        'taubin_iterations': 1,
    },
    'wood': {
        'label': 'Wood',
        'roughness': 0.68,
        'metallic': 0.0,
        'opacity': 1.0,
        'default_relief': 0.20,
        'taubin_iterations': 1,
    },
    'fabric': {
        'label': 'Fabric',
        'roughness': 0.82,
        'metallic': 0.0,
        'opacity': 1.0,
        'default_relief': 0.30,
        'taubin_iterations': 1,
    },
    'skin': {
        'label': 'Skin',
        'roughness': 0.55,
        'metallic': 0.0,
        'opacity': 1.0,
        'default_relief': 0.08,
        'taubin_iterations': 2,
    },
}

_MATERIAL_ALIASES: dict[str, str] = {
    'fur': 'fur',
    'fur / hair': 'fur',
    'hair': 'fur',
    'coat': 'fur',
    'pelt': 'fur',
    'wool': 'fur',
    'fleece': 'fur',
    'metal': 'metal',
    'bare_metal': 'metal',
    'chrome': 'metal',
    'steel': 'metal',
    'aluminum': 'metal',
    'aluminium': 'metal',
    'brass': 'metal',
    'copper': 'metal',
    'silver': 'metal',
    'gold': 'metal',
    'iron': 'metal',
    'alloy': 'metal',
    'painted_metal': 'painted_metal',
    'painted metal': 'painted_metal',
    'car_paint': 'painted_metal',
    'paint': 'painted_metal',
    'lacquer': 'painted_metal',
    'enamel': 'painted_metal',
    'plastic': 'plastic',
    'polymer': 'plastic',
    'acrylic': 'plastic',
    'resin': 'plastic',
    'abs': 'plastic',
    'pvc': 'plastic',
    'glass': 'glass',
    'glazing': 'glass',
    'crystal': 'glass',
    'window': 'glass',
    'windshield': 'glass',
    'rubber': 'rubber',
    'tire': 'rubber',
    'tyre': 'rubber',
    'elastomer': 'rubber',
    'silicone': 'rubber',
    'wood': 'wood',
    'timber': 'wood',
    'oak': 'wood',
    'walnut': 'wood',
    'bark': 'wood',
    'bamboo': 'wood',
    'fabric': 'fabric',
    'cloth': 'fabric',
    'textile': 'fabric',
    'cotton': 'fabric',
    'denim': 'fabric',
    'linen': 'fabric',
    'canvas': 'fabric',
    'skin': 'skin',
    'leather': 'skin',
    'flesh': 'skin',
    'nose': 'skin',
}

_TEXTURED_RELIEF_CLASSES = frozenset({'fur', 'fabric', 'wood', 'rubber'})


def _normalize_material_token(value: Any) -> str:
    if not isinstance(value, str):
        return ''
    token = value.strip().lower().replace('-', '_')
    while '  ' in token:
        token = token.replace('  ', ' ')
    return token


def parse_semantic_material_class(value: Any) -> str:
    """Strictly parse a semantic material class or alias; raise ValueError if unknown."""
    token = _normalize_material_token(value)
    if token in SEMANTIC_MATERIAL_CATALOG:
        return token
    if token in _MATERIAL_ALIASES:
        return _MATERIAL_ALIASES[token]
    underscored = token.replace(' ', '_')
    if underscored in SEMANTIC_MATERIAL_CATALOG:
        return underscored
    if underscored in _MATERIAL_ALIASES:
        return _MATERIAL_ALIASES[underscored]
    raise ValueError(f'Unknown semantic material class: {value!r}')


def resolve_semantic_material_class(value: Any, *, default: str = 'plastic') -> str:
    """Normalize aliases/case for synthesis; map 'unclassified' or unknown to default."""
    try:
        return parse_semantic_material_class(value)
    except ValueError:
        return default


def extract_clean_reference_color(rgb_pixels: np.ndarray) -> list[int]:
    """Trim dark shadow bottom 20% and bright specular top 10% luminance outliers."""
    pixels = np.asarray(rgb_pixels, dtype=np.float32).reshape(-1, 3)
    if len(pixels) == 0:
        return [160, 160, 160]
    if len(pixels) >= 16:
        luminance = 0.2126 * pixels[:, 0] + 0.7152 * pixels[:, 1] + 0.0722 * pixels[:, 2]
        order = np.argsort(luminance, kind='mergesort')
        start = int(np.floor(0.20 * len(order)))
        end = int(np.ceil(0.90 * len(order)))
        if end <= start:
            end = min(len(order), start + 1)
        trimmed = pixels[order[start:end]]
    else:
        trimmed = pixels
    med = np.median(trimmed, axis=0)
    return [int(np.clip(round(float(c)), 0, 255)) for c in med]


def classify_region_material(
    albedo: np.ndarray,
    mask: np.ndarray,
    orm: np.ndarray | None = None,
    origin: str = 'reference',
    region_index: int = 1,
) -> dict[str, Any]:
    """Classify a UV/reference appearance region into a semantic PBR material class."""
    del origin, region_index
    mask_bool = np.asarray(mask, dtype=bool)
    if not np.any(mask_bool):
        spec = SEMANTIC_MATERIAL_CATALOG['plastic']
        return {
            'material_class': 'plastic',
            'material_label': spec['label'],
            'clean_color': [160, 160, 160],
            'opacity': float(spec['opacity']),
            'default_roughness': float(spec['roughness']),
            'default_metallic': float(spec['metallic']),
            'default_relief': float(spec['default_relief']),
        }

    ys, xs = np.nonzero(mask_bool)
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    x0, x1 = int(xs.min()), int(xs.max()) + 1

    patch_rgb = np.asarray(albedo[y0:y1, x0:x1, :3], dtype=np.uint8)
    patch_mask = mask_bool[y0:y1, x0:x1]
    clean_color = extract_clean_reference_color(patch_rgb[patch_mask])

    clean_hsv = cv2.cvtColor(np.uint8([[clean_color]]), cv2.COLOR_RGB2HSV)[0, 0]
    h_deg = float(clean_hsv[0]) * 2.0
    sat = float(clean_hsv[1]) / 255.0
    val = float(clean_hsv[2]) / 255.0

    # Measure interior Sobel / high-frequency gradient energy on the tight bounding box.
    gray = cv2.cvtColor(patch_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    if patch_rgb.shape[0] < 3 or patch_rgb.shape[1] < 3:
        grad_energy = 0.0
        anisotropy = 1.0
        hf_energy = 0.0
        spec_contrast = 0.0
    else:
        gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3) / 4.0
        gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3) / 4.0
        grad_mag = np.hypot(gx, gy)
        blur = cv2.GaussianBlur(gray, (5, 5), 1.0)
        hf_map = np.abs(gray - blur)
        eroded = cv2.erode(patch_mask.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
        eval_mask = eroded if int(eroded.sum()) >= 16 else patch_mask
        grad_energy = float(np.mean(grad_mag[eval_mask]))
        gx_mean = float(np.mean(np.abs(gx[eval_mask])))
        gy_mean = float(np.mean(np.abs(gy[eval_mask])))
        anisotropy = max(gx_mean, gy_mean) / (min(gx_mean, gy_mean) + 1e-4)
        hf_energy = float(np.mean(hf_map[eval_mask]))
        vals_eval = gray[eval_mask]
        spec_contrast = float(np.percentile(vals_eval, 95) - np.median(vals_eval))

    med_roughness: float | None = None
    med_metallic: float | None = None
    if orm is not None:
        orm_pixels = np.asarray(orm[y0:y1, x0:x1], dtype=np.float32)[patch_mask]
        med_roughness = float(np.median(orm_pixels[:, 1])) / 255.0
        med_metallic = float(np.median(orm_pixels[:, 2])) / 255.0

    mat_class = _decide_semantic_class(
        h_deg=h_deg,
        sat=sat,
        val=val,
        grad_energy=grad_energy,
        hf_energy=hf_energy,
        anisotropy=anisotropy,
        spec_contrast=spec_contrast,
        med_roughness=med_roughness,
        med_metallic=med_metallic,
    )
    spec = SEMANTIC_MATERIAL_CATALOG[mat_class]
    return {
        'material_class': mat_class,
        'material_label': spec['label'],
        'clean_color': clean_color,
        'opacity': float(spec['opacity']),
        'default_roughness': float(spec['roughness']),
        'default_metallic': float(spec['metallic']),
        'default_relief': float(spec['default_relief']),
    }


def _decide_semantic_class(
    *,
    h_deg: float,
    sat: float,
    val: float,
    grad_energy: float,
    hf_energy: float,
    anisotropy: float,
    spec_contrast: float,
    med_roughness: float | None,
    med_metallic: float | None,
) -> str:
    # 1. Explicit metallic ORM cues first (metal vs painted_metal).
    if med_metallic is not None and med_metallic >= 0.48:
        return 'painted_metal' if sat >= 0.28 else 'metal'

    # 2. Translucent / very glossy glazing.
    is_cool_glaze = (168.0 <= h_deg <= 255.0) and (0.10 <= sat <= 0.62) and (0.16 <= val <= 0.88)
    if med_roughness is not None:
        if med_roughness <= 0.14 and (med_metallic or 0.0) < 0.35 and grad_energy < 0.10:
            if is_cool_glaze or (sat < 0.40 and 0.18 <= val <= 0.84):
                return 'glass'
    elif is_cool_glaze and grad_energy < 0.08:
        return 'glass'

    # 3. High-frequency coat / fur vs dark rubber.
    is_warm_coat = (8.0 <= h_deg <= 60.0) and sat >= 0.14
    is_neutral_coat = sat < 0.34
    if med_roughness is not None:
        if (grad_energy >= 0.065 or hf_energy >= 0.032) and med_roughness >= 0.55 and (med_metallic or 0.0) < 0.30:
            if is_warm_coat or is_neutral_coat or grad_energy >= 0.12:
                return 'fur'
    elif grad_energy >= 0.095 or hf_energy >= 0.042:
        if is_warm_coat or is_neutral_coat or grad_energy >= 0.13:
            return 'fur'

    # 4. Dark matte elastomer / rubber.
    if val < 0.25 and sat < 0.36 and grad_energy < 0.13:
        if med_roughness is None or (med_roughness >= 0.52 and (med_metallic or 0.0) < 0.35):
            return 'rubber'

    # 5. Painted metal (clearcoat saturated or low-roughness glossy paint).
    if sat >= 0.35 and val >= 0.20 and grad_energy < 0.09:
        if med_roughness is not None and med_roughness <= 0.30 and (med_metallic or 0.0) >= 0.15:
            return 'painted_metal'
        if med_roughness is None and sat >= 0.68 and val >= 0.26:
            return 'painted_metal'

    # 6. Bare metal without strong ORM (neutral bright surface with specular or brushed sheen).
    if med_metallic is None and sat < 0.16 and val >= 0.52:
        if spec_contrast >= 0.04 or (grad_energy >= 0.012 and val >= 0.64):
            return 'metal'
    if med_roughness is not None and med_roughness <= 0.32 and sat < 0.20 and val >= 0.45:
        if (med_metallic or 0.0) >= 0.25 or spec_contrast >= 0.04:
            return 'metal'

    # 7. Wood (warm amber/brown tones with directional grain or moderate roughness).
    is_warm_wood = (12.0 <= h_deg <= 46.0) and (0.24 <= sat <= 0.78) and (0.18 <= val <= 0.76)
    if is_warm_wood and grad_energy < 0.12:
        if anisotropy >= 1.35 or (med_roughness is not None and 0.55 <= med_roughness <= 0.80):
            return 'wood'

    # 8. Fabric / textile weave (matte with mild-to-moderate micro-texture).
    if (0.030 <= grad_energy < 0.11 or hf_energy >= 0.016) and (med_metallic or 0.0) < 0.25:
        if med_roughness is None or med_roughness >= 0.58:
            return 'fabric'

    # 9. Skin (smooth warm organic tones).
    is_skin_hue = (h_deg <= 28.0) or (h_deg >= 335.0)
    if is_skin_hue and (0.14 <= sat <= 0.58) and val >= 0.28 and grad_energy < 0.07:
        if med_roughness is None or (0.35 <= med_roughness <= 0.75 and (med_metallic or 0.0) < 0.20):
            return 'skin'

    return 'plastic'


def _procedural_detail(
    yy: np.ndarray,
    xx: np.ndarray,
    material_class: str,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Return (color_factor, roughness_delta, d_height_dx, d_height_dy) over a patch grid."""
    zeros = np.zeros_like(yy, dtype=np.float32)
    if material_class == 'fur':
        s1 = np.sin(yy * 0.85 + xx * 0.22 + 1.4 * np.sin(xx * 0.08 + yy * 0.05))
        s2 = np.sin(yy * 1.45 - xx * 0.18 + 0.8 * np.cos(yy * 0.11))
        tuft = np.sin(xx * 0.14 + yy * 0.09) * np.cos(xx * 0.07 - yy * 0.13)
        height = (0.55 * s1 + 0.30 * s2 + 0.15 * tuft).astype(np.float32)
        dh_dy, dh_dx = np.gradient(height)
        return 1.0 + 0.07 * height, 0.03 * height, dh_dx * 0.22, dh_dy * 0.22
    if material_class == 'metal':
        brush = (0.7 * np.sin(yy * 1.3 + 0.3 * np.sin(xx * 0.05))
                 + 0.3 * np.sin(yy * 2.7 + xx * 0.04)).astype(np.float32)
        dh_dy, dh_dx = np.gradient(brush)
        return 1.0 + 0.025 * brush, 0.025 * brush, dh_dx * 0.04, dh_dy * 0.04
    if material_class == 'painted_metal':
        coat = (np.sin(xx * 0.35) * np.cos(yy * 0.35)).astype(np.float32)
        return 1.0 + 0.008 * coat, zeros, zeros, zeros
    if material_class == 'glass':
        return np.ones_like(yy, dtype=np.float32), zeros, zeros, zeros
    if material_class == 'rubber':
        pebble = (0.6 * np.sin(xx * 1.15) * np.cos(yy * 1.15)
                  + 0.4 * np.sin((xx + yy) * 1.9)).astype(np.float32)
        dh_dy, dh_dx = np.gradient(pebble)
        return 1.0 + 0.022 * pebble, 0.02 * pebble, dh_dx * 0.06, dh_dy * 0.06
    if material_class == 'wood':
        warp = 2.5 * np.sin(yy * 0.04 + xx * 0.015)
        grain = (0.65 * np.sin(xx * 0.32 + warp)
                 + 0.35 * np.sin(xx * 0.78 + warp * 1.3)).astype(np.float32)
        dh_dy, dh_dx = np.gradient(grain)
        return 1.0 + 0.06 * grain, 0.03 * grain, dh_dx * 0.12, dh_dy * 0.12
    if material_class == 'fabric':
        weave = (0.5 * np.sin(xx * 1.25) + 0.5 * np.sin(yy * 1.25)).astype(np.float32)
        dh_dy, dh_dx = np.gradient(weave)
        return 1.0 + 0.04 * weave, 0.03 * weave, dh_dx * 0.14, dh_dy * 0.14
    if material_class == 'skin':
        pore = (np.sin(xx * 0.85) * np.cos(yy * 0.85)).astype(np.float32)
        dh_dy, dh_dx = np.gradient(pore)
        return 1.0 + 0.015 * pore, 0.01 * pore, dh_dx * 0.03, dh_dy * 0.03
    # plastic: clean satin polymer
    grain = (np.sin(xx * 0.9) * np.sin(yy * 0.9)).astype(np.float32)
    return 1.0 + 0.01 * grain, zeros, zeros, zeros


def synthesize_region_clean_appearance(
    albedo: np.ndarray,
    orm: np.ndarray,
    mask: np.ndarray,
    material_class: str,
    target_color: list[int] | tuple[int, int, int] | np.ndarray,
    roughness: float | None = None,
    metallic: float | None = None,
    normal_map: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray | None]:
    """Replace high-frequency UV flecks inside mask with clean semantic PBR appearance."""
    mask_bool = np.asarray(mask, dtype=bool)
    if not np.any(mask_bool):
        return albedo, orm, normal_map

    cls_name = resolve_semantic_material_class(material_class)
    spec = SEMANTIC_MATERIAL_CATALOG[cls_name]
    eff_roughness = float(spec['roughness'] if roughness is None else np.clip(float(roughness), 0.0, 1.0))
    eff_metallic = float(spec['metallic'] if metallic is None else np.clip(float(metallic), 0.0, 1.0))
    target_rgb = np.clip(np.asarray(target_color, dtype=np.float32).reshape(3), 0.0, 255.0)

    ys, xs = np.nonzero(mask_bool)
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    bh, bw = y1 - y0, x1 - x0

    sub_mask = mask_bool[y0:y1, x0:x1]
    sub_albedo = np.asarray(albedo[y0:y1, x0:x1, :3], dtype=np.float32)

    # Normalized mask-aware Gaussian blur retains gentle macro form shading without flecks.
    lum = 0.2126 * sub_albedo[..., 0] + 0.7152 * sub_albedo[..., 1] + 0.0722 * sub_albedo[..., 2]
    if bh >= 4 and bw >= 4:
        m_f = sub_mask.astype(np.float32)
        sigma = float(max(4.0, min(max(bh, bw) * 0.08, 24.0)))
        lum_blur = cv2.GaussianBlur(lum * m_f, (0, 0), sigmaX=sigma, sigmaY=sigma)
        w_blur = np.maximum(cv2.GaussianBlur(m_f, (0, 0), sigmaX=sigma, sigmaY=sigma), 1e-6)
        macro_lum = lum_blur / w_blur
    else:
        macro_lum = lum

    macro_vals = macro_lum[sub_mask]
    if float(np.std(macro_vals)) < 1.5:
        macro_gain = np.ones_like(macro_lum, dtype=np.float32)
    else:
        med_lum = float(np.median(macro_vals))
        delta = (macro_lum - med_lum) / max(med_lum, 32.0)
        gain_scale = 0.12 if cls_name == 'glass' else 0.28
        macro_gain = np.clip(1.0 + gain_scale * np.clip(delta, -0.35, 0.35), 0.90, 1.10).astype(np.float32)

    yy, xx = np.meshgrid(
        np.arange(y0, y1, dtype=np.float32),
        np.arange(x0, x1, dtype=np.float32),
        indexing='ij',
    )
    if bh >= 2 and bw >= 2:
        color_mod, rough_delta, dh_dx, dh_dy = _procedural_detail(yy, xx, cls_name)
    else:
        ones = np.ones((bh, bw), dtype=np.float32)
        zeros = np.zeros((bh, bw), dtype=np.float32)
        color_mod, rough_delta, dh_dx, dh_dy = ones, zeros, zeros, zeros

    synthesized = target_rgb[None, None, :] * (macro_gain * color_mod)[..., None]
    albedo_patch = albedo[y0:y1, x0:x1, :3]
    albedo_patch[sub_mask] = np.clip(np.rint(synthesized[sub_mask]), 0, 255).astype(np.uint8)

    rough_vals = np.clip(np.rint((eff_roughness + rough_delta[sub_mask]) * 255.0), 0, 255).astype(np.uint8)
    metal_val = int(np.clip(round(eff_metallic * 255.0), 0, 255))
    orm_patch = orm[y0:y1, x0:x1]
    orm_patch[sub_mask, 1] = rough_vals
    orm_patch[sub_mask, 2] = metal_val

    if normal_map is not None:
        nx = -dh_dx
        ny = -dh_dy
        nz = np.ones_like(nx, dtype=np.float32)
        inv_len = 1.0 / np.maximum(np.sqrt(nx * nx + ny * ny + nz * nz), 1e-6)
        n_rgb = np.stack([
            (nx * inv_len * 0.5 + 0.5) * 255.0,
            (ny * inv_len * 0.5 + 0.5) * 255.0,
            (nz * inv_len * 0.5 + 0.5) * 255.0,
        ], axis=-1)
        norm_patch = normal_map[y0:y1, x0:x1]
        norm_patch[sub_mask] = np.clip(np.rint(n_rgb[sub_mask]), 0, 255).astype(np.uint8)

    return albedo, orm, normal_map


def propagate_reference_regions_across_topology(
    mesh: trimesh.Trimesh,
    uv: np.ndarray,
    region_atlas: np.ndarray,
    coverage: np.ndarray,
    regions: list[dict[str, Any]],
) -> np.ndarray:
    """Propagate observed reference region IDs over 3D mesh topology to inferred texels."""
    from .observations import _raster

    propagated = np.asarray(region_atlas, dtype=np.uint16).copy()
    cov = np.asarray(coverage, dtype=np.uint8)
    h, w = propagated.shape[:2]
    if len(mesh.faces) == 0 or len(uv) != len(mesh.vertices):
        return propagated

    inferred_ids = {int(r['id']) for r in regions if r.get('origin') == 'inferred'}
    is_inferred_texel = cov == 1
    if inferred_ids:
        is_inferred_texel = is_inferred_texel | np.isin(propagated, list(inferred_ids))
    is_observed_texel = (cov == 2) & (propagated > 0) & (~is_inferred_texel)

    if not np.any(is_observed_texel) or not np.any(is_inferred_texel):
        return propagated

    faces = np.asarray(mesh.faces, dtype=np.int64)
    uv_arr = np.asarray(uv, dtype=np.float64)
    projected_uv = np.column_stack([uv_arr[:, 0] * (w - 1), (1.0 - uv_arr[:, 1]) * (h - 1)])
    _, texel_face_ids, _ = _raster(projected_uv, np.ones(len(uv_arr)), faces, h, w)

    num_faces = len(faces)
    face_label = np.zeros(num_faces, dtype=np.int32)

    # 1. Assign faces that own observed UV texels by majority observed region ID.
    obs_texel_mask = is_observed_texel & (texel_face_ids >= 0)
    if np.any(obs_texel_mask):
        obs_faces = texel_face_ids[obs_texel_mask].astype(np.int64)
        obs_labels = propagated[obs_texel_mask].astype(np.int64)
        unique_ids = np.unique(obs_labels)
        best_count = np.zeros(num_faces, dtype=np.int64)
        for rid in unique_ids:
            counts = np.bincount(obs_faces[obs_labels == rid], minlength=num_faces)
            better = counts > best_count
            face_label[better] = int(rid)
            best_count[better] = counts[better]

    # 2. Fallback for tiny/sub-texel faces via barycentric UV sampling.
    missing_faces = face_label == 0
    if np.any(missing_faces):
        f_uv = uv_arr[faces[missing_faces]]  # (M, 3, 2)
        centroid = f_uv.mean(axis=1, keepdims=True)
        samples = np.concatenate([
            centroid,
            0.85 * f_uv + 0.15 * centroid,
            0.5 * (f_uv + np.roll(f_uv, 1, axis=1)),
        ], axis=1)  # (M, 7, 2)
        sx = np.clip(np.rint(samples[..., 0] * (w - 1)).astype(np.int64), 0, w - 1)
        sy = np.clip(np.rint((1.0 - samples[..., 1]) * (h - 1)).astype(np.int64), 0, h - 1)
        s_valid = is_observed_texel[sy, sx]
        s_labels = np.where(s_valid, propagated[sy, sx], 0)
        # Prefer first valid non-zero sample if any (centroid first).
        has_any = s_valid.any(axis=1)
        first_idx = np.argmax(s_valid[has_any], axis=1)
        face_label[np.flatnonzero(missing_faces)[has_any]] = s_labels[has_any, first_idx]

    observed_faces = np.flatnonzero(face_label > 0)
    if len(observed_faces) == 0:
        return propagated

    # 3. Weld UV seam vertices so graph propagation crosses UV chart boundaries.
    welded, inverse = np.unique(np.asarray(mesh.vertices, dtype=np.float64), axis=0, return_inverse=True)
    topology = trimesh.Trimesh(vertices=welded, faces=inverse[faces], process=False)
    adj = np.asarray(topology.face_adjacency, dtype=np.int64)
    if len(adj) > 0:
        angles = np.asarray(topology.face_adjacency_angles, dtype=np.float64)
        centers = np.asarray(mesh.triangles_center, dtype=np.float64)
        edge_len = np.linalg.norm(centers[adj[:, 0]] - centers[adj[:, 1]], axis=1)
        # Prefer smooth surface paths over sharp dihedral creases while allowing connected reachability.
        weights = np.maximum(edge_len, 1e-6) * (1.0 + 6.0 * (angles / np.pi) ** 2) + 1e-6
        graph = coo_matrix(
            (np.concatenate([weights, weights]), (np.concatenate([adj[:, 0], adj[:, 1]]), np.concatenate([adj[:, 1], adj[:, 0]]))),
            shape=(num_faces, num_faces),
        ).tocsr()
        dist, _, sources = dijkstra(graph, directed=False, indices=observed_faces, return_predecessors=True, min_only=True)
        reachable = np.isfinite(dist) & (sources >= 0) & (face_label == 0)
        face_label[reachable] = face_label[sources[reachable]]

    # 4. Write propagated face labels back onto inferred/unassigned UV texels.
    target_texels = is_inferred_texel & (texel_face_ids >= 0)
    if np.any(target_texels):
        mapped_labels = face_label[texel_face_ids[target_texels]]
        valid_mapped = mapped_labels > 0
        ys_t, xs_t = np.nonzero(target_texels)
        propagated[ys_t[valid_mapped], xs_t[valid_mapped]] = mapped_labels[valid_mapped].astype(np.uint16)

    # 5. Fill tiny UV-seam padding texels that fell slightly outside rasterized triangles.
    still_inferred = is_inferred_texel & (
        (propagated == 0) | (np.isin(propagated, list(inferred_ids)) if inferred_ids else False)
    )
    assigned_ref = (propagated > 0) & (~still_inferred)
    if np.any(still_inferred) and np.any(assigned_ref):
        dist_px, nearest_idx = distance_transform_edt(~assigned_ref, return_indices=True)
        pad = still_inferred & (texel_face_ids < 0) & (dist_px <= 6.0)
        propagated[pad] = propagated[nearest_idx[0][pad], nearest_idx[1][pad]]

    # 6. Update region pixel counts and prune completely absorbed inferred regions.
    surviving: list[dict[str, Any]] = []
    for region in regions:
        rid = int(region['id'])
        count = int(np.count_nonzero(propagated == rid))
        region['pixel_count'] = count
        if region.get('origin') == 'inferred' and count == 0:
            continue
        surviving.append(region)
    if len(surviving) != len(regions):
        regions[:] = surviving

    return propagated


def _majority_welded_region_ids(
    num_welded: int,
    inverse: np.ndarray,
    raw_ids: np.ndarray,
) -> np.ndarray:
    """Assign each welded 3D vertex its dominant non-zero ID across UV seam duplicates."""
    result = np.zeros(num_welded, dtype=np.int32)
    nonzero = raw_ids > 0
    if not np.any(nonzero):
        return result
    w_idx = inverse[nonzero]
    r_vals = raw_ids[nonzero]
    best_count = np.zeros(num_welded, dtype=np.int32)
    for rid in np.unique(r_vals):
        counts = np.bincount(w_idx[r_vals == rid], minlength=num_welded)
        better = counts > best_count
        result[better] = int(rid)
        best_count[better] = counts[better]
    return result


def _fill_zero_vertex_regions(
    vert_region: np.ndarray,
    u_edge: np.ndarray,
    v_edge: np.ndarray,
    max_hops: int = 32,
) -> np.ndarray:
    filled = vert_region.copy()
    for _ in range(max_hops):
        zero_mask = filled == 0
        if not np.any(zero_mask):
            break
        u_take = zero_mask[u_edge] & (filled[v_edge] > 0)
        v_take = zero_mask[v_edge] & (filled[u_edge] > 0)
        if not (np.any(u_take) or np.any(v_take)):
            break
        if np.any(u_take):
            filled[u_edge[u_take]] = filled[v_edge[u_take]]
        if np.any(v_take):
            filled[v_edge[v_take]] = filled[u_edge[v_take]]
    return filled


def _taubin_smooth_step(
    verts: np.ndarray,
    u_edge: np.ndarray,
    v_edge: np.ndarray,
    active: np.ndarray,
    factor: float,
) -> None:
    if not np.any(active) or len(u_edge) == 0:
        return
    n_sum = np.zeros_like(verts)
    n_cnt = np.zeros(len(verts), dtype=np.float64)
    np.add.at(n_sum, u_edge, verts[v_edge])
    np.add.at(n_sum, v_edge, verts[u_edge])
    np.add.at(n_cnt, u_edge, 1.0)
    np.add.at(n_cnt, v_edge, 1.0)
    mask = active & (n_cnt > 0)
    if np.any(mask):
        avg = n_sum[mask] / n_cnt[mask, None]
        verts[mask] = verts[mask] + factor * (avg - verts[mask])


def _compute_3d_relief_signal(
    verts: np.ndarray,
    median_edge: float,
    vert_class: list[str],
    vert_relief: np.ndarray,
    boundary_t: np.ndarray,
) -> np.ndarray:
    center = verts.mean(axis=0)
    p = (verts - center) / max(median_edge, 1e-6)
    disp = np.zeros(len(verts), dtype=np.float64)
    class_arr = np.asarray(vert_class)

    fur_mask = (class_arr == 'fur') & (vert_relief > 1e-4)
    if np.any(fur_mask):
        pf = p[fur_mask]
        f1 = np.sin(pf[:, 0] * 1.15 + pf[:, 1] * 0.75 + 0.6 * np.sin(pf[:, 2] * 0.55))
        f2 = np.cos(pf[:, 1] * 1.45 - pf[:, 2] * 0.95 + 0.5 * np.cos(pf[:, 0] * 0.70))
        f3 = np.sin((pf[:, 0] + pf[:, 2]) * 2.05 - pf[:, 1] * 0.65)
        h_fur = 0.50 * f1 + 0.30 * f2 + 0.20 * f3
        disp[fur_mask] = h_fur * (0.38 * median_edge) * vert_relief[fur_mask] * boundary_t[fur_mask]

    fab_mask = (class_arr == 'fabric') & (vert_relief > 1e-4)
    if np.any(fab_mask):
        pf = p[fab_mask]
        h_fab = 0.5 * np.sin(pf[:, 0] * 1.8) * np.cos(pf[:, 2] * 1.8) + 0.5 * np.sin(pf[:, 1] * 1.8)
        disp[fab_mask] = h_fab * (0.28 * median_edge) * vert_relief[fab_mask] * boundary_t[fab_mask]

    wood_mask = (class_arr == 'wood') & (vert_relief > 1e-4)
    if np.any(wood_mask):
        pf = p[wood_mask]
        warp = 1.4 * np.sin(pf[:, 1] * 0.25 + pf[:, 2] * 0.18)
        h_wood = 0.65 * np.sin(pf[:, 0] * 0.85 + warp) + 0.35 * np.sin(pf[:, 2] * 1.35 + warp * 0.7)
        disp[wood_mask] = h_wood * (0.25 * median_edge) * vert_relief[wood_mask] * boundary_t[wood_mask]

    rub_mask = (class_arr == 'rubber') & (vert_relief > 1e-4)
    if np.any(rub_mask):
        pf = p[rub_mask]
        h_rub = np.sin(pf[:, 0] * 2.1) * np.cos(pf[:, 1] * 2.1) * np.sin(pf[:, 2] * 2.1)
        disp[rub_mask] = h_rub * (0.22 * median_edge) * vert_relief[rub_mask] * boundary_t[rub_mask]

    other_mask = (~(fur_mask | fab_mask | wood_mask | rub_mask)) & (vert_relief > 1e-4)
    if np.any(other_mask):
        pf = p[other_mask]
        h_other = 0.5 * np.sin(pf[:, 0] * 1.9) * np.cos(pf[:, 2] * 1.9) + 0.5 * np.sin(pf[:, 1] * 1.9)
        scale = np.where(class_arr[other_mask] == 'skin', 0.12, 0.22)
        disp[other_mask] = h_other * (scale * median_edge) * vert_relief[other_mask] * boundary_t[other_mask]

    return disp


def _rebuild_welded_topology(
    mesh: trimesh.Trimesh,
    welded_verts: np.ndarray,
    welded_faces: np.ndarray,
    inverse: np.ndarray,
    vert_region: np.ndarray,
    region_classes: dict[int, str],
    region_reliefs: dict[int, float],
    relief_scale: float = 1.0,
) -> trimesh.Trimesh:
    out_mesh = mesh.copy(include_cache=True)
    num_welded = len(welded_verts)
    if num_welded < 3 or len(welded_faces) == 0:
        return out_mesh

    verts = welded_verts.astype(np.float64).copy()
    all_edges = np.vstack([
        welded_faces[:, [0, 1]],
        welded_faces[:, [1, 2]],
        welded_faces[:, [2, 0]],
    ])
    sorted_edges = np.sort(all_edges, axis=1)
    sorted_edges = sorted_edges[sorted_edges[:, 0] != sorted_edges[:, 1]]
    if len(sorted_edges) == 0:
        return out_mesh
    edges = np.unique(sorted_edges, axis=0)
    u_edge, v_edge = edges[:, 0], edges[:, 1]

    edge_lens = np.linalg.norm(verts[u_edge] - verts[v_edge], axis=1)
    median_edge = float(np.median(edge_lens)) if len(edge_lens) else 0.0
    if not np.isfinite(median_edge) or median_edge <= 1e-12:
        return out_mesh

    vert_region = _fill_zero_vertex_regions(vert_region, u_edge, v_edge)
    vert_class_list = [region_classes.get(int(rid), 'plastic') for rid in vert_region]
    class_keys = sorted(SEMANTIC_MATERIAL_CATALOG.keys())
    class_to_idx = {name: i for i, name in enumerate(class_keys)}
    vert_class_idx = np.array([class_to_idx[c] for c in vert_class_list], dtype=np.int32)
    vert_taubin = np.array([SEMANTIC_MATERIAL_CATALOG[c]['taubin_iterations'] for c in vert_class_list], dtype=np.int32)
    vert_relief = np.array(
        [max(0.0, float(region_reliefs.get(int(rid), SEMANTIC_MATERIAL_CATALOG[c]['default_relief']))) * float(relief_scale)
         for rid, c in zip(vert_region, vert_class_list)],
        dtype=np.float64,
    )

    welded_mesh = trimesh.Trimesh(vertices=verts, faces=welded_faces, process=False)
    normals = np.asarray(welded_mesh.vertex_normals, dtype=np.float64).copy()
    n_len = np.linalg.norm(normals, axis=1, keepdims=True)
    normals = np.where(n_len > 1e-12, normals / np.maximum(n_len, 1e-12), np.array([0.0, 0.0, 1.0]))

    # Step A: Material boundary vertices and normalized boundary distance [0, 1].
    diff_edge = (vert_region[u_edge] != vert_region[v_edge]) | (vert_class_idx[u_edge] != vert_class_idx[v_edge])
    is_boundary = np.zeros(num_welded, dtype=bool)
    is_boundary[u_edge[diff_edge]] = True
    is_boundary[v_edge[diff_edge]] = True

    max_hops = 4
    if np.any(is_boundary):
        hop_dist = np.full(num_welded, float(max_hops), dtype=np.float64)
        hop_dist[is_boundary] = 0.0
        for h in range(1, max_hops):
            a_prev = hop_dist[u_edge] == (h - 1)
            b_prev = hop_dist[v_edge] == (h - 1)
            hop_dist[v_edge[a_prev]] = np.minimum(hop_dist[v_edge[a_prev]], float(h))
            hop_dist[u_edge[b_prev]] = np.minimum(hop_dist[u_edge[b_prev]], float(h))
        boundary_t = np.clip(hop_dist / float(max_hops), 0.0, 1.0)
    else:
        boundary_t = np.ones(num_welded, dtype=np.float64)

    # Step B: Crease-aligned boundary edge-loop fairing (volume-preserving tangential smoothing).
    b_edge = is_boundary[u_edge] & is_boundary[v_edge]
    if np.any(b_edge):
        n_dot = np.einsum('ij,ij->i', normals[u_edge], normals[v_edge])
        b_edge = b_edge & (n_dot > 0.35)
    if np.any(b_edge):
        bu, bv = u_edge[b_edge], v_edge[b_edge]
        for _ in range(2):
            b_sum = np.zeros_like(verts)
            b_cnt = np.zeros(num_welded, dtype=np.float64)
            np.add.at(b_sum, bu, verts[bv])
            np.add.at(b_sum, bv, verts[bu])
            np.add.at(b_cnt, bu, 1.0)
            np.add.at(b_cnt, bv, 1.0)
            active = is_boundary & (b_cnt > 0)
            if np.any(active):
                disp = (b_sum[active] / b_cnt[active, None]) - verts[active]
                proj = np.einsum('ij,ij->i', disp, normals[active])
                verts[active] = verts[active] + 0.45 * (disp - proj[:, None] * normals[active])

    # Step C: Volume-preserving Taubin surface fairing (lambda=0.42, mu=-0.44) within same material.
    same_mat = (vert_region[u_edge] == vert_region[v_edge]) & (vert_class_idx[u_edge] == vert_class_idx[v_edge])
    if np.any(same_mat):
        su, sv = u_edge[same_mat], v_edge[same_mat]
        max_taubin = int(vert_taubin.max()) if len(vert_taubin) else 0
        for step in range(max_taubin):
            active = (~is_boundary) & (vert_taubin > step)
            if not np.any(active):
                break
            _taubin_smooth_step(verts, su, sv, active, 0.42)
            _taubin_smooth_step(verts, su, sv, active, -0.44)

    # Refresh normals after fairing before normal-aligned micro-relief.
    faired_mesh = trimesh.Trimesh(vertices=verts, faces=welded_faces, process=False)
    normals = np.asarray(faired_mesh.vertex_normals, dtype=np.float64).copy()
    n_len = np.linalg.norm(normals, axis=1, keepdims=True)
    normals = np.where(n_len > 1e-12, normals / np.maximum(n_len, 1e-12), np.array([0.0, 0.0, 1.0]))

    # Step D: 3D normal-aligned micro-relief tapered by boundary_t so seams remain watertight.
    relief_disp = _compute_3d_relief_signal(verts, median_edge, vert_class_list, vert_relief, boundary_t)
    if np.any(relief_disp != 0.0):
        verts = verts + normals * relief_disp[:, None]

    out_mesh.vertices = verts[inverse]
    final_welded = trimesh.Trimesh(vertices=verts, faces=welded_faces, process=False)
    out_mesh.vertex_normals = np.asarray(final_welded.vertex_normals, dtype=np.float64)[inverse]
    return out_mesh


def rebuild_mesh_topology_by_materials(
    mesh: trimesh.Trimesh,
    uv: np.ndarray,
    region_atlas: np.ndarray,
    regions: list[dict[str, Any]],
    relief_scale: float = 1.0,
    *,
    relief_overrides: dict[int, float] | None = None,
) -> trimesh.Trimesh:
    """Rebuild 3D mesh surface topology per semantic material while preserving faces and UVs."""
    out_mesh = mesh.copy(include_cache=True)
    if len(out_mesh.faces) == 0 or len(out_mesh.vertices) < 3:
        return out_mesh

    uv_arr = np.asarray(uv, dtype=np.float64)
    if uv_arr.shape != (len(out_mesh.vertices), 2):
        return out_mesh

    atlas = np.asarray(region_atlas, dtype=np.int32)
    h, w = atlas.shape[:2]
    finite_uv = np.isfinite(uv_arr).all(axis=1)
    raw_vert_region = np.zeros(len(out_mesh.vertices), dtype=np.int32)
    if np.any(finite_uv):
        px = np.clip(np.rint(uv_arr[finite_uv, 0] * (w - 1)).astype(np.int64), 0, w - 1)
        py = np.clip(np.rint((1.0 - uv_arr[finite_uv, 1]) * (h - 1)).astype(np.int64), 0, h - 1)
        raw_vert_region[finite_uv] = atlas[py, px]

    welded_verts, inverse = np.unique(np.asarray(out_mesh.vertices, dtype=np.float64), axis=0, return_inverse=True)
    welded_faces = inverse[np.asarray(out_mesh.faces, dtype=np.int64)]
    vert_region = _majority_welded_region_ids(len(welded_verts), inverse, raw_vert_region)

    region_classes: dict[int, str] = {}
    region_reliefs: dict[int, float] = {}
    for region in regions:
        rid = int(region['id'])
        overrides = region.get('overrides') or {}
        cls_name = resolve_semantic_material_class(overrides.get('material_class', region.get('material_class')))
        region_classes[rid] = cls_name
        default_relief = SEMANTIC_MATERIAL_CATALOG[cls_name]['default_relief']
        if relief_overrides is not None and rid in relief_overrides:
            eff_relief = float(relief_overrides[rid])
        elif 'relief' in overrides:
            eff_relief = float(overrides['relief'])
        elif 'relief' in region:
            eff_relief = float(region['relief'])
        else:
            eff_relief = float(default_relief)
        region_reliefs[rid] = eff_relief

    return _rebuild_welded_topology(
        out_mesh,
        welded_verts,
        welded_faces,
        inverse,
        vert_region,
        region_classes,
        region_reliefs,
        relief_scale=relief_scale,
    )


def rebuild_face_topology_by_materials(
    mesh: trimesh.Trimesh,
    face_labels: np.ndarray,
    id_to_class: dict[int, str],
    relief_scale: float = 1.0,
) -> trimesh.Trimesh:
    """Rebuild 3D mesh topology from per-face semantic class labels (for MaterialSeg3D)."""
    out_mesh = mesh.copy(include_cache=True)
    if len(out_mesh.faces) == 0 or len(out_mesh.vertices) < 3:
        return out_mesh

    labels = np.asarray(face_labels, dtype=np.int32)
    if len(labels) != len(out_mesh.faces):
        return out_mesh

    welded_verts, inverse = np.unique(np.asarray(out_mesh.vertices, dtype=np.float64), axis=0, return_inverse=True)
    welded_faces = inverse[np.asarray(out_mesh.faces, dtype=np.int64)]
    num_welded = len(welded_verts)

    # Vote per-vertex region ID from incident faces.
    flat_verts = welded_faces.ravel()
    flat_labels = np.repeat(labels, 3) + 1  # shift by +1 so ID 0 ('unknown') remains non-zero
    vert_region = np.zeros(num_welded, dtype=np.int32)
    best_count = np.zeros(num_welded, dtype=np.int32)
    for shifted_id in np.unique(flat_labels):
        counts = np.bincount(flat_verts[flat_labels == shifted_id], minlength=num_welded)
        better = counts > best_count
        vert_region[better] = int(shifted_id)
        best_count[better] = counts[better]

    region_classes: dict[int, str] = {}
    region_reliefs: dict[int, float] = {}
    for cid, cname in id_to_class.items():
        shifted_id = int(cid) + 1
        cls_name = resolve_semantic_material_class(cname)
        region_classes[shifted_id] = cls_name
        region_reliefs[shifted_id] = float(SEMANTIC_MATERIAL_CATALOG[cls_name]['default_relief'])

    return _rebuild_welded_topology(
        out_mesh,
        welded_verts,
        welded_faces,
        inverse,
        vert_region,
        region_classes,
        region_reliefs,
        relief_scale=relief_scale,
    )
