"""Fusion 2.5: bounded photographic surface transfer, preserving base topology.

No model ownership lives here. Donors are loaded one at a time from disk. Camera
confidence is a consistency heuristic, never a calibrated pose probability.
"""
from pathlib import Path
import hashlib
import json
import numpy as np
import trimesh
from scipy.spatial import cKDTree
from scipy.sparse import coo_matrix

from genie3d_api.fusion_evidence import backproject, project, render_depth, evaluate_mesh

REVISION = 'fusion-2.5-surface-transfer-v1'


def geometry_hash(mesh):
    """Material/serialization-independent ordered geometry identity (float32 GLB)."""
    digest = hashlib.sha256()
    for array, dtype in ((mesh.vertices, '<f4'), (mesh.faces, '<i8')):
        value = np.ascontiguousarray(array, dtype=dtype)
        digest.update(str(value.shape).encode())
        digest.update(value.tobytes())
    return digest.hexdigest()


def artifact_hash(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def surface_hash(mesh):
    """Triangle positions independent of UV vertex splitting/index ordering.

    Cyclic rotation preserves winding; reversed faces have a different identity.
    This checks exact float32 geometry, not approximate physical equivalence.
    """
    triangles = np.asarray(mesh.vertices, dtype='<f4')[np.asarray(mesh.faces)].copy()
    triangles[triangles == 0] = 0  # canonical signed zero
    vertex_keys = triangles.view('V12').reshape(-1, 3)
    first = np.argsort(vertex_keys, axis=1)[:, 0]
    ordered = triangles[np.arange(len(triangles))[:, None], (np.arange(3)[None, :]+first[:, None]) % 3]
    keys = np.ascontiguousarray(ordered).reshape(-1, 9).view('V36').ravel()
    return hashlib.sha256(np.sort(keys).tobytes()).hexdigest()


def estimate_views(evidence):
    """Object foreground defines the frame, including turntable object motion.

    DA3 must resolve relative object motion itself. Static-background/collapsed
    cameras are explicitly low confidence; no turntable angles are invented.
    """
    centers = []
    for i in range(len(evidence.depth)):
        valid = evidence.masks[i] & np.isfinite(evidence.depth[i]) & (evidence.depth[i] > 0)
        cloud = backproject(evidence.depth[i], evidence.intrinsics[i], evidence.extrinsics[i])
        if valid.any():
            centers.append(np.median(cloud[valid], axis=0))
    if not centers:
        return dict(frame='DA3 object foreground', center=None, views=[], reason='No foreground depth')
    center = np.median(centers, axis=0)
    cameras = np.array([-e[:3, :3].T @ e[:3, 3] for e in evidence.extrinsics])
    rays = cameras - center
    lengths = np.linalg.norm(rays, axis=1)
    directions = rays / np.maximum(lengths[:, None], 1e-12)
    separation = np.rad2deg(np.arccos(np.clip(directions @ directions.T, -1, 1)))
    spread = float(separation.max())
    views = []
    for i, sid in enumerate(evidence.source_ids):
        valid = evidence.masks[i] & np.isfinite(evidence.depth[i]) & (evidence.depth[i] > 0)
        supported = float(np.mean(evidence.support[i][valid] > 0)) if valid.any() and evidence.support is not None else None
        conflict = float(np.mean(evidence.conflict[i][valid] > 0)) if valid.any() and evidence.conflict is not None else None
        # Empirical reliability score, with explicit missing-evidence reduction.
        score = (.15 if supported is None else .15 + .7 * supported)
        score *= (1 - (conflict or 0)) * min(1., spread / 25.)
        if lengths[i] < 1e-8 or not valid.any() or (evidence.prior_assisted and evidence.prior_assisted[i]):
            score = 0.
        d = directions[i]
        views.append(dict(source_index=i, source_id=str(sid), direction=d.tolist(),
            azimuth_degrees=float(np.rad2deg(np.arctan2(d[0], d[2]))),
            elevation_degrees=float(np.rad2deg(np.arcsin(np.clip(d[1], -1, 1)))),
            confidence=float(score), confidence_kind='cross-view depth/foreground heuristic; not probability',
            supported_foreground_fraction=supported, conflict_foreground_fraction=conflict,
            pose_status='approximate' if score >= .35 else 'uncertain', verified_pose=False))
    return dict(frame='DA3 object-centered world axes; no semantic front assumed', center=center.tolist(),
        maximum_separation_degrees=spread, views=views,
        limitation='Object motion is usable only if foreground DA3 poses resolve it; no static-background turntable calibration.')


def select_views(evidence, estimates, maximum=4):
    areas = evidence.masks.reshape(len(evidence.depth), -1).sum(1)
    available = sorted({str(sid): i for i, sid in reversed(list(enumerate(evidence.source_ids))) if areas[i]}.values())
    if not available:
        raise ValueError('No usable foreground views')
    views = estimates['views']
    first = max(available, key=lambda i: (views[i]['confidence'], int(areas[i]), str(evidence.source_ids[i])))
    selected = [first]
    while len(selected) < min(maximum, len(available)):
        remaining = [i for i in available if i not in selected]
        def diversity(i):
            d = np.array(views[i]['direction'])
            return min(np.rad2deg(np.arccos(np.clip(d @ views[j]['direction'], -1, 1))) for j in selected)
        candidate = max(remaining, key=lambda i: (diversity(i), int(areas[i]), str(evidence.source_ids[i])))
        if len(selected) >= 2 and diversity(candidate) < 20:
            break
        selected.append(candidate)
    return selected


def _pixels(points, evidence, i):
    uv, z = project(points, evidence.intrinsics[i], evidence.extrinsics[i])
    xy = np.rint(np.nan_to_num(uv, nan=-1, posinf=-1, neginf=-1)).astype(np.int64)
    h, w = evidence.depth[i].shape
    inside = (z > 0) & (xy[:, 0] >= 0) & (xy[:, 0] < w) & (xy[:, 1] >= 0) & (xy[:, 1] < h)
    return np.clip(xy[:, 0], 0, w-1), np.clip(xy[:, 1], 0, h-1), z, inside


def _visibility(mesh, points, normals, evidence, i, span):
    x, y, z, inside = _pixels(points, evidence, i)
    depth = render_depth(mesh, evidence.intrinsics[i], evidence.extrinsics[i], evidence.depth[i].shape)
    e = evidence.extrinsics[i]
    camera = -e[:3, :3].T @ e[:3, 3]
    ray = camera - points
    ray /= np.maximum(np.linalg.norm(ray, axis=1, keepdims=True), 1e-12)
    facing = np.clip(np.sum(normals * ray, axis=1), 0, 1)
    seen = inside & evidence.masks[i, y, x] & (depth[y, x] > 0) & (np.abs(z-depth[y, x]) < .012 * span)
    return facing**3 * seen


def _correspondence(base, donor, span, check_cancel):
    """Bounded triangle-center neighborhood; exact projection within that set.

    This is approximate nearest surface search, not exact global proximity.
    Reject tangential/normal-incompatible matches instead of moving a wheel
    toward an unrelated body panel. No shared topology is assumed.
    """
    points, normals = np.asarray(base.vertices), np.asarray(base.vertex_normals)
    triangles = np.asarray(donor.triangles)
    donor_normals = np.asarray(donor.face_normals)
    usable = np.isfinite(triangles).all(axis=(1, 2)) & (np.asarray(donor.area_faces) > span**2*1e-14)
    triangles, donor_normals = triangles[usable], donor_normals[usable]
    if not len(triangles):
        return np.zeros(len(points)), np.zeros(len(points)), points.copy()
    tree = cKDTree(triangles.mean(axis=1))
    offset, compatibility, closest = np.zeros(len(points)), np.zeros(len(points)), points.copy()
    k = min(12, len(triangles))
    for start in range(0, len(points), 1024):
        check_cancel()
        p, n = points[start:start+1024], normals[start:start+1024]
        _, ids = tree.query(p, k=k, workers=1)
        ids = ids.reshape(len(p), k)
        projected = trimesh.triangles.closest_point(triangles[ids.ravel()], np.repeat(p, k, axis=0)).reshape(len(p), k, 3)
        delta = projected - p[:, None, :]
        distance = np.linalg.norm(delta, axis=2)
        agreement = np.sum(donor_normals[ids] * n[:, None, :], axis=2)
        normal_delta = np.sum(delta*n[:, None, :], axis=2)
        tangent = np.sqrt(np.maximum(0, distance**2 - normal_delta**2))
        valid = (agreement > .65) & (distance < .045*span) & (tangent < .018*span)
        cost = np.where(valid, distance, np.inf)
        best = cost.argmin(axis=1)
        row = np.arange(len(p))
        good = valid[row, best]
        sl = slice(start, start+len(p))
        offset[sl] = np.where(good, normal_delta[row, best], 0)
        compatibility[sl] = np.where(good, np.clip((agreement[row, best]-.65)/.35, 0, 1) * np.maximum(0, 1-(distance[row, best]/(.045*span))**2)**2, 0)
        closest[sl] = np.where(good[:, None], projected[row, best], p)
    return offset, compatibility, closest


def _photo_preference(points, proposed, visibility, evidence, estimates):
    """Every extra photograph can support or veto local donor displacement."""
    gain, total = np.zeros(len(points)), np.zeros(len(points))
    for i, seen in enumerate(visibility):
        x, y, z, inside = _pixels(points, evidence, i)
        px, py, pz, pinside = _pixels(proposed, evidence, i)
        observed, target = evidence.depth[i, y, x], evidence.depth[i, py, px]
        valid = inside & (observed > 0) & evidence.masks[i, y, x]
        target_ok = pinside & (target > 0) & evidence.masks[i, py, px]
        before = np.abs(z-observed)/np.maximum(observed, 1e-8)
        after = np.where(target_ok, np.abs(pz-target)/np.maximum(target, 1e-8), .25)
        weight = seen * valid * estimates['views'][i]['confidence']
        gain += weight * np.clip((before-after)/.025, -1, 1)
        total += weight
    return np.clip(1 + np.divide(gain, total, out=np.zeros_like(gain), where=total > 0), 0, 2)


def _structure(base, result, *, return_bad=False):
    before, after = np.asarray(base.triangles), np.asarray(result.triangles)
    old_cross = np.cross(before[:, 1]-before[:, 0], before[:, 2]-before[:, 0])
    new_cross = np.cross(after[:, 1]-after[:, 0], after[:, 2]-after[:, 0])
    old_area, new_area = np.linalg.norm(old_cross, axis=1), np.linalg.norm(new_cross, axis=1)
    valid = old_area > max(base.extents)**2 * 1e-14
    flipped = int(np.count_nonzero(np.sum(old_cross*new_cross, axis=1)[valid] <= 0))
    degenerate = int(np.count_nonzero(new_area[valid] < old_area[valid]*.1))
    edges = np.asarray(base.edges_unique)
    old_length = np.linalg.norm(np.asarray(base.vertices)[edges[:, 0]]-np.asarray(base.vertices)[edges[:, 1]], axis=1)
    new_length = np.linalg.norm(np.asarray(result.vertices)[edges[:, 0]]-np.asarray(result.vertices)[edges[:, 1]], axis=1)
    ratios = new_length / np.maximum(old_length, 1e-12)
    nonzero = old_length > max(base.extents)*1e-12
    bad_edges = (nonzero & ((ratios < .5) | (ratios > 1.5))) | (~nonzero & (new_length > max(base.extents)*1e-12))
    severe = int(np.count_nonzero(bad_edges))
    report = dict(flipped_faces=flipped, new_degenerate_faces=degenerate, severely_distorted_edges=severe,
        preexisting_zero_length_edges=int(np.count_nonzero(~nonzero)), preexisting_degenerate_faces=int(np.count_nonzero(~valid)),
        topology_preserved=True, added_shells=0, self_intersections='not exhaustively tested',
        passed=flipped == 0 and degenerate == 0 and severe == 0)
    if return_bad:
        bad_faces = valid & ((np.sum(old_cross*new_cross, axis=1) <= 0) | (new_area < old_area*.1))
        return report, np.unique(np.r_[np.asarray(base.faces)[bad_faces].ravel(), edges[bad_edges].ravel()])
    return report


def blend_candidates(meshes, source_indices, evidence, work, *, check_cancel=lambda: None, log=lambda m: None):
    """Base + sequential donor fields. Never concatenate candidate shells."""
    work = Path(work)
    work.mkdir(parents=True, exist_ok=True)
    estimates = estimate_views(evidence)
    base = meshes[0]
    span = float(max(base.extents))
    if span <= 0 or not np.isfinite(base.vertices).all():
        raise ValueError('Invalid base geometry')
    points = np.asarray(base.vertices).copy()
    normals = np.asarray(base.vertex_normals).copy()
    visibility = []
    for i in range(len(evidence.depth)):
        check_cancel()
        visibility.append(_visibility(base, points, normals, evidence, i, span).astype(np.float32))
    base_weight = .25 + visibility[source_indices[0]]
    weights = np.zeros((len(points), len(meshes)), np.float32)
    weights[:, 0] = base_weight
    numerator = np.zeros(len(points))
    donors = []
    for c in range(1, len(meshes)):
        check_cancel()
        log(f'Fusion 2.5: transferring candidate {c+1}/{len(meshes)}')
        donor = meshes[c]
        offset, compatible, closest = _correspondence(base, donor, span, check_cancel)
        source = source_indices[c]
        confidence = estimates['views'][source]['confidence']
        donor_visible = _visibility(donor, closest, normals, evidence, source, span)
        preference = _photo_preference(points, points+normals*offset[:, None], visibility, evidence, estimates)
        # Low confidence retains uncertainty by reducing maximum displacement.
        weight = compatible * donor_visible * confidence * preference
        weights[:, c] = weight
        numerator += offset * weight
        donors.append(dict(candidate=c, source_index=source, confidence=confidence,
            compatible_vertices=int(np.count_nonzero(compatible)), weighted_vertices=int(np.count_nonzero(weight > .01))))
        del donor, closest
    displacement = numerator / np.maximum(weights.sum(axis=1), 1e-12)
    # Fair only the displacement field, never the original high-frequency shape.
    edges = np.asarray(base.edges_unique)
    row, col = np.r_[edges[:, 0], edges[:, 1]], np.r_[edges[:, 1], edges[:, 0]]
    coupling = np.clip(np.sum(normals[row]*normals[col], axis=1), 0, 1)**4
    adjacency = coo_matrix((coupling, (row, col)), shape=(len(points), len(points))).tocsr()
    degree = np.asarray(adjacency.sum(axis=1)).ravel()
    active = weights[:, 1:].sum(axis=1) > .005
    for _ in range(3):
        average = np.divide(adjacency @ displacement, degree, out=displacement.copy(), where=degree > 0)
        displacement = np.where(active, .8*displacement+.2*average, 0)
    # Tiny/skinny source triangles can fold under an otherwise useful field.
    # Locally damp the field with a tapered one-ring neighborhood before global
    # backtracking, so a few bad triangles cannot erase an entire useful region.
    attenuation = np.ones(len(points))
    probe = base.copy()
    for _ in range(16):
        probe.vertices = points + normals*(displacement*attenuation)[:, None]
        _, bad = _structure(base, probe, return_bad=True)
        if not len(bad):
            break
        attenuation[bad] *= .25
        average = np.divide(adjacency @ attenuation, degree, out=attenuation.copy(), where=degree > 0)
        attenuation = np.minimum(attenuation, .5*attenuation+.5*average)
    displacement *= attenuation
    before = evaluate_mesh(base, evidence, resolution=128)
    report = dict(revision=REVISION, method='normal-compatible local surface displacement with photographic weights',
        input_photograph_count=len(evidence.source_ids), views=estimates, base_candidate=0, donors=donors,
        source_indices=list(map(int, source_indices)), base_geometry_hash=geometry_hash(base),
        weight_artifact='fusion25-weights.npz', missing_evidence=['No semantic front labels', 'No exact camera calibration',
            'No exhaustive self-intersection check', 'Topology-changing patch insertion is not implemented'],
        accepted=False, decision='preserved', assembly_applied=False, topology_preserved=True,
        visual_acceptance='unreviewed', baseline_quality=before)
    report['locally_damped_vertices'] = int(np.count_nonzero(attenuation < .99))
    attempts = []
    result = base.copy()
    alpha = 1.
    for _ in range(7):
        check_cancel()
        result.vertices = points + normals*(alpha*displacement[:, None])
        structure = _structure(base, result)
        quality = evaluate_mesh(result, evidence, resolution=128) if structure['passed'] else None
        photo_pass = quality is not None and all(
            b['silhouette_iou'] >= a['silhouette_iou']-.015 and b['depth_residual'] <= a['depth_residual']*1.05+.001
            for a, b in zip(before['views'], quality['views']))
        attempts.append(dict(scale=alpha, structure=structure, photographic_nonregression=bool(photo_pass)))
        if structure['passed'] and photo_pass:
            break
        alpha *= .5
    delta = np.linalg.norm(np.asarray(result.vertices)-points, axis=1)
    changed = delta > span*1e-6
    success = bool(attempts[-1]['structure']['passed'] and attempts[-1]['photographic_nonregression'] and np.count_nonzero(changed) >= max(8, len(points)*.001))
    if not success:
        result = base.copy()
        delta[:] = 0
        report['reason'] = 'No donor displacement passed compatibility, geometry and photographic gates'
    report.update(accepted=success, decision='accepted' if success else 'preserved', assembly_applied=success,
        status='blended' if success else 'no_fusion', summary='Fusion 2.5 surface transfer passed bounded checks; visual review required.' if success else report['reason'],
        attempts=attempts, applied_scale=alpha if success else 0., modified_vertices=int(np.count_nonzero(delta > span*1e-6)),
        maximum_displacement=float(delta.max()), rms_displacement=float(np.sqrt(np.mean(delta**2))),
        quality=quality if success else before, output_geometry_hash=geometry_hash(result))
    normalized = weights / np.maximum(weights.sum(axis=1, keepdims=True), 1e-12)
    report['weights_kind'] = 'photographic correspondence weights before local damping/backtracking; not volume fractions'
    report['overlay_stage'] = 'fusion surface before optional CADFit and textures'
    for donor in donors:
        donor['modified_weighted_vertices'] = int(np.count_nonzero((weights[:, donor['candidate']] > .01) & (delta > span*1e-6)))
    if not success:
        normalized[:] = 0
        normalized[:, 0] = 1
    np.savez_compressed(work/'fusion25-weights.npz', weights=normalized, displacement=delta,
        displacement_vectors=np.asarray(result.vertices)-points, local_attenuation=attenuation,
        vertices=result.vertices, faces=result.faces)
    overlay = result.copy()
    palette = np.array([[90, 150, 245, 255], [245, 170, 65, 255], [180, 90, 235, 255], [65, 210, 130, 255]], dtype=float)
    overlay.visual = trimesh.visual.ColorVisuals(mesh=overlay, vertex_colors=np.clip(normalized @ palette[np.arange(len(meshes)) % len(palette)], 0, 255).astype(np.uint8))
    overlay.export(work/'fusion25-contributions.glb')
    result.export(work/'fusion25-world.glb')
    (work/'fusion25-report.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
    return result, report


def run_engine(*args, **kwargs):
    """Separate opt-in entry point sharing proven inference/export lifecycle."""
    from genie3d_api.fusion_engine import run_engine as existing_engine
    return existing_engine(*args, **kwargs, fusion25=True)
