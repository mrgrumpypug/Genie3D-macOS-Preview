"""
fusion_pipeline.py — Genie Fusion Hybrid Reconstruction Pipeline.

Combines multi-view photogrammetry from Depth Anything 3 with generative 3D
priors from Hunyuan 3D 2.1:
  - Photographic agreement constrains observed surfaces; inferred surfaces
    remain explicitly labelled. Fidelity is experimental, not guaranteed.
  - Execution runs sequentially in disposable child processes via
    `isolated_worker.run_isolated`; process-tree release is tested separately.
"""
from __future__ import annotations

import gc
import json
import os
import sys
import time
from pathlib import Path
from typing import Callable, Optional

import numpy as np
import trimesh
from scipy.spatial import cKDTree
from scipy.sparse import lil_matrix
from scipy.ndimage import uniform_filter

from genie3d_api.error_formatter import ReconstructionQualityError

ROOT = Path(__file__).resolve().parents[1]


def run_hybrid_reconstruction(*args, **kwargs):
    """Current experimental engine. Legacy deformation remains available for benchmarks."""
    from genie3d_api.fusion_engine import run_engine
    return run_engine(*args, **kwargs)


def rgb_guided_depth_filter(depth_map: np.ndarray, rgb_img: np.ndarray, radius: int = 4, eps: float = 2e-3) -> np.ndarray:
    """
    Historical RGB-guided filter retained for baseline experiments only.
    Photo contrast does not establish geometric relief; the current path never calls it.
    """
    if rgb_img.ndim == 3:
        I = (0.299 * rgb_img[:, :, 0] + 0.587 * rgb_img[:, :, 1] + 0.114 * rgb_img[:, :, 2]) / 255.0
    else:
        I = rgb_img / 255.0
    P = depth_map.astype(np.float64)

    size = 2 * radius + 1
    mean_I = uniform_filter(I, size=size)
    mean_P = uniform_filter(P, size=size)
    mean_IP = uniform_filter(I * P, size=size)
    cov_IP = mean_IP - mean_I * mean_P

    mean_II = uniform_filter(I * I, size=size)
    var_I = mean_II - mean_I * mean_I

    a = cov_IP / (var_I + eps)
    b = mean_P - a * mean_I

    mean_a = uniform_filter(a, size=size)
    mean_b = uniform_filter(b, size=size)

    q = mean_a * I + mean_b
    return q.astype(np.float32)


def extract_da3_evidence_isolated(
    image_paths: list[str],
    evidence_cache_path: str,
    *,
    mask_paths: list[str] | None = None,
    process_res: int = 504,
    conditioned_cache: str | None = None,
    seed: int = 0,
    log: Callable[[str], None] = lambda _m: None,
    progress: Callable[[float], None] = lambda _v: None,
    check_cancel: Callable[..., None] = lambda *_a: None,
) -> dict:
    """Run DA3 in an isolated child process to extract calibrated cameras and depths."""
    import torch
    from PIL import Image
    from genie3d_api.da3_reconstruction import _prepare_square_photos, _load_model, MODEL_DIR
    from depth_anything_3.utils.io.input_processor import InputProcessor
    from depth_anything_3.utils.io.output_processor import OutputProcessor

    check_cancel()
    log("Loading Depth Anything 3 Base...")
    progress(0.10)

    weights_path = MODEL_DIR / "model.safetensors"
    model = _load_model(weights_path, "cuda")
    check_cancel()

    torch.manual_seed(seed)
    torch.cuda.reset_peak_memory_stats()
    process_res = int(process_res)

    log(f"Preprocessing {len(image_paths)} unordered object photos at {process_res} px...")
    photos_proc, masks_proc = _prepare_square_photos(image_paths, mask_paths, target_size=process_res)
    images_cpu, _, _ = InputProcessor()(
        photos_proc, process_res=process_res, process_res_method="upper_bound_resize",
        num_workers=1, sequential=True,
    )
    images = images_cpu.to("cuda")[None].float()
    progress(0.35)

    log("Estimating multi-view cameras, intrinsics, and consistent depth...")
    dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    pose_input = intrinsic_input = None
    if conditioned_cache:
        with np.load(conditioned_cache, allow_pickle=False) as previous:
            ext = previous["extrinsics"]
            if ext.shape[-2] == 3:
                ext = np.concatenate([ext, np.broadcast_to([0, 0, 0, 1], (len(ext), 1, 4))], axis=1)
            pose_input = torch.tensor(ext, dtype=torch.float32, device="cuda")[None]
            intrinsic_input = torch.tensor(previous["intrinsics"], dtype=torch.float32, device="cuda")[None]
    with torch.inference_mode(), torch.autocast("cuda", dtype=dtype):
        raw_output = model(images, pose_input, intrinsic_input, [], False, False, "saddle_balanced")
    prediction = OutputProcessor()(raw_output)

    if prediction.extrinsics is None or prediction.intrinsics is None or prediction.conf is None:
        raise ReconstructionQualityError("DA3 did not return the required cameras and confidence maps.")

    # Preserve model depth; color boundaries alone are not geometric observations.
    target_h, target_w = prediction.depth.shape[1], prediction.depth.shape[2]

    resized_masks = []
    for m in masks_proc:
        m_img = Image.fromarray(m.astype(np.uint8) * 255).resize((target_w, target_h), Image.Resampling.NEAREST)
        resized_masks.append(np.array(m_img) > 128)
    masks_proc = np.stack(resized_masks)

    evidence = {
        "depth": prediction.depth.astype(np.float32),
        "intrinsics": prediction.intrinsics.astype(np.float32),
        "extrinsics": prediction.extrinsics.astype(np.float32),
        "confidence": prediction.conf.astype(np.float32),
        "masks": masks_proc.astype(bool),
    }
    from genie3d_api.fusion_evidence import EvidenceBundle, file_identity
    transforms = []
    for path in image_paths:
        with Image.open(path) as source:
            ow, oh = source.size
        factor = process_res / max(ow, oh)
        sw, sh = max(1, round(ow*factor)), max(1, round(oh*factor))
        transform = np.array([[sw/ow, 0, (process_res-sw)//2], [0, sh/oh, (process_res-sh)//2], [0, 0, 1.]])
        transform[0] *= target_w/process_res
        transform[1] *= target_h/process_res
        transforms.append(transform)
    try:
        EvidenceBundle(**evidence, source_ids=[file_identity(p) for p in image_paths],
                       pixel_transforms=np.asarray(transforms)).validate().save(evidence_cache_path)
    except ValueError as error:
        raise ReconstructionQualityError(str(error)) from error
    progress(1.0)
    log(f"DA3 evidence extracted ({len(prediction.extrinsics)} cameras at {process_res}px).")
    return {"camera_count": len(prediction.extrinsics), "cache_path": evidence_cache_path,
            "processing_resolution": [target_w, target_h], "peak_cuda_bytes": torch.cuda.max_memory_allocated()}


def generate_hunyuan_prior_isolated(
    input_image_path: str,
    output_prior_path: str,
    *,
    octree_res: int = 256,
    steps: int = 30,
    guidance: float = 7.5,
    seed: int = 0,
    log: Callable[[str], None] = lambda _m: None,
    progress: Callable[[float], None] = lambda _v: None,
    check_cancel: Callable[..., None] = lambda *_a: None,
) -> dict:
    """Run Hunyuan 3D 2.1 in an isolated child process to generate the shape prior."""
    from PIL import Image
    from genie3d_api.gen_runner import format_image_for_hunyuan, get_pipeline

    check_cancel()
    log("Preparing primary view for Hunyuan 3D generative prior...")
    raw_img = Image.open(input_image_path).convert("RGBA")
    formatted = format_image_for_hunyuan(raw_img, target_size=512, target_ratio=0.88, alpha_threshold=16)

    log(f"Loading Hunyuan 3D 2.1 pipeline ({steps} steps, res={octree_res})...")
    progress(0.20)
    pipeline = get_pipeline(model_version="2.1", log_fn=log)
    check_cancel()

    progress(0.40)
    log("Generating 3D shape prior...")
    import torch
    torch.manual_seed(seed)
    mesh = pipeline(
        image=formatted,
        num_inference_steps=steps,
        guidance_scale=guidance,
        octree_resolution=octree_res,
        generator=torch.Generator(device="cuda").manual_seed(seed),
    )[0]

    mesh.export(output_prior_path)
    progress(1.0)
    log(f"Hunyuan prior exported: {len(mesh.vertices)} vertices, {len(mesh.faces)} faces.")
    return {"vertices": len(mesh.vertices), "faces": len(mesh.faces), "path": output_prior_path,
            "processing_resolution": [512, 512], "seed": seed, "octree_resolution": octree_res,
            "peak_cuda_bytes": torch.cuda.max_memory_allocated()}


def fuse_evidence_and_prior(
    evidence_cache_path: str,
    prior_glb_path: str,
    output_glb_path: str,
    *,
    log: Callable[[str], None] = lambda _m: None,
    progress: Callable[[float], None] = lambda _v: None,
) -> dict:
    """Fuse DA3 photogrammetric evidence into the Hunyuan shape prior."""
    log("Loading photogrammetry evidence and prior mesh...")
    progress(0.05)
    data = np.load(evidence_cache_path)
    depth = data["depth"]
    intrinsics = data["intrinsics"]
    extrinsics = data["extrinsics"]
    confidence = data["confidence"]
    masks = data["masks"]
    frame_count, height, width = depth.shape

    # 1. Back-project confident DA3 points
    from genie3d_api.da3_reconstruction import _depths_to_world_points, validate_reconstruction_mesh
    world_points = _depths_to_world_points(depth, intrinsics, extrinsics)

    finite = (
        np.isfinite(world_points).all(axis=-1)
        & np.isfinite(depth)
        & (depth > 0)
        & np.isfinite(confidence)
        & masks
    )
    valid_conf = confidence[finite]
    if valid_conf.size < 500:
        raise ValueError("Insufficient overlapping geometry was reconstructed.")
    conf_thresh = float(np.percentile(valid_conf, 40.0))
    confident_mask = finite & (confidence >= conf_thresh)
    da3_pts = world_points[confident_mask]

    # Compute camera-up rotation R_up
    c2w_matrices = []
    for w2c in extrinsics:
        if w2c.shape == (3, 4):
            hom = np.eye(4, dtype=w2c.dtype)
            hom[:3] = w2c
            w2c = hom
        c2w_matrices.append(np.linalg.inv(w2c))
    c2w_all = np.stack(c2w_matrices)
    cam_up_vectors = -c2w_all[:, :3, 1]
    mean_up = cam_up_vectors.mean(axis=0)
    world_up = mean_up / np.linalg.norm(mean_up)

    target_up = np.array([0.0, 1.0, 0.0], dtype=np.float32)
    v = np.cross(world_up, target_up)
    c = float(np.dot(world_up, target_up))
    s = float(np.linalg.norm(v))
    if s < 1e-6:
        R_up = np.diag([1.0, -1.0, -1.0]).astype(np.float32) if c < 0 else np.eye(3, dtype=np.float32)
    else:
        vx = np.array([[0.0, -v[2], v[1]], [v[2], 0.0, -v[0]], [-v[1], v[0], 0.0]], dtype=np.float32)
        R_up = (np.eye(3, dtype=np.float32) + vx + vx @ vx * ((1.0 - c) / (s ** 2))).astype(np.float32)

    da3_pts_up = da3_pts @ R_up.T

    # Horizontal Yaw Alignment via PCA in X-Z plane
    xz = da3_pts_up[:, [0, 2]] - np.median(da3_pts_up[:, [0, 2]], axis=0)
    cov = np.cov(xz, rowvar=False)
    eigvals, eigvecs = np.linalg.eigh(cov)
    primary = eigvecs[:, 1]
    yaw_angle = np.arctan2(primary[0], primary[1])

    def make_yaw(angle):
        ca, sa = np.cos(angle), np.sin(angle)
        return np.array([[ca, 0.0, sa], [0.0, 1.0, 0.0], [-sa, 0.0, ca]], dtype=np.float32)

    R_yaw_0 = make_yaw(-yaw_angle)
    R_yaw_180 = make_yaw(-yaw_angle + np.pi)

    prior = trimesh.load(prior_glb_path, force="mesh")
    prior_v = prior.vertices.copy()
    prior_v -= prior.bounds.mean(axis=0)
    prior_v[:, 1] -= prior_v[:, 1].min()

    prior_kdtree = cKDTree(prior_v[::5])
    scale_approx = 2.0 / max(float(np.max(np.ptp(da3_pts_up, axis=0))), 1e-6)
    score_0 = np.mean(prior_kdtree.query((da3_pts_up @ R_yaw_0.T)[::20] * scale_approx, k=1)[0])
    score_180 = np.mean(prior_kdtree.query((da3_pts_up @ R_yaw_180.T)[::20] * scale_approx, k=1)[0])
    R_yaw = R_yaw_0 if score_0 <= score_180 else R_yaw_180

    R_canon = (R_yaw @ R_up).astype(np.float32)
    da3_pts_canon = da3_pts @ R_canon.T

    # DA3 canonical bounding box
    low, high = np.percentile(da3_pts_canon, [1.0, 99.0], axis=0)
    da3_center = (low + high) * 0.5
    da3_pts_canon -= da3_center
    longest = float(np.max(high - low))
    scale = 2.0 / longest
    da3_pts_canon *= scale
    ground_y = float(np.min(da3_pts_canon[:, 1]))
    da3_pts_canon[:, 1] -= ground_y

    da3_bounds_low = da3_pts_canon.min(axis=0)
    da3_bounds_high = da3_pts_canon.max(axis=0)
    da3_extents = da3_bounds_high - da3_bounds_low

    # Scale and center prior mesh
    prior_extents = prior_v.max(axis=0) - prior_v.min(axis=0)
    scale_xyz = da3_extents / np.maximum(prior_extents, 1e-4)
    iso_scale = 2.0 / np.max(prior_extents)
    scale_xyz = np.clip(scale_xyz, iso_scale * 0.75, iso_scale * 1.35)
    prior_v *= scale_xyz
    prior_v[:, 1] -= prior_v[:, 1].min()

    prior_center = (prior_v.min(axis=0) + prior_v.max(axis=0)) * 0.5
    da3_canon_center = (da3_bounds_low + da3_bounds_high) * 0.5
    prior_v[:, [0, 2]] += (da3_canon_center[[0, 2]] - prior_center[[0, 2]])

    progress(0.30)
    log("Deforming observed prior surfaces to match photogrammetry...")

    # Inverse map to world space for camera projection
    v_canon = (prior_v + np.array([0.0, ground_y, 0.0])) / scale + da3_center
    v_world = v_canon @ R_canon

    # Segment classification by height and location on object:
    # - Mechanical base / wheels: lower 35% height
    # - Extremities (grill, bumpers, lights, front/rear fascia): outer 25% along depth and lower/mid height
    # - Broad body panels (doors, quarter panels, hood, roof): middle body
    y_max = float(prior_v[:, 1].max())
    z_ext = float(np.max(np.abs(prior_v[:, 2])))
    is_base_detail = prior_v[:, 1] < (y_max * 0.35)
    is_extremity_detail = (np.abs(prior_v[:, 2]) > (z_ext * 0.75)) & (prior_v[:, 1] < (y_max * 0.65))
    is_high_detail = is_base_detail | is_extremity_detail
    is_smooth_panel = ~is_high_detail

    # Sagittal bilateral symmetry plane (X <-> -X) across vehicle centerline:
    x_center = float((prior_v[:, 0].min() + prior_v[:, 0].max()) * 0.5)
    mirrored_v = prior_v.copy()
    mirrored_v[:, 0] = 2.0 * x_center - mirrored_v[:, 0]
    sym_tree = cKDTree(prior_v)
    sym_dist, sym_idx = sym_tree.query(mirrored_v, k=1)
    is_symmetric = sym_dist < 0.04

    vertex_displacements = np.zeros_like(prior_v)
    vertex_weights = np.zeros(len(prior_v), dtype=np.float32)

    # Vertex normals for clean orthogonal deformation (prevents shear spikes and horns)
    from scipy.ndimage import binary_erosion
    normals_canon = prior.vertex_normals.astype(np.float32)
    normals_world = normals_canon @ R_canon

    for i in range(frame_count):
        w2c = extrinsics[i]
        if w2c.shape == (3, 4):
            hom = np.eye(4, dtype=w2c.dtype)
            hom[:3] = w2c
            w2c = hom
        R_cam = w2c[:3, :3]
        t_cam = w2c[:3, 3]
        K = intrinsics[i]
        cam_pts = v_world @ R_cam.T + t_cam
        z = cam_pts[:, 2]

        in_front = z > 0.05
        u = np.rint(K[0, 0] * cam_pts[:, 0] / np.where(in_front, z, 1.0) + K[0, 2]).astype(np.int32)
        v_coord = np.rint(K[1, 1] * cam_pts[:, 1] / np.where(in_front, z, 1.0) + K[1, 2]).astype(np.int32)
        valid_px = in_front & (u >= 0) & (u < width) & (v_coord >= 0) & (v_coord < height)

        valid_indices = np.flatnonzero(valid_px)
        if not len(valid_indices):
            continue

        sample_u = u[valid_indices]
        sample_v = v_coord[valid_indices]
        # Erode mask to eliminate silhouette border bleeding
        eroded_mask = binary_erosion(masks[i], iterations=2)
        m_val = eroded_mask[sample_v, sample_u]
        d_val = depth[i][sample_v, sample_u]
        c_val = confidence[i][sample_v, sample_u]

        obs = m_val & np.isfinite(d_val) & (d_val > 0) & np.isfinite(c_val) & (c_val >= conf_thresh)
        if not np.any(obs):
            continue

        obs_indices = valid_indices[obs]
        obs_z = z[obs_indices]
        obs_d = d_val[obs]
        delta_z = obs_d - obs_z

        valid_residual = np.abs(delta_z) < 0.20
        if not np.any(valid_residual):
            continue

        obs_indices = obs_indices[valid_residual]
        delta_z = delta_z[valid_residual]
        obs_c = c_val[obs][valid_residual]

        cam_rays = (v_world[obs_indices] - c2w_all[i][:3, 3])
        ray_norms = np.linalg.norm(cam_rays, axis=1, keepdims=True)
        unit_rays = cam_rays / np.maximum(ray_norms, 1e-8)

        # Grazing angle filter: ignore surfaces angled > 75 degrees away from camera
        cos_theta = -np.sum(unit_rays * normals_world[obs_indices], axis=1)
        facing_camera = cos_theta > 0.25
        if not np.any(facing_camera):
            continue

        obs_indices = obs_indices[facing_camera]
        delta_z = delta_z[facing_camera]
        obs_c = obs_c[facing_camera]
        cos_theta = cos_theta[facing_camera]

        # Orthogonal normal displacement: projects along the surface normal rather than the camera ray.
        # This prevents lateral shearing, razor-thin slivers, and spikes completely.
        disp_scalar = (delta_z * scale) * cos_theta
        disp_canon = normals_canon[obs_indices] * disp_scalar[:, None]

        weight = (obs_c * cos_theta)[:, None] ** 2
        vertex_displacements[obs_indices] += disp_canon * weight
        vertex_weights[obs_indices] += weight.ravel()

    observed_mask = vertex_weights > 0
    pct_observed = (np.count_nonzero(observed_mask) / len(prior_v)) * 100
    log(f"Observed surfaces aligned ({pct_observed:.1f}% covered by photos). Smoothing seams...")
    progress(0.65)

    norm_disp = np.zeros_like(prior_v)
    norm_disp[observed_mask] = vertex_displacements[observed_mask] / vertex_weights[observed_mask, None]

    # Graph adjacency for surface diffusion, albedo filtering, and fairing
    edges = prior.edges_unique
    adj = lil_matrix((len(prior_v), len(prior_v)), dtype=np.float32)
    for u_idx, v_idx in edges:
        adj[u_idx, v_idx] = 1.0
        adj[v_idx, u_idx] = 1.0
    adj = adj.tocsr()
    deg = np.array(adj.sum(axis=1)).ravel()

    # ── BILATERAL SYMMETRY & ALBEDO-DECAL REJECTION FILTER ───────────────────────────
    # 1. On smooth body panels (doors, quarter panels, hood, roof):
    #    Separate macro low-frequency displacement from high-frequency decal steps.
    #    Graph diffusion over smooth panel vertices isolates the macro panel shape.
    smooth_disp = norm_disp.copy()
    for _ in range(8):
        neighbor_disp = (adj @ smooth_disp) / np.maximum(deg[:, None], 1.0)
        smooth_disp[is_smooth_panel] = 0.7 * neighbor_disp[is_smooth_panel] + 0.3 * smooth_disp[is_smooth_panel]

    # Discard high-frequency steps on smooth panels (decals, stickers, paint graphics)
    # while preserving crisp geometric relief on mechanical features (wheels, grill, bumper).
    filtered_disp = np.where(is_high_detail[:, None], norm_disp, smooth_disp)

    # 2. Bilateral Symmetry Consensus:
    #    Enforces mirror agreement across the vehicle's sagittal plane.
    for i in range(len(prior_v)):
        if not is_smooth_panel[i] or not is_symmetric[i]:
            continue
        j = sym_idx[i]
        if observed_mask[i] and observed_mask[j]:
            # Both sides observed: average normal displacement scalar
            n_i = normals_canon[i]
            n_j = normals_canon[j]
            n_j_ref = np.array([-n_j[0], n_j[1], n_j[2]], dtype=np.float32)
            d_i = np.dot(filtered_disp[i], n_i)
            d_j = np.dot(filtered_disp[j], n_j_ref)
            d_sym = 0.5 * (d_i + d_j)
            filtered_disp[i] = n_i * d_sym
        elif observed_mask[i] and not observed_mask[j]:
            # Single-side observation (e.g. driver side with decal):
            # Clamp displacement to low-frequency door curvature so decals cannot dent metal
            n_i = normals_canon[i]
            d_i = np.dot(filtered_disp[i], n_i)
            d_i_clamped = np.clip(d_i, -0.022, 0.022)
            filtered_disp[i] = n_i * d_i_clamped

    # Segment-adaptive displacement clamping:
    # High-detail features (wheels, bumper, grill) can deform up to 0.065 to capture spokes/recesses
    # Smooth body panels (doors, roof) clamped to 0.025 for sleek sheet metal
    disp_mags = np.linalg.norm(filtered_disp, axis=1)
    max_steps = np.where(is_high_detail, 0.065, 0.025)
    over_limit = disp_mags > max_steps
    filtered_disp[over_limit] *= (max_steps[over_limit, None] / disp_mags[over_limit, None])

    deformed_v = prior_v + filtered_disp

    # Boundary Laplacian smoothing + Taubin surface fairing
    blend_weight = np.clip(1.0 - (vertex_weights / (np.percentile(vertex_weights[observed_mask], 75) + 1e-6)), 0.0, 1.0)
    for _ in range(4):
        neighbor_mean = (adj @ deformed_v) / np.maximum(deg[:, None], 1.0)
        transition_mask = (blend_weight > 0.05) & (blend_weight < 0.95)
        deformed_v[transition_mask] = 0.5 * deformed_v[transition_mask] + 0.5 * neighbor_mean[transition_mask]

    # Segment-aware Taubin volume-preserving fairing:
    # Stronger on smooth body panels to flatten patch stepping, gentle on high-detail zones
    lmbda_base = 0.28
    mu_base = -0.30
    for _ in range(4):
        lap = (adj @ deformed_v) / np.maximum(deg[:, None], 1.0) - deformed_v
        step_factor = np.where(is_high_detail, 0.4, 1.0)[:, None]
        deformed_v += (lmbda_base * step_factor) * lap
        lap2 = (adj @ deformed_v) / np.maximum(deg[:, None], 1.0) - deformed_v
        deformed_v += (mu_base * step_factor) * lap2

    deformed_v[:, 1] -= deformed_v[:, 1].min()

    # Watertight clean-up and primary component isolation
    fused_mesh = trimesh.Trimesh(vertices=deformed_v, faces=prior.faces, process=True)
    parts = fused_mesh.split(only_watertight=False)
    if parts:
        fused_mesh = max(parts, key=lambda p: len(p.faces))
    trimesh.repair.fill_holes(fused_mesh)
    trimesh.repair.fix_normals(fused_mesh)

    fused_mesh.export(output_glb_path)
    verified = trimesh.load(output_glb_path, force="mesh")
    validate_reconstruction_mesh(verified)
    progress(1.0)

    diagnostics = {
        "pipeline": "genie_fusion_hybrid",
        "camera_count": frame_count,
        "mesh_vertices": len(verified.vertices),
        "mesh_faces": len(verified.faces),
        "mesh_watertight": bool(verified.is_watertight),
        "pct_surface_observed": round(pct_observed, 1),
    }
    log(f"Genie Fusion complete: {len(verified.vertices)} vertices, watertight={verified.is_watertight}.")
    return diagnostics


def run_legacy_reconstruction(
    image_paths: list[str],
    output_path: str,
    *,
    mask_paths: list[str] | None = None,
    voxel_resolution: int = 256,
    octree_res: int = 256,
    steps: int = 30,
    guidance: float = 7.5,
    log: Callable[[str], None] = lambda _message: None,
    progress: Callable[[float], None] = lambda _value: None,
    check_cancel: Callable[..., None] = lambda *_args: None,
) -> dict:
    """End-to-end hybrid reconstruction runner coordinating isolated steps."""
    from genie3d_api.isolated_worker import run_isolated

    started = time.perf_counter()
    work_dir = Path(output_path).parent / "fusion_temp"
    work_dir.mkdir(parents=True, exist_ok=True)
    evidence_cache = str(work_dir / f"evidence_{Path(output_path).stem}.npz")
    prior_glb = str(work_dir / f"prior_{Path(output_path).stem}.glb")

    try:
        # Step 1: DA3 Photogrammetry in isolated child
        check_cancel()
        log("Phase 1/3: Extracting multi-view photogrammetry evidence (DA3)...")
        run_isolated(
            "genie3d_api.fusion_pipeline:extract_da3_evidence_isolated",
            args=[image_paths, evidence_cache],
            kwargs={"mask_paths": mask_paths},
            log=log,
            progress=lambda v: progress(0.0 + v * 0.35),
            check_cancel=check_cancel,
        )

        # Step 2: Select best view and run Hunyuan prior in isolated child
        check_cancel()
        primary_input = (mask_paths[0] if mask_paths else image_paths[0])
        log(f"Phase 2/3: Generating organic 3D shape prior from primary photo (Hunyuan 3D 2.1)...")
        run_isolated(
            "genie3d_api.fusion_pipeline:generate_hunyuan_prior_isolated",
            args=[primary_input, prior_glb],
            kwargs={"octree_res": octree_res, "steps": steps, "guidance": guidance},
            log=log,
            progress=lambda v: progress(0.35 + v * 0.40),
            check_cancel=check_cancel,
        )

        # Step 3: Fusing photogrammetry with generative shape prior
        check_cancel()
        log("Phase 3/3: Fusing observed photogrammetry with shape prior...")
        diagnostics = fuse_evidence_and_prior(
            evidence_cache, prior_glb, output_path,
            log=log,
            progress=lambda v: progress(0.75 + v * 0.25),
        )
        diagnostics["elapsed_seconds"] = round(time.perf_counter() - started, 2)

        # Save diagnostics JSON
        diag_path = Path(output_path).with_suffix(".diagnostics.json")
        diag_path.write_text(json.dumps(diagnostics, indent=2), encoding="utf-8")
        return diagnostics

    finally:
        # Clean up temporary caches
        if os.path.exists(evidence_cache):
            try: os.unlink(evidence_cache)
            except OSError: pass
        if os.path.exists(prior_glb):
            try: os.unlink(prior_glb)
            except OSError: pass
        try: os.rmdir(work_dir)
        except OSError: pass
