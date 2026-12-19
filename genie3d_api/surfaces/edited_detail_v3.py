"""Bounded native cage edits with corotational detail and scoped parent replay.

A Session verifies one immutable Stage5h parent once. Subsequent proposals bind
that exact source/graph/parent/evaluator and readonly native data. There is no
global cache, RAM admission, automatic edit damping, or application activation.
"""
from copy import deepcopy
import hashlib
from pathlib import Path
import shutil
import struct

import numpy as np
import trimesh

from . import atlas_v3 as atlas, detail_atlas_v3 as parent_api, intent, organic_v3
from . import prior_regularized_v3 as prior, regularized_atlas_v3 as segment, subdivision
from .analysis_v3 import geometry_hash
from .autocorrect import digest

SCHEMA = 'genie.bounded-edited-source-detail'
MAX_BYTES = atlas.MAX_BYTES  # Durable format constraint, never a RAM floor.
NATIVE = subdivision.ROOT/'output/experiments/surface-rebuild-build/Release/genie-subdivision.exe'


def file_hash(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024*1024), b''):
            value.update(block)
    return value.hexdigest()


def validate_profile(p):
    intent._keys(p, 'schema version id transport operations parent_revision revision maximum_control_displacement_extent_fraction maximum_rotation_radians maximum_tangent_stretch_deviation maximum_frame_rotation_radians minimum_rest_area_extent_squared_fraction minimum_tangent_sine minimum_visible_edit_extent_fraction registered_translation_extent_fraction registered_handle_extent_fraction registered_rotation_radians segment_policy scope')
    intent._require(p['schema'] == 'genie.bounded-detail-edit-profile' and type(p['version']) is int and p['version'] == 1, 'unsupported bounded edit profile')
    intent._identifier(p['id']); intent._text(p['scope'])
    intent._require(p['transport'] == 'native-corotational-source-detail-parent-anchor' and p['segment_policy'] == 'require-full-edit-no-damping', 'unsupported detail edit transport')
    intent._require(p['operations'] == ['identity', 'translate', 'rotate', 'handle'] and type(p['parent_revision']) is int and p['parent_revision'] == 0 and type(p['revision']) is int and p['revision'] == 1, 'unsupported bounded edit revisions/operations')
    expected = dict(maximum_control_displacement_extent_fraction=.0005, maximum_rotation_radians=.0001,
                    maximum_tangent_stretch_deviation=.01, maximum_frame_rotation_radians=.01,
                    minimum_rest_area_extent_squared_fraction=1e-12, minimum_tangent_sine=.0001,
                    minimum_visible_edit_extent_fraction=1e-8, registered_translation_extent_fraction=.0001,
                    registered_handle_extent_fraction=.00005, registered_rotation_radians=.0001)
    intent._require(all(type(p[k]) in (int, float) and p[k] == v for k, v in expected.items()), 'undeclared bounded edit domain')


def native_data(path, controls, samples):
    """Read actual C++ samples/derivatives; the format has fixed index limits."""
    with Path(path).open('rb') as stream:
        intent._require(stream.read(8) == b'GNSUBD2\0', 'invalid edit native header')
        header = stream.read(16); intent._require(len(header) == 16, 'truncated edit native header')
        nv, ns, nnz, level = struct.unpack('<4I', header)
        intent._require(nv == controls and ns == samples and level == 4 and nv <= subdivision.MAX_POINTS and ns <= subdivision.MAX_SAMPLES and nnz <= 8000000, 'invalid edit native dimensions')
        stream.seek((ns+1)*4+nnz*4+nnz*8*3, 1)
        arrays = []
        for _ in range(3):
            a = np.fromfile(stream, '<f8', ns*3)
            intent._require(len(a) == ns*3 and np.isfinite(a).all(), 'truncated/nonfinite edit native samples')
            a = a.reshape(ns, 3); a.setflags(write=False); arrays.append(a)
        intent._require(not stream.read(1), 'extra edit native data')
    return dict(positions=arrays[0], du=arrays[1], dv=arrays[2])


def _data_hash(data):
    return prior.array_hash(np.column_stack([data[k] for k in ('positions', 'du', 'dv')]))


def frames(rest, edited, extent, profile):
    """Rotation of right-handed u/normal frames; tangent strain stays bounded."""
    bases = []; grams = []; minimum = None
    for data in (rest, edited):
        u, v = data['du'], data['dv']; lu = np.linalg.norm(u, axis=1); lv = np.linalg.norm(v, axis=1)
        normal = np.cross(u, v); area = np.linalg.norm(normal, axis=1)
        intent._require(np.isfinite(area).all() and (area > extent**2*profile['minimum_rest_area_extent_squared_fraction']).all(), 'degenerate native edit tangent area')
        sine = area/(lu*lv)
        intent._require(np.isfinite(sine).all() and (sine >= profile['minimum_tangent_sine']).all(), 'ill-conditioned native edit tangent frame')
        eu = u/lu[:, None]; en = normal/area[:, None]; ev = np.cross(en, eu)
        bases.append(np.stack([eu, ev, en], axis=2))
        j = np.stack([u, v], axis=2); grams.append(np.swapaxes(j, 1, 2)@j)
        value = float(area.min()/extent**2); minimum = value if minimum is None else min(minimum, value)
    whitening = np.linalg.inv(np.linalg.cholesky(grams[0]))
    values = np.linalg.eigvalsh(whitening@grams[1]@np.swapaxes(whitening, 1, 2))
    intent._require((values > 0).all(), 'singular native edit deformation')
    strain = float(np.max(abs(np.sqrt(values)-1)))
    transform = bases[1]@np.swapaxes(bases[0], 1, 2)
    angle = float(np.arccos(np.clip((np.trace(transform, axis1=1, axis2=2)-1)*.5, -1., 1.)).max())
    intent._require(strain <= profile['maximum_tangent_stretch_deviation'] and angle <= profile['maximum_frame_rotation_radians'], 'native edit frame/strain domain exceeded')
    return transform, dict(maximum_tangent_stretch_deviation=strain, maximum_frame_rotation_radians=angle, minimum_area_extent_squared_fraction=minimum)


def rotation(axis, angle):
    a = np.asarray(axis, float)
    intent._vector(axis, 3); intent._require(abs(np.linalg.norm(a)-1) <= 1e-12, 'edit rotation axis must be unit length')
    x, y, z = a; skew = np.array([[0., -z, y], [z, 0., -x], [-y, x, 0.]])
    return np.eye(3)+np.sin(angle)*skew+(1-np.cos(angle))*(skew@skew)


def validate_operation(op, parent, profile):
    intent._require(type(op) is dict and op.get('kind') in profile['operations'], 'unsupported cage edit operation')
    if op['kind'] == 'identity':
        intent._keys(op, 'kind')
    elif op['kind'] == 'translate':
        intent._keys(op, 'kind vector'); intent._vector(op['vector'], 3)
    elif op['kind'] == 'rotate':
        intent._keys(op, 'kind axis angle pivot'); intent._vector(op['pivot'], 3)
        intent._number(op['angle'], -profile['maximum_rotation_radians'], profile['maximum_rotation_radians']); rotation(op['axis'], op['angle'])
    else:
        intent._keys(op, 'kind chart_id control_index vector'); intent._vector(op['vector'], 3)
        patch = next((p for p in parent['rest']['patches'] if p['id'] == op['chart_id']), None)
        intent._require(patch is not None, 'unknown handle chart')
        intent._integer(op['control_index'], 0, len(patch['surface']['points'])-1)


def edited_cage(patch, op, extent, profile):
    doc = deepcopy(patch['surface']); points = np.asarray(doc['points'], float); edited = points.copy()
    if op['kind'] == 'translate':
        edited += op['vector']
    elif op['kind'] == 'rotate':
        r = rotation(op['axis'], op['angle']); pivot = np.asarray(op['pivot'])
        edited = (points-pivot)@r.T+pivot
    elif op['kind'] == 'handle' and patch['id'] == op['chart_id']:
        edited[op['control_index']] += op['vector']
    maximum = float(np.linalg.norm(edited-points, axis=1).max()/extent)
    intent._require(np.isfinite(edited).all() and maximum <= profile['maximum_control_displacement_extent_fraction'], 'cage edit control displacement exceeded')
    changed = not np.array_equal(edited, points)
    if changed:
        doc['points'] = edited.tolist(); doc['revision'] += 1
    subdivision.validate(doc)
    return doc, maximum, changed


def anchored_limits(source, parent_mesh, points, layout, fields, profile):
    extent = float(max(source.extents)); edges = source.edges_unique
    peak = np.zeros(len(source.vertices)); owner = np.full(len(source.vertices), -1, int)
    for k, (_, members, weight, _) in enumerate(fields):
        better = weight > peak[members]; owner[members[better]] = k; peak[members[better]] = weight[better]
    seam = edges[(owner[edges[:, 0]] != owner[edges[:, 1]]) & (layout['weights'][edges].max(axis=1) > 0)]
    source32 = source.vertices.astype(np.float32).astype(float); points32 = points.astype(np.float32).astype(float)
    moves = []; jumps = []
    for a, b in ((points, source.vertices), (points32, source32)):
        d = a-b; moves.append(float(np.linalg.norm(d, axis=1).max()))
        jumps.append(float(np.linalg.norm(d[seam[:, 0]]-d[seam[:, 1]], axis=1).max()) if len(seam) else 0.)
    locked = layout['weights'] == 0
    exact = bool(np.array_equal(points[locked], source.vertices[locked]) and np.array_equal(points32[locked], source32[locked]))
    visible = float(np.linalg.norm(points32-parent_mesh.vertices.astype(np.float32).astype(float), axis=1).max()/extent)
    passed = bool(np.isfinite(points).all() and exact and max(moves) <= extent*profile['maximum_movement_extent_fraction'] and max(jumps) <= extent*profile['maximum_seam_edge_delta_extent_fraction'])
    return dict(passed=passed, maximum_movement=moves[0], maximum_movement_float32=moves[1], maximum_seam_edge_delta=jumps[0], maximum_seam_edge_delta_float32=jumps[1], source_locked_exact=exact, visible_edit_extent_fraction=visible)


class Session:
    """One writer; parent/source/evaluator-bound cache with explicit close."""
    def __init__(self, parent, source, bundle, binding, profile, output_dir, *, check_cancel=lambda: None):
        validate_profile(profile)
        self.closed = False; self._source = source; self._bundle = bundle; self._binding = binding
        self._parent = deepcopy(parent); self._profile = deepcopy(profile); self._charts = {}; self._audits = None
        self.root = Path(output_dir); self.root.mkdir(parents=True, exist_ok=False)
        self.parent_sha256 = digest(parent); self._source_sha = geometry_hash(source.vertices, source.faces)
        self._graph_sha = digest(bundle.graph); self._binding_sha = digest(binding); self._profile_sha = digest(profile)
        self._native_sha = file_hash(NATIVE)
        try:
            self._base_mesh, self.parent_replay = parent_api.restore(self._parent, source, bundle, binding, self.root/'parent-replay', check_cancel=check_cancel)
            self._layout, self._ids = parent_api.base._permissions(source, bundle, binding, parent['rest']['annotation'], parent['rest']['permission_profile'], check_cancel)
            for p in sorted(self._parent['rest']['patches'], key=lambda p: p['id']):
                check_cancel(); members = np.asarray(p['mapping']['vertex_ids'], int)
                path = self.root/'parent-replay/rest'/p['id']/'native/basis.bin'
                data = native_data(path, len(p['surface']['points']), len(members))
                intent._require(prior.array_hash(data['positions']) == p['native_samples_sha256'], 'cached native parent samples mismatch')
                self._charts[p['id']] = dict(patch=p, members=members, data=data, data_sha=_data_hash(data), path=path, file_sha=file_hash(path))
            self._verify(check_cancel)
        except BaseException:
            self.close(); raise

    def __enter__(self):
        intent._require(not self.closed, 'edit Session is closed'); return self

    def __exit__(self, *_):
        self.close()

    def close(self):
        self.closed = True; self._charts.clear(); self._base_mesh = None; self._audits = None
        self._parent = None; self._source = None; self._bundle = None; self._binding = None; self._layout = None; self._ids = None

    @property
    def base_mesh(self):
        self._verify(lambda: None); return self._base_mesh.copy()

    def _verify(self, check_cancel):
        intent._require(not self.closed, 'edit Session is closed'); check_cancel()
        intent._require(geometry_hash(self._source.vertices, self._source.faces) == self._source_sha and digest(self._bundle.graph) == self._graph_sha and digest(self._binding) == self._binding_sha, 'stale edit Session source/graph/binding')
        intent._require(digest(self._parent) == self.parent_sha256 and digest(self._profile) == self._profile_sha and geometry_hash(self._base_mesh.vertices, self._base_mesh.faces) == self._parent['result_sha256'], 'stale edit Session parent/profile')
        intent._require(file_hash(NATIVE) == self._native_sha, 'stale edit Session native evaluator')
        for row in self._charts.values():
            intent._require(_data_hash(row['data']) == row['data_sha'] and file_hash(row['path']) == row['file_sha'], 'corrupt edit Session native cache')

    def _tokens(self, parent_sha, revision):
        intent._hash(parent_sha)
        intent._require(parent_sha == self.parent_sha256 and type(revision) is int and revision == 0, 'stale edit parent/revision token')

    def _evaluate(self, operation, root, check_cancel):
        self._verify(check_cancel); validate_operation(operation, self._parent, self._profile)
        source = self._source; extent = float(max(source.extents)); weights = self._layout['weights']
        total_fields = []; edit_fields = []; charts = []; any_changed = False
        for name, row in self._charts.items():
            check_cancel(); p = row['patch']; members = row['members']; rest = row['data']
            doc, maximum, changed = edited_cage(p, operation, extent, self._profile)
            folder = root/'charts'/name
            if changed:
                subdivision.build_basis(doc, p['mapping']['locations'], work_dir=folder, check_cancel=check_cancel)
                data = native_data(folder/'basis.bin', len(doc['points']), len(members))
                transform, domain = frames(rest, data, extent, self._profile)
                any_changed = True
            else:
                folder.mkdir(parents=True, exist_ok=False); shutil.copyfile(row['path'], folder/'basis.bin')
                data = rest; transform = np.broadcast_to(np.eye(3), (len(members), 3, 3))
                domain = dict(maximum_tangent_stretch_deviation=0., maximum_frame_rotation_radians=0., minimum_area_extent_squared_fraction=None)
            fine = np.zeros((len(members), 3)); positive = weights[members] > 0
            fine[positive] = (self._base_mesh.vertices[members[positive]]-source.vertices[members[positive]])/weights[members[positive], None]
            delta = np.zeros_like(fine)
            if changed:
                detail = source.vertices[members]-rest['positions']+fine
                delta = data['positions']-rest['positions']+np.einsum('nij,nj->ni', transform-np.eye(3), detail)
            local_weights = np.asarray(p['weights'])
            total_fields.append((name, members, local_weights, source.vertices[members]+fine+delta))
            edit_fields.append((name, members, local_weights, source.vertices[members]+delta))
            receipt = dict(rest_native_sha256=row['data_sha'], edited_native_sha256=_data_hash(data), transport_sha256=prior.array_hash(transform), maximum_control_displacement_extent_fraction=maximum, changed=changed, **domain)
            charts.append(dict(id=name, surface=doc, receipt=receipt))
        _, _, raw_report = segment.blend(source, self._layout, self._ids, total_fields, self._parent['rest']['profile'], self._parent['rest']['authoring_profile'], check_cancel=check_cancel)
        edit_mesh, _ = atlas._blend(source, self._layout, self._ids, edit_fields, self._parent['rest']['profile'])
        points = self._base_mesh.vertices.copy()
        if any_changed:
            points += edit_mesh.vertices-source.vertices
        actual = anchored_limits(source, self._base_mesh, points, self._layout, total_fields, self._parent['rest']['profile'])
        report = deepcopy(raw_report); report.update(actual); report['raw_total_passed'] = raw_report['passed']
        report.update(parent_anchor=True, parent_verified_once_per_session=True, host_ram_reserve_bytes=0, rest_exact=bool(np.array_equal(points, self._base_mesh.vertices)))
        intent._require(raw_report['passed'] and raw_report['segment_fraction'] == 1. and actual['passed'], 'bounded edit coverage/overlap/seam/movement failed or requires damping')
        intent._require(operation['kind'] == 'identity' or (any_changed and actual['visible_edit_extent_fraction'] >= self._profile['minimum_visible_edit_extent_fraction']), 'bounded cage edit has no representable mapped effect')
        self._verify(check_cancel)
        return charts, trimesh.Trimesh(points, source.faces.copy(), process=False), report

    def author(self, operation, output_dir, *, expected_parent_sha256, expected_revision, check_cancel=lambda: None):
        self._tokens(expected_parent_sha256, expected_revision)
        root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
        charts, result, report = self._evaluate(operation, root, check_cancel)
        value = dict(schema=SCHEMA, version=1, parent=deepcopy(self._parent), parent_sha256=self.parent_sha256, parent_revision=0, revision=1,
                     profile=deepcopy(self._profile), native_sha256=self._native_sha, operation=deepcopy(operation), charts=charts, result_sha256=geometry_hash(result.vertices, result.faces))
        intent._atomic(root/'attempt.json', intent._json(dict(accepted=False, representation=value, report=report), MAX_BYTES))
        return value, result, report

    def validate(self, value, *, expected_parent_sha256, expected_revision, check_cancel=lambda: None):
        self._verify(check_cancel); self._tokens(expected_parent_sha256, expected_revision)
        intent._json(value, MAX_BYTES)
        intent._keys(value, 'schema version parent parent_sha256 parent_revision revision profile native_sha256 operation charts result_sha256')
        intent._require(value['schema'] == SCHEMA and type(value['version']) is int and value['version'] == 1, 'unsupported bounded edited detail version')
        intent._require(value['parent_sha256'] == self.parent_sha256 and digest(value['parent']) == self.parent_sha256, 'stale bounded edit parent')
        intent._require(type(value['parent_revision']) is int and value['parent_revision'] == 0 and type(value['revision']) is int and value['revision'] == 1, 'stale bounded edit revision')
        intent._require(value['profile'] == self._profile and value['native_sha256'] == self._native_sha, 'stale bounded edit profile/evaluator')
        validate_operation(value['operation'], self._parent, self._profile); intent._hash(value['result_sha256'])
        intent._require(type(value['charts']) is list and len(value['charts']) == len(self._charts), 'incomplete bounded edit charts')
        ids = []
        for row in value['charts']:
            intent._keys(row, 'id surface receipt'); ids.append(row['id'])
            subdivision.validate(row['surface'])
            intent._require(type(row['receipt']) is dict, 'invalid bounded edit receipt')
        intent._require(len(set(ids)) == len(ids) and set(ids) == set(self._charts), 'unknown or duplicate bounded edit chart')

    def restore(self, value, output_dir, *, expected_parent_sha256, expected_revision, check_cancel=lambda: None):
        self.validate(value, expected_parent_sha256=expected_parent_sha256, expected_revision=expected_revision, check_cancel=check_cancel)
        root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
        charts, result, report = self._evaluate(value['operation'], root, check_cancel)
        intent._require(sorted(value['charts'], key=lambda r: r['id']) == charts, 'bounded edit cage/transport replay mismatch')
        intent._require(geometry_hash(result.vertices, result.faces) == value['result_sha256'], 'bounded edited detail result hash mismatch')
        return result, report

    def save(self, path, value, *, expected_parent_sha256, expected_revision, check_cancel=lambda: None):
        self.validate(value, expected_parent_sha256=expected_parent_sha256, expected_revision=expected_revision, check_cancel=check_cancel)
        path = Path(path); intent._require(not path.exists(), 'bounded edit output already exists'); check_cancel()
        intent._atomic(path, intent._json(value, MAX_BYTES))

    def load(self, path, *, expected_parent_sha256, expected_revision, check_cancel=lambda: None):
        path = Path(path); intent._require(path.stat().st_size <= MAX_BYTES, 'bounded edit exceeds format limit')
        value = intent._parse(path.read_bytes(), MAX_BYTES)
        self.validate(value, expected_parent_sha256=expected_parent_sha256, expected_revision=expected_revision, check_cancel=check_cancel)
        return value

    def source_audits(self, *, check_cancel=lambda: None):
        from .validity_v2 import audit_mesh
        self._verify(check_cancel)
        if self._audits is None:
            source32 = trimesh.Trimesh(self._source.vertices.astype(np.float32).astype(float), self._source.faces, process=False)
            self._audits = dict(source=audit_mesh(self._source, self.root/'source-audit', check_cancel=check_cancel), source_float32=audit_mesh(source32, self.root/'source-float32-audit', check_cancel=check_cancel))
        self._verify(check_cancel)
        return deepcopy(self._audits)


def qualify(session, value, candidate, output_dir, *, expected_parent_sha256, expected_revision, check_cancel=lambda: None):
    import trimesh
    from .validity_v2 import audit_mesh
    from .autocorrect import separation_guard, _vertex_fans
    root = Path(output_dir); root.mkdir(parents=True, exist_ok=False)
    session._verify(check_cancel); source = session._source
    expected, replay = session.restore(value, root/'replay', expected_parent_sha256=expected_parent_sha256, expected_revision=expected_revision, check_cancel=check_cancel)
    intent._require(np.array_equal(expected.vertices, candidate.vertices) and np.array_equal(expected.faces, candidate.faces), 'atlas candidate differs from typed replay')
    source32 = trimesh.Trimesh(source.vertices.astype(np.float32).astype(float), source.faces, process=False)
    candidate32 = trimesh.Trimesh(candidate.vertices.astype(np.float32).astype(float), candidate.faces, process=False)
    reused = session._audits is not None
    audits = session.source_audits(check_cancel=check_cancel)
    audits.update({name: audit_mesh(mesh, root/name, check_cancel=check_cancel) for name, mesh in [('candidate', candidate), ('candidate_float32', candidate32)]})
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
                  source_audits_reused=reused, source_audit_session=str(session.root), source_sha256=session._source_sha,
                  audits=audits, topology=topology, component_orientations=signs, orientation=path, orientation_float32=path32, clearance=clearance, replay=replay)
    session._verify(check_cancel)
    intent._atomic(root/'validation.json', intent._json(report, MAX_BYTES)); return report
