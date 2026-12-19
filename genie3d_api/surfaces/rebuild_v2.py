"""Experimental feature recovery -> constrained layout -> connected SubD fit.

Not a production-generation replacement until the real-object gates qualify.
"""
from copy import deepcopy
import json
from pathlib import Path
import time
import numpy as np
from scipy.sparse import csr_matrix,coo_matrix,eye,vstack
from scipy.sparse.linalg import lsmr

from .features_v2 import recover_target
from .quad_layout_v2 import layout
from .subdivision import build_basis,evaluate,validate,mesh as tessellate,grid_layout,render_resolution


def circle_distance(points,curve):
    axis=np.asarray(curve['normal']);delta=points-curve['center'];height=delta@axis
    radial=delta-height[:,None]*axis;length=np.linalg.norm(radial,axis=1)
    projected=np.asarray(curve['center'])+radial/np.maximum(length[:,None],1e-20)*curve['radius']
    return np.linalg.norm(projected-points,axis=1),projected


def curve_sharp_edges(target,curves):
    """Convert fitted circular boundaries to upstream triangle-edge constraints."""
    if not curves:return None
    threshold=float(max(target.extents))*.004
    curve_match=[]
    for curve in curves:curve_match.append(circle_distance(np.asarray(target.vertices),curve)[0]<threshold)
    edge_types={tuple(sorted(edge)):int(convex) for edge,convex in zip(target.face_adjacency_edges,target.face_adjacency_convex)}
    rows=[]
    for face_id,face in enumerate(target.faces):
        for local in range(3):
            a,b=int(face[local]),int(face[(local+1)%3]);key=tuple(sorted((a,b)))
            if key in edge_types and any(mask[a] and mask[b] for mask in curve_match):rows.append((edge_types[key],face_id,local))
    return rows or None


def attach_features(doc,features,target):
    audit=validate(doc);p=np.asarray(doc['points']);extent=float(max(target.extents));creases=[]
    curves=deepcopy(features.get('curves',[]))
    for curve in curves:curve['control_edges']=[]
    for edge in audit['edges']:
        for curve in curves:
            distance,_=circle_distance(p[list(edge)],curve)
            if distance.max()<extent*.008:
                creases.append({'edge':list(edge),'sharpness':10.});curve['control_edges'].append(list(edge));break
    doc['creases']=creases
    primitives=[{k:v for k,v in feature.items() if k!='support'}|{'source_support_count':len(feature['support'])}
                for feature in features.get('features',[])]
    doc['features']=primitives+curves;validate(doc)
    return doc


def fit(doc,target,output_dir,*,iterations=3,check_cancel=lambda:None,oriented=False,preserve_differentials=False,anchor_source=None,anchor_count=12000,anchor_normal_weight=0.):
    """Sparse inverse fit against an explicit target and optional source anchors.

    Dense-source comparison is diagnostic only; preserving measured relief is
    not the same as establishing a denoised or semantically corrected shape.
    """
    import trimesh,psutil
    external_check=check_cancel
    def guard():
        external_check()
    check_cancel=guard;check_cancel()
    if not np.isfinite(anchor_normal_weight) or not 0<=anchor_normal_weight<=4 or (anchor_normal_weight and anchor_source is None):
        raise ValueError('Normal anchor weight requires dense source evidence and must be0..4')
    root=Path(output_dir);root.mkdir(parents=True,exist_ok=False);topology=validate(doc)
    locations=[];crease_rows=[];crease_edges={tuple(sorted(c['edge'])) for c in doc['creases']};seen_vertices=set();seen_edges=set();boundary_samples=0
    estimated=5*len(doc['faces'])+len(doc['points'])+len(topology['edges'])+10*len(crease_edges)
    crease_parameters=(.1,.3,.5,.7,.9) if estimated<=190000 else (.25,.75)
    for fi,face in enumerate(doc['faces']):
        for u,v in ((.2,.2),(.2,.8),(.8,.2),(.8,.8),(.5,.5)):
            locations.append((fi,u,v));crease_rows.append(False)
        # Surface vertices and shared-edge midpoints are evidence too. Interior
        # samples alone permit unconstrained bulges across thin nearby sheets.
        for vertex,(u,v) in zip(face,((0,0),(1,0),(1,1),(0,1))):
            if vertex not in seen_vertices:
                seen_vertices.add(vertex);locations.append((fi,u,v));crease_rows.append(False);boundary_samples+=1
        for side,edge in enumerate(zip(face,face[1:]+face[:1])):
            key=tuple(sorted(edge))
            if key not in seen_edges:
                seen_edges.add(key);u,v=[(.5,0),(1,.5),(.5,1),(0,.5)][side]
                locations.append((fi,u,v));crease_rows.append(key in crease_edges);boundary_samples+=1
            if tuple(sorted(edge)) not in crease_edges:continue
            for t in crease_parameters:
                u,v=[(t,0),(1,t),(1-t,1),(0,1-t)][side]
                locations.append((fi,u,v));crease_rows.append(True)
    resolution=render_resolution(doc)
    geometry_basis=build_basis(doc,resolution=resolution,work_dir=root/'geometry-basis',check_cancel=check_cancel)
    free_count=len(locations);anchor_report=None;anchor_points=None;anchor_normals=None
    if anchor_source is not None:
        from .detail_v2 import source_anchors
        anchor_locations,anchor_points,anchor_normals,_,anchor_report=source_anchors(doc,anchor_source,geometry_basis,root/'source-anchors',count=anchor_count,check_cancel=check_cancel)
        locations.extend(anchor_locations.tolist());crease_rows.extend([False]*len(anchor_points))
    basis=build_basis(doc,locations,work_dir=root/'basis',check_cancel=check_cancel)
    matrix=csr_matrix((basis['weights'],basis['indices'],basis['offsets']),shape=(len(locations),len(doc['points'])))
    if oriented or anchor_normal_weight:
        du=csr_matrix((basis['du'],basis['indices'],basis['offsets']),shape=matrix.shape)
        dv=csr_matrix((basis['dv'],basis['indices'],basis['offsets']),shape=matrix.shape)
    if oriented:
        from .correspondence_v2 import OrientedTarget
        oriented_target=OrientedTarget(target)
    edges=np.asarray(list(validate(doc)['edges']),dtype=int);n=len(doc['points'])
    rows=np.r_[edges[:,0],edges[:,1]];cols=np.r_[edges[:,1],edges[:,0]]
    adjacency=coo_matrix((np.ones(len(rows)),(rows,cols)),shape=(n,n)).tocsr()
    degrees=np.asarray(adjacency.sum(axis=1)).ravel();laplacian=eye(n,format='csr')-adjacency.multiply(1/degrees[:,None])
    original=np.asarray(doc['points']);current=original.copy();history=[];extent=float(max(target.extents))
    from .validity_v2 import audit
    from .collision_v2 import safe_fit_step
    initial=audit(doc,geometry_basis,root/'initial-validity',check_cancel=check_cancel)
    valid_doc=deepcopy(doc) if initial['no_detected_defects'] else None
    curve_rows=np.asarray(crease_rows);curves=[f for f in doc['features'] if f['kind']=='circle']
    for iteration in range(iterations):
        check_cancel();positions=matrix@current;targets=[];distances=[];supported=[];reassociated=0
        if oriented:
            normals=np.cross(du@current,dv@current);normals/=np.maximum(np.linalg.norm(normals,axis=1)[:,None],1e-30)
        for start in range(0,free_count,128):
            check_cancel()
            end=min(start+128,free_count)
            if oriented:
                q,d,valid,retried=oriented_target.closest(positions[start:end],normals[start:end]);supported.extend(valid);reassociated+=retried
            else:q,d,_=trimesh.proximity.closest_point(target,positions[start:end])
            targets.extend(q);distances.extend(d)
        if anchor_points is not None:
            targets.extend(anchor_points);distances.extend(np.linalg.norm(positions[free_count:]-anchor_points,axis=1));supported.extend([True]*len(anchor_points))
        targets=np.asarray(targets);distances=np.asarray(distances)
        # Crease samples are constrained to fitted feature curves, not arbitrary
        # nearest triangles on either side of a sharp boundary.
        if curves and curve_rows.any():
            selected=positions[curve_rows];best=np.full(len(selected),np.inf);ideal=targets[curve_rows].copy()
            for curve in curves:
                d,q=circle_distance(selected,curve);pick=d<best;best[pick]=d[pick];ideal[pick]=q[pick]
            valid=best<extent*.05;ids=np.flatnonzero(curve_rows)[valid];targets[ids]=ideal[valid]
        scale=max(float(np.median(distances))*3,extent*.002)
        weights=1/np.sqrt(1+(distances/scale)**2);weights[curve_rows]=3.
        if anchor_points is not None:weights[free_count:]=2.
        if oriented:weights[~np.asarray(supported)&~curve_rows]=0
        system=vstack([matrix.multiply(weights[:,None]),laplacian*.15,eye(n,format='csr')*.002],format='csr')
        # Differential regularization preserves measured local shape while
        # fitting the recovered surface. A zero Laplacian RHS shrinks narrow
        # relief even when it is supported by the input geometry.
        regularity_target=laplacian@original if preserve_differentials else np.zeros((n,3))
        rhs=np.vstack([targets*weights[:,None],regularity_target*.15,original*.002])
        if anchor_normal_weight:
            from scipy.sparse import block_diag
            from .detail_v2 import hermite_constraints
            check_cancel()
            hermite=hermite_constraints(du[free_count:],dv[free_count:],anchor_normals,current,
                length_scale=extent*.004*anchor_normal_weight)
            coupled=vstack([block_diag([system]*3,format='csr'),hermite],format='csr')
            coupled_rhs=np.r_[rhs.T.ravel(),np.zeros(hermite.shape[0])]
            check_cancel()
            solved=lsmr(coupled,coupled_rhs,atol=1e-9,btol=1e-9,maxiter=250)[0].reshape(3,n).T
            del coupled,coupled_rhs,hermite
        else:solved=np.column_stack([lsmr(system,rhs[:,axis],atol=1e-9,btol=1e-9,maxiter=250)[0] for axis in range(3)])
        if not np.isfinite(solved).all() or np.linalg.norm(solved-original,axis=1).max()>extent*.15:
            raise ValueError('Inverse subdivision fit exceeded its finite/correction envelope')
        candidate=deepcopy(doc);candidate['points']=solved.tolist()
        # Retain rejected attempts as evidence. They are not delivered surfaces
        # and never replace the last validated document.
        (root/f'attempt-{iteration}.json').write_text(json.dumps(candidate,separators=(',',':')))
        if valid_doc is not None:
            candidate,commit=safe_fit_step(valid_doc,candidate,geometry_basis,root/f'commit-{iteration}',check_cancel=check_cancel)
            valid_doc=candidate
        else:
            quality=audit(candidate,geometry_basis,root/f'candidate-{iteration}',check_cancel=check_cancel)
            commit={'status':'candidate-valid' if quality['no_detected_defects'] else 'candidate-invalid','intersecting_faces':quality['self_intersecting_face_count']}
            if quality['no_detected_defects']:valid_doc=candidate
        current=np.asarray(candidate['points']);history.append({'iteration':iteration,'target_distance_p95_fraction':float(np.percentile(distances,95)/extent),'geometry_commit':commit,
            'oriented_reassociations':reassociated,'unsupported_rows':int(np.count_nonzero(~np.asarray(supported,dtype=bool))) if oriented else 0})
        (root/'attempts.json').write_text(json.dumps({'accepted':False,'iterations':history},indent=2))
    if valid_doc is None:raise ValueError('Inverse subdivision fit did not produce a collision-free limit surface')
    current=np.asarray(valid_doc['points'])
    result=deepcopy(doc);result['points']=current.tolist();validate(result)
    report={'iterations':history,'regularity_weight':.15,'sample_count':len(locations),'basis_nonzeros':len(basis['weights']),
            'canonical_boundary_samples':boundary_samples,
            'curve_constrained_samples':int(curve_rows.sum()),'method':'sparse inverse subdivision against regularized target',
            'limit_surface_validation':'full rendered tessellation; last valid surface retained on rejected updates','oriented_correspondence':oriented,
            'preserve_differentials':preserve_differentials,'source_anchors':anchor_report,'anchor_normal_weight':float(anchor_normal_weight)}
    (root/'fit-report.json').write_text(json.dumps(report,indent=2))
    return result,report


def rebuild(source,output_dir,*,target_quads=800,seed=0,check_cancel=lambda:None,trace_cache=None,field_cache=None,preserve_topology=False,guide_mesh=None,detail_preserve=False):
    import psutil
    def guard():
        check_cancel()
    guard();root=Path(output_dir).resolve();root.mkdir(parents=True,exist_ok=False);started=time.monotonic()
    source.export(root/'original.glb')
    from .proxy_v2 import make_proxy
    analysis,proxy_report=make_proxy(source,root/'analysis',check_cancel=guard)
    target,features=recover_target(analysis,seed=seed,freeform_strength=0. if detail_preserve else 1.,check_cancel=guard)
    if not features['features']:
        from .collision_v2 import safe_fairing
        target,features['collision_guard']=safe_fairing(analysis,target,root/'target-collisions',check_cancel=guard)
    guard();target.export(root/'target.glb')
    (root/'features.json').write_text(json.dumps(features,indent=2))
    sharp=curve_sharp_edges(target,features['curves'])
    doc,layout_report=layout(target,root/'layout',target_quads=target_quads,
                            mechanical=bool(features['features']),sharp_edges=sharp,check_cancel=guard,trace_cache=trace_cache,field_cache=field_cache,preserve_topology=preserve_topology,guide_mesh=guide_mesh)
    if layout_report['boundary_edges'] or layout_report['euler_number']!=source.euler_number:
        raise ValueError('New layout changed closed source topology; proposal remains unqualified')
    doc=attach_features(doc,features,target)
    result,fit_report=fit(doc,target,root/'fit',preserve_differentials=detail_preserve,check_cancel=guard)
    resolution=render_resolution(result)
    basis=build_basis(result,resolution=resolution,work_dir=root/'tessellation',check_cancel=guard)
    proposal=tessellate(result,basis);proposal.export(root/'proposal.glb')
    welded=proposal.copy();welded.merge_vertices(merge_norm=True,merge_tex=True)
    report=dict(status='proposal',accepted=False,reason='Reconstruction quality and self-intersections not yet qualified',
        detail_preserve=detail_preserve,source_euler=int(source.euler_number),euler=int(welded.euler_number),watertight=bool(welded.is_watertight),
        oriented_volume=bool(welded.is_volume),controls=len(result['points']),base_quads=len(result['faces']),
        render_triangles=len(proposal.faces),features=len(result['features']),crease_edges=len(result['creases']),
        elapsed_seconds=time.monotonic()-started,analysis=proxy_report,layout=layout_report,fit=fit_report)
    (root/'document.json').write_text(json.dumps(result,separators=(',',':')))
    (root/'report.json').write_text(json.dumps(report,indent=2));return result,basis,proposal,report


def rebuild_components(source,output_dir,*,target_quads=4000,seed=0,check_cancel=lambda:None,trace_cache=None,field_cache=None,preserve_topology=False,guide_root=None,detail_preserve=False):
    """Reconstruct every component independently, retaining source frame/identity.

    Tiny closed shells use triangle-to-quad refinement rather than dropping them
    or asking a field tracer to solve a mesh with only a handful of triangles.
    They remain proposals and still require the same whole-object validation.
    """
    import trimesh
    from .subdivision import document
    root=Path(output_dir).resolve();root.mkdir(parents=True,exist_ok=False)
    source.export(root/'original.glb')
    points,inverse=np.unique(np.asarray(source.vertices),axis=0,return_inverse=True)
    analysis=trimesh.Trimesh(points,inverse[source.faces],process=False)
    parts=list(analysis.split(only_watertight=False));total=sum(p.area for p in parts)
    inventory=[dict(id=f'part-{i}',vertices=len(p.vertices),triangles=len(p.faces),euler=int(p.euler_number),
                    watertight=bool(p.is_watertight),oriented_volume=bool(p.is_volume)) for i,p in enumerate(parts)]
    (root/'components.json').write_text(json.dumps(inventory,indent=2))
    documents=[];proposals=[];reports=[]
    for i,part in enumerate(parts):
        check_cancel();folder=root/f'part-{i}'
        if len(part.faces)>=200:
            cached=Path(trace_cache)/f'part-{i}/layout' if trace_cache is not None else None
            field=Path(field_cache)/f'part-{i}/layout' if field_cache is not None else None
            guide=Path(guide_root)/f'part-{i}/layout' if guide_root is not None else None
            doc,basis,proposal,report=rebuild(part,folder,target_quads=max(32,round(target_quads*part.area/total)),seed=seed,check_cancel=check_cancel,trace_cache=cached,field_cache=field,preserve_topology=preserve_topology,guide_mesh=guide,detail_preserve=detail_preserve)
        else:
            folder.mkdir();part.export(folder/'original.glb');vertices=part.vertices.tolist();edges={};quads=[]
            for face in part.faces:
                center=len(vertices);vertices.append(part.vertices[face].mean(axis=0).tolist());middle=[]
                for a,b in zip(face,np.roll(face,-1)):
                    key=tuple(sorted((int(a),int(b))))
                    if key not in edges:edges[key]=len(vertices);vertices.append(((part.vertices[a]+part.vertices[b])*.5).tolist())
                    middle.append(edges[key])
                for j,v in enumerate(face):quads.append([int(v),middle[j],center,middle[j-1]])
            doc=document(vertices,quads,identity=f'part-{i}');doc['features']=[]
            basis=build_basis(doc,resolution=6,work_dir=folder/'tessellation',check_cancel=check_cancel)
            proposal=tessellate(doc,basis);proposal.export(folder/'proposal.glb')
            (folder/'document.json').write_text(json.dumps(doc,separators=(',',':')))
            report=dict(status='proposal',accepted=False,method='small-component connected quad refinement',
                        controls=len(doc['points']),base_quads=len(doc['faces']),source_euler=int(part.euler_number))
        doc['source_component']=f'part-{i}';documents.append(doc);proposals.append(proposal);reports.append(report)
    scene=trimesh.Scene()
    for i,p in enumerate(proposals):scene.add_geometry(p,node_name=f'part-{i}',geom_name=f'part-{i}')
    scene.export(root/'proposal.glb')
    report=dict(status='proposal',accepted=False,source_components=inventory,rebuilt_components=len(documents),components=reports,
                reason='Whole-object feature, deviation, intersection and visual gates remain required')
    (root/'documents.json').write_text(json.dumps(documents,separators=(',',':')))
    (root/'report.json').write_text(json.dumps(report,indent=2))
    return documents,proposals,report
