"""Stage 1 geometric evidence on immutable ordered source geometry.

No corrections, surface representation, semantic labels or acceptance decisions.
Legacy v2 detectors are called as pure proposal functions, never recover_target.
All recognition thresholds are heuristic analysis settings, not quality gates.
"""
from dataclasses import asdict, dataclass
import hashlib

import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree
from scipy.optimize import least_squares

from .features_v2 import plane_candidates, cylinder_candidates, curved_plane_support


@dataclass(frozen=True)
class AnalysisConfig:
    seed: int = 20261107
    maximum_vertices: int = 300000
    maximum_faces: int = 500000
    detector_samples: int = 4096
    descriptor_samples: int = 2048
    maximum_components: int = 16
    neighborhood_size: int = 48
    spatial_radii: tuple = (.015, .05)
    primitive_tolerances: tuple = (.004, .012)
    sharp_angle_degrees: float = 35.

    def validate(self):
        for key, low, high in [('maximum_vertices', 3, 300000), ('maximum_faces', 1, 500000),
                               ('detector_samples', 64, 12000), ('descriptor_samples', 8, 8192),
                               ('maximum_components', 1, 32), ('neighborhood_size', 8, 128)]:
            value = getattr(self, key)
            if type(value) is not int or not low <= value <= high:
                raise ValueError('Invalid analysis budget: ' + key)
        if type(self.seed) is not int or not 0 <= self.seed < 2**32:
            raise ValueError('Invalid analysis seed')
        for values in (self.spatial_radii, self.primitive_tolerances):
            if (not 2 <= len(values) <= 4 or any(not np.isfinite(x) or not 0 < x <= .1 for x in values)
                    or list(values) != sorted(set(values))):
                raise ValueError('Expected distinct increasing bounded analysis scales')
        if not np.isfinite(self.sharp_angle_degrees) or not 5 <= self.sharp_angle_degrees <= 90:
            raise ValueError('Invalid sharp angle')


def geometry_hash(vertices, faces):
    """Identity includes ordering and connectivity, independently of GLB bytes."""
    digest = hashlib.sha256()
    for array, dtype in ((vertices, '<f8'), (faces, '<i8')):
        value = np.ascontiguousarray(array, dtype=dtype)
        digest.update(np.asarray(value.shape, dtype='<i8').tobytes())
        digest.update(value.tobytes())
    return digest.hexdigest()


def _guard(config, check_cancel):
    """Honor cancellation; host-memory telemetry cannot deny recognition."""
    check_cancel()


def _mesh(source, config):
    import trimesh
    points, faces = np.asarray(source.vertices), np.asarray(source.faces)
    if (points.ndim != 2 or points.shape[1] != 3 or not 3 <= len(points) <= config.maximum_vertices
            or not np.isfinite(points).all() or np.abs(points).max() > 1e10 or faces.ndim != 2 or faces.shape[1] != 3
            or not 1 <= len(faces) <= config.maximum_faces or not np.issubdtype(faces.dtype, np.integer)
            or faces.min() < 0 or faces.max() >= len(points)):
        raise ValueError('Source exceeds finite ordered triangle analysis budgets')
    if np.ptp(points, axis=0).max() <= 0:
        raise ValueError('Source has no spatial extent')
    # Own normals/caches and arrays; trimesh must never modify the caller's mesh.
    mesh = trimesh.Trimesh(points.copy(), faces.copy(), process=False)
    if (mesh.area_faces <= float(max(mesh.extents))**2 * 1e-16).any():
        raise ValueError('Degenerate source triangles cannot supply reliable evidence')
    return mesh


def _adjacency(mesh):
    edges = mesh.edges_unique
    a, b = np.r_[edges[:, 0], edges[:, 1]], np.r_[edges[:, 1], edges[:, 0]]
    return coo_matrix((np.ones(len(a), dtype=np.uint8), (a, b)), shape=(len(mesh.vertices),) * 2).tocsr()


def _pieces(ids, adjacency, minimum=40):
    if len(ids) < minimum:
        return []
    count, labels = connected_components(adjacency[ids][:, ids], directed=False)
    sizes = np.bincount(labels, minlength=count); offsets = np.r_[0, np.cumsum(sizes)]
    order = np.argsort(labels, kind='stable')
    return [np.sort(ids[order[offsets[i]:offsets[i + 1]]]) for i in np.flatnonzero(sizes >= minimum)]


def _axis_sign(axis):
    axis = np.asarray(axis, dtype=float)
    return axis if axis[np.abs(axis).argmax()] >= 0 else -axis


def _distances(points, feature):
    if feature['kind'] == 'plane':
        return np.abs(points @ feature['normal'] + feature['offset'])
    delta = points - feature['center']
    radial = delta - (delta @ feature['axis'])[:, None] * feature['axis']
    return np.abs(np.linalg.norm(radial, axis=1) - feature['radius'])


def _support(points, normals, feature, tolerance):
    mask = _distances(points, feature) < tolerance * 1.5
    if feature['kind'] == 'plane':
        mask &= np.abs(normals @ feature['normal']) > .9
    else:
        axial = (points - feature['center']) @ feature['axis']
        mask &= (np.abs(normals @ feature['axis']) < .75) & (axial >= feature['low'] - tolerance) & (axial <= feature['high'] + tolerance)
    return mask


def _refit(points, proposal, extent, tolerance):
    """Refit connected original support, never only proxy/sample parameters."""
    if proposal['kind'] == 'plane':
        if curved_plane_support(points, extent, tolerance):
            return None
        center = points.mean(axis=0)
        _, _, axes = np.linalg.svd(points - center, full_matrices=False)
        normal = _axis_sign(axes[-1])
        return dict(kind='plane', normal=normal.tolist(), offset=float(-normal @ center))
    axis = _axis_sign(proposal['axis'])
    center = np.asarray(proposal['center'])
    x = np.cross(axis, np.eye(3)[np.abs(axis).argmin()]); x /= np.linalg.norm(x)
    y = np.cross(axis, x)
    q = np.column_stack([(points - center) @ x, (points - center) @ y])
    sample = q[np.linspace(0, len(q) - 1, min(len(q), 8192), dtype=int)]
    fit = least_squares(lambda v: np.linalg.norm(sample - v[:2], axis=1) - v[2],
                        [0., 0., proposal['radius']], bounds=([-extent, -extent, extent * .001], [extent, extent, extent * 3]),
                        loss='soft_l1', f_scale=tolerance, max_nfev=50)
    if not fit.success:
        return None
    center = center + x * fit.x[0] + y * fit.x[1]
    angles = np.sort(np.mod(np.arctan2(q[:, 1] - fit.x[1], q[:, 0] - fit.x[0]), 2 * np.pi))
    coverage = float(2 * np.pi - np.diff(np.r_[angles, angles[0] + 2 * np.pi]).max())
    axial = (points - center) @ axis
    if coverage < 1.5 * np.pi or np.ptp(axial) < extent * .03:
        return None
    return dict(kind='cylinder', center=center.tolist(), axis=axis.tolist(), radius=float(fit.x[2]),
                low=float(axial.min()), high=float(axial.max()), angular_coverage_degrees=float(np.degrees(coverage)))


def recognize_primitives(mesh, config, adjacency, labels, check_cancel):
    """Unchanged v2 proposal functions; full-resolution connected support adapter."""
    points, normals = np.asarray(mesh.vertices), np.asarray(mesh.vertex_normals)
    extent = float(max(mesh.extents)); features = []; skipped = []
    sizes = np.bincount(labels); groups = np.argsort(-sizes, kind='stable')
    if len(groups) > config.maximum_components:
        skipped.append(dict(components=len(groups) - config.maximum_components, reason='component detector budget; preserve'))
    total_support = 0
    for group in groups[:config.maximum_components]:
        _guard(config, check_cancel)
        ids = np.flatnonzero(labels == group)
        if len(ids) < 64:
            skipped.append(dict(component=int(group), reason='insufficient primitive support; preserve')); continue
        sample_ids = ids[np.linspace(0, len(ids) - 1, min(len(ids), config.detector_samples), dtype=int)]
        for fraction in config.primitive_tolerances:
            _guard(config, check_cancel)
            tolerance = extent * fraction
            proposals = plane_candidates(points[sample_ids], normals[sample_ids], extent, seed=config.seed, tolerance=tolerance)
            _guard(config, check_cancel)
            proposals += cylinder_candidates(points[sample_ids], normals[sample_ids], extent, seed=config.seed, tolerance=tolerance)
            for proposal in proposals:
                _guard(config, check_cancel)
                mask = _support(points[ids], normals[ids], proposal, tolerance)
                for support in _pieces(ids[mask], adjacency):
                    value = _refit(points[support], proposal, extent, tolerance)
                    if value is None:
                        continue
                    # Recheck expanded source support after refitting. Supports
                    # cannot bridge disconnected regions through empty space.
                    remask = _support(points[ids], normals[ids], value, tolerance)
                    for full in _pieces(ids[remask], adjacency):
                        if not np.intersect1d(full, support).size:
                            continue
                        distance = _distances(points[full], value)
                        if value['kind'] == 'plane' and curved_plane_support(points[full], extent, tolerance):
                            continue
                        old = next((f for f in features if f['kind'] == value['kind'] and
                                    len(np.intersect1d(full, f['source_vertices'])) > .7 * max(len(full), len(f['source_vertices']))), None)
                        if old is not None:
                            if fraction not in old['evidence']['detection_tolerances_fraction']:
                                old['evidence']['detection_tolerances_fraction'].append(fraction)
                            continue
                        token = hashlib.sha256(np.asarray(full, dtype='<i8').tobytes()).hexdigest()[:16]
                        total_support += len(full)
                        if total_support > 1000000:
                            raise RuntimeError('Recognition support budget exceeded; preserve source')
                        features.append(dict(value, id=f'{value["kind"]}-{token}', component=int(group),
                            source_vertices=full.tolist(), policy='preserve',
                            evidence=dict(detector='v2 geometric proposal / connected original support refit',
                                detection_tolerances_fraction=[fraction], support_count=len(full),
                                residual_p95_fraction=float(np.quantile(distance, .95) / extent),
                                residual_max_fraction=float(distance.max() / extent)),
                            uncertainty=dict(calibrated_probability=None, axis_refined=False if value['kind'] == 'cylinder' else None,
                                qualification='Uncalibrated geometric hypothesis; no automatic correction authorized')))
                        if len(features) > 128:
                            raise RuntimeError('Recognition candidate budget exceeded; preserve source')
    return features, skipped


def _chains(edges):
    """Deterministic chains split at junctions; closed loops repeat the first ID."""
    links = {}
    for a, b in edges:
        links.setdefault(int(a), set()).add(int(b)); links.setdefault(int(b), set()).add(int(a))
    unused = {tuple(sorted((int(a), int(b)))) for a, b in edges}; result = []
    for start in [*sorted(v for v in links if len(links[v]) != 2), *sorted(links)]:
        for neighbor in sorted(links[start]):
            edge = tuple(sorted((start, neighbor)))
            if edge not in unused:
                continue
            unused.remove(edge); chain = [start, neighbor]
            while len(links[chain[-1]]) == 2 and chain[-1] != start:
                next_id = next(v for v in sorted(links[chain[-1]]) if v != chain[-2])
                edge = tuple(sorted((chain[-1], next_id)))
                if edge not in unused:
                    break
                unused.remove(edge); chain.append(next_id)
            result.append(chain)
    return result


def edge_features(mesh, config):
    edges = np.sort(mesh.edges, axis=1)
    unique, count = np.unique(edges, axis=0, return_counts=True)
    boundary, nonmanifold = unique[count == 1], unique[count > 2]
    pairs = mesh.face_adjacency
    angle = np.degrees(np.arccos(np.clip(np.einsum('ij,ij->i', mesh.face_normals[pairs[:, 0]], mesh.face_normals[pairs[:, 1]]), -1, 1)))
    sharp = mesh.face_adjacency_edges[angle >= config.sharp_angle_degrees]
    return dict(boundary_chains=_chains(boundary), sharp_chains=_chains(sharp),
                boundary_edges=boundary.tolist(), sharp_edges=sharp.tolist(), nonmanifold_edges=nonmanifold.tolist(),
                qualification='Source index adjacency; no welding. Dihedral chains are geometric discontinuities, not semantic contours.')


def multiscale_evidence(mesh, adjacency, config, check_cancel):
    points = np.asarray(mesh.vertices); normals = np.asarray(mesh.vertex_normals); extent = float(max(mesh.extents))
    sample_ids = np.linspace(0, len(points) - 1, min(len(points), config.descriptor_samples), dtype=int)
    tree = cKDTree(points); rows = []; risks = set(); opposite = set()
    # Index anchors are exact correspondence to original faces, without a
    # nearest-sheet projection. Unused vertices are rejected by the caller.
    incident = np.full(len(points), -1, dtype=np.int64)
    for slot in range(3):
        incident[mesh.faces[:, slot]] = np.arange(len(mesh.faces))
    for fraction in config.spatial_radii:
        radius = extent * fraction; scale_rows = []
        for start in range(0, len(sample_ids), 128):
            _guard(config, check_cancel)
            batch = sample_ids[start:start + 128]
            distance, near = tree.query(points[batch], k=min(config.neighborhood_size, len(points)), distance_upper_bound=radius)
            for vertex, distances, neighbors in zip(batch, distance, near):
                valid = neighbors[np.isfinite(distances)]
                pool = set(valid.tolist()); seen = {int(vertex)}; todo = [int(vertex)]
                while todo:
                    current = todo.pop()
                    for value in adjacency.indices[adjacency.indptr[current]:adjacency.indptr[current + 1]]:
                        value = int(value)
                        if value in pool and value not in seen:
                            seen.add(value); todo.append(value)
                ids = np.array(sorted(seen), dtype=int)
                # Local connectivity rejects shortcuts to the opposing sheet,
                # even when both sheets are connected far away.
                incompatible = valid[normals[valid] @ normals[vertex] < -.5]
                if len(incompatible):
                    opposite.add(int(vertex))
                value = dict(source_vertex=int(vertex), radius=radius, connected_neighbors=len(ids),
                             excluded_nearby_vertices=len(valid) - len(ids), sufficient_support=len(ids) >= 8)
                if len(ids) >= 8:
                    q = points[ids] - points[ids].mean(axis=0)
                    _, _, axes = np.linalg.svd(q, full_matrices=False)
                    height = q @ axes[-1]
                    spread = float(np.quantile(1 - np.clip(normals[ids] @ normals[vertex], -1, 1), .9))
                    value.update(height_rms_fraction=float(np.sqrt(np.mean(height**2)) / extent), normal_spread=spread)
                    if spread > 1 - np.cos(np.radians(config.sharp_angle_degrees)):
                        risks.add(int(vertex))
                else:
                    risks.add(int(vertex))
                scale_rows.append(value)
        rows.append(dict(radius_fraction=fraction, samples=scale_rows))
    anchors = []
    for i in sample_ids:
        face = int(incident[i]); bary = [0., 0., 0.]; bary[list(mesh.faces[face]).index(int(i))] = 1.
        anchors.append(dict(source_vertex=int(i), source_face=face, barycentric=bary))
    return dict(scales=rows, source_anchors=anchors, detail_risk_vertices=sorted(risks), opposite_sheet_risk_vertices=sorted(opposite),
                qualification='Bounded physical-radius, topology-local PCA/normal evidence at source anchors; risk is not semantic recognition. Unsampled geometry stays preserved.')


def map_to_source(source, points, normals=None, *, distance_fraction=.01, ambiguity_fraction=1e-5,
                  config=None, check_cancel=lambda: None):
    """Bounded optional proxy/query mapping. Ambiguous sheets stay unmapped.

    Returns source triangle+barycentric references, never a guessed vertex ID.
    Equally plausible edge-connected triangles form one local fan. A shared
    vertex alone does not merge disconnected face fans.
    """
    config = config or AnalysisConfig(); config.validate(); _guard(config, check_cancel)
    mesh = _mesh(source, config); points = np.asarray(points, dtype=float)
    if points.ndim != 2 or points.shape[1] != 3 or not 1 <= len(points) <= 8192 or not np.isfinite(points).all():
        raise ValueError('Invalid mapping sample budget/coordinates')
    if not 0 < distance_fraction <= .05 or not 0 <= ambiguity_fraction <= distance_fraction:
        raise ValueError('Invalid mapping tolerances')
    if normals is not None:
        normals = np.asarray(normals, dtype=float)
        if normals.shape != points.shape or not np.isfinite(normals).all() or (np.linalg.norm(normals, axis=1) < 1e-12).any():
            raise ValueError('Invalid mapping normals')
        normals = normals / np.linalg.norm(normals, axis=1)[:, None]
    import trimesh
    extent = float(max(mesh.extents)); radius = extent * distance_fraction; result = []
    for i, point in enumerate(points):
        if i % 32 == 0:
            _guard(config, check_cancel)
        # Stop enumeration before a dense/sprawling query can allocate an
        # unbounded candidate array. Never convert overflow into a mapping.
        candidates = []
        for face in mesh.triangles_tree.intersection(np.r_[point - radius, point + radius]):
            candidates.append(int(face))
            if len(candidates) > 256:
                break
        if len(candidates) > 256:
            result.append(dict(status='preserve', reason='mapping candidate budget')); continue
        ids = np.array(sorted(candidates), dtype=int)
        if normals is not None and len(ids):
            ids = ids[mesh.face_normals[ids] @ normals[i] >= .5]
        if not len(ids):
            result.append(dict(status='preserve', reason='no compatible source evidence')); continue
        closest = trimesh.triangles.closest_point(mesh.triangles[ids], np.tile(point, (len(ids), 1)))
        distances = np.linalg.norm(closest - point, axis=1); order = np.argsort(distances, kind='stable')
        best = int(order[0]); face = int(ids[best])
        if distances[best] > radius:
            result.append(dict(status='preserve', reason='source distance envelope')); continue
        plausible = [int(j) for j in order if distances[j] - distances[best] <= extent * ambiguity_fraction]
        fan = {best}; todo = [best]
        while todo:
            current = todo.pop()
            for j in plausible:
                if j not in fan and np.intersect1d(mesh.faces[ids[current]], mesh.faces[ids[j]]).size >= 2:
                    fan.add(j); todo.append(j)
        alternate = [j for j in plausible if j not in fan]
        if alternate:
            result.append(dict(status='preserve', reason='ambiguous source sheets', candidate_faces=[face, *ids[alternate].tolist()])); continue
        bary = trimesh.triangles.points_to_barycentric(mesh.triangles[[face]], closest[[best]])[0]
        result.append(dict(status='mapped', source_face=face, barycentric=bary.tolist(), distance=float(distances[best])))
    return result


def analyze(source, config=None, *, source_bytes_sha256=None, check_cancel=lambda: None):
    """Recognize and protect, without changing any source vertex or face."""
    config = config or AnalysisConfig(); config.validate(); _guard(config, check_cancel)
    if source_bytes_sha256 is not None and (not isinstance(source_bytes_sha256, str) or len(source_bytes_sha256) != 64
                                          or any(c not in '0123456789abcdef' for c in source_bytes_sha256)):
        raise ValueError('Invalid source byte hash')
    mesh = _mesh(source, config)
    if len(np.unique(mesh.faces)) != len(mesh.vertices):
        raise ValueError('Unreferenced vertices lack source-face correspondence')
    identity = geometry_hash(mesh.vertices, mesh.faces); adjacency = _adjacency(mesh)
    components, labels = connected_components(adjacency, directed=False)
    edges = edge_features(mesh, config); _guard(config, check_cancel)
    descriptors = multiscale_evidence(mesh, adjacency, config, check_cancel)
    features, skipped = recognize_primitives(mesh, config, adjacency, labels, check_cancel)
    # Derived intersections need original boundary support. They are geometric
    # hypotheses, not an independent observed-circle or semantic wheel detector.
    circles = []; curve_support = 0; points = np.asarray(mesh.vertices); extent = float(max(mesh.extents))
    for cylinder in (f for f in features if f['kind'] == 'cylinder'):
        axis = np.asarray(cylinder['axis']); center = np.asarray(cylinder['center'])
        for plane in (f for f in features if f['kind'] == 'plane' and f['component'] == cylinder['component']):
            _guard(config, check_cancel)
            normal = np.asarray(plane['normal']); dot = normal @ axis
            if abs(dot) < .99:
                continue
            t = -(normal @ center + plane['offset']) / dot
            if not cylinder['low'] - extent * .02 <= t <= cylinder['high'] + extent * .02:
                continue
            origin = center + t * axis; delta = points - origin
            height = delta @ axis; radial = np.linalg.norm(delta - height[:, None] * axis, axis=1)
            ids = np.flatnonzero((labels == cylinder['component']) & (np.abs(height) < extent * .012)
                                 & (np.abs(radial - cylinder['radius']) < extent * .012))
            nearby = np.zeros(len(points), dtype=bool); nearby[cylinder['source_vertices']] = True
            nearby = nearby | (adjacency @ nearby > 0)
            plane_nearby = np.zeros(len(points), dtype=bool); plane_nearby[plane['source_vertices']] = True
            nearby &= plane_nearby | (adjacency @ plane_nearby > 0)
            ids = ids[nearby[ids]]
            if len(ids) >= 12:
                curve_support += len(ids)
                if len(circles) >= 128 or curve_support > 500000:
                    raise RuntimeError('Derived curve evidence budget exceeded; preserve source')
                circles.append(dict(id=f'circle-{len(circles)}', kind='derived-circle', center=origin.tolist(),
                                    normal=axis.tolist(), radius=cylinder['radius'], source_vertices=ids.tolist(),
                                    parents=[cylinder['id'], plane['id']], policy='preserve', calibrated_probability=None))
    claimed = np.zeros(len(points), dtype=np.uint16)
    for feature in features:
        mask = np.zeros(len(points), dtype=bool); mask[feature['source_vertices']] = True
        feature['source_faces'] = np.flatnonzero(mask[mesh.faces].all(axis=1)).tolist()
        claimed[feature['source_vertices']] += 1
    ambiguous = np.flatnonzero(claimed > 1)
    protected = set(descriptors['detail_risk_vertices']) | set(descriptors['opposite_sheet_risk_vertices'])
    protected.update(ambiguous.tolist())
    for name in ('boundary_edges', 'sharp_edges', 'nonmanifold_edges'):
        protected.update(np.asarray(edges[name], dtype=int).reshape(-1).tolist())
    _guard(config, check_cancel)
    if geometry_hash(source.vertices, source.faces) != identity:
        raise RuntimeError('Source geometry changed during analysis')
    return dict(version=1, stage='recognition-only', accepted=False, policy='preserve',
        source=dict(geometry_sha256=identity, bytes_sha256=source_bytes_sha256, vertices=len(points), faces=len(mesh.faces),
                    components=components, frame='ordered source mesh coordinates; no recenter/scale/weld', extent=extent),
        config=asdict(config), features=features, curves=circles, edges=edges, multiscale=descriptors,
        protected_vertices=sorted(protected), ambiguous_vertices=ambiguous.tolist(),
        unknown_vertices=np.flatnonzero(claimed == 0).tolist(), skipped=skipped,
        limits=['Geometric hypotheses are uncalibrated and authorize no correction.',
                'No symmetry/semantic part recognition, general curve recovery or GIG document is implemented.',
                'Primitive proposals use bounded source samples; small/partial features can be missed.',
                'Risk descriptors cover source anchors only; absence of a risk flag does not make geometry safe to change.'])
