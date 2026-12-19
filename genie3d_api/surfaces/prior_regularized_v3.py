"""Explicitly changed fit objective: source-affine prior on every cage control."""
from copy import deepcopy
from pathlib import Path
import numpy as np
from scipy.sparse import diags, eye, vstack
from scipy.sparse.linalg import lsmr
from . import authored_subdivision_v3 as previous, fidelity_v3, intent, representation_v3 as base, subdivision
from .analysis_v3 import geometry_hash
from .autocorrect import digest
array_hash = previous.array_hash


def validate_profile(profile):
    intent._keys(profile, 'schema version id objective ridge_candidates panda_cells_candidates other_cells_candidates maximum_control_prior_extent_fraction seam_operator segment_precision segment_iterations scope')
    intent._require(profile['schema']=='genie.prior-regularized-authoring-profile' and type(profile['version']) is int and profile['version']==2, 'unsupported prior authoring profile')
    intent._identifier(profile['id']); intent._text(profile['scope'])
    intent._require(profile['objective']=='source-affine-prior-ridge' and profile['seam_operator']=='source-segment-feasibility' and profile['segment_precision']=='canonical-and-float32', 'unsupported prior/segment recipe')
    intent._require(profile['ridge_candidates']==[.001,.01] and profile['panda_cells_candidates']==[8,16] and profile['other_cells_candidates']==[8], 'unsupported source selection candidates')
    intent._number(profile['maximum_control_prior_extent_fraction'], .1, 2.)
    intent._integer(profile['segment_iterations'], 16, 64)


def solve(design, initial_points, source_points, target_points, profile, authoring_profile, *, check_cancel=lambda: None):
    validate_profile(authoring_profile); base.validate_profile(profile)
    intent._require(profile['ridge'] in authoring_profile['ridge_candidates'], 'undeclared source-prior ridge')
    _, prior, affine = previous.source_prior(design, initial_points, source_points)
    # C=P+D: regularize D, rather than pulling all weak columns to the origin.
    # No canonicalization of the native observation CSR is allowed here.
    system=vstack([design,eye(len(prior))*profile['ridge']],format='csr')
    scale=1/np.sqrt(np.asarray(system.multiply(system).sum(axis=0)).ravel()); system=system@diags(scale)
    rhs=np.vstack([target_points-design@prior,np.zeros((len(prior),3))]);solved=[];solver=[]
    for axis in range(3):
        check_cancel()
        result=lsmr(system,rhs[:,axis],atol=profile['solver_tolerance'],btol=profile['solver_tolerance'],maxiter=profile['solver_iterations'])
        intent._require(result[1] in (0,1,2,4,5),'prior local fit did not converge; preserve source')
        solved.append(result[0]*scale);solver.append(dict(stop=int(result[1]),iterations=int(result[2]),residual=float(result[3]),condition=float(result[6])))
    controls=prior+np.column_stack(solved)
    extent=float(np.ptp(source_points,axis=0).max());intent._require(extent>0,'degenerate source prior extent')
    deviation=float(np.linalg.norm(controls-prior,axis=1).max()/extent)
    intent._require(np.isfinite(controls).all() and deviation<=authoring_profile['maximum_control_prior_extent_fraction'],'source-prior control envelope exceeded; preserve source')
    receipt=dict(prior_sha256=array_hash(prior),affine=affine,maximum_control_prior_fraction=deviation,initial_samples_sha256=array_hash(design@controls))
    return controls,receipt,solver


def source_options(source,bundle,binding,annotation,permission_profile,frame,profile,authoring_profile,output_dir,*,check_cancel=lambda:None):
    validate_profile(authoring_profile);base.validate_profile(profile)
    layout,ids=base._permissions(source,bundle,binding,annotation,permission_profile,check_cancel)
    mapping=base.mapping(source,ids,frame,profile['cells_per_axis'],check_cancel=check_cancel);doc=base.cage(profile['cells_per_axis'])
    root=Path(output_dir);root.mkdir(parents=True,exist_ok=False)
    basis=subdivision.build_basis(doc,mapping['locations'],work_dir=root/'basis',check_cancel=check_cancel);design=base.matrix(basis);rows=[]
    for ridge in authoring_profile['ridge_candidates']:
        check_cancel();candidate=deepcopy(profile);candidate['ridge']=ridge;row=dict(ridge=ridge,passed=False,source_only=True,accepted=False)
        try:
            controls,receipt,solver=solve(design,doc['points'],source.vertices[ids],source.vertices[ids],candidate,authoring_profile,check_cancel=check_cancel)
            fitted=deepcopy(doc);fitted['points']=controls.tolist();subdivision.validate(fitted)
            error=np.linalg.norm(layout['weights'][ids,None]*(design@controls-source.vertices[ids]),axis=1);extent=float(max(source.extents))
            rms=float(np.sqrt(np.mean(error**2)));maximum=float(error.max())
            pressure=max(rms/(extent*candidate['maximum_target_rms_extent_fraction']),maximum/(extent*candidate['maximum_target_error_extent_fraction']),maximum/(extent*candidate['maximum_movement_extent_fraction']))
            row.update(passed=pressure<=1,pressure=pressure,target_rms=rms,target_max=maximum,control_prior_fraction=receipt['maximum_control_prior_fraction'],solver=solver)
        except ValueError as error:row['failure']=str(error)
        rows.append(row)
    intent._atomic(root/'source-options.json',intent._json(dict(source_only=True,accepted=False,options=rows,host_ram_reserve_bytes=0),base.MAX_BYTES))
    return rows


def fit(source, bundle, binding, annotation, permission_profile, target, frame, profile, projection_profile, authoring_profile, output_dir, *, check_cancel=lambda: None):
    validate_profile(authoring_profile); base.validate_profile(profile); fidelity_v3.validate_profile(projection_profile)
    layout, ids = base._permissions(source, bundle, binding, annotation, permission_profile, check_cancel)
    intent._require(np.array_equal(source.faces, target.faces) and target.vertices.shape == source.vertices.shape and np.isfinite(target.vertices).all(), 'target topology/positions mismatch')
    intent._require(np.array_equal(source.vertices[layout['weights'] == 0], target.vertices[layout['weights'] == 0]), 'target violates hard source protection')
    extent = float(max(source.extents))
    intent._require(np.linalg.norm(target.vertices-source.vertices, axis=1).max() <= extent*profile['maximum_movement_extent_fraction'], 'target movement envelope exceeded')
    mapping = base.mapping(source, ids, frame, profile['cells_per_axis'], check_cancel=check_cancel)
    doc = base.cage(profile['cells_per_axis']); root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    basis = subdivision.build_basis(doc, mapping['locations'], work_dir=root/'basis', check_cancel=check_cancel)
    controls, receipt, solver = solve(base.matrix(basis), doc['points'], source.vertices[ids], target.vertices[ids], profile, authoring_profile, check_cancel=check_cancel)
    doc['points'] = controls.tolist()
    value = dict(schema=base.SCHEMA, version=1, source=deepcopy(binding), graph_sha256=digest(bundle.graph), annotation=deepcopy(annotation),
                 permission_profile=deepcopy(permission_profile), profile=deepcopy(profile), target_sha256=geometry_hash(target.vertices, target.faces),
                 mapping=mapping, weights=layout['weights'][ids].tolist(), surface=doc, result_sha256='0'*64,
                 semantics='experimental-source-relative-C0-not-product-approval')
    base.validate(value, source, bundle, binding, check_cancel=check_cancel)
    result = base._bake(value, source, ids, basis); value['result_sha256'] = geometry_hash(result.vertices, result.faces)
    error = np.linalg.norm(result.vertices[ids]-target.vertices[ids], axis=1)
    fit_report = dict(target_rms=float(np.sqrt(np.mean(error**2))), target_max=float(error.max()), solver=solver)
    intent._atomic(root/'base-attempt.json', intent._json(dict(accepted=False, report=fit_report, representation=value), base.MAX_BYTES))
    intent._require(fit_report['target_rms'] <= extent*profile['maximum_target_rms_extent_fraction'] and fit_report['target_max'] <= extent*profile['maximum_target_error_extent_fraction'], 'representation target error exceeded; preserve source')
    result, locations, projection = fidelity_v3.project(value, source, bundle, binding, projection_profile, root/'projection', check_cancel=check_cancel)
    child = dict(schema=fidelity_v3.SCHEMA, version=1, base=value, projection_profile=deepcopy(projection_profile), projected_locations=locations,
                 result_sha256=geometry_hash(result.vertices, result.faces), semantics='experimental-projected-source-relative-C0-not-product-approval')
    error = np.linalg.norm(result.vertices[ids]-target.vertices[ids], axis=1)
    report = dict(fit=fit_report, projection=projection, target_rms=float(np.sqrt(np.mean(error**2))), target_max=float(error.max()), host_ram_reserve_bytes=0)
    receipt.update(schema='genie.affine-prior-regularized-cage', version=1, source_sha256=binding['geometry_sha256'], graph_sha256=digest(bundle.graph),
                   target_sha256=value['target_sha256'], mapping_sha256=digest(mapping), profile_sha256=digest(profile),
                   authoring_profile_sha256=digest(authoring_profile), surface_sha256=digest(doc))
    report['authoring'] = receipt
    intent._atomic(root/'attempt.json', intent._json(dict(accepted=False, report=report, representation=child), base.MAX_BYTES))
    intent._require(report['target_rms'] <= extent*profile['maximum_target_rms_extent_fraction'] and report['target_max'] <= extent*profile['maximum_target_error_extent_fraction'], 'projected target approximation exceeded; preserve source')
    fidelity_v3.validate(child, source, bundle, binding, check_cancel=check_cancel)
    return child, result, report


def validate_receipt(receipt,child,authoring_profile):
    validate_profile(authoring_profile)
    intent._keys(receipt,'schema version source_sha256 graph_sha256 target_sha256 mapping_sha256 profile_sha256 authoring_profile_sha256 surface_sha256 prior_sha256 affine maximum_control_prior_fraction initial_samples_sha256')
    intent._require(receipt['schema']=='genie.affine-prior-regularized-cage' and type(receipt['version']) is int and receipt['version']==1,'unsupported prior cage receipt')
    b=child['base'];intent._require(b['profile']['ridge'] in authoring_profile['ridge_candidates'],'undeclared prior ridge')
    expected=dict(source_sha256=b['source']['geometry_sha256'],graph_sha256=b['graph_sha256'],target_sha256=b['target_sha256'],mapping_sha256=digest(b['mapping']),profile_sha256=digest(b['profile']),authoring_profile_sha256=digest(authoring_profile),surface_sha256=digest(b['surface']))
    intent._require(all(receipt[k]==v for k,v in expected.items()),'stale prior authoring binding')
    intent._hash(receipt['prior_sha256']);intent._hash(receipt['initial_samples_sha256'])
    intent._keys(receipt['affine'],'rank singular_values');intent._require(type(receipt['affine']['rank']) is int and receipt['affine']['rank']==3,'invalid prior rank');intent._vector(receipt['affine']['singular_values'],3)
    intent._number(receipt['maximum_control_prior_fraction'],0,authoring_profile['maximum_control_prior_extent_fraction'])


def verify_receipt(receipt,child,source,authoring_profile,output_dir,*,check_cancel=lambda:None):
    validate_receipt(receipt,child,authoring_profile);check_cancel()
    b=child['base'];doc=base.cage(b['profile']['cells_per_axis']);ids=np.array(b['mapping']['vertex_ids'],int)
    basis=subdivision.build_basis(doc,b['mapping']['locations'],work_dir=output_dir,check_cancel=check_cancel);design=base.matrix(basis)
    _,prior,affine=previous.source_prior(design,doc['points'],source.vertices[ids])
    deviation=float(np.linalg.norm(np.array(b['surface']['points'])-prior,axis=1).max()/np.ptp(source.vertices[ids],axis=0).max())
    intent._require(receipt['prior_sha256']==array_hash(prior) and receipt['affine']==affine and receipt['maximum_control_prior_fraction']==deviation,'source prior replay mismatch')
    intent._require(deviation<=authoring_profile['maximum_control_prior_extent_fraction'],'source-prior control envelope exceeded')
    intent._require(receipt['initial_samples_sha256']==array_hash(design@np.array(b['surface']['points'])),'prior initial samples mismatch')
    return dict(source_prior_replayed=True,control_prior_fraction=deviation,initial_samples_exact=True,host_ram_reserve_bytes=0)
