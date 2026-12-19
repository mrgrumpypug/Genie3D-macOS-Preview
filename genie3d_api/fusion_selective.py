"""Evidence-gated donor projection that preserves the preferred mesh topology.

This is the conservative patch path; topology-changing implicit proposals remain
available separately. No global smoothing, component deletion or mirror rules.
"""
from pathlib import Path
import numpy as np
import trimesh
from scipy.sparse import coo_matrix, diags
from scipy.sparse.linalg import spsolve
from genie3d_api.fusion_evidence import project, render_depth, evaluate_mesh


def _constrain_patch(base, offsets):
    """Limit distortion where it occurs, rather than freezing an entire patch.

    Coherent motion of a thin triangle is safe; its altitude alone must not
    prevent that motion. Reduce shared vertex offsets at distorted faces/edges.
    """
    offsets = offsets.copy()
    edges = base.edges_unique
    lengths = np.maximum(base.edges_unique_length, 1e-12)
    for _ in range(12):
        proposal = trimesh.Trimesh(base.vertices+offsets, base.faces, process=False)
        ratios = np.linalg.norm(proposal.vertices[edges[:, 0]]-proposal.vertices[edges[:, 1]], axis=1)/lengths
        bad_edges = (ratios < .6) | (ratios > 1.6)
        bad_faces = np.sum(proposal.face_normals*base.face_normals, axis=1) < .8
        ids = np.unique(np.r_[edges[bad_edges].ravel(), base.faces[bad_faces].ravel()])
        if not len(ids):
            return proposal
        offsets[ids] *= .5
    return None


def _improvement(base, target, evidence, visibility):
    points, normals = np.asarray(base.vertices), np.asarray(base.vertex_normals)
    total, count = np.zeros(len(points)), np.zeros(len(points), np.int16)
    worst = np.zeros(len(points))
    seen = set()
    h, w = evidence.depth.shape[1:]
    for i, sid in enumerate(evidence.source_ids):
        if sid in seen or (evidence.prior_assisted and evidence.prior_assisted[i]):
            continue
        seen.add(sid)
        uv, z = project(points, evidence.intrinsics[i], evidence.extrinsics[i])
        new_uv, new_z = project(target, evidence.intrinsics[i], evidence.extrinsics[i])
        xy, new_xy = np.rint(uv).astype(int), np.rint(new_uv).astype(int)
        facing = (normals@evidence.extrinsics[i, :3, :3].T)[:, 2] < -.25
        valid = facing & (z > 0) & (new_z > 0)
        for coords in (xy, new_xy):
            valid &= (coords[:, 0] >= 0) & (coords[:, 0] < w) & (coords[:, 1] >= 0) & (coords[:, 1] < h)
        ids = np.flatnonzero(valid)
        x, y = xy[ids].T
        nx, ny = new_xy[ids].T
        observed, new_observed = evidence.depth[i, y, x], evidence.depth[i, ny, nx]
        good = evidence.masks[i, y, x] & evidence.masks[i, ny, nx]
        good &= np.isfinite(observed) & np.isfinite(new_observed) & (observed > 0) & (new_observed > 0)
        good &= (evidence.support[i, y, x] > 0) & (evidence.conflict[i, y, x] == 0)
        good &= (evidence.support[i, ny, nx] > 0) & (evidence.conflict[i, ny, nx] == 0)
        good &= (visibility[i][y, x] > 0) & (np.abs(visibility[i][y, x]-z[ids]) < .005*z[ids])
        ids = ids[good]
        old_error = np.abs(z[ids]-observed[good])/observed[good]
        new_error = np.abs(new_z[ids]-new_observed[good])/new_observed[good]
        gain = old_error-new_error
        total[ids] += gain
        count[ids] += 1
        worst[ids] = np.minimum(worst[ids], gain)
    return total/np.maximum(count, 1), count, worst


def fuse_selective(meshes, evidence, artifact_dir, check_cancel=lambda: None):
    from genie3d_api.fusion_regions import _SurfaceField
    base = meshes[0].copy()
    before = evaluate_mesh(base, evidence, resolution=256)
    quality = before
    owners = np.zeros(len(base.vertices), np.int16)
    history = []
    span = float(max(base.extents))
    donor_fields = [_SurfaceField(mesh) for mesh in meshes[1:]]
    for iteration in range(2):
        check_cancel()
        vertices, normals = np.asarray(base.vertices), np.asarray(base.vertex_normals)
        visibility = [render_depth(base, k, e, d.shape) for k, e, d in zip(evidence.intrinsics, evidence.extrinsics, evidence.depth)]
        edges = base.edges_unique
        lengths = np.linalg.norm(vertices[edges[:, 0]]-vertices[edges[:, 1]], axis=1)
        row, col = np.r_[edges[:, 0], edges[:, 1]], np.r_[edges[:, 1], edges[:, 0]]
        local = np.bincount(row, weights=np.r_[lengths, lengths], minlength=len(vertices))/np.maximum(np.bincount(row, minlength=len(vertices)), 1)
        limit = np.minimum(2*local, .015*span)
        best, displacement, selected = np.zeros(len(vertices)), np.zeros(len(vertices)), np.zeros(len(vertices), np.int16)
        for number, (donor, field) in enumerate(zip(meshes[1:], donor_fields), 1):
            check_cancel()
            distance, faces = field.sample(vertices)
            alignment = np.sum(normals*donor.face_normals[faces], axis=1)
            step = np.clip(-distance/np.maximum(alignment, .25), -limit, limit)
            target = vertices+normals*step[:, None]
            gain, support, worst = _improvement(base, target, evidence, visibility)
            eligible = (alignment > .85) & (np.abs(distance) < .03*span)
            eligible &= (support >= 2) & (gain > .0001) & (worst >= -.0005)
            improve = eligible & (gain > best)
            best[improve], displacement[improve], selected[improve] = gain[improve], step[improve], number
        active = selected > 0
        if not active.any():
            history.append(dict(iteration=iteration, accepted=False, reason='No donor region improves independently supported views'))
            break
        coupling = np.clip(np.sum(normals[row]*normals[col], axis=1), 0, 1)**8
        adjacency = coo_matrix((coupling, (row, col)), shape=(len(vertices), len(vertices))).tocsr()
        laplacian = diags(np.asarray(adjacency.sum(1)).ravel())-adjacency
        smoothed = np.zeros(len(vertices))
        # Smooth the selected displacement field only. All other vertices are fixed.
        smoothed[active] = spsolve(diags(np.ones(active.sum()))+.4*laplacian[active][:, active], displacement[active])
        smoothed = np.clip(smoothed, -limit, limit)
        accepted = False
        for fraction in (1., .5, .25):
            check_cancel()
            proposal = _constrain_patch(base, normals*(fraction*smoothed[:, None]))
            if proposal is None:
                history.append(dict(iteration=iteration, step_fraction=fraction, accepted=False, reason='Local triangle distortion'))
                continue
            gain, support, worst = _improvement(base, proposal.vertices, evidence, visibility)
            # A conflicting border pixel must not veto other valid donor regions.
            # Withdraw its transfer, then recheck neighboring triangle distortion.
            for _ in range(4):
                moving = np.linalg.norm(proposal.vertices-vertices, axis=1) > 1e-12*span
                bad = moving & ((worst < -.001) | (support < 2))
                if not bad.any():
                    break
                offsets = proposal.vertices-vertices
                offsets[bad] = 0
                proposal = _constrain_patch(base, offsets)
                if proposal is None:
                    break
                gain, support, worst = _improvement(base, proposal.vertices, evidence, visibility)
            if proposal is None or np.any(worst[active] < -.001):
                history.append(dict(iteration=iteration, step_fraction=fraction, accepted=False, reason='Local supported-view depth regression'))
                continue
            measured = evaluate_mesh(proposal, evidence, resolution=256)
            # Small real patches do not necessarily change a whole-view median.
            # Keep the global non-regression bounds but require local measured gain.
            old_views = {v['source_id']: v for v in quality['views'] if v.get('supported')}
            bounds_pass = bool(old_views) and all(v['silhouette_iou'] >= old_views[v['source_id']]['silhouette_iou']-.01 and
                v['depth_residual'] <= old_views[v['source_id']]['depth_residual']*1.02+1e-8
                for v in measured['views'] if v['source_id'] in old_views)
            local_gain = float(gain[active].mean())
            if proposal.is_watertight == base.is_watertight and bounds_pass and local_gain > .00001:
                base, quality, accepted = proposal, measured, True
                moving = np.linalg.norm(proposal.vertices-vertices, axis=1) > 1e-12*span
                owners[moving] = selected[moving]
                history.append(dict(iteration=iteration, accepted=True, step_fraction=fraction,
                    moved_vertices=int(moving.sum()), mean_local_depth_gain=float(gain[active].mean()), quality=measured))
                break
            history.append(dict(iteration=iteration, step_fraction=fraction, accepted=False,
                reason='Global bounds or local gain gate', global_bounds_passed=bounds_pass, mean_local_depth_gain=local_gain))
        if not accepted:
            history.append(dict(iteration=iteration, accepted=False, reason='Per-view or local distortion gate; base retained'))
            break
    np.savez_compressed(Path(artifact_dir)/'selective-ownership.npz', vertices=base.vertices,
                        faces=base.faces, donor_id=owners)
    counts = np.bincount(base.edges_unique_inverse)
    report = dict(revision='symbiosis-selective-v2', method='locally constrained coherent donor surface projection',
        candidate_count=len(meshes), accepted=bool(np.any(owners)), iterations=history,
        vertices_by_owner=np.bincount(owners, minlength=len(meshes)).tolist(), baseline_quality=before, quality=quality,
        topology_preserved=bool(np.array_equal(base.faces, meshes[0].faces)),
        boundary_edges=int(np.count_nonzero(counts == 1)), nonmanifold_edges=int(np.count_nonzero(counts > 2)),
        watertight=bool(base.is_watertight), limitations='Retains anchor topology; cannot add missing holes or disconnected parts.',
        support_note='Donor ownership is not photographic confidence; at least two independent views constrain local transfers.')
    return base, report
