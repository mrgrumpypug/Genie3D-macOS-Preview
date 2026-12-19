"""Bounded native-derivative source projection for offline local surfaces.

The existing v1 fitted surface/source/chart contract stays unchanged. This new
envelope adds deterministic closest-source parameter refinement and requires
native replay; it does not add correction permission or production approval.
"""
from copy import deepcopy
from pathlib import Path

import numpy as np

from . import intent, representation_v3 as base, subdivision
from .analysis_v3 import geometry_hash

SCHEMA = 'genie.projected-source-subdivision'


def validate_profile(profile):
    intent._keys(profile, 'schema version id iterations maximum_parameter_displacement_cells minimum_tangent_singular_ratio maximum_stationarity_extent_fraction scope')
    intent._require(profile['schema'] == 'genie.local-projection-profile' and type(profile['version']) is int and profile['version'] == 1, 'unsupported projection profile')
    intent._integer(profile['iterations'], 1, 8)
    intent._number(profile['maximum_parameter_displacement_cells'], 1e-8, .25)
    intent._number(profile['minimum_tangent_singular_ratio'], 1e-10, .01)
    intent._number(profile['maximum_stationarity_extent_fraction'], 1e-12, 1e-4)
    intent._require(type(profile['id']) is str and type(profile['scope']) is str, 'invalid projection identity')


def coordinates(locations, cells):
    locations = np.asarray(locations, dtype=float)
    return np.column_stack([locations[:, 0]//cells+locations[:, 1], locations[:, 0]%cells+locations[:, 2]])


def locations_from_coordinates(uv, cells):
    cell = np.floor(uv).astype(int)
    return np.column_stack([cell[:, 0]*cells+cell[:, 1], uv-cell])


def _step(data, source_points, profile):
    du, dv = data['du'], data['dv']; residual = data['positions']-source_points
    gram = np.empty((len(du), 2, 2))
    gram[:, 0, 0] = np.einsum('ij,ij->i', du, du)
    gram[:, 1, 1] = np.einsum('ij,ij->i', dv, dv)
    gram[:, 0, 1] = gram[:, 1, 0] = np.einsum('ij,ij->i', du, dv)
    values = np.linalg.eigvalsh(gram)
    intent._require(np.isfinite(values).all() and (values[:, 1] > 0).all() and (values[:, 0] >= profile['minimum_tangent_singular_ratio']*values[:, 1]).all(), 'singular fitted tangent chart; preserve source')
    rhs = -np.column_stack([np.einsum('ij,ij->i', du, residual), np.einsum('ij,ij->i', dv, residual)])
    step = np.linalg.solve(gram, rhs[..., None])[..., 0]
    tangential = du*step[:, 0, None]+dv*step[:, 1, None]
    intent._require(np.isfinite(step).all(), 'nonfinite closest-surface step')
    return step, float(np.linalg.norm(tangential, axis=1).max())


def project(value, source, bundle, binding, profile, output_dir, *, check_cancel=lambda: None):
    validate_profile(profile)
    _, ids = base.validate(value, source, bundle, binding, check_cancel=check_cancel)
    doc = value['surface']; cells = value['profile']['cells_per_axis']
    initial = coordinates(value['mapping']['locations'], cells); uv = initial.copy()
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    history = []; extent = float(max(source.extents))
    for iteration in range(profile['iterations']+1):
        check_cancel()
        locations = locations_from_coordinates(uv, cells)
        basis = subdivision.build_basis(doc, locations, work_dir=root/f'native-{iteration}', check_cancel=check_cancel)
        data = subdivision.evaluate(doc, basis)
        if iteration == 0:
            # Verify the nested v1 representation as well as the final result.
            original = base._bake(value, source, ids, basis)
            intent._require(geometry_hash(original.vertices, original.faces) == value['result_sha256'], 'nested representation hash mismatch')
        step, stationarity = _step(data, source.vertices[ids], profile)
        history.append(dict(iteration=iteration, stationarity_extent_fraction=stationarity/extent))
        if iteration == profile['iterations']:
            break
        uv += step
        intent._require(np.isfinite(uv).all() and np.all(uv >= .5) and np.all(uv <= cells-.5) and
                        np.linalg.norm(uv-initial, axis=1).max() <= profile['maximum_parameter_displacement_cells'], 'closest-surface correspondence exceeded chart bounds; preserve source')
    intent._require(stationarity <= extent*profile['maximum_stationarity_extent_fraction'], 'closest-surface projection did not converge; preserve source')
    # Fixed source weights, not control pinning, enforce all exact assembly locks.
    result = base._bake(value, source, ids, basis)
    check_cancel()
    return result, locations.tolist(), dict(history=history, maximum_parameter_displacement_cells=float(np.linalg.norm(uv-initial, axis=1).max()),
                                           available_ram_reserve_bytes=0, scope='bounded local stationary projection; no global closest-point or product guarantee')


def validate(value, source, bundle, binding, *, check_cancel=lambda: None):
    check_cancel()
    intent._json(value, base.MAX_BYTES)
    intent._keys(value, 'schema version base projection_profile projected_locations result_sha256 semantics')
    intent._require(value['schema'] == SCHEMA and type(value['version']) is int and value['version'] == 1, 'unsupported projected representation')
    intent._require(value['semantics'] == 'experimental-projected-source-relative-C0-not-product-approval', 'unsupported projected semantics')
    validate_profile(value['projection_profile'])
    _, ids = base.validate(value['base'], source, bundle, binding, check_cancel=check_cancel)
    intent._hash(value['result_sha256'])
    locations = value['projected_locations']; cells = value['base']['profile']['cells_per_axis']
    intent._require(type(locations) is list and len(locations) == len(ids), 'invalid projected correspondence count')
    for row in locations:
        intent._vector(row, 3)
        intent._require(row[0] == int(row[0]) and 0 <= row[0] < cells*cells and 0 <= row[1] <= 1 and 0 <= row[2] <= 1, 'invalid projected native coordinates')
    uv = coordinates(locations, cells); initial = coordinates(value['base']['mapping']['locations'], cells)
    intent._require(np.all(uv >= .5) and np.all(uv <= cells-.5) and np.linalg.norm(uv-initial, axis=1).max() <= value['projection_profile']['maximum_parameter_displacement_cells'], 'projected correspondence outside chart contract')
    return ids


def fit(source, bundle, binding, annotation, permission_profile, target, frame, profile, projection_profile, output_dir, *, check_cancel=lambda: None):
    validate_profile(projection_profile)
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    value, _, fit_report = base.fit(source, bundle, binding, annotation, permission_profile, target, frame, profile, root/'fit', check_cancel=check_cancel)
    result, locations, projection_report = project(value, source, bundle, binding, projection_profile, root/'projection', check_cancel=check_cancel)
    ids = np.array(value['mapping']['vertex_ids'], dtype=int)
    error = np.linalg.norm(result.vertices[ids]-target.vertices[ids], axis=1)
    rms = float(np.sqrt(np.mean(error**2))); maximum = float(error.max()); extent = float(max(source.extents))
    envelope = dict(schema=SCHEMA, version=1, base=value, projection_profile=deepcopy(projection_profile), projected_locations=locations,
                    result_sha256=geometry_hash(result.vertices, result.faces), semantics='experimental-projected-source-relative-C0-not-product-approval')
    report = dict(fit=fit_report, projection=projection_report, target_rms=rms, target_max=maximum, available_ram_reserve_bytes=0)
    intent._atomic(root/'attempt.json', intent._json(dict(accepted=False, report=report, representation=envelope), base.MAX_BYTES))
    intent._require(rms <= extent*profile['maximum_target_rms_extent_fraction'] and maximum <= extent*profile['maximum_target_error_extent_fraction'], 'projected target approximation exceeded; preserve source')
    validate(envelope, source, bundle, binding, check_cancel=check_cancel)
    return envelope, result, report


def restore(value, source, bundle, binding, output_dir, *, check_cancel=lambda: None):
    validate(value, source, bundle, binding, check_cancel=check_cancel)
    result, locations, report = project(value['base'], source, bundle, binding, value['projection_profile'], output_dir, check_cancel=check_cancel)
    intent._require(intent._json(locations, base.MAX_BYTES) == intent._json(value['projected_locations'], base.MAX_BYTES), 'projected correspondence replay mismatch')
    intent._require(geometry_hash(result.vertices, result.faces) == value['result_sha256'], 'projected result hash mismatch')
    return result, report


def save(path, value, source, bundle, binding, *, check_cancel=lambda: None):
    validate(value, source, bundle, binding, check_cancel=check_cancel)
    check_cancel(); path = Path(path)
    intent._require(not path.exists(), 'projected representation output already exists')
    intent._atomic(path, intent._json(value, base.MAX_BYTES))


def load(path, source, bundle, binding, *, check_cancel=lambda: None):
    path = Path(path)
    intent._require(path.stat().st_size <= base.MAX_BYTES, 'projected artifact exceeds format bound')
    value = intent._parse(path.read_bytes(), base.MAX_BYTES)
    validate(value, source, bundle, binding, check_cancel=check_cancel)
    return value
