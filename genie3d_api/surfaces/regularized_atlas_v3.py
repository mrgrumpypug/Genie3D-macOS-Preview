"""Source-prior authoring and deterministic native-field seam feasibility."""
from copy import deepcopy
from pathlib import Path

import numpy as np
import trimesh

from . import atlas_v3 as atlas, prior_regularized_v3 as author, fidelity_v3, intent, organic_v3, representation_v3 as base
from .analysis_v3 import geometry_hash
from .autocorrect import digest

SCHEMA = 'genie.prior-regularized-source-atlas'
MAX_BYTES = atlas.MAX_BYTES


def select(source,bundle,binding,annotation,permission_profile,planning,representation_profile,authoring_profile,output_dir,*,cells_candidates,check_cancel=lambda:None):
    """Uniform case profile selected using source geometry only, before targets."""
    author.validate_profile(authoring_profile);base.validate_profile(representation_profile)
    intent._require(cells_candidates in (authoring_profile['panda_cells_candidates'],authoring_profile['other_cells_candidates']),'undeclared cell candidates')
    root=Path(output_dir);root.mkdir(parents=True,exist_ok=False);history=[]
    for cells in cells_candidates:
        all_rows=[]
        for spec in sorted(planning,key=lambda p:p['id']):
            check_cancel()
            try:
                intent._require(spec['failure'] is None,'source planning abstention: '+str(spec['failure']))
                ann=atlas.local_annotation(source,annotation,spec['allowed_vertices']);rp=deepcopy(representation_profile);rp['cells_per_axis']=cells
                rows=author.source_options(source,bundle,binding,ann,permission_profile,spec['frame'],rp,authoring_profile,root/(str(cells)+'-'+spec['id']),check_cancel=check_cancel)
            except ValueError as error:rows=[dict(ridge=r,passed=False,failure=str(error)) for r in authoring_profile['ridge_candidates']]
            all_rows.append(dict(id=spec['id'],options=rows))
        for j,ridge in enumerate(authoring_profile['ridge_candidates']):
            rows=[dict(id=row['id'],**row['options'][j]) for row in all_rows]
            history.append(dict(cells=cells,ridge=ridge,checks=rows,failed=sum(not row['passed'] for row in rows)))
        if any(row['failed']==0 for row in history):break
    selected=next((i for i,row in enumerate(history) if row['failed']==0),min(range(len(history)),key=lambda i:(history[i]['failed'],i)))
    rp=deepcopy(representation_profile);rp.update(cells_per_axis=history[selected]['cells'],ridge=history[selected]['ridge'])
    evidence=dict(schema='genie.source-prior-profile-selection',version=1,source_sha256=binding['geometry_sha256'],graph_sha256=digest(bundle.graph),
                  authoring_profile_sha256=digest(authoring_profile),representation_profile_sha256=digest(rp),planning_sha256=digest(planning),
                  source_only=True,cells_candidates=cells_candidates,history=history,selected_index=selected,all_source_checks_pass=history[selected]['failed']==0,accepted=False,host_ram_reserve_bytes=0)
    intent._atomic(root/'selection.json',intent._json(evidence,MAX_BYTES));return rp,evidence


def blend(source,layout,ids,fields,profile,authoring_profile,*,check_cancel=lambda:None):
    """Feasible source segment in both precisions; raw disagreement stays gated."""
    check_cancel(); fields=sorted(fields,key=lambda field:field[0])
    raw,raw_report=atlas._blend(source,layout,ids,fields,profile)
    intent._require(np.isfinite(raw.vertices).all(),'nonfinite native atlas field')
    delta=raw.vertices-source.vertices;extent=float(max(source.extents));edges=source.edges_unique
    owner=np.full(len(source.vertices),-1,int);peak=np.zeros(len(source.vertices))
    for k,(_,members,weight,_) in enumerate(fields):
        better=weight>peak[members];owner[members[better]]=k;peak[members[better]]=weight[better]
    seam=(owner[edges[:,0]]!=owner[edges[:,1]])&(layout['weights'][edges].max(axis=1)>0);seam_edges=edges[seam]
    source32=source.vertices.astype(np.float32).astype(float)
    def evaluate(fraction):
        check_cancel();points=source.vertices+fraction*delta;actual=points-source.vertices
        movement=float(np.linalg.norm(actual,axis=1).max())
        jump=float(np.linalg.norm(actual[seam_edges[:,0]]-actual[seam_edges[:,1]],axis=1).max()) if len(seam_edges) else 0.
        actual32=points.astype(np.float32).astype(float)-source32
        movement32=float(np.linalg.norm(actual32,axis=1).max())
        jump32=float(np.linalg.norm(actual32[seam_edges[:,0]]-actual32[seam_edges[:,1]],axis=1).max()) if len(seam_edges) else 0.
        feasible=max(movement,movement32)<=extent*profile['maximum_movement_extent_fraction'] and max(jump,jump32)<=extent*profile['maximum_seam_edge_delta_extent_fraction']
        return points,movement,jump,feasible,movement32,jump32
    _,_,_,feasible,raw_movement32,raw_jump32=evaluate(1.);fraction=1.;steps=0
    if not feasible:
        lower,upper=0.,1.
        for _ in range(authoring_profile['segment_iterations']):
            middle=(lower+upper)*.5
            if evaluate(middle)[3]:lower=middle
            else:upper=middle
        fraction=lower;steps=authoring_profile['segment_iterations']
    points,movement,jump,feasible,movement32,jump32=evaluate(fraction);locked=layout['weights']==0
    exact=bool(np.array_equal(points[locked],source.vertices[locked]))
    passed=bool(feasible and exact and raw_report['coverage_fraction']>=profile['minimum_coverage_fraction'] and raw_report['maximum_overlap_disagreement']<=extent*profile['maximum_overlap_disagreement_extent_fraction'])
    report=deepcopy(raw_report);report.update(passed=passed,maximum_movement=movement,maximum_seam_edge_delta=jump,source_locked_exact=exact,
                  segment_fraction=fraction,segment_steps=steps,raw_maximum_movement=raw_report['maximum_movement'],raw_maximum_seam_edge_delta=raw_report['maximum_seam_edge_delta'],
                  maximum_movement_float32=movement32,maximum_seam_edge_delta_float32=jump32,raw_maximum_movement_float32=raw_movement32,raw_maximum_seam_edge_delta_float32=raw_jump32)
    return raw,trimesh.Trimesh(points,source.faces.copy(),process=False),report


def validate(value, source, bundle, binding, *, check_cancel=lambda: None):
    check_cancel(); intent._json(value, MAX_BYTES)
    intent._keys(value, 'schema version atlas authoring_profile planning_evidence authoring result_sha256 segment_fraction')
    intent._require(value['schema'] == SCHEMA and type(value['version']) is int and value['version'] == 1, 'unsupported refined atlas')
    author.validate_profile(value['authoring_profile'])
    layout, ids, children = atlas.validate(value['atlas'], source, bundle, binding, check_cancel=check_cancel)
    evidence = value['planning_evidence']; a = value['atlas']
    intent._keys(evidence,'schema version source_sha256 graph_sha256 authoring_profile_sha256 representation_profile_sha256 planning_sha256 source_only cells_candidates history selected_index all_source_checks_pass accepted host_ram_reserve_bytes')
    intent._require(evidence['schema']=='genie.source-prior-profile-selection' and type(evidence['version']) is int and evidence['version']==1 and evidence['source_only'] is True and evidence['accepted'] is False and evidence['host_ram_reserve_bytes']==0,'unsupported source selection evidence')
    expected=dict(source_sha256=binding['geometry_sha256'],graph_sha256=a['graph_sha256'],authoring_profile_sha256=digest(value['authoring_profile']),representation_profile_sha256=digest(a['representation_profile']),planning_sha256=digest(a['planning']))
    intent._require(all(evidence[k]==v for k,v in expected.items()),'stale source selection evidence')
    intent._require(type(evidence['history']) is list and 1<=len(evidence['history'])<=4,'invalid source selection history')
    intent._require(evidence['cells_candidates'] in (value['authoring_profile']['panda_cells_candidates'],value['authoring_profile']['other_cells_candidates']),'undeclared source selection cells')
    options=[(cells,ridge) for cells in evidence['cells_candidates'] for ridge in value['authoring_profile']['ridge_candidates']]
    intent._require(len(evidence['history'])<=len(options),'too many source selection candidates')
    for i,row in enumerate(evidence['history']):
        intent._keys(row,'cells ridge checks failed')
        intent._require((row['cells'],row['ridge'])==options[i] and type(row['checks']) is list,'invalid source candidate order')
        intent._require(sorted(r['id'] for r in row['checks'])==sorted(s['id'] for s in a['planning']) and all(type(r['passed']) is bool for r in row['checks']),'invalid source candidate outcomes')
        intent._require(type(row['failed']) is int and row['failed']==sum(not r['passed'] for r in row['checks']),'invalid source failure count')
    intent._integer(evidence['selected_index'],0,len(evidence['history'])-1)
    selected=evidence['history'][evidence['selected_index']]
    expected_index=next((i for i,row in enumerate(evidence['history']) if row['failed']==0),min(range(len(evidence['history'])),key=lambda i:(evidence['history'][i]['failed'],i)))
    intent._require(evidence['selected_index']==expected_index and evidence['all_source_checks_pass']==(selected['failed']==0),'invalid source selection decision')
    intent._require(selected['cells']==a['representation_profile']['cells_per_axis'] and selected['ridge']==a['representation_profile']['ridge'],'selection/profile mismatch')
    intent._hash(value['result_sha256']);intent._number(value['segment_fraction'],0.,1.)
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
    value = dict(schema=SCHEMA, version=1, atlas=inner, authoring_profile=deepcopy(authoring_profile), planning_evidence=deepcopy(planning_evidence), authoring=[], result_sha256='0'*64, segment_fraction=1.)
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
    raw, result, report = blend(source, layout, ids, fields, profile, authoring_profile, check_cancel=check_cancel)
    inner['result_sha256'] = geometry_hash(raw.vertices, raw.faces); value['result_sha256'] = geometry_hash(result.vertices, result.faces); value['segment_fraction'] = report['segment_fraction']
    intent._atomic(root/'attempt.json', intent._json(dict(accepted=False, report=report, representation=value), MAX_BYTES))
    intent._require(report['passed'], 'atlas coverage/overlap/seam/movement contract failed; preserve source')
    return value, result, report


def verify_authoring(value, source, bundle, binding, root, check_cancel):
    _, _, children = validate(value, source, bundle, binding, check_cancel=check_cancel)
    receipts = {r['id']: r['receipt'] for r in value['authoring']}
    return {name: author.verify_receipt(receipts[name], child, source, value['authoring_profile'], root/name, check_cancel=check_cancel) for name, child, _ in children}


def restore(value,source,bundle,binding,output_dir,*,check_cancel=lambda:None):
    root=Path(output_dir);root.mkdir(parents=True,exist_ok=False)
    verify_authoring(value,source,bundle,binding,root/'authoring',check_cancel)
    layout,ids,children=validate(value,source,bundle,binding,check_cancel=check_cancel);fields=[]
    for name,child,members in children:
        raw=atlas._raw(child,source,bundle,binding,root/name,replay=True,check_cancel=check_cancel)
        fields.append((name,members,np.array(child['base']['weights']),raw))
    raw,result,report=blend(source,layout,ids,fields,value['atlas']['profile'],value['authoring_profile'],check_cancel=check_cancel)
    intent._require(report['passed'],'atlas coverage/overlap/seam/movement contract failed; preserve source')
    intent._require(geometry_hash(raw.vertices,raw.faces)==value['atlas']['result_sha256'],'raw native atlas hash mismatch')
    intent._require(report['segment_fraction']==value['segment_fraction'] and geometry_hash(result.vertices,result.faces)==value['result_sha256'],'segment replay/result mismatch')
    return result,report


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
    path = Path(path); intent._require(not path.exists(), 'refined atlas output already exists')
    intent._atomic(path, intent._json(value, MAX_BYTES))


def load(path, source, bundle, binding, *, check_cancel=lambda: None):
    path = Path(path); intent._require(path.stat().st_size <= MAX_BYTES, 'refined atlas artifact exceeds format limit')
    value = intent._parse(path.read_bytes(), MAX_BYTES); validate(value, source, bundle, binding, check_cancel=check_cancel); return value
