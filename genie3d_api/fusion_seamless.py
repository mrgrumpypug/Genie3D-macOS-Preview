"""
fusion_seamless.py — Evidence-Based Multi-View Poisson Fusion Engine.

Architecture:
1. Multi-View Registered Candidates in a Shared DA3 Frame:
   All candidate meshes are registered and scaled to the DA3 multi-view photogrammetry
   coordinate frame upon generation. Registration remains approximate; absolute
   metric accuracy requires a scale reference.
2. Angle-Specific Generative Surface Detail Injection:
   Each candidate translates a specific photographed angle into high-resolution
   surface detail. Points and normals are admitted strictly where supported by
   camera-facing orientation, mask/confidence, z-buffer visibility and depth
   agreement. Independent-view free-space contradictions veto detail points.
3. Continuous Hull Connectivity Anchor:
   Primary-candidate samples fill hidden gaps only, labelled inferred completion.
   This fallback is not the intended final base-independent regional architecture.
4. Watertight Manifold Poisson Synthesis:
   Combined points and normals are reconstructed via Kazhdan's Screened Poisson
   Surface Reconstruction (depth=9, pointweight=4.0), followed by automated
   main-body extraction of small boundary dust. Topology is checked afterwards;
   Poisson does not guarantee photographic fidelity or freedom from surface artifacts.
5. Downstream CADFit Filter:
   Planned optional geometric fitting stage; not invoked by this assembler.
"""
from __future__ import annotations
from pathlib import Path
from typing import Callable, Sequence, Dict, Any, Tuple
import numpy as np
import trimesh

from genie3d_api.fusion_evidence import EvidenceBundle, project
from genie3d_api.error_formatter import ReconstructionQualityError

SEAMLESS_REVISION = "evidence-poisson-v3-depth-gated"


def _photo_samples(points, source_index, evidence):
    """Sample calibrated z-depth without changing the shared registration frame."""
    uv, z = project(points, evidence.intrinsics[source_index], evidence.extrinsics[source_index])
    h, w = evidence.depth.shape[1:]
    finite = np.isfinite(uv).all(axis=1) & np.isfinite(z)
    xy = np.rint(np.clip(np.nan_to_num(uv, nan=-1), -1, max(h, w))).astype(int)
    valid = finite & (z > 0) & (xy[:, 0] >= 0) & (xy[:, 0] < w) & (xy[:, 1] >= 0) & (xy[:, 1] < h)
    x, y = np.clip(xy[:, 0], 0, w-1), np.clip(xy[:, 1], 0, h-1)
    depth = evidence.depth[source_index, y, x]
    confidence = evidence.confidence[source_index, y, x]
    valid &= evidence.masks[source_index, y, x].astype(bool)
    valid &= np.isfinite(depth) & (depth > 0) & np.isfinite(confidence) & (confidence > 0)
    population = evidence.confidence[source_index][
        evidence.masks[source_index].astype(bool) & np.isfinite(evidence.confidence[source_index])
        & (evidence.confidence[source_index] > 0)
        & np.isfinite(evidence.depth[source_index]) & (evidence.depth[source_index] > 0)]
    return z, depth, confidence, valid, population


def _unobserved_completion(points, evidence, relative_depth_tolerance=0.03):
    """Completion may fill hidden gaps, never compete with a measured surface/free space."""
    unobserved = np.ones(len(points), dtype=bool)
    for index in range(len(evidence.depth)):
        if evidence.prior_assisted and evidence.prior_assisted[index]:
            continue
        z, depth, _, valid, _ = _photo_samples(points, index, evidence)
        unobserved &= ~(valid & (z <= depth * (1 + relative_depth_tolerance)))
    return unobserved


def extract_evidence_detail_points(
    mesh: trimesh.Trimesh,
    source_index: int,
    evidence: EvidenceBundle,
    sample_count: int = 120_000,
    cos_threshold: float = 0.15,
    conf_percentile: float = 20.0,
    relative_depth_tolerance: float = 0.03,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Extract camera-facing, depth-consistent hypotheses; this is not proof of detail accuracy.
    """
    R = evidence.extrinsics[source_index, :3, :3]
    t = evidence.extrinsics[source_index, :3, 3]
    K = evidence.intrinsics[source_index]
    cam_pos = -R.T @ t
    h, w = evidence.depth.shape[1:]

    # Sample candidate surface densely
    if evidence.prior_assisted and evidence.prior_assisted[source_index]:
        return np.empty((0, 3), np.float32), np.empty((0, 3), np.float32), np.empty(0, np.float32)
    pts, f_idx = trimesh.sample.sample_surface(mesh, sample_count, seed=source_index)
    norms = mesh.face_normals[f_idx]

    # Facing angle only; actual visibility is tested against depths below.
    ray = cam_pos - pts
    dist = np.linalg.norm(ray, axis=1, keepdims=True)
    dir_to_cam = ray / np.maximum(dist, 1e-6)
    cos_alpha = np.sum(norms * dir_to_cam, axis=1)

    # Project to camera image plane
    uv, z = project(pts, K, evidence.extrinsics[source_index])
    xy = np.rint(np.nan_to_num(uv, nan=-1, posinf=-1, neginf=-1)).astype(int)

    in_bounds = (
        (cos_alpha > cos_threshold)
        & (z > 0.05)
        & (xy[:, 0] >= 0) & (xy[:, 0] < w)
        & (xy[:, 1] >= 0) & (xy[:, 1] < h)
    )
    if not np.any(in_bounds):
        return np.empty((0, 3), dtype=np.float32), np.empty((0, 3), dtype=np.float32), np.empty((0,), dtype=np.float32)

    valid_idx = np.flatnonzero(in_bounds)
    px_x = xy[valid_idx, 0]
    px_y = xy[valid_idx, 1]

    mask_val = evidence.masks[source_index, px_y, px_x]
    conf_val = evidence.confidence[source_index, px_y, px_x]
    _, observed_depth, _, valid_depth, population = _photo_samples(pts, source_index, evidence)
    thresh = float(np.percentile(population, conf_percentile)) if len(population) else np.inf
    depth_error = np.abs(z - observed_depth)
    agrees = valid_depth & (depth_error <= relative_depth_tolerance * observed_depth)
    # Facing the camera does not imply visibility: exclude hidden shells behind
    # the candidate's own first intersection as well as inconsistent DA3 depths.
    from genie3d_api.fusion_evidence import render_depth
    candidate_depth = render_depth(mesh, K, evidence.extrinsics[source_index], (h, w))
    first_hit = candidate_depth[px_y, px_x]
    visible = (first_hit > 0) & (np.abs(z[valid_idx] - first_hit) <= 0.005 * first_hit)
    photo_valid = mask_val.astype(bool) & (conf_val >= thresh) & agrees[valid_idx] & visible
    # Other photographs may occlude this patch; only confident free-space
    # contradictions veto it. Duplicate/generated views are not independent evidence.
    seen = {evidence.source_ids[source_index]}
    for other in range(len(evidence.depth)):
        if evidence.source_ids[other] in seen or (evidence.prior_assisted and evidence.prior_assisted[other]):
            continue
        seen.add(evidence.source_ids[other])
        other_z, other_depth, other_conf, other_valid, other_population = _photo_samples(pts[valid_idx], other, evidence)
        other_threshold = np.percentile(other_population, conf_percentile) if len(other_population) else np.inf
        photo_valid &= ~(other_valid & (other_conf >= other_threshold)
                         & (other_z < other_depth * (1 - relative_depth_tolerance)))
    final_idx = valid_idx[photo_valid]

    weights = (cos_alpha[final_idx] * conf_val[photo_valid]).astype(np.float32)
    return pts[final_idx].astype(np.float32), norms[final_idx].astype(np.float32), weights


def fuse_candidates_seamless(
    meshes: Sequence[trimesh.Trimesh],
    source_indices: Sequence[int],
    evidence: EvidenceBundle,
    artifact_dir: str | Path,
    resolution: int = 256,
    check_cancel: Callable[[], None] = lambda: None,
) -> Tuple[trimesh.Trimesh, Dict[str, Any]]:
    """
    Assemble multi-view candidates into a single watertight vehicle:
    1. Harvest verified camera-facing details from all candidates in their shared DA3 metric frame.
    2. Anchor base continuous topology using primary candidate prior.
    3. Reconstruct watertight solid via Screened Poisson surface reconstruction.
    4. Automatically extract the primary vehicle solid, discarding domain boundary noise dust.
    """
    check_cancel()
    import pymeshlab

    directory = Path(artifact_dir)
    directory.mkdir(parents=True, exist_ok=True)

    if not len(meshes):
        raise ReconstructionQualityError("No candidate meshes available for fusion.")
    evidence.validate()
    if len(meshes) != len(source_indices) or any(i < 0 or i >= len(evidence.depth) for i in source_indices):
        raise ValueError("Every candidate must have a valid photographic source index")

    all_pts, all_norms = [], []
    points_per_candidate = []

    # 1. Harvest verified camera-facing details from all candidates
    for m_idx, (mesh, src_idx) in enumerate(zip(meshes, source_indices)):
        check_cancel()
        pts, norms, _ = extract_evidence_detail_points(
            mesh, src_idx, evidence, sample_count=120_000, cos_threshold=0.15
        )
        points_per_candidate.append(len(pts))
        if len(pts):
            all_pts.append(pts)
            all_norms.append(norms)
        del mesh

    if not all_pts:
        raise ReconstructionQualityError("No depth-consistent photographic surface points available for fusion.")

    # 2. Continuous Base Topology Anchor
    # Preserve the existing fallback only for genuinely hidden regions. Do not
    # reintroduce the standalone mesher's centered/scaled/upright hull here.
    primary = meshes[0]
    anchor_pts, anchor_fidx = trimesh.sample.sample_surface(primary, 20_000, seed=0)
    anchor_norms = primary.face_normals[anchor_fidx]
    completion = _unobserved_completion(anchor_pts, evidence)
    all_pts.append(anchor_pts[completion].astype(np.float32))
    all_norms.append(anchor_norms[completion].astype(np.float32))
    del primary

    combined_pts = np.vstack(all_pts)
    combined_norms = np.vstack(all_norms)

    # 3. Screened Poisson Surface Reconstruction
    check_cancel()
    ms = pymeshlab.MeshSet()
    p_mesh = pymeshlab.Mesh(vertex_matrix=combined_pts, v_normals_matrix=combined_norms)
    ms.add_mesh(p_mesh)

    # Preserve the current extraction settings; detail quality is not guaranteed.
    ms.generate_surface_reconstruction_screened_poisson(depth=9, pointweight=4.0)
    current = ms.current_mesh()

    fused_mesh = trimesh.Trimesh(
        vertices=current.vertex_matrix(),
        faces=current.face_matrix(),
        process=False,
    )

    # 4. Automated Main Body Extraction
    # Poisson reconstruction can emit tiny disconnected dust triangles (<0.1% area) at domain boundaries.
    # Keep the primary vehicle body solid.
    components = fused_mesh.split(only_watertight=False)
    discarded_area_fraction = 0.0
    if len(components) > 1:
        fused_mesh = max(components, key=lambda c: float(c.area))
        discarded_area_fraction = 1 - float(fused_mesh.area) / max(sum(float(c.area) for c in components), 1e-12)

    # 5. Topology and Watertight Manifold Verification
    if not fused_mesh.is_watertight:
        trimesh.repair.fill_holes(fused_mesh)
        trimesh.repair.fix_inversion(fused_mesh)
        trimesh.repair.fix_winding(fused_mesh)
    trimesh.repair.fix_normals(fused_mesh, multibody=True)
    fused_mesh.remove_unreferenced_vertices()
    component_count = len(fused_mesh.split(only_watertight=False))
    accepted = bool(len(fused_mesh.faces) and np.isfinite(fused_mesh.vertices).all()
                    and fused_mesh.is_watertight and fused_mesh.is_winding_consistent
                    and component_count == 1 and discarded_area_fraction <= 0.001)
    rejection_reasons = []
    if not len(fused_mesh.faces) or not np.isfinite(fused_mesh.vertices).all():
        rejection_reasons.append("Empty or non-finite geometry")
    if not fused_mesh.is_watertight or not fused_mesh.is_winding_consistent or component_count != 1:
        rejection_reasons.append("Surface topology validation failed")
    if discarded_area_fraction > 0.001:
        rejection_reasons.append("Discarded components exceed the 0.1% boundary-dust allowance")

    # Save intermediate assembly artifact for inspection UI
    fused_mesh.export(directory / "assembled-cells.glb")

    report = {
        "revision": SEAMLESS_REVISION,
        "method": "Multi-view evidence detail Screened Poisson",
        "accepted": accepted,
        "components": component_count,
        "discarded_area_fraction": discarded_area_fraction,
        "inferred_completion_points": int(np.count_nonzero(completion)),
        "visual_quality_verified": False,
        "rejection_reasons": rejection_reasons,
        "candidate_count": len(meshes),
        "source_indices": list(source_indices),
        "detail_points_per_candidate": points_per_candidate,
        "total_points_fused": int(len(combined_pts)),
        "vertices": int(len(fused_mesh.vertices)),
        "faces": int(len(fused_mesh.faces)),
        "is_watertight": bool(fused_mesh.is_watertight),
        "summary": (
            f"Fused {len(meshes)} photo angles in the shared DA3 frame; "
            f"assembly checks {'passed' if accepted else 'failed'}. Surface fidelity requires visual review."
        ),
    }
    return fused_mesh, report
