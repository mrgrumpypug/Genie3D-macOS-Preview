"""Geometry Intent Graph v1: source-scoped evidence, never correction permission.

No evaluator, model, app lifecycle or host-RAM admission dependency. JSON byte,
index and cardinality bounds define this file format, not available-RAM policy.
"""
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile

import numpy as np

SCHEMA = 'genie.geometry-intent'
VERSION = 1
MAX_GRAPH_BYTES = 8 * 1024**2
MAX_ARTIFACT_BYTES = 32 * 1024**2
MAX_TOTAL_ARTIFACT_BYTES = 128 * 1024**2
MAX_SUPPORT_ENTRIES = 8000000
_ID = re.compile(r'[A-Za-z][A-Za-z0-9_.:-]{0,95}\Z')
_HASH = re.compile(r'[0-9a-f]{64}\Z')


def _require(condition, reason):
    if not condition:
        raise ValueError('Geometry intent: ' + reason)


def _keys(value, names):
    _require(type(value) is dict and set(value) == set(names.split()), 'unsupported or missing fields: ' + names)


def _integer(value, low, high):
    _require(type(value) is int and low <= value <= high, 'invalid integer/index')


def _number(value, low=-1e12, high=1e12):
    _require(type(value) in (int, float) and np.isfinite(value) and low <= value <= high, 'invalid finite number')


def _vector(value, length):
    _require(type(value) is list and len(value) == length, 'invalid vector')
    for item in value:
        _number(item)


def _text(value, maximum=1024):
    _require(type(value) is str and 0 < len(value) <= maximum, 'invalid text')


def _identifier(value):
    _require(type(value) is str and _ID.fullmatch(value), 'invalid ID')


def _hash(value):
    _require(type(value) is str and _HASH.fullmatch(value), 'invalid SHA256')


def _digest(data):
    return hashlib.sha256(data).hexdigest()


def _json(data, limit):
    try:
        result = json.dumps(data, sort_keys=True, separators=(',', ':'), ensure_ascii=True, allow_nan=False).encode('utf-8')
    except (TypeError, ValueError, RecursionError) as error:
        raise ValueError('Geometry intent: invalid JSON data') from error
    _require(len(result) <= limit, 'JSON byte limit exceeded')
    return result


def _pairs(pairs):
    result = {}
    for key, value in pairs:
        _require(key not in result, 'duplicate JSON key')
        result[key] = value
    return result


def _parse(data, limit):
    _require(type(data) is bytes and len(data) <= limit, 'artifact byte limit exceeded')
    try:
        result = json.loads(data, object_pairs_hook=_pairs,
                            parse_constant=lambda _: (_ for _ in ()).throw(ValueError('nonfinite JSON')))
        _require(_json(result, limit) == data, 'noncanonical JSON')
        return result
    except (UnicodeError, RecursionError, json.JSONDecodeError) as error:
        raise ValueError('Geometry intent: corrupt JSON') from error


def source_reference(source, *, bytes_sha256=None, primitive_id='ordered-mesh', local_to_document=None, meters_per_unit=None):
    """Bind the exact loaded ordered mesh, not indices from a re-exported GLB.

    The caller supplies independently verified original-byte identity/calibration.
    A merged GLB is one explicit ordered primitive; original GLB primitive IDs are
    not inferred. Transform/calibration are mandatory parts of source comparison.
    """
    from .analysis_v3 import geometry_hash
    points, faces = np.asarray(source.vertices), np.asarray(source.faces)
    _require(points.ndim == 2 and points.shape[1] == 3 and 3 <= len(points) <= 300000
             and np.isfinite(points).all() and np.abs(points).max() <= 1e10, 'invalid source vertices')
    _require(faces.ndim == 2 and faces.shape[1] == 3 and 1 <= len(faces) <= 500000
             and np.issubdtype(faces.dtype, np.integer) and faces.min() >= 0 and faces.max() < len(points), 'invalid source faces')
    result = dict(geometry_sha256=geometry_hash(points, faces), bytes_sha256=bytes_sha256,
                  vertices=len(points), faces=len(faces), primitive_id=primitive_id,
                  frame='ordered-source-local', local_to_document=list(np.eye(4).ravel()) if local_to_document is None else local_to_document,
                  units=dict(kind='model' if meters_per_unit is None else 'calibrated', meters_per_unit=meters_per_unit))
    # Roundtrip returns independent built-in JSON values, never live arrays.
    result = json.loads(_json(result, MAX_GRAPH_BYTES))
    _source_fields(result)
    return result


def _source_fields(value):
    _keys(value, 'geometry_sha256 bytes_sha256 vertices faces primitive_id frame local_to_document units')
    _hash(value['geometry_sha256'])
    if value['bytes_sha256'] is not None:
        _hash(value['bytes_sha256'])
    _integer(value['vertices'], 3, 300000); _integer(value['faces'], 1, 500000)
    _identifier(value['primitive_id'])
    _require(value['frame'] == 'ordered-source-local', 'unsupported source frame')
    _vector(value['local_to_document'], 16)
    transform = np.asarray(value['local_to_document']).reshape(4, 4)
    _require(np.array_equal(transform[3], [0, 0, 0, 1]), 'transform must be affine')
    try:
        _require(np.isfinite(np.linalg.inv(transform)).all(), 'invalid inverse transform')
    except np.linalg.LinAlgError as error:
        raise ValueError('Geometry intent: singular source transform') from error
    _keys(value['units'], 'kind meters_per_unit')
    if value['units']['kind'] == 'model':
        _require(value['units']['meters_per_unit'] is None, 'model units cannot imply calibration')
    else:
        _require(value['units']['kind'] == 'calibrated', 'unsupported source units')
        _number(value['units']['meters_per_unit'], 1e-12, 1e6)


@dataclass
class IntentBundle:
    graph: dict
    artifacts: dict  # SHA256 -> canonical JSON bytes, without filesystem paths


def _ids(values, maximum):
    _require(type(values) is list and len(values) <= maximum, 'invalid support size')
    previous = -1
    for value in values:
        _integer(value, 0, maximum - 1)
        _require(value > previous, 'support IDs must be unique and sorted')
        previous = value


def validate(bundle, source, expected_source):
    try:
        return _validate(bundle, source, expected_source)
    except (KeyError, TypeError, IndexError, AttributeError, OverflowError) as error:
        raise ValueError('Geometry intent: malformed graph/reference') from error


def _validate(bundle, source, expected_source):
    """Validate every artifact/reference against independently bound source arrays.

    Returns the graph, without modifying it. No source is loaded from the graph,
    and no graph transform or byte identity is trusted as the expected identity.
    """
    graph, artifacts = bundle.graph, bundle.artifacts
    _json(graph, MAX_GRAPH_BYTES)
    _keys(graph, 'schema version id revision source analysis artifacts regions features relationships constraints decisions')
    _require(graph['schema'] == SCHEMA and type(graph['version']) is int and graph['version'] == VERSION, 'unsupported schema/version')
    _identifier(graph['id']); _integer(graph['revision'], 1, 2**31 - 1)
    _source_fields(graph['source']); _source_fields(expected_source)
    actual = source_reference(source, bytes_sha256=expected_source['bytes_sha256'], primitive_id=expected_source['primitive_id'],
                              local_to_document=expected_source['local_to_document'], meters_per_unit=expected_source['units']['meters_per_unit'])
    _require(graph['source'] == expected_source == actual, 'stale source identity, frame or calibration')
    points, faces = np.asarray(source.vertices), np.asarray(source.faces)
    _require(type(artifacts) is dict and len(artifacts) <= 512, 'artifact count limit')
    _require(type(graph['artifacts']) is list and len(graph['artifacts']) == len(artifacts), 'artifact manifest mismatch')
    parsed, kinds, total, entries = {}, {}, 0, 0
    for item in graph['artifacts']:
        _keys(item, 'sha256 path bytes kind')
        sha = item['sha256']; _hash(sha)
        _require(sha not in parsed and sha in artifacts and item['path'] == f'artifacts/{sha}.json', 'unsafe/duplicate artifact reference')
        _integer(item['bytes'], 1, MAX_ARTIFACT_BYTES)
        data = artifacts[sha]; _require(type(data) is bytes and len(data) == item['bytes'] and _digest(data) == sha, 'corrupt artifact hash/size')
        total += len(data); _require(total <= MAX_TOTAL_ARTIFACT_BYTES, 'total artifact byte limit')
        parsed[sha] = _parse(data, MAX_ARTIFACT_BYTES); kinds[sha] = item['kind']
        _require(item['kind'] in ('support', 'analysis-evidence'), 'unknown artifact kind')
        if item['kind'] == 'support':
            support = parsed[sha]; _keys(support, 'primitive_id vertices faces anchors')
            _require(support['primitive_id'] == expected_source['primitive_id'], 'wrong support primitive')
            _ids(support['vertices'], len(points)); _ids(support['faces'], len(faces))
            entries += len(support['vertices']) + len(support['faces'])
            _require(entries <= MAX_SUPPORT_ENTRIES, 'total support entry limit')
            if support['faces']:
                _require(np.isin(faces[support['faces']], support['vertices']).all(), 'face support outside vertex support')
            anchors = support['anchors']; _require(type(anchors) is list and len(anchors) <= 8192, 'anchor limit')
            for anchor in anchors:
                _keys(anchor, 'source_vertex source_face barycentric')
                _integer(anchor['source_face'], 0, len(faces) - 1); _vector(anchor['barycentric'], 3)
                bary = np.asarray(anchor['barycentric'])
                _require((bary >= 0).all() and (bary <= 1).all() and abs(bary.sum() - 1) <= 1e-12, 'invalid barycentric coordinates')
                if anchor['source_vertex'] is not None:
                    _integer(anchor['source_vertex'], 0, len(points) - 1)
                    matches = faces[anchor['source_face']] == anchor['source_vertex']
                    _require(matches.sum() == 1 and np.array_equal(bary, matches.astype(float)), 'anchor vertex/face mismatch')
    _require(set(parsed) == set(artifacts), 'unmanifested artifact')
    used = set()
    def artifact(sha, kind):
        _require(type(sha) is str and kinds.get(sha) == kind, 'missing/wrong artifact type')
        used.add(sha); return parsed[sha]
    analysis = graph['analysis']; _keys(analysis, 'service version config config_sha256 evidence anchors')
    _require(analysis['service'] == 'genie.surfaces.analysis_v3' and type(analysis['version']) is int and analysis['version'] == 1, 'unsupported analysis service')
    _hash(analysis['config_sha256'])
    _require(_digest(_json(analysis['config'], MAX_GRAPH_BYTES)) == analysis['config_sha256'], 'analysis config hash mismatch')
    evidence = artifact(analysis['evidence'], 'analysis-evidence')
    _require(type(evidence) is dict and evidence.get('stage') == 'recognition-only' and evidence.get('policy') == 'preserve'
             and evidence.get('accepted') is False and type(evidence.get('version')) is int and evidence['version'] == 1, 'unsupported analysis evidence')
    _require(evidence.get('source', {}).get('geometry_sha256') == expected_source['geometry_sha256']
             and evidence['source'].get('bytes_sha256') == expected_source['bytes_sha256']
             and evidence['source'].get('vertices') == len(points) and evidence['source'].get('faces') == len(faces)
             and evidence.get('config') == analysis['config'], 'stale analysis evidence/config')
    from .analysis_v3 import AnalysisConfig
    config = AnalysisConfig(**analysis['config']); config.validate()
    _require(len(points) <= config.maximum_vertices and len(faces) <= config.maximum_faces, 'source exceeds analysis format limits')
    artifact(analysis['anchors'], 'support')
    collections = ('regions', 'features', 'relationships', 'constraints', 'decisions')
    registry = {}
    for collection in collections:
        _require(type(graph[collection]) is list and len(graph[collection]) <= 4096, 'graph record limit')
        for record in graph[collection]:
            _require(type(record) is dict, 'invalid graph record'); _identifier(record.get('id'))
            _require(record['id'] not in registry, 'duplicate graph ID'); registry[record['id']] = collection
    regions = {r['id']: r for r in graph['regions']}; features = {f['id']: f for f in graph['features']}
    _require(bool(regions), 'graph requires regions')
    def refs(values, collection):
        _require(type(values) is list and len(values) <= 4096 and len(set(values)) == len(values), 'invalid ID references')
        _require(all(type(v) is str and registry.get(v) == collection for v in values), 'dangling/wrong ID reference')
    supports = {}
    for region in graph['regions']:
        _keys(region, 'id support boundary_loops boundary_status neighbors candidate_features policy strategy extent')
        supports[region['id']] = support = artifact(region['support'], 'support')
        _require(len(support['vertices']) > 0, 'empty region')
        _require(region['policy'] == 'preserve' and region['strategy'] == 'preserve-source', 'Stage2 cannot authorize correction')
        _require(region['boundary_status'] in ('unknown', 'source-edges'), 'invalid boundary status')
        refs(region['neighbors'], 'regions'); refs(region['candidate_features'], 'features')
        _require(region['id'] not in region['neighbors'], 'self neighbor')
        extent = region['extent']; _keys(extent, 'minimum maximum')
        _vector(extent['minimum'], 3); _vector(extent['maximum'], 3)
        selected = points[support['vertices']]
        _require(np.array_equal(selected.min(axis=0), extent['minimum']) and np.array_equal(selected.max(axis=0), extent['maximum']), 'region extent/source mismatch')
        loops = region['boundary_loops']; _require(type(loops) is list and len(loops) <= 4096, 'boundary limit')
        _require(not loops or region['boundary_status'] == 'source-edges', 'unknown region cannot claim boundary')
        for loop in loops:
            _require(type(loop) is list and 4 <= len(loop) <= len(points) + 1 and loop[0] == loop[-1], 'invalid boundary loop')
            _ids(sorted(set(loop)), len(points))
            _require(set(loop).issubset(support['vertices']) and len(set(loop[:-1])) == len(loop) - 1, 'invalid loop support')
            # Exact source edges, not a nearest-point curve over another sheet.
            selected_faces = faces[support['faces']]
            edges = np.sort(np.vstack((selected_faces[:, [0, 1]], selected_faces[:, [1, 2]], selected_faces[:, [2, 0]])), axis=1)
            edges, counts = np.unique(edges, axis=0, return_counts=True)
            boundary = {tuple(edge) for edge in edges[counts == 1].tolist()}
            _require(all(tuple(sorted(pair)) in boundary for pair in zip(loop, loop[1:])), 'loop leaves support boundary edges')
    for region in graph['regions']:
        _require(all(region['id'] in regions[n]['neighbors'] for n in region['neighbors']), 'asymmetric neighbors')
        _require(all(features[f].get('region') == region['id'] for f in region['candidate_features']), 'candidate feature/region mismatch')
    _require('region-source' in supports and supports['region-source']['vertices'] == list(range(len(points)))
             and supports['region-source']['faces'] == list(range(len(faces))), 'complete source region required')
    unknown = evidence.get('unknown_vertices'); _ids(unknown, len(points))
    if unknown:
        _require('region-unknown' in supports and supports['region-unknown']['vertices'] == unknown, 'unknown evidence must remain preserved')
    for feature in graph['features']:
        _keys(feature, 'id kind parameters support region evidence uncertainty parents')
        _require(feature['region'] in regions and feature['id'] in regions[feature['region']]['candidate_features'], 'feature/region mismatch')
        support = artifact(feature['support'], 'support')
        _require(feature['support'] == regions[feature['region']]['support'], 'feature support mismatch')
        _require(bool(support['vertices']), 'empty feature support')
        refs(feature['parents'], 'features'); _require(feature['id'] not in feature['parents'], 'self feature parent')
        parameters = feature['parameters']; kind = feature['kind']
        if kind == 'plane':
            _keys(parameters, 'normal offset'); _vector(parameters['normal'], 3); _number(parameters['offset'])
            axis = parameters['normal']; _require(not feature['parents'], 'plane parents unsupported')
        elif kind == 'cylinder':
            _keys(parameters, 'center axis radius low high angular_coverage_degrees')
            _vector(parameters['center'], 3); axis = parameters['axis']; _vector(axis, 3)
            for key in ('low', 'high'): _number(parameters[key])
            _require(parameters['low'] < parameters['high'], 'invalid cylinder domain')
            _number(parameters['radius'], 1e-12); _number(parameters['angular_coverage_degrees'], 0, 360)
            _require(not feature['parents'], 'cylinder parents unsupported')
        else:
            _require(kind == 'derived-circle', 'unsupported feature kind')
            _keys(parameters, 'center normal radius'); _vector(parameters['center'], 3)
            axis = parameters['normal']; _vector(axis, 3); _number(parameters['radius'], 1e-12)
            _require(len(feature['parents']) == 2 and {features[p]['kind'] for p in feature['parents']} == {'plane', 'cylinder'}, 'invalid derived-circle parents')
        _require(abs(np.linalg.norm(axis) - 1) <= 1e-6, 'feature direction must be unit length')
        _require(type(feature['evidence']) is dict and type(feature['uncertainty']) is dict
                 and feature['uncertainty'].get('calibrated_probability', 'missing') is None, 'uncalibrated evidence required')
        _text(feature['evidence'].get('detector')); _text(feature['uncertainty'].get('qualification'))
    for relation in graph['relationships']:
        _keys(relation, 'id kind endpoints status residual units shared_source_vertices evidence')
        _require(relation['kind'] in ('derived-from', 'support-overlap') and relation['status'] == 'inferred', 'unsupported relationship')
        refs(relation['endpoints'], 'features'); _require(len(relation['endpoints']) == 2, 'relationship endpoints')
        _require(relation['units'] == 'source-local' and relation['residual'] is None
                 and type(relation['shared_source_vertices']) is int and relation['shared_source_vertices'] >= 0, 'relationship evidence units')
        artifact(relation['evidence'], 'analysis-evidence')
        a, b = [features[x] for x in relation['endpoints']]
        overlap = len(np.intersect1d(artifact(a['support'], 'support')['vertices'], artifact(b['support'], 'support')['vertices']))
        _require(relation['shared_source_vertices'] == overlap, 'relationship measurement mismatch')
        if relation['kind'] == 'derived-from':
            _require(b['id'] in a['parents'], 'invalid derivation relationship')
    locked, fixed = set(), {}
    for constraint in graph['constraints']:
        _keys(constraint, 'id kind target hard priority author residual units tolerance vertex position')
        _require(constraint['target'] in regions and type(constraint['hard']) is bool, 'invalid constraint target/hardness')
        _integer(constraint['priority'], 0, 1000); _text(constraint['author'])
        _keys(constraint['tolerance'], 'value provenance')
        _integer(constraint['tolerance']['value'], 0, 0)
        _require(constraint['units'] == 'source-local' and constraint['tolerance']['provenance'] == 'exact-source-index', 'unsupported constraint tolerance')
        ids = supports[constraint['target']]['vertices']
        if constraint['kind'] == 'preserve-source':
            _require(constraint['residual'] == 'position-minus-source' and constraint['vertex'] is None and constraint['position'] is None, 'invalid preservation constraint')
            if constraint['hard']: locked.update(ids)
        else:
            _require(constraint['kind'] == 'fixed-position' and constraint['residual'] == 'position-minus-target', 'unsupported constraint')
            vertex = constraint['vertex']; _integer(vertex, 0, len(points) - 1); _vector(constraint['position'], 3)
            _require(vertex in ids, 'constraint vertex outside target')
            if constraint['hard']:
                position = constraint['position']
                _require(vertex not in fixed or fixed[vertex] == position, 'conflicting hard position constraints')
                fixed[vertex] = position
    for vertex in locked & fixed.keys():
        _require(np.array_equal(points[vertex], fixed[vertex]), 'hard protection/position conflict')
    risk = evidence.get('protected_vertices'); _ids(risk, len(points))
    _require(set(risk).issubset(locked), 'analysis protection cannot be dropped')
    decisions = set()
    for decision in graph['decisions']:
        _keys(decision, 'id region choice reasons chosen_feature permitted_movement validation_profile output_artifact graph_revision source_sha256')
        region = decision['region']; _require(region in regions and region not in decisions, 'missing/duplicate decision target'); decisions.add(region)
        _require(decision['choice'] in ('preserve', 'reject') and type(decision['permitted_movement']) in (int, float)
                 and decision['permitted_movement'] == 0 and decision['validation_profile'] is None and decision['output_artifact'] is None, 'Stage2 cannot authorize movement/output')
        _require(type(decision['reasons']) is list and 1 <= len(decision['reasons']) <= 32, 'decision reasons required')
        for reason in decision['reasons']: _text(reason)
        _require(decision['chosen_feature'] is None or decision['chosen_feature'] in regions[region]['candidate_features'], 'invalid chosen feature')
        _require(type(decision['graph_revision']) is int and decision['graph_revision'] == graph['revision']
                 and decision['source_sha256'] == expected_source['geometry_sha256'], 'stale decision revision/source')
    _require(decisions == set(regions), 'every region needs a decision')
    _require(used == set(artifacts), 'unreferenced artifacts')
    return graph


def from_analysis(report, source, expected_source):
    """Convert Stage1 evidence to a deterministic preserve-only GIG bundle."""
    try:
        return _from_analysis(report, source, expected_source)
    except (KeyError, TypeError, IndexError, AttributeError, OverflowError) as error:
        raise ValueError('Geometry intent: malformed analysis input') from error


def _from_analysis(report, source, expected_source):
    """Convert Stage1 evidence to a deterministic preserve-only GIG bundle."""
    report = json.loads(_json(report, MAX_ARTIFACT_BYTES))
    expected_source = json.loads(_json(expected_source, MAX_GRAPH_BYTES))
    _require(report.get('source', {}).get('geometry_sha256') == expected_source['geometry_sha256'], 'stale analysis source')
    artifacts, manifest = {}, {}
    def add(value, kind):
        data = _json(value, MAX_ARTIFACT_BYTES); sha = _digest(data)
        artifacts[sha] = data
        manifest[sha] = dict(sha256=sha, path=f'artifacts/{sha}.json', bytes=len(data), kind=kind)
        return sha
    def support(vertices, faces=(), anchors=()):
        return add(dict(primitive_id=expected_source['primitive_id'], vertices=list(vertices), faces=list(faces), anchors=list(anchors)), 'support')
    config = report['config']; evidence = add(report, 'analysis-evidence')
    graph = dict(schema=SCHEMA, version=VERSION,
                 id='gig-' + _digest(_json(dict(source=expected_source, config=config), MAX_GRAPH_BYTES))[:32], revision=1,
                 source=expected_source, analysis=dict(service='genie.surfaces.analysis_v3', version=1, config=config,
                 config_sha256=_digest(_json(config, MAX_GRAPH_BYTES)), evidence=evidence,
                 anchors=support([], anchors=report['multiscale']['source_anchors'])),
                 artifacts=[], regions=[], features=[], relationships=[], constraints=[], decisions=[])
    points = np.asarray(source.vertices)
    def region(identifier, vertices, faces=(), feature=None):
        vertices = list(vertices)
        if not vertices: return None
        record = dict(id=identifier, support=support(vertices, faces), boundary_loops=[], boundary_status='unknown', neighbors=[],
                      candidate_features=[] if feature is None else [feature], policy='preserve', strategy='preserve-source',
                      extent=dict(minimum=points[vertices].min(axis=0).tolist(), maximum=points[vertices].max(axis=0).tolist()))
        graph['regions'].append(record)
        graph['decisions'].append(dict(id='decision-' + identifier, region=identifier, choice='preserve', reasons=['Analysis evidence does not authorize correction.'],
            chosen_feature=None, permitted_movement=0, validation_profile=None, output_artifact=None, graph_revision=1, source_sha256=expected_source['geometry_sha256']))
        return record
    region('region-source', range(len(points)), range(len(source.faces)))
    region('region-unknown', report['unknown_vertices'])
    protected = region('region-protected', report['protected_vertices'])
    if protected:
        graph['constraints'].append(dict(id='constraint-protection', kind='preserve-source', target=protected['id'], hard=True, priority=1000,
            author='analysis-risk-preservation', residual='position-minus-source', units='source-local', tolerance=dict(value=0, provenance='exact-source-index'), vertex=None, position=None))
    for value in [*report['features'], *report['curves']]:
        kind = value['kind']; identifier = value['id']
        fields = {'plane': 'normal offset', 'cylinder': 'center axis radius low high angular_coverage_degrees', 'derived-circle': 'center normal radius'}
        _require(kind in fields, 'unsupported analysis feature')
        r = region('region-' + identifier, value['source_vertices'], value.get('source_faces', []), identifier)
        _require(r is not None, 'empty analysis feature')
        graph['features'].append(dict(id=identifier, kind=kind, parameters={k: value[k] for k in fields[kind].split()}, support=r['support'], region=r['id'],
            evidence=value.get('evidence', dict(detector='derived-plane-cylinder-intersection', scale='source-local')),
            uncertainty=value.get('uncertainty', dict(calibrated_probability=None, qualification='Derived guide, not observed design intent.')),
            parents=value.get('parents', [])))
    for i, a in enumerate(graph['features']):
        av = json.loads(artifacts[a['support']])['vertices']
        for b in graph['features'][:i]:
            overlap = len(np.intersect1d(av, json.loads(artifacts[b['support']])['vertices']))
            if overlap:
                graph['relationships'].append(dict(id=f'overlap-{a["id"]}-{b["id"]}', kind='support-overlap', endpoints=[a['id'], b['id']], status='inferred', residual=None, units='source-local', shared_source_vertices=overlap, evidence=evidence))
        for parent in a['parents']:
            b = next(f for f in graph['features'] if f['id'] == parent)
            overlap = len(np.intersect1d(av, json.loads(artifacts[b['support']])['vertices']))
            graph['relationships'].append(dict(id=f'derived-{a["id"]}-{parent}', kind='derived-from', endpoints=[a['id'], parent], status='inferred', residual=None, units='source-local', shared_source_vertices=overlap, evidence=evidence))
    graph['artifacts'] = [manifest[key] for key in sorted(manifest)]
    bundle = IntentBundle(graph, artifacts); validate(bundle, source, expected_source)
    return bundle


def _read(path, limit):
    _require(not path.is_symlink() and path.is_file(), 'missing/symlink artifact')
    with path.open('rb') as handle:
        data = handle.read(limit + 1)
    _require(len(data) <= limit, 'file byte limit exceeded')
    return data


def load(path, source, expected_source):
    """Reopen graph plus only its confined, hashed manifest artifacts."""
    path = Path(path)
    graph = _parse(_read(path, MAX_GRAPH_BYTES), MAX_GRAPH_BYTES)
    _require(type(graph) is dict and type(graph.get('artifacts')) is list and len(graph['artifacts']) <= 512, 'invalid manifest')
    artifacts = {}; total = 0
    directory = path.parent / 'artifacts'
    _require(not directory.is_symlink(), 'symlink artifact directory')
    for item in graph['artifacts']:
        _keys(item, 'sha256 path bytes kind'); sha = item['sha256']; _hash(sha)
        _require(item['path'] == f'artifacts/{sha}.json' and sha not in artifacts, 'unsafe/duplicate artifact path')
        _integer(item['bytes'], 1, MAX_ARTIFACT_BYTES)
        total += item['bytes']; _require(total <= MAX_TOTAL_ARTIFACT_BYTES, 'total artifact byte limit')
        artifacts[sha] = _read(directory / f'{sha}.json', item['bytes'])
    bundle = IntentBundle(graph, artifacts); validate(bundle, source, expected_source)
    return bundle


def _atomic(path, data):
    """Commit point is replace; failure leaves old file and removes own temp."""
    descriptor, temporary = tempfile.mkstemp(prefix='.intent-', suffix='.tmp', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'wb') as handle:
            handle.write(data); handle.flush(); os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary): os.unlink(temporary)


def save(path, bundle, source, expected_source, *, expected_revision=None, check_cancel=lambda: None):
    """Atomic graph commit after immutable supports; single-writer revision check.

    Same-revision writes must be byte-identical. Changed graph revisions advance
    exactly once with the same graph/source identity. Caller owns serialization;
    this filesystem API does not claim cross-process locking.
    """
    check_cancel(); validate(bundle, source, expected_source); check_cancel()
    path = Path(path); path.parent.mkdir(parents=True, exist_ok=True)
    _require(not path.is_symlink(), 'symlink graph target')
    data = _json(bundle.graph, MAX_GRAPH_BYTES)
    if path.exists():
        current = load(path, source, expected_source).graph
        _require(type(expected_revision) is int and expected_revision == current['revision'], 'stale write revision')
        same = data == _json(current, MAX_GRAPH_BYTES)
        _require(current['id'] == bundle.graph['id'] and (same or bundle.graph['revision'] == current['revision'] + 1), 'invalid revision/graph replacement')
    else:
        _require(expected_revision is None and bundle.graph['revision'] == 1, 'new graph requires revision1')
    directory = path.parent / 'artifacts'
    _require(not directory.is_symlink(), 'symlink artifact directory'); directory.mkdir(exist_ok=True)
    for sha, content in bundle.artifacts.items():
        check_cancel(); target = directory / f'{sha}.json'
        if target.exists() or target.is_symlink():
            _require(_read(target, MAX_ARTIFACT_BYTES) == content, 'existing immutable artifact mismatch')
        else:
            _atomic(target, content)
    check_cancel(); _atomic(path, data)
    return path
