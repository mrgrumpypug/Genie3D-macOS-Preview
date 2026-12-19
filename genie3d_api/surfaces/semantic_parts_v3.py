"""Unified 2D+3D Semantic Part & Element Graph v3 (Stage F2).

Algorithmically fuses calibrated 2D image observations (`MaterialCamera` +
`render_buffers`) with 3D spatial, normal, curvature, and bilateral symmetry
geometry to produce a deterministic `genie.semantic-part-graph-v3` graph with
all 6 Genie3D app function specs attached to every non-background part:
  1. `geometry_autocorrect`
  2. `photogrammetry_fusion`
  3. `material_painting`
  4. `model_segmentation`
  5. `cad_capabilities`
  6. `rigging`

Also produces deterministic 3D surface redraw plans (such as flattening
through-glass interior windshield mirror blisters onto the smooth outer glass
sheet and separating/recessing 4 circular headlights with deepened inter-lamp
valleys) without mutating source meshes or on-disk GLB files.

Enforces docs/agent/RAM_POLICY.md (`HOST_RAM_RESERVE_BYTES = 0`; zero
arbitrary host-RAM guards; `check_cancel` propagated; deterministic output).
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Callable, Sequence

import cv2
import numpy as np
from PIL import Image, ImageOps
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree
import trimesh

from genie3d_api.fusion_evidence import EvidenceBundle
from genie3d_api.materials.mio_library import SEMANTIC_MATERIAL_SPECS
from genie3d_api.materials.observations import MaterialCamera, render_buffers
from genie3d_api.materials.topology_rebuilder import resolve_semantic_material_class

from .analysis_v3 import geometry_hash

SCHEMA = 'genie.semantic-part-graph-v3'
VERSION = 1
HOST_RAM_RESERVE_BYTES = 0

APP_FUNCTION_KEYS = (
    'geometry_autocorrect',
    'photogrammetry_fusion',
    'material_painting',
    'model_segmentation',
    'cad_capabilities',
    'rigging',
)

ALL_APP_FUNCTION_KEYS = APP_FUNCTION_KEYS + ('pattern_unfolding',)

_CANONICAL_MATERIAL_DEFAULTS: dict[str, dict[str, Any]] = {
    'glass': {'mio': 'glass', 'roughness': 0.04, 'metallic': 0.0, 'transmission': 0.85},
    'emissive_glass': {'mio': 'glass', 'roughness': 0.08, 'metallic': 0.05, 'transmission': 0.25},
    'painted_metal': {'mio': 'painted_metal', 'roughness': 0.20, 'metallic': 0.80, 'transmission': 0.0},
    'metal': {'mio': 'metal', 'roughness': 0.20, 'metallic': 0.90, 'transmission': 0.0},
    'rubber': {'mio': 'rubber', 'roughness': 0.90, 'metallic': 0.0, 'transmission': 0.0},
    'plastic': {'mio': 'plastic', 'roughness': 0.50, 'metallic': 0.0, 'transmission': 0.0},
    'matte_fur': {'mio': 'fur', 'roughness': 0.88, 'metallic': 0.0, 'transmission': 0.0},
    'fur': {'mio': 'fur', 'roughness': 0.86, 'metallic': 0.0, 'transmission': 0.0},
    'fabric': {'mio': 'fabric', 'roughness': 0.85, 'metallic': 0.0, 'transmission': 0.0},
    'skin': {'mio': 'skin', 'roughness': 0.55, 'metallic': 0.0, 'transmission': 0.0},
    'wood': {'mio': 'wood', 'roughness': 0.65, 'metallic': 0.0, 'transmission': 0.0},
    'unknown': {'mio': 'unknown', 'roughness': 0.65, 'metallic': 0.05, 'transmission': 0.0},
}


def _canonical_json_sha256(obj: Any) -> str:
    """Hash a JSON-native object canonically with NaN rejection."""
    payload = json.dumps(
        obj,
        sort_keys=True,
        separators=(',', ':'),
        ensure_ascii=True,
        allow_nan=False,
    ).encode('utf-8')
    return hashlib.sha256(payload).hexdigest()


def _validate_mesh(mesh: trimesh.Trimesh) -> tuple[np.ndarray, np.ndarray]:
    """Validate finite ordered triangle mesh without mutating caller arrays."""
    pts = np.asarray(mesh.vertices, dtype=np.float64)
    faces = np.asarray(mesh.faces)
    if pts.ndim != 2 or pts.shape[1] != 3 or len(pts) < 3 or not np.isfinite(pts).all():
        raise ValueError('Semantic part graph requires finite 3D mesh vertices')
    if (
        faces.ndim != 2
        or faces.shape[1] != 3
        or len(faces) < 1
        or not np.issubdtype(faces.dtype, np.integer)
        or faces.min() < 0
        or faces.max() >= len(pts)
    ):
        raise ValueError('Semantic part graph requires valid triangle faces')
    if float(np.ptp(pts, axis=0).max()) <= 0.0:
        raise ValueError('Semantic part graph requires non-degenerate spatial extent')
    return np.array(pts, dtype=np.float64, copy=True), np.array(faces, dtype=np.int64, copy=True)


def _to_unit_float(arr: np.ndarray) -> np.ndarray:
    """Convert uint8/uint16/float image array into finite float64 in [0, 1]."""
    if arr.dtype == np.uint8:
        return arr.astype(np.float64) / 255.0
    if np.issubdtype(arr.dtype, np.integer):
        lo, hi = int(arr.min()), int(arr.max())
        if lo < 0:
            raise ValueError('Image pixel values must be non-negative')
        scale = 255.0 if hi <= 255 else 65535.0
        return np.clip(arr.astype(np.float64) / scale, 0.0, 1.0)
    if np.issubdtype(arr.dtype, np.floating):
        if not np.isfinite(arr).all():
            raise ValueError('Image contains non-finite pixel values')
        farr = arr.astype(np.float64)
        if farr.size and farr.max() > 1.0 + 1e-6:
            farr = farr / 255.0
        return np.clip(farr, 0.0, 1.0)
    raise ValueError(f'Unsupported image dtype: {arr.dtype}')


def _coerce_rgba(rgba: Any, height: int, width: int) -> np.ndarray:
    """Normalize image path, PIL Image, (rgb, alpha) tuple, or ndarray to float64 RGBA."""
    if isinstance(rgba, (str, Path)):
        with Image.open(rgba) as im:
            im = ImageOps.exif_transpose(im).convert('RGBA')
            if im.size != (width, height):
                im = im.resize((width, height), Image.Resampling.BILINEAR)
            return np.asarray(im, dtype=np.float64) / 255.0
    if isinstance(rgba, tuple) and len(rgba) == 2:
        rgb_arr = np.asarray(rgba[0])
        alpha_arr = np.asarray(rgba[1])
        if alpha_arr.ndim == 2:
            alpha_arr = alpha_arr[..., None]
        if rgb_arr.shape[:2] != (height, width) or alpha_arr.shape != (height, width, 1):
            raise ValueError('RGB/alpha dimensions disagree with camera dimensions')
        return np.concatenate([_to_unit_float(rgb_arr), _to_unit_float(alpha_arr)], axis=2)
    if hasattr(rgba, 'convert'):
        arr = np.asarray(rgba.convert('RGBA'))
    else:
        arr = np.asarray(rgba)
    if arr.ndim != 3 or arr.shape[:2] != (height, width) or arr.shape[2] not in (3, 4):
        raise ValueError(f'Expected image of shape ({height}, {width}, 3|4), got {arr.shape}')
    unit = _to_unit_float(arr)
    if unit.shape[2] == 3:
        unit = np.concatenate([unit, np.ones((height, width, 1), dtype=np.float64)], axis=2)
    return unit


def _coerce_camera(camera: MaterialCamera | dict[str, Any]) -> MaterialCamera:
    """Validate and return a MaterialCamera instance."""
    if isinstance(camera, MaterialCamera):
        return camera.validate()
    if isinstance(camera, dict):
        return MaterialCamera.from_dict(camera)
    raise ValueError('Expected MaterialCamera or camera dictionary')


def _normalize_views(
    rgba: Any,
    camera: Any,
    views: Sequence[Any] | None,
    check_cancel: Callable[[], None],
) -> list[tuple[np.ndarray, MaterialCamera]]:
    """Collect validated `(rgba_f64, MaterialCamera)` view list without mutating inputs."""
    resolved: list[tuple[np.ndarray, MaterialCamera]] = []
    if views is not None:
        for entry in views:
            check_cancel()
            if isinstance(entry, dict):
                cam = _coerce_camera(entry['camera'])
                img_src = entry.get('rgba') if entry.get('rgba') is not None else entry.get('image_path')
                if img_src is None:
                    raise ValueError('View entry requires rgba or image_path')
                img = _coerce_rgba(img_src, cam.height, cam.width)
            elif isinstance(entry, (tuple, list)) and len(entry) == 2:
                img_src, cam_raw = entry
                cam = _coerce_camera(cam_raw)
                img = _coerce_rgba(img_src, cam.height, cam.width)
            else:
                raise ValueError('Each view must be (rgba, camera) or {"rgba": ..., "camera": ...}')
            resolved.append((img, cam))
    elif rgba is not None and camera is not None:
        cam = _coerce_camera(camera)
        img = _coerce_rgba(rgba, cam.height, cam.width)
        resolved.append((img, cam))
    elif rgba is not None or camera is not None:
        raise ValueError('Single-view mode requires both rgba and camera')
    return resolved


def _mesh_geometry(points: np.ndarray, faces: np.ndarray, check_cancel: Callable[[], None]):
    """Compute immutable geometric descriptors: normals, adjacency, unique edges, components."""
    check_cancel()
    n = len(points)
    p0, p1, p2 = points[faces[:, 0]], points[faces[:, 1]], points[faces[:, 2]]
    cross = np.cross(p1 - p0, p2 - p0)
    dbl_area = np.linalg.norm(cross, axis=1)
    face_areas = 0.5 * dbl_area
    face_normals = np.divide(
        cross,
        np.maximum(dbl_area[:, None], 1e-30),
        out=np.zeros_like(cross),
        where=dbl_area[:, None] > 1e-30,
    )
    a0 = np.arctan2(dbl_area, np.einsum('ij,ij->i', p1 - p0, p2 - p0))
    a1 = np.arctan2(dbl_area, np.einsum('ij,ij->i', p2 - p1, p0 - p1))
    a2 = np.arctan2(dbl_area, np.einsum('ij,ij->i', p0 - p2, p1 - p2))
    vn = np.zeros((n, 3), dtype=np.float64)
    np.add.at(vn, faces[:, 0], face_normals * a0[:, None])
    np.add.at(vn, faces[:, 1], face_normals * a1[:, None])
    np.add.at(vn, faces[:, 2], face_normals * a2[:, None])
    vn_norm = np.linalg.norm(vn, axis=1, keepdims=True)
    vertex_normals = np.divide(vn, np.maximum(vn_norm, 1e-30), out=np.zeros_like(vn), where=vn_norm > 1e-30)

    edge_pairs = np.vstack([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
    edge_pairs = np.unique(np.sort(edge_pairs, axis=1), axis=0)
    rows = np.r_[edge_pairs[:, 0], edge_pairs[:, 1]]
    cols = np.r_[edge_pairs[:, 1], edge_pairs[:, 0]]
    adj = coo_matrix((np.ones(len(rows), dtype=np.float64), (rows, cols)), shape=(n, n)).tocsr()
    n_comp, comp_labels = connected_components(adj, directed=False)

    # Local 1-ring roughness and vertex-to-face mapping
    deg = np.maximum(np.asarray(adj.sum(axis=1)).ravel(), 1.0)
    avg1 = (adj @ points) / deg[:, None]
    normal_dev = np.abs(np.einsum('ij,ij->i', avg1 - points, vertex_normals))
    avg_n1 = (adj @ vertex_normals) / deg[:, None]
    norm_spread = np.clip(1.0 - np.einsum('ij,ij->i', vertex_normals, avg_n1), 0.0, 2.0)
    return {
        'face_normals': face_normals,
        'face_areas': face_areas,
        'vertex_normals': vertex_normals,
        'edges': edge_pairs,
        'adj': adj,
        'degree': deg,
        'n_components': int(n_comp),
        'component_labels': comp_labels,
        'normal_dev': normal_dev,
        'norm_spread': norm_spread,
    }


def _estimate_symmetry_plane(
    points: np.ndarray,
    extent: float,
    primary_cam: MaterialCamera | None,
    check_cancel: Callable[[], None],
) -> dict[str, Any]:
    """Algorithmically locate the dominant bilateral symmetry plane via reflection distance."""
    check_cancel()
    sample = points[np.linspace(0, len(points) - 1, min(len(points), 2048), dtype=int)]
    tree = cKDTree(points)

    # Prefer lateral camera X axis mapped to nearest canonical axis if available
    candidate_axes = [0, 1, 2]
    if primary_cam is not None:
        cam_right = primary_cam.world_to_camera[0, :3]
        pref = int(np.argmax(np.abs(cam_right)))
        candidate_axes = [pref] + [a for a in (0, 1, 2) if a != pref]

    best_ax = candidate_axes[0]
    best_off = float(np.median(points[:, best_ax]))
    best_err = float('inf')

    for ax in candidate_axes:
        check_cancel()
        lo = float(np.percentile(points[:, ax], 44))
        hi = float(np.percentile(points[:, ax], 56))
        for off in np.linspace(lo, hi, 11):
            refl = sample.copy()
            refl[:, ax] = 2.0 * off - refl[:, ax]
            d, _ = tree.query(refl)
            err = float(np.median(d))
            if err < best_err - 1e-6 * extent:
                best_err = err
                best_ax = ax
                best_off = float(off)

    span = 0.02 * float(np.ptp(points[:, best_ax]))
    for off in np.linspace(best_off - span, best_off + span, 17):
        check_cancel()
        refl = sample.copy()
        refl[:, best_ax] = 2.0 * off - refl[:, best_ax]
        d, _ = tree.query(refl)
        err = float(np.median(d))
        if err < best_err:
            best_err = err
            best_off = float(off)

    return {
        'axis': int(best_ax),
        'offset': float(best_off),
        'median_error': float(best_err),
        'error_fraction': float(best_err / max(extent, 1e-12)),
    }


def _canonical_frame_vectors(
    points: np.ndarray,
    sym_axis: int,
    primary_cam: MaterialCamera | None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Derive orthonormal `(lat_vec, up_vec, fwd_vec)` consistent with camera or mesh axes."""
    lat_vec = np.zeros(3, dtype=np.float64)
    lat_vec[sym_axis] = 1.0
    if primary_cam is not None:
        cam_r = primary_cam.world_to_camera[0, :3]
        if float(cam_r @ lat_vec) < 0.0:
            lat_vec = -lat_vec
        cam_up = -primary_cam.world_to_camera[1, :3]
        cam_up = cam_up - (cam_up @ lat_vec) * lat_vec
        up_norm = float(np.linalg.norm(cam_up))
        if up_norm > 1e-6:
            cam_up /= up_norm
            up_ax = int(np.argmax(np.abs(cam_up)))
            up_vec = np.zeros(3, dtype=np.float64)
            up_vec[up_ax] = 1.0 if cam_up[up_ax] >= 0.0 else -1.0
            if abs(up_ax) == sym_axis:
                up_ax = (sym_axis + 1) % 3
                up_vec = np.zeros(3, dtype=np.float64)
                up_vec[up_ax] = 1.0
        else:
            up_ax = (sym_axis + 1) % 3
            up_vec = np.zeros(3, dtype=np.float64)
            up_vec[up_ax] = 1.0
        fwd_vec = np.cross(lat_vec, up_vec)
        # Ensure fwd points toward primary camera center
        cam_to_center = primary_cam.center - np.median(points, axis=0)
        if float(cam_to_center @ fwd_vec) < 0.0:
            fwd_vec = -fwd_vec
    else:
        ext = np.ptp(points, axis=0)
        rem = [a for a in (0, 1, 2) if a != sym_axis]
        up_ax = max(rem, key=lambda a: float(ext[a]))
        up_vec = np.zeros(3, dtype=np.float64)
        up_vec[up_ax] = 1.0
        fwd_vec = np.cross(lat_vec, up_vec)
    fwd_vec /= max(float(np.linalg.norm(fwd_vec)), 1e-12)
    return lat_vec, up_vec, fwd_vec


def _observe_views(
    mesh: trimesh.Trimesh,
    points: np.ndarray,
    faces: np.ndarray,
    geom: dict[str, Any],
    views: list[tuple[np.ndarray, MaterialCamera]],
    check_cancel: Callable[[], None],
) -> tuple[list[dict[str, Any]], dict[str, np.ndarray]]:
    """Render calibrated z-buffers for all views and fuse 2D RGB/HSV onto 3D vertices."""
    n = len(points)
    vn = geom['vertex_normals']
    fn = geom['face_normals']
    rgb_acc = np.zeros((n, 3), dtype=np.float64)
    w_acc = np.zeros(n, dtype=np.float64)
    vis_max = np.zeros(n, dtype=np.float64)
    view_records: list[dict[str, Any]] = []

    extent = float(np.ptp(points, axis=0).max())
    for idx, (rgba, cam) in enumerate(views):
        check_cancel()
        depth, fids, bary = render_buffers(mesh, cam)
        h, w = depth.shape
        uv, z_cam = cam.project(points)
        px = np.clip(np.rint(np.nan_to_num(uv[:, 0], nan=-1.0)).astype(np.int64), 0, w - 1)
        py = np.clip(np.rint(np.nan_to_num(uv[:, 1], nan=-1.0)).astype(np.int64), 0, h - 1)
        in_b = (uv[:, 0] >= 0.0) & (uv[:, 0] < w) & (uv[:, 1] >= 0.0) & (uv[:, 1] < h) & (z_cam > 0.0)
        d_buf = depth[py, px]
        tol = max(0.015 * extent, 1e-4)
        vis_v = in_b & (d_buf > 0.0) & (np.abs(z_cam - d_buf) <= tol)

        cam_dir = cam.center - points
        cam_dir /= np.maximum(np.linalg.norm(cam_dir, axis=1, keepdims=True), 1e-12)
        cos_v = np.clip(np.einsum('ij,ij->i', vn, cam_dir), 0.0, 1.0)
        vis_v &= cos_v > 0.05

        rgb_u8 = np.clip(np.rint(rgba[..., :3] * 255.0), 0, 255).astype(np.uint8)
        hsv = cv2.cvtColor(rgb_u8, cv2.COLOR_RGB2HSV)
        fg_mask = rgba[..., 3] > 0.5

        w_v = np.where(vis_v & fg_mask[py, px], cos_v ** 2, 0.0)
        rgb_acc += rgba[py, px, :3] * w_v[:, None]
        w_acc += w_v
        vis_max = np.maximum(vis_max, np.where(vis_v, cos_v, 0.0))

        view_records.append({
            'view_index': idx,
            'camera': cam,
            'rgba': rgba,
            'hsv': hsv,
            'fg_mask': fg_mask,
            'depth': depth,
            'fids': fids,
            'bary': bary,
            'uv': uv,
            'z_cam': z_cam,
            'px': px,
            'py': py,
            'vis_v': vis_v,
            'cos_v': cos_v,
        })

    # Compute fused per-vertex RGB/HSV
    has_obs = w_acc > 1e-8
    v_rgb = np.zeros((n, 3), dtype=np.float64)
    v_rgb[has_obs] = np.clip(rgb_acc[has_obs] / w_acc[has_obs, None], 0.0, 1.0)
    v_hsv = cv2.cvtColor(np.clip(np.rint(v_rgb * 255.0), 0, 255).astype(np.uint8).reshape(-1, 1, 3), cv2.COLOR_RGB2HSV).reshape(-1, 3)

    return view_records, {
        'has_obs': has_obs,
        'vis_max': vis_max,
        'v_rgb': v_rgb,
        'v_hue': v_hsv[:, 0].astype(np.float64) * 2.0,
        'v_sat': v_hsv[:, 1].astype(np.float64) / 255.0,
        'v_val': v_hsv[:, 2].astype(np.float64) / 255.0,
    }


def _ir_ls_surface_fit(
    A: np.ndarray,
    b: np.ndarray,
    *,
    asym_pos_suppress: float = 1.0,
    iters: int = 12,
) -> tuple[np.ndarray, np.ndarray]:
    """Iteratively reweighted least squares surface fit, optionally suppressing positive outliers."""
    w = np.ones(len(b), dtype=np.float64)
    coef = np.zeros(A.shape[1], dtype=np.float64)
    for _ in range(iters):
        coef, *_ = np.linalg.lstsq(A * w[:, None], b * w, rcond=None)
        res = b - A @ coef
        mad = max(1.4826 * float(np.median(np.abs(res))), 1e-5)
        if asym_pos_suppress < 1.0:
            w = np.where(
                res > 2.2 * mad,
                asym_pos_suppress * (2.2 * mad) / np.maximum(res, 1e-8),
                np.where(np.abs(res) <= 3.0 * mad, 1.0, (3.0 * mad) / np.maximum(np.abs(res), 1e-8)),
            )
        else:
            w = np.where(np.abs(res) <= 2.5 * mad, 1.0, (2.5 * mad) / np.maximum(np.abs(res), 1e-8))
    res = b - A @ coef
    return coef, res


def _detect_windshield_and_blister(
    points: np.ndarray,
    faces: np.ndarray,
    geom: dict[str, Any],
    view_rec: dict[str, Any],
    up_vec: np.ndarray,
    fwd_vec: np.ndarray,
    extent: float,
    check_cancel: Callable[[], None],
) -> dict[str, Any] | None:
    """Detect sloped translucent windshield glass sheet and interior mirror blister."""
    check_cancel()
    rgba = view_rec['rgba']
    hsv = view_rec['hsv']
    fg_er = cv2.erode(view_rec['fg_mask'].astype(np.uint8), np.ones((7, 7), np.uint8)) > 0
    if not fg_er.any():
        return None
    sat = hsv[..., 1].astype(np.float64) / 255.0
    val = hsv[..., 2].astype(np.float64) / 255.0
    fids = view_rec['fids']
    fn = geom['face_normals']
    vn = geom['vertex_normals']

    bright_glass = fg_er & (sat < 0.26) & (val > 0.62)
    n_gc, lbl_g, st_g, _ = cv2.connectedComponentsWithStats(bright_glass.astype(np.uint8))
    fg_area = float(fg_er.sum())
    best_id = -1
    best_score = 0.0
    for cid in range(1, n_gc):
        area = int(st_g[cid, cv2.CC_STAT_AREA])
        if area < 0.015 * fg_area:
            continue
        m_pix = (lbl_g == cid) & (fids >= 0)
        if int(m_pix.sum()) < 100:
            continue
        fn_mean = fn[fids[m_pix]].mean(0)
        up_dot = float(fn_mean @ up_vec)
        fwd_dot = float(fn_mean @ fwd_vec)
        # Windshield slopes significantly both upward and forward
        if up_dot > 0.45 and fwd_dot > 0.35:
            score = area * up_dot * fwd_dot
            if score > best_score:
                best_score = score
                best_id = cid

    if best_id < 0:
        return None

    glass_bright_mask = lbl_g == best_id
    gy, gx = np.nonzero(glass_bright_mask)
    g_x0, g_x1 = int(gx.min()), int(gx.max())
    g_y0, g_y1 = int(gy.min()), int(gy.max())
    hull_pts = cv2.convexHull(np.column_stack([gx, gy]).astype(np.int32))
    glass_filled = np.zeros_like(glass_bright_mask, dtype=np.uint8)
    cv2.fillConvexPoly(glass_filled, hull_pts, 1)
    glass_filled_b = glass_filled > 0

    px, py = view_rec['px'], view_rec['py']
    vis_v = view_rec['vis_v']
    uv, z_cam = view_rec['uv'], view_rec['z_cam']
    vn_up = vn @ up_vec
    vn_fwd = vn @ fwd_vec
    dist_edge = cv2.distanceTransform(glass_filled, cv2.DIST_L2, 3)

    clean_v = vis_v & glass_bright_mask[py, px] & (dist_edge[py, px] >= 5.0) & (vn_up > 0.55) & (vn_fwd > 0.35)
    if int(clean_v.sum()) < 64:
        return None

    # Local sheet frame (u_ax, v_ax, n0) around clean glass samples
    n0 = np.median(vn[clean_v], axis=0)
    n0 /= max(float(np.linalg.norm(n0)), 1e-12)
    c0 = np.median(points[clean_v], axis=0)
    u_ax = np.cross(up_vec, n0)
    if float(np.linalg.norm(u_ax)) < 1e-6:
        u_ax = np.array([1.0, 0.0, 0.0], dtype=np.float64)
    u_ax -= (u_ax @ n0) * n0
    u_ax /= max(float(np.linalg.norm(u_ax)), 1e-12)
    v_ax = np.cross(n0, u_ax)

    def _sheet_design(pts: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        rel = pts - c0
        cu = rel @ u_ax
        cv_c = rel @ v_ax
        cn = rel @ n0
        A = np.column_stack([np.ones_like(cu), cu, cv_c, cu * cu, cu * cv_c, cv_c * cv_c, cu * cu * cu, (cu * cu) * cv_c])
        return A, cn

    A_cg, cn_cg = _sheet_design(points[clean_v])
    coef_g, res_cg = _ir_ls_surface_fit(A_cg, cn_cg, asym_pos_suppress=0.005, iters=15)
    # Check sheet flatness: clean glass must fit a smooth sheet tightly (< 0.003 * extent median)
    if float(np.median(np.abs(res_cg))) > 0.003 * extent:
        return None

    A_all, cn_all = _sheet_design(points)
    res_all = cn_all - A_all @ coef_g

    h_img, w_img = glass_filled_b.shape
    dist_lr = np.minimum(uv[:, 0] - g_x0, g_x1 - uv[:, 0])
    in_ws_proj = (
        (uv[:, 0] >= 0.0)
        & (uv[:, 0] < w_img)
        & (uv[:, 1] >= 0.0)
        & (uv[:, 1] < h_img)
        & (z_cam > 0.0)
        & glass_filled_b[py, px]
    )
    ws_interior_proj = (
        in_ws_proj
        & (dist_lr >= max(10.0, 0.04 * (g_x1 - g_x0)))
        & (uv[:, 1] >= g_y0 + 3.0)
        & (uv[:, 1] <= g_y1 - max(6.0, 0.08 * (g_y1 - g_y0)))
        & (np.abs(res_all) < 0.03 * extent)
    )
    ws_interior = vis_v & ws_interior_proj
    adj = geom['adj']
    pos_tol = max(0.0006 * extent, 0.0010)
    cand_b = np.flatnonzero(ws_interior & (res_all > pos_tol))

    blister_seeds: list[int] = []
    if len(cand_b):
        nc, cl = connected_components(adj[cand_b][:, cand_b], directed=False)
        for k in range(nc):
            m = cand_b[cl == k]
            if len(m) < 10:
                continue
            rk = res_all[m]
            mean_v = float(val[py[m], px[m]].mean())
            u_span = float(np.ptp(uv[m, 0])) / max(g_x1 - g_x0, 1)
            v_rel = float((uv[m, 1].mean() - g_y0) / max(g_y1 - g_y0, 1))
            if u_span < 0.40 and v_rel < 0.78 and float(rk.max()) > 0.0025 * extent and mean_v < 0.68:
                blister_seeds.extend(m.tolist())

    blister_seeds_arr = np.unique(np.asarray(blister_seeds, dtype=np.int64))
    n_verts = len(points)
    blister_core = np.zeros(0, dtype=np.int64)
    blister_collar = np.zeros(0, dtype=np.int64)

    if len(blister_seeds_arr):
        mask_b = np.zeros(n_verts, dtype=bool)
        mask_b[blister_seeds_arr] = True
        for _ in range(2):
            nbr = (adj @ mask_b.astype(np.float64)) > 0.0
            mask_b = (mask_b | nbr) & ws_interior_proj
        pad_px = max(4.0, 0.015 * (g_x1 - g_x0))
        b_u0, b_u1 = float(uv[blister_seeds_arr, 0].min()) - pad_px, float(uv[blister_seeds_arr, 0].max()) + pad_px
        b_v0, b_v1 = float(uv[blister_seeds_arr, 1].min()) - pad_px, float(uv[blister_seeds_arr, 1].max()) + pad_px
        in_box = ws_interior_proj & (uv[:, 0] >= b_u0) & (uv[:, 0] <= b_u1) & (uv[:, 1] >= b_v0) & (uv[:, 1] <= b_v1)
        blister_core = np.flatnonzero(mask_b | in_box)
        core_flag = np.zeros(n_verts, dtype=np.float64)
        core_flag[blister_core] = 1.0
        ring = np.flatnonzero(((adj @ core_flag) > 0.0) & ws_interior_proj)
        blister_collar = np.setdiff1d(ring, blister_core)

    # Full windshield mask (bright + interior glass excl. bottom wipers and excl. blister)
    ws_all_mask = in_ws_proj & (np.abs(res_all) < 0.025 * extent) & (vn_up > 0.35) & (vn_fwd > 0.25)
    # Detect wipers along bottom of windshield quad (protruding 3D blades near g_y1, not flat glass over seats)
    wiper_zone = (
        in_ws_proj
        & (uv[:, 1] >= g_y0 + 0.72 * (g_y1 - g_y0))
        & ((res_all > 0.0008 * extent) | ((val[py, px] < 0.25) & (geom['norm_spread'] > 0.02)))
        & (np.abs(res_all) < 0.03 * extent)
    )
    wiper_ids = np.flatnonzero(wiper_zone)
    ws_clean_mask = ws_all_mask.copy()
    ws_clean_mask[wiper_ids] = False
    if len(blister_core):
        ws_clean_mask[blister_core] = False

    # Compute smooth displacement flattening the blister onto the outer glass sheet
    disp = np.zeros_like(points)
    if len(blister_core):
        target_pts = points.copy()
        target_pts[blister_core] -= res_all[blister_core, None] * n0
        if len(blister_collar):
            target_pts[blister_collar] -= 0.55 * res_all[blister_collar, None] * n0
        deg = geom['degree']
        for _ in range(8):
            avg_p = (adj @ target_pts) / deg[:, None]
            delta_t = avg_p[blister_core] - target_pts[blister_core]
            delta_t -= np.sum(delta_t * n0, axis=1, keepdims=True) * n0
            target_pts[blister_core] += 0.40 * delta_t
        disp[blister_core] = target_pts[blister_core] - points[blister_core]
        if len(blister_collar):
            disp[blister_collar] = target_pts[blister_collar] - points[blister_collar]

    return {
        'windshield_ids': np.flatnonzero(ws_clean_mask),
        'blister_seed_ids': blister_seeds_arr,
        'blister_core_ids': blister_core,
        'blister_collar_ids': blister_collar,
        'wiper_ids': wiper_ids,
        'glass_bbox_2d': [g_x0, g_y0, g_x1, g_y1],
        'glass_filled_mask': glass_filled_b,
        'sheet_origin': c0.tolist(),
        'sheet_normal': n0.tolist(),
        'sheet_u_axis': u_ax.tolist(),
        'sheet_v_axis': v_ax.tolist(),
        'sheet_coeffs': coef_g.tolist(),
        'res_all': res_all,
        'displacement': disp,
        'blister_peak_before': float(res_all[blister_seeds_arr].max()) if len(blister_seeds_arr) else 0.0,
        'blister_rms_before': float(np.sqrt(np.mean(res_all[blister_seeds_arr] ** 2))) if len(blister_seeds_arr) else 0.0,
    }


def _measure_lamp_radius_3d(
    pts_fwd: np.ndarray,
    lat: np.ndarray,
    up: np.ndarray,
    z_bg: np.ndarray,
    fascia_band: np.ndarray,
    lamp_infos: list[dict[str, Any]],
    idx: int,
) -> float:
    """Measure the 3D bulge radius of lamp `idx` outward from its center over its Voronoi fascia cell."""
    L = lamp_infos[idx]
    R = L['r_ref_3d']
    c_lat, c_up = L['c_lat'], L['c_up']
    d_lat_up = np.hypot(lat - c_lat, up - c_up)
    loc = fascia_band & (d_lat_up <= 1.65 * R)
    for jdx, L2 in enumerate(lamp_infos):
        if jdx != idx:
            loc &= d_lat_up <= np.hypot(lat - L2['c_lat'], up - L2['c_up'])
    if not loc.any():
        return R

    dz = pts_fwd[loc] - z_bg[loc]
    rv = d_lat_up[loc]
    bins = np.linspace(0.0, 1.55 * R, 16)
    prof_r, prof_dz = [], []
    for b0, b1 in zip(bins[:-1], bins[1:]):
        m = (rv >= b0) & (rv < b1)
        if m.any():
            prof_r.append(0.5 * (b0 + b1))
            prof_dz.append(float(np.median(dz[m])))
    if len(prof_r) < 3:
        return R

    pr = np.asarray(prof_r, dtype=np.float64)
    pdz = np.asarray(prof_dz, dtype=np.float64)
    center_val = float(np.max(pdz[pr <= 0.65 * R])) if (pr <= 0.65 * R).any() else float(pdz[0])
    outer_min = float(np.min(pdz[pr >= 0.85 * R])) if (pr >= 0.85 * R).any() else 0.0
    # Reference baseline is 0 (the fitted dark grille sheet) or lower outer trough if negative
    base_val = min(0.0, outer_min)
    prom = max(center_val - base_val, 0.004)
    thresh = base_val + 0.35 * prom

    for k in range(len(pr) - 1):
        if pdz[k] >= thresh and pdz[k + 1] < thresh:
            t = (thresh - pdz[k]) / min(pdz[k + 1] - pdz[k], -1e-9)
            return float(pr[k] + t * (pr[k + 1] - pr[k]))
    above = pr[pdz >= thresh]
    return float(above.max()) if len(above) else R


def _detect_4_headlights(
    points: np.ndarray,
    faces: np.ndarray,
    geom: dict[str, Any],
    view_rec: dict[str, Any],
    lat_vec: np.ndarray,
    up_vec: np.ndarray,
    fwd_vec: np.ndarray,
    sym_offset: float,
    extent: float,
    check_cancel: Callable[[], None],
) -> dict[str, Any] | None:
    """Detect 4 circular front headlights in 2D+3D, measure inflation, and compute bezel/valley redraw."""
    check_cancel()
    rgba = view_rec['rgba']
    hsv = view_rec['hsv']
    fg_er = cv2.erode(view_rec['fg_mask'].astype(np.uint8), np.ones((7, 7), np.uint8)) > 0
    if not fg_er.any():
        return None
    gray = cv2.cvtColor(np.clip(np.rint(rgba[..., :3] * 255.0), 0, 255).astype(np.uint8), cv2.COLOR_RGB2GRAY).astype(np.float64) / 255.0
    sat = hsv[..., 1].astype(np.float64) / 255.0
    val = hsv[..., 2].astype(np.float64) / 255.0

    bright_n = fg_er & (val > 0.42) & (sat < 0.34)
    bright_cl = cv2.morphologyEx(
        bright_n.astype(np.uint8),
        cv2.MORPH_CLOSE,
        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)),
    ) > 0
    cnts, _ = cv2.findContours(bright_cl.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    fg_area = float(fg_er.sum())
    h_img, w_img = gray.shape

    cands: list[tuple[float, float, float, float]] = []
    for c in cnts:
        area = cv2.contourArea(c)
        if area < fg_area * 0.0018 or area > fg_area * 0.045:
            continue
        hull = cv2.convexHull(c)
        h_area = cv2.contourArea(hull)
        h_perim = cv2.arcLength(hull, True)
        hull_circ = 4.0 * np.pi * h_area / max(h_perim * h_perim, 1e-6)
        (cx, cy), rad = cv2.minEnclosingCircle(c)
        fill = area / max(np.pi * rad * rad, 1e-6)
        _, _, bw, bh = cv2.boundingRect(c)
        asp = min(bw, bh) / max(bw, bh, 1)
        if hull_circ < 0.78 or fill < 0.65 or asp < 0.75:
            continue
        # Ring surround contrast check
        y0, y1 = max(0, int(cy - 1.7 * rad)), min(h_img, int(cy + 1.7 * rad) + 1)
        x0, x1 = max(0, int(cx - 1.7 * rad)), min(w_img, int(cx + 1.7 * rad) + 1)
        yy, xx = np.ogrid[y0:y1, x0:x1]
        rr = np.hypot(xx - cx, yy - cy)
        sub_g = gray[y0:y1, x0:x1]
        sub_fg = fg_er[y0:y1, x0:x1]
        in_m = rr <= 0.85 * rad
        ring_m = (rr >= 1.15 * rad) & (rr <= 1.55 * rad) & sub_fg
        if not in_m.any() or not ring_m.any():
            continue
        contrast = float(np.median(sub_g[in_m])) - float(np.median(sub_g[ring_m]))
        if contrast > 0.18:
            cands.append((float(cx), float(cy), float(rad), contrast))

    if len(cands) < 4:
        return None

    # Select best collinear horizontal group of 4 circular lamps
    cands.sort(key=lambda t: t[0])
    if len(cands) > 4:
        best_4 = None
        best_score = -1e9
        from itertools import combinations
        for quad in combinations(cands, 4):
            ys = np.array([q[1] for q in quad])
            rs = np.array([q[2] for q in quad])
            y_spread = float(np.ptp(ys)) / max(float(np.mean(rs)), 1.0)
            r_cv = float(np.std(rs) / max(np.mean(rs), 1.0))
            sc = sum(q[3] for q in quad) - 0.5 * y_spread - r_cv
            if sc > best_score:
                best_score = sc
                best_4 = list(quad)
        cands = best_4 if best_4 is not None else cands[:4]

    fids = view_rec['fids']
    bary = view_rec['bary']
    lat = points @ lat_vec
    up = points @ up_vec
    fwd = points @ fwd_vec

    lamp_infos: list[dict[str, Any]] = []
    part_names = (
        'headlight_outer_left',
        'headlight_inner_left',
        'headlight_inner_right',
        'headlight_outer_right',
    )
    for idx, (cx, cy, r2d, contrast) in enumerate(cands):
        ix, iy = int(round(cx)), int(round(cy))
        if not (0 <= ix < w_img and 0 <= iy < h_img and fids[iy, ix] >= 0):
            return None
        fi = int(fids[iy, ix])
        p_cen = (points[faces[fi]] * bary[iy, ix, :, None]).sum(axis=0)
        c_lat, c_up = float(p_cen @ lat_vec), float(p_cen @ up_vec)
        rims = []
        for ang in np.linspace(0.0, 2.0 * np.pi, 16, endpoint=False):
            rx = int(round(cx + r2d * np.cos(ang)))
            ry = int(round(cy + r2d * np.sin(ang)))
            if 0 <= rx < w_img and 0 <= ry < h_img and fids[ry, rx] >= 0:
                rp = (points[faces[int(fids[ry, rx])]] * bary[ry, rx, :, None]).sum(axis=0)
                rims.append(float(np.hypot((rp @ lat_vec) - c_lat, (rp @ up_vec) - c_up)))
        if not rims:
            return None
        r3d = float(np.median(rims))
        lamp_infos.append({
            'part_id': part_names[idx],
            'cx_2d': cx,
            'cy_2d': cy,
            'r_ref_2d': r2d,
            'contrast_2d': contrast,
            'c_3d': p_cen,
            'c_lat': c_lat,
            'c_up': c_up,
            'r_ref_3d': r3d,
        })

    y_med = float(np.median([L['c_up'] for L in lamp_infos]))
    r_med = float(np.median([L['r_ref_3d'] for L in lamp_infos]))
    x_mid_lamps = 0.5 * (lamp_infos[0]['c_lat'] + lamp_infos[-1]['c_lat'])
    x_min_f = min(L['c_lat'] for L in lamp_infos) - 1.5 * r_med
    x_max_f = max(L['c_lat'] for L in lamp_infos) + 1.5 * r_med
    fwd_min = float(np.min([float(L['c_3d'] @ fwd_vec) for L in lamp_infos])) - 0.04 * extent

    vis_v = view_rec['vis_v']
    px, py = view_rec['px'], view_rec['py']
    fascia_band = vis_v & (fwd > fwd_min) & (lat >= x_min_f) & (lat <= x_max_f) & (np.abs(up - y_med) <= 0.80 * r_med)
    dark_grille = (
        fascia_band
        & (val[py, px] < 0.30)
        & (sat[py, px] < 0.40)
        & (np.abs(lat - x_mid_lamps) > 1.25 * r_med)
    )
    for L in lamp_infos:
        dark_grille &= np.hypot(lat - L['c_lat'], up - L['c_up']) > 1.30 * L['r_ref_3d']

    if int(dark_grille.sum()) < 24:
        return None

    gx_f = lat[dark_grille] - x_mid_lamps
    gy_f = up[dark_grille] - y_med
    gz_f = fwd[dark_grille]
    A_g = np.column_stack([np.ones_like(gx_f), gx_f, gx_f * gx_f, gy_f])
    coef_gf, _ = _ir_ls_surface_fit(A_g, gz_f, asym_pos_suppress=1.0, iters=10)

    dx_all = lat - x_mid_lamps
    dy_all = up - y_med
    z_bg = np.column_stack([np.ones(len(points)), dx_all, dx_all * dx_all, dy_all]) @ coef_gf

    # Compute smooth deterministic 4-headlight + deepened saddle valley redraw displacement
    dy_norm = np.abs(up - y_med) / max(r_med, 1e-8)
    wy = np.where(dy_norm <= 1.05, 1.0, np.clip(1.0 - (dy_norm - 1.05) / 0.30, 0.0, 1.0))
    wy = wy * wy * (3.0 - 2.0 * wy)
    w_center_guard = np.clip((np.abs(lat - x_mid_lamps) - 1.25 * r_med) / max(0.60 * r_med, 1e-8), 0.0, 1.0)
    vn_fwd = geom['vertex_normals'] @ fwd_vec
    front_mask = (fwd > fwd_min) & (vn_fwd > 0.25) & (wy > 0.0) & (w_center_guard > 0.0)
    w_mask = np.where(front_mask, wy * w_center_guard, 0.0)

    lamp_influence = np.zeros(len(points), dtype=np.float64)
    lamp_profile = np.zeros(len(points), dtype=np.float64)
    lens_h = 0.0080 * extent
    bezel_d = 0.0030 * extent
    valley_d = 0.0040 * extent

    for L in lamp_infos:
        R = L['r_ref_3d']
        r = np.hypot(lat - L['c_lat'], up - L['c_up'])
        env = np.clip(1.0 - np.clip((r - 1.15 * R) / max(0.35 * R, 1e-8), 0.0, 1.0), 0.0, 1.0)
        env = env * env * (3.0 - 2.0 * env)
        lamp_influence = np.maximum(lamp_influence, env)
        u_r = np.clip(r / max(1.03 * R, 1e-8), 0.0, 1.0)
        lens = np.where(r <= 1.03 * R, lens_h * np.maximum(1.0 - u_r ** 4, 0.0), 0.0)
        bezel = -bezel_d * np.exp(-((r - 1.08 * R) / max(0.09 * R, 1e-8)) ** 2)
        lamp_profile = np.maximum(lamp_profile, lens) + bezel

    valley_dep = np.zeros(len(points), dtype=np.float64)
    for i0, i1 in ((0, 1), (2, 3)):
        l0, l1 = lamp_infos[i0], lamp_infos[i1]
        m_lat = 0.5 * (l0['c_lat'] + l1['c_lat'])
        m_up = 0.5 * (l0['c_up'] + l1['c_up'])
        d_lat = l1['c_lat'] - l0['c_lat']
        d_up = l1['c_up'] - l0['c_up']
        sep = max(float(np.hypot(d_lat, d_up)), 1e-8)
        ax_l, ax_u = d_lat / sep, d_up / sep
        p_l, p_u = -ax_u, ax_l
        rl, ru = lat - m_lat, up - m_up
        s_along = rl * ax_l + ru * ax_u
        s_perp = rl * p_l + ru * p_u
        g_val = np.exp(-((s_along / (0.20 * sep)) ** 2) - ((s_perp / max(0.90 * r_med, 1e-8)) ** 2))
        valley_dep += -valley_d * g_val
        lamp_influence = np.maximum(lamp_influence, g_val)

    z_desired = z_bg + lamp_profile + valley_dep
    alpha_f = w_mask * lamp_influence
    dfwd = (z_desired - fwd) * alpha_f
    disp = dfwd[:, None] * fwd_vec[None, :]
    fwd_after = fwd + dfwd

    # Measure before/after radii and saddle valley depths
    per_lamp_diag: list[dict[str, Any]] = []
    for idx, L in enumerate(lamp_infos):
        R = L['r_ref_3d']
        r_b = _measure_lamp_radius_3d(fwd, lat, up, z_bg, fascia_band, lamp_infos, idx)
        r_a = _measure_lamp_radius_3d(fwd_after, lat, up, z_bg, fascia_band, lamp_infos, idx)
        L['r_mesh_3d'] = r_b
        L['r_mesh_3d_after'] = r_a
        L['ratio_before'] = r_b / max(R, 1e-8)
        L['ratio_after'] = r_a / max(R, 1e-8)
        # Partition vertex indices belonging to each headlight bezel+lens
        d_xy = np.hypot(lat - L['c_lat'], up - L['c_up'])
        v_mask = (fwd > fwd_min) & (vn_fwd > 0.15) & (d_xy <= 1.15 * R)
        for jdx, L2 in enumerate(lamp_infos):
            if jdx != idx:
                v_mask &= d_xy <= np.hypot(lat - L2['c_lat'], up - L2['c_up'])
        L['vertex_ids'] = np.flatnonzero(v_mask)
        per_lamp_diag.append({
            'part_id': L['part_id'],
            'center_2d': [L['cx_2d'], L['cy_2d']],
            'center_3d': L['c_3d'].tolist(),
            'r_ref_2d': L['r_ref_2d'],
            'r_ref_3d': R,
            'r_mesh_3d': r_b,
            'r_mesh_3d_after': r_a,
            'mesh_to_ref_ratio': L['ratio_before'],
            'mesh_to_ref_ratio_after': L['ratio_after'],
        })

    # Valley depth before/after
    pair_valleys: dict[str, dict[str, float]] = {}
    dz0 = fwd - z_bg
    dz1 = fwd_after - z_bg
    for i0, i1, pname in ((0, 1, 'left_pair'), (2, 3, 'right_pair')):
        m_lat = 0.5 * (lamp_infos[i0]['c_lat'] + lamp_infos[i1]['c_lat'])
        m_up = 0.5 * (lamp_infos[i0]['c_up'] + lamp_infos[i1]['c_up'])
        near = fascia_band & (np.hypot(lat - m_lat, up - m_up) < 0.35 * r_med)
        v0_m = float(np.median(dz0[near])) if near.any() else 0.0
        v1_m = float(np.median(dz1[near])) if near.any() else 0.0
        pair_valleys[pname] = {
            'dz_mid_before': v0_m,
            'dz_mid_after': v1_m,
            'valley_deepened': v0_m - v1_m,
        }

    return {
        'lamps': lamp_infos,
        'per_lamp_diag': per_lamp_diag,
        'pair_valleys': pair_valleys,
        'fascia_y_med': y_med,
        'fascia_r_med': r_med,
        'fascia_x_mid': x_mid_lamps,
        'fascia_fwd_min': fwd_min,
        'z_bg': z_bg,
        'displacement': disp,
        'grille_zone': (fwd > fwd_min) & (lat >= x_min_f) & (lat <= x_max_f) & (np.abs(up - y_med) <= 1.20 * r_med) & (vn_fwd > 0.10),
    }


def _make_part_entry(
    *,
    part_id: str,
    parent_id: str | None,
    instance_index: int,
    category: str,
    vertex_indices: np.ndarray,
    face_indices: np.ndarray,
    points: np.ndarray,
    material_class: str,
    role: str,
    smooth_weight: float,
    redraw_weight: float,
    suppress_through_glass_interior: bool,
    preserve_creases: bool,
    matchable: bool,
    epipolar_weight: float,
    is_transparent_or_specular: bool,
    silhouette_priority: float,
    primitive_type: str,
    fit_params: dict[str, Any],
    symmetry_pair_id: str | None,
    joint_name: str,
    parent_joint: str | None,
    dof_type: str,
    pivot_3d: list[float] | None = None,
    axis_3d: list[float] | None = None,
    is_interior_artifact: bool = False,
) -> dict[str, Any]:
    """Assemble one semantic part entry containing all 6 required app function specs."""
    v_ids = np.unique(np.asarray(vertex_indices, dtype=np.int64))
    f_ids = np.unique(np.asarray(face_indices, dtype=np.int64))
    if len(v_ids):
        sub_pts = points[v_ids]
        cen = [float(x) for x in sub_pts.mean(axis=0)]
        bmin = [float(x) for x in sub_pts.min(axis=0)]
        bmax = [float(x) for x in sub_pts.max(axis=0)]
    else:
        cen = [0.0, 0.0, 0.0]
        bmin = [0.0, 0.0, 0.0]
        bmax = [0.0, 0.0, 0.0]

    mat_def = _CANONICAL_MATERIAL_DEFAULTS.get(material_class, _CANONICAL_MATERIAL_DEFAULTS['unknown'])
    mio_class = resolve_semantic_material_class(mat_def['mio'], default='plastic')
    mio_spec = SEMANTIC_MATERIAL_SPECS.get(mio_class, SEMANTIC_MATERIAL_SPECS['unknown'])
    pivot = pivot_3d if pivot_3d is not None else cen
    axis = axis_3d if axis_3d is not None else [1.0, 0.0, 0.0]
    ax_arr = np.asarray(axis, dtype=np.float64)
    ax_n = float(np.linalg.norm(ax_arr))
    axis_unit = (ax_arr / ax_n).tolist() if ax_n > 1e-12 else [1.0, 0.0, 0.0]

    fit_full = dict(fit_params)
    fit_full.setdefault('bounds_min', bmin)
    fit_full.setdefault('bounds_max', bmax)
    fit_full.setdefault('centroid', cen)

    return {
        'part_id': part_id,
        'geometry_autocorrect': {
            'role': str(role),
            'smooth_weight': float(np.clip(smooth_weight, 0.0, 1.0)),
            'redraw_weight': float(np.clip(redraw_weight, 0.0, 1.0)),
            'suppress_through_glass_interior': bool(suppress_through_glass_interior),
            'preserve_creases': bool(preserve_creases),
        },
        'photogrammetry_fusion': {
            'matchable': bool(matchable),
            'epipolar_weight': float(np.clip(epipolar_weight, 0.0, 1.0)),
            'is_transparent_or_specular': bool(is_transparent_or_specular),
            'silhouette_priority': float(np.clip(silhouette_priority, 0.0, 1.0)),
        },
        'material_painting': {
            'material_class': str(material_class),
            'mio_class': str(mio_class),
            'mio_slot_name': str(mio_spec.slot_name),
            'roughness_hint': float(mat_def['roughness']),
            'metallic_hint': float(mat_def['metallic']),
            'transmission_hint': float(mat_def['transmission']),
        },
        'model_segmentation': {
            'part_id': str(part_id),
            'parent_id': parent_id,
            'instance_index': int(instance_index),
            'category': str(category),
            'vertex_count': int(len(v_ids)),
            'face_count': int(len(f_ids)),
            'vertex_indices': v_ids.tolist(),
            'face_indices': f_ids.tolist(),
            'is_interior_artifact': bool(is_interior_artifact),
        },
        'cad_capabilities': {
            'primitive_type': str(primitive_type),
            'fit_params': fit_full,
            'symmetry_pair_id': symmetry_pair_id,
        },
        'rigging': {
            'joint_name': str(joint_name),
            'parent_joint': parent_joint,
            'dof_type': str(dof_type),
            'pivot_3d': [float(x) for x in pivot],
            'axis_3d': [float(x) for x in axis_unit],
        },
    }


def _assign_faces_by_vertex_labels(faces: np.ndarray, vert_part: np.ndarray, part_idx: int) -> np.ndarray:
    """Assign each triangle to `part_idx` if a majority (or >= 2) of its vertices belong to `part_idx`."""
    hits = (vert_part[faces] == part_idx).sum(axis=1)
    return np.flatnonzero(hits >= 2)


def _segment_vehicle_parts(
    points: np.ndarray,
    faces: np.ndarray,
    geom: dict[str, Any],
    view_rec: dict[str, Any],
    obs: dict[str, np.ndarray],
    ws_res: dict[str, Any] | None,
    hl_res: dict[str, Any] | None,
    lat_vec: np.ndarray,
    up_vec: np.ndarray,
    fwd_vec: np.ndarray,
    sym_offset: float,
    extent: float,
    check_cancel: Callable[[], None],
) -> tuple[list[dict[str, Any]], np.ndarray, dict[str, Any]]:
    """Segment vehicle hard-surface parts and combine windshield + 4-headlight redraw displacement."""
    check_cancel()
    n_verts = len(points)
    vn = geom['vertex_normals']
    lat = points @ lat_vec
    up = points @ up_vec
    fwd = points @ fwd_vec
    lat_sym = lat - sym_offset
    lat_span = float(np.ptp(lat))
    up_min, up_max = float(up.min()), float(up.max())
    fwd_min, fwd_max = float(fwd.min()), float(fwd.max())

    assigned = np.full(n_verts, -1, dtype=np.int64)
    part_specs: list[dict[str, Any]] = []
    disp_total = np.zeros_like(points)

    def _claim(mask_or_ids: np.ndarray, spec: dict[str, Any]) -> None:
        if mask_or_ids.dtype == bool:
            ids = np.flatnonzero(mask_or_ids & (assigned < 0))
        else:
            ids = np.asarray(mask_or_ids, dtype=np.int64)
            ids = ids[assigned[ids] < 0]
        if not len(ids):
            return
        idx = len(part_specs)
        assigned[ids] = idx
        spec['vertex_indices'] = ids
        part_specs.append(spec)

    # 1. Rear-view mirror through-glass blister (suppressed interior artifact)
    if ws_res is not None and len(ws_res['blister_core_ids']):
        disp_total += ws_res['displacement']
        _claim(
            ws_res['blister_core_ids'],
            dict(
                part_id='rearview_mirror_blister',
                parent_id='windshield',
                instance_index=0,
                category='interior_artifact',
                material_class='plastic',
                role='through_glass_interior_artifact',
                smooth_weight=0.0,
                redraw_weight=1.0,
                suppress_through_glass_interior=True,
                preserve_creases=False,
                matchable=False,
                epipolar_weight=0.0,
                is_transparent_or_specular=True,
                silhouette_priority=0.0,
                primitive_type='freeform_artifact',
                fit_params={
                    'blister_peak_deviation': ws_res['blister_peak_before'],
                    'blister_rms_deviation': ws_res['blister_rms_before'],
                    'sheet_normal': ws_res['sheet_normal'],
                },
                symmetry_pair_id=None,
                joint_name='j_rearview_mirror_blister',
                parent_joint='j_windshield',
                dof_type='fixed',
                is_interior_artifact=True,
            ),
        )

    # 2. Wipers (preserve crisp detail at bottom edge of windshield)
    if ws_res is not None and len(ws_res['wiper_ids']):
        _claim(
            ws_res['wiper_ids'],
            dict(
                part_id='wipers',
                parent_id='windshield',
                instance_index=0,
                category='wiper',
                material_class='rubber',
                role='protected_feature',
                smooth_weight=0.0,
                redraw_weight=0.0,
                suppress_through_glass_interior=False,
                preserve_creases=True,
                matchable=True,
                epipolar_weight=0.65,
                is_transparent_or_specular=False,
                silhouette_priority=0.30,
                primitive_type='bevel_trim',
                fit_params={'axis': lat_vec.tolist()},
                symmetry_pair_id=None,
                joint_name='j_wipers',
                parent_joint='j_body_shell',
                dof_type='hinge',
                axis_3d=fwd_vec.tolist(),
            ),
        )

    # 3. Windshield clean glass sheet
    if ws_res is not None and len(ws_res['windshield_ids']):
        _claim(
            ws_res['windshield_ids'],
            dict(
                part_id='windshield',
                parent_id='body_shell',
                instance_index=0,
                category='windshield',
                material_class='glass',
                role='glass_sheet',
                smooth_weight=0.15,
                redraw_weight=0.0,
                suppress_through_glass_interior=False,
                preserve_creases=True,
                matchable=False,
                epipolar_weight=0.0,
                is_transparent_or_specular=True,
                silhouette_priority=0.20,
                primitive_type='planar_sheet',
                fit_params={
                    'normal': ws_res['sheet_normal'],
                    'origin': ws_res['sheet_origin'],
                    'quadratic_coeffs': ws_res['sheet_coeffs'],
                },
                symmetry_pair_id=None,
                joint_name='j_windshield',
                parent_joint='j_body_shell',
                dof_type='fixed',
            ),
        )

    # 4. 4 Circular Headlights
    if hl_res is not None:
        disp_total += hl_res['displacement']
        pair_map = {
            'headlight_outer_left': 'headlight_outer_right',
            'headlight_outer_right': 'headlight_outer_left',
            'headlight_inner_left': 'headlight_inner_right',
            'headlight_inner_right': 'headlight_inner_left',
        }
        for idx, L in enumerate(hl_res['lamps']):
            _claim(
                L['vertex_ids'],
                dict(
                    part_id=L['part_id'],
                    parent_id='grille',
                    instance_index=idx,
                    category='headlight',
                    material_class='emissive_glass',
                    role='recessed_lamp_lens',
                    smooth_weight=0.20,
                    redraw_weight=1.0,
                    suppress_through_glass_interior=False,
                    preserve_creases=True,
                    matchable=False,
                    epipolar_weight=0.15,
                    is_transparent_or_specular=True,
                    silhouette_priority=0.25,
                    primitive_type='analytic_cylinder_lens',
                    fit_params={
                        'center_2d': [L['cx_2d'], L['cy_2d']],
                        'center_3d': L['c_3d'].tolist(),
                        'axis': fwd_vec.tolist(),
                        'r_ref_2d': L['r_ref_2d'],
                        'r_ref_3d': L['r_ref_3d'],
                        'r_mesh_3d': L['r_mesh_3d'],
                        'r_mesh_3d_after': L['r_mesh_3d_after'],
                        'mesh_to_ref_ratio': L['ratio_before'],
                    },
                    symmetry_pair_id=pair_map[L['part_id']],
                    joint_name=f"j_{L['part_id']}",
                    parent_joint='j_body_shell',
                    dof_type='fixed',
                    pivot_3d=L['c_3d'].tolist(),
                    axis_3d=fwd_vec.tolist(),
                ),
            )

    # 5. License plate (bright neutral rectangle below front bumper / grille)
    val, sat, vis_v = obs['v_val'], obs['v_sat'], view_rec['vis_v']
    y_plate_hi = hl_res['fascia_y_med'] - 1.35 * hl_res['fascia_r_med'] if hl_res is not None else up_min + 0.35 * (up_max - up_min)
    plate_mask = (
        vis_v
        & (fwd > fwd_max - 0.18 * extent)
        & (up < y_plate_hi)
        & (up > up_min + 0.14 * (up_max - up_min))
        & (np.abs(lat_sym) < 0.24 * lat_span)
        & (val > 0.68)
        & (sat < 0.18)
        & ((geom['vertex_normals'] @ fwd_vec) > 0.65)
    )
    if int(plate_mask.sum()) >= 20:
        _claim(
            plate_mask,
            dict(
                part_id='license_plate',
                parent_id='front_bumper',
                instance_index=0,
                category='license_plate',
                material_class='painted_metal',
                role='protected_feature',
                smooth_weight=0.10,
                redraw_weight=0.0,
                suppress_through_glass_interior=False,
                preserve_creases=True,
                matchable=True,
                epipolar_weight=0.80,
                is_transparent_or_specular=False,
                silhouette_priority=0.35,
                primitive_type='planar_sheet',
                fit_params={'normal': fwd_vec.tolist()},
                symmetry_pair_id=None,
                joint_name='j_license_plate',
                parent_joint='j_front_bumper',
                dof_type='fixed',
            ),
        )

    # 6. Grille (recessed front fascia surrounding the 4 headlights)
    if hl_res is not None:
        _claim(
            hl_res['grille_zone'],
            dict(
                part_id='grille',
                parent_id='body_shell',
                instance_index=0,
                category='grille',
                material_class='plastic',
                role='structural_trim',
                smooth_weight=0.25,
                redraw_weight=0.50,
                suppress_through_glass_interior=False,
                preserve_creases=True,
                matchable=True,
                epipolar_weight=0.60,
                is_transparent_or_specular=False,
                silhouette_priority=0.40,
                primitive_type='planar_sheet',
                fit_params={'normal': fwd_vec.tolist()},
                symmetry_pair_id=None,
                joint_name='j_grille',
                parent_joint='j_body_shell',
                dof_type='fixed',
            ),
        )

    # 7. Front bumper (protruding chrome bar below fascia across width)
    y_bmp_hi = hl_res['fascia_y_med'] - 0.85 * hl_res['fascia_r_med'] if hl_res is not None else up_min + 0.35 * (up_max - up_min)
    y_bmp_lo = y_bmp_hi - 0.14 * (up_max - up_min)
    bumper_mask = (
        (fwd > fwd_max - 0.12 * extent)
        & (up >= y_bmp_lo)
        & (up <= y_bmp_hi)
        & ((vn @ fwd_vec) > 0.15)
    )
    if int(bumper_mask.sum()) >= 30:
        _claim(
            bumper_mask,
            dict(
                part_id='front_bumper',
                parent_id='body_shell',
                instance_index=0,
                category='bumper',
                material_class='metal',
                role='structural_trim',
                smooth_weight=0.20,
                redraw_weight=0.0,
                suppress_through_glass_interior=False,
                preserve_creases=True,
                matchable=False,
                epipolar_weight=0.20,
                is_transparent_or_specular=True,
                silhouette_priority=0.85,
                primitive_type='bevel_trim',
                fit_params={'axis': lat_vec.tolist()},
                symmetry_pair_id=None,
                joint_name='j_front_bumper',
                parent_joint='j_body_shell',
                dof_type='fixed',
            ),
        )

    # 8. Wheels / Tires (4 lobes protruding downward below wheelbase clearance floor)
    mid_z = (np.abs(fwd) < 0.15 * extent) & (up < up_min + 0.35 * (up_max - up_min))
    floor_y = float(np.percentile(up[mid_z], 12)) if mid_z.any() else up_min + 0.16 * (up_max - up_min)
    wheel_cand = (up < floor_y + 0.03 * (up_max - up_min)) & (np.abs(lat_sym) > 0.18 * lat_span)
    wheel_ids = np.flatnonzero(wheel_cand)
    if len(wheel_ids) >= 40:
        adj = geom['adj']
        nc_w, cl_w = connected_components(adj[wheel_ids][:, wheel_ids], directed=False)
        quad_best: dict[tuple[str, str], tuple[np.ndarray, float, float, np.ndarray]] = {}
        for k in range(nc_w):
            m = wheel_ids[cl_w == k]
            if len(m) < 40:
                continue
            c_m = points[m].mean(axis=0)
            cl_lat = float(c_m @ lat_vec) - sym_offset
            cl_fwd = float(c_m @ fwd_vec)
            side = 'left' if cl_lat < 0.0 else 'right'
            axle = 'front' if cl_fwd >= 0.0 else 'rear'
            key = (axle, side)
            if key not in quad_best or len(m) > len(quad_best[key][0]):
                quad_best[key] = (m, cl_lat, cl_fwd, c_m)
        ordered_wheels = sorted(quad_best.items(), key=lambda kv: (0 if kv[0][0] == 'front' else 1, 0 if kv[0][1] == 'left' else 1))
        for idx, ((axle, side), (m, _, _, c_m)) in enumerate(ordered_wheels):
            pid = f'{axle}_{side}_wheel'
            pair_pid = f'{axle}_{"right" if side == "left" else "left"}_wheel'
            if pair_pid != pid and (axle, 'right' if side == 'left' else 'left') not in quad_best:
                pair_pid = None
            _claim(
                m,
                dict(
                    part_id=pid,
                    parent_id='body_shell',
                    instance_index=idx,
                    category='wheels',
                    material_class='rubber',
                    role='wheel_tire',
                    smooth_weight=0.25,
                    redraw_weight=0.0,
                    suppress_through_glass_interior=False,
                    preserve_creases=True,
                    matchable=True,
                    epipolar_weight=0.85,
                    is_transparent_or_specular=False,
                    silhouette_priority=0.95,
                    primitive_type='axle_cylinder',
                    fit_params={'center': c_m.tolist(), 'axis': lat_vec.tolist()},
                    symmetry_pair_id=pair_pid,
                    joint_name=f'j_{pid}',
                    parent_joint='j_body_shell',
                    dof_type='spin_axle',
                    pivot_3d=c_m.tolist(),
                    axis_3d=lat_vec.tolist(),
                ),
            )

    # 9. Hood (upward-facing painted panel ahead of windshield)
    ws_fwd_max = float(points[ws_res['windshield_ids'], 2].max()) if ws_res is not None and len(ws_res['windshield_ids']) else 0.35 * extent
    ws_up_min = float(points[ws_res['windshield_ids'], 1].min()) if ws_res is not None and len(ws_res['windshield_ids']) else 0.08 * extent
    hood_mask = (
        (fwd > ws_fwd_max - 0.04 * extent)
        & (up > ws_up_min - 0.14 * (up_max - up_min))
        & (up < ws_up_min + 0.04 * (up_max - up_min))
        & ((vn @ up_vec) > 0.65)
        & (np.abs(lat_sym) < 0.44 * lat_span)
    )
    if int(hood_mask.sum()) >= 50:
        _claim(
            hood_mask,
            dict(
                part_id='hood',
                parent_id='body_shell',
                instance_index=0,
                category='hood',
                material_class='painted_metal',
                role='smooth_panel',
                smooth_weight=0.75,
                redraw_weight=0.25,
                suppress_through_glass_interior=False,
                preserve_creases=False,
                matchable=False,
                epipolar_weight=0.25,
                is_transparent_or_specular=True,
                silhouette_priority=0.75,
                primitive_type='curved_panel',
                fit_params={'normal': up_vec.tolist()},
                symmetry_pair_id=None,
                joint_name='j_hood',
                parent_joint='j_body_shell',
                dof_type='hinge',
                axis_3d=lat_vec.tolist(),
            ),
        )

    # 10. Roof (top flat/curved panel behind windshield)
    ws_up_max = float(points[ws_res['windshield_ids'], 1].max()) if ws_res is not None and len(ws_res['windshield_ids']) else up_max - 0.12 * (up_max - up_min)
    roof_mask = (up >= ws_up_max - 0.05 * (up_max - up_min)) & ((vn @ up_vec) > 0.55)
    if int(roof_mask.sum()) >= 50:
        _claim(
            roof_mask,
            dict(
                part_id='roof',
                parent_id='body_shell',
                instance_index=0,
                category='roof',
                material_class='painted_metal',
                role='smooth_panel',
                smooth_weight=0.75,
                redraw_weight=0.20,
                suppress_through_glass_interior=False,
                preserve_creases=False,
                matchable=False,
                epipolar_weight=0.25,
                is_transparent_or_specular=True,
                silhouette_priority=0.90,
                primitive_type='curved_panel',
                fit_params={'normal': up_vec.tolist()},
                symmetry_pair_id=None,
                joint_name='j_roof',
                parent_joint='j_body_shell',
                dof_type='fixed',
            ),
        )

    # 11. Side mirror(s) (localized lobes protruding past the upper cabin beltline)
    belt_ref = (up > up_min + 0.63 * (up_max - up_min)) & (up < up_min + 0.82 * (up_max - up_min)) & (fwd < 0.0)
    belt_outer = float(np.percentile(np.abs(lat_sym[belt_ref]), 98)) if belt_ref.any() else 0.44 * lat_span
    mir_zone = (
        (up > up_min + 0.62 * (up_max - up_min))
        & (up < up_min + 0.82 * (up_max - up_min))
        & (np.abs(lat_sym) > belt_outer + 0.005 * extent)
        & (fwd > 0.0)
    )
    mir_ids = np.flatnonzero(mir_zone & (assigned < 0))
    if len(mir_ids) >= 20:
        adj = geom['adj']
        nc_m, cl_m = connected_components(adj[mir_ids][:, mir_ids], directed=False)
        mir_list = []
        for k in range(nc_m):
            m = mir_ids[cl_m == k]
            if len(m) >= 20 and float(np.ptp(fwd[m])) < 0.16 * extent and float(np.ptp(up[m])) < 0.16 * extent:
                # Include 2-ring mirror stalk inside mirror height/fwd envelope
                stalk_box = (
                    (up > float(up[m].min()) - 0.02 * extent)
                    & (up < float(up[m].max()) + 0.02 * extent)
                    & (fwd > float(fwd[m].min()) - 0.02 * extent)
                    & (fwd < float(fwd[m].max()) + 0.02 * extent)
                    & (np.abs(lat_sym) > belt_outer - 0.015 * extent)
                    & (assigned < 0)
                )
                m_mask = np.zeros(n_verts, dtype=bool)
                m_mask[m] = True
                for _ in range(2):
                    m_mask = (m_mask | ((adj @ m_mask.astype(np.float64)) > 0.0)) & stalk_box
                m_full = np.flatnonzero(m_mask)
                side = 'left' if float((points[m_full].mean(0) @ lat_vec) - sym_offset) < 0.0 else 'right'
                mir_list.append((m_full, side))
        sides_present = {s for _, s in mir_list}
        for k, (m, side) in enumerate(mir_list):
            pid = f'side_mirror_{side}'
            other = 'right' if side == 'left' else 'left'
            pair_pid = f'side_mirror_{other}' if other in sides_present else None
            if any(p['part_id'] == pid for p in part_specs):
                pid = f'side_mirror_{k}'
                pair_pid = None
            _claim(
                m,
                dict(
                    part_id=pid,
                    parent_id='body_shell',
                    instance_index=k,
                    category='side_mirrors',
                    material_class='painted_metal',
                    role='protected_feature',
                    smooth_weight=0.25,
                    redraw_weight=0.0,
                    suppress_through_glass_interior=False,
                    preserve_creases=True,
                    matchable=True,
                    epipolar_weight=0.70,
                    is_transparent_or_specular=False,
                    silhouette_priority=0.95,
                    primitive_type='bevel_trim',
                    fit_params={},
                    symmetry_pair_id=pair_pid,
                    joint_name=f'j_{pid}',
                    parent_joint='j_body_shell',
                    dof_type='hinge',
                    axis_3d=up_vec.tolist(),
                ),
            )

    # 12. Remaining body_shell (doors, fenders, rear, underbody)
    rem_mask = assigned < 0
    if rem_mask.any():
        _claim(
            rem_mask,
            dict(
                part_id='body_shell',
                parent_id=None,
                instance_index=0,
                category='body_shell',
                material_class='painted_metal',
                role='smooth_panel',
                smooth_weight=0.60,
                redraw_weight=0.10,
                suppress_through_glass_interior=False,
                preserve_creases=True,
                matchable=True,
                epipolar_weight=0.60,
                is_transparent_or_specular=False,
                silhouette_priority=1.0,
                primitive_type='curved_panel',
                fit_params={},
                symmetry_pair_id=None,
                joint_name='j_body_shell',
                parent_joint=None,
                dof_type='fixed',
            ),
        )

    parts = []
    for idx, spec in enumerate(part_specs):
        f_ids = _assign_faces_by_vertex_labels(faces, assigned, idx)
        parts.append(_make_part_entry(face_indices=f_ids, points=points, **spec))

    diag = {
        'windshield_blister': None if ws_res is None else {
            'detected': bool(len(ws_res['blister_seed_ids']) > 0),
            'windshield_vertex_count': int(len(ws_res['windshield_ids'])),
            'blister_vertex_count': int(len(ws_res['blister_core_ids'])),
            'blister_seed_count': int(len(ws_res['blister_seed_ids'])),
            'wiper_vertex_count': int(len(ws_res['wiper_ids'])),
            'blister_peak_before': ws_res['blister_peak_before'],
            'blister_rms_before': ws_res['blister_rms_before'],
            'sheet_origin': ws_res['sheet_origin'],
            'sheet_normal': ws_res['sheet_normal'],
            'sheet_u_axis': ws_res['sheet_u_axis'],
            'sheet_v_axis': ws_res['sheet_v_axis'],
            'sheet_coeffs': ws_res['sheet_coeffs'],
        },
        'headlights_4': None if hl_res is None else {
            'detected_count': len(hl_res['per_lamp_diag']),
            'per_lamp': hl_res['per_lamp_diag'],
            'pair_valleys': hl_res['pair_valleys'],
        },
    }
    return parts, disp_total, diag


def _segment_organic_character(
    points: np.ndarray,
    faces: np.ndarray,
    geom: dict[str, Any],
    view_rec: dict[str, Any],
    obs: dict[str, np.ndarray],
    lat_vec: np.ndarray,
    up_vec: np.ndarray,
    fwd_vec: np.ndarray,
    sym_offset: float,
    extent: float,
    check_cancel: Callable[[], None],
) -> tuple[list[dict[str, Any]], np.ndarray, dict[str, Any]]:
    """Segment organic character parts (hat, eyes, ears, nose/mouth, head, torso, arms, legs)."""
    check_cancel()
    n_verts = len(points)
    lat = points @ lat_vec
    up = points @ up_vec
    fwd = points @ fwd_vec
    lat_sym = lat - sym_offset
    up_min, up_max = float(up.min()), float(up.max())
    up_span = max(up_max - up_min, 1e-8)

    rgba = view_rec['rgba']
    hsv = view_rec['hsv']
    fg_er = cv2.erode(view_rec['fg_mask'].astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
    hue = hsv[..., 0].astype(np.float64) * 2.0
    sat = hsv[..., 1].astype(np.float64) / 255.0
    val = hsv[..., 2].astype(np.float64) / 255.0
    px, py = view_rec['px'], view_rec['py']
    vis_v = view_rec['vis_v']

    assigned = np.full(n_verts, -1, dtype=np.int64)
    part_specs: list[dict[str, Any]] = []

    def _claim(mask_or_ids: np.ndarray, spec: dict[str, Any]) -> np.ndarray:
        if mask_or_ids.dtype == bool:
            ids = np.flatnonzero(mask_or_ids & (assigned < 0))
        else:
            ids = np.asarray(mask_or_ids, dtype=np.int64)
            ids = ids[assigned[ids] < 0]
        if not len(ids):
            return np.zeros(0, dtype=np.int64)
        idx = len(part_specs)
        assigned[ids] = idx
        spec['vertex_indices'] = ids
        part_specs.append(spec)
        return ids

    # 1. Hat brim and crown (largest upper warm-brown/tan chromatic component + overhanging upper disk)
    hat_px = fg_er & (hue >= 6.0) & (hue <= 56.0) & (sat >= 0.14) & (val >= 0.18)
    n_h, lbl_h, st_h, _ = cv2.connectedComponentsWithStats(hat_px.astype(np.uint8))
    hat_ids = np.zeros(0, dtype=np.int64)
    hat_min_up = up_max
    if n_h > 1:
        best_hid = max(range(1, n_h), key=lambda i: int(st_h[i, cv2.CC_STAT_AREA]))
        if int(st_h[best_hid, cv2.CC_STAT_AREA]) >= 100:
            hat_vis = np.flatnonzero(vis_v & (lbl_h[py, px] == best_hid))
            if len(hat_vis):
                hat_min_up = float(np.percentile(up[hat_vis], 2))
                # Fit tilted brim plane to lowest rim points of hat_vis across (lat, fwd)
                rim_sel = up[hat_vis] <= float(np.percentile(up[hat_vis], 25))
                if int(rim_sel.sum()) >= 12:
                    rh_pts = points[hat_vis[rim_sel]]
                    A_b = np.column_stack([np.ones(len(rh_pts)), rh_pts @ lat_vec - sym_offset, rh_pts @ fwd_vec])
                    coef_b, _ = _ir_ls_surface_fit(A_b, rh_pts @ up_vec)
                    brim_plane_up = coef_b[0] + coef_b[1] * lat_sym + coef_b[2] * fwd
                    hat_mask = (up >= brim_plane_up - 0.008 * extent) & (up >= hat_min_up - 0.015 * extent)
                else:
                    hat_mask = up >= hat_min_up
                hat_mask |= vis_v & (lbl_h[py, px] == best_hid)
                hat_ids = _claim(
                    hat_mask,
                    dict(
                        part_id='hat_brim_and_crown',
                        parent_id='head',
                        instance_index=0,
                        category='hat',
                        material_class='fabric',
                        role='protected_feature',
                        smooth_weight=0.15,
                        redraw_weight=0.0,
                        suppress_through_glass_interior=False,
                        preserve_creases=True,
                        matchable=True,
                        epipolar_weight=0.90,
                        is_transparent_or_specular=False,
                        silhouette_priority=0.95,
                        primitive_type='organic_subd',
                        fit_params={'axis': up_vec.tolist(), 'min_up': hat_min_up},
                        symmetry_pair_id=None,
                        joint_name='j_hat_brim_and_crown',
                        parent_joint='j_head',
                        dof_type='hinge',
                        axis_3d=lat_vec.tolist(),
                    ),
                )

    # 2. Dark 2D components in head & body for eyes, ears, nose/mouth
    dark_px = fg_er & (val < 0.30) & (sat < 0.38)
    n_d, lbl_d, st_d, _ = cv2.connectedComponentsWithStats(dark_px.astype(np.uint8))
    head_dark: list[dict[str, Any]] = []
    upper_cut = up_min + 0.55 * up_span
    for cid in range(1, n_d):
        area = int(st_d[cid, cv2.CC_STAT_AREA])
        if area < 40:
            continue
        mv = np.flatnonzero(vis_v & (lbl_d[py, px] == cid) & (assigned < 0))
        if not len(mv):
            continue
        c_up = float(up[mv].mean())
        if c_up < upper_cut:
            continue
        c_lat = float(lat_sym[mv].mean())
        c_fwd = float(fwd[mv].mean())
        closed_d = cv2.morphologyEx((lbl_d == cid).astype(np.uint8), cv2.MORPH_CLOSE, np.ones((15, 15), np.uint8)) > 0
        nested_white = int((closed_d & (lbl_d != cid) & (val > 0.58) & (sat < 0.25)).sum())
        head_dark.append({
            'cid': cid,
            'area': area,
            'mv': mv,
            'c_lat': c_lat,
            'c_up': c_up,
            'c_fwd': c_fwd,
            'c_3d': points[mv].mean(axis=0),
            'nested_white': nested_white,
            'closed_mask': closed_d,
        })

    # Find left/right eye pair (symmetric across lat_sym, largest area with nested sclera or eye height)
    eye_pair = None
    best_eye_score = -1e9
    for i in range(len(head_dark)):
        for j in range(i + 1, len(head_dark)):
            a, b = head_dark[i], head_dark[j]
            if a['c_lat'] * b['c_lat'] >= 0.0:
                continue
            sym_d = abs(a['c_lat'] + b['c_lat']) / max(abs(a['c_lat']) + abs(b['c_lat']), 1e-6)
            up_d = abs(a['c_up'] - b['c_up']) / extent
            if sym_d > 0.35 or up_d > 0.06:
                continue
            eye_bonus = 2000.0 if (a['nested_white'] > 20 and b['nested_white'] > 20) else 0.0
            sc = eye_bonus + min(a['area'], b['area']) - 5000.0 * up_d
            if sc > best_eye_score:
                best_eye_score = sc
                eye_pair = (a, b) if a['c_lat'] < b['c_lat'] else (b, a)

    eye_cids: set[int] = set()
    if eye_pair is not None:
        for side, comp, pair_id in (('left', eye_pair[0], 'right_eye'), ('right', eye_pair[1], 'left_eye')):
            eye_cids.add(comp['cid'])
            # Include nested sclera/pupil inside closed dark eye patch
            eye_vis = np.flatnonzero(vis_v & comp['closed_mask'][py, px] & (assigned < 0))
            _claim(
                eye_vis,
                dict(
                    part_id=f'{side}_eye',
                    parent_id='head',
                    instance_index=0 if side == 'left' else 1,
                    category='eye',
                    material_class='matte_fur',
                    role='organic_detail_feature',
                    smooth_weight=0.10,
                    redraw_weight=0.0,
                    suppress_through_glass_interior=False,
                    preserve_creases=True,
                    matchable=True,
                    epipolar_weight=0.95,
                    is_transparent_or_specular=False,
                    silhouette_priority=0.35,
                    primitive_type='organic_subd',
                    fit_params={'center': comp['c_3d'].tolist()},
                    symmetry_pair_id=pair_id,
                    joint_name=f'j_{side}_eye',
                    parent_joint='j_head',
                    dof_type='ball_socket',
                    pivot_3d=comp['c_3d'].tolist(),
                    axis_3d=up_vec.tolist(),
                ),
            )

    # Find left/right ear pair (symmetric dark lobes above eyes & more lateral)
    rem_dark = [d for d in head_dark if d['cid'] not in eye_cids]
    ear_pair = None
    best_ear_score = -1e9
    eye_up_ref = 0.5 * (eye_pair[0]['c_up'] + eye_pair[1]['c_up']) if eye_pair is not None else up_min + 0.75 * up_span
    for i in range(len(rem_dark)):
        for j in range(i + 1, len(rem_dark)):
            a, b = rem_dark[i], rem_dark[j]
            if a['c_lat'] * b['c_lat'] >= 0.0:
                continue
            if a['c_up'] < eye_up_ref or b['c_up'] < eye_up_ref:
                continue
            sym_d = abs(a['c_lat'] + b['c_lat']) / max(abs(a['c_lat']) + abs(b['c_lat']), 1e-6)
            up_d = abs(a['c_up'] - b['c_up']) / extent
            if sym_d > 0.35 or up_d > 0.06:
                continue
            sc = min(a['area'], b['area']) - 4000.0 * up_d
            if sc > best_ear_score:
                best_ear_score = sc
                ear_pair = (a, b) if a['c_lat'] < b['c_lat'] else (b, a)

    ear_cids: set[int] = set()
    adj = geom['adj']
    if ear_pair is not None:
        for side, comp, pair_id in (('left', ear_pair[0], 'right_ear'), ('right', ear_pair[1], 'left_ear')):
            ear_cids.add(comp['cid'])
            # Expand ear seed backward onto unseen side of ear within lateral/vertical ear lobe bounds
            seed_mask = np.zeros(n_verts, dtype=bool)
            seed_mask[comp['mv']] = True
            lat_bound = abs(comp['c_lat']) - 0.06 * extent
            ear_box = (
                (np.abs(lat_sym) >= lat_bound)
                & ((lat_sym < 0.0) if side == 'left' else (lat_sym > 0.0))
                & (up >= comp['c_up'] - 0.06 * extent)
                & (up <= comp['c_up'] + 0.06 * extent)
                & (assigned < 0)
            )
            for _ in range(10):
                seed_mask = (seed_mask | ((adj @ seed_mask.astype(np.float64)) > 0.0)) & ear_box
            _claim(
                seed_mask,
                dict(
                    part_id=f'{side}_ear',
                    parent_id='head',
                    instance_index=0 if side == 'left' else 1,
                    category='ear',
                    material_class='matte_fur',
                    role='organic_detail_feature',
                    smooth_weight=0.35,
                    redraw_weight=0.0,
                    suppress_through_glass_interior=False,
                    preserve_creases=True,
                    matchable=True,
                    epipolar_weight=0.90,
                    is_transparent_or_specular=False,
                    silhouette_priority=0.85,
                    primitive_type='organic_subd',
                    fit_params={'center': comp['c_3d'].tolist()},
                    symmetry_pair_id=pair_id,
                    joint_name=f'j_{side}_ear',
                    parent_joint='j_head',
                    dof_type='hinge',
                    pivot_3d=comp['c_3d'].tolist(),
                    axis_3d=fwd_vec.tolist(),
                ),
            )

    # Find nose_mouth (central dark component near symmetry plane & protruding forward below eyes)
    nose_cands = [
        d for d in rem_dark
        if d['cid'] not in ear_cids and abs(d['c_lat']) < 0.08 * extent and d['c_up'] < eye_up_ref
    ]
    if nose_cands:
        nose_comp = max(nose_cands, key=lambda d: (d['c_fwd'], d['area']))
        nose_vis = np.flatnonzero(vis_v & nose_comp['closed_mask'][py, px] & (assigned < 0))
        _claim(
            nose_vis,
            dict(
                part_id='nose_mouth',
                parent_id='head',
                instance_index=0,
                category='nose_mouth',
                material_class='skin',
                role='organic_detail_feature',
                smooth_weight=0.10,
                redraw_weight=0.0,
                suppress_through_glass_interior=False,
                preserve_creases=True,
                matchable=True,
                epipolar_weight=0.95,
                is_transparent_or_specular=False,
                silhouette_priority=0.50,
                primitive_type='organic_subd',
                fit_params={'center': nose_comp['c_3d'].tolist()},
                symmetry_pair_id=None,
                joint_name='j_nose_mouth',
                parent_joint='j_head',
                dof_type='fixed',
                pivot_3d=nose_comp['c_3d'].tolist(),
                axis_3d=fwd_vec.tolist(),
            ),
        )

    # 3. Head vs Torso vs Legs boundaries from white face & white belly 2D components
    white_px = fg_er & (val > 0.68) & (sat < 0.22)
    n_w, lbl_w, st_w, _ = cv2.connectedComponentsWithStats(white_px.astype(np.uint8))
    neck_up = up_min + 0.58 * up_span
    hip_up = up_min + 0.22 * up_span
    head_white_cands = []
    belly_white_cands = []
    for cid in range(1, n_w):
        if int(st_w[cid, cv2.CC_STAT_AREA]) < 200:
            continue
        mv = np.flatnonzero(vis_v & (lbl_w[py, px] == cid))
        if not len(mv):
            continue
        mean_u = float(up[mv].mean())
        if mean_u > up_min + 0.55 * up_span:
            head_white_cands.append(mv)
        else:
            belly_white_cands.append(mv)

    if head_white_cands:
        hw = np.concatenate(head_white_cands)
        neck_up = float(np.percentile(up[hw], 2))
    if belly_white_cands:
        bw_ids = np.concatenate(belly_white_cands)
        hip_up = float(np.percentile(up[bw_ids], 5)) + 0.02 * extent

    # Head (everything unassigned >= neck_up)
    head_mask = (up >= neck_up) & (assigned < 0)
    head_ids = _claim(
        head_mask,
        dict(
            part_id='head',
            parent_id='torso_belly',
            instance_index=0,
            category='head',
            material_class='matte_fur',
            role='organic_shell',
            smooth_weight=0.70,
            redraw_weight=0.15,
            suppress_through_glass_interior=False,
            preserve_creases=False,
            matchable=True,
            epipolar_weight=0.90,
            is_transparent_or_specular=False,
            silhouette_priority=0.95,
            primitive_type='organic_subd',
            fit_params={'neck_up': neck_up},
            symmetry_pair_id=None,
            joint_name='j_head',
            parent_joint='j_torso_belly',
            dof_type='ball_socket',
            pivot_3d=[float(x) for x in (sym_offset * lat_vec + neck_up * up_vec)],
            axis_3d=up_vec.tolist(),
        ),
    )

    # Arms (lateral outer lobes in torso band [hip_up .. neck_up])
    torso_band = (up >= hip_up) & (up < neck_up) & (assigned < 0)
    lat_span_torso = float(np.percentile(np.abs(lat_sym[torso_band]), 95)) if torso_band.any() else 0.3 * extent
    arm_cutoff = 0.62 * lat_span_torso
    for side, cond, pair_id, inst in (
        ('left', lat_sym < -arm_cutoff, 'right_arm', 0),
        ('right', lat_sym > arm_cutoff, 'left_arm', 1),
    ):
        arm_m = torso_band & cond
        if int(arm_m.sum()) >= 50:
            shoulder_pivot = [
                float(x)
                for x in (
                    (sym_offset + (-arm_cutoff if side == 'left' else arm_cutoff)) * lat_vec
                    + (neck_up - 0.06 * extent) * up_vec
                )
            ]
            _claim(
                arm_m,
                dict(
                    part_id=f'{side}_arm',
                    parent_id='torso_belly',
                    instance_index=inst,
                    category='arm',
                    material_class='matte_fur',
                    role='organic_limb',
                    smooth_weight=0.60,
                    redraw_weight=0.10,
                    suppress_through_glass_interior=False,
                    preserve_creases=False,
                    matchable=True,
                    epipolar_weight=0.90,
                    is_transparent_or_specular=False,
                    silhouette_priority=0.95,
                    primitive_type='organic_subd',
                    fit_params={},
                    symmetry_pair_id=pair_id,
                    joint_name=f'j_{side}_arm',
                    parent_joint='j_torso_belly',
                    dof_type='ball_socket',
                    pivot_3d=shoulder_pivot,
                    axis_3d=fwd_vec.tolist(),
                ),
            )

    # Torso & belly (central trunk between hip_up and neck_up)
    torso_m = (up >= hip_up) & (up < neck_up) & (assigned < 0)
    if torso_m.any():
        _claim(
            torso_m,
            dict(
                part_id='torso_belly',
                parent_id=None,
                instance_index=0,
                category='torso',
                material_class='matte_fur',
                role='organic_shell',
                smooth_weight=0.80,
                redraw_weight=0.20,
                suppress_through_glass_interior=False,
                preserve_creases=False,
                matchable=True,
                epipolar_weight=0.95,
                is_transparent_or_specular=False,
                silhouette_priority=1.0,
                primitive_type='organic_subd',
                fit_params={'hip_up': hip_up, 'neck_up': neck_up},
                symmetry_pair_id=None,
                joint_name='j_torso_belly',
                parent_joint=None,
                dof_type='fixed',
            ),
        )

    # Legs / paws (below hip_up, split cleanly across symmetry plane)
    leg_band = (assigned < 0)
    for side, cond, pair_id, inst in (
        ('left', lat_sym <= 0.0, 'right_leg', 0),
        ('right', lat_sym > 0.0, 'left_leg', 1),
    ):
        leg_m = leg_band & cond
        if leg_m.any():
            hip_pivot = [
                float(x)
                for x in ((sym_offset + (-0.10 * extent if side == 'left' else 0.10 * extent)) * lat_vec + hip_up * up_vec)
            ]
            _claim(
                leg_m,
                dict(
                    part_id=f'{side}_leg',
                    parent_id='torso_belly',
                    instance_index=inst,
                    category='leg',
                    material_class='matte_fur',
                    role='organic_limb',
                    smooth_weight=0.55,
                    redraw_weight=0.10,
                    suppress_through_glass_interior=False,
                    preserve_creases=True,
                    matchable=True,
                    epipolar_weight=0.90,
                    is_transparent_or_specular=False,
                    silhouette_priority=0.95,
                    primitive_type='organic_subd',
                    fit_params={},
                    symmetry_pair_id=pair_id,
                    joint_name=f'j_{side}_leg',
                    parent_joint='j_torso_belly',
                    dof_type='ball_socket',
                    pivot_3d=hip_pivot,
                    axis_3d=lat_vec.tolist(),
                ),
            )

    parts = []
    for idx, spec in enumerate(part_specs):
        f_ids = _assign_faces_by_vertex_labels(faces, assigned, idx)
        parts.append(_make_part_entry(face_indices=f_ids, points=points, **spec))

    # Gentle organic smoothing displacement strictly on smooth_weight >= 0.70 interior vertices
    # (exact zero displacement on crisp hat brim, eyes, nose/mouth, and legs)
    disp = np.zeros_like(points)
    smooth_ids = []
    for p in parts:
        if p['geometry_autocorrect']['smooth_weight'] >= 0.70 and not p['geometry_autocorrect']['preserve_creases']:
            smooth_ids.extend(p['model_segmentation']['vertex_indices'])
    if smooth_ids:
        s_arr = np.asarray(smooth_ids, dtype=np.int64)
        # Apply gentle tangential + normal micro-relaxation bounded to <= 0.0005 * extent
        deg = geom['degree']
        avg1 = (geom['adj'] @ points) / deg[:, None]
        raw_d = 0.25 * (avg1[s_arr] - points[s_arr])
        cap = 0.0005 * extent
        mag = np.linalg.norm(raw_d, axis=1)
        scale = np.minimum(1.0, cap / np.maximum(mag, 1e-12))
        disp[s_arr] = raw_d * scale[:, None]

    diag = {
        'organic_parts': {
            'part_ids': [p['part_id'] for p in parts],
            'neck_up': neck_up,
            'hip_up': hip_up,
            'hat_min_up': hat_min_up,
        }
    }
    return parts, disp, diag


def _segment_general_3d(
    points: np.ndarray,
    faces: np.ndarray,
    geom: dict[str, Any],
    lat_vec: np.ndarray,
    up_vec: np.ndarray,
    sym_offset: float,
    check_cancel: Callable[[], None],
) -> tuple[list[dict[str, Any]], np.ndarray, dict[str, Any]]:
    """Fallback segmentation for arbitrary meshes without vehicle/character image cues."""
    check_cancel()
    comp_labels = geom['component_labels']
    n_comp = geom['n_components']
    parts = []
    for cid in range(n_comp):
        check_cancel()
        v_ids = np.flatnonzero(comp_labels == cid)
        f_ids = _assign_faces_by_vertex_labels(faces, comp_labels, cid)
        parts.append(
            _make_part_entry(
                part_id=f'component_{cid}',
                parent_id=None,
                instance_index=cid,
                category='general_component',
                vertex_indices=v_ids,
                face_indices=f_ids,
                points=points,
                material_class='plastic',
                role='smooth_panel',
                smooth_weight=0.50,
                redraw_weight=0.0,
                suppress_through_glass_interior=False,
                preserve_creases=True,
                matchable=True,
                epipolar_weight=0.80,
                is_transparent_or_specular=False,
                silhouette_priority=0.80,
                primitive_type='organic_subd',
                fit_params={},
                symmetry_pair_id=None,
                joint_name=f'j_component_{cid}',
                parent_joint=None,
                dof_type='fixed',
            )
        )
    return parts, np.zeros_like(points), {'general_components': n_comp}


def _attach_pattern_unfolding_specs(
    parts: list[dict[str, Any]],
    faces: np.ndarray,
    geom: dict[str, Any],
    subject_domain: str,
) -> None:
    """Attach 7th function `pattern_unfolding` metadata to every non-background part."""
    norm_spread = geom['norm_spread']
    for p in parts:
        ms = p['model_segmentation']
        mat_cls = p['material_painting']['material_class']
        prim = p['cad_capabilities']['primitive_type']
        is_artifact = bool(ms.get('is_interior_artifact'))
        if mat_cls == 'fabric':
            rec_mode = 'clo_garment'
        elif subject_domain == 'organic_character' or prim == 'organic_subd':
            rec_mode = 'plushify_plushie'
        else:
            rec_mode = 'pepakura_papercraft'

        f_ids = np.asarray(ms.get('face_indices', []), dtype=np.int64)
        if len(f_ids):
            sub_f = faces[f_ids]
            edges = np.sort(np.vstack([sub_f[:, [0, 1]], sub_f[:, [1, 2]], sub_f[:, [2, 0]]]), axis=1)
            ue, cnt = np.unique(edges, axis=0, return_counts=True)
            seam_verts = int(len(np.unique(ue[cnt == 1].ravel())))
        else:
            seam_verts = 0

        v_ids = np.asarray(ms.get('vertex_indices', []), dtype=np.int64)
        spread = float(np.mean(norm_spread[v_ids])) if len(v_ids) else 0.0
        dev_score = float(np.clip(1.0 - spread * 3.0, 0.05, 1.0))
        if prim == 'planar_sheet':
            dev_score = max(dev_score, 0.90)

        if is_artifact or rec_mode == 'pepakura_papercraft' or dev_score >= 0.88:
            dart_hint = 0
        elif dev_score < 0.72:
            dart_hint = 2
        else:
            dart_hint = 1

        p['pattern_unfolding'] = {
            'recommended_mode': rec_mode,
            'seam_loop_vertex_count': seam_verts,
            'developability_score': dev_score,
            'dart_count_hint': int(dart_hint),
            'seam_allowance_m': 0.0 if is_artifact else 0.005,
        }


def _build_function_bindings(parts: list[dict[str, Any]], n_verts: int) -> dict[str, Any]:
    """Assemble top-level 7-function summary bindings across all parts."""
    zero_epi_parts = []
    zero_epi_verts = 0
    suppress_ids = []
    mat_counts: dict[str, int] = {}
    prim_counts: dict[str, int] = {}
    dof_counts: dict[str, int] = {}
    mode_counts: dict[str, int] = {}
    sym_pairs: list[list[str]] = []
    seen_pairs: set[tuple[str, str]] = set()

    for p in parts:
        pid = p['part_id']
        ga = p['geometry_autocorrect']
        pf = p['photogrammetry_fusion']
        mp = p['material_painting']
        ms = p['model_segmentation']
        cc = p['cad_capabilities']
        rg = p['rigging']
        pu = p.get('pattern_unfolding')

        if ga['suppress_through_glass_interior']:
            suppress_ids.append(pid)
        if pf['epipolar_weight'] == 0.0:
            zero_epi_parts.append(pid)
            zero_epi_verts += ms['vertex_count']

        mc = mp['material_class']
        mat_counts[mc] = mat_counts.get(mc, 0) + 1
        pt = cc['primitive_type']
        prim_counts[pt] = prim_counts.get(pt, 0) + 1
        dt = rg['dof_type']
        dof_counts[dt] = dof_counts.get(dt, 0) + 1
        if pu is not None:
            rm = pu['recommended_mode']
            mode_counts[rm] = mode_counts.get(rm, 0) + 1

        sp = cc['symmetry_pair_id']
        if sp:
            pair = tuple(sorted((pid, sp)))
            if pair not in seen_pairs:
                seen_pairs.add(pair)
                sym_pairs.append([pair[0], pair[1]])

    return {
        'geometry_autocorrect': {
            'part_roles': {p['part_id']: p['geometry_autocorrect']['role'] for p in parts},
            'suppress_through_glass_part_ids': suppress_ids,
        },
        'photogrammetry_fusion': {
            'zero_epipolar_part_ids': zero_epi_parts,
            'zero_epipolar_vertex_count': int(zero_epi_verts),
            'matchable_part_ids': [p['part_id'] for p in parts if p['photogrammetry_fusion']['matchable']],
            'epipolar_weights_by_part': {p['part_id']: p['photogrammetry_fusion']['epipolar_weight'] for p in parts},
        },
        'material_painting': {
            'material_counts': mat_counts,
            'part_materials': {p['part_id']: p['material_painting']['material_class'] for p in parts},
            'mio_classes': {p['part_id']: p['material_painting']['mio_class'] for p in parts},
        },
        'model_segmentation': {
            'part_count': len(parts),
            'part_ids': [p['part_id'] for p in parts],
            'total_assigned_vertices': int(sum(p['model_segmentation']['vertex_count'] for p in parts)),
            'total_mesh_vertices': int(n_verts),
        },
        'cad_capabilities': {
            'primitive_counts': prim_counts,
            'symmetry_pairs': sym_pairs,
        },
        'rigging': {
            'dof_counts': dof_counts,
            'joints': {p['part_id']: p['rigging'] for p in parts},
        },
        'pattern_unfolding': {
            'part_modes': {p['part_id']: p['pattern_unfolding']['recommended_mode'] for p in parts if 'pattern_unfolding' in p},
            'mode_counts': mode_counts,
            'mean_developability_score': float(
                np.mean([p['pattern_unfolding']['developability_score'] for p in parts if 'pattern_unfolding' in p])
            ) if any('pattern_unfolding' in p for p in parts) else 1.0,
            'total_seam_loop_vertices': int(
                sum(p['pattern_unfolding']['seam_loop_vertex_count'] for p in parts if 'pattern_unfolding' in p)
            ),
            'total_dart_count_hint': int(
                sum(p['pattern_unfolding']['dart_count_hint'] for p in parts if 'pattern_unfolding' in p)
            ),
        },
    }


def build_semantic_part_graph(
    mesh: trimesh.Trimesh,
    rgba: Any = None,
    camera: Any = None,
    *,
    views: Sequence[Any] | None = None,
    ref_confidence: dict[str, Any] | None = None,
    intent_bundle: Any = None,
    check_cancel: Callable[[], None] = lambda: None,
) -> dict[str, Any]:
    """Build a unified 2D+3D semantic part & element graph (`genie.semantic-part-graph-v3`)."""
    del ref_confidence, intent_bundle  # Reserved for optional Stage2/Stage5k-R integration hooks.
    check_cancel()
    points, faces = _validate_mesh(mesh)
    n_verts, n_faces = len(points), len(faces)
    extent = float(np.ptp(points, axis=0).max())
    source_sha256 = geometry_hash(points, faces)

    view_list = _normalize_views(rgba, camera, views, check_cancel)
    mode = 'multi_view' if len(view_list) > 1 else ('single_view' if len(view_list) == 1 else 'geometry_only')
    primary_cam = view_list[0][1] if view_list else None

    geom = _mesh_geometry(points, faces, check_cancel)
    sym_plane = _estimate_symmetry_plane(points, extent, primary_cam, check_cancel)
    lat_vec, up_vec, fwd_vec = _canonical_frame_vectors(points, sym_plane['axis'], primary_cam)

    if view_list:
        view_records, obs = _observe_views(mesh, points, faces, geom, view_list, check_cancel)
        # Pick best view for front-feature parsing (highest foreground visible pixel count)
        primary_vr = max(view_records, key=lambda r: int(r['vis_v'].sum()))

        ws_res = _detect_windshield_and_blister(
            points, faces, geom, primary_vr, up_vec, fwd_vec, extent, check_cancel
        )
        hl_res = _detect_4_headlights(
            points, faces, geom, primary_vr, lat_vec, up_vec, fwd_vec, sym_plane['offset'], extent, check_cancel
        )
        if ws_res is not None or hl_res is not None:
            subject_domain = 'vehicle_hard_surface'
            parts, disp, domain_diag = _segment_vehicle_parts(
                points, faces, geom, primary_vr, obs, ws_res, hl_res,
                lat_vec, up_vec, fwd_vec, sym_plane['offset'], extent, check_cancel,
            )
        else:
            subject_domain = 'organic_character'
            parts, disp, domain_diag = _segment_organic_character(
                points, faces, geom, primary_vr, obs,
                lat_vec, up_vec, fwd_vec, sym_plane['offset'], extent, check_cancel,
            )
    else:
        subject_domain = 'general_3d'
        parts, disp, domain_diag = _segment_general_3d(
            points, faces, geom, lat_vec, up_vec, sym_plane['offset'], check_cancel
        )

    # Encode deterministic sparse redraw displacement cleanly in JSON-native lists
    disp_mag = np.linalg.norm(disp, axis=1)
    moved_idx = np.flatnonzero(disp_mag > 1e-12)
    moved_vecs = disp[moved_idx].tolist() if len(moved_idx) else []

    _attach_pattern_unfolding_specs(parts, faces, geom, subject_domain)
    fn_bindings = _build_function_bindings(parts, n_verts)
    sym_pairs = fn_bindings['cad_capabilities']['symmetry_pairs']

    graph: dict[str, Any] = {
        'schema': SCHEMA,
        'version': VERSION,
        'host_ram_reserve_bytes': HOST_RAM_RESERVE_BYTES,
        'mode': mode,
        'subject_domain': subject_domain,
        'source_sha256': source_sha256,
        'vertex_count': n_verts,
        'face_count': n_faces,
        'extent': extent,
        'view_count': len(view_list),
        'symmetry_plane': sym_plane,
        'canonical_axes': {
            'lateral': lat_vec.tolist(),
            'up': up_vec.tolist(),
            'forward': fwd_vec.tolist(),
        },
        'parts': parts,
        'parts_by_id': {p['part_id']: p for p in parts},
        'symmetry_pairs': sym_pairs,
        'function_bindings': fn_bindings,
        'diagnostics': domain_diag,
        'redraw_plan': {
            'moved_vertex_count': int(len(moved_idx)),
            'moved_vertex_indices': moved_idx.tolist(),
            'moved_vertex_displacements': moved_vecs,
            'max_displacement': float(disp_mag.max()) if len(disp_mag) else 0.0,
            'max_displacement_extent_fraction': float(disp_mag.max() / extent) if len(disp_mag) else 0.0,
        },
    }
    graph['graph_sha256'] = _canonical_json_sha256(graph)
    return graph


def from_photogrammetry_evidence(
    mesh: trimesh.Trimesh,
    evidence: EvidenceBundle,
    *,
    image_paths: Sequence[str | Path | None] | None = None,
    views: Sequence[Any] | None = None,
    ref_confidence: dict[str, Any] | None = None,
    intent_bundle: Any = None,
    check_cancel: Callable[[], None] = lambda: None,
) -> dict[str, Any]:
    """Construct a `genie.semantic-part-graph-v3` graph from multi-view `EvidenceBundle`."""
    check_cancel()
    if not isinstance(evidence, EvidenceBundle):
        raise ValueError('Expected EvidenceBundle instance')
    evidence.validate()

    resolved_views: list[tuple[np.ndarray, MaterialCamera]] = []
    if views is not None:
        resolved_views = _normalize_views(None, None, views, check_cancel)
    else:
        n_views, h, w = evidence.depth.shape
        if image_paths is not None and len(image_paths) != n_views:
            raise ValueError('image_paths length must match evidence view count')
        seen_ids: set[str] = set()
        for i in range(n_views):
            check_cancel()
            sid = str(evidence.source_ids[i])
            if sid in seen_ids:
                continue
            seen_ids.add(sid)
            e4 = np.eye(4, dtype=np.float64)
            e4[:3, :] = np.asarray(evidence.extrinsics[i], dtype=np.float64)[:3, :]
            cam = MaterialCamera(
                np.asarray(evidence.intrinsics[i], dtype=np.float64),
                e4,
                w,
                h,
                source_id=sid,
                provenance='photogrammetry',
            ).validate()
            if image_paths is not None and image_paths[i] is not None:
                rgba = _coerce_rgba(image_paths[i], h, w)
            else:
                # Synthesize neutral shaded RGBA from evidence masks + depth so evidence-only works cleanly
                mask_u8 = np.asarray(evidence.masks[i], dtype=bool)
                d_arr = np.asarray(evidence.depth[i], dtype=np.float64)
                rgba = np.zeros((h, w, 4), dtype=np.float64)
                if mask_u8.any():
                    d_norm = np.zeros((h, w), dtype=np.float64)
                    valid = mask_u8 & np.isfinite(d_arr) & (d_arr > 0.0)
                    if valid.any():
                        d_lo, d_hi = float(d_arr[valid].min()), float(d_arr[valid].max())
                        d_norm[valid] = 0.35 + 0.45 * (1.0 - (d_arr[valid] - d_lo) / max(d_hi - d_lo, 1e-6))
                    rgba[..., :3] = d_norm[..., None]
                    rgba[..., 3] = mask_u8.astype(np.float64)
            resolved_views.append((rgba, cam))

    graph = build_semantic_part_graph(
        mesh,
        views=resolved_views,
        ref_confidence=ref_confidence,
        intent_bundle=intent_bundle,
        check_cancel=check_cancel,
    )
    graph['evidence_source_ids'] = list(evidence.source_ids)
    return graph


def validate_semantic_part_graph(graph: dict[str, Any], mesh: trimesh.Trimesh | None = None) -> dict[str, Any]:
    """Validate schema, RAM policy, required 6-function specs on every part, and SHA-256."""
    if not isinstance(graph, dict):
        raise ValueError('Semantic part graph must be a dictionary')
    if graph.get('schema') != SCHEMA:
        raise ValueError(f'Unsupported semantic part graph schema: {graph.get("schema")}')
    if graph.get('version') != VERSION:
        raise ValueError(f'Unsupported semantic part graph version: {graph.get("version")}')
    if graph.get('host_ram_reserve_bytes') != HOST_RAM_RESERVE_BYTES:
        raise ValueError('Semantic part graph violates RAM_POLICY host_ram_reserve_bytes == 0')

    parts = graph.get('parts')
    if not isinstance(parts, list) or not parts:
        raise ValueError('Semantic part graph must contain non-empty parts list')

    n_verts = int(graph['vertex_count'])
    for p in parts:
        pid = p.get('part_id')
        if not isinstance(pid, str) or not pid:
            raise ValueError('Part missing valid part_id')
        for fn_key in APP_FUNCTION_KEYS:
            if not isinstance(p.get(fn_key), dict):
                raise ValueError(f'Part {pid} missing app function spec {fn_key}')
        ms = p['model_segmentation']
        v_ids = ms.get('vertex_indices')
        if not isinstance(v_ids, list) or len(v_ids) != int(ms.get('vertex_count', -1)):
            raise ValueError(f'Part {pid} invalid model_segmentation vertex_indices')
        if v_ids and (min(v_ids) < 0 or max(v_ids) >= n_verts):
            raise ValueError(f'Part {pid} vertex index out of mesh bounds')
        if p['photogrammetry_fusion']['epipolar_weight'] != 0.0 and (
            pid == 'windshield' or ms.get('is_interior_artifact')
        ):
            raise ValueError(f'Part {pid} violates zero epipolar_weight requirement on glass/artifact')

    if mesh is not None:
        pts, faces = _validate_mesh(mesh)
        if len(pts) != n_verts or geometry_hash(pts, faces) != graph.get('source_sha256'):
            raise ValueError('Semantic part graph source_sha256 or vertex_count mismatches mesh')

    expected_sha = _canonical_json_sha256({k: v for k, v in graph.items() if k not in ('graph_sha256', 'evidence_source_ids')})
    if graph.get('graph_sha256') != expected_sha:
        raise ValueError('Semantic part graph SHA-256 integrity mismatch')
    return graph


def get_part_vertex_mask(graph: dict[str, Any], part_id: str) -> np.ndarray:
    """Return boolean vertex mask of length `vertex_count` for `part_id`."""
    part = graph['parts_by_id'][part_id]
    mask = np.zeros(int(graph['vertex_count']), dtype=bool)
    ids = part['model_segmentation']['vertex_indices']
    if ids:
        mask[np.asarray(ids, dtype=np.int64)] = True
    return mask


def build_epipolar_weight_array(graph: dict[str, Any]) -> np.ndarray:
    """Build per-vertex `[0, 1]` photogrammetry epipolar weight array from the semantic graph."""
    weights = np.ones(int(graph['vertex_count']), dtype=np.float64)
    for part in graph['parts']:
        ids = part['model_segmentation']['vertex_indices']
        if ids:
            weights[np.asarray(ids, dtype=np.int64)] = float(part['photogrammetry_fusion']['epipolar_weight'])
    return weights


def apply_semantic_redraw(
    mesh: trimesh.Trimesh,
    graph: dict[str, Any],
    *,
    target: str = 'all',
    check_cancel: Callable[[], None] = lambda: None,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Apply deterministic semantic redraw displacement to a copy of mesh vertices without mutating `mesh`.

    Returns `(displaced_vertices, diagnostics)`.
    """
    check_cancel()
    validate_semantic_part_graph(graph, mesh)
    pts, faces = _validate_mesh(mesh)
    displaced = pts.copy()

    plan = graph['redraw_plan']
    m_idx = np.asarray(plan['moved_vertex_indices'], dtype=np.int64)
    m_vec = np.asarray(plan['moved_vertex_displacements'], dtype=np.float64)
    if len(m_idx):
        if target == 'all':
            displaced[m_idx] += m_vec
        elif target == 'windshield':
            allowed = np.zeros(len(pts), dtype=bool)
            for pid in ('rearview_mirror_blister', 'windshield'):
                if pid in graph['parts_by_id']:
                    allowed |= get_part_vertex_mask(graph, pid)
            keep = allowed[m_idx]
            displaced[m_idx[keep]] += m_vec[keep]
        elif target == 'headlights':
            allowed = np.zeros(len(pts), dtype=bool)
            for pid in ('grille', 'headlight_outer_left', 'headlight_inner_left', 'headlight_inner_right', 'headlight_outer_right'):
                if pid in graph['parts_by_id']:
                    allowed |= get_part_vertex_mask(graph, pid)
            keep = allowed[m_idx]
            displaced[m_idx[keep]] += m_vec[keep]
        else:
            raise ValueError(f'Unknown apply_semantic_redraw target: {target!r}')

    delta = displaced - pts
    disp_mag = np.linalg.norm(delta, axis=1)
    moved_mask = disp_mag > 1e-12

    diagnostics: dict[str, Any] = {
        'schema': SCHEMA,
        'host_ram_reserve_bytes': HOST_RAM_RESERVE_BYTES,
        'target': str(target),
        'source_sha256': graph['source_sha256'],
        'candidate_sha256': geometry_hash(displaced, faces),
        'moved_vertex_count': int(moved_mask.sum()),
        'max_displacement': float(disp_mag.max()),
        'max_displacement_extent_fraction': float(disp_mag.max() / max(float(graph['extent']), 1e-12)),
    }

    # Evaluate windshield blister after-metrics if present
    wb = graph['diagnostics'].get('windshield_blister')
    if wb is not None and wb.get('detected') and 'rearview_mirror_blister' in graph['parts_by_id']:
        c0 = np.asarray(wb['sheet_origin'], dtype=np.float64)
        n0 = np.asarray(wb['sheet_normal'], dtype=np.float64)
        u_ax = np.asarray(wb['sheet_u_axis'], dtype=np.float64)
        v_ax = np.asarray(wb['sheet_v_axis'], dtype=np.float64)
        coef_g = np.asarray(wb['sheet_coeffs'], dtype=np.float64)
        b_ids = np.asarray(graph['parts_by_id']['rearview_mirror_blister']['model_segmentation']['vertex_indices'], dtype=np.int64)
        rel_b = pts[b_ids] - c0
        rel_a = displaced[b_ids] - c0
        for tag, rel in (('before', rel_b), ('after', rel_a)):
            cu, cv_c, cn = rel @ u_ax, rel @ v_ax, rel @ n0
            A = np.column_stack([np.ones_like(cu), cu, cv_c, cu * cu, cu * cv_c, cv_c * cv_c, cu * cu * cu, (cu * cu) * cv_c])
            res = cn - A @ coef_g
            if tag == 'before':
                peak_b = float(np.max(np.abs(res)))
                rms_b = float(np.sqrt(np.mean(res * res)))
            else:
                peak_a = float(np.max(np.abs(res)))
                rms_a = float(np.sqrt(np.mean(res * res)))
        wipers_disp = 0.0
        if 'wipers' in graph['parts_by_id']:
            w_ids = graph['parts_by_id']['wipers']['model_segmentation']['vertex_indices']
            if w_ids:
                wipers_disp = float(disp_mag[np.asarray(w_ids, dtype=np.int64)].max())
        a_pillars_disp = 0.0
        if 'windshield' in graph['parts_by_id']:
            ws_ids = np.asarray(graph['parts_by_id']['windshield']['model_segmentation']['vertex_indices'], dtype=np.int64)
            if len(ws_ids):
                ws_pts = pts[ws_ids]
                lat_vec = np.asarray(graph['canonical_axes']['lateral'], dtype=np.float64)
                ws_lat = ws_pts @ lat_vec
                lat_lo, lat_hi = float(ws_lat.min()), float(ws_lat.max())
                all_lat = pts @ lat_vec
                up_vec = np.asarray(graph['canonical_axes']['up'], dtype=np.float64)
                ws_up = ws_pts @ up_vec
                all_up = pts @ up_vec
                ap_mask = (
                    (all_up >= float(ws_up.min()))
                    & (all_up <= float(ws_up.max()))
                    & ((np.abs(all_lat - lat_lo) < 0.03 * float(graph['extent'])) | (np.abs(all_lat - lat_hi) < 0.03 * float(graph['extent'])))
                )
                if ap_mask.any():
                    a_pillars_disp = float(disp_mag[ap_mask].max())
        diagnostics['windshield_blister'] = {
            'blister_vertex_count': int(len(b_ids)),
            'peak_before': peak_b,
            'peak_after': peak_a,
            'rms_before': rms_b,
            'rms_after': rms_a,
            'peak_reduction_fraction': float(1.0 - peak_a / max(peak_b, 1e-12)),
            'rms_reduction_fraction': float(1.0 - rms_a / max(rms_b, 1e-12)),
            'wipers_max_displacement': wipers_disp,
            'a_pillars_max_displacement': a_pillars_disp,
        }

    # Evaluate 4-headlight after-metrics if present
    hl = graph['diagnostics'].get('headlights_4')
    if hl is not None and hl.get('detected_count') == 4:
        errs_b = [abs(L['r_mesh_3d'] - L['r_ref_3d']) for L in hl['per_lamp']]
        errs_a = [abs(L['r_mesh_3d_after'] - L['r_ref_3d']) for L in hl['per_lamp']]
        mean_eb = float(np.mean(errs_b))
        mean_ea = float(np.mean(errs_a))
        diagnostics['headlights_4'] = {
            'detected_count': 4,
            'per_lamp': hl['per_lamp'],
            'mean_radius_error_before': mean_eb,
            'mean_radius_error_after': mean_ea,
            'radius_error_reduction_fraction': float(1.0 - mean_ea / max(mean_eb, 1e-12)),
            'pair_valleys': hl['pair_valleys'],
        }

    return displaced, diagnostics


def apply_semantic_redraw_mesh(
    mesh: trimesh.Trimesh,
    graph: dict[str, Any],
    *,
    target: str = 'all',
    check_cancel: Callable[[], None] = lambda: None,
) -> tuple[trimesh.Trimesh, dict[str, Any]]:
    """Return a new `trimesh.Trimesh` with semantic redraw applied plus diagnostics."""
    displaced, diag = apply_semantic_redraw(mesh, graph, target=target, check_cancel=check_cancel)
    return trimesh.Trimesh(displaced, np.array(mesh.faces, copy=True), process=False), diag


def to_json_summary(graph: dict[str, Any]) -> dict[str, Any]:
    """Return a compact JSON-serializable summary of a validated semantic part graph."""
    validate_semantic_part_graph(graph)
    parts_summary = [
        {
            'part_id': p['part_id'],
            'category': p['model_segmentation']['category'],
            'parent_id': p['model_segmentation']['parent_id'],
            'vertex_count': p['model_segmentation']['vertex_count'],
            'face_count': p['model_segmentation']['face_count'],
            'is_interior_artifact': p['model_segmentation']['is_interior_artifact'],
            'material_class': p['material_painting']['material_class'],
            'epipolar_weight': p['photogrammetry_fusion']['epipolar_weight'],
            'primitive_type': p['cad_capabilities']['primitive_type'],
            'symmetry_pair_id': p['cad_capabilities']['symmetry_pair_id'],
            'dof_type': p['rigging']['dof_type'],
        }
        for p in graph['parts']
    ]
    summary = {
        'schema': graph['schema'],
        'version': graph['version'],
        'host_ram_reserve_bytes': HOST_RAM_RESERVE_BYTES,
        'mode': graph['mode'],
        'subject_domain': graph['subject_domain'],
        'source_sha256': graph['source_sha256'],
        'graph_sha256': graph['graph_sha256'],
        'vertex_count': graph['vertex_count'],
        'face_count': graph['face_count'],
        'view_count': graph['view_count'],
        'symmetry_plane': graph['symmetry_plane'],
        'symmetry_pairs': graph['symmetry_pairs'],
        'part_count': len(parts_summary),
        'parts': parts_summary,
        'diagnostics': graph['diagnostics'],
        'redraw_plan': {
            'moved_vertex_count': graph['redraw_plan']['moved_vertex_count'],
            'max_displacement': graph['redraw_plan']['max_displacement'],
            'max_displacement_extent_fraction': graph['redraw_plan']['max_displacement_extent_fraction'],
        },
    }
    json.dumps(summary, allow_nan=False)
    return summary


def remodel_with_cad_harness(
    mesh: trimesh.Trimesh,
    graph: dict[str, Any],
    rgba: Any = None,
    camera: Any = None,
    *,
    check_cancel: Callable[[], None] = lambda: None,
) -> dict[str, Any]:
    """Compile and execute a `genie.cad-recipe-v1` CAD remodel via `genie3d_api.cad.cad_harness_v1`."""
    check_cancel()
    validate_semantic_part_graph(graph, mesh)
    from genie3d_api.cad.cad_harness_v1 import CADHarness

    return CADHarness().remodel(mesh, graph, rgba=rgba, camera=camera, check_cancel=check_cancel)
