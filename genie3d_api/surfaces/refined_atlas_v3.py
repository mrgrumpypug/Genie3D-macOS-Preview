"""Versioned source-guided authoring around the unchanged connected atlas."""
from copy import deepcopy
from pathlib import Path

import numpy as np

from . import atlas_v3 as atlas, authored_subdivision_v3 as author, fidelity_v3, intent, representation_v3 as base
from .analysis_v3 import geometry_hash
from .autocorrect import digest

SCHEMA = 'genie.refined-connected-source-atlas'
MAX_BYTES = atlas.MAX_BYTES


def plan(source, bundle, binding, annotation, permission_profile, grid_frame, representation_profile, authoring_profile, output_dir, *, adaptive, check_cancel=lambda: None):
    """Refine source self-fit failures, before accessing any correction target."""
    author.validate_profile(authoring_profile); base.validate_profile(representation_profile)
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    specs = atlas.grid_plan(source, bundle, binding, annotation, permission_profile, grid_frame, check_cancel=check_cancel)
    _, ids = base._permissions(source, bundle, binding, annotation, permission_profile, check_cancel)
    local = np.c_[source.vertices, np.ones(len(source.vertices))]@np.linalg.inv(grid_frame).T
    bounds = np.array([local[ids, :2].min(axis=0), local[ids, :2].max(axis=0)])
    uv = (local[:, :2]-bounds[0])/(bounds[1]-bounds[0]); allowed = np.array(annotation['allowed_vertices'], int)
    leaves = {}; history = []

    def assess(spec, box, parent):
        check_cancel(); diagnostic = None; failure = spec['failure']
        try:
            intent._require(failure is None, 'source planning abstention: '+str(failure))
            ann = atlas.local_annotation(source, annotation, spec['allowed_vertices'])
            diagnostic = author.source_fit_report(source, bundle, binding, ann, permission_profile, spec['frame'], representation_profile, root/spec['id'], check_cancel=check_cancel)
        except ValueError as error:
            failure = str(error)
        row = dict(id=spec['id'], parent=parent, box=box, source_fit=diagnostic, failure=failure)
        history.append(row); leaves[spec['id']] = (spec, row)

    for spec in specs:
        i, j = map(int, spec['id'].split('-')[1:]); center = np.array([(i+.5)/3, (j+.5)/3])
        assess(spec, [list(center-.30), list(center+.30)], None)
    if adaptive:
        while len(leaves) < authoring_profile['maximum_charts']:
            check_cancel()
            bad = [(name, pair) for name, pair in leaves.items() if pair[1]['failure'] is not None or pair[1]['source_fit']['pressure'] > 1]
            if not bad: break
            # Stable tie-breaking and bounded leaves; no target/truth feedback.
            name, (spec, row) = sorted(bad, key=lambda item: (-(item[1][1]['source_fit']['pressure'] if item[1][1]['source_fit'] is not None else 1e100), item[0]))[0]
            box = np.array(row['box']); physical_width = (box[1]-box[0])*(bounds[1]-bounds[0])
            axis = int(np.argmax(physical_width)); middle = box[:, axis].mean()
            overlap = (box[1, axis]-box[0, axis])*authoring_profile['child_overlap_parent_fraction']
            row['split_axis'] = axis; row['children'] = [name+'-0', name+'-1']; del leaves[name]
            for side in (0, 1):
                child_box = box.copy()
                child_box[1 if side == 0 else 0, axis] = middle+(overlap if side == 0 else -overlap)
                members = allowed[((uv[allowed] >= child_box[0]) & (uv[allowed] <= child_box[1])).all(axis=1)].tolist()
                child = dict(id=name+'-'+str(side), allowed_vertices=members, frame=None, failure=None)
                try:
                    ann = atlas.local_annotation(source, annotation, members)
                    _, active = base._permissions(source, bundle, binding, ann, permission_profile, check_cancel)
                    child['frame'] = atlas.hemisphere_frame(source, active, check_cancel=check_cancel)
                    base.mapping(source, active, child['frame'], representation_profile['cells_per_axis'], check_cancel=check_cancel)
                except ValueError as error:
                    child['frame'] = None; child['failure'] = str(error)
                assess(child, child_box.tolist(), name)
    result = [leaves[k][0] for k in sorted(leaves)]
    evidence = dict(schema='genie.source-self-fit-planning', version=1, source_sha256=binding['geometry_sha256'], graph_sha256=digest(bundle.graph),
                    authoring_profile_sha256=digest(authoring_profile), representation_profile_sha256=digest(representation_profile),
                    planning_sha256=digest(result), adaptive=bool(adaptive), history=history, leaves=[s['id'] for s in result],
                    inadequate_leaves=[k for k in sorted(leaves) if leaves[k][1]['failure'] is not None or leaves[k][1]['source_fit']['pressure'] > 1],
                    accepted=False, host_ram_reserve_bytes=0)
    intent._atomic(root/'planning-evidence.json', intent._json(evidence, MAX_BYTES))
    return result, evidence


def validate(value, source, bundle, binding, *, check_cancel=lambda: None):
    check_cancel(); intent._json(value, MAX_BYTES)
    intent._keys(value, 'schema version atlas authoring_profile planning_evidence authoring')
    intent._require(value['schema'] == SCHEMA and type(value['version']) is int and value['version'] == 1, 'unsupported refined atlas')
    author.validate_profile(value['authoring_profile'])
    layout, ids, children = atlas.validate(value['atlas'], source, bundle, binding, check_cancel=check_cancel)
    evidence = value['planning_evidence']; a = value['atlas']
    intent._keys(evidence, 'schema version source_sha256 graph_sha256 authoring_profile_sha256 representation_profile_sha256 planning_sha256 adaptive history leaves inadequate_leaves accepted host_ram_reserve_bytes')
    intent._require(evidence['schema'] == 'genie.source-self-fit-planning' and type(evidence['version']) is int and evidence['version'] == 1 and evidence['accepted'] is False and evidence['host_ram_reserve_bytes'] == 0, 'unsupported source planning evidence')
    expected = dict(source_sha256=binding['geometry_sha256'], graph_sha256=a['graph_sha256'], authoring_profile_sha256=digest(value['authoring_profile']), representation_profile_sha256=digest(a['representation_profile']), planning_sha256=digest(a['planning']))
    intent._require(all(evidence[k] == v for k, v in expected.items()) and evidence['leaves'] == sorted(s['id'] for s in a['planning']), 'stale source planning evidence')
    intent._require(type(value['authoring']) is list and len(value['authoring']) == len(children), 'missing cage authoring receipts')
    receipts = {}
    for item in value['authoring']:
        intent._keys(item, 'id receipt'); intent._require(item['id'] not in receipts, 'duplicate cage authoring receipt'); receipts[item['id']] = item['receipt']
    intent._require(set(receipts) == {name for name, _, _ in children}, 'unplanned cage authoring receipt')
    for name, child, _ in children: author.validate_receipt(receipts[name], child, value['authoring_profile'])
    return layout, ids, children


def fit(source, bundle, binding, annotation, permission_profile, target, planning, representation_profile, projection_profile, profile, output_dir, *, authoring_profile, planning_evidence, check_cancel=lambda: None):
    author.validate_profile(authoring_profile); atlas.validate_profile(profile); base.validate_profile(representation_profile); fidelity_v3.validate_profile(projection_profile)
    layout, ids = base._permissions(source, bundle, binding, annotation, permission_profile, check_cancel)
    intent._require(np.array_equal(target.faces, source.faces) and target.vertices.shape == source.vertices.shape and np.isfinite(target.vertices).all(), 'atlas target topology/position mismatch')
    intent._require(np.array_equal(target.vertices[layout['weights'] == 0], source.vertices[layout['weights'] == 0]), 'atlas target violates global protection')
    intent._require(np.linalg.norm(target.vertices-source.vertices, axis=1).max() <= max(source.extents)*profile['maximum_movement_extent_fraction'], 'atlas target movement exceeded')
    field_target = source.vertices.copy(); field_target[ids] += (target.vertices[ids]-source.vertices[ids])/layout['weights'][ids, None]
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    inner = dict(schema=atlas.SCHEMA, version=1, source=deepcopy(binding), graph_sha256=digest(bundle.graph), annotation=deepcopy(annotation),
                 permission_profile=deepcopy(permission_profile), representation_profile=deepcopy(representation_profile), projection_profile=deepcopy(projection_profile),
                 profile=deepcopy(profile), planning=deepcopy(planning), patches=[], abstentions=[dict(id=p['id'], reason='not attempted') for p in planning],
                 target_sha256=geometry_hash(target.vertices, target.faces), result_sha256='0'*64, semantics='experimental-global-source-relative-C0-not-product-approval')
    value = dict(schema=SCHEMA, version=1, atlas=inner, authoring_profile=deepcopy(authoring_profile), planning_evidence=deepcopy(planning_evidence), authoring=[])
    validate(value, source, bundle, binding, check_cancel=check_cancel); inner['abstentions'] = []
    for spec in sorted(planning, key=lambda s: s['id']):
        check_cancel()
        try:
            intent._require(spec['failure'] is None, 'source planning abstention: '+str(spec['failure']))
            ann = atlas.local_annotation(source, annotation, spec['allowed_vertices'])
            local_layout, _ = base._permissions(source, bundle, binding, ann, permission_profile, check_cancel)
            local_target = source.copy(); active = local_layout['weights'] > 0; local_target.vertices[active] = field_target[active]
            child, _, report = author.fit(source, bundle, binding, ann, permission_profile, local_target, spec['frame'], representation_profile, projection_profile, authoring_profile, root/spec['id'], check_cancel=check_cancel)
            inner['patches'].append(dict(id=spec['id'], representation=child)); value['authoring'].append(dict(id=spec['id'], receipt=report['authoring']))
        except ValueError as error:
            inner['abstentions'].append(dict(id=spec['id'], reason=str(error)))
    layout, ids, children = validate(value, source, bundle, binding, check_cancel=check_cancel); fields = []
    for name, child, members in children:
        raw = atlas._raw(child, source, bundle, binding, root/(name+'-field'), replay=False, check_cancel=check_cancel)
        fields.append((name, members, np.asarray(child['base']['weights']), raw))
    result, report = atlas._blend(source, layout, ids, fields, profile); inner['result_sha256'] = geometry_hash(result.vertices, result.faces)
    intent._atomic(root/'attempt.json', intent._json(dict(accepted=False, report=report, representation=value), MAX_BYTES))
    intent._require(report['passed'], 'atlas coverage/overlap/seam/movement contract failed; preserve source')
    return value, result, report


def verify_authoring(value, source, bundle, binding, root, check_cancel):
    _, _, children = validate(value, source, bundle, binding, check_cancel=check_cancel)
    receipts = {r['id']: r['receipt'] for r in value['authoring']}
    return {name: author.verify_receipt(receipts[name], child, source, value['authoring_profile'], root/name, check_cancel=check_cancel) for name, child, _ in children}


def restore(value, source, bundle, binding, output_dir, *, check_cancel=lambda: None):
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    verify_authoring(value, source, bundle, binding, root/'authoring', check_cancel)
    return atlas.restore(value['atlas'], source, bundle, binding, root/'atlas', check_cancel=check_cancel)


def qualify(value, source, bundle, binding, candidate, output_dir, *, check_cancel=lambda: None):
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    receipts = verify_authoring(value, source, bundle, binding, root/'authoring', check_cancel)
    report = atlas.qualify(value['atlas'], source, bundle, binding, candidate, root/'aggregate', check_cancel=check_cancel)
    report['authoring'] = receipts
    intent._atomic(root/'validation.json', intent._json(report, MAX_BYTES)); return report


def save(path, value, source, bundle, binding, *, check_cancel=lambda: None):
    validate(value, source, bundle, binding, check_cancel=check_cancel); check_cancel()
    path = Path(path); intent._require(not path.exists(), 'refined atlas output already exists')
    intent._atomic(path, intent._json(value, MAX_BYTES))


def load(path, source, bundle, binding, *, check_cancel=lambda: None):
    path = Path(path); intent._require(path.stat().st_size <= MAX_BYTES, 'refined atlas artifact exceeds format limit')
    value = intent._parse(path.read_bytes(), MAX_BYTES); validate(value, source, bundle, binding, check_cancel=check_cancel); return value
