"""Offline source-relative local SubD representation, never product approval.

The source mesh remains part of this representation. A bound, injective chart
maps source vertices to a fitted surface; fixed source weights blend it into the
unchanged assembly. This is C0 attachment, not a whole-object SubD conversion.
GIG v1 supplies protection, not permission to correct. No host-RAM admission.
"""
from copy import deepcopy
import json
from pathlib import Path

import numpy as np
from scipy.sparse import csr_matrix, diags, eye, vstack
from scipy.sparse.linalg import lsmr

from . import intent, organic_v3, subdivision
from .analysis_v3 import geometry_hash
from .autocorrect import digest

SCHEMA = 'genie.source-relative-subdivision'
MAX_BYTES = 32 * 1024**2  # File-format bound, not a RAM reserve.


def validate_profile(profile):
    intent._keys(profile, 'schema version id cells_per_axis ridge solver_tolerance solver_iterations maximum_movement_extent_fraction maximum_target_rms_extent_fraction maximum_target_error_extent_fraction minimum_core_truth_reduction sampling_counts sampling_seed scope')
    intent._require(profile['schema'] == 'genie.local-representation-profile' and type(profile['version']) is int and profile['version'] == 1, 'unsupported representation profile')
    intent._integer(profile['cells_per_axis'], 4, 16)
    intent._integer(profile['solver_iterations'], 1, 1000)
    for key in ('ridge', 'solver_tolerance', 'maximum_movement_extent_fraction', 'maximum_target_rms_extent_fraction', 'maximum_target_error_extent_fraction'):
        v = profile[key]
        intent._require(type(v) in (int, float) and np.isfinite(v) and 0 < v <= .01, 'invalid representation tolerance')
    intent._require(type(profile['minimum_core_truth_reduction']) in (int, float) and 0 < profile['minimum_core_truth_reduction'] <= 1, 'invalid quality gate')
    intent._require(profile['sampling_counts'] == [2048, 8192] and type(profile['sampling_seed']) is int, 'unsupported sampling protocol')
    intent._require(type(profile['id']) is str and type(profile['scope']) is str, 'invalid profile identity')
    intent._json(profile, MAX_BYTES)


def cage(cells):
    points = [[i/cells, j/cells, 0.] for i in range(cells+1) for j in range(cells+1)]
    faces = [[i*(cells+1)+j, (i+1)*(cells+1)+j, (i+1)*(cells+1)+j+1, i*(cells+1)+j+1]
             for i in range(cells) for j in range(cells)]
    return subdivision.document(points, faces, identity='source-relative-chart')


def mapping(source, ids, frame, cells, *, check_cancel=lambda: None):
    """Explicit caller chart, checked on source, without inferring semantic intent.

    Folded charts (including a full cylinder or opposite sheets) abstain. Source
    indices, projection and native face parameters are reproducible and bound.
    """
    points = np.asarray(source.vertices); frame = np.asarray(frame, dtype=float)
    intent._require(frame.shape == (4, 4) and np.isfinite(frame).all() and np.array_equal(frame[3], [0, 0, 0, 1]), 'invalid chart frame')
    try:
        local = np.column_stack([points[ids], np.ones(len(ids))]) @ np.linalg.inv(frame).T
    except np.linalg.LinAlgError as error:
        raise ValueError('Singular chart frame') from error
    bounds = np.array([local[:, :2].min(axis=0), local[:, :2].max(axis=0)])
    intent._require(np.isfinite(local).all() and np.all(bounds[1] > bounds[0]), 'degenerate source chart')
    uv = (local[:, :2]-bounds[0])/(bounds[1]-bounds[0])
    intent._require(len(np.unique(np.round(uv, 12), axis=0)) == len(ids), 'ambiguous source projection')
    index = np.full(len(points), -1); index[ids] = np.arange(len(ids))
    faces = index[source.faces]; faces = faces[(faces >= 0).all(axis=1)]
    intent._require(len(faces) >= 4, 'insufficient chart faces')
    a, b, c = uv[faces[:, 0]], uv[faces[:, 1]], uv[faces[:, 2]]
    area = (b[:, 0]-a[:, 0])*(c[:, 1]-a[:, 1])-(b[:, 1]-a[:, 1])*(c[:, 0]-a[:, 0])
    intent._require(np.all(area > 1e-14) or np.all(area < -1e-14), 'folded or singular source chart')
    # Local orientation alone cannot exclude globally overlapping sheets.
    # Reject non-neighbor projected triangle overlaps using an independent 2D
    # arrangement predicate, including charts with no duplicate projected vertex.
    from scipy.spatial import cKDTree
    triangles = uv[faces].copy()
    if area[0] < 0:
        triangles = triangles[:, ::-1]
    centers = triangles.mean(axis=1)
    radius = np.linalg.norm(triangles-centers[:, None], axis=2).max()
    low = triangles.min(axis=1); high = triangles.max(axis=1)
    for pair_index, (i, j) in enumerate(cKDTree(centers).query_pairs(2*radius)):
        if pair_index % 512 == 0:
            check_cancel()
        if np.any(np.minimum(high[i], high[j])-np.maximum(low[i], low[j]) <= 1e-14):
            continue
        if _intersection_area(triangles[i], triangles[j]) > 1e-13:
            raise ValueError('Overlapping source chart')
    # One unused cell ring keeps source samples off the rounded open cage
    # boundary. Interior regular patches reproduce affine/quadratic charts;
    # fixing cage controls alone would not fix the evaluated boundary curve.
    scaled = 1+uv*(cells-2)
    cell = np.minimum(np.floor(scaled).astype(int), cells-1)
    locations = np.column_stack([cell[:, 0]*cells+cell[:, 1], scaled-cell])
    return dict(vertex_ids=ids.tolist(), chart_to_source=frame.tolist(), bounds=bounds.tolist(), locations=locations.tolist())


def _intersection_area(triangle, clip):
    # Convex polygon clipping in normalized chart coordinates. Shared edges and
    # vertices have zero area; distinct overlapping sheets have positive area.
    polygon = list(triangle)
    for a, b in zip(clip, np.roll(clip, -1, axis=0)):
        result = []
        for p, q in zip(polygon, polygon[1:]+polygon[:1]):
            cross = lambda x: (b[0]-a[0])*(x[1]-a[1])-(b[1]-a[1])*(x[0]-a[0])
            dp, dq = cross(p), cross(q)
            if dp >= 0:
                result.append(p)
            if (dp >= 0) != (dq >= 0):
                result.append(p+(q-p)*dp/(dp-dq))
        polygon = result
        if len(polygon) < 3:
            return 0.
    p = np.asarray(polygon)
    return abs(float(np.sum(p[:, 0]*np.roll(p[:, 1], -1)-p[:, 1]*np.roll(p[:, 0], -1))))*.5


def _permissions(source, bundle, binding, annotation, permission_profile, check_cancel):
    layout = organic_v3.plan(source, bundle, binding, annotation, permission_profile, check_cancel=check_cancel)
    ids = np.flatnonzero(layout['weights'] > 0)
    intent._require(len(ids) >= 64, 'insufficient permitted chart support; preserve source')
    return layout, ids


def validate(value, source, bundle, binding, *, check_cancel=lambda: None):
    check_cancel()
    intent._json(value, MAX_BYTES)
    intent._keys(value, 'schema version source graph_sha256 annotation permission_profile profile target_sha256 mapping weights surface result_sha256 semantics')
    intent._require(value['schema'] == SCHEMA and type(value['version']) is int and value['version'] == 1, 'unsupported representation version')
    intent.validate(bundle, source, binding)
    intent._require(value['source'] == binding and value['graph_sha256'] == digest(bundle.graph), 'stale representation source/graph binding')
    validate_profile(value['profile'])
    for key in ('target_sha256', 'result_sha256'):
        intent._hash(value[key])
    intent._require(value['semantics'] == 'experimental-source-relative-C0-not-product-approval', 'unsupported representation semantics')
    layout, ids = _permissions(source, bundle, binding, value['annotation'], value['permission_profile'], check_cancel)
    subdivision.validate(value['surface'])
    expected = cage(value['profile']['cells_per_axis'])
    intent._require(all(value['surface'][key] == expected[key] for key in expected if key != 'points'), 'unsupported local cage topology/metadata')
    m = value['mapping']; intent._keys(m, 'vertex_ids chart_to_source bounds locations')
    expected_map = mapping(source, ids, m['chart_to_source'], value['profile']['cells_per_axis'], check_cancel=check_cancel)
    intent._require(intent._json(m, MAX_BYTES) == intent._json(expected_map, MAX_BYTES), 'stale or corrupt source mapping')
    weights = np.asarray(value['weights'])
    intent._require(type(value['weights']) is list and all(type(w) in (int, float) for w in value['weights']) and weights.shape == (len(ids),) and np.array_equal(weights, layout['weights'][ids]), 'corrupt or unauthorized blend weights')
    for point in value['surface']['points']:
        intent._vector(point, 3)
    return layout, ids


def matrix(basis):
    return csr_matrix((basis['weights'], basis['indices'], basis['offsets']), shape=(len(basis['offsets'])-1, basis['controls']))


def _bake(value, source, ids, basis):
    points = np.asarray(source.vertices).copy()
    fitted = subdivision.evaluate(value['surface'], basis)['positions']
    points[ids] += np.asarray(value['weights'])[:, None]*(fitted-points[ids])
    intent._require(np.isfinite(points).all(), 'nonfinite fitted assembly')
    extent = float(max(source.extents))
    intent._require(np.linalg.norm(points-source.vertices, axis=1).max() <= value['profile']['maximum_movement_extent_fraction']*extent, 'fitted movement envelope exceeded; preserve source')
    import trimesh
    return trimesh.Trimesh(points, np.asarray(source.faces).copy(), process=False)


def restore(value, source, bundle, binding, output_dir, *, check_cancel=lambda: None):
    _, ids = validate(value, source, bundle, binding, check_cancel=check_cancel)
    basis = subdivision.build_basis(value['surface'], value['mapping']['locations'], work_dir=output_dir, check_cancel=check_cancel)
    result = _bake(value, source, ids, basis)
    intent._require(geometry_hash(result.vertices, result.faces) == value['result_sha256'], 'representation result hash mismatch')
    check_cancel()
    return result, basis


def fit(source, bundle, binding, annotation, permission_profile, target, frame, profile, output_dir, *, check_cancel=lambda: None):
    """Fit a caller's experimental target; the target is not permission to apply.

    Every failed check raises before returning a representation. Caller retains
    the immutable source; full assembly/quality gates are separately mandatory.
    """
    validate_profile(profile)
    layout, ids = _permissions(source, bundle, binding, annotation, permission_profile, check_cancel)
    intent._require(np.array_equal(source.faces, target.faces) and np.asarray(target.vertices).shape == np.asarray(source.vertices).shape and np.isfinite(target.vertices).all(), 'target topology/positions mismatch')
    locked = layout['weights'] == 0
    intent._require(np.array_equal(source.vertices[locked], target.vertices[locked]), 'target violates hard source protection')
    extent = float(max(source.extents))
    intent._require(np.linalg.norm(target.vertices-source.vertices, axis=1).max() <= extent*profile['maximum_movement_extent_fraction'], 'target movement envelope exceeded')
    m = mapping(source, ids, frame, profile['cells_per_axis'], check_cancel=check_cancel); doc = cage(profile['cells_per_axis'])
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    basis = subdivision.build_basis(doc, m['locations'], work_dir=root/'basis', check_cancel=check_cancel)
    design = matrix(basis)
    # Solve centered local coordinates to avoid translation-dependent ridge bias.
    origin = np.mean(target.vertices[ids], axis=0)
    system = vstack([design, eye(len(doc['points']))*profile['ridge']], format='csr')
    # Irregular support can leave tiny basis columns beside well-observed ones.
    # Right scaling changes coordinates of the same least-squares problem,
    # including its ridge rows, without changing targets or regularization.
    # Increasing iteration/quality tolerances would hide this conditioning bug.
    column_norm = np.sqrt(np.asarray(system.multiply(system).sum(axis=0)).ravel())
    scale = 1/column_norm
    system = system@diags(scale)
    rhs = np.vstack([target.vertices[ids]-origin, np.zeros((len(doc['points']), 3))])
    solved = []; solver = []
    for axis in range(3):
        check_cancel()
        solution = lsmr(system, rhs[:, axis], atol=profile['solver_tolerance'], btol=profile['solver_tolerance'], maxiter=profile['solver_iterations'])
        intent._require(solution[1] in (0, 1, 2, 4, 5), 'local fit did not converge; preserve source')
        solved.append(solution[0]*scale); solver.append(dict(stop=int(solution[1]), iterations=int(solution[2]), residual=float(solution[3]), condition=float(solution[6])))
    doc['points'] = (np.column_stack(solved)+origin).tolist()
    value = dict(schema=SCHEMA, version=1, source=deepcopy(binding), graph_sha256=digest(bundle.graph),
                 annotation=deepcopy(annotation), permission_profile=deepcopy(permission_profile), profile=deepcopy(profile),
                 target_sha256=geometry_hash(target.vertices, target.faces), mapping=m,
                 weights=layout['weights'][ids].tolist(), surface=doc, result_sha256='0'*64,
                 semantics='experimental-source-relative-C0-not-product-approval')
    validate(value, source, bundle, binding, check_cancel=check_cancel)
    result = _bake(value, source, ids, basis)
    error = np.linalg.norm(result.vertices[ids]-target.vertices[ids], axis=1)
    rms = float(np.sqrt(np.mean(error**2))); maximum = float(error.max())
    value['result_sha256'] = geometry_hash(result.vertices, result.faces)
    report = dict(target_rms=rms, target_max=maximum, mapped_vertices=len(ids), controls=len(doc['points']), solver=solver,
                  available_ram_reserve_bytes=0, approval='requires-independent-assembly-and-quality-review')
    intent._atomic(root/'attempt.json', intent._json(dict(accepted=False, report=report, representation=value), MAX_BYTES))
    intent._require(rms <= extent*profile['maximum_target_rms_extent_fraction'] and maximum <= extent*profile['maximum_target_error_extent_fraction'], 'representation target error exceeded; preserve source')
    check_cancel()
    return value, result, report


def save(path, value, source, bundle, binding, *, check_cancel=lambda: None):
    # Roundtrip must be verified by restore before qualification. Hashes detect
    # corruption, not hostile authorship or geometric validity of new controls.
    validate(value, source, bundle, binding, check_cancel=check_cancel)
    check_cancel()
    path = Path(path)
    intent._require(not path.exists(), 'representation output already exists')
    intent._atomic(path, intent._json(value, MAX_BYTES))


def load(path, source, bundle, binding, *, check_cancel=lambda: None):
    path = Path(path)
    intent._require(path.stat().st_size <= MAX_BYTES, 'representation artifact exceeds format bound')
    value = intent._parse(path.read_bytes(), MAX_BYTES)
    validate(value, source, bundle, binding, check_cancel=check_cancel)
    return value
