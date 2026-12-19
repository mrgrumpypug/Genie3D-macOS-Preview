"""Stage5k-R sliver-safe baseline and reference-guided artist redraw.

Implements:
1. Triangle quality and sliver sensitivity metrics (`triangle_quality_metrics`).
2. Joint sliver 1-ring harmonization and Float64/Float32 dihedral + coherence
   backtracking (`regularize_sliver_displacements`).
3. Candidate (a) `propose_sliver_safe_baseline` + deterministic replay
   `SliverSafeEditSession` compatible with `synchronized_edit_v3.qualify`.
4. Candidate (b) `propose_reference_artist_redraw`: quality-weighted guided
   bilateral face normal filtering (Zheng 2011 / Zhang 2015 / Sun 2007),
   Sobolev/Nehab normal-integrated vertex solving with reference contour edge
   preservation/boost (Nehab 2005 / Nicolet 2021), sliver conditioning, and
   exact dyadic path clearance (`path_clearance_v3.both`).

Enforces docs/agent/RAM_POLICY.md (`host_ram_reserve_bytes == 0`; zero
arbitrary host-RAM admission/abort/downgrade guards; `check_cancel` propagated;
deterministic execution). Existing Stage1-5j/5k modules remain untouched.
"""
from __future__ import annotations

from copy import deepcopy
from pathlib import Path
import shutil
from typing import Any

import numpy as np
from scipy.sparse import bmat, coo_matrix, diags
from scipy.sparse.linalg import spsolve
from scipy.spatial import cKDTree
import trimesh

from . import (
    atlas_v3 as atlas,
    detail_atlas_v3 as parent_api,
    edited_detail_v3 as edit,
    intent,
    organic_v3,
    path_clearance_v3 as path,
    prior_regularized_v3 as prior,
    regularized_atlas_v3 as segment,
    subdivision,
)
from .analysis_v3 import geometry_hash
from .autocorrect import _vertex_fans, digest, separation_guard

SCHEMA_CANDIDATE_A = 'genie.sliver-safe-baseline'
SCHEMA_CANDIDATE_B = 'genie.reference-artist-redraw'
HOST_RAM_RESERVE_BYTES = 0

_DEFAULT_CLEARANCE_PROFILE = {
    'schema': 'genie.synchronized-clearance-profile',
    'version': 1,
    'id': 'stage5j-exact-temporal-separation-v1',
    'method': 'co-moving-dyadic-hull-exact-rational-axis-witness',
    'anchor': 'first-vertex-of-first-face-linear-trajectory',
    'minimum_separation_extent_fraction': 1e-10,
    'maximum_depth': 16,
    'maximum_nodes_per_pair': 4095,
    'maximum_witnesses_per_pair': 4096,
    'legacy': 'unchanged-source-distance-and-swept-axis-first',
    'precisions': ['canonical', 'float32'],
    'uncertain': 'preserve-source',
    'host_ram_reserve_bytes': 0,
}

_REF_CHANNELS = (
    'visibility_confidence',
    'photo_gradient_energy',
    'photo_laplacian_energy',
    'mesh_roughness_energy',
    'smooth_redraw_confidence',
    'detail_boost_confidence',
)


def _validate_mesh(mesh: trimesh.Trimesh) -> tuple[np.ndarray, np.ndarray]:
    """Validate finite vertex and triangle arrays without mutating the caller mesh."""
    pts = np.asarray(mesh.vertices, dtype=np.float64)
    faces = np.asarray(mesh.faces)
    if (
        pts.ndim != 2
        or pts.shape[1] != 3
        or len(pts) < 3
        or not np.isfinite(pts).all()
    ):
        raise ValueError('Guided redraw requires finite 3D mesh vertices')
    if (
        faces.ndim != 2
        or faces.shape[1] != 3
        or len(faces) < 1
        or not np.issubdtype(faces.dtype, np.integer)
        or faces.min() < 0
        or faces.max() >= len(pts)
    ):
        raise ValueError('Guided redraw requires valid triangle faces')
    if float(np.ptp(pts, axis=0).max()) <= 0.0:
        raise ValueError('Guided redraw requires non-degenerate spatial extent')
    return pts, np.asarray(faces, dtype=np.int64)


def _float32_mesh(pts: np.ndarray, faces: np.ndarray) -> trimesh.Trimesh:
    return trimesh.Trimesh(
        np.asarray(pts, dtype=np.float32).astype(np.float64),
        faces,
        process=False,
    )


def _float32_floor(pts: np.ndarray) -> float:
    p64 = np.asarray(pts, dtype=np.float64)
    p32 = p64.astype(np.float32).astype(np.float64)
    return float(np.linalg.norm(p64 - p32, axis=1).max())


def _edge_dihedrals_from_faces(
    pts: np.ndarray,
    adj_faces: np.ndarray,
    faces: np.ndarray,
) -> np.ndarray:
    """Compute edge dihedral angles in degrees over adjacent face pairs."""
    if not len(adj_faces):
        return np.zeros(0, dtype=np.float64)
    p0 = pts[faces[:, 0]]
    p1 = pts[faces[:, 1]]
    p2 = pts[faces[:, 2]]
    fn = np.cross(p1 - p0, p2 - p0)
    fn /= np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-30)
    n0 = fn[adj_faces[:, 0]]
    n1 = fn[adj_faces[:, 1]]
    return np.degrees(
        np.arctan2(
            np.linalg.norm(np.cross(n0, n1), axis=1),
            np.einsum('ij,ij->i', n0, n1),
        )
    )


def _angle_weighted_vertex_normals(
    pts: np.ndarray,
    faces: np.ndarray,
    n_verts: int,
) -> np.ndarray:
    """Compute angle-weighted vertex normals matching trimesh.Trimesh.vertex_normals."""
    p0 = pts[faces[:, 0]]
    p1 = pts[faces[:, 1]]
    p2 = pts[faces[:, 2]]
    fn = np.cross(p1 - p0, p2 - p0)
    dbl = np.linalg.norm(fn, axis=1)
    fn_unit = fn / np.maximum(dbl[:, None], 1e-30)
    a0 = np.arctan2(dbl, np.einsum('ij,ij->i', p1 - p0, p2 - p0))
    a1 = np.arctan2(dbl, np.einsum('ij,ij->i', p2 - p1, p0 - p1))
    a2 = np.arctan2(dbl, np.einsum('ij,ij->i', p0 - p2, p1 - p2))
    vn = np.zeros((n_verts, 3), dtype=np.float64)
    np.add.at(vn, faces[:, 0], fn_unit * a0[:, None])
    np.add.at(vn, faces[:, 1], fn_unit * a1[:, None])
    np.add.at(vn, faces[:, 2], fn_unit * a2[:, None])
    norm = np.linalg.norm(vn, axis=1, keepdims=True)
    return vn / np.maximum(norm, 1e-30)


def _cotangent_laplacian_per_vertex(
    pts: np.ndarray,
    faces: np.ndarray,
    n_verts: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Compute ||L_cot(v) / (2 * A_mixed(v))||_2 and A_mixed(v) per vertex.

    Uses the exact Stage5k definition from surface_v3_real_quality_verify.py.
    """
    p0, p1, p2 = pts[faces[:, 0]], pts[faces[:, 1]], pts[faces[:, 2]]
    e0, e1, e2 = p2 - p1, p0 - p2, p1 - p0
    l0_sq = np.sum(e0 * e0, axis=1)
    l1_sq = np.sum(e1 * e1, axis=1)
    l2_sq = np.sum(e2 * e2, axis=1)
    dbl_area = np.maximum(np.linalg.norm(np.cross(p1 - p0, p2 - p0), axis=1), 1e-30)
    area = 0.5 * dbl_area
    d0 = np.einsum('ij,ij->i', p1 - p0, p2 - p0)
    d1 = np.einsum('ij,ij->i', p2 - p1, p0 - p1)
    d2 = np.einsum('ij,ij->i', p0 - p2, p1 - p2)
    cot0 = np.clip(d0 / dbl_area, -1e6, 1e6)
    cot1 = np.clip(d1 / dbl_area, -1e6, 1e6)
    cot2 = np.clip(d2 / dbl_area, -1e6, 1e6)

    lap = np.zeros((n_verts, 3), dtype=np.float64)
    np.add.at(lap, faces[:, 1], cot0[:, None] * e0)
    np.add.at(lap, faces[:, 2], -cot0[:, None] * e0)
    np.add.at(lap, faces[:, 2], cot1[:, None] * e1)
    np.add.at(lap, faces[:, 0], -cot1[:, None] * e1)
    np.add.at(lap, faces[:, 0], cot2[:, None] * e2)
    np.add.at(lap, faces[:, 1], -cot2[:, None] * e2)

    obt0, obt1, obt2 = d0 < 0.0, d1 < 0.0, d2 < 0.0
    obt = obt0 | obt1 | obt2
    a0 = np.where(~obt, 0.125 * (l2_sq * cot1 + l1_sq * cot2), np.where(obt0, 0.5 * area, 0.25 * area))
    a1 = np.where(~obt, 0.125 * (l0_sq * cot2 + l2_sq * cot0), np.where(obt1, 0.5 * area, 0.25 * area))
    a2 = np.where(~obt, 0.125 * (l1_sq * cot0 + l0_sq * cot1), np.where(obt2, 0.5 * area, 0.25 * area))
    mixed_area = np.zeros(n_verts, dtype=np.float64)
    np.add.at(mixed_area, faces[:, 0], np.maximum(a0, 0.0))
    np.add.at(mixed_area, faces[:, 1], np.maximum(a1, 0.0))
    np.add.at(mixed_area, faces[:, 2], np.maximum(a2, 0.0))

    mag = np.linalg.norm(lap, axis=1) / np.maximum(2.0 * mixed_area, 1e-30)
    return mag, mixed_area


def _adjacency_average_and_labels(edges: np.ndarray, n_verts: int):
    """Build 1-ring uniform average sparse matrix and component labels."""
    from scipy.sparse.csgraph import connected_components

    if not len(edges):
        eye_mat = diags(np.ones(n_verts, dtype=np.float64))
        return eye_mat, eye_mat.tocsr(), np.arange(n_verts, dtype=np.int64)
    rows = np.r_[edges[:, 0], edges[:, 1]]
    cols = np.r_[edges[:, 1], edges[:, 0]]
    adj = coo_matrix((np.ones(len(rows), dtype=np.float64), (rows, cols)), shape=(n_verts, n_verts)).tocsr()
    deg = np.asarray(adj.sum(axis=1)).ravel()
    avg = diags(1.0 / np.maximum(deg, 1.0)) @ adj
    _, labels = connected_components(adj, directed=False)
    return avg, adj, labels


def _quadratic_fit_residuals(
    pts: np.ndarray,
    comp_labels: np.ndarray,
    vertex_ids: np.ndarray,
    extent: float,
    k_neighbors: int = 32,
) -> np.ndarray:
    """Compute per-vertex orthogonal distance to local weighted quadratic PCA fit."""
    if not len(vertex_ids):
        return np.zeros(0, dtype=np.float64)
    res = np.zeros(len(vertex_ids), dtype=np.float64)
    eps = np.finfo(np.float64).eps
    for lbl in np.unique(comp_labels[vertex_ids]):
        members = np.flatnonzero(comp_labels == lbl)
        if len(members) < 6:
            continue
        tree = cKDTree(pts[members])
        sub_idx = np.flatnonzero(comp_labels[vertex_ids] == lbl)
        vids = vertex_ids[sub_idx]
        k = min(k_neighbors, len(members))
        dists, idxs = tree.query(pts[vids], k=k)
        if k == 1:
            dists = dists[:, None]
            idxs = idxs[:, None]
        scales = np.maximum(dists[:, -1], extent * 1e-12)
        loc = (pts[members[idxs]] - pts[vids, None, :]) / scales[:, None, None]
        w = np.exp(-2.0 * (dists / scales[:, None]) ** 2)
        w_sum = w.sum(axis=1)
        valid = w_sum > 0.0
        if not valid.any():
            continue
        loc_v = loc[valid]
        w_v = w[valid]
        ws_v = w_sum[valid]
        sc_v = scales[valid]
        cen = np.einsum('mk,mkd->md', w_v, loc_v) / ws_v[:, None]
        dl = loc_v - cen[:, None, :]
        cov = np.einsum('mk,mki,mkj->mij', w_v, dl, dl) / ws_v[:, None, None]
        _, vecs = np.linalg.eigh(cov)
        x = np.einsum('mkd,md->mk', loc_v, vecs[:, :, 2])
        y = np.einsum('mkd,md->mk', loc_v, vecs[:, :, 1])
        z = np.einsum('mkd,md->mk', loc_v, vecs[:, :, 0])
        design = np.stack([np.ones_like(x), x, y, x * x, x * y, y * y], axis=-1)
        sw = np.sqrt(w_v)
        a_mat = design * sw[:, :, None]
        b_vec = z * sw
        u_svd, s_svd, vt_svd = np.linalg.svd(a_mat, full_matrices=False)
        tol = eps * max(a_mat.shape[1], a_mat.shape[2]) * s_svd[:, :1]
        s_inv = np.where(s_svd > tol, 1.0 / np.maximum(s_svd, 1e-30), 0.0)
        coeffs = np.einsum('mjr,mj,mij,mi->mr', vt_svd, s_inv, u_svd, b_vec)
        ranks = np.sum(s_svd > tol, axis=1)
        out_valid = np.where(ranks == 6, np.abs(coeffs[:, 0]) * sc_v, 0.0)
        res[sub_idx[valid]] = out_valid
    return res


def _rms(arr: np.ndarray) -> float:
    return float(np.sqrt(np.mean(arr * arr))) if len(arr) else 0.0


def triangle_quality_metrics(mesh: trimesh.Trimesh) -> dict[str, Any]:
    """Compute per-face triangle quality, angles, aspect ratio, cotangents, and sliver flags.

    Sliver faces satisfy: min_angle_deg < 4.0 OR aspect_ratio > 15.0 OR face_quality < 0.08.
    """
    pts, faces = _validate_mesh(mesh)
    n_verts = len(pts)
    p0, p1, p2 = pts[faces[:, 0]], pts[faces[:, 1]], pts[faces[:, 2]]
    e0, e1, e2 = p2 - p1, p0 - p2, p1 - p0
    l0 = np.linalg.norm(e0, axis=1)
    l1 = np.linalg.norm(e1, axis=1)
    l2 = np.linalg.norm(e2, axis=1)

    dbl_area = np.linalg.norm(np.cross(p1 - p0, p2 - p0), axis=1)
    area = 0.5 * dbl_area
    l_sq_sum = l0 * l0 + l1 * l1 + l2 * l2
    face_quality = np.clip(
        4.0 * np.sqrt(3.0) * area / np.maximum(l_sq_sum, 1e-30),
        0.0,
        1.0,
    )

    d0 = np.einsum('ij,ij->i', p1 - p0, p2 - p0)
    d1 = np.einsum('ij,ij->i', p2 - p1, p0 - p1)
    d2 = np.einsum('ij,ij->i', p0 - p2, p1 - p2)
    a0 = np.degrees(np.arctan2(dbl_area, d0))
    a1 = np.degrees(np.arctan2(dbl_area, d1))
    a2 = np.degrees(np.arctan2(dbl_area, d2))
    angles_deg = np.column_stack([a0, a1, a2])
    min_angle_deg = angles_deg.min(axis=1)
    max_angle_deg = angles_deg.max(axis=1)

    max_edge = np.maximum(l0, np.maximum(l1, l2))
    min_edge = np.maximum(np.minimum(l0, np.minimum(l1, l2)), 1e-30)
    aspect_ratio = max_edge / min_edge

    safe_dbl = np.maximum(dbl_area, 1e-30)
    cotangent_weights = np.column_stack([
        np.clip(d0 / safe_dbl, -1e6, 1e6),
        np.clip(d1 / safe_dbl, -1e6, 1e6),
        np.clip(d2 / safe_dbl, -1e6, 1e6),
    ])

    sliver_faces = (min_angle_deg < 4.0) | (aspect_ratio > 15.0) | (face_quality < 0.08)
    sliver_vertices = np.zeros(n_verts, dtype=bool)
    if sliver_faces.any():
        sliver_vertices[faces[sliver_faces]] = True

    vertex_min_quality = np.ones(n_verts, dtype=np.float64)
    vertex_min_angle_deg = np.full(n_verts, 60.0, dtype=np.float64)
    vertex_max_aspect = np.ones(n_verts, dtype=np.float64)
    for k in range(3):
        np.minimum.at(vertex_min_quality, faces[:, k], face_quality)
        np.minimum.at(vertex_min_angle_deg, faces[:, k], min_angle_deg)
        np.maximum.at(vertex_max_aspect, faces[:, k], aspect_ratio)

    return {
        'face_quality': face_quality,
        'min_angle_deg': min_angle_deg,
        'max_angle_deg': max_angle_deg,
        'angles_deg': angles_deg,
        'aspect_ratio': aspect_ratio,
        'face_area': area,
        'double_area': dbl_area,
        'cotangent_weights': cotangent_weights,
        'sliver_faces': sliver_faces,
        'sliver_face_ids': np.flatnonzero(sliver_faces),
        'sliver_vertices': sliver_vertices,
        'sliver_vertex_ids': np.flatnonzero(sliver_vertices),
        'vertex_min_quality': vertex_min_quality,
        'vertex_min_angle_deg': vertex_min_angle_deg,
        'vertex_max_aspect': vertex_max_aspect,
        'sliver_face_count': int(np.count_nonzero(sliver_faces)),
        'sliver_vertex_count': int(np.count_nonzero(sliver_vertices)),
        'host_ram_reserve_bytes': HOST_RAM_RESERVE_BYTES,
    }


def _resolve_cohorts(weights: np.ndarray, cohorts: dict[str, Any] | None) -> dict[str, np.ndarray]:
    if cohorts is None:
        return {
            'core': np.flatnonzero(weights >= 1.0 - 1e-12),
            'collar': np.flatnonzero((weights > 0.0) & (weights < 1.0 - 1e-12)),
            'eligible': np.flatnonzero(weights > 0.0),
        }
    resolved = {}
    for key in ('core', 'collar', 'eligible'):
        if key in cohorts and cohorts[key] is not None:
            resolved[key] = np.asarray(cohorts[key], dtype=np.int64)
        elif key == 'eligible':
            resolved[key] = np.unique(np.r_[resolved.get('core', np.empty(0, np.int64)), resolved.get('collar', np.empty(0, np.int64))])
        else:
            resolved[key] = np.empty(0, dtype=np.int64)
    return resolved


def _submesh_coherence(
    pts: np.ndarray,
    faces: np.ndarray,
    src_normals: np.ndarray,
    avg_mat,
    n_verts: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Compute per-vertex cotangent magnitude, normal residuals (own & source), and UL."""
    cot_mag, _ = _cotangent_laplacian_per_vertex(pts, faces, n_verts)
    own_n = _angle_weighted_vertex_normals(pts, faces, n_verts)
    lap = avg_mat @ pts - pts
    nr_own = np.abs(np.einsum('ij,ij->i', lap, own_n))
    nr_src = np.abs(np.einsum('ij,ij->i', lap, src_normals))
    ul = np.linalg.norm(lap, axis=1)
    return cot_mag, nr_own, nr_src, ul


def _dihedral_stats(dd: np.ndarray, adj_edges: np.ndarray, cohorts: dict[str, np.ndarray], n_verts: int) -> dict[str, dict[str, float | int]]:
    out: dict[str, dict[str, float | int]] = {}
    for cname, ids in cohorts.items():
        mask = np.zeros(n_verts, dtype=bool)
        mask[ids] = True
        vals = dd[mask[adj_edges].any(axis=1)] if len(adj_edges) else np.empty(0, dtype=np.float64)
        if not len(vals):
            out[cname] = {'edges': 0, 'p50': 0.0, 'p95': 0.0, 'max': 0.0, 'rms': 0.0}
        else:
            out[cname] = {
                'edges': int(len(vals)),
                'p50': float(np.percentile(vals, 50)),
                'p95': float(np.percentile(vals, 95)),
                'max': float(vals.max()),
                'rms': _rms(vals),
            }
    return out


def _flag_excess(
    before_vals: np.ndarray,
    after_vals: np.ndarray,
    ids: np.ndarray,
    margin: float,
    *,
    cap_frac: float = 0.10,
    min_k: int = 4,
    max_k: int = 64,
) -> np.ndarray:
    """Return subset of `ids` driving RMS regression above `before_rms + margin`."""
    if not len(ids):
        return np.empty(0, dtype=np.int64)
    rms0 = _rms(before_vals[ids])
    rms1 = _rms(after_vals[ids])
    if rms1 <= rms0 + margin:
        return np.empty(0, dtype=np.int64)
    ex = after_vals[ids] ** 2 - before_vals[ids] ** 2
    pos = np.flatnonzero(ex > 0.0)
    if not len(pos):
        return np.empty(0, dtype=np.int64)
    k = max(min_k, min(max_k, int(np.ceil(cap_frac * len(pos)))))
    top = pos[np.argsort(-ex[pos])[:k]]
    return ids[top]


def regularize_sliver_displacements(
    source: trimesh.Trimesh,
    target_vertices: np.ndarray,
    weights: np.ndarray,
    cohorts: dict[str, Any] | None = None,
    *,
    max_dihedral_deg: float = 6.0,
    max_core_p95_deg: float | None = 2.0,
    check_cancel=lambda: None,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Regularize proposed vertex positions against source slivers and Float32 quantization.

    Step A: Quality-weighted normal-coupled 1-ring harmonization on sliver-incident
    eligible vertices so skinny faces move rigidly with their well-shaped neighborhood.
    Step B: Joint Float64 & Float32 dihedral (`<= max_dihedral_deg`), cotangent Laplacian,
    normal residual, uniform Laplacian, quadratic fit, orientation, and separation damping.
    Exact zero displacement is preserved everywhere `weights <= 0`.
    """
    check_cancel()
    pts, faces = _validate_mesh(source)
    n_verts = len(pts)
    target = np.asarray(target_vertices, dtype=np.float64)
    if target.shape != pts.shape or not np.isfinite(target).all():
        raise ValueError('Target vertices must match source shape and be finite')
    w = np.asarray(weights, dtype=np.float64)
    if w.shape != (n_verts,) or not np.isfinite(w).all():
        raise ValueError('Weights must match vertex count and be finite')
    if not np.isfinite(max_dihedral_deg) or max_dihedral_deg <= 0.0:
        raise ValueError('max_dihedral_deg must be positive and finite')

    cohort_map = _resolve_cohorts(w, cohorts)
    locked_mask = w <= 0.0
    delta = target - pts
    delta[locked_mask] = 0.0

    quality = triangle_quality_metrics(source)
    edges = np.asarray(source.edges_unique, dtype=np.int64)
    avg_mat, _, comp_labels = _adjacency_average_and_labels(edges, n_verts)
    pts32 = pts.astype(np.float32).astype(np.float64)
    src32 = trimesh.Trimesh(pts32, faces, process=False)

    moved_init = np.linalg.norm(delta, axis=1) > 0.0
    if not moved_init.any() or not len(cohort_map['eligible']):
        return pts.copy(), {
            'passed': True,
            'moved_vertices': 0,
            'sliver_faces': quality['sliver_face_count'],
            'sliver_vertices': quality['sliver_vertex_count'],
            'harmonized_sliver_vertices': 0,
            'damping_iterations': 0,
            'damped_vertices': 0,
            'orientation_passed': True,
            'orientation_float32_passed': True,
            'separation_passed': True,
            'host_ram_reserve_bytes': HOST_RAM_RESERVE_BYTES,
        }

    # Precompute active submesh (faces within 2 rings of moving vertices) for fast backtracking.
    v_ring0 = moved_init.copy()
    v_ring0[cohort_map['eligible']] = True
    f_ring1 = v_ring0[faces].any(axis=1)
    v_ring1 = np.zeros(n_verts, dtype=bool)
    v_ring1[faces[f_ring1]] = True
    f_ring2 = v_ring1[faces].any(axis=1)
    v_ring2 = np.zeros(n_verts, dtype=bool)
    v_ring2[faces[f_ring2]] = True
    sub_faces = faces[v_ring2[faces].any(axis=1)] if len(faces) > 5000 else faces

    adj_edges = np.asarray(source.face_adjacency_edges, dtype=np.int64)
    adj_faces = np.asarray(source.face_adjacency, dtype=np.int64)
    if len(adj_edges) and len(faces) > 5000:
        e_sub_mask = v_ring1[adj_edges].any(axis=1)
        sub_adj_edges = adj_edges[e_sub_mask]
        sub_adj_faces = adj_faces[e_sub_mask]
    else:
        sub_adj_edges = adj_edges
        sub_adj_faces = adj_faces

    # Coupled adjacency matrices for Step A (harmonization) & Step B (tapered damping).
    row = np.r_[edges[:, 0], edges[:, 1]]
    col = np.r_[edges[:, 1], edges[:, 0]]
    normals = np.asarray(source.vertex_normals, dtype=np.float64)
    coupling = np.clip(np.einsum('ij,ij->i', normals[row], normals[col]), 0.0, 1.0) ** 4
    tap_adj = coo_matrix((coupling, (row, col)), shape=(n_verts, n_verts)).tocsr()
    tap_deg = np.asarray(tap_adj.sum(axis=1)).ravel()
    tap_avg = diags(1.0 / np.maximum(tap_deg, 1e-30)) @ tap_adj

    e_len = np.linalg.norm(pts[row] - pts[col], axis=1)
    active_edge = (~locked_mask[row]) | (~locked_mask[col])
    med_len = float(np.median(e_len[active_edge])) if active_edge.any() else float(np.median(e_len))
    med_len = max(med_len, 1e-12)
    v_q = quality['vertex_min_quality']
    harm_w = coupling * (0.05 + v_q[col]) * (med_len / np.maximum(e_len, 1e-4 * med_len))
    harm_adj = coo_matrix((harm_w, (row, col)), shape=(n_verts, n_verts)).tocsr()
    harm_deg = np.asarray(harm_adj.sum(axis=1)).ravel()
    harm_avg = diags(1.0 / np.maximum(harm_deg, 1e-30)) @ harm_adj

    # Step A: Sliver 1-ring harmonization (only on sliver vertices that are eligible).
    sliver_elig = quality['sliver_vertices'] & (~locked_mask)
    harmonized_count = int(np.count_nonzero(sliver_elig))
    if harmonized_count:
        for _ in range(6):
            check_cancel()
            avg_d = harm_avg @ delta
            delta[sliver_elig] = 0.25 * delta[sliver_elig] + 0.75 * avg_d[sliver_elig]
            delta[locked_mask] = 0.0

    # Baseline observables in Float64 & Float32.
    d0_64 = _edge_dihedrals_from_faces(pts, sub_adj_faces, faces)
    d0_32 = _edge_dihedrals_from_faces(pts32, sub_adj_faces, faces)
    src_n64 = np.asarray(source.vertex_normals, dtype=np.float64)
    src_n32 = np.asarray(src32.vertex_normals, dtype=np.float64)
    cot0_64, nr0_64, nrs0_64, ul0_64 = _submesh_coherence(pts, sub_faces, src_n64, avg_mat, n_verts)
    cot0_32, nr0_32, nrs0_32, ul0_32 = _submesh_coherence(pts32, sub_faces, src_n32, avg_mat, n_verts)

    # Step B: Joint dihedral + cotangent + coherence + orientation backtracking.
    core_v_mask = np.zeros(n_verts, dtype=bool)
    if len(cohort_map['core']):
        core_v_mask[cohort_map['core']] = True
    n_core_e_full = int(np.count_nonzero(core_v_mask[adj_edges].any(axis=1))) if len(adj_edges) else 0
    core_e_sub = core_v_mask[sub_adj_edges].any(axis=1) if len(sub_adj_edges) else np.empty(0, dtype=bool)
    p95_cap = min(float(max_core_p95_deg), float(max_dihedral_deg)) if max_core_p95_deg is not None else None

    atten = np.ones(n_verts, dtype=np.float64)
    iters_used = 0

    def _run_step_b(max_iters: int, eff_lock: np.ndarray) -> int:
        nonlocal atten
        last_it = 0
        for it in range(max_iters):
            check_cancel()
            last_it = it
            atten[eff_lock] = 0.0
            cur64 = pts + delta * atten[:, None]
            cur32 = cur64.astype(np.float32).astype(np.float64)
            f32_floor_cur = _float32_floor(cur64)
            margin_nw = 0.25 * f32_floor_cur
            active_moving = (~eff_lock) & (np.linalg.norm(delta * atten[:, None], axis=1) > 0.0)
            if not active_moving.any():
                break

            dd64 = np.abs(_edge_dihedrals_from_faces(cur64, sub_adj_faces, faces) - d0_64)
            dd32 = np.abs(_edge_dihedrals_from_faces(cur32, sub_adj_faces, faces) - d0_32)
            bad_e = (dd64 > max_dihedral_deg) | (dd32 > max_dihedral_deg)
            bad_v_di = set(faces[sub_adj_faces[bad_e].ravel()].ravel().tolist()) if bad_e.any() else set()

            if p95_cap is not None and n_core_e_full > 0 and core_e_sub.any():
                over_p95 = np.flatnonzero(core_e_sub & ((dd64 > p95_cap) | (dd32 > p95_cap)))
                max_allowed = int(np.floor(0.049 * n_core_e_full))
                if len(over_p95) > max_allowed:
                    sev = np.maximum(dd64[over_p95], dd32[over_p95])
                    n_pick = min(len(over_p95), (len(over_p95) - max_allowed) + max(4, len(over_p95) // 8))
                    top_edges = over_p95[np.argsort(-sev)[:n_pick]]
                    bad_v_di.update(faces[sub_adj_faces[top_edges].ravel()].ravel().tolist())

            # Check projected area minima (orientation path) in Float64 & Float32.
            cand_tmp64 = trimesh.Trimesh(cur64, faces, process=False)
            cand_tmp32 = trimesh.Trimesh(cur32, faces, process=False)
            bad_orient = (
                (organic_v3._orientation_minima(source, cand_tmp64) <= 1e-16)
                | (organic_v3._orientation_minima(src32, cand_tmp32) <= 1e-16)
            )
            if bad_orient.any():
                bad_v_di.update(faces[bad_orient].ravel().tolist())
            bad_di_arr = np.asarray(sorted(bad_v_di), dtype=np.int64) if bad_v_di else np.empty(0, dtype=np.int64)

            cot1_64, nr1_64, nrs1_64, ul1_64 = _submesh_coherence(cur64, sub_faces, src_n64, avg_mat, n_verts)
            cot1_32, nr1_32, nrs1_32, ul1_32 = _submesh_coherence(cur32, sub_faces, src_n32, avg_mat, n_verts)

            bad_other = np.zeros(n_verts, dtype=bool)
            for cname in ('core', 'collar', 'eligible'):
                cids = cohort_map[cname]
                if not len(cids):
                    continue
                bad_other[_flag_excess(cot0_32, cot1_32, cids, margin_nw, cap_frac=0.20, min_k=8, max_k=128)] = True
                bad_other[_flag_excess(cot0_64, cot1_64, cids, margin_nw, cap_frac=0.20, min_k=8, max_k=128)] = True
                bad_other[_flag_excess(nrs0_32, nrs1_32, cids, margin_nw, cap_frac=0.10, max_k=64)] = True
                bad_other[_flag_excess(nrs0_64, nrs1_64, cids, margin_nw, cap_frac=0.10, max_k=64)] = True
                bad_other[_flag_excess(ul0_32, ul1_32, cids, margin_nw, cap_frac=0.10, max_k=64)] = True
                bad_other[_flag_excess(ul0_64, ul1_64, cids, margin_nw, cap_frac=0.10, max_k=64)] = True
                if cname in ('collar', 'eligible'):
                    bad_other[_flag_excess(nr0_32, nr1_32, cids, margin_nw, cap_frac=0.15, min_k=8, max_k=64)] = True
                    bad_other[_flag_excess(nr0_64, nr1_64, cids, margin_nw, cap_frac=0.15, min_k=8, max_k=64)] = True
                if cname == 'core':
                    core_m = -1.25 * f32_floor_cur if active_moving[cids].any() else margin_nw
                    bad_other[_flag_excess(nr0_32, nr1_32, cids, core_m, cap_frac=0.15, min_k=8, max_k=64)] = True

            # If a frozen/stopped vertex worsens due to moving neighbors, propagate to its 1-ring.
            stuck_bad = (bad_other & (~active_moving)).astype(np.float64)
            if stuck_bad.any():
                bad_other[(tap_adj @ stuck_bad) > 0.0] = True

            bad_any = bad_other.copy()
            if len(bad_di_arr):
                bad_any[bad_di_arr] = True
            bad_any &= active_moving
            if not bad_any.any():
                break

            if len(bad_di_arr):
                di_active = bad_di_arr[active_moving[bad_di_arr]]
                atten[di_active] *= 0.25
            other = bad_any.copy()
            if len(bad_di_arr):
                other[bad_di_arr] = False
            atten[other] *= 0.35
            bad_ring = (tap_adj @ bad_any.astype(np.float64)) > 0.0
            damp_mask = bad_any | (bad_ring & (~eff_lock))
            avg_att = tap_avg @ atten
            atten[damp_mask] = np.minimum(atten[damp_mask], 0.5 * atten[damp_mask] + 0.5 * avg_att[damp_mask])
            atten[atten < 1e-5] = 0.0
        return last_it

    iters_used += _run_step_b(64, locked_mask)

    # Verify quadratic plane fit residuals on Float32; damp any localized excess.
    extent = float(np.ptp(pts, axis=0).max())
    elig_ids = cohort_map['eligible']
    q0_all32 = _quadratic_fit_residuals(pts32, comp_labels, elig_ids, extent)
    pos_in_elig = np.full(n_verts, -1, dtype=np.int64)
    pos_in_elig[elig_ids] = np.arange(len(elig_ids))
    q_damped = False
    for _ in range(4):
        check_cancel()
        cur64 = pts + delta * atten[:, None]
        cur32 = cur64.astype(np.float32).astype(np.float64)
        q1_all32 = _quadratic_fit_residuals(cur32, comp_labels, elig_ids, extent)
        bad_q = np.zeros(n_verts, dtype=bool)
        for cname in ('core', 'collar', 'eligible'):
            cids = cohort_map[cname]
            if not len(cids):
                continue
            loc = pos_in_elig[cids]
            q0_c, q1_c = q0_all32[loc], q1_all32[loc]
            if _rms(q1_c) > _rms(q0_c) + _float32_floor(cur64):
                ex = q1_c ** 2 - q0_c ** 2
                pos = np.flatnonzero(ex > 0.0)
                if len(pos):
                    top = pos[np.argsort(-ex[pos])[:max(4, min(64, int(np.ceil(0.15 * len(pos)))))]]
                    bad_q[cids[top]] = True
        active_moving = (~locked_mask) & (np.linalg.norm(delta * atten[:, None], axis=1) > 0.0)
        stuck_q = (bad_q & (~active_moving)).astype(np.float64)
        if stuck_q.any():
            bad_q[(tap_adj @ stuck_q) > 0.0] = True
        bad_q &= active_moving
        if not bad_q.any():
            break
        q_damped = True
        atten[bad_q] *= 0.35
        bad_ring = (tap_adj @ bad_q.astype(np.float64)) > 0.0
        damp_mask = bad_q | (bad_ring & (~locked_mask))
        avg_att = tap_avg @ atten
        atten[damp_mask] = np.minimum(atten[damp_mask], 0.5 * atten[damp_mask] + 0.5 * avg_att[damp_mask])
        atten[atten < 1e-5] = 0.0
    if q_damped:
        iters_used += _run_step_b(24, locked_mask)

    # Check non-incident triangle separation; rollback any inconclusive face vertices cleanly
    # and re-run Step B so newly frozen vertices cannot leave sliver dihedral/cotangent cliffs.
    frozen_contact_mask = locked_mask.copy()
    final_pts = pts + delta * atten[:, None]
    final_pts[frozen_contact_mask] = pts[frozen_contact_mask]
    sep_history = []
    contact_frozen = set()
    for step in range(5):
        check_cancel()
        cand_mesh = trimesh.Trimesh(final_pts, faces, process=False)
        guard = separation_guard(source, cand_mesh, check_cancel=check_cancel, include_pairs=True, swept_axes=True)
        sep_history.append({k: v for k, v in guard.items() if k != 'inconclusive_face_pairs'})
        if guard['passed']:
            break
        if step == 4:
            final_pts = pts.copy()
            break
        bad_faces = np.asarray(guard['inconclusive_face_pairs'], dtype=np.int64).ravel()
        verts = np.unique(faces[bad_faces])
        moving = np.linalg.norm(final_pts[verts] - pts[verts], axis=1) > 0.0
        verts = verts[moving]
        if not len(verts):
            break
        contact_frozen.update(verts.tolist())
        frozen_contact_mask[verts] = True
        atten[verts] = 0.0
        new_lock = np.zeros(n_verts, dtype=bool)
        new_lock[verts] = True
        sliv_f_touch = quality['sliver_faces'] & new_lock[faces].any(axis=1)
        if sliv_f_touch.any():
            sliv_nbs = np.unique(faces[sliv_f_touch])
            sliv_nbs = sliv_nbs[~frozen_contact_mask[sliv_nbs]]
            if len(sliv_nbs):
                contact_frozen.update(sliv_nbs.tolist())
                frozen_contact_mask[sliv_nbs] = True
                atten[sliv_nbs] = 0.0
        ring_cf = ((tap_adj @ frozen_contact_mask.astype(np.float64)) > 0.0) & (~frozen_contact_mask)
        avg_att = tap_avg @ atten
        atten[ring_cf] = np.minimum(atten[ring_cf], 0.5 * atten[ring_cf] + 0.5 * avg_att[ring_cf])
        atten[atten < 1e-5] = 0.0

        candidate_pts = pts + delta * atten[:, None]
        candidate_pts[frozen_contact_mask] = pts[frozen_contact_mask]
        constrained, orient = organic_v3.constrain_orientation(source, candidate_pts, 12, check_cancel=check_cancel)
        if not orient['passed']:
            final_pts = pts.copy()
            break
        # Sync any orientation-backtracked scale into `atten` then re-polish dihedral & coherence.
        cand_norm = np.linalg.norm(delta, axis=1)
        nz = (~frozen_contact_mask) & (cand_norm > 0.0)
        new_norm = np.linalg.norm(constrained - pts, axis=1)
        atten[nz] = np.minimum(atten[nz], new_norm[nz] / np.maximum(cand_norm[nz], 1e-30))
        atten[atten < 1e-5] = 0.0
        iters_used += _run_step_b(32, frozen_contact_mask)
        final_pts = pts + delta * atten[:, None]
        final_pts[frozen_contact_mask] = pts[frozen_contact_mask]
    final_pts[locked_mask] = pts[locked_mask]

    # Full-mesh final audit telemetry (Float64 & Float32).
    final_mesh64 = trimesh.Trimesh(final_pts, faces, process=False)
    final_pts32 = final_pts.astype(np.float32).astype(np.float64)
    final_mesh32 = trimesh.Trimesh(final_pts32, faces, process=False)
    orient64 = organic_v3.orientation_path(source, final_mesh64)
    orient32 = organic_v3.orientation_path(src32, final_mesh32)
    full_d0_32 = _edge_dihedrals_from_faces(pts32, adj_faces, faces)
    full_d1_32 = _edge_dihedrals_from_faces(final_pts32, adj_faces, faces)
    dihedral_f32 = _dihedral_stats(np.abs(full_d1_32 - full_d0_32), adj_edges, cohort_map, n_verts)
    full_d0_64 = _edge_dihedrals_from_faces(pts, adj_faces, faces)
    full_d1_64 = _edge_dihedrals_from_faces(final_pts, adj_faces, faces)
    dihedral_f64 = _dihedral_stats(np.abs(full_d1_64 - full_d0_64), adj_edges, cohort_map, n_verts)

    cot_end_32, nr_end_32, nrs_end_32, ul_end_32 = _submesh_coherence(final_pts32, sub_faces, src_n32, avg_mat, n_verts)
    f32_floor = _float32_floor(final_pts)
    coherence_ok = True
    for cname in ('core', 'collar', 'eligible'):
        cids = cohort_map[cname]
        if not len(cids):
            continue
        if _rms(cot_end_32[cids]) > _rms(cot0_32[cids]) + f32_floor:
            coherence_ok = False
        if _rms(nrs_end_32[cids]) > _rms(nrs0_32[cids]) + f32_floor:
            coherence_ok = False
        if _rms(ul_end_32[cids]) > _rms(ul0_32[cids]) + f32_floor:
            coherence_ok = False
        if cname in ('collar', 'eligible') and _rms(nr_end_32[cids]) > _rms(nr0_32[cids]) + f32_floor:
            coherence_ok = False
        if cname == 'core' and np.any(np.linalg.norm(final_pts - pts, axis=1) > 0.0):
            if _rms(nr_end_32[cids]) > _rms(nr0_32[cids]) - f32_floor:
                coherence_ok = False

    disp = np.linalg.norm(final_pts - pts, axis=1)
    receipt = {
        'passed': bool(
            orient64['passed']
            and orient32['passed']
            and (not sep_history or sep_history[-1]['passed'])
            and np.array_equal(final_pts[locked_mask], pts[locked_mask])
            and (max_core_p95_deg is None or dihedral_f32['core']['p95'] <= max_core_p95_deg)
            and dihedral_f32['core']['max'] <= 10.0
            and dihedral_f32['collar']['max'] <= 10.0
            and dihedral_f32['eligible']['max'] <= 10.0
        ),
        'coherence_fast_passed': bool(coherence_ok),
        'moved_vertices': int(np.count_nonzero(disp > 0.0)),
        'maximum_displacement': float(disp.max()),
        'locked_max_displacement': float(disp[locked_mask].max()) if locked_mask.any() else 0.0,
        'float32_roundtrip_floor': f32_floor,
        'sliver_faces': quality['sliver_face_count'],
        'sliver_vertices': quality['sliver_vertex_count'],
        'harmonized_sliver_vertices': harmonized_count,
        'damping_iterations': iters_used,
        'damped_vertices': int(np.count_nonzero(atten < 0.999999)),
        'contact_frozen_vertices': sorted(contact_frozen),
        'dihedral_float32': dihedral_f32,
        'dihedral_float64': dihedral_f64,
        'orientation_canonical': orient64,
        'orientation_float32': orient32,
        'separation_checks': sep_history,
        'host_ram_reserve_bytes': HOST_RAM_RESERVE_BYTES,
    }
    return final_pts, receipt


def _recompute_detail_fields(
    source: trimesh.Trimesh,
    base_mesh: trimesh.Trimesh,
    rest_doc: dict,
    weights: np.ndarray,
) -> list[dict[str, Any]]:
    stored = []
    pts_src = np.asarray(source.vertices, dtype=np.float64)
    pts_base = np.asarray(base_mesh.vertices, dtype=np.float64)
    for patch in sorted(rest_doc['patches'], key=lambda p: p['id']):
        members = np.asarray(patch['mapping']['vertex_ids'], dtype=np.int64)
        active = weights[members] > 0.0
        d = np.zeros((len(members), 3), dtype=np.float64)
        d[active] = (pts_base[members[active]] - pts_src[members[active]]) / weights[members[active], None]
        stored.append({
            'id': patch['id'],
            'delta': d.tolist(),
            'delta_sha256': prior.array_hash(d),
        })
    return stored


def propose_sliver_safe_baseline(
    source: trimesh.Trimesh,
    bundle: intent.IntentBundle,
    binding: dict,
    annotations: dict,
    rest: dict,
    rest_parent_mesh: trimesh.Trimesh,
    layout: dict | None,
    pp: dict,
    edit_profile: dict | None = None,
    *,
    clearance_profile: dict | None = None,
    check_cancel=lambda: None,
) -> tuple[trimesh.Trimesh, dict[str, Any], dict[str, Any]]:
    """Candidate (a): Sliver-safe Stage5k-R baseline from Stage5h/5k rest-parent.

    Regularizes Stage5h/5k rest-parent vertices against source slivers while
    enforcing exact zero-weight locks, Stage5k coherence/dihedral tolerances,
    and exact path clearance. Returns `(baseline_mesh, parent_atlas, receipt)`.

    Note on `edited_detail_v3.Session` compatibility: unmodified
    `detail_atlas_v3.restore` (line 232) asserts exact equality against
    `organic_v3.propose`, so `SliverSafeEditSession` in this module replays
    `detail_atlas_v3.author` + `regularize_sliver_displacements` deterministically
    for `synchronized_edit_v3.qualify` over `identity`, `translate`, `rotate`, `handle`.
    """
    check_cancel()
    intent.validate(bundle, source, binding)
    organic_v3.validate_annotation(annotations, source)
    organic_v3._policy(pp)
    rest_doc = rest['rest'] if rest.get('schema') == parent_api.SCHEMA else rest
    parent_api.validate_rest(rest_doc, source, bundle, binding, check_cancel=check_cancel)
    if edit_profile is not None:
        edit.validate_profile(edit_profile)
    eff_clearance = _DEFAULT_CLEARANCE_PROFILE if clearance_profile is None else clearance_profile
    path.validate_profile(eff_clearance)

    pts_src, faces = _validate_mesh(source)
    pts_parent, parent_faces = _validate_mesh(rest_parent_mesh)
    if pts_parent.shape != pts_src.shape or not np.array_equal(parent_faces, faces):
        raise ValueError('Rest parent mesh topology/shape differs from source')

    if layout is None:
        layout = organic_v3.plan(source, bundle, binding, annotations, pp, check_cancel=check_cancel)
    weights = np.asarray(layout['weights'], dtype=np.float64)
    cohorts = {
        'core': np.asarray(layout['core'], dtype=np.int64),
        'collar': np.asarray(layout['collar'], dtype=np.int64),
        'eligible': np.flatnonzero(weights > 0.0),
    }

    safe_pts, reg_receipt = regularize_sliver_displacements(
        source,
        pts_parent,
        weights,
        cohorts=cohorts,
        max_dihedral_deg=6.0,
        check_cancel=check_cancel,
    )
    baseline_mesh = trimesh.Trimesh(safe_pts, faces.copy(), process=False)
    clearance = path.both(source, baseline_mesh, eff_clearance, check_cancel=check_cancel)
    if not clearance['passed']:
        # Conservative source preservation if exact path clearance cannot certify.
        safe_pts = pts_src.copy()
        baseline_mesh = trimesh.Trimesh(safe_pts, faces.copy(), process=False)
        clearance = path.both(source, baseline_mesh, eff_clearance, check_cancel=check_cancel)

    stored_fields = _recompute_detail_fields(source, baseline_mesh, rest_doc, weights)
    base_receipt = (
        deepcopy(rest['detail_receipt'])
        if rest.get('schema') == parent_api.SCHEMA and 'detail_receipt' in rest
        else {
            'schema': SCHEMA_CANDIDATE_A,
            'version': 1,
            'source_sha256': binding['geometry_sha256'],
            'candidate_sha256': geometry_hash(baseline_mesh.vertices, baseline_mesh.faces),
        }
    )
    parent_atlas = {
        'schema': parent_api.SCHEMA,
        'version': 1,
        'rest': deepcopy(rest_doc),
        'detail_receipt': base_receipt,
        'detail_fields': stored_fields,
        'result_sha256': geometry_hash(baseline_mesh.vertices, baseline_mesh.faces),
        'segment_fraction': 1.0,
    }
    parent_api.validate(parent_atlas, source, bundle, binding, check_cancel=check_cancel)

    disp = np.linalg.norm(safe_pts - pts_src, axis=1)
    receipt = {
        'schema': SCHEMA_CANDIDATE_A,
        'version': 1,
        'choice': 'proposal' if np.any(disp > 0.0) and reg_receipt['passed'] and clearance['passed'] else 'preserve',
        'accepted': False,
        'product_approved': False,
        'source_sha256': binding['geometry_sha256'],
        'rest_parent_sha256': geometry_hash(pts_parent, faces),
        'candidate_sha256': parent_atlas['result_sha256'],
        'graph_sha256': digest(bundle.graph),
        'annotation_sha256': digest(annotations),
        'regularization': reg_receipt,
        'clearance': {
            'passed': clearance['passed'],
            'proofs': clearance['proofs'],
        },
        'maximum_movement': float(disp.max()),
        'rms_movement_core': _rms(disp[cohorts['core']]) if len(cohorts['core']) else 0.0,
        'edited_detail_v3_direct_session_compatible': False,
        'edited_detail_v3_direct_session_note': (
            'detail_atlas_v3.restore asserts exact equality with unmodified organic_v3.propose; '
            'use SliverSafeEditSession for deterministic sliver-safe parent replay with synchronized_edit_v3.qualify'
        ),
        'sliver_safe_session_compatible': True,
        'host_ram_reserve_bytes': HOST_RAM_RESERVE_BYTES,
    }
    return baseline_mesh, parent_atlas, receipt


class SliverSafeEditSession:
    """Bounded edit session for Candidate (a) sliver-safe parent replay.

    Preserves all edited_detail_v3.Session token/hash/tamper invariants,
    native evaluator verification, corotational detail transport, explicit
    `.close()`, and `synchronized_edit_v3.qualify` compatibility without
    modifying `detail_atlas_v3.py` or `edited_detail_v3.py`.
    """

    def __init__(
        self,
        parent: dict,
        source: trimesh.Trimesh,
        bundle: intent.IntentBundle,
        binding: dict,
        profile: dict,
        output_dir: str | Path,
        *,
        check_cancel=lambda: None,
    ) -> None:
        edit.validate_profile(profile)
        self.closed = False
        self._source = source
        self._bundle = bundle
        self._binding = binding
        self._parent = deepcopy(parent)
        self._profile = deepcopy(profile)
        self._charts: dict[str, dict[str, Any]] = {}
        self._audits: dict[str, dict] | None = None
        self.root = Path(output_dir)
        self.root.mkdir(parents=True, exist_ok=False)
        self.parent_sha256 = digest(parent)
        self._source_sha = geometry_hash(source.vertices, source.faces)
        self._graph_sha = digest(bundle.graph)
        self._binding_sha = digest(binding)
        self._profile_sha = digest(profile)
        self._native_sha = edit.file_hash(edit.NATIVE)
        try:
            parent_api.validate(self._parent, source, bundle, binding, check_cancel=check_cancel)
            rest_doc = self._parent['rest']
            _, rest_mesh, self.parent_replay = parent_api.author(
                rest_doc,
                source,
                bundle,
                binding,
                self.root / 'parent-replay',
                check_cancel=check_cancel,
            )
            self._layout, self._ids = parent_api.base._permissions(
                source,
                bundle,
                binding,
                rest_doc['annotation'],
                rest_doc['permission_profile'],
                check_cancel,
            )
            cohorts = {
                'core': np.asarray(self._layout['core'], dtype=np.int64),
                'collar': np.asarray(self._layout['collar'], dtype=np.int64),
                'eligible': np.asarray(self._ids, dtype=np.int64),
            }
            safe_pts, reg_receipt = regularize_sliver_displacements(
                source,
                np.asarray(rest_mesh.vertices, dtype=np.float64),
                np.asarray(self._layout['weights'], dtype=np.float64),
                cohorts=cohorts,
                max_dihedral_deg=6.0,
                check_cancel=check_cancel,
            )
            self._base_mesh = trimesh.Trimesh(safe_pts, source.faces.copy(), process=False)
            self.sliver_regularization = reg_receipt
            intent._require(
                geometry_hash(self._base_mesh.vertices, self._base_mesh.faces) == self._parent['result_sha256'],
                'stale or unauthorized sliver-safe parent replay',
            )
            expected_fields = _recompute_detail_fields(
                source,
                self._base_mesh,
                rest_doc,
                np.asarray(self._layout['weights'], dtype=np.float64),
            )
            intent._require(
                sorted(self._parent['detail_fields'], key=lambda r: r['id']) == expected_fields,
                'authored sliver-safe detail differs from parent replay',
            )
            for p in sorted(rest_doc['patches'], key=lambda row: row['id']):
                check_cancel()
                members = np.asarray(p['mapping']['vertex_ids'], int)
                basis_path = self.root / 'parent-replay/rest-replay' / p['id'] / 'native/basis.bin'
                data = edit.native_data(basis_path, len(p['surface']['points']), len(members))
                intent._require(
                    prior.array_hash(data['positions']) == p['native_samples_sha256'],
                    'cached native parent samples mismatch',
                )
                self._charts[p['id']] = {
                    'patch': p,
                    'members': members,
                    'data': data,
                    'data_sha': edit._data_hash(data),
                    'path': basis_path,
                    'file_sha': edit.file_hash(basis_path),
                }
            self._verify(check_cancel)
        except BaseException:
            self.close()
            raise

    def __enter__(self):
        intent._require(not self.closed, 'edit Session is closed')
        return self

    def __exit__(self, *_):
        self.close()

    def close(self) -> None:
        self.closed = True
        self._charts.clear()
        self._base_mesh = None
        self._audits = None
        self._parent = None
        self._source = None
        self._bundle = None
        self._binding = None
        self._layout = None
        self._ids = None

    @property
    def base_mesh(self) -> trimesh.Trimesh:
        self._verify(lambda: None)
        return self._base_mesh.copy()

    def _verify(self, check_cancel) -> None:
        intent._require(not self.closed, 'edit Session is closed')
        check_cancel()
        intent._require(
            geometry_hash(self._source.vertices, self._source.faces) == self._source_sha
            and digest(self._bundle.graph) == self._graph_sha
            and digest(self._binding) == self._binding_sha,
            'stale edit Session source/graph/binding',
        )
        intent._require(
            digest(self._parent) == self.parent_sha256
            and digest(self._profile) == self._profile_sha
            and geometry_hash(self._base_mesh.vertices, self._base_mesh.faces) == self._parent['result_sha256'],
            'stale edit Session parent/profile',
        )
        intent._require(edit.file_hash(edit.NATIVE) == self._native_sha, 'stale edit Session native evaluator')
        for row in self._charts.values():
            intent._require(
                edit._data_hash(row['data']) == row['data_sha']
                and edit.file_hash(row['path']) == row['file_sha'],
                'corrupt edit Session native cache',
            )

    def _tokens(self, parent_sha: str, revision: int) -> None:
        intent._hash(parent_sha)
        intent._require(
            parent_sha == self.parent_sha256 and type(revision) is int and revision == 0,
            'stale edit parent/revision token',
        )

    def _evaluate(self, operation: dict, root: Path, check_cancel):
        self._verify(check_cancel)
        edit.validate_operation(operation, self._parent, self._profile)
        source = self._source
        extent = float(max(source.extents))
        weights = self._layout['weights']
        total_fields = []
        edit_fields = []
        charts = []
        any_changed = False
        for name, row in self._charts.items():
            check_cancel()
            p = row['patch']
            members = row['members']
            rest = row['data']
            doc, maximum, changed = edit.edited_cage(p, operation, extent, self._profile)
            folder = root / 'charts' / name
            if changed:
                subdivision.build_basis(doc, p['mapping']['locations'], work_dir=folder, check_cancel=check_cancel)
                data = edit.native_data(folder / 'basis.bin', len(doc['points']), len(members))
                transform, domain = edit.frames(rest, data, extent, self._profile)
                any_changed = True
            else:
                folder.mkdir(parents=True, exist_ok=False)
                shutil.copyfile(row['path'], folder / 'basis.bin')
                data = rest
                transform = np.broadcast_to(np.eye(3), (len(members), 3, 3))
                domain = {
                    'maximum_tangent_stretch_deviation': 0.0,
                    'maximum_frame_rotation_radians': 0.0,
                    'minimum_area_extent_squared_fraction': None,
                }
            fine = np.zeros((len(members), 3))
            positive = weights[members] > 0
            fine[positive] = (
                self._base_mesh.vertices[members[positive]] - source.vertices[members[positive]]
            ) / weights[members[positive], None]
            delta = np.zeros_like(fine)
            if changed:
                detail = source.vertices[members] - rest['positions'] + fine
                delta = data['positions'] - rest['positions'] + np.einsum('nij,nj->ni', transform - np.eye(3), detail)
            local_weights = np.asarray(p['weights'])
            total_fields.append((name, members, local_weights, source.vertices[members] + fine + delta))
            edit_fields.append((name, members, local_weights, source.vertices[members] + delta))
            receipt = {
                'rest_native_sha256': row['data_sha'],
                'edited_native_sha256': edit._data_hash(data),
                'transport_sha256': prior.array_hash(transform),
                'maximum_control_displacement_extent_fraction': maximum,
                'changed': changed,
                **domain,
            }
            charts.append({'id': name, 'surface': doc, 'receipt': receipt})

        _, _, raw_report = segment.blend(
            source,
            self._layout,
            self._ids,
            total_fields,
            self._parent['rest']['profile'],
            self._parent['rest']['authoring_profile'],
            check_cancel=check_cancel,
        )
        edit_mesh, _ = atlas._blend(
            source,
            self._layout,
            self._ids,
            edit_fields,
            self._parent['rest']['profile'],
        )
        points = self._base_mesh.vertices.copy()
        if any_changed:
            points += edit_mesh.vertices - source.vertices
        actual = edit.anchored_limits(
            source,
            self._base_mesh,
            points,
            self._layout,
            total_fields,
            self._parent['rest']['profile'],
        )
        report = deepcopy(raw_report)
        report.update(actual)
        report['raw_total_passed'] = raw_report['passed']
        report.update(
            parent_anchor=True,
            parent_verified_once_per_session=True,
            host_ram_reserve_bytes=HOST_RAM_RESERVE_BYTES,
            rest_exact=bool(np.array_equal(points, self._base_mesh.vertices)),
        )
        intent._require(
            raw_report['passed'] and raw_report['segment_fraction'] == 1.0 and actual['passed'],
            'bounded edit coverage/overlap/seam/movement failed or requires damping',
        )
        intent._require(
            operation['kind'] == 'identity'
            or (any_changed and actual['visible_edit_extent_fraction'] >= self._profile['minimum_visible_edit_extent_fraction']),
            'bounded cage edit has no representable mapped effect',
        )
        self._verify(check_cancel)
        return charts, trimesh.Trimesh(points, source.faces.copy(), process=False), report

    def author(self, operation: dict, output_dir: str | Path, *, expected_parent_sha256: str, expected_revision: int, check_cancel=lambda: None):
        self._tokens(expected_parent_sha256, expected_revision)
        root = Path(output_dir)
        root.mkdir(parents=True, exist_ok=False)
        charts, result, report = self._evaluate(operation, root, check_cancel)
        value = {
            'schema': edit.SCHEMA,
            'version': 1,
            'parent': deepcopy(self._parent),
            'parent_sha256': self.parent_sha256,
            'parent_revision': 0,
            'revision': 1,
            'profile': deepcopy(self._profile),
            'native_sha256': self._native_sha,
            'operation': deepcopy(operation),
            'charts': charts,
            'result_sha256': geometry_hash(result.vertices, result.faces),
        }
        intent._atomic(root / 'attempt.json', intent._json({'accepted': False, 'representation': value, 'report': report}, edit.MAX_BYTES))
        return value, result, report

    def validate(self, value: dict, *, expected_parent_sha256: str, expected_revision: int, check_cancel=lambda: None) -> None:
        self._verify(check_cancel)
        self._tokens(expected_parent_sha256, expected_revision)
        intent._json(value, edit.MAX_BYTES)
        intent._keys(value, 'schema version parent parent_sha256 parent_revision revision profile native_sha256 operation charts result_sha256')
        intent._require(value['schema'] == edit.SCHEMA and type(value['version']) is int and value['version'] == 1, 'unsupported bounded edited detail version')
        intent._require(value['parent_sha256'] == self.parent_sha256 and digest(value['parent']) == self.parent_sha256, 'stale bounded edit parent')
        intent._require(type(value['parent_revision']) is int and value['parent_revision'] == 0 and type(value['revision']) is int and value['revision'] == 1, 'stale bounded edit revision')
        intent._require(value['profile'] == self._profile and value['native_sha256'] == self._native_sha, 'stale bounded edit profile/evaluator')
        edit.validate_operation(value['operation'], self._parent, self._profile)
        intent._hash(value['result_sha256'])
        intent._require(type(value['charts']) is list and len(value['charts']) == len(self._charts), 'incomplete bounded edit charts')
        ids = []
        for row in value['charts']:
            intent._keys(row, 'id surface receipt')
            ids.append(row['id'])
            subdivision.validate(row['surface'])
            intent._require(type(row['receipt']) is dict, 'invalid bounded edit receipt')
        intent._require(len(set(ids)) == len(ids) and set(ids) == set(self._charts), 'unknown or duplicate bounded edit chart')

    def restore(self, value: dict, output_dir: str | Path, *, expected_parent_sha256: str, expected_revision: int, check_cancel=lambda: None):
        self.validate(value, expected_parent_sha256=expected_parent_sha256, expected_revision=expected_revision, check_cancel=check_cancel)
        root = Path(output_dir)
        root.mkdir(parents=True, exist_ok=False)
        charts, result, report = self._evaluate(value['operation'], root, check_cancel)
        intent._require(sorted(value['charts'], key=lambda r: r['id']) == charts, 'bounded edit cage/transport replay mismatch')
        intent._require(geometry_hash(result.vertices, result.faces) == value['result_sha256'], 'bounded edited detail result hash mismatch')
        return result, report

    def save(self, path_out: str | Path, value: dict, *, expected_parent_sha256: str, expected_revision: int, check_cancel=lambda: None) -> None:
        self.validate(value, expected_parent_sha256=expected_parent_sha256, expected_revision=expected_revision, check_cancel=check_cancel)
        check_cancel()
        p = Path(path_out)
        intent._require(not p.exists(), 'bounded edit output already exists')
        intent._atomic(p, intent._json(value, edit.MAX_BYTES))

    def load(self, path_in: str | Path, *, expected_parent_sha256: str, expected_revision: int, check_cancel=lambda: None) -> dict:
        p = Path(path_in)
        intent._require(p.stat().st_size <= edit.MAX_BYTES, 'bounded edit exceeds format limit')
        value = intent._parse(p.read_bytes(), edit.MAX_BYTES)
        self.validate(value, expected_parent_sha256=expected_parent_sha256, expected_revision=expected_revision, check_cancel=check_cancel)
        return value

    def source_audits(self, *, check_cancel=lambda: None) -> dict:
        from .validity_v2 import audit_mesh

        self._verify(check_cancel)
        if self._audits is None:
            source32 = _float32_mesh(self._source.vertices, self._source.faces)
            self._audits = {
                'source': audit_mesh(self._source, self.root / 'source-audit', check_cancel=check_cancel),
                'source_float32': audit_mesh(source32, self.root / 'source-float32-audit', check_cancel=check_cancel),
            }
        self._verify(check_cancel)
        return deepcopy(self._audits)


def _validate_ref_confidence(ref_confidence: dict, source: trimesh.Trimesh, binding: dict) -> dict[str, np.ndarray]:
    """Validate `genie.reference-confidence-v3` bundle against immutable source mesh."""
    from .reference_confidence_v3 import validate_confidence_bundle

    if not isinstance(ref_confidence, dict):
        raise ValueError('Reference confidence must be a dict')
    src_sha = geometry_hash(source.vertices, source.faces)
    if src_sha != binding.get('geometry_sha256'):
        raise ValueError('Stale or mismatched binding geometry_sha256')
    validate_confidence_bundle(ref_confidence, source)

    n_verts = len(source.vertices)
    channels: dict[str, np.ndarray] = {}
    for name in _REF_CHANNELS:
        arr = np.asarray(ref_confidence.get(name), dtype=np.float64)
        if arr.shape != (n_verts,) or not np.isfinite(arr).all():
            raise ValueError(f'Invalid confidence channel shape/finiteness: {name}')
        channels[name] = arr
    return channels


def _extract_redraw_params(profile: dict) -> tuple[dict, dict[str, Any]]:
    """Build valid organic_v3 planning profile and extract redraw hyperparameters."""
    if not isinstance(profile, dict):
        raise ValueError('Redraw profile must be a dict')
    sel = profile.get('selection') if isinstance(profile.get('selection'), dict) else {}
    params = profile.get('parameters') if isinstance(profile.get('parameters'), dict) else {}

    max_move = float(profile.get('maximum_movement_extent_fraction', params.get('maximum_movement_extent_fraction', sel.get('maximum_movement_extent_fraction', 0.008))))
    max_dihedral = float(profile.get('target_max_dihedral_delta_degrees', params.get('target_max_dihedral_delta_degrees', 6.0)))
    erosion = float(profile.get('erosion_edge_lengths', sel.get('erosion_edge_lengths', 1.0)))
    collar = float(profile.get('collar_edge_lengths', sel.get('collar_edge_lengths', 3.0)))
    min_core = int(profile.get('minimum_core', sel.get('minimum_core', 64)))
    if not np.isfinite(max_move) or not 1e-12 <= max_move <= 0.1:
        raise ValueError('Invalid maximum_movement_extent_fraction in redraw profile')
    if not np.isfinite(max_dihedral) or not 0.5 <= max_dihedral <= 10.0:
        raise ValueError('Invalid target_max_dihedral_delta_degrees in redraw profile')

    plan_profile = {
        'schema': 'genie.organic-experiment-profile',
        'version': 1,
        'selection': {
            'iterations': int(sel.get('iterations', 8)),
            'lambda': float(sel.get('lambda', 0.5)),
            'mu': float(sel.get('mu', -0.53)),
            'erosion_edge_lengths': erosion,
            'collar_edge_lengths': collar,
            'minimum_core': min_core,
            'maximum_movement_extent_fraction': max_move,
        },
    }
    organic_v3._policy(plan_profile)
    cfg = {
        'maximum_movement_extent_fraction': max_move,
        'target_max_dihedral_delta_degrees': max_dihedral,
        'minimum_core': min_core,
        'bilateral_outer_iters': int(profile.get('bilateral_outer_iters', 3)),
        'bilateral_inner_iters': int(profile.get('bilateral_inner_iters', 5)),
        'reference_edge_sigma': float(profile.get('reference_edge_sigma', 0.30)),
        'base_length_scale': float(profile.get('base_length_scale', 0.70)),
        'detail_boost_gain': float(profile.get('detail_boost_gain', 0.35)),
    }
    return plan_profile, cfg


def _guided_bilateral_face_normals(
    pts: np.ndarray,
    faces: np.ndarray,
    f_work: np.ndarray,
    area: np.ndarray,
    q_f: np.ndarray,
    fn: np.ndarray,
    smooth_conf: np.ndarray,
    detail_boost: np.ndarray,
    med_e: float,
    cfg: dict[str, Any],
    check_cancel,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Stage 1: Quality-weighted guided bilateral face normal filtering."""
    n_verts = len(pts)
    centroids = (pts[faces[:, 0]] + pts[faces[:, 1]] + pts[faces[:, 2]]) / 3.0
    local_f = faces[f_work]
    vf = coo_matrix(
        (np.ones(len(local_f) * 3, dtype=np.float64), (local_f.ravel(), np.repeat(np.arange(len(f_work)), 3))),
        shape=(n_verts, len(f_work)),
    ).tocsr()
    ff = (vf.T @ vf).tocoo()
    keep = ff.row != ff.col
    fi_a = f_work[ff.row[keep]]
    fi_b = f_work[ff.col[keep]]

    sigma_s = max(2.5 * med_e, 1e-12)
    dist_c = np.linalg.norm(centroids[fi_a] - centroids[fi_b], axis=1)
    w_s = np.exp(-0.5 * (dist_c / sigma_s) ** 2)

    b_face = detail_boost[faces].mean(axis=1)
    s_face = smooth_conf[faces].mean(axis=1)
    b_pair = np.maximum(b_face[fi_a], b_face[fi_b])
    s_pair = np.minimum(s_face[fi_a], s_face[fi_b])
    w_ref_stop = np.exp(-((b_pair / cfg['reference_edge_sigma']) ** 2))
    w_base_pair = area[fi_b] * np.maximum(q_f[fi_b], 0.02) * w_s * w_ref_stop
    w_guid = coo_matrix((w_base_pair, (ff.row[keep], ff.col[keep])), shape=(len(f_work), len(f_work))).tocsr()
    self_w = area[f_work] * np.maximum(q_f[f_work], 0.02)

    n_cur = fn.copy()
    alpha_f = np.clip(0.25 + 0.75 * s_face[f_work], 0.0, 1.0) * (1.0 - 0.75 * b_face[f_work])
    sigma_r_pair = 0.25 + 0.75 * s_pair * (1.0 - b_pair)

    for _ in range(cfg['bilateral_outer_iters']):
        check_cancel()
        g_raw = w_guid @ n_cur[f_work] + self_w[:, None] * n_cur[f_work]
        g_norm = g_raw / np.maximum(np.linalg.norm(g_raw, axis=1, keepdims=True), 1e-30)
        g_all = n_cur.copy()
        g_all[f_work] = g_norm
        w_r = np.exp(-0.5 * (np.linalg.norm(g_all[fi_a] - g_all[fi_b], axis=1) / sigma_r_pair) ** 2)
        w_bil = coo_matrix((w_base_pair * w_r, (ff.row[keep], ff.col[keep])), shape=(len(f_work), len(f_work))).tocsr()
        for _ in range(cfg['bilateral_inner_iters']):
            check_cancel()
            upd = w_bil @ n_cur[f_work] + self_w[:, None] * n_cur[f_work]
            upd /= np.maximum(np.linalg.norm(upd, axis=1, keepdims=True), 1e-30)
            n_blend = (1.0 - alpha_f[:, None]) * n_cur[f_work] + alpha_f[:, None] * upd
            n_blend /= np.maximum(np.linalg.norm(n_blend, axis=1, keepdims=True), 1e-30)
            n_cur[f_work] = n_blend

    return n_cur, s_face, b_face


def _sobolev_nehab_solve(
    pts: np.ndarray,
    faces: np.ndarray,
    edges: np.ndarray,
    f_work: np.ndarray,
    f_active_mask: np.ndarray,
    weights: np.ndarray,
    area: np.ndarray,
    q_f: np.ndarray,
    sliver_f: np.ndarray,
    n_cur: np.ndarray,
    s_face: np.ndarray,
    b_face: np.ndarray,
    smooth_conf: np.ndarray,
    detail_boost: np.ndarray,
    med_e: float,
    cfg: dict[str, Any],
    check_cancel,
) -> np.ndarray:
    """Stage 2: Implicit cotangent-Sobolev base + Nehab normal integration with detail boost."""
    check_cancel()
    n_verts = len(pts)
    elig_ids = np.flatnonzero(weights > 0.0)
    n_act = len(elig_ids)
    f_sub = faces[f_work]
    _, ma_sub = _cotangent_laplacian_per_vertex(pts, f_sub, n_verts)

    p0s, p1s, p2s = pts[f_sub[:, 0]], pts[f_sub[:, 1]], pts[f_sub[:, 2]]
    dbl_s = np.maximum(np.linalg.norm(np.cross(p1s - p0s, p2s - p0s), axis=1), 1e-30)
    c0s = np.clip(np.einsum('ij,ij->i', p1s - p0s, p2s - p0s) / dbl_s, 0.0, 20.0)
    c1s = np.clip(np.einsum('ij,ij->i', p2s - p1s, p0s - p1s) / dbl_s, 0.0, 20.0)
    c2s = np.clip(np.einsum('ij,ij->i', p0s - p2s, p1s - p2s) / dbl_s, 0.0, 20.0)

    def _estop(u: np.ndarray, v: np.ndarray) -> np.ndarray:
        return np.exp(-((np.maximum(detail_boost[u], detail_boost[v]) / cfg['reference_edge_sigma']) ** 2))

    rows_c, cols_c, vals_c = [], [], []
    for va, vb, cw in ((f_sub[:, 1], f_sub[:, 2], c0s), (f_sub[:, 2], f_sub[:, 0], c1s), (f_sub[:, 0], f_sub[:, 1], c2s)):
        we = 0.5 * cw * _estop(va, vb)
        rows_c.extend([va, vb, va, vb])
        cols_c.extend([va, vb, vb, va])
        vals_c.extend([we, we, -we, -we])
    l_cot_sub = coo_matrix(
        (np.concatenate(vals_c), (np.concatenate(rows_c), np.concatenate(cols_c))),
        shape=(n_verts, n_verts),
    ).tocsr()

    dt_base = (
        (cfg['base_length_scale'] * med_e) ** 2
        * (0.05 + 0.95 * smooth_conf[elig_ids])
        * (weights[elig_ids] ** 2)
        * (1.0 - 0.85 * detail_boost[elig_ids])
    )
    a_base = diags(np.maximum(ma_sub[elig_ids], 1e-12) / np.maximum(dt_base, 1e-16)) + l_cot_sub[elig_ids][:, elig_ids]
    d_base = spsolve(a_base.tocsc(), -(l_cot_sub[elig_ids] @ pts))
    x_base = pts.copy()
    x_base[elig_ids] += d_base

    # Target normals: blend smooth base normals with edge-stopped bilateral normals + detail boost.
    p0b, p1b, p2b = x_base[faces[:, 0]], x_base[faces[:, 1]], x_base[faces[:, 2]]
    fn_base = np.cross(p1b - p0b, p2b - p0b)
    fn_base /= np.maximum(np.linalg.norm(fn_base, axis=1, keepdims=True), 1e-30)

    # Reference detail boost along crisp edges accentuates bilateral normal contrast over smooth base.
    n_boosted = n_cur + (cfg['detail_boost_gain'] * b_face[:, None]) * (n_cur - fn_base)
    n_boosted /= np.maximum(np.linalg.norm(n_boosted, axis=1, keepdims=True), 1e-30)
    b_blend = np.clip(0.35 + 0.65 * b_face, 0.0, 1.0)
    n_target_all = (1.0 - b_blend[:, None]) * fn_base + b_blend[:, None] * n_boosted
    n_target_all /= np.maximum(np.linalg.norm(n_target_all, axis=1, keepdims=True), 1e-30)

    n_smooth = np.zeros_like(pts)
    for k in range(3):
        np.add.at(n_smooth, faces[:, k], (area * np.maximum(q_f, 0.02))[:, None] * n_target_all)
    n_smooth /= np.maximum(np.linalg.norm(n_smooth, axis=1, keepdims=True), 1e-30)

    check_cancel()
    g2l = np.full(n_verts, -1, dtype=np.int64)
    g2l[elig_ids] = np.arange(n_act)
    fa_ids = np.flatnonzero(f_active_mask)
    w_f_int = (
        area[fa_ids]
        * np.where(sliver_f[fa_ids], 0.0, np.maximum(q_f[fa_ids], 0.05))
        * (0.2 + 0.8 * np.maximum(s_face[fa_ids], b_face[fa_ids]))
    )
    n_star = n_target_all[fa_ids]

    blocks = [[coo_matrix((n_act, n_act)) for _ in range(3)] for _ in range(3)]
    rhs_norm = np.zeros((n_act, 3), dtype=np.float64)
    for k0, k1 in ((0, 1), (1, 2), (2, 0)):
        va, vb = faces[fa_ids, k0], faces[fa_ids, k1]
        la, lb = g2l[va], g2l[vb]
        dot0 = np.einsum('ij,ij->i', x_base[va] - x_base[vb], n_star)
        m_a, m_b = la >= 0, lb >= 0
        if m_a.any():
            np.add.at(rhs_norm, la[m_a], -(w_f_int[m_a] * dot0[m_a])[:, None] * n_star[m_a])
        if m_b.any():
            np.add.at(rhs_norm, lb[m_b], (w_f_int[m_b] * dot0[m_b])[:, None] * n_star[m_b])
        for p in range(3):
            for q_c in range(3):
                val = w_f_int * n_star[:, p] * n_star[:, q_c]
                rows_l, cols_l, vals_l = [], [], []
                if m_a.any():
                    rows_l.append(la[m_a]); cols_l.append(la[m_a]); vals_l.append(val[m_a])
                if m_b.any():
                    rows_l.append(lb[m_b]); cols_l.append(lb[m_b]); vals_l.append(val[m_b])
                both = m_a & m_b
                if both.any():
                    rows_l.append(la[both]); cols_l.append(lb[both]); vals_l.append(-val[both])
                    rows_l.append(lb[both]); cols_l.append(la[both]); vals_l.append(-val[both])
                blocks[p][q_c] = blocks[p][q_c] + coo_matrix(
                    (np.concatenate(vals_l), (np.concatenate(rows_l), np.concatenate(cols_l))),
                    shape=(n_act, n_act),
                )

    v_area = np.zeros(n_verts, dtype=np.float64)
    for k in range(3):
        np.add.at(v_area, faces[:, k], area / 3.0)
    a_norm = v_area[elig_ids] * (0.25 + 1.0 * detail_boost[elig_ids] + 2.0 * (1.0 - weights[elig_ids]))
    a_tan = v_area[elig_ids] * 25.0
    nv = n_smooth[elig_ids]
    idx_act = np.arange(n_act)
    for p in range(3):
        for q_c in range(3):
            diag_pq = (a_norm - a_tan) * nv[:, p] * nv[:, q_c] + (a_tan if p == q_c else 0.0)
            blocks[p][q_c] = blocks[p][q_c] + coo_matrix((diag_pq, (idx_act, idx_act)), shape=(n_act, n_act))

    e_act_mask = (weights > 0.0)[edges].any(axis=1)
    ea, eb = edges[e_act_mask, 0], edges[e_act_mask, 1]
    lea, leb = g2l[ea], g2l[eb]
    e_len_a = np.linalg.norm(pts[ea] - pts[eb], axis=1)
    mean_a_scale = max(float(np.median(area[fa_ids])), 1e-16)
    short_boost = np.clip(med_e / np.maximum(e_len_a, 1e-4 * med_e), 1.0, 200.0)
    w_sob_e = mean_a_scale * 0.1 * short_boost * _estop(ea, eb)
    m_ea, m_eb = lea >= 0, leb >= 0
    both_e = m_ea & m_eb
    r_s, c_s, v_s = [], [], []
    if m_ea.any():
        r_s.append(lea[m_ea]); c_s.append(lea[m_ea]); v_s.append(w_sob_e[m_ea])
    if m_eb.any():
        r_s.append(leb[m_eb]); c_s.append(leb[m_eb]); v_s.append(w_sob_e[m_eb])
    if both_e.any():
        r_s.append(lea[both_e]); c_s.append(leb[both_e]); v_s.append(-w_sob_e[both_e])
        r_s.append(leb[both_e]); c_s.append(lea[both_e]); v_s.append(-w_sob_e[both_e])
    l_sob = (
        coo_matrix((np.concatenate(v_s), (np.concatenate(r_s), np.concatenate(c_s))), shape=(n_act, n_act)).tocsr()
        + l_cot_sub[elig_ids][:, elig_ids] * (0.5 * mean_a_scale)
    )

    h_full = bmat([[(blocks[p][q_c] + l_sob) if p == q_c else blocks[p][q_c] for q_c in range(3)] for p in range(3)], format='csc')
    rhs_full = np.concatenate([rhs_norm[:, 0], rhs_norm[:, 1], rhs_norm[:, 2]])
    sol = spsolve(h_full, rhs_full)
    u_act = np.column_stack([sol[:n_act], sol[n_act:2 * n_act], sol[2 * n_act:]])

    x_nehab = x_base.copy()
    x_nehab[elig_ids] += u_act * (weights[elig_ids, None] ** 2)
    return x_nehab


def propose_reference_artist_redraw(
    source: trimesh.Trimesh,
    bundle: intent.IntentBundle,
    binding: dict,
    annotations: dict,
    ref_confidence: dict,
    profile: dict,
    clearance_profile: dict | None = None,
    *,
    check_cancel=lambda: None,
) -> tuple[trimesh.Trimesh, dict[str, Any]]:
    """Candidate (b): Reference-guided artist redraw with sliver conditioning and exact clearance.

    Stage 1: Quality-weighted guided bilateral face normal filtering with
             reference edge-stop weights from `detail_boost_confidence`.
    Stage 2: Implicit cotangent-Sobolev + Nehab normal-integrated vertex solve
             preserving/boosting reference contour edges while removing generator
             bumps on smooth regions up to `maximum_movement_extent_fraction`.
    Stage 3: `regularize_sliver_displacements`, Float64/Float32 orientation path,
             and `path_clearance_v3.both`.
    Returns `(candidate_mesh, receipt_dict)`.
    """
    check_cancel()
    pts, faces = _validate_mesh(source)
    n_verts = len(pts)
    intent.validate(bundle, source, binding)
    organic_v3.validate_annotation(annotations, source)
    channels = _validate_ref_confidence(ref_confidence, source, binding)
    plan_profile, cfg = _extract_redraw_params(profile)
    eff_clearance = _DEFAULT_CLEARANCE_PROFILE if clearance_profile is None else clearance_profile
    path.validate_profile(eff_clearance)

    layout = organic_v3.plan(source, bundle, binding, annotations, plan_profile, check_cancel=check_cancel)
    weights = np.asarray(layout['weights'], dtype=np.float64)
    core_ids = np.asarray(layout['core'], dtype=np.int64)
    collar_ids = np.asarray(layout['collar'], dtype=np.int64)
    elig_ids = np.flatnonzero(weights > 0.0)
    cohorts = {'core': core_ids, 'collar': collar_ids, 'eligible': elig_ids}

    receipt: dict[str, Any] = {
        'schema': SCHEMA_CANDIDATE_B,
        'version': 1,
        'choice': 'preserve',
        'accepted': False,
        'product_approved': False,
        'source_sha256': binding['geometry_sha256'],
        'confidence_bundle_sha256': ref_confidence['bundle_sha256'],
        'graph_sha256': digest(bundle.graph),
        'annotation_sha256': digest(annotations),
        'profile_sha256': digest(profile),
        'core_vertices': core_ids.tolist(),
        'collar_vertices': collar_ids.tolist(),
        'moved_vertices': [],
        'locked_vertices': int(layout['locked_vertices']),
        'host_ram_reserve_bytes': HOST_RAM_RESERVE_BYTES,
        'reasons': [],
    }

    def _finish(mesh_out: trimesh.Trimesh, reason: str) -> tuple[trimesh.Trimesh, dict[str, Any]]:
        receipt['candidate_sha256'] = geometry_hash(mesh_out.vertices, mesh_out.faces)
        receipt['reasons'].append(reason)
        return mesh_out, receipt

    if len(core_ids) < cfg['minimum_core'] or not len(elig_ids):
        return _finish(source.copy(), 'Hard protection/erosion leaves insufficient body core; preserve.')

    smooth_conf = channels['smooth_redraw_confidence']
    detail_boost = channels['detail_boost_confidence']
    quality = triangle_quality_metrics(source)
    area = quality['face_area']
    q_f = quality['face_quality']
    sliver_f = quality['sliver_faces']

    p0, p1, p2 = pts[faces[:, 0]], pts[faces[:, 1]], pts[faces[:, 2]]
    fn_raw = np.cross(p1 - p0, p2 - p0)
    fn = fn_raw / np.maximum(np.linalg.norm(fn_raw, axis=1, keepdims=True), 1e-30)

    v_elig = weights > 0.0
    f_active_mask = v_elig[faces].any(axis=1)
    v_touch = np.zeros(n_verts, dtype=bool)
    v_touch[faces[f_active_mask]] = True
    f_work = np.flatnonzero(v_touch[faces].any(axis=1))

    edges = np.asarray(source.edges_unique, dtype=np.int64)
    active_edges = v_elig[edges].any(axis=1)
    med_e = float(np.median(np.linalg.norm(pts[edges[active_edges, 0]] - pts[edges[active_edges, 1]], axis=1)))
    med_e = max(med_e, 1e-12)

    # Stage 1: Guided bilateral face normal filtering.
    n_cur, s_face, b_face = _guided_bilateral_face_normals(
        pts, faces, f_work, area, q_f, fn, smooth_conf, detail_boost, med_e, cfg, check_cancel
    )

    # Stage 2: Sobolev + Nehab normal-integrated vertex solve.
    x_nehab = _sobolev_nehab_solve(
        pts,
        faces,
        edges,
        f_work,
        f_active_mask,
        weights,
        area,
        q_f,
        sliver_f,
        n_cur,
        s_face,
        b_face,
        smooth_conf,
        detail_boost,
        med_e,
        cfg,
        check_cancel,
    )

    delta = x_nehab - pts
    delta[weights <= 0.0] = 0.0
    extent = float(np.ptp(pts, axis=0).max())
    max_cap = extent * cfg['maximum_movement_extent_fraction']
    d_mag = np.linalg.norm(delta, axis=1)
    if float(d_mag.max()) > max_cap:
        delta *= max_cap / float(d_mag.max())

    # Stage 3: Sliver conditioning + Float64/Float32 orientation + exact path clearance.
    final_pts, reg_receipt = regularize_sliver_displacements(
        source,
        pts + delta,
        weights,
        cohorts=cohorts,
        max_dihedral_deg=cfg['target_max_dihedral_delta_degrees'],
        check_cancel=check_cancel,
    )
    cand_mesh = trimesh.Trimesh(final_pts, faces.copy(), process=False)
    clearance = path.both(source, cand_mesh, eff_clearance, check_cancel=check_cancel)
    if not clearance['passed']:
        # Bounded local clearance rollback over unproven dyadic pairs.
        working = final_pts.copy()
        for _ in range(3):
            check_cancel()
            bad_pairs = []
            for r_prec in clearance['receipts'].values():
                for pr in r_prec['pairs']:
                    if not pr['passed']:
                        bad_pairs.extend(pr['faces'])
            if not bad_pairs:
                break
            verts = np.unique(faces[np.asarray(bad_pairs, dtype=np.int64)])
            verts = verts[(weights[verts] > 0.0) & (np.linalg.norm(working[verts] - pts[verts], axis=1) > 0.0)]
            if not len(verts):
                break
            working[verts] = pts[verts]
            working, reg_receipt = regularize_sliver_displacements(
                source,
                working,
                weights,
                cohorts=cohorts,
                max_dihedral_deg=cfg['target_max_dihedral_delta_degrees'],
                check_cancel=check_cancel,
            )
            cand_mesh = trimesh.Trimesh(working, faces.copy(), process=False)
            clearance = path.both(source, cand_mesh, eff_clearance, check_cancel=check_cancel)
            if clearance['passed']:
                final_pts = working
                break
        if not clearance['passed']:
            return _finish(source.copy(), 'Exact dyadic path clearance did not certify; preserve source.')

    final_pts[weights <= 0.0] = pts[weights <= 0.0]
    cand_mesh = trimesh.Trimesh(final_pts, faces.copy(), process=False)
    src32 = _float32_mesh(pts, faces)
    cand32 = _float32_mesh(final_pts, faces)
    orient64 = organic_v3.orientation_path(source, cand_mesh)
    orient32 = organic_v3.orientation_path(src32, cand32)
    if not (orient64['passed'] and orient32['passed'] and reg_receipt['passed']):
        return _finish(source.copy(), 'Sliver/orientation check failed after bounded conditioning; preserve source.')

    disp = np.linalg.norm(final_pts - pts, axis=1)
    moved_ids = np.flatnonzero(disp > 0.0)
    if not len(moved_ids):
        return _finish(source.copy(), 'No numerical change after conditioning; preserve source.')

    # Compute bump-reduction and detail-preservation telemetry on Float32 exported coordinates.
    avg_mat, _, comp_labels = _adjacency_average_and_labels(edges, n_verts)
    src_n32 = np.asarray(src32.vertex_normals, dtype=np.float64)
    cot0, nr0, _, ul0 = _submesh_coherence(pts32 := pts.astype(np.float32).astype(np.float64), faces, src_n32, avg_mat, n_verts)
    cot1, nr1, _, ul1 = _submesh_coherence(np.asarray(cand32.vertices), faces, src_n32, avg_mat, n_verts)
    q0 = _quadratic_fit_residuals(pts32, comp_labels, elig_ids, extent)
    q1 = _quadratic_fit_residuals(np.asarray(cand32.vertices), comp_labels, elig_ids, extent)
    pos_e = np.full(n_verts, -1, dtype=np.int64)
    pos_e[elig_ids] = np.arange(len(elig_ids))

    bump_telemetry = {}
    for cname, cids in cohorts.items():
        if not len(cids):
            continue
        loc = pos_e[cids]
        nr_b, nr_a = _rms(nr0[cids]), _rms(nr1[cids])
        ul_b, ul_a = _rms(ul0[cids]), _rms(ul1[cids])
        cot_b, cot_a = _rms(cot0[cids]), _rms(cot1[cids])
        qd_b, qd_a = _rms(q0[loc]), _rms(q1[loc])
        bump_telemetry[cname] = {
            'normal_residual_rms_before': nr_b,
            'normal_residual_rms_after': nr_a,
            'normal_residual_reduction': float(1.0 - nr_a / max(nr_b, 1e-30)),
            'quadratic_residual_rms_before': qd_b,
            'quadratic_residual_rms_after': qd_a,
            'quadratic_residual_reduction': float(1.0 - qd_a / max(qd_b, 1e-30)),
            'uniform_laplacian_before': ul_b,
            'uniform_laplacian_after': ul_a,
            'cotangent_laplacian_before': cot_b,
            'cotangent_laplacian_after': cot_a,
            'cotangent_laplacian_reduction': float(1.0 - cot_a / max(cot_b, 1e-30)),
        }

    smooth_elig = elig_ids[smooth_conf[elig_ids] > 0.5]
    detail_elig = elig_ids[detail_boost[elig_ids] > 0.2]
    receipt.update({
        'choice': 'proposal',
        'moved_vertices': moved_ids.tolist(),
        'maximum_movement': float(disp.max()),
        'maximum_movement_extent_fraction': float(disp.max() / extent),
        'rms_movement_core': _rms(disp[core_ids]),
        'rms_movement_eligible': _rms(disp[elig_ids]),
        'p95_movement_eligible': float(np.percentile(disp[elig_ids], 95)),
        'bump_reduction': bump_telemetry,
        'region_telemetry': {
            'smooth_high_conf_count': int(len(smooth_elig)),
            'smooth_high_conf_rms_disp': _rms(disp[smooth_elig]) if len(smooth_elig) else 0.0,
            'detail_boost_count': int(len(detail_elig)),
            'detail_boost_rms_disp': _rms(disp[detail_elig]) if len(detail_elig) else 0.0,
        },
        'regularization': reg_receipt,
        'orientation_canonical': orient64,
        'orientation_float32': orient32,
        'clearance': {
            'passed': clearance['passed'],
            'proofs': clearance['proofs'],
        },
    })
    return _finish(cand_mesh, 'Reference-guided artist redraw proposal with sliver conditioning and exact path clearance.')
