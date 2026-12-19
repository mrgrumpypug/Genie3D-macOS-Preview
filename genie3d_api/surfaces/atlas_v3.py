"""Offline connected source-relative atlas with one global permission contract.

Local annotations are subordinate sampling masks, not global protection edits.
Typed native fields overlap through normalized physical weights. Original mesh
connectivity remains C0; no derivative continuity or real-quality approval.
"""
from copy import deepcopy
from pathlib import Path

import numpy as np
from scipy.optimize import linprog
import trimesh

from . import fidelity_v3, intent, organic_v3, representation_v3 as base, subdivision
from .analysis_v3 import geometry_hash
from .autocorrect import digest

SCHEMA = 'genie.connected-source-atlas'
MAX_BYTES = intent.MAX_TOTAL_ARTIFACT_BYTES  # Durable-format limit, no RAM reserve.
LOCAL_ORIGIN = 'atlas-local-support-not-global-authorization'


def validate_profile(profile):
    intent._keys(profile, 'schema version id minimum_coverage_fraction maximum_movement_extent_fraction maximum_overlap_disagreement_extent_fraction maximum_seam_edge_delta_extent_fraction scope')
    intent._require(profile['schema'] == 'genie.source-atlas-profile' and type(profile['version']) is int and profile['version'] == 1, 'unsupported source atlas profile')
    intent._identifier(profile['id']); intent._text(profile['scope'])
    intent._number(profile['minimum_coverage_fraction'], .01, 1.)
    for key in ('maximum_movement_extent_fraction', 'maximum_overlap_disagreement_extent_fraction', 'maximum_seam_edge_delta_extent_fraction'):
        intent._number(profile[key], 1e-12, .01)


def local_annotation(source, global_annotation, allowed):
    organic_v3.validate_annotation(global_annotation, source); intent._ids(allowed, len(source.vertices))
    intent._require(not np.setdiff1d(allowed, global_annotation['allowed_vertices']).size, 'local support exceeds global permissions')
    intent._require(not np.intersect1d(allowed, global_annotation['protected_vertices']).size, 'local support touches global protection')
    return organic_v3.annotation(source, allowed, np.setdiff1d(np.arange(len(source.vertices)), allowed).tolist(),
                                 provenance=LOCAL_ORIGIN, origin_source_sha256=global_annotation['origin_source_sha256'])


def hemisphere_frame(source, ids, *, check_cancel=lambda: None):
    """Source-only oriented height direction; strict mapping still checks overlap."""
    check_cancel(); present = np.zeros(len(source.vertices), bool); present[ids] = True
    faces = source.faces[present[source.faces].all(axis=1)]
    intent._require(len(faces) >= 4, 'insufficient source faces for chart frame')
    t = source.vertices[faces]; normal = np.cross(t[:, 1]-t[:, 0], t[:, 2]-t[:, 0])
    length = np.linalg.norm(normal, axis=1)
    intent._require((length > 0).all(), 'degenerate source chart faces')
    normal /= length[:, None]
    # Prefer the stable source mean. A box-constrained max-margin LP alone can
    # choose a tilted box corner even for a nearly planar, well-oriented patch.
    n = normal.mean(axis=0); norm = np.linalg.norm(n)
    if norm <= 1e-12 or np.min(normal@(n/max(norm, 1e-30))) <= 1e-5:
        solution = linprog([0., 0., 0., -1.], A_ub=np.c_[-normal, np.ones(len(normal))], b_ub=np.zeros(len(normal)),
                           bounds=[(-1., 1.)]*3+[(None, None)], method='highs')
        check_cancel()
        intent._require(solution.success and solution.x[3] > 1e-5, 'source normals do not admit an oriented height chart')
        n = solution.x[:3]
    n /= np.linalg.norm(n)
    ref = np.array([1., 0., 0.]) if abs(n[0]) < .9 else np.array([0., 1., 0.])
    u = ref-n*np.dot(ref, n); u /= np.linalg.norm(u); v = np.cross(n, u)
    frame = np.eye(4); frame[:3, :3] = np.column_stack([u, v, n]); frame[:3, 3] = source.vertices[ids].mean(axis=0)
    return frame.tolist()


def grid_plan(source, bundle, binding, annotation, permission_profile, grid_frame, *, check_cancel=lambda: None):
    """Nine explicit overlapping source supports; every planned tile is retained."""
    layout, ids = base._permissions(source, bundle, binding, annotation, permission_profile, check_cancel)
    grid_frame = np.asarray(grid_frame, float)
    intent._require(grid_frame.shape == (4, 4) and np.isfinite(grid_frame).all() and np.array_equal(grid_frame[3], [0, 0, 0, 1]), 'invalid atlas grid frame')
    local = np.c_[source.vertices, np.ones(len(source.vertices))]@np.linalg.inv(grid_frame).T
    bounds = np.array([local[ids, :2].min(axis=0), local[ids, :2].max(axis=0)])
    intent._require((bounds[1] > bounds[0]).all(), 'degenerate atlas grid')
    uv = (local[:, :2]-bounds[0])/(bounds[1]-bounds[0]); allowed = np.array(annotation['allowed_vertices'])
    specs = []
    for i in range(3):
        for j in range(3):
            check_cancel(); center = np.array([(i+.5)/3, (j+.5)/3])
            members = allowed[(abs(uv[allowed]-center) <= .30).all(axis=1)].tolist()
            spec = dict(id=f'chart-{i}-{j}', allowed_vertices=members, frame=None, failure=None)
            try:
                ann = local_annotation(source, annotation, members)
                _, active = base._permissions(source, bundle, binding, ann, permission_profile, check_cancel)
                spec['frame'] = hemisphere_frame(source, active, check_cancel=check_cancel)
                base.mapping(source, active, spec['frame'], 8, check_cancel=check_cancel)
            except ValueError as error:
                spec['frame'] = None; spec['failure'] = str(error)
            specs.append(spec)
    return specs


def validate(value, source, bundle, binding, *, check_cancel=lambda: None):
    check_cancel(); intent._json(value, MAX_BYTES)
    intent._keys(value, 'schema version source graph_sha256 annotation permission_profile representation_profile projection_profile profile planning patches abstentions target_sha256 result_sha256 semantics')
    intent._require(value['schema'] == SCHEMA and type(value['version']) is int and value['version'] == 1, 'unsupported connected atlas version')
    intent._require(value['semantics'] == 'experimental-global-source-relative-C0-not-product-approval', 'unsupported atlas semantics')
    intent.validate(bundle, source, binding)
    intent._require(value['source'] == binding and value['graph_sha256'] == digest(bundle.graph), 'stale atlas source/graph')
    validate_profile(value['profile']); base.validate_profile(value['representation_profile']); fidelity_v3.validate_profile(value['projection_profile'])
    for key in ('target_sha256', 'result_sha256'):
        intent._hash(value[key])
    layout, ids = base._permissions(source, bundle, binding, value['annotation'], value['permission_profile'], check_cancel)
    intent._require(type(value['planning']) is list and 1 <= len(value['planning']) <= 16, 'unsupported atlas chart count')
    specs = {}
    for spec in value['planning']:
        intent._keys(spec, 'id allowed_vertices frame failure'); intent._identifier(spec['id'])
        intent._require(spec['id'] not in specs, 'duplicate atlas chart identity')
        local_annotation(source, value['annotation'], spec['allowed_vertices'])
        intent._require((spec['frame'] is None and type(spec['failure']) is str) or (spec['frame'] is not None and spec['failure'] is None), 'invalid atlas planning status')
        if spec['frame'] is not None:
            frame = np.asarray(spec['frame'], float)
            intent._require(frame.shape == (4, 4) and np.isfinite(frame).all() and np.array_equal(frame[3], [0, 0, 0, 1]) and abs(np.linalg.det(frame[:3, :3])) > 1e-12, 'invalid atlas chart frame')
        specs[spec['id']] = spec
    intent._require(type(value['patches']) is list and type(value['abstentions']) is list, 'invalid atlas outcomes')
    seen = set(); children = []
    for patch in value['patches']:
        check_cancel(); intent._keys(patch, 'id representation'); name = patch['id']
        intent._require(name in specs and name not in seen and specs[name]['failure'] is None, 'duplicate or unplanned atlas patch')
        seen.add(name); child = patch['representation']; local_ids = fidelity_v3.validate(child, source, bundle, binding, check_cancel=check_cancel)
        b = child['base']; ann = local_annotation(source, value['annotation'], specs[name]['allowed_vertices'])
        intent._require(b['annotation'] == ann, 'atlas child permission mask mismatch')
        intent._require(b['permission_profile'] == value['permission_profile'] and b['profile'] == value['representation_profile'] and child['projection_profile'] == value['projection_profile'], 'incompatible atlas child settings')
        intent._require(b['mapping']['chart_to_source'] == specs[name]['frame'], 'atlas chart frame mismatch')
        # A local physical collar has its own source edge-length scale and may
        # sample a globally zero-weight boundary point. That is fitting support,
        # never authority to move the global point: _blend applies global weights.
        # Explicit annotation/GIG locks are already exact in every child.
        intent._require(not np.setdiff1d(local_ids, value['annotation']['allowed_vertices']).size, 'atlas child exceeds global support')
        children.append((name, child, local_ids))
    for item in value['abstentions']:
        intent._keys(item, 'id reason'); intent._text(item['reason'])
        intent._require(item['id'] in specs and item['id'] not in seen, 'duplicate or unplanned atlas abstention'); seen.add(item['id'])
    intent._require(seen == set(specs), 'missing atlas chart outcome')
    return layout, ids, sorted(children, key=lambda c: c[0])


def _raw(child, source, bundle, binding, root, *, replay, check_cancel):
    if replay:
        fidelity_v3.restore(child, source, bundle, binding, root/'projected-replay', check_cancel=check_cancel)
    b = child['base']; ids = np.array(b['mapping']['vertex_ids'], int)
    basis = subdivision.build_basis(b['surface'], child['projected_locations'], work_dir=root/'raw-native', check_cancel=check_cancel)
    points = subdivision.evaluate(b['surface'], basis)['positions']
    expected = source.vertices.copy(); expected[ids] += np.asarray(b['weights'])[:, None]*(points-expected[ids])
    intent._require(geometry_hash(expected, source.faces) == child['result_sha256'], 'atlas child native field/result mismatch')
    return points


def _blend(source, layout, ids, fields, profile):
    """Canonical summation; normalized support weights and one global collar."""
    total = np.zeros_like(source.vertices); mass = np.zeros(len(source.vertices)); dominant = np.full(len(source.vertices), -1, int)
    peak = np.zeros(len(source.vertices)); owners = np.zeros(len(source.vertices), int); disagreement = 0.
    for k, (_, members, weight, raw) in enumerate(fields):
        for _, old_ids, _, old_raw in fields[:k]:
            _, a, b = np.intersect1d(members, old_ids, assume_unique=True, return_indices=True)
            if len(a):
                disagreement = max(disagreement, float(np.linalg.norm(raw[a]-old_raw[b], axis=1).max()))
        total[members] += weight[:, None]*(raw-source.vertices[members]); mass[members] += weight; owners[members] += 1
        better = weight > peak[members]; dominant[members[better]] = k; peak[members[better]] = weight[better]
    covered = mass > 0; points = source.vertices.copy()
    points[covered] += layout['weights'][covered, None]*total[covered]/mass[covered, None]
    delta = points-source.vertices; extent = float(max(source.extents)); edges = source.edges_unique
    seam = (dominant[edges[:, 0]] != dominant[edges[:, 1]]) & (layout['weights'][edges].max(axis=1) > 0)
    seam_jump = float(np.linalg.norm(delta[edges[seam, 0]]-delta[edges[seam, 1]], axis=1).max()) if seam.any() else 0.
    coverage = float(covered[ids].mean()); movement = float(np.linalg.norm(delta, axis=1).max())
    locked = layout['weights'] == 0
    passed = bool(np.isfinite(points).all() and np.array_equal(points[locked], source.vertices[locked]) and
                  coverage >= profile['minimum_coverage_fraction'] and movement <= extent*profile['maximum_movement_extent_fraction'] and
                  disagreement <= extent*profile['maximum_overlap_disagreement_extent_fraction'] and seam_jump <= extent*profile['maximum_seam_edge_delta_extent_fraction'])
    report = dict(passed=passed, eligible=len(ids), covered=int(covered[ids].sum()), coverage_fraction=coverage,
                  uncovered_vertices=ids[~covered[ids]].tolist(), overlap_vertices=int((owners[ids] > 1).sum()),
                  maximum_movement=movement, maximum_overlap_disagreement=disagreement, seam_edges=int(seam.sum()), maximum_seam_edge_delta=seam_jump,
                  source_locked_exact=bool(np.array_equal(points[locked], source.vertices[locked])), host_ram_reserve_bytes=0)
    return trimesh.Trimesh(points, source.faces.copy(), process=False), report


def fit(source, bundle, binding, annotation, permission_profile, target, planning, representation_profile, projection_profile, profile, output_dir, *, check_cancel=lambda: None):
    validate_profile(profile); base.validate_profile(representation_profile); fidelity_v3.validate_profile(projection_profile)
    layout, ids = base._permissions(source, bundle, binding, annotation, permission_profile, check_cancel)
    intent._require(np.array_equal(target.faces, source.faces) and target.vertices.shape == source.vertices.shape and np.isfinite(target.vertices).all(), 'atlas target topology/position mismatch')
    intent._require(np.array_equal(target.vertices[layout['weights'] == 0], source.vertices[layout['weights'] == 0]), 'atlas target violates global protection')
    intent._require(np.linalg.norm(target.vertices-source.vertices, axis=1).max() <= max(source.extents)*profile['maximum_movement_extent_fraction'], 'atlas target movement exceeded')
    field_target = source.vertices.copy(); field_target[ids] += (target.vertices[ids]-source.vertices[ids])/layout['weights'][ids, None]
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    value = dict(schema=SCHEMA, version=1, source=deepcopy(binding), graph_sha256=digest(bundle.graph), annotation=deepcopy(annotation),
                 permission_profile=deepcopy(permission_profile), representation_profile=deepcopy(representation_profile), projection_profile=deepcopy(projection_profile),
                 profile=deepcopy(profile), planning=deepcopy(planning), patches=[], abstentions=[], target_sha256=geometry_hash(target.vertices, target.faces),
                 result_sha256='0'*64, semantics='experimental-global-source-relative-C0-not-product-approval')
    # Validate the declared plan/outcome structure before creating native work.
    value['abstentions'] = [dict(id=p['id'], reason='not attempted') for p in planning]
    validate(value, source, bundle, binding, check_cancel=check_cancel); value['abstentions'] = []
    for spec in sorted(planning, key=lambda s: s['id']):
        check_cancel(); folder = root/spec['id']
        try:
            intent._require(spec['failure'] is None, 'source planning abstention: '+str(spec['failure']))
            ann = local_annotation(source, annotation, spec['allowed_vertices'])
            local_layout, _ = base._permissions(source, bundle, binding, ann, permission_profile, check_cancel)
            local_target = source.copy(); active = local_layout['weights'] > 0; local_target.vertices[active] = field_target[active]
            child, _, _ = fidelity_v3.fit(source, bundle, binding, ann, permission_profile, local_target, spec['frame'], representation_profile, projection_profile, folder, check_cancel=check_cancel)
            value['patches'].append(dict(id=spec['id'], representation=child))
        except ValueError as error:
            value['abstentions'].append(dict(id=spec['id'], reason=str(error)))
    layout, ids, children = validate(value, source, bundle, binding, check_cancel=check_cancel)
    fields = []
    for name, child, members in children:
        raw = _raw(child, source, bundle, binding, root/(name+'-field'), replay=False, check_cancel=check_cancel)
        fields.append((name, members, np.asarray(child['base']['weights']), raw))
    result, report = _blend(source, layout, ids, fields, profile); value['result_sha256'] = geometry_hash(result.vertices, result.faces)
    intent._atomic(root/'attempt.json', intent._json(dict(accepted=False, report=report, representation=value), MAX_BYTES))
    intent._require(report['passed'], 'atlas coverage/overlap/seam/movement contract failed; preserve source')
    check_cancel(); return value, result, report


def restore(value, source, bundle, binding, output_dir, *, check_cancel=lambda: None):
    layout, ids, children = validate(value, source, bundle, binding, check_cancel=check_cancel)
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False); fields = []
    for name, child, members in children:
        raw = _raw(child, source, bundle, binding, root/name, replay=True, check_cancel=check_cancel)
        fields.append((name, members, np.asarray(child['base']['weights']), raw))
    result, report = _blend(source, layout, ids, fields, value['profile'])
    intent._require(report['passed'], 'atlas coverage/overlap/seam/movement contract failed; preserve source')
    intent._require(geometry_hash(result.vertices, result.faces) == value['result_sha256'], 'atlas result hash mismatch')
    check_cancel(); return result, report


def qualify(value, source, bundle, binding, candidate, output_dir, *, check_cancel=lambda: None):
    from .validity_v2 import audit_mesh
    from .autocorrect import separation_guard, _vertex_fans
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    expected, replay = restore(value, source, bundle, binding, root/'replay', check_cancel=check_cancel)
    intent._require(np.array_equal(expected.vertices, candidate.vertices) and np.array_equal(expected.faces, candidate.faces), 'atlas candidate differs from typed replay')
    source32 = trimesh.Trimesh(source.vertices.astype(np.float32).astype(float), source.faces, process=False)
    candidate32 = trimesh.Trimesh(candidate.vertices.astype(np.float32).astype(float), candidate.faces, process=False)
    audits = {name: audit_mesh(mesh, root/name, check_cancel=check_cancel) for name, mesh in
              [('source', source), ('source_float32', source32), ('candidate', candidate), ('candidate_float32', candidate32)]}
    topology = bool(all(m.is_volume and m.body_count == source.body_count and m.euler_number == source.euler_number and _vertex_fans(m) for m in (source, source32, candidate, candidate32)))
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    edges = source.edges_unique
    count, labels = connected_components(coo_matrix((np.ones(len(edges)), (edges[:, 0], edges[:, 1])), shape=(len(source.vertices),)*2).tocsr(), directed=False)
    signs = []
    for label in range(count):
        check_cancel(); members = np.flatnonzero(labels == label); face_ids = np.flatnonzero(labels[source.faces[:, 0]] == label)
        inverse = np.full(len(source.vertices), -1); inverse[members] = np.arange(len(members)); faces = inverse[source.faces[face_ids]]
        volumes = [float(trimesh.Trimesh(m.vertices[members], faces, process=False).volume) for m in (source, source32, candidate, candidate32)]
        signs.append(dict(vertices=len(members), signed_volumes=volumes, passed=bool(all(np.sign(v) == np.sign(volumes[0]) and v != 0 for v in volumes))))
    topology = bool(topology and all(s['passed'] for s in signs))
    path = organic_v3.orientation_path(source, candidate); path32 = organic_v3.orientation_path(source32, candidate32)
    clearance = separation_guard(source, candidate, swept_axes=True, check_cancel=check_cancel)
    passed = bool(topology and path['passed'] and path32['passed'] and clearance['passed'] and all(a['no_detected_defects'] for a in audits.values()))
    report = dict(structurally_qualified=passed, choice='review-atlas' if passed else 'preserve-source', product_approved=False,
                  audits=audits, topology=topology, component_orientations=signs, orientation=path, orientation_float32=path32, clearance=clearance, replay=replay)
    intent._atomic(root/'validation.json', intent._json(report, MAX_BYTES)); return report


def save(path, value, source, bundle, binding, *, check_cancel=lambda: None):
    validate(value, source, bundle, binding, check_cancel=check_cancel); check_cancel()
    path = Path(path); intent._require(not path.exists(), 'atlas output already exists')
    intent._atomic(path, intent._json(value, MAX_BYTES))


def load(path, source, bundle, binding, *, check_cancel=lambda: None):
    path = Path(path); intent._require(path.stat().st_size <= MAX_BYTES, 'atlas artifact exceeds format limit')
    value = intent._parse(path.read_bytes(), MAX_BYTES); validate(value, source, bundle, binding, check_cancel=check_cancel); return value
