"""Source-bound annotated organic candidates. No fixture/semantic labels here.

Fairing and opt-in local polynomial consensus are experiments, not evidence that relief is noise.
Source/GIG remain immutable; all hard graph and annotation locks are enforced.
"""
import json
from pathlib import Path

import numpy as np
from scipy.sparse import coo_matrix, diags
from scipy.sparse.csgraph import dijkstra, connected_components
from scipy.spatial import cKDTree

from . import intent
from .analysis_v3 import geometry_hash
from .autocorrect import Candidate, digest, separation_guard, _vertex_fans


def annotation(source, allowed_vertices, protected_vertices, *, provenance, origin_source_sha256=None):
    result=dict(schema='genie.geometry-region-annotation',version=1,
        source_sha256=geometry_hash(source.vertices,source.faces),
        origin_source_sha256=origin_source_sha256 or geometry_hash(source.vertices,source.faces),
        allowed_vertices=list(allowed_vertices),protected_vertices=list(protected_vertices),provenance=provenance)
    validate_annotation(result,source)
    return result


def validate_annotation(value, source):
    intent._json(value,intent.MAX_GRAPH_BYTES)
    intent._keys(value,'schema version source_sha256 origin_source_sha256 allowed_vertices protected_vertices provenance')
    intent._require(value['schema']=='genie.geometry-region-annotation' and type(value['version']) is int and value['version']==1,'unsupported region annotation')
    intent._hash(value['source_sha256']);intent._hash(value['origin_source_sha256']);intent._text(value['provenance'])
    intent._require(value['source_sha256']==geometry_hash(source.vertices,source.faces),'stale region annotation')
    intent._ids(value['allowed_vertices'],len(source.vertices));intent._ids(value['protected_vertices'],len(source.vertices))
    intent._require(not np.intersect1d(value['allowed_vertices'],value['protected_vertices']).size,'conflicting annotation permissions')


def _policy(profile):
    intent._require(profile.get('schema')=='genie.organic-experiment-profile' and type(profile.get('version')) is int and profile['version']==1,'unsupported organic profile')
    p=profile['selection'];intent._keys(p,'iterations lambda mu erosion_edge_lengths collar_edge_lengths minimum_core maximum_movement_extent_fraction')
    intent._integer(p['iterations'],1,32);intent._integer(p['minimum_core'],8,300000)
    intent._number(p['lambda'],1e-6,1.);intent._number(p['mu'],-1.,-1e-6)
    for key in ('erosion_edge_lengths','collar_edge_lengths'):intent._number(p[key],1e-6,100.)
    intent._number(p['maximum_movement_extent_fraction'],1e-12,.1)
    if 'solver' in profile:
        solver=profile['solver']
        intent._require(type(solver) is dict,'unsupported organic solver')
        extra=' maximum_prediction_sigma maximum_pca_variance_ratio maximum_region_residual_ratio' if solver.get('method') in ('quadratic-mls-robust','cubic-mls-robust','quadratic-mls-consensus') else ''
        intent._keys(solver,'method neighbors radius_extent_fraction minimum_neighbors maximum_condition orientation_backtracks'+extra)
        intent._require(solver['method'] in ('quadratic-mls','quadratic-mls-robust','cubic-mls-robust','quadratic-mls-consensus'),'unsupported organic solver')
        intent._integer(solver['neighbors'],18,512);intent._integer(solver['minimum_neighbors'],12,solver['neighbors'])
        intent._number(solver['radius_extent_fraction'],1e-5,.1);intent._number(solver['maximum_condition'],1.,1e8)
        intent._integer(solver['orientation_backtracks'],1,24)
        if extra:
            intent._number(solver['maximum_prediction_sigma'],1.,10.)
            intent._number(solver['maximum_pca_variance_ratio'],1e-4,.2)
            intent._number(solver['maximum_region_residual_ratio'],1.,10.)
    return p


def plan(source,bundle,binding,annotations,profile,*,check_cancel=lambda:None):
    check_cancel();intent.validate(bundle,source,binding);validate_annotation(annotations,source);p=_policy(profile)
    points=np.asarray(source.vertices);mask=np.zeros(len(points),bool);mask[annotations['allowed_vertices']]=True
    locked=set(annotations['protected_vertices']);regions={r['id']:r for r in bundle.graph['regions']}
    for c in bundle.graph['constraints']:
        if c['hard']:
            if c['kind']=='preserve-source':locked.update(json.loads(bundle.artifacts[regions[c['target']]['support']])['vertices'])
            else:
                intent._require(np.array_equal(c['position'],points[c['vertex']]),'Hard position target conflicts with source-preserving organic operation')
                locked.add(c['vertex'])
    # Explicitly rejected supported regions cannot be implicitly admitted.
    for d in bundle.graph['decisions']:
        if d['choice']=='reject':locked.update(json.loads(bundle.artifacts[regions[d['region']]['support']])['vertices'])
    # The outer attachment collar belongs to annotation permissions. Interior
    # graph pins stay exact without turning every sampled risk into a new ROI
    # boundary whose erosion would silently remove neighboring permissions.
    mask[annotations['protected_vertices']]=False
    edges=source.edges_unique;lengths=np.linalg.norm(points[edges[:,0]]-points[edges[:,1]],axis=1)
    touching=mask[edges].any(axis=1)
    rows=np.r_[edges[:,0],edges[:,1]];cols=np.r_[edges[:,1],edges[:,0]]
    adjacency=coo_matrix((np.ones(len(rows)),(rows,cols)),shape=(len(points),len(points))).tocsr()
    weights=np.zeros(len(points));edge_length=None
    if touching.any():
        edge_length=float(np.median(lengths[touching]));boundary_edges=edges[mask[edges[:,0]]!=mask[edges[:,1]]]
        boundary=np.unique(boundary_edges[mask[boundary_edges]])
        if len(boundary):
            graph=coo_matrix((np.r_[lengths,lengths],(rows,cols)),shape=adjacency.shape).tocsr()
            distance=dijkstra(graph,indices=boundary,directed=False,min_only=True)
            weights=np.clip((distance-edge_length*p['erosion_edge_lengths'])/(edge_length*p['collar_edge_lengths']),0,1)
            weights[~mask]=0;weights=weights*weights*(3-2*weights)
    weights[list(locked)]=0
    degree=np.asarray(adjacency.sum(axis=1)).ravel()
    average=diags(1/np.maximum(degree,1))@adjacency
    return dict(weights=weights,average=average,core=np.flatnonzero(weights>=1-1e-12),
                collar=np.flatnonzero((weights>0)&(weights<1-1e-12)),locked_vertices=len(locked),edge_length=edge_length)


def _quadratic_fit(source,layout,solver,check_cancel):
    """Fit source-only local height polynomials; never consult clean control data.

    Component-local neighborhoods prevent another assembly shell supplying fit
    samples. Physical radius, support and rank checks abstain on weak fits.
    """
    points=np.asarray(source.vertices);target=points.copy();extent=float(max(source.extents))
    _,labels=connected_components(layout['average'],directed=False)
    active=np.flatnonzero(layout['weights']>0);fitted=0;weak=0
    predicted=np.zeros(len(points));scales=np.full(len(points),np.nan);charts=[]
    for label in np.unique(labels[active]):
        members=np.flatnonzero(labels==label);tree=cKDTree(points[members]);ids=active[labels[active]==label]
        k=min(solver['neighbors'],len(members))
        for start in range(0,len(ids),128):
            check_cancel();batch=ids[start:start+128]
            distances,indices=tree.query(points[batch],k=k,distance_upper_bound=extent*solver['radius_extent_fraction'])
            for vertex,distance,index in zip(batch,distances,indices):
                valid=np.isfinite(distance);distance=distance[valid];index=index[valid]
                if len(index)<solver['minimum_neighbors'] or distance[-1]<=extent*1e-12:weak+=1;continue
                scale=distance[-1];local=(points[members[index]]-points[vertex])/scale
                weight=np.exp(-2*(distance/scale)**2);center=np.average(local,axis=0,weights=weight)
                covariance=(local-center).T@(weight[:,None]*(local-center))/weight.sum()
                values,axes=np.linalg.eigh(covariance)
                if values[1]<=1e-10 or values[0]>solver.get('maximum_pca_variance_ratio',.2)*values[1]:weak+=1;continue
                x=local@axes[:,2];y=local@axes[:,1];z=local@axes[:,0]
                design=np.column_stack([np.ones(len(x)),x,y,x*x,x*y,y*y]);w=np.sqrt(weight)
                if solver['method']=='cubic-mls-robust':design=np.column_stack([design,x**3,x*x*y,x*y*y,y**3])
                dimension=design.shape[1]
                coefficients,_,rank,singular=np.linalg.lstsq(design*w[:,None],z*w,rcond=None)
                if rank!=dimension or singular[0]>solver['maximum_condition']*singular[-1]:weak+=1;continue
                if solver['method']!='quadratic-mls':
                    for _ in range(2):
                        residual=z-design@coefficients
                        sigma=max(1.4826*np.median(np.abs(residual-np.median(residual))),extent*1e-12/scale)
                        robust=np.minimum(1.,1.5*sigma/np.maximum(np.abs(residual),1e-30));w=np.sqrt(weight*robust)
                        coefficients,_,rank,singular=np.linalg.lstsq(design*w[:,None],z*w,rcond=None)
                    residual=z-design@coefficients
                    sigma=max(1.4826*np.median(np.abs(residual-np.median(residual))),extent*1e-12/scale)
                    if rank!=dimension or singular[0]>solver['maximum_condition']*singular[-1]:weak+=1;continue
                    scales[vertex]=sigma*scale
                    if solver['method']=='quadratic-mls-consensus':
                        charts.append((members[index],-residual[:,None]*scale*axes[:,0],weight,sigma*scale))
                        continue
                    if abs(coefficients[0])>solver['maximum_prediction_sigma']*sigma:
                        weak+=1;continue
                predicted[vertex]=coefficients[0]*scale
                target[vertex]+=axes[:,0]*(predicted[vertex]*layout['weights'][vertex]);fitted+=1
    region_scale=None
    if solver['method']!='quadratic-mls' and np.isfinite(scales).any():
        # A locally poor model can have a large residual scale and permit its
        # own large bias. The robust region median is measured from this source
        # alone; uncertain fits abstain and remain in independent cohort scores.
        region_scale=float(np.nanmedian(scales))
        unsupported=(scales>solver['maximum_region_residual_ratio']*region_scale)&(np.linalg.norm(target-points,axis=1)>0)
        target[unsupported]=points[unsupported];n=int(unsupported.sum());weak+=n;fitted-=n
        if solver['method']=='quadratic-mls-consensus':
            votes=np.zeros_like(points);mass=np.zeros(len(points))
            for start in range(0,len(charts),128):
                check_cancel()
                for vertices,correction,weight,sigma in charts[start:start+128]:
                    if sigma>solver['maximum_region_residual_ratio']*region_scale:continue
                    valid=(layout['weights'][vertices]>0)&(np.linalg.norm(correction,axis=1)<=solver['maximum_prediction_sigma']*sigma)
                    ids=vertices[valid];w=weight[valid]
                    np.add.at(votes,ids,correction[valid]*w[:,None]);np.add.at(mass,ids,w)
            supported=mass>0
            target[supported]=points[supported]+votes[supported]/mass[supported,None]*layout['weights'][supported,None]
            fitted=int(supported.sum());weak=len(active)-fitted
    return target,dict(method=solver['method'],fitted_vertices=fitted,unsupported_vertices=weak,
                       measured_region_residual_scale=region_scale,
                       scope='Source-only component-local PCA/weighted polynomial height projection; no semantic or truth input')


def constrain_orientation(source,points,backtracks,*,check_cancel=lambda:None):
    """Local backtracking followed by exact rollback; unchanged hard pins stay so.

    Recheck canonical and actual Float32 linear paths after each simultaneous
    local change. Rollback can affect a neighbor, so no unchecked last step is
    accepted. Failure after the bounded solve preserves the complete source.
    """
    import trimesh
    original=np.asarray(source.vertices);delta=np.asarray(points)-original;scale=np.ones(len(original))
    source32=trimesh.Trimesh(original.astype(np.float32).astype(float),source.faces,process=False)
    adjusted=set();steps=0
    for step in range(backtracks*2+1):
        check_cancel();target=original+delta*scale[:,None]
        candidate=trimesh.Trimesh(target,source.faces,process=False)
        candidate32=trimesh.Trimesh(target.astype(np.float32).astype(float),source.faces,process=False)
        bad=(_orientation_minima(source,candidate)<=1e-16)|(_orientation_minima(source32,candidate32)<=1e-16)
        if not bad.any():
            return target,dict(passed=True,adjusted_vertices=len(adjusted),checks=steps+1,
                               source_fallback=False,minimum_scale=float(scale.min()))
        if step==backtracks*2:break
        vertices=np.unique(source.faces[bad]);vertices=vertices[np.linalg.norm(delta[vertices],axis=1)>0]
        if not len(vertices):break
        adjusted.update(vertices.tolist());scale[vertices]=scale[vertices]*.5 if step<backtracks else 0.;steps+=1
    return original.copy(),dict(passed=False,adjusted_vertices=len(adjusted),checks=steps+1,source_fallback=True,minimum_scale=0.)


def propose(source,bundle,binding,annotations,profile,*,check_cancel=lambda:None):
    layout=plan(source,bundle,binding,annotations,profile,check_cancel=check_cancel);p=_policy(profile)
    result=source.copy();points=np.asarray(source.vertices);normal=np.asarray(source.vertex_normals).copy()
    receipt=dict(schema='genie.organic-candidate',version=1,choice='preserve',accepted=False,
        source_sha256=binding['geometry_sha256'],parent_graph=dict(id=bundle.graph['id'],revision=bundle.graph['revision'],sha256=digest(bundle.graph)),
        annotation_sha256=digest(annotations),profile_sha256=digest(profile),core_vertices=layout['core'].tolist(),collar_vertices=layout['collar'].tolist(),
        moved_vertices=[],locked_vertices=layout['locked_vertices'],reasons=[])
    def finish(reason):
        receipt['candidate_sha256']=geometry_hash(result.vertices,result.faces);receipt['reasons'].append(reason)
        return Candidate(result,receipt)
    if len(layout['core'])<p['minimum_core']:return finish('Hard protection/erosion leaves insufficient body core; preserve.')
    current=points.copy();weights=layout['weights'];average=layout['average']
    residual0=np.einsum('ij,ij->i',average@points-points,normal)
    if 'solver' in profile:
        current,receipt['solver']=_quadratic_fit(source,layout,profile['solver'],check_cancel)
        current,orientation=constrain_orientation(source,current,profile['solver']['orientation_backtracks'],check_cancel=check_cancel)
        receipt['orientation_constraints']=[orientation]
        if not orientation['passed']:return finish('No orientation-safe local proposal; preserve.')
    else:
        for _ in range(p['iterations']):
            check_cancel()
            for factor in (p['lambda'],p['mu']):
                residual=np.einsum('ij,ij->i',average@current-current,normal)
                current+=normal*(residual*factor*weights)[:,None]
    movement=np.linalg.norm(current-points,axis=1);ids=np.flatnonzero(movement>0)
    if movement.max()>max(source.extents)*p['maximum_movement_extent_fraction']:
        return finish('Movement exceeds frozen organic profile; preserve.')
    if not len(ids):return finish('No numerical change; preserve.')
    result.vertices=current;contact_frozen=set();history=[]
    for step in range(5):
        check_cancel();guard=separation_guard(source,result,check_cancel=check_cancel,include_pairs=True,swept_axes=True)
        history.append({k:v for k,v in guard.items() if k!='inconclusive_face_pairs'})
        if guard['passed']:break
        if step==4:
            result=source.copy();receipt['contact_checks']=history
            return finish('No qualified clearance after bounded local rollback; preserve.')
        faces=np.asarray(guard['inconclusive_face_pairs'],dtype=int).ravel();vertices=np.unique(source.faces[faces])
        moving=np.linalg.norm(result.vertices[vertices]-points[vertices],axis=1)>0
        vertices=vertices[moving];contact_frozen.update(vertices.tolist());result.vertices[vertices]=points[vertices]
        if 'solver' in profile:
            constrained,orientation=constrain_orientation(source,result.vertices,profile['solver']['orientation_backtracks'],check_cancel=check_cancel)
            receipt['orientation_constraints'].append(orientation);result.vertices=constrained
            if not orientation['passed']:
                result=source.copy();return finish('Contact rollback has no qualified orientation-safe proposal; preserve.')
    current=np.asarray(result.vertices);movement=np.linalg.norm(current-points,axis=1);ids=np.flatnonzero(movement>0)
    receipt['core_vertices']=np.setdiff1d(layout['core'],list(contact_frozen)).tolist()
    receipt['collar_vertices']=np.setdiff1d(layout['collar'],list(contact_frozen)).tolist()
    receipt.update(contact_frozen_vertices=sorted(contact_frozen),contact_checks=history)
    if len(receipt['core_vertices'])<p['minimum_core']:
        result=source.copy();return finish('Contact constraints leave insufficient core; preserve.')
    residual1=np.einsum('ij,ij->i',average@current-current,normal)
    receipt.update(choice='proposal',moved_vertices=ids.tolist(),maximum_movement=float(movement.max()),
        body_normal_residual_rms_before=float(np.sqrt(np.mean(residual0[layout['core']]**2))),
        body_normal_residual_rms_after=float(np.sqrt(np.mean(residual1[layout['core']]**2))))
    return finish('Source-only local polynomial proposal; independent quality proof required.' if 'solver' in profile else 'Annotation-assisted normal fairing proposal; lower residual is not proof of quality.')


def _orientation_minima(source,candidate):
    a=np.asarray(source.triangles);b=np.asarray(candidate.triangles)
    u=a[:,1]-a[:,0];v=a[:,2]-a[:,0];du=(b[:,1]-b[:,0])-u;dv=(b[:,2]-b[:,0])-v
    normal=np.cross(u,v);area=np.linalg.norm(normal,axis=1);normal/=np.maximum(area[:,None],1e-30)
    linear=np.einsum('ij,ij->i',normal,np.cross(du,v)+np.cross(u,dv))
    quadratic=np.einsum('ij,ij->i',normal,np.cross(du,dv))
    minimum=np.minimum(area,area+linear+quadratic)
    t=np.divide(-linear,2*quadratic,out=np.zeros_like(linear),where=quadratic>0)
    interior=(quadratic>0)&(t>0)&(t<1)
    minimum[interior]=np.minimum(minimum[interior],(area+linear*t+quadratic*t*t)[interior])
    return minimum/float(max(source.extents))**2


def orientation_path(source,candidate):
    """Minimize each signed projected triangle area over its full linear path."""
    normalized=_orientation_minima(source,candidate)
    return dict(passed=bool((normalized>1e-16).all()),minimum_projected_double_area_fraction=float(normalized.min()),
                scope='Analytic quadratic minimum of signed projected area on [0,1]; canonical linear vertex trajectory')


def qualify(source,bundle,binding,annotations,profile,candidate,output_dir,*,check_cancel=lambda:None):
    import trimesh
    from .validity_v2 import audit_mesh
    expected=propose(source,bundle,binding,annotations,profile,check_cancel=check_cancel)
    if candidate.receipt!=expected.receipt or not np.array_equal(candidate.mesh.vertices,expected.mesh.vertices) or not np.array_equal(candidate.mesh.faces,expected.mesh.faces):
        raise ValueError('Organic candidate/receipt does not match source/graph/annotations/profile replay')
    report=dict(schema='genie.organic-validation',version=1,source_sha256=binding['geometry_sha256'],candidate_sha256=expected.receipt['candidate_sha256'],
        graph_sha256=digest(bundle.graph),annotation_sha256=digest(annotations),profile_sha256=digest(profile),structurally_qualified=False,choice='preserve',reasons=[])
    if candidate.receipt['choice']!='proposal':report['reasons']=candidate.receipt['reasons'];return report
    root=Path(output_dir);root.mkdir(parents=True,exist_ok=False)
    points=np.asarray(source.vertices);target=np.asarray(candidate.mesh.vertices);moved=np.asarray(candidate.receipt['moved_vertices'],dtype=int)
    outside=np.ones(len(points),bool);outside[moved]=False
    report['exact_exterior']=bool(np.array_equal(points[outside],target[outside]));report['exact_connectivity']=bool(np.array_equal(source.faces,candidate.mesh.faces))
    report['vertex_fans']=bool(_vertex_fans(source) and _vertex_fans(candidate.mesh))
    report['no_orientation_flip']=bool((np.einsum('ij,ij->i',source.face_normals,candidate.mesh.face_normals)>0).all())
    report['orientation_path']=orientation_path(source,candidate.mesh)
    source32=trimesh.Trimesh(np.asarray(points,dtype=np.float32).astype(float),source.faces,process=False)
    candidate32=trimesh.Trimesh(np.asarray(target,dtype=np.float32).astype(float),candidate.mesh.faces,process=False)
    if 'solver' in profile:report['orientation_path_float32']=orientation_path(source32,candidate32)
    for name,mesh in [('source',source),('source_float32',source32),('candidate',candidate.mesh),('candidate_float32',candidate32)]:
        check_cancel();report[name+'_audit']=audit_mesh(mesh,root/(name+'-audit'),check_cancel=check_cancel)
    report['source_components']=int(source.body_count);report['source_euler']=int(source.euler_number)
    topology=all(m.body_count==source.body_count and m.euler_number==source.euler_number and m.is_volume for m in (source32,candidate.mesh,candidate32)) and source.is_volume
    report['topology_preserved']=bool(topology)
    report['separation']=separation_guard(source,candidate.mesh,check_cancel=check_cancel,swept_axes=True)
    audits=all(report[k+'_audit']['no_detected_defects'] for k in ('source','source_float32','candidate','candidate_float32'))
    report['structurally_qualified']=bool(topology and audits and report['exact_exterior'] and report['exact_connectivity'] and report['vertex_fans'] and report['no_orientation_flip'] and report['orientation_path']['passed'] and report['separation']['passed'])
    if 'solver' in profile:report['structurally_qualified'] &= report['orientation_path_float32']['passed']
    report['choice']='review-candidate' if report['structurally_qualified'] else 'reject'
    report['reasons']=['Independent body-quality and detail/reference gates still required.' if report['structurally_qualified'] else 'Whole-assembly/topology/contact gate failed; preserve source.']
    intent._atomic(root/'validation.json',intent._json(report,intent.MAX_ARTIFACT_BYTES))
    return report
