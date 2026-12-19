"""Reference observation & confidence layer for surface redraw and detail preservation.

Observes calibrated single-view RGBA images or multi-view photogrammetry
EvidenceBundle inputs against an immutable ordered source mesh, projecting
view-angle visibility, multi-scale photographic gradient/Laplacian energies,
geometric roughness, smooth-redraw confidence, and detail-boost confidence onto
source vertices without modifying the input mesh or allocating arbitrary
host-RAM reserves (host_ram_reserve_bytes = 0).
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Sequence

import cv2
import numpy as np
from PIL import Image, ImageOps
from scipy.sparse import coo_matrix, diags

from genie3d_api.fusion_evidence import EvidenceBundle, compute_support, surface_labels
from genie3d_api.materials.observations import MaterialCamera, render_buffers

from .analysis_v3 import geometry_hash

SCHEMA = 'genie.reference-confidence-v3'
VERSION = 1
HOST_RAM_RESERVE_BYTES = 0
CHANNEL_NAMES = (
    'visibility_confidence',
    'photo_gradient_energy',
    'photo_laplacian_energy',
    'mesh_roughness_energy',
    'smooth_redraw_confidence',
    'detail_boost_confidence',
)


def _validate_mesh(mesh):
    """Validate finite ordered triangle mesh without mutating caller arrays."""
    points = np.asarray(mesh.vertices, dtype=np.float64)
    faces = np.asarray(mesh.faces)
    if (points.ndim != 2 or points.shape[1] != 3 or len(points) < 3
            or not np.isfinite(points).all()):
        raise ValueError('Reference confidence requires finite 3D mesh vertices')
    if (faces.ndim != 2 or faces.shape[1] != 3 or len(faces) < 1
            or not np.issubdtype(faces.dtype, np.integer)
            or faces.min() < 0 or faces.max() >= len(points)):
        raise ValueError('Reference confidence requires valid triangle faces')
    if float(np.ptp(points, axis=0).max()) <= 0.0:
        raise ValueError('Reference confidence requires non-degenerate spatial extent')
    return points, np.asarray(faces, dtype=np.int64)


def _coerce_rgba(rgba, height: int, width: int) -> np.ndarray:
    """Normalize HxWx4, HxWx3, (rgb, alpha), or PIL Image to float64 [0, 1] RGBA."""
    if isinstance(rgba, tuple) and len(rgba) == 2:
        rgb_arr = np.asarray(rgba[0])
        alpha_arr = np.asarray(rgba[1])
        if alpha_arr.ndim == 2:
            alpha_arr = alpha_arr[..., None]
        if rgb_arr.ndim != 3 or rgb_arr.shape[:2] != (height, width) or rgb_arr.shape[2] != 3:
            raise ValueError('RGB image shape disagrees with camera dimensions')
        if alpha_arr.shape != (height, width, 1):
            raise ValueError('Alpha mask shape disagrees with camera dimensions')
        rgb_f = _to_unit_float(rgb_arr)
        alpha_f = _to_unit_float(alpha_arr)
        return np.concatenate([rgb_f, alpha_f], axis=2)

    if hasattr(rgba, 'convert'):
        arr = np.asarray(rgba.convert('RGBA'))
    else:
        arr = np.asarray(rgba)

    if arr.ndim != 3 or arr.shape[:2] != (height, width) or arr.shape[2] not in (3, 4):
        raise ValueError(
            f'Expected RGBA/RGB image of shape ({height}, {width}, 3|4), got {arr.shape}'
        )
    unit = _to_unit_float(arr)
    if unit.shape[2] == 3:
        opaque = np.ones((height, width, 1), dtype=np.float64)
        unit = np.concatenate([unit, opaque], axis=2)
    return unit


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


def _extrapolate_foreground(arr: np.ndarray, fg_mask: np.ndarray, steps: int = 10) -> np.ndarray:
    """Extend foreground colors outward so multi-scale filters never bleed background."""
    out = np.asarray(arr, dtype=np.float32).copy()
    valid = fg_mask.copy()
    if valid.all() or not valid.any():
        return out
    kernel = np.ones((3, 3), dtype=np.float32)
    for _ in range(steps):
        if valid.all():
            break
        vf = valid.astype(np.float32)
        cnt = cv2.filter2D(vf, -1, kernel, borderType=cv2.BORDER_CONSTANT)
        upd = (~valid) & (cnt > 0.0)
        if not upd.any():
            break
        if out.ndim == 2:
            num = cv2.filter2D(out * vf, -1, kernel, borderType=cv2.BORDER_CONSTANT)
            out[upd] = num[upd] / cnt[upd]
        else:
            for c in range(out.shape[2]):
                num = cv2.filter2D(out[..., c] * vf, -1, kernel, borderType=cv2.BORDER_CONSTANT)
                out[..., c][upd] = num[upd] / cnt[upd]
        valid |= upd
    return out


def _photo_energies(rgba_f64: np.ndarray, fg_mask: np.ndarray, check_cancel) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Compute multi-scale Scharr gradient and Laplacian/DoG energies inside eroded foreground."""
    check_cancel()
    h, w = fg_mask.shape
    eroded_fg = cv2.erode(
        fg_mask.astype(np.uint8),
        np.ones((3, 3), dtype=np.uint8),
        borderType=cv2.BORDER_CONSTANT,
        borderValue=0,
    ) > 0
    if not eroded_fg.any():
        zeros = np.zeros((h, w), dtype=np.float64)
        return zeros, zeros.copy(), eroded_fg

    rgb = _extrapolate_foreground(rgba_f64[..., :3], fg_mask, steps=10)
    luma = 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]

    # Multi-scale Scharr luminance + color gradient magnitude (scale factor 1/32).
    scales = ((0.0, 1.0, 0.50), (1.2, 1.5, 0.30), (2.5, 2.2, 0.20))
    g_raw = np.zeros((h, w), dtype=np.float64)
    for sigma, scale_gain, weight in scales:
        check_cancel()
        if sigma > 0.0:
            im_s = cv2.GaussianBlur(rgb, (0, 0), sigmaX=sigma, borderType=cv2.BORDER_REPLICATE)
            lm_s = cv2.GaussianBlur(luma, (0, 0), sigmaX=sigma, borderType=cv2.BORDER_REPLICATE)
        else:
            im_s, lm_s = rgb, luma
        gxl = cv2.Scharr(lm_s, cv2.CV_32F, 1, 0, scale=1.0 / 32.0, borderType=cv2.BORDER_REPLICATE)
        gyl = cv2.Scharr(lm_s, cv2.CV_32F, 0, 1, scale=1.0 / 32.0, borderType=cv2.BORDER_REPLICATE)
        g_luma = np.hypot(gxl, gyl)
        g_rgb2 = np.zeros((h, w), dtype=np.float32)
        for c in range(3):
            gxc = cv2.Scharr(im_s[..., c], cv2.CV_32F, 1, 0, scale=1.0 / 32.0, borderType=cv2.BORDER_REPLICATE)
            gyc = cv2.Scharr(im_s[..., c], cv2.CV_32F, 0, 1, scale=1.0 / 32.0, borderType=cv2.BORDER_REPLICATE)
            g_rgb2 += gxc * gxc + gyc * gyc
        g_color = np.sqrt(g_rgb2 / 3.0)
        g_raw += weight * scale_gain * np.maximum(g_luma, g_color).astype(np.float64)

    g_vals = g_raw[eroded_fg]
    g_med = float(np.median(g_vals))
    g_mad = float(1.4826 * np.median(np.abs(g_vals - g_med)))
    g_scale = max(float(np.percentile(g_vals, 90)), g_med + 4.0 * g_mad, 0.06)
    grad_map = np.where(eroded_fg, np.clip(g_raw / g_scale, 0.0, 1.0), 0.0)

    # Grayscale abs Laplacian (fusion_photo_detail style) + DoG bandpass energy.
    check_cancel()
    lap1 = np.abs(cv2.Laplacian(luma, cv2.CV_32F, ksize=1, borderType=cv2.BORDER_REPLICATE))
    dog = np.abs(
        cv2.GaussianBlur(luma, (0, 0), 0.8, borderType=cv2.BORDER_REPLICATE)
        - cv2.GaussianBlur(luma, (0, 0), 2.0, borderType=cv2.BORDER_REPLICATE)
    )
    l_raw = (0.6 * lap1 + 0.4 * dog).astype(np.float64)
    l_vals = l_raw[eroded_fg]
    l_med = float(np.median(l_vals))
    l_mad = float(1.4826 * np.median(np.abs(l_vals - l_med)))
    l_scale = max(float(np.percentile(l_vals, 90)), l_med + 4.0 * l_mad, 0.05)
    lap_map = np.where(eroded_fg, np.clip(l_raw / l_scale, 0.0, 1.0), 0.0)

    return grad_map, lap_map, eroded_fg


def _mesh_geometry_and_roughness(mesh, points: np.ndarray, faces: np.ndarray, check_cancel):
    """Compute quality/area-weighted vertex normals, 1-ring/2-ring roughness, and unique edges."""
    check_cancel()
    n = len(points)
    p0, p1, p2 = points[faces[:, 0]], points[faces[:, 1]], points[faces[:, 2]]
    l0 = np.sum((p2 - p1) ** 2, axis=1)
    l1 = np.sum((p0 - p2) ** 2, axis=1)
    l2 = np.sum((p1 - p0) ** 2, axis=1)
    cross = np.cross(p1 - p0, p2 - p0)
    dbl_area = np.linalg.norm(cross, axis=1)
    area = 0.5 * dbl_area
    face_normals = np.divide(
        cross,
        np.maximum(dbl_area[:, None], 1e-30),
        out=np.zeros_like(cross),
        where=dbl_area[:, None] > 1e-30,
    )
    tri_quality = np.clip(4.0 * np.sqrt(3.0) * area / np.maximum(l0 + l1 + l2, 1e-30), 0.0, 1.0)
    wf = np.maximum(area * np.maximum(tri_quality, 1e-3), 1e-30)

    # Quality/area-weighted vertex normals.
    vn = np.zeros_like(points)
    fn_weighted = cross * np.maximum(tri_quality, 1e-3)[:, None]
    for k in range(3):
        np.add.at(vn, faces[:, k], fn_weighted)
    vn_norm = np.linalg.norm(vn, axis=1)
    fallback_vn = np.asarray(mesh.vertex_normals, dtype=np.float64)
    vertex_normals = np.where(
        (vn_norm > 1e-30)[:, None],
        vn / np.maximum(vn_norm[:, None], 1e-30),
        fallback_vn,
    )

    # Quality/area-weighted symmetric 1-ring adjacency.
    rows = np.r_[faces[:, 0], faces[:, 1], faces[:, 1], faces[:, 2], faces[:, 2], faces[:, 0]]
    cols = np.r_[faces[:, 1], faces[:, 0], faces[:, 2], faces[:, 1], faces[:, 0], faces[:, 2]]
    vals = np.r_[wf, wf, wf, wf, wf, wf]
    w_mat = coo_matrix((vals, (rows, cols)), shape=(n, n)).tocsr()
    w_mat.sum_duplicates()
    deg = np.asarray(w_mat.sum(axis=1)).ravel()
    a1 = diags(1.0 / np.maximum(deg, 1e-30)) @ w_mat
    d_self = np.asarray(a1.multiply(a1.T).sum(axis=1)).ravel()

    def _a2(x: np.ndarray) -> np.ndarray:
        y = a1 @ (a1 @ x)
        if x.ndim == 1:
            return (y - d_self * x) / np.maximum(1.0 - d_self, 1e-6)
        return (y - d_self[:, None] * x) / np.maximum(1.0 - d_self[:, None], 1e-6)

    check_cancel()
    edges = np.asarray(mesh.edges_unique, dtype=np.int64)
    edge_lens = np.linalg.norm(points[edges[:, 0]] - points[edges[:, 1]], axis=1)
    erows = np.r_[edges[:, 0], edges[:, 1]]
    ecols = np.r_[edges[:, 1], edges[:, 0]]
    h1_num = np.asarray(coo_matrix((np.r_[edge_lens, edge_lens], (erows, ecols)), shape=(n, n)).sum(axis=1)).ravel()
    h1_den = np.asarray(coo_matrix((np.ones(len(erows), dtype=np.float64), (erows, ecols)), shape=(n, n)).sum(axis=1)).ravel()
    extent = float(np.ptp(points, axis=0).max())
    h1 = np.maximum(h1_num / np.maximum(h1_den, 1.0), extent * 1e-8)

    nr1 = np.abs(np.einsum('ij,ij->i', a1 @ points - points, vertex_normals))
    nr2 = np.abs(np.einsum('ij,ij->i', _a2(points) - points, vertex_normals))
    var_n1 = np.clip(1.0 - np.einsum('ij,ij->i', vertex_normals, a1 @ vertex_normals), 0.0, 2.0)
    var_n2 = np.clip(1.0 - np.einsum('ij,ij->i', vertex_normals, _a2(vertex_normals)), 0.0, 2.0)

    raw = 0.5 * (0.65 * (nr1 / h1) + 0.35 * (nr2 / (2.0 * h1))) + 0.5 * np.sqrt(0.65 * var_n1 + 0.35 * var_n2)
    # Zero out isolated unreferenced vertices cleanly.
    raw = np.where(deg > 0.0, raw, 0.0)
    med = float(np.median(raw))
    mad = float(1.4826 * np.median(np.abs(raw - med)))
    scale = max(3.0 * med, med + 2.0 * mad, float(np.percentile(raw, 95)) if med < 1e-6 else 0.0, 1e-4)
    roughness = np.clip(raw / scale, 0.0, 1.0)
    return face_normals, vertex_normals, edges, roughness


def _diffuse_smooth_confidence(
    smooth_base: np.ndarray,
    visibility_confidence: np.ndarray,
    photo_gradient_energy: np.ndarray,
    photo_laplacian_energy: np.ndarray,
    vertex_normals: np.ndarray,
    edges: np.ndarray,
    can_receive: np.ndarray,
    check_cancel,
    *,
    hops: int = 3,
    decay: float = 0.72,
) -> np.ndarray:
    """Edge- and orientation-guarded adjacency diffusion to bridge tiny ray-grazing gaps."""
    n = len(smooth_base)
    if not len(edges) or not can_receive.any():
        return np.where(can_receive, np.clip(smooth_base, 0.0, 1.0), 0.0)

    i, j = edges[:, 0], edges[:, 1]
    both_ok = can_receive[i] & can_receive[j]
    n_compat = np.clip(np.einsum('ij,ij->i', vertex_normals[i], vertex_normals[j]), 0.0, 1.0) ** 4
    edge_feat = np.maximum(photo_gradient_energy, photo_laplacian_energy)
    edge_barrier = np.exp(-((np.maximum(edge_feat[i], edge_feat[j]) / 0.35) ** 2))
    w_edge = np.where(both_ok, n_compat * edge_barrier, 0.0)

    rows = np.r_[i, j]
    cols = np.r_[j, i]
    vals = np.r_[w_edge, w_edge]
    mat = coo_matrix((vals, (rows, cols)), shape=(n, n)).tocsr()
    deg = np.asarray(mat.sum(axis=1)).ravel()

    photo_smooth = np.clip(1.0 - np.maximum(photo_gradient_energy, 0.65 * photo_laplacian_energy), 0.0, 1.0)
    s = np.where(can_receive, np.clip(smooth_base, 0.0, 1.0), 0.0)
    has_vis = visibility_confidence > 0.0
    for _ in range(hops):
        check_cancel()
        nbr_sum = mat @ s
        nbr_avg = np.divide(nbr_sum, deg, out=np.zeros_like(s), where=deg > 1e-12)
        s_vis = np.where(deg > 1e-12, 0.75 * s + 0.25 * nbr_avg, s)
        s_gap = np.maximum(s, decay * nbr_avg) * photo_smooth
        s = np.where(can_receive, np.where(has_vis, s_vis, s_gap), 0.0)
    return np.clip(s, 0.0, 1.0)


def _compute_confidence_signals(
    visibility_confidence: np.ndarray,
    photo_gradient_energy: np.ndarray,
    photo_laplacian_energy: np.ndarray,
    mesh_roughness_energy: np.ndarray,
    vertex_normals: np.ndarray,
    edges: np.ndarray,
    can_receive: np.ndarray,
    check_cancel,
    *,
    edge_peak: np.ndarray | None = None,
    support_scale: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Derive smooth_redraw_confidence and detail_boost_confidence from observed channels."""
    photo_smooth = np.clip(
        1.0 - np.maximum(photo_gradient_energy, 0.65 * photo_laplacian_energy),
        0.0,
        1.0,
    )
    cos_est = np.power(np.clip(visibility_confidence, 0.0, 1.0), 1.0 / 3.0)
    vis_gate = np.where(visibility_confidence > 0.0, 1.08 * cos_est / (cos_est + 0.08), 0.0)
    surface_factor = np.clip(0.70 + 0.45 * mesh_roughness_energy, 0.0, 1.0)
    smooth_base = np.clip(vis_gate * (photo_smooth ** 1.5) * surface_factor, 0.0, 1.0)
    if support_scale is not None:
        smooth_base = np.clip(smooth_base * support_scale, 0.0, 1.0)

    smooth_redraw = _diffuse_smooth_confidence(
        smooth_base,
        visibility_confidence,
        photo_gradient_energy,
        photo_laplacian_energy,
        vertex_normals,
        edges,
        can_receive,
        check_cancel,
    )
    if support_scale is not None:
        smooth_redraw = np.clip(smooth_redraw * np.where(can_receive, support_scale, 0.0), 0.0, 1.0)

    edge_avg = np.clip(
        0.60 * np.maximum(photo_gradient_energy, photo_laplacian_energy)
        + 0.40 * (0.60 * photo_gradient_energy + 0.40 * photo_laplacian_energy),
        0.0,
        1.0,
    )
    edge_signal = edge_avg if edge_peak is None else np.clip(0.45 * edge_avg + 0.55 * edge_peak, 0.0, 1.0)
    edge_response = np.clip((edge_signal - 0.12) / 0.48, 0.0, 1.0)
    vis_detail = np.where(visibility_confidence > 0.0, np.power(visibility_confidence, 0.35), 0.0)
    detail_boost = np.clip(vis_detail * edge_response, 0.0, 1.0)
    return smooth_redraw, detail_boost


def _compute_bundle_sha256(bundle: dict) -> str:
    """Compute canonical deterministic SHA-256 over bundle metadata and float64 channels."""
    digest = hashlib.sha256()
    meta = {
        key: value
        for key, value in sorted(bundle.items())
        if key != 'bundle_sha256' and key not in CHANNEL_NAMES
    }
    meta_bytes = json.dumps(meta, sort_keys=True, separators=(',', ':'), ensure_ascii=True, allow_nan=False).encode('utf-8')
    digest.update(meta_bytes)
    for name in CHANNEL_NAMES:
        arr = np.ascontiguousarray(bundle[name], dtype='<f8').copy()
        arr[arr == 0.0] = 0.0
        digest.update(name.encode('utf-8'))
        digest.update(np.asarray(arr.shape, dtype='<i8').tobytes())
        digest.update(arr.tobytes())
    return digest.hexdigest()


def _finalize_bundle(
    *,
    mode: str,
    source_sha256: str,
    vertex_count: int,
    view_count: int,
    supported_fraction: float,
    conflict_fraction: float,
    visibility_confidence: np.ndarray,
    photo_gradient_energy: np.ndarray,
    photo_laplacian_energy: np.ndarray,
    mesh_roughness_energy: np.ndarray,
    smooth_redraw_confidence: np.ndarray,
    detail_boost_confidence: np.ndarray,
) -> dict:
    """Assemble and seal deterministic confidence bundle dictionary."""
    def _clean(arr: np.ndarray) -> np.ndarray:
        out = np.clip(np.asarray(arr, dtype=np.float64), 0.0, 1.0).copy()
        out[out == 0.0] = 0.0
        return out

    bundle = {
        'schema': SCHEMA,
        'version': VERSION,
        'mode': str(mode),
        'source_sha256': str(source_sha256),
        'host_ram_reserve_bytes': HOST_RAM_RESERVE_BYTES,
        'vertex_count': int(vertex_count),
        'view_count': int(view_count),
        'supported_fraction': float(np.clip(supported_fraction, 0.0, 1.0)),
        'conflict_fraction': float(np.clip(conflict_fraction, 0.0, 1.0)),
        'visibility_confidence': _clean(visibility_confidence),
        'photo_gradient_energy': _clean(photo_gradient_energy),
        'photo_laplacian_energy': _clean(photo_laplacian_energy),
        'mesh_roughness_energy': _clean(mesh_roughness_energy),
        'smooth_redraw_confidence': _clean(smooth_redraw_confidence),
        'detail_boost_confidence': _clean(detail_boost_confidence),
    }
    bundle['bundle_sha256'] = _compute_bundle_sha256(bundle)
    return bundle


def _sample_visible_pixels(
    points: np.ndarray,
    faces: np.ndarray,
    face_normals: np.ndarray,
    camera: MaterialCamera,
    face_ids: np.ndarray,
    bary: np.ndarray,
    eroded_vis: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Extract front-facing hit pixels, triangle vertex indices, normalized barycentrics, and cos(view_angle)."""
    ys, xs = np.nonzero(eroded_vis)
    if not len(ys):
        empty_i = np.empty(0, dtype=np.int64)
        return empty_i, empty_i, np.empty((0, 3), dtype=np.int64), np.empty((0, 3), dtype=np.float64), np.empty(0, dtype=np.float64)
    fids = face_ids[ys, xs]
    bc = np.maximum(bary[ys, xs].astype(np.float64), 0.0)
    bc_sum = bc.sum(axis=1, keepdims=True)
    good_bc = bc_sum[:, 0] > 1e-12
    ys, xs, fids, bc = ys[good_bc], xs[good_bc], fids[good_bc], bc[good_bc] / bc_sum[good_bc]
    tris = faces[fids]
    hit_pts = (points[tris] * bc[:, :, None]).sum(axis=1)
    view_dir = camera.center - hit_pts
    view_dir /= np.maximum(np.linalg.norm(view_dir, axis=1, keepdims=True), 1e-12)
    cos_a = np.clip(np.einsum('ij,ij->i', face_normals[fids], view_dir), 0.0, 1.0)
    front_px = cos_a > 0.0
    return ys[front_px], xs[front_px], tris[front_px], bc[front_px], cos_a[front_px]


def _front_eroded_gap_mask(
    points: np.ndarray,
    vn_dot: np.ndarray,
    camera: MaterialCamera,
    depth: np.ndarray,
    eroded_fg: np.ndarray,
    extent: float,
) -> np.ndarray:
    """Identify front-facing, unoccluded vertices projecting inside the eroded foreground mask."""
    n = len(points)
    uv, z = camera.project(points)
    xy = np.rint(np.nan_to_num(uv, nan=-1.0, posinf=-1.0, neginf=-1.0)).astype(np.int64)
    h, w = depth.shape
    inside = (z > 0.0) & (xy[:, 0] >= 0) & (xy[:, 0] < w) & (xy[:, 1] >= 0) & (xy[:, 1] < h)
    ix = np.flatnonzero(inside)
    in_eroded = np.zeros(n, dtype=bool)
    d_at = np.zeros(n, dtype=np.float64)
    if len(ix):
        in_eroded[ix] = eroded_fg[xy[ix, 1], xy[ix, 0]]
        d_at[ix] = depth[xy[ix, 1], xy[ix, 0]]
    tol = np.maximum(d_at * 0.015, extent * 0.005)
    not_occluded = (d_at <= 0.0) | (z <= d_at + tol)
    return in_eroded & not_occluded & (vn_dot > 0.05)


def from_single_image(mesh, rgba, camera, *, check_cancel=lambda: None) -> dict:
    """Observe a single calibrated RGBA image and camera against an immutable mesh."""
    check_cancel()
    points, faces = _validate_mesh(mesh)
    if isinstance(camera, dict):
        camera = MaterialCamera.from_dict(camera)
    elif not isinstance(camera, MaterialCamera):
        raise ValueError('Expected validated MaterialCamera')
    camera.validate()

    rgba_f64 = _coerce_rgba(rgba, camera.height, camera.width)
    source_sha256 = geometry_hash(points, faces)
    n = len(points)
    extent = float(np.ptp(points, axis=0).max())

    face_normals, vertex_normals, edges, mesh_roughness = _mesh_geometry_and_roughness(
        mesh, points, faces, check_cancel
    )

    fg_mask = rgba_f64[..., 3] >= 0.5
    grad_map, lap_map, eroded_fg = _photo_energies(rgba_f64, fg_mask, check_cancel)

    check_cancel()
    depth, face_ids, bary = render_buffers(mesh, camera)
    vis_mask = (face_ids >= 0) & (depth > 0.0)
    eroded_vis = cv2.erode(
        (fg_mask & vis_mask).astype(np.uint8),
        np.ones((3, 3), dtype=np.uint8),
        borderType=cv2.BORDER_CONSTANT,
        borderValue=0,
    ) > 0

    visibility = np.zeros(n, dtype=np.float64)
    photo_grad = np.zeros(n, dtype=np.float64)
    photo_lap = np.zeros(n, dtype=np.float64)
    edge_peak = np.zeros(n, dtype=np.float64)

    cam_dir_v = camera.center - points
    cam_dir_v /= np.maximum(np.linalg.norm(cam_dir_v, axis=1, keepdims=True), 1e-12)
    vn_dot = np.einsum('ij,ij->i', vertex_normals, cam_dir_v)

    ys, xs, tris, bc, cos_a = _sample_visible_pixels(
        points, faces, face_normals, camera, face_ids, bary, eroded_vis
    )
    if len(ys):
        pix_vis = cos_a ** 3
        pix_g = grad_map[ys, xs]
        pix_l = lap_map[ys, xs]
        pix_edge = np.maximum(pix_g, pix_l)

        w_sum = np.zeros(n, dtype=np.float64)
        vis_acc = np.zeros(n, dtype=np.float64)
        w_proj = np.zeros(n, dtype=np.float64)
        g_acc = np.zeros(n, dtype=np.float64)
        l_acc = np.zeros(n, dtype=np.float64)
        for k in range(3):
            idx = tris[:, k]
            wk = bc[:, k]
            wp = wk * cos_a
            np.add.at(w_sum, idx, wk)
            np.add.at(vis_acc, idx, wk * pix_vis)
            np.add.at(w_proj, idx, wp)
            np.add.at(g_acc, idx, wp * pix_g)
            np.add.at(l_acc, idx, wp * pix_l)
            local_mask = (wk > 0.05) & (cos_a > 0.05)
            if local_mask.any():
                np.maximum.at(edge_peak, idx[local_mask], np.sqrt(wk[local_mask]) * pix_edge[local_mask])

        m_v = (w_sum > 1e-8) & (vn_dot > -0.25)
        visibility[m_v] = np.clip(vis_acc[m_v] / w_sum[m_v], 0.0, 1.0)
        m_p = (w_proj > 1e-8) & (visibility > 0.0)
        photo_grad[m_p] = np.clip(g_acc[m_p] / w_proj[m_p], 0.0, 1.0)
        photo_lap[m_p] = np.clip(l_acc[m_p] / w_proj[m_p], 0.0, 1.0)
        edge_peak = np.where(visibility > 0.0, np.clip(edge_peak, 0.0, 1.0), 0.0)

    # Allow 2-3 hop diffusion into front-facing non-occluded interior ray-grazing gaps only.
    can_receive = (visibility > 0.0) | _front_eroded_gap_mask(
        points, vn_dot, camera, depth, eroded_fg, extent
    )

    smooth_redraw, detail_boost = _compute_confidence_signals(
        visibility,
        photo_grad,
        photo_lap,
        mesh_roughness,
        vertex_normals,
        edges,
        can_receive,
        check_cancel,
        edge_peak=edge_peak,
    )

    return _finalize_bundle(
        mode='single_view',
        source_sha256=source_sha256,
        vertex_count=n,
        view_count=1,
        supported_fraction=0.0,
        conflict_fraction=0.0,
        visibility_confidence=visibility,
        photo_gradient_energy=photo_grad,
        photo_laplacian_energy=photo_lap,
        mesh_roughness_energy=mesh_roughness,
        smooth_redraw_confidence=smooth_redraw,
        detail_boost_confidence=detail_boost,
    )


def _load_view_photo_energies(
    path: str | Path,
    mask: np.ndarray,
    pixel_transform: np.ndarray | None,
    work_shape: tuple[int, int],
    check_cancel,
) -> tuple[np.ndarray, np.ndarray]:
    """Load an original image and compute photo gradient & Laplacian energies in work coords."""
    check_cancel()
    h, w = work_shape
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im).convert('RGBA')
        ow, oh = im.size
        scale = min(1.0, 2048.0 / max(ow, oh))
        sw, sh = max(2, round(ow * scale)), max(2, round(oh * scale))
        if (sw, sh) != (ow, oh):
            im = im.resize((sw, sh), Image.Resampling.BILINEAR)
        rgba = np.asarray(im, dtype=np.float64) / 255.0

    resize = np.diag([sw / ow, sh / oh, 1.0])
    if pixel_transform is not None:
        work_to_resized = resize @ np.linalg.inv(pixel_transform)
        resized_to_work = pixel_transform @ np.linalg.inv(resize)
        fg_resized = cv2.warpPerspective(
            mask.astype(np.uint8) * 255,
            work_to_resized,
            (sw, sh),
            flags=cv2.INTER_NEAREST,
        ) > 127
        g_res, l_res, _ = _photo_energies(rgba, fg_resized, check_cancel)
        g_work = cv2.warpPerspective(g_res.astype(np.float32), resized_to_work, (w, h), flags=cv2.INTER_LINEAR)
        l_work = cv2.warpPerspective(l_res.astype(np.float32), resized_to_work, (w, h), flags=cv2.INTER_LINEAR)
    else:
        fg_resized = np.asarray(
            Image.fromarray(mask.astype(np.uint8) * 255).resize((sw, sh), Image.Resampling.NEAREST)
        ) > 127
        g_res, l_res, _ = _photo_energies(rgba, fg_resized, check_cancel)
        g_work = cv2.resize(g_res.astype(np.float32), (w, h), interpolation=cv2.INTER_LINEAR)
        l_work = cv2.resize(l_res.astype(np.float32), (w, h), interpolation=cv2.INTER_LINEAR)

    return np.clip(g_work.astype(np.float64), 0.0, 1.0), np.clip(l_work.astype(np.float64), 0.0, 1.0)


def from_photogrammetry_evidence(
    mesh,
    evidence: EvidenceBundle,
    *,
    image_paths: Sequence[str | Path | None] | None = None,
    check_cancel=lambda: None,
) -> dict:
    """Bridge multi-view photogrammetry EvidenceBundle onto source-mesh confidence channels."""
    check_cancel()
    points, faces = _validate_mesh(mesh)
    if not isinstance(evidence, EvidenceBundle):
        raise ValueError('Expected EvidenceBundle instance')
    evidence.validate()
    n_views, h, w = evidence.depth.shape
    if image_paths is not None and len(image_paths) != n_views:
        raise ValueError('image_paths length must match evidence view count')

    # Never mutate caller's EvidenceBundle; compute support/conflict on a shallow wrapper if missing.
    if evidence.support is None or evidence.conflict is None:
        ev = EvidenceBundle(
            depth=evidence.depth,
            intrinsics=evidence.intrinsics,
            extrinsics=evidence.extrinsics,
            confidence=evidence.confidence,
            masks=evidence.masks,
            source_ids=list(evidence.source_ids),
            pixel_transforms=evidence.pixel_transforms,
            support=evidence.support,
            conflict=evidence.conflict,
            prior_assisted=list(evidence.prior_assisted),
        )
        compute_support(ev)
    else:
        ev = evidence

    check_cancel()
    labels = surface_labels(mesh, ev)
    source_sha256 = geometry_hash(points, faces)
    n = len(points)
    extent = float(np.ptp(points, axis=0).max())

    face_normals, vertex_normals, edges, mesh_roughness = _mesh_geometry_and_roughness(
        mesh, points, faces, check_cancel
    )

    vis_num = np.zeros(n, dtype=np.float64)
    vis_den = np.zeros(n, dtype=np.float64)
    grad_num = np.zeros(n, dtype=np.float64)
    lap_num = np.zeros(n, dtype=np.float64)
    photo_den = np.zeros(n, dtype=np.float64)
    edge_peak = np.zeros(n, dtype=np.float64)
    can_receive_gap = np.zeros(n, dtype=bool)
    vertex_support_views = np.zeros(n, dtype=np.int32)
    vertex_conflict_views = np.zeros(n, dtype=np.int32)

    seen_ids: set[str] = set()
    for i in range(n_views):
        check_cancel()
        sid = str(ev.source_ids[i])
        if sid in seen_ids:
            continue
        seen_ids.add(sid)

        prior_flag = bool(ev.prior_assisted and ev.prior_assisted[i])
        e4 = np.eye(4, dtype=np.float64)
        e4[:3, :] = np.asarray(ev.extrinsics[i], dtype=np.float64)[:3, :]
        cam = MaterialCamera(
            np.asarray(ev.intrinsics[i], dtype=np.float64),
            e4,
            w,
            h,
            source_id=sid,
            provenance='photogrammetry',
        ).validate()

        depth_r, face_ids, bary = render_buffers(mesh, cam)
        obs_depth = np.asarray(ev.depth[i], dtype=np.float64)
        obs_mask = np.asarray(ev.masks[i], dtype=bool) & np.isfinite(obs_depth) & (obs_depth > 0.0)
        vis_mask = (face_ids >= 0) & (depth_r > 0.0)
        eroded_vis = cv2.erode(
            (obs_mask & vis_mask).astype(np.uint8),
            np.ones((3, 3), dtype=np.uint8),
            borderType=cv2.BORDER_CONSTANT,
            borderValue=0,
        ) > 0
        eroded_fg = cv2.erode(
            obs_mask.astype(np.uint8),
            np.ones((3, 3), dtype=np.uint8),
            borderType=cv2.BORDER_CONSTANT,
            borderValue=0,
        ) > 0

        has_photo = False
        g_work = l_work = None
        if image_paths is not None and image_paths[i] is not None:
            px_tf = ev.pixel_transforms[i] if ev.pixel_transforms is not None else None
            g_work, l_work = _load_view_photo_energies(image_paths[i], obs_mask, px_tf, (h, w), check_cancel)
            has_photo = True

        cam_dir_v = cam.center - points
        cam_dir_v /= np.maximum(np.linalg.norm(cam_dir_v, axis=1, keepdims=True), 1e-12)
        vn_dot = np.einsum('ij,ij->i', vertex_normals, cam_dir_v)

        ys, xs, tris, bc, cos_a = _sample_visible_pixels(
            points, faces, face_normals, cam, face_ids, bary, eroded_vis
        )
        if len(ys):
            d_r = depth_r[ys, xs].astype(np.float64)
            d_o = obs_depth[ys, xs]
            rel_err = np.abs(d_r - d_o) / np.maximum(d_o, 1e-6)
            depth_agree = np.exp(-((rel_err / 0.04) ** 2))
            # Penalize pixels where mesh protrudes in front of observed depth.
            protrude = d_r < d_o * 0.97
            depth_agree = np.where(protrude, depth_agree * 0.15, depth_agree)

            ev_conf = np.clip(np.asarray(ev.confidence[i, ys, xs], dtype=np.float64), 0.0, 1.0)
            sup_px = np.asarray(ev.support[i, ys, xs], dtype=np.float64)
            conf_px = np.asarray(ev.conflict[i, ys, xs], dtype=np.float64)
            sup_factor = np.where(prior_flag, 0.20, np.where(sup_px > 0.0, 1.0, 0.45))
            conflict_penalty = 1.0 / (1.0 + 4.0 * conf_px)

            pix_score = (cos_a ** 3) * ev_conf * depth_agree * sup_factor * conflict_penalty

            w_v = np.zeros(n, dtype=np.float64)
            s_v = np.zeros(n, dtype=np.float64)
            sup_v = np.zeros(n, dtype=np.float64)
            con_v = np.zeros(n, dtype=np.float64)
            for k in range(3):
                idx = tris[:, k]
                wk = bc[:, k]
                np.add.at(w_v, idx, wk)
                np.add.at(s_v, idx, wk * pix_score)
                np.add.at(sup_v, idx, wk * (sup_px > 0.0))
                np.add.at(con_v, idx, wk * ((conf_px > 0.0) | protrude))

            hit_v = (w_v > 1e-8) & (vn_dot > -0.25)
            view_vis = np.zeros(n, dtype=np.float64)
            view_vis[hit_v] = np.clip(s_v[hit_v] / w_v[hit_v], 0.0, 1.0)

            weight_v = np.where(hit_v, w_v * np.maximum(view_vis, 0.05), 0.0)
            vis_num += view_vis * weight_v
            vis_den += weight_v
            vertex_support_views += (hit_v & (sup_v > 0.25 * w_v)).astype(np.int32)
            vertex_conflict_views += (hit_v & (con_v > 0.25 * w_v)).astype(np.int32)

            if has_photo:
                pix_g = g_work[ys, xs]
                pix_l = l_work[ys, xs]
                pix_edge = np.maximum(pix_g, pix_l) * np.sqrt(np.clip(depth_agree * ev_conf, 0.0, 1.0))
                pw_v = np.zeros(n, dtype=np.float64)
                pg_v = np.zeros(n, dtype=np.float64)
                pl_v = np.zeros(n, dtype=np.float64)
                for k in range(3):
                    idx = tris[:, k]
                    wk = bc[:, k]
                    wp = wk * cos_a * ev_conf * depth_agree * conflict_penalty
                    np.add.at(pw_v, idx, wp)
                    np.add.at(pg_v, idx, wp * pix_g)
                    np.add.at(pl_v, idx, wp * pix_l)
                    local_mask = (wk > 0.05) & (cos_a > 0.05) & (~protrude) & (conf_px == 0.0)
                    if local_mask.any():
                        np.maximum.at(edge_peak, idx[local_mask], np.sqrt(wk[local_mask]) * pix_edge[local_mask])
                mp = hit_v & (pw_v > 1e-8)
                grad_num[mp] += pg_v[mp]
                lap_num[mp] += pl_v[mp]
                photo_den[mp] += pw_v[mp]

        # Track front-facing non-occluded ray-grazing gap candidates for this view.
        can_receive_gap |= _front_eroded_gap_mask(
            points, vn_dot, cam, depth_r, eroded_fg, extent
        )

    visibility = np.zeros(n, dtype=np.float64)
    has_vis = vis_den > 1e-8
    visibility[has_vis] = np.clip(vis_num[has_vis] / vis_den[has_vis], 0.0, 1.0)

    # Apply vertex-level multi-view surface_labels reliability scaling:
    # observed (1) >= inferred/single-view (0) > conflicting (2).
    label_scale = np.where(labels == 1, 1.0, np.where(labels == 2, 0.12, 0.45))
    # If multiple agreeing views saw the vertex via rendered support, honor observed support even on edges.
    multi_supported = (labels == 1) | (vertex_support_views >= 2)
    label_scale = np.where((labels != 2) & multi_supported, 1.0, label_scale)
    label_scale = np.where((labels == 2) | (vertex_conflict_views > 0), np.minimum(label_scale, 0.15), label_scale)
    visibility = np.clip(visibility * label_scale, 0.0, 1.0)

    photo_grad = np.zeros(n, dtype=np.float64)
    photo_lap = np.zeros(n, dtype=np.float64)
    has_photo_v = (photo_den > 1e-8) & (visibility > 0.0)
    photo_grad[has_photo_v] = np.clip(grad_num[has_photo_v] / photo_den[has_photo_v], 0.0, 1.0)
    photo_lap[has_photo_v] = np.clip(lap_num[has_photo_v] / photo_den[has_photo_v], 0.0, 1.0)
    edge_peak = np.where(visibility > 0.0, np.clip(edge_peak, 0.0, 1.0), 0.0)

    can_receive = ((visibility > 0.0) | can_receive_gap) & (labels != 2) & (vertex_conflict_views == 0)
    smooth_support_scale = np.where((labels == 2) | (vertex_conflict_views > 0), 0.0, np.where(multi_supported, 1.0, 0.55))
    smooth_redraw, detail_boost = _compute_confidence_signals(
        visibility,
        photo_grad,
        photo_lap,
        mesh_roughness,
        vertex_normals,
        edges,
        can_receive,
        check_cancel,
        edge_peak=edge_peak if image_paths is not None else None,
        support_scale=smooth_support_scale,
    )

    supported_fraction = float(np.mean(labels == 1))
    conflict_fraction = float(np.mean(labels == 2))

    return _finalize_bundle(
        mode='multi_view',
        source_sha256=source_sha256,
        vertex_count=n,
        view_count=int(n_views),
        supported_fraction=supported_fraction,
        conflict_fraction=conflict_fraction,
        visibility_confidence=visibility,
        photo_gradient_energy=photo_grad,
        photo_laplacian_energy=photo_lap,
        mesh_roughness_energy=mesh_roughness,
        smooth_redraw_confidence=smooth_redraw,
        detail_boost_confidence=detail_boost,
    )


def validate_confidence_bundle(bundle_dict: dict, mesh) -> dict:
    """Validate schema, finiteness, [0, 1] bounds, geometry binding, and bundle SHA-256."""
    if not isinstance(bundle_dict, dict):
        raise ValueError('Confidence bundle must be a dictionary')
    if bundle_dict.get('schema') != SCHEMA:
        raise ValueError(f'Unsupported confidence bundle schema: {bundle_dict.get("schema")}')
    if bundle_dict.get('version') != VERSION:
        raise ValueError(f'Unsupported confidence bundle version: {bundle_dict.get("version")}')
    if bundle_dict.get('mode') not in ('single_view', 'multi_view'):
        raise ValueError(f'Invalid confidence bundle mode: {bundle_dict.get("mode")}')
    if bundle_dict.get('host_ram_reserve_bytes') != HOST_RAM_RESERVE_BYTES:
        raise ValueError('Confidence bundle violates RAM_POLICY host_ram_reserve_bytes == 0')

    points, faces = _validate_mesh(mesh)
    n = len(points)
    if type(bundle_dict.get('vertex_count')) is not int or bundle_dict['vertex_count'] != n:
        raise ValueError('Confidence bundle vertex_count disagrees with mesh')
    expected_source_sha = geometry_hash(points, faces)
    if bundle_dict.get('source_sha256') != expected_source_sha:
        raise ValueError('Stale or mismatched confidence bundle source_sha256')

    vc = bundle_dict.get('view_count')
    if type(vc) is not int or vc < 1:
        raise ValueError('Confidence bundle requires positive integer view_count')
    for frac_key in ('supported_fraction', 'conflict_fraction'):
        val = bundle_dict.get(frac_key)
        if type(val) not in (int, float) or not np.isfinite(val) or not 0.0 <= float(val) <= 1.0:
            raise ValueError(f'Invalid {frac_key} metadata in confidence bundle')

    for name in CHANNEL_NAMES:
        if name not in bundle_dict:
            raise ValueError(f'Missing confidence channel: {name}')
        arr = bundle_dict[name]
        if not isinstance(arr, np.ndarray) or arr.dtype != np.float64 or arr.shape != (n,):
            raise ValueError(f'Channel {name} must be float64 array of shape ({n},)')
        if not np.isfinite(arr).all():
            raise ValueError(f'Channel {name} contains non-finite values')
        if float(arr.min()) < 0.0 or float(arr.max()) > 1.0:
            raise ValueError(f'Channel {name} values exceed [0, 1] bounds')

    sha_val = bundle_dict.get('bundle_sha256')
    if not isinstance(sha_val, str) or len(sha_val) != 64:
        raise ValueError('Invalid confidence bundle_sha256')
    if sha_val != _compute_bundle_sha256(bundle_dict):
        raise ValueError('Confidence bundle_sha256 integrity mismatch')
    return bundle_dict


def to_json_summary(confidence_bundle: dict) -> dict:
    """Serialize compact JSON summary statistics for a validated confidence bundle."""
    if not isinstance(confidence_bundle, dict) or confidence_bundle.get('schema') != SCHEMA:
        raise ValueError('Expected genie.reference-confidence-v3 bundle dict')
    channels_summary = {}
    for name in CHANNEL_NAMES:
        arr = np.asarray(confidence_bundle[name], dtype=np.float64)
        if arr.ndim != 1 or not len(arr) or not np.isfinite(arr).all():
            raise ValueError(f'Invalid channel {name} for summary')
        channels_summary[name] = {
            'mean': float(np.mean(arr)),
            'std': float(np.std(arr)),
            'min': float(np.min(arr)),
            'p10': float(np.percentile(arr, 10)),
            'p50': float(np.percentile(arr, 50)),
            'p90': float(np.percentile(arr, 90)),
            'p95': float(np.percentile(arr, 95)),
            'max': float(np.max(arr)),
            'nonzero_fraction': float(np.mean(arr > 0.0)),
            'fraction_gt_0_1': float(np.mean(arr > 0.1)),
            'fraction_gt_0_5': float(np.mean(arr > 0.5)),
        }
    summary = {
        'schema': SCHEMA,
        'version': int(confidence_bundle.get('version', VERSION)),
        'mode': str(confidence_bundle['mode']),
        'source_sha256': str(confidence_bundle['source_sha256']),
        'bundle_sha256': str(confidence_bundle['bundle_sha256']),
        'host_ram_reserve_bytes': HOST_RAM_RESERVE_BYTES,
        'vertex_count': int(confidence_bundle['vertex_count']),
        'view_count': int(confidence_bundle.get('view_count', 1)),
        'supported_fraction': float(confidence_bundle.get('supported_fraction', 0.0)),
        'conflict_fraction': float(confidence_bundle.get('conflict_fraction', 0.0)),
        'channels': channels_summary,
    }
    json.dumps(summary, allow_nan=False)
    return summary
