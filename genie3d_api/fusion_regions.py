"""Regional 2.1 candidate selection and bounded candidate-surface stitching.

Candidate IDs describe geometry ownership, never independent photo support.
The camera-space maps remain inspectable; conflicting depths are selected rather
than averaged. Anchor triangles retain unsupported surface detail; coarse
occupancy is used only to classify space far from the surface.
"""
from __future__ import annotations

import numpy as np
import trimesh
from scipy.ndimage import distance_transform_edt, map_coordinates, uniform_filter
from scipy.spatial import cKDTree

from genie3d_api.fusion_evidence import backproject, project, render_depth
from genie3d_api.error_formatter import ReconstructionQualityError

REGIONAL_REVISION = "coverage-cells-v1"


def complementary_views(evidence, maximum=4):
    """Deterministic camera-direction diversity, with foreground area as quality tie-break."""
    unique = {}
    for i, sid in enumerate(evidence.source_ids):
        if evidence.masks[i].any():
            unique.setdefault(sid, i)
    available = list(unique.values())
    if not available:
        raise ReconstructionQualityError("No foreground view for shape candidates.")
    areas = evidence.masks.reshape(len(evidence.depth), -1).sum(1)
    # Camera viewing axes give a scale/translation-independent diversity measure.
    directions = evidence.extrinsics[:, 2, :3]
    selected = [min(available, key=lambda i: (-areas[i], evidence.source_ids[i]))]
    while len(selected) < min(maximum, len(available)):
        remaining = [i for i in available if i not in selected]
        chosen = max(remaining, key=lambda i: (
            float(np.min(1-directions[selected]@directions[i])) * np.sqrt(areas[i]/max(areas)),
            int(areas[i]), evidence.source_ids[i]))
        selected.append(chosen)
    return selected


def coherent_labels(costs, valid, iterations=3):
    """Local Potts-like label regularization; smooth ownership, never depth values."""
    energy = np.where(valid, costs, 1e6).astype(np.float32)
    labels = energy.argmin(0)
    for _ in range(iterations):
        smooth = np.stack([uniform_filter((labels == c).astype(np.float32), size=7)
                           for c in range(len(costs))])
        labels = (energy + .008*(1-smooth)).argmin(0)
    labels[~valid.any(0)] = -1
    return labels.astype(np.int16)


def select_regions(meshes, source_indices, evidence, check_cancel=lambda: None):
    """Render all candidates at actual evidence resolution and choose visible patches.

    Own-view fit, independently calibrated cross-view consistency and a small
    conditioning-view preference form the cost. DA3 is an additional candidate
    only where another distinct photograph supports its depth.
    """
    h, w = evidence.depth.shape[1:]
    maps, reports = [], []
    seen = set()
    for i, sid in enumerate(evidence.source_ids):
        check_cancel()
        if sid in seen or (evidence.prior_assisted and evidence.prior_assisted[i]):
            continue
        seen.add(sid)
        observed = evidence.depth[i]
        good = evidence.masks[i] & np.isfinite(observed) & (observed > 0)
        depths = np.stack([render_depth(m, evidence.intrinsics[i], evidence.extrinsics[i], (h, w))
                           for m in meshes] + [observed]).astype(np.float32)
        valid = (depths > 0) & np.isfinite(depths) & good[None]
        valid[-1] &= (evidence.support[i] > 0) & (evidence.conflict[i] == 0)
        costs = np.full(depths.shape, 1e6, np.float32)
        for c, depth in enumerate(depths):
            check_cancel()
            own = np.abs(depth-observed)/np.maximum(observed, 1e-6)
            # Local cost resists isolated noisy pixels without smoothing candidate geometry.
            local = uniform_filter(np.where(valid[c], own, 0).astype(np.float32), 5)
            local /= np.maximum(uniform_filter(valid[c].astype(np.float32), 5), 1e-6)
            points = backproject(depth, evidence.intrinsics[i], evidence.extrinsics[i]).reshape(-1, 3)
            total, count = np.zeros(h*w), np.zeros(h*w)
            others = {sid}
            for j, other in enumerate(evidence.source_ids):
                if other in others or (evidence.prior_assisted and evidence.prior_assisted[j]):
                    continue
                others.add(other)
                uv, z = project(points, evidence.intrinsics[j], evidence.extrinsics[j])
                xy = np.rint(uv).astype(np.int32)
                inside = (z > 0) & (xy[:, 0] >= 0) & (xy[:, 0] < w) & (xy[:, 1] >= 0) & (xy[:, 1] < h)
                ids = np.flatnonzero(inside & valid[c].ravel())
                x, y = xy[ids].T
                d = evidence.depth[j, y, x]
                usable = evidence.masks[j, y, x] & np.isfinite(d) & (d > 0)
                # Behind an observed surface is potentially occluded, not negative evidence.
                usable &= z[ids] <= d*1.03
                ids, d = ids[usable], d[usable]
                total[ids] += np.minimum(np.abs(z[ids]-d)/d, .25)
                count[ids] += 1
            cross = (total/np.maximum(count, 1)).reshape(h, w)
            costs[c] = .6*local + .4*cross
            if c < len(meshes) and source_indices[c] == i:
                costs[c] -= .004
            if c == len(meshes):
                # Exact agreement with its own DA3 map is not independent evidence.
                costs[c] += .012
            costs[c] = np.maximum(costs[c], 0)
        labels = coherent_labels(costs, valid)
        yy, xx = np.indices((h, w))
        chosen = np.maximum(labels, 0)
        selected = np.where(labels >= 0, depths[chosen, yy, xx], 0)
        selected_cost = costs[chosen, yy, xx]
        maps.append(dict(view_index=i, depth=selected, labels=labels,
                         cost=selected_cost, baseline_depth=depths[0]))
        reports.append(dict(view_index=i, source_id=sid, processing_resolution=[w, h],
                            pixels_by_candidate=[int(np.count_nonzero(labels == c)) for c in range(len(depths))]))
    return maps, reports



class _SurfaceField:
    """Bounded nearest-triangle approximation; no raycasting acceleration dependency."""
    def __init__(self, mesh):
        self.triangles = np.asarray(mesh.triangles)
        self.normals = np.asarray(mesh.face_normals)
        self.vertex_normals = np.asarray(mesh.vertex_normals)[mesh.faces]
        self.tree = cKDTree(mesh.triangles_center)

    def sample(self, points):
        count = min(8, len(self.triangles))
        _, ids = self.tree.query(points, k=count, workers=1)
        ids = ids.reshape(len(points), count)
        repeated = np.repeat(points, count, axis=0)
        closest = trimesh.triangles.closest_point(self.triangles[ids.ravel()], repeated)
        delta = (repeated-closest).reshape(len(points), count, 3)
        squared = np.sum(delta*delta, axis=2)
        best = squared.argmin(1)
        row = np.arange(len(points))
        faces = ids[row, best]
        closest_best = closest.reshape(len(points), count, 3)[row, best]
        bary = trimesh.triangles.points_to_barycentric(self.triangles[faces], closest_best)
        normal = np.sum(self.vertex_normals[faces]*bary[..., None], axis=1)
        # Interpolated pseudonormals avoid sign flips when the closest point lies
        # on an edge shared by faces, especially around concave details.
        sign = np.where(np.sum(delta[row, best]*normal, axis=1) >= 0, 1., -1.)
        return np.sqrt(squared[row, best])*sign, faces


def _surface_ownership(base, evidence, maps, candidate_count, pitch):
    """Anchor ownership on the actual surface so it cannot flip with voxel depth."""
    from scipy.sparse import coo_matrix
    points, normals = base.triangles_center, base.face_normals
    votes = np.zeros((len(points), candidate_count+1), np.float32)
    votes[:, 0] = .03  # unobserved completion
    offsets, offset_weights = np.zeros(len(points)), np.zeros(len(points))
    h, w = evidence.depth.shape[1:]
    for item in maps:
        i = item['view_index']
        uv, z = project(points, evidence.intrinsics[i], evidence.extrinsics[i])
        xy = np.rint(uv).astype(int)
        inside = (z > 0) & (xy[:, 0] >= 0) & (xy[:, 0] < w) & (xy[:, 1] >= 0) & (xy[:, 1] < h)
        ids = np.flatnonzero(inside)
        x, y = xy[ids].T
        camera = -evidence.extrinsics[i, :3, :3].T@evidence.extrinsics[i, :3, 3]
        rays = camera-points[ids]
        rays /= np.maximum(np.linalg.norm(rays, axis=1, keepdims=True), 1e-12)
        facing = np.sum(normals[ids]*rays, axis=1)
        labels = item['labels'][y, x]
        visible = np.abs(item['baseline_depth'][y, x]-z[ids]) < 3*pitch
        valid = visible & (facing > .3) & (labels >= 0) & (item['cost'][y, x] < .08)
        ids, labels = ids[valid], labels[valid]
        weight = facing[valid]**4/(1+20*item['cost'][y[valid], x[valid]])
        votes[ids, labels] += weight
        observed = labels == candidate_count
        active = ids[observed]
        nz = (normals[active]@evidence.extrinsics[i, :3, :3].T)[:, 2]
        delta = item['depth'][y[valid][observed], x[valid][observed]]-z[active]
        delta = np.divide(delta, nz, out=np.zeros_like(delta), where=np.abs(nz) > .25)
        delta = np.clip(delta, -3*pitch, 3*pitch)
        offsets[active] += delta*weight[observed]
        offset_weights[active] += weight[observed]
    edges = base.face_adjacency
    row, col = np.r_[edges[:, 0], edges[:, 1]], np.r_[edges[:, 1], edges[:, 0]]
    coupling = np.clip(np.sum(normals[row]*normals[col], axis=1), 0, 1)**4
    adjacency = coo_matrix((coupling, (row, col)), shape=(len(points), len(points))).tocsr()
    degrees = np.maximum(np.asarray(adjacency.sum(1)).ravel(), 1)
    offsets = np.divide(offsets, offset_weights, out=np.zeros_like(offsets), where=offset_weights > 0)
    for _ in range(3):
        votes = .5*votes + .5*(adjacency@votes)/degrees[:, None]
        offsets = .5*offsets + .5*(adjacency@offsets)/degrees
    votes /= np.maximum(votes.sum(1, keepdims=True), 1e-8)
    owner = votes.argmax(1)
    boundary = edges[owner[edges[:, 0]] != owner[edges[:, 1]]].ravel()
    seam = np.ones(len(points))
    if len(boundary):
        distance, _ = cKDTree(points[np.unique(boundary)]).query(points)
        seam = np.clip(distance/(4*pitch), 0, 1)
        seam = seam*seam*(3-2*seam)
    return votes, offsets, seam


def stitch_regions(base, evidence, maps, resolution=384, check_cancel=lambda: None, candidates=None):
    """High-resolution candidate surface fields with locally bounded seam blending.

    Actual candidate triangle distances supply detail, including unobserved base
    surfaces. A coarse occupancy field only classifies far-away space. Ownership
    is fixed on anchor faces, rather than changing along every camera ray.
    """
    from skimage.measure import marching_cubes
    import psutil
    candidates = candidates or [base]
    if not base.is_watertight or not maps:
        raise ReconstructionQualityError('Regional stitching needs a closed completion candidate and registered views.')
    check_cancel()
    resolution = int(np.clip(resolution, 128, 512))
    span = float(max(base.extents))
    pitch, band = span/resolution, .06*span
    origin = base.bounds[0]-band-3*pitch
    shape = np.ceil((base.bounds[1]+band+3*pitch-origin)/pitch).astype(int)+1
    cells = int(np.prod(shape))
    estimate = cells*16+384*1024**2
    if cells > 90_000_000:
        raise ReconstructionQualityError(f'Regional grid at {resolution} exceeds the 90 million grid-cell limit; candidates retained.')
    coarse_pitch = span/128
    voxels = base.voxelized(coarse_pitch).fill()
    inside = np.pad(voxels.matrix.astype(bool), 3)
    coarse_origin = voxels.transform[:3, 3]-3*coarse_pitch
    coarse = distance_transform_edt(~inside).astype(np.float32)
    coarse -= distance_transform_edt(inside).astype(np.float32)
    coarse *= coarse_pitch
    fields = [_SurfaceField(mesh) for mesh in candidates]
    votes, offsets, seam = _surface_ownership(base, evidence, maps, len(candidates), pitch)
    field = np.empty(cells, np.float32)
    counts = np.zeros(len(candidates)+1, np.int64)
    for start in range(0, cells, 16384):
        check_cancel()
        end = min(start+16384, cells)
        ijk = np.array(np.unravel_index(np.arange(start, end), shape)).T
        points = origin+ijk*pitch
        values = map_coordinates(coarse, ((points-coarse_origin)/coarse_pitch).T, order=1, mode='constant', cval=band)
        near = np.flatnonzero(np.abs(values) < band)
        if len(near):
            base_distance, faces = fields[0].sample(points[near])
            local_votes = votes[faces]
            owner = local_votes.argmax(1)
            distances = np.repeat(base_distance[:, None], len(candidates)+1, axis=1)
            for c in range(1, len(candidates)):
                needed = np.flatnonzero(local_votes[:, c] > .02)
                if len(needed):
                    distances[needed, c], _ = fields[c].sample(points[near[needed]])
            distances[:, -1] = base_distance-offsets[faces]
            selected = distances[np.arange(len(near)), owner]
            # Reject incompatible large displacement; do not duplicate distant surfaces.
            allowed = np.abs(selected-base_distance) < band*.75
            owner[~allowed] = 0
            selected[~allowed] = base_distance[~allowed]
            # A selected donor owns its patch interior. Transition back to the
            # anchor over a four-voxel seam, not a hard, discontinuous field switch.
            # This constructs a connector; it does not average competing patch cores.
            blended = base_distance+seam[faces]*(selected-base_distance)
            # Outside the detailed band retain only the completion field's sign.
            blend = np.clip((band-np.abs(base_distance))/(4*pitch), 0, 1)
            values[near] = base_distance*(1-blend)+blended*blend
            counts += np.bincount(owner, minlength=len(counts))
        field[start:end] = values
    grid = field.reshape(tuple(shape))
    for axis in range(3):
        for side in (0, -1):
            sl = [slice(None)]*3
            sl[axis] = side
            grid[tuple(sl)] = band
    check_cancel()
    verts, faces, _, _ = marching_cubes(grid, 0, spacing=(pitch,)*3, allow_degenerate=False)
    mesh = trimesh.Trimesh(verts+origin, faces, process=False)
    mesh.merge_vertices(digits_vertex=max(0, int(np.ceil(-np.log10(pitch*1e-3)))))
    mesh.update_faces(mesh.nondegenerate_faces(height=pitch*1e-5))
    mesh.remove_unreferenced_vertices()
    trimesh.repair.fix_normals(mesh, multibody=True)
    return mesh, dict(revision=REGIONAL_REVISION, resolution=resolution, pitch=pitch,
        grid_shape=shape.tolist(), estimated_working_bytes=estimate, modified_voxels=int(counts[1:].sum()),
        near_surface_voxels_by_owner=counts.tolist(), anchor_faces_by_owner=np.bincount(votes.argmax(1), minlength=len(counts)).tolist(),
        completion='anchor triangle distances near surface; 128-cell occupancy only far from surface',
        stitching='regional candidate surface distances; bounded uniform grid; four-voxel seam connectors',
        distance_approximation='closest of eight triangle-centroid neighbors', da3_max_normal_correction=3*pitch)


def fuse_candidates(meshes, source_indices, evidence, artifact_dir, resolution=384,
                    check_cancel=lambda: None, method="seamless"):
    """Assemble registered surfaces seamlessly using DA3 dimensional ground truth."""
    from pathlib import Path
    directory = Path(artifact_dir)
    directory.mkdir(parents=True, exist_ok=True)
    if method == 'automatic':
        from genie3d_api.fusion_automatic import assemble_automatic
        return assemble_automatic(meshes,source_indices,evidence,directory,resolution,check_cancel)
    if method == "seamless":
        from genie3d_api.fusion_seamless import fuse_candidates_seamless
        return fuse_candidates_seamless(meshes, source_indices, evidence, directory, resolution, check_cancel)
    if method == "assembly":
        from genie3d_api.fusion_patch_cells import assemble_cells
        return assemble_cells(meshes, source_indices, evidence, directory, resolution, check_cancel)
    if method == "field-experiment":
        from genie3d_api.fusion_assembly import assemble_surfaces
        import json
        quality=None
        if (directory/'photo-quality.npz').is_file():
            with np.load(directory/'photo-quality.npz') as data: quality=data['quality']
        details=[]
        if (directory/'photo-detail.json').is_file():
            report=json.loads((directory/'photo-detail.json').read_text())
            for pair in report.get('pairs',[]):
                if pair.get('status')=='registered_sparse_surface':
                    name=pair['path']
                    if Path(name).name!=name: raise ValueError('Invalid detail artifact')
                    details.append((trimesh.load(directory/name,force='mesh',process=False),tuple(pair['source_indices'])))
        return assemble_surfaces(meshes, source_indices, evidence, directory, resolution, check_cancel,quality,details)
    if method == "selective":
        from genie3d_api.fusion_selective import fuse_selective
        return fuse_selective(meshes, evidence, directory, check_cancel)
    if method != "implicit":
        raise ValueError("Unknown regional fusion method")
    maps, views = select_regions(meshes, source_indices, evidence, check_cancel)
    for item in maps:
        np.savez_compressed(directory/f"regions-view-{item['view_index']}.npz", **item)
    mesh, report = stitch_regions(meshes[0], evidence, maps, resolution, check_cancel, candidates=meshes)
    report["views"] = views
    report["candidate_count"] = len(meshes)
    report["da3_candidate_id"] = len(meshes)
    report["support_note"] = "Ownership is not photographic confidence; support is evaluated independently."
    return mesh, report
