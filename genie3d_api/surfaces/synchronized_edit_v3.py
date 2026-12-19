"""Explicit Stage5j qualifier; Stage5i and all other callers retain their gate."""
from pathlib import Path
import numpy as np
from . import edited_detail_v3 as edit, intent, organic_v3
MAX_BYTES=edit.MAX_BYTES

def qualify(session, value, candidate, output_dir, *, expected_parent_sha256, expected_revision, clearance_profile, check_cancel=lambda: None):
    import trimesh
    from .validity_v2 import audit_mesh
    from .autocorrect import _vertex_fans
    from .path_clearance_v3 import both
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
    clearance = both(source, candidate, clearance_profile, check_cancel=check_cancel)
    passed = bool(topology and path['passed'] and path32['passed'] and clearance['passed'] and all(a['no_detected_defects'] for a in audits.values()))
    report = dict(structurally_qualified=passed, choice='review-atlas' if passed else 'preserve-source', product_approved=False,
                  source_audits_reused=reused, source_audit_session=str(session.root), source_sha256=session._source_sha,
                  audits=audits, topology=topology, component_orientations=signs, orientation=path, orientation_float32=path32, clearance=clearance, replay=replay)
    session._verify(check_cancel)
    intent._atomic(root/'validation.json', intent._json(report, MAX_BYTES)); return report
