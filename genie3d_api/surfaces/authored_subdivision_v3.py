"""Source-affine continuation of exactly unobserved native cage controls.

This is a distinct authoring recipe. Observed columns retain the original fit;
null columns receive a source-derived continuation instead of the ridge origin.
Initial observations are unchanged, but derivative projection must be replayed.
"""
from copy import deepcopy
import hashlib
from pathlib import Path

import numpy as np
from scipy.sparse import diags, eye, vstack
from scipy.sparse.linalg import lsmr

from . import fidelity_v3, intent, representation_v3 as base, subdivision
from .analysis_v3 import geometry_hash
from .autocorrect import digest


def validate_profile(profile):
    intent._keys(profile, 'schema version id continuation planning maximum_charts child_overlap_parent_fraction scope')
    intent._require(profile['schema'] == 'genie.source-guided-authoring-profile' and type(profile['version']) is int and profile['version'] == 1, 'unsupported cage authoring profile')
    intent._identifier(profile['id']); intent._text(profile['scope'])
    intent._require(profile['continuation'] == 'source-affine-exact-zero-columns' and profile['planning'] == 'source-self-fit-longest-axis-bisection', 'unsupported cage authoring recipe')
    intent._integer(profile['maximum_charts'], 9, 16)
    intent._number(profile['child_overlap_parent_fraction'], .01, .2)


def array_hash(value):
    return hashlib.sha256(np.asarray(value, dtype='<f8').tobytes()).hexdigest()


def source_prior(design, initial_points, source_points):
    # scipy abs() may canonicalize the input CSR in place. Native rows contain
    # duplicate, unsorted entries; retain their exact floating summation order.
    null = np.flatnonzero(np.asarray(abs(design.copy()).sum(axis=0)).ravel() == 0)
    observed_xy = design@np.asarray(initial_points)[:, :2]
    coefficients, _, rank, singular = np.linalg.lstsq(np.c_[observed_xy, np.ones(len(observed_xy))], source_points, rcond=None)
    intent._require(rank == 3, 'source affine continuation is rank deficient')
    prior = np.c_[np.asarray(initial_points)[:, :2], np.ones(len(initial_points))]@coefficients
    intent._require(np.isfinite(prior).all(), 'nonfinite source affine continuation')
    return null, prior, dict(rank=int(rank), singular_values=singular.tolist())


def solve(design, initial_points, source_points, target_points, profile, *, check_cancel=lambda: None):
    """Keep the original solve, then change only exactly zero observation columns."""
    origin = np.mean(target_points, axis=0)
    system = vstack([design, eye(len(initial_points))*profile['ridge']], format='csr')
    scale = 1/np.sqrt(np.asarray(system.multiply(system).sum(axis=0)).ravel())
    system = system@diags(scale)
    rhs = np.vstack([target_points-origin, np.zeros((len(initial_points), 3))])
    solved = []; solver = []
    for axis in range(3):
        check_cancel()
        result = lsmr(system, rhs[:, axis], atol=profile['solver_tolerance'], btol=profile['solver_tolerance'], maxiter=profile['solver_iterations'])
        intent._require(result[1] in (0, 1, 2, 4, 5), 'local fit did not converge; preserve source')
        solved.append(result[0]*scale)
        solver.append(dict(stop=int(result[1]), iterations=int(result[2]), residual=float(result[3]), condition=float(result[6])))
    controls = np.column_stack(solved)+origin
    before = design@controls
    null, prior, affine = source_prior(design, initial_points, source_points)
    controls[null] = prior[null]
    after = design@controls
    intent._require(np.array_equal(before, after), 'null-column continuation changed initial observations')
    return controls, dict(zero_columns=null.tolist(), prior_points=prior[null].tolist(), affine=affine,
                          initial_samples_sha256=array_hash(after), initial_observations_exact=True), solver


def source_fit_report(source, bundle, binding, annotation, permission_profile, frame, profile, output_dir, *, check_cancel=lambda: None):
    """Source-only planning diagnostic; never a correction or acceptance decision."""
    base.validate_profile(profile)
    layout, ids = base._permissions(source, bundle, binding, annotation, permission_profile, check_cancel)
    mapping = base.mapping(source, ids, frame, profile['cells_per_axis'], check_cancel=check_cancel)
    doc = base.cage(profile['cells_per_axis'])
    basis = subdivision.build_basis(doc, mapping['locations'], work_dir=output_dir, check_cancel=check_cancel)
    design = base.matrix(basis)
    controls, receipt, solver = solve(design, doc['points'], source.vertices[ids], source.vertices[ids], profile, check_cancel=check_cancel)
    delta = layout['weights'][ids, None]*(design@controls-source.vertices[ids])
    error = np.linalg.norm(delta, axis=1); extent = float(max(source.extents))
    rms, maximum = float(np.sqrt(np.mean(error**2))), float(error.max())
    pressure = max(rms/(extent*profile['maximum_target_rms_extent_fraction']),
                   maximum/(extent*profile['maximum_target_error_extent_fraction']),
                   maximum/(extent*profile['maximum_movement_extent_fraction']))
    doc['points'] = controls.tolist(); subdivision.validate(doc)
    return dict(accepted=False, source_only=True, pressure=pressure, target_rms=rms, target_max=maximum,
                zero_columns=receipt['zero_columns'], samples=len(ids), solver=solver, host_ram_reserve_bytes=0)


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
    controls, receipt, solver = solve(base.matrix(basis), doc['points'], source.vertices[ids], target.vertices[ids], profile, check_cancel=check_cancel)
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
    receipt.update(schema='genie.source-affine-cage-authoring', version=1, source_sha256=binding['geometry_sha256'], graph_sha256=digest(bundle.graph),
                   target_sha256=value['target_sha256'], mapping_sha256=digest(mapping), profile_sha256=digest(profile),
                   authoring_profile_sha256=digest(authoring_profile), surface_sha256=digest(doc))
    report['authoring'] = receipt
    intent._atomic(root/'attempt.json', intent._json(dict(accepted=False, report=report, representation=child), base.MAX_BYTES))
    intent._require(report['target_rms'] <= extent*profile['maximum_target_rms_extent_fraction'] and report['target_max'] <= extent*profile['maximum_target_error_extent_fraction'], 'projected target approximation exceeded; preserve source')
    fidelity_v3.validate(child, source, bundle, binding, check_cancel=check_cancel)
    return child, result, report


def validate_receipt(receipt, child, authoring_profile):
    intent._keys(receipt, 'schema version source_sha256 graph_sha256 target_sha256 mapping_sha256 profile_sha256 authoring_profile_sha256 surface_sha256 zero_columns prior_points affine initial_samples_sha256 initial_observations_exact')
    intent._require(receipt['schema'] == 'genie.source-affine-cage-authoring' and type(receipt['version']) is int and receipt['version'] == 1, 'unsupported cage authoring receipt')
    b = child['base']
    expected = dict(source_sha256=b['source']['geometry_sha256'], graph_sha256=b['graph_sha256'], target_sha256=b['target_sha256'],
                    mapping_sha256=digest(b['mapping']), profile_sha256=digest(b['profile']), authoring_profile_sha256=digest(authoring_profile), surface_sha256=digest(b['surface']))
    intent._require(all(receipt[k] == v for k, v in expected.items()), 'stale cage authoring binding')
    intent._ids(receipt['zero_columns'], len(b['surface']['points']))
    intent._require(len(receipt['prior_points']) == len(receipt['zero_columns']) and receipt['initial_observations_exact'] is True, 'invalid continuation observations')
    for p in receipt['prior_points']: intent._vector(p, 3)
    intent._hash(receipt['initial_samples_sha256'])
    intent._keys(receipt['affine'], 'rank singular_values')
    intent._require(type(receipt['affine']['rank']) is int and receipt['affine']['rank'] == 3, 'invalid continuation rank')
    intent._vector(receipt['affine']['singular_values'], 3)
    intent._require(np.array_equal(np.asarray(b['surface']['points'])[receipt['zero_columns']], np.asarray(receipt['prior_points']).reshape(-1, 3)), 'continuation controls mismatch')


def verify_receipt(receipt, child, source, authoring_profile, output_dir, *, check_cancel=lambda: None):
    validate_receipt(receipt, child, authoring_profile); check_cancel()
    b = child['base']; doc = base.cage(b['profile']['cells_per_axis']); ids = np.array(b['mapping']['vertex_ids'], int)
    basis = subdivision.build_basis(doc, b['mapping']['locations'], work_dir=output_dir, check_cancel=check_cancel)
    design = base.matrix(basis); null, prior, affine = source_prior(design, doc['points'], source.vertices[ids])
    intent._require(receipt['zero_columns'] == null.tolist() and receipt['prior_points'] == prior[null].tolist() and receipt['affine'] == affine, 'source-derived continuation replay mismatch')
    intent._require(array_hash(design@np.asarray(b['surface']['points'])) == receipt['initial_samples_sha256'], 'initial continuation samples mismatch')
    return dict(source_prior_replayed=True, zero_columns=null.tolist(), initial_samples_exact=True, host_ram_reserve_bytes=0)
