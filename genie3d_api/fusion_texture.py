"""Bounded CPU photo projection onto UVs. Generated colors fill unsupported texels only."""
from __future__ import annotations
import numpy as np
import trimesh
from PIL import Image
from scipy.ndimage import distance_transform_edt
from genie3d_api.fusion_evidence import project, render_depth


def paint_fallback_isolated(mesh_path, image_path, output_path, *, log=lambda m: None,
                            progress=lambda v: None, check_cancel=lambda: None):
    from genie3d_api.gen_runner import load_texture_pipeline, validate_textured_glb
    from genie3d_api.fusion_capabilities import texture_model_root
    check_cancel()
    from genie3d_api.surfaces.document import load_mesh,capture_controls,retain_controls
    from pathlib import Path
    mesh = load_mesh(Path(mesh_path).read_bytes())
    surface_snapshot=capture_controls(mesh)
    with Image.open(image_path) as im:
        image = im.convert("RGBA")
    pipeline = load_texture_pipeline(log_fn=log, model_path=str(texture_model_root()))
    result = pipeline(mesh, image=image)
    retain_controls(surface_snapshot,result)
    check_cancel()
    result.export(output_path)
    validate_textured_glb(output_path)
    progress(1)
    return {"path": str(output_path), "multiview_seed": 0, "delight_seed": 42,
            "seed_control": "upstream fixed seeds", "generated_atlas_resolution": pipeline.config.texture_size}


def bake_photos(mesh, evidence, source_paths, resolution=2048, check_cancel=lambda: None):
    import tempfile
    # Large photo sets use a disposable disk-backed RGB cache. Decoding happens
    # once per source, and the OS can evict pages instead of pinning all originals.
    with tempfile.TemporaryDirectory(prefix="genie-photo-atlas-") as cache:
        return _bake_photos(mesh, evidence, source_paths, resolution, check_cancel, cache)


def _bake_photos(mesh, evidence, source_paths, resolution, check_cancel, cache):
    import xatlas
    from pathlib import Path
    metadata=dict(mesh.metadata)
    fallback = None
    if getattr(mesh.visual, "uv", None) is not None:
        uv = np.asarray(mesh.visual.uv)
        vertices, faces = np.asarray(mesh.vertices), np.asarray(mesh.faces)
        material = mesh.visual.material
        fallback = getattr(material, "baseColorTexture", None)
        if fallback is None:
            fallback = getattr(material, "image", None)
    else:
        mapping, faces, uv = xatlas.parametrize(np.asarray(mesh.vertices, np.float32), np.asarray(mesh.faces, np.uint32))
        vertices = np.asarray(mesh.vertices)[mapping]
    colors = (np.asarray(fallback.convert("RGB").resize((resolution, resolution))).copy()
              if fallback is not None else np.full((resolution, resolution, 3), 160, np.uint8))
    occupied = np.zeros((resolution, resolution), bool)
    supported = np.zeros_like(occupied)
    h, w = evidence.depth.shape[1:] if evidence is not None else (1, 1)
    view_data = []
    errors = []
    seen = set()
    for i, path in enumerate(source_paths):
        if evidence.source_ids[i] in seen:
            continue
        seen.add(evidence.source_ids[i])
        with Image.open(path) as im:
            filename = Path(cache)/f"source-{i}.npy"
            decoded = np.lib.format.open_memmap(filename, mode="w+", dtype=np.uint8, shape=(im.height, im.width, 3))
            decoded[:] = np.asarray(im.convert("RGB"))
            decoded.flush()
            del decoded
        rgb = np.load(filename, mmap_mode="r", allow_pickle=False)
        visible = render_depth(mesh, evidence.intrinsics[i], evidence.extrinsics[i], (h, w))
        transform = evidence.pixel_transforms[i] if evidence.pixel_transforms is not None else np.eye(3)
        view_data.append((i, rgb, visible, np.linalg.inv(transform)))
        errors.append({"source_id": str(evidence.source_ids[i]), "samples": 0,
                       "absolute_rgb_error": 0., "balanced_absolute_rgb_error": 0.})
    # Robust global exposure compensation only; no geometric transfer of image edges.
    medians = np.array([np.median(rgb.reshape(-1, 3)[::16], axis=0) for _, rgb, _, _ in view_data])
    target = np.median(medians, axis=0) if len(medians) else np.ones(3)
    gains = np.clip(target/np.maximum(medians, 1), 0.8, 1.25)
    uv_px = uv*np.array([resolution-1, resolution-1])
    uv_px[:, 1] = resolution-1-uv_px[:, 1]
    for fi, face in enumerate(faces):
        if fi % 512 == 0:
            check_cancel()
        p = uv_px[face]
        lo = np.maximum(np.floor(p.min(0)).astype(int), 0)
        hi = np.minimum(np.ceil(p.max(0)).astype(int), resolution-1)
        a, b, c = p
        den = (b[1]-c[1])*(a[0]-c[0])+(c[0]-b[0])*(a[1]-c[1])
        if abs(den) < 1e-9 or np.any(lo > hi):
            continue
        # Tiles prevent very large UV faces from creating full-atlas float buffers.
        for y0 in range(lo[1], hi[1]+1, 64):
            yy, xx = np.mgrid[y0:min(y0+64, hi[1]+1), lo[0]:hi[0]+1]
            wa = ((b[1]-c[1])*(xx-c[0])+(c[0]-b[0])*(yy-c[1]))/den
            wb = ((c[1]-a[1])*(xx-c[0])+(a[0]-c[0])*(yy-c[1]))/den
            wc = 1-wa-wb
            valid = (wa >= 0) & (wb >= 0) & (wc >= 0)
            if not valid.any():
                continue
            ax, ay = xx[valid], yy[valid]
            occupied[ay, ax] = True
            bary = np.column_stack([wa[valid], wb[valid], wc[valid]])
            points = bary@vertices[face]
            normal = np.cross(vertices[face[1]]-vertices[face[0]], vertices[face[2]]-vertices[face[0]])
            normal /= max(np.linalg.norm(normal), 1e-9)
            total = np.zeros((len(points), 3))
            weights = np.zeros(len(points))
            contributions = []
            for vi, (i, rgb, visible, inverse) in enumerate(view_data):
                pix, z = project(points, evidence.intrinsics[i], evidence.extrinsics[i])
                xy = np.rint(pix).astype(int)
                good = (z > 0) & (xy[:, 0] >= 0) & (xy[:, 0] < w) & (xy[:, 1] >= 0) & (xy[:, 1] < h)
                ids = np.flatnonzero(good)
                x, y = xy[ids].T
                measured = evidence.depth[i, y, x]
                good_z = evidence.masks[i, y, x] & (visible[y, x] > 0) & (measured > 0)
                good_z &= np.abs(visible[y, x]-z[ids]) < np.maximum(0.01*z[ids], 1e-4)
                good_z &= np.abs(measured-z[ids]) < np.maximum(0.03*z[ids], 1e-4)
                if evidence.conflict is not None:
                    good_z &= evidence.conflict[i, y, x] == 0
                ids = ids[good_z]
                source_uv = np.column_stack([pix[ids], np.ones(len(ids))])@inverse.T
                sx, sy = np.rint(source_uv[:, :2]).astype(int).T
                valid_rgb = (sx >= 0) & (sx < rgb.shape[1]) & (sy >= 0) & (sy < rgb.shape[0])
                ids, sx, sy = ids[valid_rgb], sx[valid_rgb], sy[valid_rgb]
                center = -evidence.extrinsics[i, :3, :3].T@evidence.extrinsics[i, :3, 3]
                direction = center-points[ids]
                direction /= np.maximum(np.linalg.norm(direction, axis=1, keepdims=True), 1e-9)
                weight = np.clip(direction@normal, 0, 1)**4
                total[ids] += rgb[sy, sx]*gains[vi]*weight[:, None]
                weights[ids] += weight
                used = weight > 1e-5
                contributions.append((vi, ids[used], rgb[sy[used], sx[used]].astype(float)))
            good = weights > 1e-5
            colors[ay[good], ax[good]] = np.clip(total[good]/weights[good, None], 0, 255).astype(np.uint8)
            supported[ay[good], ax[good]] = True
            for vi, ids, source_color in contributions:
                rendered_color = colors[ay[ids], ax[ids]].astype(float)
                errors[vi]["samples"] += len(ids)
                errors[vi]["absolute_rgb_error"] += float(np.abs(rendered_color-source_color).sum())
                errors[vi]["balanced_absolute_rgb_error"] += float(np.abs(rendered_color-np.clip(source_color*gains[vi], 0, 255)).sum())
    if occupied.any():
        distance, nearest = distance_transform_edt(~occupied, return_indices=True)
        pad = (~occupied) & (distance <= 4)
        colors[pad] = colors[nearest[0][pad], nearest[1][pad]]
    mesh = trimesh.Trimesh(vertices, faces, process=False)
    mesh.metadata.update(metadata)
    mesh.visual = trimesh.visual.texture.TextureVisuals(uv=uv,
        material=trimesh.visual.material.PBRMaterial(baseColorTexture=Image.fromarray(colors), metallicFactor=0, roughnessFactor=1))
    for error in errors:
        for key in ("absolute_rgb_error", "balanced_absolute_rgb_error"):
            error[key] = error[key]/(3*error["samples"]) if error["samples"] else None
    return mesh, {"atlas_resolution": resolution, "photo_texel_fraction": float(supported.sum()/max(1, occupied.sum())),
                  "texture_reprojection": {"kind": "in-sample mean absolute RGB error, 0-255; not held-out validation", "views": errors},
                  "unsupported_fill": "generated" if fallback is not None else "neutral", "support_mask": supported}
