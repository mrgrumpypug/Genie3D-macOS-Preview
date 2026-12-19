"""Exact separating witnesses for the unchanged legacy clearance frontier.

At each common time, translating both triangles by the same moving origin
preserves intersection. Relative endpoint hulls contain their linear paths.
Search is floating point; acceptance uses exact rational projection and a
complete dyadic interval cover. Uncertified never means detected collision.
"""
from fractions import Fraction as F
from itertools import combinations

import numpy as np
import trimesh

from . import intent
from .analysis_v3 import geometry_hash
from .autocorrect import digest, separation_guard

SCHEMA = 'genie.synchronized-clearance'


def validate_profile(p):
    intent._keys(p, 'schema version id method anchor minimum_separation_extent_fraction maximum_depth maximum_nodes_per_pair maximum_witnesses_per_pair legacy precisions uncertain host_ram_reserve_bytes')
    intent._require(p['schema'] == 'genie.synchronized-clearance-profile' and type(p['version']) is int and p['version'] == 1, 'unsupported synchronized clearance profile')
    intent._identifier(p['id'])
    expected = dict(method='co-moving-dyadic-hull-exact-rational-axis-witness', anchor='first-vertex-of-first-face-linear-trajectory',
                    minimum_separation_extent_fraction=1e-10, maximum_depth=16, maximum_nodes_per_pair=4095, maximum_witnesses_per_pair=4096,
                    legacy='unchanged-source-distance-and-swept-axis-first', precisions=['canonical', 'float32'], uncertain='preserve-source', host_ram_reserve_bytes=0)
    intent._require(all(type(p[k]) is type(v) and p[k] == v for k, v in expected.items()), 'undeclared synchronized clearance policy')


def _inputs(source, candidate):
    intent._require(np.array_equal(source.faces, candidate.faces) and source.vertices.shape == candidate.vertices.shape, 'clearance topology changed')
    intent._require(np.isfinite(source.vertices).all() and np.isfinite(candidate.vertices).all(), 'nonfinite clearance geometry')
    extent = float(max(source.extents))
    intent._require(np.isfinite(extent) and extent > 0, 'invalid clearance extent')
    return extent


def _rational_relative(a, b, ta, tb):
    result = []
    for x, y in ((a, b), (ta, tb)):
        anchor = [F(float(v)) for v in x[0]]
        result.append([[F(float(v))-anchor[k] for k, v in enumerate(point)] for point in np.r_[x, y]])
    return result


def exact_gap(relative, axis, depth, index, extent, profile):
    """Exact lower bound on separating gap divided by the axis L1 norm."""
    intent._integer(depth, 0, profile['maximum_depth']); intent._integer(index, 0, (1 << depth)-1)
    intent._vector(axis, 3)
    intent._require(max(abs(v) for v in axis) == 1., 'clearance axis must have unit Linf norm')
    ax = [F(float(v)) for v in axis]; norm = sum(abs(v) for v in ax)
    t0, t1 = F(index, 1 << depth), F(index+1, 1 << depth)
    projected = [[sum(v*w for v, w in zip(point, ax)) for point in endpoint] for endpoint in relative]
    values = [[a+(b-a)*t for a, b in zip(projected[0], projected[1])] for t in (t0, t1)]
    left = values[0][:3]+values[1][:3]; right = values[0][3:]+values[1][3:]
    gap = min(right)-max(left)
    minimum = F(float(extent))*F(profile['minimum_separation_extent_fraction'])*norm
    return gap > minimum, gap/norm


def _axes(a, b):
    edges_a = np.array([a[j]-a[i] for i, j in combinations(range(6), 2)])
    edges_b = np.array([b[j]-b[i] for i, j in combinations(range(6), 2)])
    na = np.array([np.cross(a[j]-a[i], a[k]-a[i]) for i, j, k in combinations(range(6), 3)])
    nb = np.array([np.cross(b[j]-b[i], b[k]-b[i]) for i, j, k in combinations(range(6), 3)])
    normals = np.r_[na, nb]
    # Extra in-plane axes also cover coplanar/flat endpoint hulls.
    axes = np.r_[np.eye(3), normals, np.cross(edges_a[:, None], edges_b).reshape(-1, 3),
                 np.cross(normals[[0, -1], None], np.r_[edges_a, edges_b]).reshape(-1, 3)]
    scale = abs(axes).max(axis=1); keep = np.isfinite(axes).all(axis=1) & (scale > 0)
    return axes[keep]/scale[keep, None]


def pair(a, b, target_a, target_b, extent, profile, *, check_cancel=lambda: None):
    """Return complete exact witnesses, or an explicitly unproven interval."""
    relative = _rational_relative(a, b, target_a, target_b)
    r0 = (np.r_[a, b]-a[0])/extent; r1 = (np.r_[target_a, target_b]-target_a[0])/extent
    stack = [(0, 0)]; witnesses = []; nodes = 0; minimum = None
    while stack:
        check_cancel(); depth, index = stack.pop(); nodes += 1
        if nodes > profile['maximum_nodes_per_pair']:
            return dict(passed=False, nodes=nodes, witnesses=[], unresolved=dict(depth=depth, index=index, reason='node-format-limit'))
        start, end = index/(1 << depth), (index+1)/(1 << depth)
        points = np.r_[r0+(r1-r0)*start, r0+(r1-r0)*end]
        aa, bb = np.r_[points[:3], points[6:9]], np.r_[points[3:6], points[9:12]]
        axes = _axes(aa, bb); x, y = aa@axes.T, bb@axes.T
        forward, reverse = y.min(axis=0)-x.max(axis=0), x.min(axis=0)-y.max(axis=0)
        score = np.maximum(forward, reverse); found = False
        for chosen in np.argsort(-score):
            if score[chosen] <= 0: break
            axis = axes[chosen] if forward[chosen] >= reverse[chosen] else -axes[chosen]
            accepted, gap = exact_gap(relative, axis.tolist(), depth, index, extent, profile)
            if accepted:
                witnesses.append(dict(depth=depth, index=index, axis=axis.tolist()))
                minimum = gap if minimum is None else min(minimum, gap); found = True; break
        if not found:
            if depth == profile['maximum_depth']:
                return dict(passed=False, nodes=nodes, witnesses=[], unresolved=dict(depth=depth, index=index, reason='unproven-interval'))
            stack.extend([(depth+1, index*2+1), (depth+1, index*2)])
    return dict(passed=True, nodes=nodes, witnesses=witnesses, minimum_gap_l1=float(minimum))


def verify_pair(a, b, ta, tb, extent, profile, witnesses, *, check_cancel=lambda: None):
    intent._require(type(witnesses) is list and 1 <= len(witnesses) <= profile['maximum_witnesses_per_pair'], 'incomplete clearance interval cover')
    relative = _rational_relative(a, b, ta, tb); intervals = []; minimum = None
    for witness in witnesses:
        check_cancel(); intent._keys(witness, 'depth index axis')
        depth, index, axis = witness['depth'], witness['index'], witness['axis']
        accepted, gap = exact_gap(relative, axis, depth, index, extent, profile)
        intent._require(accepted, 'invalid exact clearance witness')
        intervals.append((F(index, 1 << depth), F(index+1, 1 << depth)))
        minimum = gap if minimum is None else min(minimum, gap)
    cursor = F(0)
    for start, end in sorted(intervals):
        intent._require(start == cursor, 'clearance cover gap/overlap'); cursor = end
    intent._require(cursor == 1, 'incomplete clearance interval cover')
    return float(minimum)


def _legacy(source, candidate, check_cancel):
    value = separation_guard(source, candidate, check_cancel=check_cancel, include_pairs=True, swept_axes=True)
    value['inconclusive_face_pairs'] = sorted(value['inconclusive_face_pairs'])
    return value


def certify(source, candidate, profile, *, precision='canonical', check_cancel=lambda: None):
    validate_profile(profile); intent._require(precision in profile['precisions'], 'unknown clearance precision')
    extent = _inputs(source, candidate)
    if precision == 'float32':
        intent._require(all(np.array_equal(m.vertices, m.vertices.astype(np.float32).astype(float)) for m in (source, candidate)), 'clearance Float32 label requires actual rounded coordinates')
    check_cancel(); legacy = _legacy(source, candidate, check_cancel)
    rows = []; triangles, targets = source.triangles, candidate.triangles
    for i, j in legacy['inconclusive_face_pairs']:
        check_cancel(); result = pair(triangles[i], triangles[j], targets[i], targets[j], extent, profile, check_cancel=check_cancel)
        rows.append(dict(faces=[i, j], **result))
    result = dict(schema=SCHEMA, version=1, profile=profile.copy(), precision=precision,
                  source_sha256=geometry_hash(source.vertices, source.faces), candidate_sha256=geometry_hash(candidate.vertices, candidate.faces),
                  legacy=legacy, pairs=rows, passed=bool(all(r['passed'] for r in rows)), product_approved=False, host_ram_reserve_bytes=0)
    result['witness_sha256'] = digest(rows)
    return result


def verify(receipt, source, candidate, profile, *, precision='canonical', check_cancel=lambda: None):
    validate_profile(profile); extent = _inputs(source, candidate)
    intent._require(precision in profile['precisions'], 'unknown clearance precision')
    if precision == 'float32':
        intent._require(all(np.array_equal(m.vertices, m.vertices.astype(np.float32).astype(float)) for m in (source, candidate)), 'clearance Float32 label requires actual rounded coordinates')
    check_cancel()
    intent._keys(receipt, 'schema version profile precision source_sha256 candidate_sha256 legacy pairs passed product_approved host_ram_reserve_bytes witness_sha256')
    intent._require(receipt['schema'] == SCHEMA and type(receipt['version']) is int and receipt['version'] == 1 and receipt['profile'] == profile and receipt['precision'] == precision, 'stale clearance schema/profile/precision')
    intent._require(receipt['source_sha256'] == geometry_hash(source.vertices, source.faces) and receipt['candidate_sha256'] == geometry_hash(candidate.vertices, candidate.faces), 'stale clearance geometry')
    legacy = _legacy(source, candidate, check_cancel)
    intent._require(receipt['legacy'] == legacy, 'stale clearance frontier')
    intent._require(type(receipt['pairs']) is list and [r['faces'] for r in receipt['pairs']] == legacy['inconclusive_face_pairs'] and digest(receipt['pairs']) == receipt['witness_sha256'], 'incomplete or corrupt clearance pair coverage')
    intent._require(receipt['passed'] is True and receipt['product_approved'] is False and type(receipt['host_ram_reserve_bytes']) is int and receipt['host_ram_reserve_bytes'] == 0, 'uncertified clearance cannot authorize an edit')
    minimum = None
    for row in receipt['pairs']:
        intent._keys(row, 'faces passed nodes witnesses minimum_gap_l1')
        intent._require(row['passed'] is True, 'unproven clearance pair')
        intent._integer(row['nodes'], 1, profile['maximum_nodes_per_pair'])
        i, j = row['faces']
        gap = verify_pair(source.triangles[i], source.triangles[j], candidate.triangles[i], candidate.triangles[j], extent, profile, row['witnesses'], check_cancel=check_cancel)
        intent._require(gap == row['minimum_gap_l1'], 'corrupt clearance gap receipt')
        minimum = gap if minimum is None else min(minimum, gap)
    return dict(passed=True, pairs=len(receipt['pairs']), witnesses=sum(len(r['witnesses']) for r in receipt['pairs']), minimum_gap_l1=minimum, legacy_frontier_recomputed=True, exact_rational_witnesses=True)


def both(source, candidate, profile, *, check_cancel=lambda: None):
    receipts = {}; proofs = {}
    for name in profile['precisions']:
        if name == 'canonical': a, b = source, candidate
        else:
            a = trimesh.Trimesh(source.vertices.astype(np.float32).astype(float), source.faces, process=False)
            b = trimesh.Trimesh(candidate.vertices.astype(np.float32).astype(float), candidate.faces, process=False)
        receipt = certify(a, b, profile, precision=name, check_cancel=check_cancel); receipts[name] = receipt
        proofs[name] = verify(receipt, a, b, profile, precision=name, check_cancel=check_cancel) if receipt['passed'] else dict(passed=False, unproven=True)
    return dict(passed=bool(all(r['passed'] for r in proofs.values())), receipts=receipts, proofs=proofs, product_approved=False)
