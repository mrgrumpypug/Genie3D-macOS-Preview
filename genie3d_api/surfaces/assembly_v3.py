"""Offline typed regional replay and source-preserving multi-shell assembly.

Complete component maps and disjoint eligible ownership are explicit. Individual
component validity cannot approve an assembly; full native/path/contact checks
and independent quality review remain required. No host-RAM admission policy.
"""
from copy import deepcopy
import hashlib
from pathlib import Path

import numpy as np
import trimesh

from . import autocorrect, fidelity_v3, intent
from .analysis_v3 import geometry_hash

SCHEMA = 'genie.mixed-source-assembly'
MAX_BYTES = intent.MAX_TOTAL_ARTIFACT_BYTES  # File-format bound, no RAM reserve.


def digest(value):
    return hashlib.sha256(intent._json(value, MAX_BYTES)).hexdigest()


def transform(points, frame):
    return np.asarray(points)@np.asarray(frame)[:3, :3].T+np.asarray(frame)[:3, 3]


def _binding(mesh, binding):
    intent._source_fields(binding)
    actual = intent.source_reference(mesh, bytes_sha256=binding['bytes_sha256'], primitive_id=binding['primitive_id'],
                                    local_to_document=binding['local_to_document'], meters_per_unit=binding['units']['meters_per_unit'])
    intent._require(intent._json(actual, MAX_BYTES) == intent._json(binding, MAX_BYTES), 'stale assembly source binding')


def component(identifier, source, bundle, binding, vertices, faces, frame, operation):
    """Self-contained child data; no unresolved local paths in saved envelopes."""
    return dict(id=identifier, source=dict(vertices=np.asarray(source.vertices).tolist(), faces=np.asarray(source.faces).tolist()),
                binding=deepcopy(binding), intent=dict(graph=deepcopy(bundle.graph), artifacts={k: v.decode('utf-8') for k, v in bundle.artifacts.items()}),
                parent_vertices=list(vertices), parent_faces=list(faces), local_to_parent=np.asarray(frame).tolist(), operation=deepcopy(operation))


def _child(piece, parent):
    intent._keys(piece, 'id source binding intent parent_vertices parent_faces local_to_parent operation')
    intent._identifier(piece['id']); intent._keys(piece['source'], 'vertices faces')
    for point in piece['source']['vertices']:
        intent._vector(point, 3)
    faces = np.asarray(piece['source']['faces'])
    intent._require(faces.ndim == 2 and faces.shape[1] == 3 and np.issubdtype(faces.dtype, np.integer), 'invalid child face indices')
    mesh = trimesh.Trimesh(piece['source']['vertices'], faces, process=False)
    _binding(mesh, piece['binding'])
    intent._require(mesh.is_volume and mesh.body_count == 1, 'assembly child must be one closed oriented component')
    v, f = piece['parent_vertices'], piece['parent_faces']
    intent._ids(v, len(parent.vertices)); intent._ids(f, len(parent.faces))
    intent._require(len(v) == len(mesh.vertices) and len(f) == len(mesh.faces), 'incomplete assembly component map')
    intent._require(type(piece['local_to_parent']) is list and len(piece['local_to_parent']) == 4, 'invalid assembly frame rows')
    for row in piece['local_to_parent']:
        intent._vector(row, 4)
    frame = np.asarray(piece['local_to_parent'], dtype=float)
    intent._require(frame.shape == (4, 4) and np.isfinite(frame).all() and np.array_equal(frame[3], [0, 0, 0, 1]), 'invalid assembly component frame')
    metric = frame[:3, :3].T@frame[:3, :3]; scale2 = float(np.trace(metric)/3)
    intent._require(scale2 > 0 and np.linalg.det(frame[:3, :3]) > 0 and np.allclose(metric, np.eye(3)*scale2, rtol=1e-12, atol=scale2*1e-12), 'assembly frame must be a positive uniform rigid transform')
    intent._require(np.array_equal(parent.vertices[v], transform(mesh.vertices, frame)) and np.array_equal(parent.faces[f], np.asarray(v)[mesh.faces]), 'stale or reordered assembly component mapping')
    incident = np.flatnonzero(np.isin(parent.faces, v).any(axis=1))
    intent._require(np.array_equal(incident, f), 'component map omits incident attachment faces')
    intent._keys(piece['intent'], 'graph artifacts')
    artifacts = piece['intent']['artifacts']
    intent._require(type(artifacts) is dict and all(type(s) is str for s in artifacts.values()), 'invalid embedded intent artifacts')
    bundle = intent.IntentBundle(deepcopy(piece['intent']['graph']), {k: s.encode('utf-8') for k, s in artifacts.items()})
    intent.validate(bundle, mesh, piece['binding'])
    return mesh, bundle, np.asarray(v), np.asarray(frame)


def _locks(mesh, bundle):
    regions = {r['id']: r for r in bundle.graph['regions']}; locked = set()
    for c in bundle.graph['constraints']:
        if c['hard']:
            if c['kind'] == 'preserve-source':
                locked.update(autocorrect._support(bundle, regions[c['target']]['support'])['vertices'])
            else:
                intent._require(np.array_equal(mesh.vertices[c['vertex']], c['position']), 'off-source hard target conflicts with source-preserving assembly')
                locked.add(c['vertex'])
    for d in bundle.graph['decisions']:
        if d['choice'] == 'reject':
            locked.update(autocorrect._support(bundle, regions[d['region']]['support'])['vertices'])
    return locked


def validate(value, source, binding, *, check_cancel=lambda: None):
    check_cancel(); intent._json(value, MAX_BYTES)
    intent._keys(value, 'schema version source pieces pins result_sha256 semantics')
    intent._require(value['schema'] == SCHEMA and type(value['version']) is int and value['version'] == 1, 'unsupported assembly version')
    intent._require(value['semantics'] == 'experimental-multishell-source-relative-not-product-approval', 'unsupported assembly semantics')
    _binding(source, binding)
    intent._require(intent._json(value['source'], MAX_BYTES) == intent._json(binding, MAX_BYTES), 'stale parent assembly binding')
    intent._hash(value['result_sha256']); intent._ids(value['pins'], len(source.vertices))
    intent._require(type(value['pieces']) is list and 1 <= len(value['pieces']) <= 8, 'unsupported assembly operation count')
    names = set(); owned = set(); locked = set(value['pins']); plans = []
    for piece in value['pieces']:
        check_cancel(); mesh, bundle, vertices, frame = _child(piece, source)
        intent._require(piece['id'] not in names, 'duplicate assembly operation identity'); names.add(piece['id'])
        locked.update(vertices[list(_locks(mesh, bundle))].tolist())
        op = piece['operation']
        intent._require(type(op) is dict, 'invalid typed assembly operation')
        if op.get('kind') == 'cylinder':
            intent._keys(op, 'kind profile feature_id receipt')
            proposal = autocorrect.propose(mesh, bundle, piece['binding'], op['profile'], feature_id=op['feature_id'], check_cancel=check_cancel)
            intent._require(proposal.receipt == op['receipt'] and proposal.receipt['choice'] == 'proposal', 'mechanical operation declined or receipt replay differs')
            ids = np.sort(np.r_[proposal.receipt['core_vertices'], proposal.receipt['collar_vertices']]).astype(int)
            payload = proposal.mesh
        elif op.get('kind') == 'projected-subd':
            intent._keys(op, 'kind representation')
            ids = fidelity_v3.validate(op['representation'], mesh, bundle, piece['binding'], check_cancel=check_cancel)
            # Explicit annotation protection is a global promise too. Another
            # operation sharing this source component cannot silently undo it.
            protected = op['representation']['base']['annotation']['protected_vertices']
            locked.update(vertices[protected].tolist())
            payload = None
        else:
            raise ValueError('Unsupported typed assembly operation')
        global_ids = vertices[ids]
        intent._require(not owned.intersection(global_ids.tolist()), 'overlapping eligible assembly permissions')
        owned.update(global_ids.tolist())
        plans.append(dict(piece=piece, mesh=mesh, bundle=bundle, vertices=vertices, frame=frame, ids=ids, payload=payload))
    return plans, np.array(sorted(owned), dtype=int), np.array(sorted(locked), dtype=int)


def _replay(value, source, binding, output_dir, check_cancel):
    plans, owned, locked = validate(value, source, binding, check_cancel=check_cancel)
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    points = np.asarray(source.vertices).copy(); receipts = []
    for index, plan in enumerate(plans):
        check_cancel(); piece = plan['piece']; candidate = plan['payload']
        if candidate is None:
            candidate, _ = fidelity_v3.restore(piece['operation']['representation'], plan['mesh'], plan['bundle'], piece['binding'], root/f'operation-{index}', check_cancel=check_cancel)
        ids = plan['ids']; vertices = plan['vertices']; excluded = np.ones(len(vertices), dtype=bool); excluded[ids] = False
        intent._require(np.array_equal(candidate.faces, plan['mesh'].faces) and np.array_equal(candidate.vertices[excluded], plan['mesh'].vertices[excluded]), 'typed child moved outside eligible support')
        points[vertices[ids]] = transform(candidate.vertices[ids], plan['frame'])
        receipts.append(dict(id=piece['id'], kind=piece['operation']['kind'], child_result_sha256=geometry_hash(candidate.vertices, candidate.faces), eligible_vertices=len(ids)))
    intent._require(np.array_equal(points[locked], source.vertices[locked]), 'assembly operation conflicts with a global hard source lock')
    exterior = np.ones(len(points), dtype=bool); exterior[owned] = False
    intent._require(np.array_equal(points[exterior], source.vertices[exterior]), 'assembly exterior changed')
    result = trimesh.Trimesh(points, np.asarray(source.faces).copy(), process=False)
    check_cancel()
    return result, dict(operations=receipts, eligible_vertices=owned.tolist(), locked_vertices=locked.tolist(), available_ram_reserve_bytes=0)


def propose(source, binding, pieces, pins, output_dir, *, check_cancel=lambda: None):
    value = dict(schema=SCHEMA, version=1, source=deepcopy(binding), pieces=deepcopy(pieces), pins=list(pins), result_sha256='0'*64,
                 semantics='experimental-multishell-source-relative-not-product-approval')
    result, report = _replay(value, source, binding, output_dir, check_cancel)
    value['result_sha256'] = geometry_hash(result.vertices, result.faces)
    return value, result, report


def restore(value, source, binding, output_dir, *, check_cancel=lambda: None):
    result, report = _replay(value, source, binding, output_dir, check_cancel)
    intent._require(geometry_hash(result.vertices, result.faces) == value['result_sha256'], 'assembly result hash mismatch')
    return result, report


def qualify(value, source, binding, candidate, output_dir, *, check_cancel=lambda: None):
    """Reproduce before full aggregate checks; never use only per-child validity."""
    from .validity_v2 import audit_mesh
    from .organic_v3 import orientation_path
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    expected, replay = restore(value, source, binding, root/'replay', check_cancel=check_cancel)
    intent._require(np.array_equal(expected.vertices, candidate.vertices) and np.array_equal(expected.faces, candidate.faces), 'assembly candidate differs from typed replay')
    source32 = trimesh.Trimesh(np.asarray(source.vertices, np.float32).astype(float), source.faces, process=False)
    target32 = trimesh.Trimesh(np.asarray(candidate.vertices, np.float32).astype(float), candidate.faces, process=False)
    audits = {}
    for name, mesh in [('source', source), ('source_float32', source32), ('candidate', candidate), ('candidate_float32', target32)]:
        check_cancel(); audits[name] = audit_mesh(mesh, root/name, check_cancel=check_cancel)
    topology = bool(all(m.is_volume and m.body_count == source.body_count and m.euler_number == source.euler_number and autocorrect._vertex_fans(m) for m in (source, source32, candidate, target32)))
    path = orientation_path(source, candidate); path32 = orientation_path(source32, target32)
    separation = autocorrect.separation_guard(source, candidate, swept_axes=True, check_cancel=check_cancel)
    qualified = bool(topology and path['passed'] and path32['passed'] and separation['passed'] and all(a['no_detected_defects'] for a in audits.values()))
    # A rejected candidate never becomes a partial mesh. Callers deliver source.
    report = dict(schema='genie.mixed-assembly-validation', version=1, assembly_sha256=digest(value), source_sha256=binding['geometry_sha256'],
                  candidate_sha256=value['result_sha256'], structurally_qualified=qualified, choice='review-assembly' if qualified else 'preserve-source',
                  topology=topology, orientation=path, orientation_float32=path32, separation=separation, audits=audits, replay=replay, product_approved=False)
    intent._atomic(root/'validation.json', intent._json(report, MAX_BYTES))
    return report


def save(path, value, source, binding, *, check_cancel=lambda: None):
    validate(value, source, binding, check_cancel=check_cancel); check_cancel(); path = Path(path)
    intent._require(not path.exists(), 'assembly output already exists')
    intent._atomic(path, intent._json(value, MAX_BYTES))


def load(path, source, binding, *, check_cancel=lambda: None):
    path = Path(path); intent._require(path.stat().st_size <= MAX_BYTES, 'assembly artifact exceeds format bound')
    value = intent._parse(path.read_bytes(), MAX_BYTES)
    validate(value, source, binding, check_cancel=check_cancel)
    return value
