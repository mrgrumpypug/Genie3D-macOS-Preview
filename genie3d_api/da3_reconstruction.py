"""Depth Anything 3 unordered-photo reconstruction with real mesh extraction."""
from __future__ import annotations

import gc
import json
import sys
import time
from pathlib import Path
from typing import Callable

import numpy as np
from genie3d_api.error_formatter import ReconstructionQualityError
from genie3d_api.device_utils import best_torch_device, empty_device_cache

ROOT = Path(__file__).resolve().parents[1]
from genie3d_api.runtime_paths import WEIGHTS
MODEL_DIR = WEIGHTS / 'da3-base'
DA3_SRC = ROOT / "models" / "DepthAnythingV3" / "src"
if DA3_SRC.is_dir() and str(DA3_SRC) not in sys.path:
    sys.path.insert(0, str(DA3_SRC))


def _memory_megabytes() -> float:
    try:
        import psutil
        info = psutil.Process().memory_info()
        return float(getattr(info, "peak_wset", info.rss)) / (1024 * 1024)
    except Exception:
        return 0.0


def _prepare_square_photos(
    image_paths: list[str],
    mask_paths: list[str] | None = None,
    target_size: int = 504,
):
    """Prepare original RGB views and spatially aligned reviewed object masks."""
    from PIL import Image

    if mask_paths is not None and len(mask_paths) != len(image_paths):
        raise ValueError("Each source photo must have one matching reviewed subject mask.")
    photos = []
    masks = []
    for index, image_path in enumerate(image_paths):
        with Image.open(image_path) as source:
            rgba = source.convert("RGBA")
        mask_path = mask_paths[index] if mask_paths is not None else image_path
        with Image.open(mask_path) as mask_source:
            mask_rgba = mask_source.convert("RGBA")
        if mask_rgba.size != rgba.size:
            mask_rgba = mask_rgba.resize(rgba.size, Image.Resampling.LANCZOS)
        alpha = mask_rgba.getchannel("A")
        longest = max(rgba.size)
        scale = target_size / max(longest, 1)
        size = tuple(max(1, int(round(value * scale))) for value in rgba.size)
        rgba = rgba.resize(size, Image.Resampling.LANCZOS)
        alpha = alpha.resize(size, Image.Resampling.LANCZOS)
        offset = ((target_size - size[0]) // 2, (target_size - size[1]) // 2)
        canvas = Image.new("RGB", (target_size, target_size), (255, 255, 255))
        if mask_paths is None:
            legacy_canvas = Image.new("RGBA", (target_size, target_size), (255, 255, 255, 255))
            legacy_canvas.alpha_composite(rgba, offset)
            canvas = legacy_canvas.convert("RGB")
        else:
            canvas.paste(rgba.convert("RGB"), offset)
        mask = Image.new("L", (target_size, target_size), 0)
        mask.paste(alpha, offset)
        photos.append(canvas)
        masks.append(np.asarray(mask, dtype=np.uint8) >= 64)
    return photos, np.stack(masks)


def _load_model(weights_path: Path, device: str):
    import torch
    from safetensors.torch import load_file
    from depth_anything_3.cfg import create_object, load_config
    from depth_anything_3.registry import MODEL_REGISTRY

    if not weights_path.is_file():
        raise FileNotFoundError(
            "DA3-BASE is not installed. Run scripts/download_models.ps1 -Model da3-base."
        )
    config = load_config(MODEL_REGISTRY["da3-base"])
    model = create_object(config)
    state = load_file(str(weights_path), device="cpu")
    result = model.load_state_dict(
        {key.removeprefix("model."): value for key, value in state.items()}, strict=False
    )
    allowed_missing_prefix = "head.scratch.output_conv2_aux."
    disallowed_missing = [key for key in result.missing_keys if not key.startswith(allowed_missing_prefix)]
    if disallowed_missing or result.unexpected_keys:
        raise RuntimeError(
            "DA3 checkpoint does not match the runtime architecture: "
            f"missing={disallowed_missing}, unexpected={result.unexpected_keys}"
        )
    del state
    model.eval()
    return model.to(device)


def _depths_to_world_points(depth: np.ndarray, intrinsics: np.ndarray, extrinsics: np.ndarray) -> np.ndarray:
    """Back-project DA3 depth through its estimated OpenCV world-to-camera poses."""
    frame_count, height, width = depth.shape
    u, v = np.meshgrid(np.arange(width), np.arange(height))
    pixels = np.stack((u, v, np.ones_like(u)), axis=-1).reshape(-1, 3)
    frames = []
    for index in range(frame_count):
        inverse_k = np.linalg.inv(intrinsics[index])
        w2c = extrinsics[index]
        if w2c.shape == (3, 4):
            homogeneous = np.eye(4, dtype=w2c.dtype)
            homogeneous[:3] = w2c
            w2c = homogeneous
        c2w = np.linalg.inv(w2c)
        camera = (inverse_k @ pixels.T) * depth[index].reshape(1, -1)
        world = (c2w @ np.vstack((camera, np.ones((1, camera.shape[1])))))[:3].T
        frames.append(world.reshape(height, width, 3).astype(np.float32))
    return np.stack(frames)


def validate_reconstruction_mesh(mesh) -> dict:
    """Reject gross voxel-shell artifacts; passing is not proof of shape fidelity."""
    if not mesh.is_watertight or not mesh.is_winding_consistent or not mesh.is_volume:
        raise ReconstructionQualityError("Photo reconstruction did not produce a consistent closed surface.")
    # A closed connected orientable surface has Euler characteristic 2 - 2g.
    # Sparse depth-point voxelization can be 'watertight' with hundreds of handles.
    # This conservative bound is a failure alarm, not an object-shape classifier.
    components = mesh.split(only_watertight=False)
    handles = sum(max(0, (2 - int(part.euler_number)) // 2) for part in components)
    if handles > 64:
        raise ReconstructionQualityError(
            f"Photo reconstruction failed geometry validation ({handles} artificial surface tunnels). "
            "The depth samples could not be fused into a reliable object surface. "
            "No usable mesh was generated; this is not fixed by increasing resolution."
        )
    return {"surface_handles": handles, "surface_components": len(components)}


def fuse_depths_to_printable_mesh(
    depth: np.ndarray,
    intrinsics: np.ndarray,
    extrinsics: np.ndarray,
    confidence: np.ndarray,
    object_masks: np.ndarray,
    *,
    confidence_percentile: float = 40.0,
    voxel_resolution: int = 192,
    normalize_output: bool = True,
):
    """Fuse depths; standalone output is normalized, fusion can retain raw world.

    Raw coordinates share the supplied camera frame and uncalibrated scale.
    They must be retained when comparing registered generative detail surfaces.
    """
    import trimesh
    from skimage.measure import marching_cubes

    if depth.ndim != 3:
        raise ValueError(f"Unexpected DA3 depth shape: {depth.shape}")
    if confidence.shape != depth.shape or object_masks.shape != depth.shape:
        raise ValueError("DA3 depth, confidence, and object masks do not align.")
    if intrinsics.shape != (len(depth), 3, 3) or extrinsics.shape[0] != len(depth):
        raise ValueError("DA3 cameras do not align with the reconstructed views.")

    world_points = _depths_to_world_points(depth, intrinsics, extrinsics)
    finite = (
        np.isfinite(world_points).all(axis=-1)
        & np.isfinite(depth)
        & (depth > 0)
        & np.isfinite(confidence)
        & object_masks
    )
    valid_confidence = confidence[finite]
    if valid_confidence.size < 500:
        raise ValueError("Too little overlapping object geometry was reconstructed.")
    threshold = float(np.percentile(valid_confidence, np.clip(confidence_percentile, 0, 99)))
    points = world_points[finite & (confidence >= threshold)].astype(np.float32, copy=False)
    if len(points) < 500:
        raise ValueError("DA3 did not produce enough confident object points for a mesh.")

    low, high = np.percentile(points, [1.0, 99.0], axis=0)
    span = high - low
    center = (low + high) * 0.5
    longest = float(np.max(span))
    if not np.isfinite(longest) or longest <= 1e-8:
        raise ValueError("DA3 geometry collapsed to an invalid scale.")
    side = longest * 1.25
    volume_low = center - side * 0.5
    resolution = int(np.clip(voxel_resolution, 64, 512))
    voxel_size = side / resolution
    truncation = voxel_size * 4.0
    voxel_count = resolution ** 3
    field = np.full(voxel_count, -1.0, dtype=np.float32)
    observation_count = np.zeros(voxel_count, dtype=np.uint8)
    plane = resolution * resolution
    batch_size = 262_144

    for frame_index in range(len(depth)):
        w2c = extrinsics[frame_index]
        if w2c.shape == (3, 4):
            homogeneous = np.eye(4, dtype=w2c.dtype)
            homogeneous[:3] = w2c
            w2c = homogeneous
        rotation = w2c[:3, :3].astype(np.float32, copy=False)
        translation = w2c[:3, 3].astype(np.float32, copy=False)
        k = intrinsics[frame_index]
        frame_depth = depth[frame_index]
        frame_confidence = confidence[frame_index]
        frame_mask = object_masks[frame_index]
        height, width = frame_depth.shape

        for start in range(0, voxel_count, batch_size):
            stop = min(start + batch_size, voxel_count)
            linear = np.arange(start, stop, dtype=np.int64)
            ix = linear // plane
            remainder = linear - ix * plane
            iy = remainder // resolution
            iz = remainder - iy * resolution
            world = volume_low + (np.column_stack((ix, iy, iz)).astype(np.float32) + 0.5) * voxel_size
            camera = world @ rotation.T + translation
            z = camera[:, 2]
            in_front = z > 1e-6
            safe_z = np.where(in_front, z, 1.0)
            u = np.rint(k[0, 0] * camera[:, 0] / safe_z + k[0, 2]).astype(np.int32)
            v = np.rint(k[1, 1] * camera[:, 1] / safe_z + k[1, 2]).astype(np.int32)
            projected = in_front & (u >= 0) & (u < width) & (v >= 0) & (v < height)
            if not np.any(projected):
                continue

            local = np.flatnonzero(projected)
            sample_u = u[local]
            sample_v = v[local]
            mask_sample = frame_mask[sample_v, sample_u]
            depth_sample = frame_depth[sample_v, sample_u]
            confidence_sample = frame_confidence[sample_v, sample_u]
            reliable_surface = (
                mask_sample
                & np.isfinite(depth_sample)
                & (depth_sample > 0)
                & np.isfinite(confidence_sample)
                & (confidence_sample >= threshold)
            )

            values = np.ones(len(local), dtype=np.float32)
            if np.any(reliable_surface):
                signed_distance = (depth_sample[reliable_surface] - z[local][reliable_surface]) / truncation
                values[reliable_surface] = np.clip(signed_distance, -1.0, 1.0)
            constrained = (~mask_sample) | reliable_surface
            destination = linear[local[constrained]]
            field[destination] = np.maximum(field[destination], values[constrained])
            observation_count[destination] += 1

    field[observation_count < min(2, len(depth))] = 1.0
    field = field.reshape((resolution, resolution, resolution))
    # Keep the zero crossing away from the finite integration boundary so
    # marching cubes cannot emit an open surface clipped by the volume box.
    field[[0, -1], :, :] = 1.0
    field[:, [0, -1], :] = 1.0
    field[:, :, [0, -1]] = 1.0
    from scipy.ndimage import gaussian_filter
    # Keep smoothing approximately constant in world units when users request
    # denser extraction; otherwise higher settings reintroduce voxel tunnels.
    field = gaussian_filter(field, sigma=max(0.6, 0.6 * resolution / 128.0), mode="nearest")
    if float(np.min(field)) >= 0 or float(np.max(field)) <= 0:
        raise ReconstructionQualityError(
            "Photo reconstruction could not find a consistent object volume across the supplied views."
        )

    vertices, faces, _, _ = marching_cubes(
        field, level=0.0, spacing=(voxel_size, voxel_size, voxel_size),
        allow_degenerate=False,
    )
    vertices += volume_low + voxel_size * 0.5
    mesh = trimesh.Trimesh(vertices=vertices, faces=faces, process=False)
    components = mesh.split(only_watertight=False)
    if components:
        largest = max(components, key=lambda item: float(item.area))
        retained = float(largest.area) / max(float(mesh.area), 1e-12)
        if retained < 0.85:
            raise ReconstructionQualityError(
                "Photo reconstruction could not combine the depth estimates into one reliable object. "
                "The fragmented result was rejected. Your photos and selections are preserved; "
                "repeating the same run will not repair this reconstruction failure."
            )
        mesh = largest
    mesh.remove_unreferenced_vertices()
    trimesh.repair.fix_normals(mesh)
    if not mesh.is_watertight:
        trimesh.repair.fill_holes(mesh)
    if len(mesh.vertices) < 50 or len(mesh.faces) < 80:
        raise ValueError("Mesh extraction produced insufficient geometry.")
    if not mesh.is_watertight:
        edge_counts = np.bincount(mesh.edges_unique_inverse)
        boundary_edges = int(np.count_nonzero(edge_counts == 1))
        nonmanifold_edges = int(np.count_nonzero(edge_counts > 2))
        raise ValueError(
            "Mesh extraction did not produce a watertight surface "
            f"({boundary_edges} boundary, {nonmanifold_edges} non-manifold edges)."
        )
    validate_reconstruction_mesh(mesh)

    if not normalize_output:
        return mesh

    # Reorient so the photographer's upright camera orientation maps to +Y up in the viewer.
    # In OpenCV camera space, +Y is DOWN (towards ground), so camera-up is -Y_cam = [0, -1, 0].
    # In world space, camera-up is c2w[:3, :3] @ [0, -1, 0] = -c2w[:3, 1].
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
    up_norm = float(np.linalg.norm(mean_up))
    if up_norm >= 0.1:
        world_up = (mean_up / up_norm).astype(np.float32)
        target_up = np.array([0.0, 1.0, 0.0], dtype=np.float32)
        v = np.cross(world_up, target_up)
        c = float(np.dot(world_up, target_up))
        s = float(np.linalg.norm(v))
        if s < 1e-6:
            if c < 0:
                R_up = np.diag([1.0, -1.0, -1.0]).astype(np.float32)
            else:
                R_up = np.eye(3, dtype=np.float32)
        else:
            vx = np.array([[0.0, -v[2], v[1]], [v[2], 0.0, -v[0]], [-v[1], v[0], 0.0]], dtype=np.float32)
            R_up = (np.eye(3, dtype=np.float32) + vx + vx @ vx * ((1.0 - c) / (s ** 2))).astype(np.float32)
        T_up = np.eye(4, dtype=np.float32)
        T_up[:3, :3] = R_up
        mesh.apply_transform(T_up)

    mesh.apply_translation(-mesh.bounds.mean(axis=0))
    mesh_extent = float(np.max(mesh.extents))
    if not np.isfinite(mesh_extent) or mesh_extent <= 1e-8:
        raise ValueError("Fused mesh collapsed to an invalid scale.")
    mesh.apply_scale(2.0 / mesh_extent)
    mesh.apply_translation(-mesh.bounds.mean(axis=0))
    mesh.apply_translation((0.0, -float(mesh.bounds[0, 1]), 0.0))
    return mesh


def reconstruct_to_mesh(
    image_paths: list[str],
    output_path: str,
    *,
    mask_paths: list[str] | None = None,
    voxel_resolution: int = 192,
    confidence_percentile: float = 40.0,
    log: Callable[[str], None] = lambda _message: None,
    progress: Callable[[float], None] = lambda _value: None,
    check_cancel: Callable[..., None] = lambda *_args: None,
) -> dict:
    import torch
    import trimesh
    from depth_anything_3.utils.io.input_processor import InputProcessor
    from depth_anything_3.utils.io.output_processor import OutputProcessor

    if not 2 <= len(image_paths) <= 20:
        raise ValueError("DA3 reconstruction requires two to twenty photos.")
    device = best_torch_device()
    if device not in ("cuda", "mps"):
        raise RuntimeError("DA3 reconstruction requires an NVIDIA CUDA or Apple Silicon MPS GPU.")

    started = time.perf_counter()
    if device == "cuda":
        torch.cuda.reset_peak_memory_stats()
    weights_path = MODEL_DIR / "model.safetensors"
    diagnostics = {
        "model": "depth-anything/DA3-BASE",
        "model_bytes": weights_path.stat().st_size if weights_path.is_file() else 0,
        "input_count": len(image_paths),
        "input_resolution": 504,
    }
    model = images = raw_output = None
    try:
        check_cancel()
        log("Loading Depth Anything 3 Base...")
        progress(0.08)
        model = _load_model(weights_path, device)
        check_cancel()

        log(f"Preprocessing {len(image_paths)} unordered object photos at 504 px...")
        photos, masks = _prepare_square_photos(image_paths, mask_paths)
        images_cpu, _, _ = InputProcessor()(
            photos, process_res=504, process_res_method="upper_bound_resize",
            num_workers=1, sequential=True,
        )
        images = images_cpu.to(device, non_blocking=False)[None].float()
        progress(0.20)

        log("Estimating camera poses, intrinsics, and consistent multi-view depth...")
        dtype = torch.bfloat16 if (device == "cuda" and torch.cuda.is_bf16_supported()) else torch.float16
        with torch.inference_mode(), torch.autocast(device, dtype=dtype):
            raw_output = model(images, None, None, [], False, False, "saddle_balanced")
        prediction = OutputProcessor()(raw_output)
        if prediction.extrinsics is None or prediction.intrinsics is None or prediction.conf is None:
            raise ValueError("DA3 did not return the required cameras and confidence maps.")
        confidence = prediction.conf.astype(np.float32, copy=False)
        camera_count = int(len(prediction.extrinsics))
        progress(0.66)

        raw_output = None
        images = None
        model = None
        gc.collect()
        empty_device_cache()
        post_model_release_vram_mb = round(
            torch.cuda.memory_allocated() / (1024 * 1024), 1
        ) if device == "cuda" else 0.0

        log("Fusing confident object geometry into a watertight triangle mesh...")
        mesh = fuse_depths_to_printable_mesh(
            prediction.depth, prediction.intrinsics, prediction.extrinsics,
            confidence, masks,
            confidence_percentile=confidence_percentile,
            voxel_resolution=voxel_resolution,
        )
        progress(0.90)
        mesh.visual = trimesh.visual.TextureVisuals(
            material=trimesh.visual.material.PBRMaterial(
                baseColorFactor=[0.6, 0.64, 0.7, 1.0],
                roughnessFactor=0.65,
                metallicFactor=0.05,
            )
        )
        mesh.export(output_path)
        verified = trimesh.load(output_path, force="mesh")
        if len(verified.vertices) < 50 or len(verified.faces) < 80:
            raise ValueError("Exported DA3 mesh failed Genie3D geometry verification.")
        quality = validate_reconstruction_mesh(verified)
        progress(1.0)

        diagnostics.update({
            **quality,
            "camera_count": camera_count,
            "fusion_resolution": int(np.clip(voxel_resolution, 64, 512)),
            "peak_vram_mb": round(torch.cuda.max_memory_allocated() / (1024 * 1024), 1) if device == "cuda" else 0.0,
            "post_model_release_vram_mb": post_model_release_vram_mb,
            "peak_process_ram_mb": round(_memory_megabytes(), 1),
            "elapsed_seconds": round(time.perf_counter() - started, 2),
            "mesh_vertices": int(len(verified.vertices)),
            "mesh_faces": int(len(verified.faces)),
            "mesh_watertight": bool(verified.is_watertight),
            "pipeline_handoff": "verified_glb_mesh",
        })
        Path(output_path).with_suffix(".diagnostics.json").write_text(
            json.dumps(diagnostics, indent=2), encoding="utf-8"
        )
        log(
            f"Mesh verified: {diagnostics['mesh_vertices']} vertices, "
            f"{diagnostics['mesh_faces']} faces, watertight={diagnostics['mesh_watertight']}."
        )
        return diagnostics
    finally:
        raw_output = None
        images = None
        model = None
        gc.collect()
        empty_device_cache()
