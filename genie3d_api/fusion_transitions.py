"""Experimental local fairing of artificial assembly joins, never whole assets.

Pinned source interiors survive exactly. A proposal still requires photographic
evaluation: reducing a cap's planarity alone is not an acceptance criterion.
"""
import numpy as np
from scipy.sparse import coo_matrix, diags, eye, vstack
from scipy.sparse.csgraph import dijkstra
from scipy.sparse.linalg import lsmr


def cut_cap_faces(mesh, spec):
    center = np.asarray(spec['center'])
    candidates = spec['candidates']
    quality = np.asarray([c['quality'] for c in candidates])
    weights = np.clip(np.sqrt(quality / max(float(np.median(quality)), 1e-9)), .5, 2.)
    sites = np.asarray([c['direction'] for c in candidates]) * weights[:, None]
    span = max(float(np.max(mesh.extents)), 1e-9)
    caps = np.zeros(len(mesh.faces), bool)
    for i in range(len(sites)):
        for j in range(i):
            normal = sites[i] - sites[j]
            length = np.linalg.norm(normal)
            if length < 1e-12:
                continue
            normal /= length
            caps |= ((np.abs((mesh.triangles-center) @ normal).max(1) < span*2e-6)
                     & (np.abs(mesh.face_normals @ normal) > .9999))
    return caps


def propose_transition(mesh, cap_faces, band_fraction=.025, max_move_fraction=.006):
    """Memory-bounded least-squares fairing in a geodesic band around cut caps.

    These internal experimental lengths are relative to object span, not metric
    calibration. Source vertices beyond the band are hard-pinned. Displacement
    shrinks locally when it would invert/collapse incident triangles.
    """
    vertices = np.asarray(mesh.vertices)
    caps = np.asarray(cap_faces, dtype=bool)
    if caps.shape != (len(mesh.faces),) or not np.isfinite(vertices).all():
        raise ValueError('Invalid cap mask or vertices')
    if not (0 < max_move_fraction <= band_fraction < .1):
        raise ValueError('Transition band/displacement must be positive and local')
    report = dict(method='experimental pinned local transition', accepted=False,
                  photographic_support='not_evaluated', topology_changed=False)
    if not caps.any():
        return mesh.copy(), dict(report, status='no_artificial_caps', moved_vertices=0)
    span = max(float(np.max(mesh.extents)), 1e-9)
    edges = mesh.edges_unique
    length = np.linalg.norm(vertices[edges[:, 0]]-vertices[edges[:, 1]], axis=1)
    row, col = np.r_[edges[:, 0], edges[:, 1]], np.r_[edges[:, 1], edges[:, 0]]
    graph = coo_matrix((np.r_[length, length], (row, col)),
                       shape=(len(vertices), len(vertices))).tocsr()
    seeds = np.unique(mesh.faces[caps])
    distance = dijkstra(graph, directed=False, indices=seeds, min_only=True,
                        limit=span*band_fraction)
    free = np.flatnonzero(distance < span*band_fraction)
    adjacency = coo_matrix((np.ones(len(row)), (row, col)), shape=graph.shape).tocsr()
    degree = np.asarray(adjacency.sum(1)).ravel()
    lap = eye(len(vertices), format='csr') - diags(1/np.maximum(degree, 1)) @ adjacency
    # Minimize local curvature with soft positional anchors, exact exterior pins.
    taper = np.maximum(1-distance[free]/(span*band_fraction), .02)
    operator = vstack([lap[:, free], diags(.15/taper)], format='csr')
    # Equilibrate columns: boundary anchors and irregular valences otherwise
    # give LSMR very different scales and can exhaust its iteration budget.
    scale = 1/np.sqrt(np.asarray(operator.power(2).sum(axis=0)).ravel())
    equilibrated = operator @ diags(scale)
    rhs = -(lap @ vertices)
    displacement = np.zeros_like(vertices)
    solver = []
    for axis in range(3):
        fit = lsmr(equilibrated, np.r_[rhs[:, axis], np.zeros(len(free))],
                   atol=1e-6, btol=1e-6, maxiter=400)
        displacement[free, axis] = fit[0]*scale
        solver.append(dict(stop=int(fit[1]), iterations=int(fit[2])))
    if any(s['stop'] not in (0, 1, 2, 4, 5) for s in solver):
        return mesh.copy(), dict(report, status='solver_not_converged',
                                 moved_vertices=0, solver=solver)
    norm = np.linalg.norm(displacement[free], axis=1)
    displacement[free] *= np.minimum(1, span*max_move_fraction*taper/np.maximum(norm, 1e-15))[:, None]
    original = vertices[mesh.faces]
    cross = np.cross(original[:, 1]-original[:, 0], original[:, 2]-original[:, 0])
    area = np.linalg.norm(cross, axis=1)
    affected = np.any(np.linalg.norm(displacement[mesh.faces], axis=2) > 0, axis=1)
    for _ in range(20):
        trial = (vertices+displacement)[mesh.faces]
        normals = np.cross(trial[:, 1]-trial[:, 0], trial[:, 2]-trial[:, 0])
        size = np.linalg.norm(normals, axis=1)
        invalid = affected & ((size < area*.2) |
            (np.sum(normals*cross, axis=1) < .05*size*area))
        if not invalid.any():
            break
        displacement[np.unique(mesh.faces[invalid])] *= .5
    else:
        return mesh.copy(), dict(report, status='triangle_constraints_rejected', moved_vertices=0)
    result = mesh.copy()
    result.vertices = vertices+displacement
    moved = np.linalg.norm(displacement, axis=1)
    return result, dict(report, status='proposal', cap_faces=int(caps.sum()),
        band_vertices=len(free), moved_vertices=int(np.count_nonzero(moved > span*1e-10)),
        max_displacement_fraction=float(moved.max()/span), solver=solver,
        exterior_unchanged=bool(np.array_equal(vertices[~np.isfinite(distance)],
                                               result.vertices[~np.isfinite(distance)])),
        limitation='Local fairing cannot repair incorrect registration or recover absent detail; photo gates required.')
