"""Object-independent prior registration and bounded projective SDF fusion."""
from __future__ import annotations
import numpy as np
import trimesh
from scipy.spatial import cKDTree
from scipy.ndimage import distance_transform_edt
from genie3d_api.fusion_evidence import backproject, project, evaluate_mesh, normal_depth_step, refinement_accepted
from genie3d_api.error_formatter import ReconstructionQualityError


def validate_surface(mesh, require_closed=False):
    """Object-independent structural checks; holes and separate solids are legitimate.

    This does not certify self-intersection freedom, wall thickness or print scale.
    """
    if not len(mesh.faces) or not np.isfinite(mesh.vertices).all() or np.any(mesh.area_faces <= 1e-14):
        raise ReconstructionQualityError("Mesh contains empty, non-finite or degenerate geometry.")
    parts = mesh.split(only_watertight=False)
    closed = bool(mesh.is_watertight and all(part.is_volume for part in parts))
    if require_closed and not closed:
        raise ReconstructionQualityError("Printable export needs consistently oriented closed components.")
    return {"components": len(parts), "closed_volume": closed, "raw_mesh_watertight": bool(mesh.is_watertight),
            "self_intersections": "not_measured", "physical_scale": "uncalibrated"}


def _winding_number(mesh, point):
    vectors = mesh.triangles-point
    lengths = np.linalg.norm(vectors, axis=2)
    a, b, c = vectors[:, 0], vectors[:, 1], vectors[:, 2]
    numerator = np.einsum('ij,ij->i', a, np.cross(b, c))
    denominator = (np.prod(lengths, axis=1)+np.einsum('ij,ij->i', a, b)*lengths[:, 2]
                   +np.einsum('ij,ij->i', b, c)*lengths[:, 0]+np.einsum('ij,ij->i', c, a)*lengths[:, 1])
    return abs(float(np.arctan2(numerator, denominator).sum()/(2*np.pi)))


def prepare_printable(mesh):
    """Orient a separate print copy while retaining all components and cavities.

    Geometry is never filled, smoothed, mirrored or deleted. Nested negative shells
    represent cavities; independent negative shells are flipped on this copy only.
    """
    validate_surface(mesh)
    parts = [part.copy() for part in mesh.split(only_watertight=False)]
    repaired = []
    for i, part in enumerate(parts):
        if not part.is_watertight:
            raise ReconstructionQualityError("Printable export contains an open component.")
        trimesh.repair.fix_winding(part)
        nesting = 0
        samples = part.vertices[::max(1, len(part.vertices)//32)][:32]
        for j, other in enumerate(parts):
            if i == j or np.any(part.bounds[1] < other.bounds[0]) or np.any(part.bounds[0] > other.bounds[1]):
                continue
            winding = np.array([_winding_number(other, point) for point in samples])
            if np.any((winding > .05) & (winding < .95)) or (np.any(winding > .95) and np.any(winding < .05)):
                raise ReconstructionQualityError("Intersecting or ambiguous shells require print review.")
            nesting += int(np.all(winding > .95))
        if abs(part.volume) < max(float(np.prod(part.extents)), 1e-30)*1e-10:
            raise ReconstructionQualityError("Printable component has degenerate volume.")
        if (part.volume > 0) != (nesting % 2 == 0):
            part.invert()
            repaired.append(i)
    result = trimesh.util.concatenate(parts)
    return result, {"components": len(parts), "closed_volume": True, "orientation_repaired_components": repaired,
                    "physical_scale": "uncalibrated", "self_intersections": "between-shell sample check only"}


def evidence_points(evidence, supported=True):
    chunks = []
    seen = set()
    for i, sid in enumerate(evidence.source_ids):
        if sid in seen:
            continue
        seen.add(sid)
        d, c = evidence.depth[i], evidence.confidence[i]
        valid = evidence.masks[i] & np.isfinite(d) & (d > 0) & np.isfinite(c)
        if supported and evidence.support is not None:
            valid &= (evidence.support[i] > 0) & (evidence.conflict[i] == 0)
        if valid.any():
            valid &= c >= np.percentile(c[valid], 40)
            p = backproject(d, evidence.intrinsics[i], evidence.extrinsics[i])[valid]
            chunks.append(p[::max(1, len(p)//4000)])
    if not chunks:
        raise ReconstructionQualityError("No independently supported geometry; additional overlapping photos are needed.")
    return np.concatenate(chunks)


def align_prior(mesh, evidence):
    """Uniform-scale, trimmed ICP with camera-up and eight yaw hypotheses."""
    points = evidence_points(evidence, supported=False)
    if len(points) < 32:
        raise ReconstructionQualityError("Insufficient evidence to align the shape prior.")
    up = np.mean([-e[:3, :3].T[:, 1] for e in evidence.extrinsics], axis=0)
    if np.linalg.norm(up) < 0.2:
        raise ReconstructionQualityError("Camera-up votes are ambiguous; cannot choose a reliable upright frame.")
    up /= np.linalg.norm(up)
    up_transform = trimesh.geometry.align_vectors([0, 1, 0], up)
    lo, hi = np.percentile(points, [2, 98], axis=0)
    span = np.linalg.norm(hi-lo)
    if span < 1e-6:
        raise ReconstructionQualityError("Degenerate evidence scale.")
    vertices = np.asarray(mesh.vertices)
    scale = span/max(np.linalg.norm(mesh.extents), 1e-8)
    center = mesh.bounds.mean(axis=0)
    candidates = []
    target = points[::max(1, len(points)//2000)]
    for yaw in np.arange(8)*np.pi/4:
        transform = up_transform @ trimesh.transformations.rotation_matrix(yaw, [0, 1, 0])
        transform[:3, :3] *= scale
        transform[:3, 3] = (lo+hi)/2-transform[:3, :3]@center
        # Evidence -> nearest prior: missing surfaces must not pull the prior into the visible half.
        for _ in range(8):
            transformed = trimesh.transform_points(vertices, transform)
            dist, idx = cKDTree(transformed).query(target)
            good = dist <= np.percentile(dist, 75)
            src, dst = transformed[idx[good]], target[good]
            if len(src) < 16:
                break
            a, b = src.mean(0), dst.mean(0)
            u, _, vt = np.linalg.svd((src-a).T@(dst-b))
            r = vt.T@u.T
            if np.linalg.det(r) < 0:
                vt[-1] *= -1
                r = vt.T@u.T
            step = np.eye(4)
            # Solve uniform scale too; never stretch individual object axes.
            rotated = (src-a)@r.T
            ratio = np.clip(np.sum(rotated*(dst-b))/max(np.sum(rotated**2), 1e-9), .98, 1.02)
            step[:3, :3], step[:3, 3] = ratio*r, b-ratio*r@a
            transform = step@transform
        aligned = mesh.copy()
        aligned.apply_transform(transform)
        quality = evaluate_mesh(aligned, evidence, resolution=128)
        candidates.append((quality["objective"], aligned, transform))
    candidates.sort(key=lambda item: item[0])
    _, aligned, transform = candidates[0]
    return aligned, transform, {"orientation_scores": [float(c[0]) for c in candidates],
        "orientation_ambiguous": bool(candidates[1][0]-candidates[0][0] < 0.005)}


def fuse_sdf(prior, evidence, resolution=160, check_cancel=lambda: None):
    """Positive outside SDF. Unsupported and contradictory voxels retain the prior.

    Mesh voxelization supplies a closed prior field; measured projective distances
    replace a bounded band only with agreement from at least two independent views.
    CPU slabs bound projection memory. No largest-component deletion or symmetry.
    """
    from skimage.measure import marching_cubes
    if not prior.is_watertight:
        raise ReconstructionQualityError("The shape prior is not closed; SDF completion requires a valid volume.")
    resolution = int(np.clip(resolution, 64, 192))
    bounds = prior.bounds.copy()
    if evidence.support is not None and np.any(evidence.support > 0):
        measured = evidence_points(evidence, supported=True)
        bounds[0] = np.minimum(bounds[0], measured.min(0))
        bounds[1] = np.maximum(bounds[1], measured.max(0))
    pitch = float(max(bounds[1]-bounds[0]))/resolution
    voxels = prior.voxelized(pitch).fill()
    low_pad = np.maximum(5, np.ceil((voxels.transform[:3, 3]-bounds[0])/pitch).astype(int)+5)
    last = voxels.transform[:3, 3]+(np.array(voxels.shape)-1)*pitch
    high_pad = np.maximum(5, np.ceil((bounds[1]-last)/pitch).astype(int)+5)
    shape = np.array(voxels.shape)+low_pad+high_pad
    if np.prod(shape) > 10_000_000:
        raise ReconstructionQualityError("Fusion grid exceeds the local memory budget.")
    inside = np.pad(voxels.matrix.astype(bool), tuple(zip(low_pad, high_pad)))
    origin = voxels.transform[:3, 3]-low_pad*pitch
    sdf = (distance_transform_edt(~inside)-distance_transform_edt(inside)).astype(np.float32)*pitch
    field = sdf.ravel()
    support_field = np.zeros(field.shape, np.uint8)
    conflict_field = np.zeros(field.shape, np.uint8)
    band = 4*pitch
    h, w = evidence.depth.shape[1:]
    unique = list(dict.fromkeys(evidence.source_ids))
    for start in range(0, field.size, 65536):
        check_cancel()
        end = min(start+65536, field.size)
        indices = np.array(np.unravel_index(np.arange(start, end), inside.shape)).T
        points = origin+indices*pitch
        samples = []
        for sid in unique:
            i = evidence.source_ids.index(sid)
            if evidence.prior_assisted and evidence.prior_assisted[i]:
                continue
            uv, z = project(points, evidence.intrinsics[i], evidence.extrinsics[i])
            xy = np.rint(uv).astype(int)
            valid = (z > 0) & (xy[:, 0] >= 0) & (xy[:, 0] < w) & (xy[:, 1] >= 0) & (xy[:, 1] < h)
            ids = np.flatnonzero(valid)
            x, y = xy[ids].T
            d = evidence.depth[i, y, x]
            good = evidence.masks[i, y, x] & np.isfinite(d) & (d > 0)
            if evidence.support is not None:
                good &= (evidence.support[i, y, x] > 0) & (evidence.conflict[i, y, x] == 0)
            residual = d-z[ids]
            good &= np.abs(residual) <= band
            sample = np.full(end-start, np.nan, np.float32)
            sample[ids[good]] = residual[good]
            samples.append(sample)
        if not samples:
            continue
        values = np.stack(samples)
        count = np.isfinite(values).sum(axis=0)
        total = np.nansum(values, axis=0)
        mean = total/np.maximum(count, 1)
        spread = np.sqrt(np.nansum((values-mean)**2, axis=0)/np.maximum(count, 1))
        conflict = (count >= 2) & (spread > pitch*1.5)
        accepted = (count >= 2) & ~conflict
        weight = np.minimum(count/3, 1)*accepted
        # Retain the prior away from observed zero crossings; blend band edges continuously.
        weight *= np.clip(1-np.abs(mean)/band, 0, 1)
        old = field[start:end]
        old[:] = old*(1-weight)+mean*weight
        support_field[start:end] = np.where(accepted, count, 0)
        conflict_field[start:end] = conflict.astype(np.uint8)
    # A strictly positive boundary prevents open extraction at the allocated box.
    grid = field.reshape(inside.shape)
    for axis in range(3):
        for side in (0, -1):
            sl = [slice(None)]*3
            sl[axis] = side
            grid[tuple(sl)] = band
    verts, faces, _, _ = marching_cubes(grid, 0, spacing=(pitch,)*3)
    verts += origin
    mesh = trimesh.Trimesh(verts, faces, process=False)
    trimesh.repair.fix_normals(mesh, multibody=True)
    ijk = np.clip(np.rint((verts-origin)/pitch).astype(int), 0, np.array(inside.shape)-1)
    flat = np.ravel_multi_index(ijk.T, inside.shape)
    provenance = np.where(conflict_field[flat] > 0, 2, np.where(support_field[flat] >= 2, 1, 0)).astype(np.uint8)
    return mesh, provenance


def refine_surface(mesh, evidence, check_cancel=lambda: None):
    """Visibility-gated normal correction with a per-view line search.

    This is a finishing data term, not a substitute for topology-changing SDF
    fusion. It also provides a conservative improvement when grid quantization
    makes the SDF proposal worse than the original prior.
    """
    from scipy.sparse import coo_matrix
    result = mesh.copy()
    before = evaluate_mesh(result, evidence)
    history = []
    h, w = evidence.depth.shape[1:]
    for iteration in range(2):
        check_cancel()
        vertices, normals = np.asarray(result.vertices), np.asarray(result.vertex_normals)
        total, weights = np.zeros(len(vertices)), np.zeros(len(vertices))
        seen = set()
        for i, sid in enumerate(evidence.source_ids):
            if sid in seen or (evidence.prior_assisted and evidence.prior_assisted[i]):
                continue
            seen.add(sid)
            uv, z = project(vertices, evidence.intrinsics[i], evidence.extrinsics[i])
            xy = np.rint(uv).astype(int)
            nz = (normals@evidence.extrinsics[i, :3, :3].T)[:, 2]
            valid = (z > 0) & (nz < -.25) & (xy[:, 0] >= 0) & (xy[:, 0] < w) & (xy[:, 1] >= 0) & (xy[:, 1] < h)
            ids = np.flatnonzero(valid)
            x, y = xy[ids].T
            depth = evidence.depth[i, y, x]
            confident = evidence.masks[i, y, x] & np.isfinite(depth) & (depth > 0)
            confident &= (evidence.support[i, y, x] > 0) & (evidence.conflict[i, y, x] == 0)
            confident &= np.abs(depth-z[ids]) <= .08*np.maximum(depth, 1e-6)
            ids = ids[confident]
            if not len(ids):
                continue
            delta = normal_depth_step(depth[confident]-z[ids], normals[ids], evidence.extrinsics[i, :3, :3])
            confidence = evidence.confidence[i, y[confident], x[confident]]
            finite = np.isfinite(confidence)
            confidence = np.where(finite, np.clip(confidence/max(float(np.nanmedian(confidence)), 1e-6), 0, 2), 0)
            weight = nz[ids]**2*confidence
            total[ids] += delta*weight
            weights[ids] += weight
        edges = result.edges_unique
        row, col = np.r_[edges[:, 0], edges[:, 1]], np.r_[edges[:, 1], edges[:, 0]]
        edge_lengths = np.linalg.norm(vertices[edges[:, 0]]-vertices[edges[:, 1]], axis=1)
        # Regularize displacement, not the object itself. Preserve existing creases
        # by reducing coupling across sharp normal changes.
        from scipy.sparse import diags
        from scipy.sparse.linalg import spsolve
        coupling = np.clip(np.sum(normals[row]*normals[col], axis=1), 0, 1)**4
        adjacency = coo_matrix((coupling, (row, col)), shape=(len(vertices), len(vertices))).tocsr()
        laplacian = diags(np.asarray(adjacency.sum(1)).ravel())-adjacency
        # Unsupported vertices are fixed to their prior positions. The principal
        # submatrix retains their boundary contribution to the Laplacian.
        active = weights > 0
        displacement = np.zeros(len(vertices))
        if not active.any():
            break
        system = diags(weights[active])+2*laplacian[active][:, active]
        displacement[active] = spsolve(system, total[active])
        local_length = np.bincount(row, weights=np.r_[edge_lengths, edge_lengths], minlength=len(vertices))/np.maximum(np.bincount(row, minlength=len(vertices)), 1)
        triangles = vertices[result.faces]
        longest = np.max(np.linalg.norm(triangles-np.roll(triangles, 1, axis=1), axis=2), axis=1)
        altitude = 2*result.area_faces/np.maximum(longest, 1e-12)
        local_altitude = np.full(len(vertices), np.inf)
        np.minimum.at(local_altitude, result.faces.ravel(), np.repeat(altitude, 3))
        limit = np.minimum(.35*local_length, .2*local_altitude)
        displacement = np.clip(displacement, -limit, limit)
        accepted = False
        for fraction in (1., .5, .25, .125):
            check_cancel()
            candidate = trimesh.Trimesh(vertices+normals*(fraction*displacement[:, None]), result.faces, process=False)
            new_lengths = np.linalg.norm(candidate.vertices[edges[:, 0]]-candidate.vertices[edges[:, 1]], axis=1)
            ratios = new_lengths/np.maximum(edge_lengths, 1e-12)
            if np.any(ratios < .5) or np.any(ratios > 1.5) or np.any(np.sum(candidate.face_normals*result.face_normals, axis=1) < .5):
                history.append({"iteration": iteration, "step_fraction": fraction, "accepted": False,
                                "reason": "triangle or edge distortion"})
                continue
            measured = evaluate_mesh(candidate, evidence)
            if refinement_accepted(before, measured):
                result, before, accepted = candidate, measured, True
                history.append({"iteration": iteration, "step_fraction": fraction, "accepted": True, "quality": measured})
                break
            history.append({"iteration": iteration, "step_fraction": fraction, "accepted": False,
                            "reason": "per-view fidelity gate", "quality": measured})
        if not accepted:
            break
    return result, before, history


def upright_transform(evidence, mesh):
    up = np.mean([-e[:3, :3].T[:, 1] for e in evidence.extrinsics], axis=0)
    if np.linalg.norm(up) < 0.2:
        raise ReconstructionQualityError("Cannot determine upright orientation.")
    transform = trimesh.geometry.align_vectors(up/np.linalg.norm(up), [0, 1, 0])
    points = trimesh.transform_points(mesh.vertices, transform)
    transform[1, 3] -= points[:, 1].min()
    return transform
