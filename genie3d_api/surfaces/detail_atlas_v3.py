"""Offline rest-fixed hybrid: native source base plus source-anchored detail.

This is a separate format, not a legacy coarse-fit pass. Native cage edits and
arbitrary detail authoring are outside its domain. Replay derives every array
from immutable source and the unchanged organic kernel, including rest detail.
"""
from copy import deepcopy
from pathlib import Path

import numpy as np

from . import atlas_v3 as atlas, intent, organic_v3, prior_regularized_v3 as prior
from . import regularized_atlas_v3 as segment, representation_v3 as base, subdivision
from .analysis_v3 import geometry_hash
from .autocorrect import digest

REST_SCHEMA = 'genie.source-detail-rest-atlas'
SCHEMA = 'genie.source-detail-atlas'
MAX_BYTES = atlas.MAX_BYTES  # Format bound only, never a host-memory cutoff.


def validate_profile(p):
    intent._keys(p, 'schema version id panda_cells panda_ridge other_cells other_ridge transport detail_operator frame_strategies selection zero_global_weight scope')
    intent._require(p['schema'] == 'genie.source-detail-profile' and type(p['version']) is int and p['version'] == 2, 'unsupported detail profile')
    intent._identifier(p['id']); intent._text(p['scope'])
    intent._require((p['panda_cells'], p['panda_ridge'], p['other_cells'], p['other_ridge']) == (16, .01, 8, .001), 'undeclared detail base recipe')
    intent._require(p['transport'] == 'rest-fixed-world-vector-source-anchor' and p['detail_operator'] == 'organic-v3-source-replay', 'unsupported detail transport/operator')
    intent._require(p['frame_strategies'] == ['original', 'quadratic-curvature'] and p['selection'] == 'first-valid-original-first', 'undeclared detail frame selection')
    intent._require(p['zero_global_weight'] == 'exact-source-zero-detail', 'unsupported global detail protection')


def curvature_frame(source, ids, original):
    """Source-only quadratic Hessian axes, preserving the oriented chart normal."""
    frame = np.asarray(original, float).copy()
    xyz = (source.vertices[ids]-frame[:3, 3])@frame[:3, :3]
    x, y, z = xyz.T
    design = np.c_[x*x, x*y, y*y, x, y, np.ones(len(x))]
    coeff, _, rank, _ = np.linalg.lstsq(design, z, rcond=None)
    intent._require(rank == 6, 'curvature frame rank deficient')
    values, vectors = np.linalg.eigh([[2*coeff[0], coeff[1]], [coeff[1], 2*coeff[2]]])
    axis = vectors[:, int(np.argmax(abs(values)))]
    if axis[int(np.argmax(abs(axis)))] < 0:
        axis = -axis
    u = frame[:3, :2]@axis
    frame[:3, :3] = np.column_stack([u, np.cross(frame[:3, 2], u), frame[:3, 2]])
    return frame.tolist()


def _chart(source, bundle, binding, ann, pp, spec, rp, ap, root, check_cancel):
    check_cancel()
    local = atlas.local_annotation(source, ann, spec['allowed_vertices'])
    layout, ids = base._permissions(source, bundle, binding, local, pp, check_cancel)
    mapping = base.mapping(source, ids, spec['frame'], rp['cells_per_axis'], check_cancel=check_cancel)
    doc = base.cage(rp['cells_per_axis'])
    basis = subdivision.build_basis(doc, mapping['locations'], work_dir=root/'initial', check_cancel=check_cancel)
    controls, receipt, solver = prior.solve(base.matrix(basis), doc['points'], source.vertices[ids], source.vertices[ids], rp, ap, check_cancel=check_cancel)
    doc['points'] = controls.tolist(); subdivision.validate(doc)
    native = subdivision.build_basis(doc, mapping['locations'], work_dir=root/'native', check_cancel=check_cancel)
    residual = source.vertices[ids]-native['native_positions']
    error = np.linalg.norm(layout['weights'][ids, None]*residual, axis=1)
    patch = dict(id=spec['id'], mapping=mapping, surface=doc, weights=layout['weights'][ids].tolist(), residual=residual.tolist(),
                 native_samples_sha256=prior.array_hash(native['native_positions']), residual_sha256=prior.array_hash(residual), prior_receipt=receipt)
    report = dict(source_only=True, accepted=False, native_base_rms=float(np.sqrt(np.mean(error**2))), native_base_max=float(error.max()),
                  control_prior_fraction=receipt['maximum_control_prior_fraction'], solver=solver, anchored_rest_exact=True, host_ram_reserve_bytes=0,
                  legacy_source_approximation_passed=bool(np.sqrt(np.mean(error**2)) <= max(source.extents)*rp['maximum_target_rms_extent_fraction'] and error.max() <= max(source.extents)*rp['maximum_target_error_extent_fraction']))
    return patch, report


def build_rest(source, bundle, binding, ann, pp, planning, rp, ap, profile, detail_profile, output_dir, *, check_cancel=lambda: None):
    """Freeze source-only geometry and compare both frames before any target fit."""
    validate_profile(detail_profile); base.validate_profile(rp); prior.validate_profile(ap); atlas.validate_profile(profile)
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    value = dict(schema=REST_SCHEMA, version=1, source=deepcopy(binding), graph_sha256=digest(bundle.graph), annotation=deepcopy(ann),
                 permission_profile=deepcopy(pp), representation_profile=deepcopy(rp), authoring_profile=deepcopy(ap), profile=deepcopy(profile),
                 detail_profile=deepcopy(detail_profile), planning=[], patches=[], abstentions=[], comparison=[])
    base._permissions(source, bundle, binding, ann, pp, check_cancel)
    for original in sorted(planning, key=lambda s: s['id']):
        check_cancel(); options = []; selected = None
        for strategy in detail_profile['frame_strategies']:
            spec = deepcopy(original); row = dict(strategy=strategy, passed=False, source_only=True)
            try:
                intent._require(spec['failure'] is None, 'source planning abstention: '+str(spec['failure']))
                if strategy == 'quadratic-curvature':
                    local = atlas.local_annotation(source, ann, spec['allowed_vertices'])
                    _, ids = base._permissions(source, bundle, binding, local, pp, check_cancel)
                    spec['frame'] = curvature_frame(source, ids, spec['frame'])
                patch, report = _chart(source, bundle, binding, ann, pp, spec, rp, ap, root/(original['id']+'-'+strategy), check_cancel)
                row.update(passed=True, **report)
                if selected is None:
                    selected = (spec, patch)
            except ValueError as error:
                row['failure'] = str(error)
            options.append(row)
        value['comparison'].append(dict(id=original['id'], options=options, selected=next((r['strategy'] for r in options if r['passed']), None)))
        if selected:
            value['planning'].append(selected[0]); value['patches'].append(selected[1])
        else:
            value['planning'].append(deepcopy(original)); value['abstentions'].append(dict(id=original['id'], reason='Both declared source base/frame options rejected'))
    validate_rest(value, source, bundle, binding, check_cancel=check_cancel)
    intent._atomic(root/'rest.json', intent._json(value, MAX_BYTES))
    return value


def validate_rest(v, source, bundle, binding, *, check_cancel=lambda: None):
    check_cancel(); intent._json(v, MAX_BYTES)
    intent._keys(v, 'schema version source graph_sha256 annotation permission_profile representation_profile authoring_profile profile detail_profile planning patches abstentions comparison')
    intent._require(v['schema'] == REST_SCHEMA and type(v['version']) is int and v['version'] == 1, 'unsupported detail rest schema')
    intent.validate(bundle, source, binding)
    intent._require(v['source'] == binding and v['graph_sha256'] == digest(bundle.graph), 'stale detail source/graph')
    validate_profile(v['detail_profile']); base.validate_profile(v['representation_profile']); prior.validate_profile(v['authoring_profile']); atlas.validate_profile(v['profile'])
    dp = v['detail_profile']; rp = v['representation_profile']
    intent._require((rp['cells_per_axis'], rp['ridge']) in ((dp['panda_cells'], dp['panda_ridge']), (dp['other_cells'], dp['other_ridge'])), 'undeclared detail base recipe')
    layout, global_ids = base._permissions(source, bundle, binding, v['annotation'], v['permission_profile'], check_cancel)
    intent._require(type(v['planning']) is list and 1 <= len(v['planning']) <= 16, 'unsupported detail plan count')
    specs = {}
    for s in v['planning']:
        intent._keys(s, 'id allowed_vertices frame failure'); intent._identifier(s['id'])
        intent._require(s['id'] not in specs, 'duplicate detail plan')
        atlas.local_annotation(source, v['annotation'], s['allowed_vertices']); specs[s['id']] = s
    children = []; outcomes = []
    for p in v['patches']:
        intent._keys(p, 'id mapping surface weights residual native_samples_sha256 residual_sha256 prior_receipt')
        intent._require(p['id'] in specs, 'unknown detail patch'); s = specs[p['id']]
        intent._require(s['failure'] is None and s['frame'] is not None, 'invalid detail planned frame')
        local = atlas.local_annotation(source, v['annotation'], s['allowed_vertices'])
        ll, ids = base._permissions(source, bundle, binding, local, v['permission_profile'], check_cancel)
        m = base.mapping(source, ids, s['frame'], rp['cells_per_axis'], check_cancel=check_cancel)
        intent._require(p['mapping'] == m, 'stale or corrupt detail mapping')
        intent._require(np.array_equal(p['weights'], ll['weights'][ids]), 'unauthorized detail weights')
        subdivision.validate(p['surface']); doc = base.cage(rp['cells_per_axis'])
        intent._require(all(p['surface'][k] == doc[k] for k in doc if k != 'points'), 'unsupported detail cage topology')
        residual = np.asarray(p['residual'], float)
        intent._require(residual.shape == (len(ids), 3) and np.isfinite(residual).all(), 'invalid detail residual')
        intent._require(prior.array_hash(residual) == p['residual_sha256'], 'corrupt detail residual hash')
        intent._hash(p['native_samples_sha256'])
        outcomes.append(p['id']); children.append((p['id'], p, ids))
    for a in v['abstentions']:
        intent._keys(a, 'id reason'); intent._text(a['reason']); outcomes.append(a['id'])
    intent._require(len(outcomes) == len(set(outcomes)) and set(outcomes) == set(specs), 'incomplete or duplicate detail outcomes')
    intent._require(type(v['comparison']) is list and len(v['comparison']) == len(specs), 'missing detail frame comparison')
    comparison_ids = []
    for row in v['comparison']:
        intent._keys(row, 'id options selected'); comparison_ids.append(row['id'])
        intent._require(type(row['options']) is list and len(row['options']) == 2, 'invalid detail comparison options')
        intent._require([r.get('strategy') for r in row['options']] == dp['frame_strategies'] and all(type(r.get('passed')) is bool and r.get('source_only') is True for r in row['options']), 'invalid detail comparison evidence')
        selected = next((r['strategy'] for r in row['options'] if r['passed']), None)
        intent._require(row['selected'] == selected and (selected is not None) == (row['id'] in {p['id'] for p in v['patches']}), 'invalid detail comparison selection')
    intent._require(len(set(comparison_ids)) == len(specs) and set(comparison_ids) == set(specs), 'duplicate detail comparisons')
    return layout, global_ids, sorted(children, key=lambda c: c[0])


def replay_rest(v, source, bundle, binding, output_dir, *, check_cancel=lambda: None):
    layout, ids, children = validate_rest(v, source, bundle, binding, check_cancel=check_cancel)
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    specs = {s['id']: s for s in v['planning']}; reports = {}
    for name, patch, _ in children:
        expected, report = _chart(source, bundle, binding, v['annotation'], v['permission_profile'], specs[name], v['representation_profile'], v['authoring_profile'], root/name, check_cancel)
        intent._require(expected['surface'] == patch['surface'], 'detail rest cage changed; editing transport is not qualified')
        intent._require(expected['prior_receipt'] == patch['prior_receipt'], 'stale detail prior receipt')
        intent._require(expected['native_samples_sha256'] == patch['native_samples_sha256'] and expected['residual'] == patch['residual'], 'detail source residual replay mismatch')
        reports[name] = report
    return layout, ids, children, reports


def _target(rest, source, bundle, binding, check_cancel):
    proposal = organic_v3.propose(source, bundle, binding, rest['annotation'], rest['permission_profile'], check_cancel=check_cancel)
    intent._require(proposal.receipt['choice'] == 'proposal', 'source detail kernel did not propose; preserve source')
    return proposal


def _fields(rest, source, layout, children, proposal):
    delta = proposal.mesh.vertices-source.vertices
    intent._require(np.array_equal(delta[layout['weights'] == 0], np.zeros_like(delta[layout['weights'] == 0])), 'detail target violates global protection')
    intent._require(np.linalg.norm(delta, axis=1).max() <= max(source.extents)*rest['profile']['maximum_movement_extent_fraction'], 'detail target movement exceeded')
    stored = []; fields = []
    for name, p, members in children:
        # Detail is world-vector rest-fixed. The native base is source-derived;
        # its rest residual cancels exactly using the immutable source anchor.
        # Local erosion/confidence and global erosion/confidence are distinct.
        # A locally sampled point can be globally fixed, including a 0/0 collar.
        # Its detail correction is exactly zero; never divide its global weight.
        active = layout['weights'][members] > 0
        d = np.zeros((len(members), 3))
        d[active] = delta[members[active]]/layout['weights'][members[active], None]
        stored.append(dict(id=name, delta=d.tolist(), delta_sha256=prior.array_hash(d)))
        fields.append((name, members, np.asarray(p['weights']), source.vertices[members]+d))
    return stored, fields


def author(rest, source, bundle, binding, output_dir, *, check_cancel=lambda: None):
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    layout, ids, children, reports = replay_rest(rest, source, bundle, binding, root/'rest-replay', check_cancel=check_cancel)
    proposal = _target(rest, source, bundle, binding, check_cancel)
    stored, fields = _fields(rest, source, layout, children, proposal)
    _, result, report = segment.blend(source, layout, ids, fields, rest['profile'], rest['authoring_profile'], check_cancel=check_cancel)
    value = dict(schema=SCHEMA, version=1, rest=deepcopy(rest), detail_receipt=proposal.receipt, detail_fields=stored,
                 result_sha256=geometry_hash(result.vertices, result.faces), segment_fraction=report['segment_fraction'])
    report.update(base_reports=reports, native_base_is_not_legacy_fit=True, rest_fixed_only=True,
                  target_sha256=geometry_hash(proposal.mesh.vertices, proposal.mesh.faces))
    error = np.linalg.norm(result.vertices-proposal.mesh.vertices, axis=1)
    report.update(target_rms=float(np.sqrt(np.mean(error[ids]**2))), target_max=float(error.max()))
    rp = rest['representation_profile']; extent = max(source.extents)
    intent._atomic(root/'attempt.json', intent._json(dict(representation=value, report=report, accepted=False), MAX_BYTES))
    intent._require(report['passed'] and report['target_rms'] <= extent*rp['maximum_target_rms_extent_fraction'] and report['target_max'] <= extent*rp['maximum_target_error_extent_fraction'], 'hybrid coverage/overlap/seam/movement/target contract failed; preserve source')
    return value, result, report


def validate(v, source, bundle, binding, *, check_cancel=lambda: None):
    intent._keys(v, 'schema version rest detail_receipt detail_fields result_sha256 segment_fraction')
    intent._require(v['schema'] == SCHEMA and type(v['version']) is int and v['version'] == 1, 'unsupported detail atlas version')
    layout, ids, children = validate_rest(v['rest'], source, bundle, binding, check_cancel=check_cancel)
    intent._hash(v['result_sha256']); intent._number(v['segment_fraction'], 0, 1)
    intent._require(type(v['detail_fields']) is list and len(v['detail_fields']) == len(children), 'incomplete detail fields')
    rows = {}
    for row in v['detail_fields']:
        intent._keys(row, 'id delta delta_sha256')
        intent._require(row['id'] not in rows, 'duplicate authored detail'); rows[row['id']] = row
    intent._require(set(rows) == {n for n, _, _ in children}, 'unknown authored detail')
    for name, _, members in children:
        data = np.asarray(rows[name]['delta'], float)
        intent._require(data.shape == (len(members), 3) and np.isfinite(data).all() and prior.array_hash(data) == rows[name]['delta_sha256'], 'corrupt authored detail')
    return layout, ids, children


def restore(v, source, bundle, binding, output_dir, *, check_cancel=lambda: None):
    validate(v, source, bundle, binding, check_cancel=check_cancel)
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    layout, ids, children, reports = replay_rest(v['rest'], source, bundle, binding, root/'rest', check_cancel=check_cancel)
    proposal = _target(v['rest'], source, bundle, binding, check_cancel)
    intent._require(proposal.receipt == v['detail_receipt'], 'stale or unauthorized detail kernel receipt')
    stored, fields = _fields(v['rest'], source, layout, children, proposal)
    intent._require(sorted(v['detail_fields'], key=lambda r: r['id']) == stored, 'authored detail differs from source kernel replay')
    _, result, report = segment.blend(source, layout, ids, fields, v['rest']['profile'], v['rest']['authoring_profile'], check_cancel=check_cancel)
    rp = v['rest']['representation_profile']; extent = max(source.extents)
    error = np.linalg.norm(result.vertices-proposal.mesh.vertices, axis=1)
    intent._require(report['passed'] and np.sqrt(np.mean(error[ids]**2)) <= extent*rp['maximum_target_rms_extent_fraction'] and error.max() <= extent*rp['maximum_target_error_extent_fraction'], 'hybrid coverage/overlap/seam/movement/target contract failed; preserve source')
    intent._require(report['segment_fraction'] == v['segment_fraction'] and geometry_hash(result.vertices, result.faces) == v['result_sha256'], 'hybrid segment/result replay mismatch')
    report.update(native_source_bases_replayed=len(reports), source_detail_kernel_replayed=True, rest_fixed_only=True)
    return result, report


def save(path, v, source, bundle, binding, *, check_cancel=lambda: None):
    validate(v, source, bundle, binding, check_cancel=check_cancel); check_cancel()
    path = Path(path); intent._require(not path.exists(), 'detail output already exists')
    intent._atomic(path, intent._json(v, MAX_BYTES))


def load(path, source, bundle, binding, *, check_cancel=lambda: None):
    path = Path(path); intent._require(path.stat().st_size <= MAX_BYTES, 'detail artifact exceeds format bound')
    v = intent._parse(path.read_bytes(), MAX_BYTES); validate(v, source, bundle, binding, check_cancel=check_cancel)
    return v


def qualify(value, source, bundle, binding, candidate, output_dir, *, check_cancel=lambda: None):
    import trimesh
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
