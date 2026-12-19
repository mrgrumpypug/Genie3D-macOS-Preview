"""Symmetric evidence-scored surface assembly; no candidate owns the topology.

First experimental assembler uses tiled surface-distance extraction. Patch cores
select one surface; only close-scoring interfaces blend. Source meshes remain
immutable. Uniform extraction is a declared limitation, not adaptive CAD detail.
"""
from pathlib import Path
import numpy as np
import trimesh
from scipy.ndimage import distance_transform_edt, map_coordinates
from scipy.sparse import coo_matrix
from genie3d_api.fusion_evidence import project
from genie3d_api.error_formatter import ReconstructionQualityError

ASSEMBLY_REVISION = 'coverage-assembly-v1'


def surface_scores(mesh, source_index, evidence, photo_quality=None):
    """Photographic weights and residuals evaluated on each proposal's surface.

    Conditioning visibility localizes a proposal's useful region, but does not
    count as independent support. Every distinct registered photo can challenge it.
    """
    points, normals = mesh.triangles_center, mesh.face_normals
    n = len(points)
    total, weights, own = np.zeros(n), np.zeros(n), np.zeros(n)
    support = np.zeros(n, np.int16)
    h, w = evidence.depth.shape[1:]
    seen = set()
    for i, identity in enumerate(evidence.source_ids):
        if identity in seen or (evidence.prior_assisted and evidence.prior_assisted[i]):
            continue
        seen.add(identity)
        uv, z = project(points, evidence.intrinsics[i], evidence.extrinsics[i])
        xy = np.rint(np.nan_to_num(uv, nan=-1, posinf=-1, neginf=-1)).astype(int)
        camera = -evidence.extrinsics[i, :3, :3].T @ evidence.extrinsics[i, :3, 3]
        ray = camera-points
        distance = np.maximum(np.linalg.norm(ray, axis=1), 1e-9)
        angle = np.maximum(np.sum(normals*ray, axis=1)/distance, 0)
        ids = np.flatnonzero((z > 0) & (xy[:, 0] >= 0) & (xy[:, 0] < w) &
                            (xy[:, 1] >= 0) & (xy[:, 1] < h) & (angle > .15))
        x, y = xy[ids].T
        d = evidence.depth[i, y, x]
        valid = evidence.masks[i, y, x] & np.isfinite(d) & (d > 0)
        # Occluded surfaces cannot be scored by this photograph.
        valid &= z[ids] < d*1.08
        ids, d, x, y = ids[valid], d[valid], x[valid], y[valid]
        residual = np.minimum(np.abs(z[ids]-d)/d, .25)
        quality = 1. if photo_quality is None else np.asarray(photo_quality[i])[y, x]
        resolution_gain = np.ones(len(ids))
        if evidence.pixel_transforms is not None:
            # Relative original-pixel density, capped; zoom changes are also in K/z.
            density = np.sqrt(abs(np.linalg.det(evidence.pixel_transforms[i, :2, :2])))
            resolution_gain *= min(4., 1/max(density, .01))
        local = angle[ids]**2 * quality * resolution_gain
        total[ids] += local*residual
        weights[ids] += local
        support[ids] += (residual < .03).astype(np.int16)
        if i == source_index:
            own[ids] = local
    residual = np.divide(total, weights, out=np.full(n, .15), where=weights > 0)
    # A conditioned view supplies regional preference, never a contribution quota.
    score = (.03 + own) * np.exp(-25*residual)
    edges = mesh.face_adjacency
    if len(edges):
        row, col = np.r_[edges[:, 0], edges[:, 1]], np.r_[edges[:, 1], edges[:, 0]]
        coupling = np.clip(np.sum(normals[row]*normals[col], axis=1), 0, 1)**4
        adjacency = coo_matrix((coupling, (row, col)), shape=(n, n)).tocsr()
        degree = np.asarray(adjacency.sum(1)).ravel()
        for _ in range(3):
            score = (score + adjacency @ score) / (1+degree)
    return score, support


def assemble_surfaces(meshes, source_indices, evidence, artifact_dir, resolution=384,
                      check_cancel=lambda: None, photo_quality=None, detail_patches=()):
    from skimage.measure import marching_cubes
    from genie3d_api.fusion_regions import _SurfaceField
    import psutil
    if len(meshes) < 2:
        raise ReconstructionQualityError('Assembly needs at least two registered surface proposals.')
    if any(not mesh.is_watertight for mesh in meshes):
        raise ReconstructionQualityError('This assembly version needs closed shape proposals; open detail patches remain separate.')
    # Stable source order makes preview selection/reordering irrelevant to ties.
    check_cancel()
    order = sorted(range(len(meshes)), key=lambda i: (evidence.source_ids[source_indices[i]],
                   meshes[i].identifier_hash))
    meshes = [meshes[i] for i in order]
    source_indices = [source_indices[i] for i in order]
    bounds = np.array([mesh.bounds for mesh in meshes])
    span = float(np.max(bounds[:, 1].max(0)-bounds[:, 0].min(0)))
    resolution = int(np.clip(resolution, 32, 512))  # small internal fixtures; public controls start at 128
    pitch = span/resolution
    origin = bounds[:, 0].min(0)-4*pitch
    shape = np.ceil((bounds[:, 1].max(0)+4*pitch-origin)/pitch).astype(int)+1
    cells = int(np.prod(shape))
    estimate = cells*8 + sum(len(m.faces)*500 for m in meshes) + 256*1024**2
    if cells > 150_000_000:
        raise ReconstructionQualityError(f'Assembly at {resolution} exceeds the 150 million grid-cell limit; no silent downgrade.')
    check_cancel()
    scores, supports, fields, coarse_fields = [], [], [], []
    for mesh, source in zip(meshes, source_indices):
        check_cancel()
        score, support = surface_scores(mesh, source, evidence, photo_quality)
        scores.append(score)
        supports.append(support)
        fields.append(_SurfaceField(mesh))
        cp = span/64
        voxels = mesh.voxelized(cp).fill()
        inside = np.pad(voxels.matrix.astype(bool), 3)
        sdf = (distance_transform_edt(~inside)-distance_transform_edt(inside)).astype(np.float32)*cp
        coarse_fields.append((sdf, voxels.transform[:3, 3]-3*cp, cp))
    detail_fields=[]
    for patch, pair in detail_patches:
        check_cancel()
        scored=[surface_scores(patch,i,evidence,photo_quality) for i in pair]
        detail_fields.append((_SurfaceField(patch), np.maximum(scored[0][0],scored[1][0]),
                              np.minimum(scored[0][1],scored[1][1]), patch))
    grid = np.empty(cells, np.float32)
    band = span*.065
    for start in range(0, cells, 32768):
        check_cancel()
        ids = np.arange(start, min(start+32768, cells))
        points = origin+np.array(np.unravel_index(ids, shape)).T*pitch
        coarse = np.stack([map_coordinates(f, ((points-o)/cp).T, order=1,
                             mode='constant', cval=band*2) for f, o, cp in coarse_fields], axis=1)
        # Consensus only in empty/interior space away from every candidate skin.
        values = np.median(coarse, axis=1)
        near = np.flatnonzero(np.min(np.abs(coarse), axis=1) < band)
        if len(near):
            distances, local_scores = [], []
            for field, score in zip(fields, scores):
                d, faces = field.sample(points[near])
                distances.append(d)
                local_scores.append(score[faces])
            for field, score, support, patch in detail_fields:
                d, faces=field.sample(points[near])
                bary=trimesh.triangles.points_to_barycentric(patch.triangles[faces],points[near])
                eligible=(bary.min(1)>.02)&(support[faces]>=2)&(abs(d)<band/2)
                # Fade at patch boundary; outside coverage the complete proposals remain.
                edge=np.clip(bary.min(1)/.15,0,1)
                distances.append(d)
                local_scores.append(np.where(eligible,score[faces]*edge,0))
            distances, local_scores = np.stack(distances, 1), np.stack(local_scores, 1)
            best = local_scores.max(1)
            # Exact winning field inside patches; smooth competition only at seams.
            ratio = local_scores / np.maximum(best[:, None], 1e-12)
            blend = np.clip((ratio-.8)/.2, 0, 1)
            blend = blend*blend*(3-2*blend)
            values[near] = np.sum(distances*blend, 1)/np.maximum(blend.sum(1), 1e-12)
        grid[start:start+len(ids)] = values
    grid = grid.reshape(tuple(shape))
    for axis in range(3):
        for side in (0, -1):
            sl = [slice(None)]*3
            sl[axis] = side
            grid[tuple(sl)] = band
    check_cancel()
    vertices, faces, _, _ = marching_cubes(grid, 0, spacing=(pitch,)*3, allow_degenerate=False)
    del grid
    mesh = trimesh.Trimesh(vertices+origin, faces, process=False)
    trimesh.repair.fix_normals(mesh, multibody=True)
    # Ownership refers to extracted surface area, not changed vertices of a base.
    sampled_scores, sampled_support = [], []
    for field, score, support in zip(fields, scores, supports):
        check_cancel()
        _, matched = field.sample(mesh.triangles_center)
        sampled_scores.append(score[matched])
        sampled_support.append(support[matched])
    for field,score,support,patch in detail_fields:
        d,matched=field.sample(mesh.triangles_center)
        bary=trimesh.triangles.points_to_barycentric(patch.triangles[matched],mesh.triangles_center)
        eligible=(bary.min(1)>.02)&(support[matched]>=2)&(abs(d)<band/2)
        sampled_scores.append(np.where(eligible,score[matched]*np.clip(bary.min(1)/.15,0,1),0))
        sampled_support.append(support[matched])
    all_sources=source_indices+[int(pair[0]) for _,pair in detail_patches]
    ownership = np.argmax(np.stack(sampled_scores, 1), axis=1)
    support_count = np.stack(sampled_support, 1)[np.arange(len(mesh.faces)), ownership]
    areas = np.bincount(ownership, weights=mesh.area_faces, minlength=len(all_sources))
    shares = areas/max(areas.sum(), 1e-12)
    directory = Path(artifact_dir)
    np.savez_compressed(directory/'assembly-ownership.npz', vertices=mesh.vertices, faces=mesh.faces,
                        source_index=np.asarray(all_sources)[ownership], supporting_views=support_count)
    overlay = mesh.copy()
    palette = np.array([[72,156,240,255],[240,171,65,255],[179,105,225,255],[230,95,132,255]], np.uint8)
    overlay.visual.face_colors = palette[ownership % len(palette)]
    overlay.export(directory/'assembly-regions.glb')
    contributors = int(np.count_nonzero(shares > .001))
    components=len(mesh.split(only_watertight=False))
    baseline_components=max(len(m.split(only_watertight=False)) for m in meshes)
    report = dict(revision=ASSEMBLY_REVISION, method='symmetric surface-field patch assembly',
        accepted=bool(contributors >= 2 and mesh.is_watertight and components<=baseline_components), topology_preserved=False,
        additional_components=max(0,components-baseline_components), components=components,
        candidate_count=len(meshes), detail_patch_count=len(detail_patches), source_indices=all_sources,
        detail_source_pairs=[list(pair) for _,pair in detail_patches], surface_area_shares=shares.tolist(),
        independently_supported_area=float(mesh.area_faces[support_count >= 2].sum()/max(mesh.area, 1e-12)),
        resolution=resolution, pitch=pitch, estimated_working_bytes=estimate,
        summary=f'{contributors} contributing surfaces; {components} components; extraction {resolution}; geometry requires visual review.',
        limitations='Uniform tiled extraction resamples patch interiors; sparse close-up triangulation is not dense stereo. Adaptive local remeshing remains unfinished.')
    return mesh, report
