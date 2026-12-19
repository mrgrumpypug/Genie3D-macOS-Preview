"""Bounded experimental cylinder candidates; source/GIG v1 stay immutable.

Correction receipts have their own schema. A qualified candidate is not a
production approval: independent known-truth evaluation closes this local proof.
"""
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path

import numpy as np
from scipy.optimize import least_squares
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra

from . import intent
from .analysis_v3 import geometry_hash


def digest(value):
    return hashlib.sha256(intent._json(value, intent.MAX_ARTIFACT_BYTES)).hexdigest()


@dataclass
class Candidate:
    mesh: object
    receipt: dict


def _support(bundle, sha):
    return json.loads(bundle.artifacts[sha])


def _profile(profile):
    intent._require(profile.get('schema') == 'genie.geometry-correction-profile' and profile.get('version') == 1, 'unsupported correction profile')
    keys = 'minimum_support minimum_core axial_margin_fraction erosion_edge_lengths collar_edge_lengths maximum_movement_extent_fraction clean_residual_extent_fraction alternative_amplitude_extent_fraction minimum_angular_coverage_degrees'.split()
    intent._require(set(profile['selection']) == set(keys), 'unsupported correction selection fields')
    for key in keys:
        value = profile['selection'][key]
        intent._require(type(value) in (int, float) and np.isfinite(value) and value > 0, 'invalid correction profile value')
    intent._require(profile['selection']['axial_margin_fraction'] < .5, 'invalid axial margin')
    for key in ('minimum_support', 'minimum_core'):
        intent._integer(profile['selection'][key], 8, 300000)
    return profile['selection']


def _fit(points, feature, extent):
    """Original support only; no fixture dimensions or clean truth available."""
    axis = np.asarray(feature['parameters']['axis']); origin = points.mean(axis=0)
    u = np.cross(axis, np.eye(3)[np.abs(axis).argmin()]); u /= np.linalg.norm(u)
    v = np.cross(axis, u); radius = feature['parameters']['radius']
    def parameters(x):
        direction = axis + x[2] * u + x[3] * v; direction /= np.linalg.norm(direction)
        return origin + x[0] * u + x[1] * v, direction, x[4]
    def residual(x):
        center, direction, r = parameters(x); delta = points - center
        return np.linalg.norm(delta - (delta @ direction)[:, None] * direction, axis=1) - r
    fit = least_squares(residual, [0, 0, 0, 0, radius],
        bounds=([-extent*.1, -extent*.1, -.2, -.2, radius*.85], [extent*.1, extent*.1, .2, .2, radius*1.15]),
        loss='soft_l1', f_scale=extent*.001, max_nfev=100, ftol=1e-10, xtol=1e-10, gtol=1e-10)
    if not fit.success: return None
    center, axis, radius = parameters(fit.x); delta = points - center; height = delta @ axis
    radial = delta - height[:, None] * axis
    angles = np.mod(np.arctan2(radial @ v, radial @ u), 2*np.pi)
    ordered = np.sort(angles); coverage = 2*np.pi - np.diff(np.r_[ordered, ordered[0]+2*np.pi]).max()
    values = np.linalg.norm(radial, axis=1) - radius
    design = np.column_stack([np.ones(len(points)), (height-height.mean())/max(np.ptp(height), 1e-30), np.cos(2*angles), np.sin(2*angles)])
    alternative = np.linalg.lstsq(design, values, rcond=None)[0]
    return dict(center=center.tolist(), axis=axis.tolist(), radius=float(radius), low=float(height.min()), high=float(height.max()),
                coverage_degrees=float(np.degrees(coverage)), residual_p95=float(np.quantile(abs(values), .95)),
                taper_amplitude=float(abs(alternative[1])), ellipse_amplitude=float(np.linalg.norm(alternative[2:])),
                conditioning=float(np.linalg.cond(fit.jac)))


def propose(source, bundle, binding, profile, *, feature_id=None, check_cancel=lambda: None):
    """Source-only selection/refit/projection, respecting every hard graph lock."""
    check_cancel(); intent.validate(bundle, source, binding); policy = _profile(profile)
    result = source.copy(); points = np.asarray(source.vertices); faces = np.asarray(source.faces)
    extent = float(np.ptp(points, axis=0).max())
    receipt = dict(schema='genie.geometry-correction', version=1, stage='candidate', choice='preserve', accepted=False,
        parent_graph=dict(id=bundle.graph['id'], revision=bundle.graph['revision'], sha256=digest(bundle.graph)),
        source_sha256=binding['geometry_sha256'], profile_sha256=digest(profile), feature_id=feature_id,
        core_vertices=[], collar_vertices=[], moved_vertices=[], fit=None, reasons=[])
    def finish(reason):
        receipt['reasons'].append(reason); receipt['candidate_sha256'] = geometry_hash(result.vertices, result.faces)
        return Candidate(result, receipt)
    cylinders = [f for f in bundle.graph['features'] if f['kind'] == 'cylinder']
    if feature_id is None:
        cylinders.sort(key=lambda f: (-(f['parameters']['high']-f['parameters']['low']), f['id']))
        feature = cylinders[0] if cylinders else None
    else:
        feature = next((f for f in cylinders if f['id'] == feature_id), None)
    if feature is None: return finish('No selected supported cylinder; preserve.')
    if any(d['region']==feature['region'] and d['choice']=='reject' for d in bundle.graph['decisions']):
        return finish('Selected region has an explicit rejection; preserve.')
    receipt['feature_id'] = feature['id']; support = np.asarray(_support(bundle, feature['support'])['vertices'], dtype=int)
    if len(support) < policy['minimum_support']: return finish('Insufficient cylinder support; preserve.')
    check_cancel(); fit = _fit(points[support], feature, extent); receipt['fit'] = fit
    if fit is None or not np.isfinite(fit['conditioning']) or fit['conditioning'] > 1e8: return finish('Ill-conditioned cylinder fit; preserve.')
    if fit['coverage_degrees'] < policy['minimum_angular_coverage_degrees']: return finish('Incomplete cylinder angular coverage; preserve.')
    if max(fit['taper_amplitude'], fit['ellipse_amplitude']) > extent*policy['alternative_amplitude_extent_fraction']:
        return finish('Competing tapered/elliptical support; preserve.')
    if fit['residual_p95'] <= extent*policy['clean_residual_extent_fraction']: return finish('Already clean within declared profile; preserve.')
    mask = np.zeros(len(points), dtype=bool); mask[support] = True
    center, axis = np.asarray(fit['center']), np.asarray(fit['axis']); axial = (points-center) @ axis
    span = fit['high']-fit['low']; margin = span*policy['axial_margin_fraction']
    mask &= (axial > fit['low']+margin) & (axial < fit['high']-margin)
    regions = {r['id']: r for r in bundle.graph['regions']}; locked = set()
    for constraint in bundle.graph['constraints']:
        if constraint['hard']:
            if constraint['kind'] == 'preserve-source': locked.update(_support(bundle, regions[constraint['target']]['support'])['vertices'])
            else: locked.add(constraint['vertex'])
    mask[list(locked)] = False
    edges = source.edges_unique; lengths = np.linalg.norm(points[edges[:,0]]-points[edges[:,1]], axis=1)
    edge_length = float(np.median(lengths[np.any(np.isin(edges, support), axis=1)]))
    # Distances are physical source edge lengths, not fixed edge-ring counts.
    boundary_edges = edges[mask[edges[:,0]] != mask[edges[:,1]]]
    boundary = np.unique(boundary_edges[mask[boundary_edges]])
    if not len(boundary): return finish('No bounded eligible interior; preserve.')
    rows = np.r_[edges[:,0], edges[:,1]]; cols = np.r_[edges[:,1], edges[:,0]]
    adjacency = coo_matrix((np.r_[lengths,lengths], (rows,cols)), shape=(len(points),len(points))).tocsr()
    distance = dijkstra(adjacency, directed=False, indices=boundary, min_only=True)
    weight = np.clip((distance-edge_length*policy['erosion_edge_lengths'])/(edge_length*policy['collar_edge_lengths']), 0, 1)
    weight[~mask] = 0; weight = weight*weight*(3-2*weight)
    core = np.flatnonzero(weight >= 1-1e-12); collar = np.flatnonzero((weight > 0) & (weight < 1-1e-12))
    receipt.update(core_vertices=core.tolist(), collar_vertices=collar.tolist(), locked_vertices=len(locked), edge_length=edge_length)
    if len(core) < policy['minimum_core']: return finish('Hard protection/erosion leaves insufficient interior core; preserve.')
    check_cancel(); delta = points-center; radial = delta-axial[:,None]*axis; radius = np.linalg.norm(radial, axis=1)
    movement = radial*(fit['radius']/np.maximum(radius, 1e-30)-1)[:,None]*weight[:,None]
    ids = np.flatnonzero(weight > 0)
    if np.linalg.norm(movement[ids], axis=1).max() > extent*policy['maximum_movement_extent_fraction']:
        return finish('Movement exceeds frozen profile; preserve.')
    result.vertices[ids] = points[ids]+movement[ids]
    receipt.update(choice='proposal', moved_vertices=ids.tolist(), maximum_movement=float(np.linalg.norm(movement[ids], axis=1).max()))
    return finish('Experimental constrained-mesh proposal; independent validation required.')


def _triangle_distance(a, b):
    """Minimum disjoint triangle distance: vertex/triangle and edge/edge tests."""
    import trimesh
    best = np.full(len(a), np.inf)
    for i in range(3):
        for x,y in ((a,b),(b,a)):
            closest = trimesh.triangles.closest_point(y, x[:,i])
            best = np.minimum(best, np.linalg.norm(closest-x[:,i], axis=1))
    for i in range(3):
        u = a[:,(i+1)%3]-a[:,i]
        for j in range(3):
            v = b[:,(j+1)%3]-b[:,j]; w = a[:,i]-b[:,j]
            aa = np.einsum('ij,ij->i',u,u); bb = np.einsum('ij,ij->i',u,v); cc = np.einsum('ij,ij->i',v,v)
            dd = np.einsum('ij,ij->i',u,w); ee = np.einsum('ij,ij->i',v,w); denominator = aa*cc-bb*bb
            s = np.divide(bb*ee-cc*dd,denominator,out=np.zeros(len(a)),where=denominator>1e-30)
            t = np.divide(aa*ee-bb*dd,denominator,out=np.zeros(len(a)),where=denominator>1e-30)
            valid = (denominator>1e-30)&(s>=0)&(s<=1)&(t>=0)&(t<=1)
            distance = np.linalg.norm(w+s[:,None]*u-t[:,None]*v,axis=1)
            best = np.minimum(best,np.where(valid,distance,np.inf))
            for point,start,direction,length in ((a[:,i],b[:,j],v,cc),(a[:,(i+1)%3],b[:,j],v,cc),
                                                 (b[:,j],a[:,i],u,aa),(b[:,(j+1)%3],a[:,i],u,aa)):
                k = np.clip(np.einsum('ij,ij->i',point-start,direction)/np.maximum(length,1e-30),0,1)
                best = np.minimum(best,np.linalg.norm(point-start-k[:,None]*direction,axis=1))
    return best


def _swept_axis_gap(a,b,target_a,target_b,extent):
    """Any strictly separating fixed axis certifies disjoint endpoint hulls.

    Every linear triangle trajectory lies in its endpoint convex hull. The
    tested axes need not be exhaustive: failure is inconclusive, never approval.
    Translate each pair before projection to avoid world-origin cancellation.
    """
    origin=a[:,:1];aa=(np.concatenate([a,target_a],axis=1)-origin)/extent
    bb=(np.concatenate([b,target_b],axis=1)-origin)/extent
    ea=np.concatenate([a[:,[1,2,0]]-a,target_a[:,[1,2,0]]-target_a],axis=1)/extent
    eb=np.concatenate([b[:,[1,2,0]]-b,target_b[:,[1,2,0]]-target_b],axis=1)/extent
    normals=[np.cross(ea[:,0],ea[:,1]),np.cross(ea[:,3],ea[:,4]),np.cross(eb[:,0],eb[:,1]),np.cross(eb[:,3],eb[:,4])]
    best=np.full(len(a),-np.inf)
    def test(axis):
        nonlocal best
        length=np.linalg.norm(axis,axis=1);unit=axis/np.maximum(length[:,None],1e-30)
        x=np.einsum('nvi,ni->nv',aa,unit);y=np.einsum('nvi,ni->nv',bb,unit)
        gap=np.maximum(y.min(axis=1)-x.max(axis=1),x.min(axis=1)-y.max(axis=1))
        best=np.maximum(best,np.where(length>1e-14,gap,-np.inf))
    for normal in normals:
        test(normal)
        for edges in (ea,eb):
            for edge in range(6):test(np.cross(normal,edges[:,edge]))
    return best*extent


def separation_guard(source, candidate, *, check_cancel=lambda: None, include_pairs=False, swept_axes=False):
    """Conservative whole-path clearance bound for nonincident source triangles."""
    from rtree.index import Index, Property
    faces = np.asarray(source.faces); a = np.asarray(source.triangles); b = np.asarray(candidate.triangles)
    movement = np.linalg.norm(np.asarray(candidate.vertices)-source.vertices,axis=1)[faces].max(axis=1)
    lo,hi = np.minimum(a.min(axis=1),b.min(axis=1)),np.maximum(a.max(axis=1),b.max(axis=1))
    props=Property();props.dimension=3
    index=Index(((i,tuple(np.r_[l,h]),None) for i,(l,h) in enumerate(zip(lo,hi))),properties=props)
    minimum=None; count=0; failing=0; bad_pairs=[];axis_count=0;axis_minimum=None
    extent=float(max(source.extents)); relevant=np.flatnonzero(movement>0)
    try:
        for start in range(0,len(relevant),128):
            check_cancel(); left=[];right=[]
            for i in relevant[start:start+128]:
                for j in index.intersection(tuple(np.r_[lo[i]-extent*1e-10,hi[i]+extent*1e-10])):
                    if j==i or (movement[j]>0 and j<i) or np.intersect1d(faces[i],faces[j]).size: continue
                    left.append(int(i));right.append(int(j))
            if not left: continue
            count+=len(left)
            if count>1000000: raise ValueError('Clearance pair format limit exceeded; no qualification')
            left=np.asarray(left);right=np.asarray(right)
            # Normalize to make the floating-point predicate scale independent.
            distance=_triangle_distance(a[left]/extent,a[right]/extent)*extent
            clearance=distance-movement[left]-movement[right]
            value=float(clearance.min());minimum=value if minimum is None else min(minimum,value)
            failed=clearance<=extent*1e-10
            if swept_axes and failed.any():
                indices=np.flatnonzero(failed)
                gap=_swept_axis_gap(a[left[indices]],a[right[indices]],b[left[indices]],b[right[indices]],extent)
                separated=gap>extent*1e-10
                failed[indices[separated]]=False;axis_count+=int(separated.sum())
                if separated.any():
                    value=float(gap[separated].min());axis_minimum=value if axis_minimum is None else min(axis_minimum,value)
            failing+=int(failed.sum())
            if include_pairs:bad_pairs.extend(np.column_stack([left[failed],right[failed]]).tolist())
    finally: index.close()
    report=dict(passed=failing==0, tested_nonincident_pairs=count, minimum_clearance_bound=minimum, inconclusive_pairs=failing,
                scope='Source triangle distance minus both maximum triangle motions; conservative floating-point whole-linear-path bound')
    if include_pairs:report['inconclusive_face_pairs']=bad_pairs
    if swept_axes:
        report.update(swept_axis_certified_pairs=axis_count,minimum_certified_axis_gap=axis_minimum,
            scope='Source distance-minus-motion bound OR strictly separating endpoint convex hull axis; conservative floating-point whole-linear-path evidence. minimum_clearance_bound is the scalar bound before axis refinement.')
    return report


def _vertex_fans(mesh):
    """A closed manifold vertex link must be one cycle, not touching cycles."""
    links=[[] for _ in mesh.vertices]
    for a,b,c in np.asarray(mesh.faces).tolist():
        links[a].append((b,c));links[b].append((c,a));links[c].append((a,b))
    for pairs in links:
        neighbors={}
        for a,b in pairs: neighbors.setdefault(a,[]).append(b);neighbors.setdefault(b,[]).append(a)
        if not neighbors or any(len(v)!=2 for v in neighbors.values()): return False
        seen=set();todo=[next(iter(neighbors))]
        while todo:
            value=todo.pop()
            if value in seen:continue
            seen.add(value);todo.extend(neighbors[value])
        if len(seen)!=len(neighbors):return False
    return True


def qualify(source, bundle, binding, profile, candidate, output_dir, *, check_cancel=lambda: None):
    """Reproduce untrusted proposal, then independently audit source and assembly."""
    import trimesh
    from .validity_v2 import audit_mesh
    check_cancel(); expected=propose(source,bundle,binding,profile,feature_id=candidate.receipt.get('feature_id'),check_cancel=check_cancel)
    if candidate.receipt!=expected.receipt or not np.array_equal(candidate.mesh.faces,expected.mesh.faces) or not np.array_equal(candidate.mesh.vertices,expected.mesh.vertices):
        raise ValueError('Candidate/receipt does not match source, graph, profile and reproduced proposal')
    report=dict(schema='genie.geometry-correction-validation',version=1,source_sha256=binding['geometry_sha256'],candidate_sha256=expected.receipt['candidate_sha256'],
                graph_sha256=digest(bundle.graph),profile_sha256=digest(profile),structurally_qualified=False,choice='preserve',reasons=[])
    if candidate.receipt['choice']!='proposal': report['reasons']=candidate.receipt['reasons'];return report
    root=Path(output_dir);root.mkdir(parents=True,exist_ok=False)
    points=np.asarray(source.vertices);target=np.asarray(candidate.mesh.vertices);ids=np.asarray(candidate.receipt['moved_vertices'],dtype=int)
    exterior=np.ones(len(points),dtype=bool);exterior[ids]=False
    report['exact_exterior']=bool(np.array_equal(points[exterior],target[exterior]));report['exact_connectivity']=bool(np.array_equal(source.faces,candidate.mesh.faces))
    report['vertex_fans']=bool(_vertex_fans(source) and _vertex_fans(candidate.mesh))
    normal_dot=np.einsum('ij,ij->i',source.face_normals,candidate.mesh.face_normals)
    report['no_orientation_flip']=bool((normal_dot>0).all())
    source32=trimesh.Trimesh(np.asarray(points,dtype=np.float32).astype(float),source.faces,process=False)
    candidate32=trimesh.Trimesh(np.asarray(target,dtype=np.float32).astype(float),candidate.mesh.faces,process=False)
    report['source_audit']=audit_mesh(source,root/'source-audit',check_cancel=check_cancel)
    report['source_float32_audit']=audit_mesh(source32,root/'source-float32-audit',check_cancel=check_cancel)
    report['candidate_float32_audit']=audit_mesh(candidate32,root/'candidate-float32-audit',check_cancel=check_cancel)
    topology=all(m.is_volume and m.body_count==1 for m in (source,source32,candidate.mesh,candidate32)) and source.euler_number==candidate32.euler_number
    audits=all(report[key]['no_detected_defects'] for key in ('source_audit','source_float32_audit','candidate_float32_audit'))
    report['separation']=separation_guard(source,candidate.mesh,check_cancel=check_cancel)
    report['structurally_qualified']=bool(topology and audits and report['exact_exterior'] and report['exact_connectivity'] and report['vertex_fans'] and report['no_orientation_flip'] and report['separation']['passed'])
    report['choice']='review-candidate' if report['structurally_qualified'] else 'reject'
    report['reasons']=['Independent known-truth proof gates still required.' if report['structurally_qualified'] else 'Full-assembly/source/clearance gate failed; preserve original.']
    intent._atomic(root/'validation.json',intent._json(report,intent.MAX_ARTIFACT_BYTES))
    return report
