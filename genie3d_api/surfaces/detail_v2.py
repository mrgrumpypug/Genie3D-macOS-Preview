"""Source-to-surface feature evidence for experimental adaptive spline fits."""
import json
from pathlib import Path
import numpy as np
import trimesh
from .subdivision import mesh as surface_mesh


def hermite_constraints(du,dv,normals,points,*,length_scale):
    """Couple XYZ controls so both surface tangents follow supported normals.

    Position anchors alone underweight a tiny ridge's slope. These soft rows
    constrain n·dS/du=n·dS/dv=0, normalized by current tangent length. They do
    not offset the surface, infer features or replace collision acceptance.
    """
    from scipy.sparse import hstack,vstack
    normals=np.asarray(normals,dtype=float);points=np.asarray(points,dtype=float)
    if not np.isfinite(length_scale) or length_scale<=0 or du.shape!=dv.shape or du.shape[0]!=len(normals):
        raise ValueError('Invalid Hermite derivative constraint dimensions/scale')
    if normals.shape!=(du.shape[0],3) or not np.isfinite(normals).all() or points.shape!=(du.shape[1],3):
        raise ValueError('Invalid Hermite normals/control positions')
    lengths=np.linalg.norm(normals,axis=1)
    if np.any(lengths<1e-10):raise ValueError('Unsupported zero source normal')
    normals=normals/lengths[:,None];rows=[]
    for derivative in (du,dv):
        tangent_length=np.linalg.norm(derivative@points,axis=1)
        scale=length_scale/np.maximum(tangent_length,length_scale*.25)
        rows.append(hstack([derivative.multiply((scale*normals[:,axis])[:,None]) for axis in range(3)],format='csr'))
    return vstack(rows,format='csr')


def source_anchors(doc,target,basis,output_dir,*,count=12000,check_cancel=lambda:None):
    import psutil
    if not 64<=count<=24000:raise ValueError('Invalid bounded source anchor count')
    root=Path(output_dir);root.mkdir(parents=True,exist_ok=False)
    # Area sampling alone misses tiny relief. Weight persistent adjacent normal
    # changes, with a finite cap so a single bad triangle cannot take the budget.
    saliency=np.zeros(len(target.faces));angles=target.face_adjacency_angles
    for side in (0,1):np.maximum.at(saliency,target.face_adjacency[:,side],angles)
    scale=max(float(np.percentile(saliency,75)),np.radians(3))
    weights=target.area_faces*(1+np.minimum(saliency/scale,8)**2)
    points,faces=trimesh.sample.sample_surface(target,count,face_weight=weights,seed=20261107)
    bary=trimesh.triangles.points_to_barycentric(target.triangles[faces],points)
    normals=np.einsum('bi,bij->bj',bary,target.vertex_normals[target.faces[faces]])
    normals/=np.maximum(np.linalg.norm(normals,axis=1)[:,None],1e-30)
    current=surface_mesh(doc,basis);closest=[];distances=[];triangles=[]
    for start in range(0,len(points),128):
        check_cancel();q,d,f=trimesh.proximity.closest_point(current,points[start:start+128]);closest.extend(q);distances.extend(d);triangles.extend(f)
    triangles=np.asarray(triangles);bary=trimesh.triangles.points_to_barycentric(current.triangles[triangles],closest)
    uv=np.einsum('bi,bij->bj',bary,basis['locations'][current.faces[triangles],1:])
    native_normals=np.einsum('bi,bij->bj',bary,current.vertex_normals[current.faces[triangles]])
    native_normals/=np.maximum(np.linalg.norm(native_normals,axis=1)[:,None],1e-30)
    dot=np.einsum('bi,bi->b',normals,native_normals);supported=dot>.25
    parent=triangles//(2*basis['resolution']**2);locations=np.column_stack([parent,np.clip(uv,0,1)])
    error=np.arccos(np.clip(dot,-1,1))/np.radians(20)+np.asarray(distances)/(max(target.extents)*.005)
    totals=np.bincount(parent[supported],weights=error[supported],minlength=len(doc['faces']))
    counts=np.bincount(parent[supported],minlength=len(doc['faces']));scores=totals/np.maximum(counts,1)
    np.savez(root/'anchors.npz',locations=locations,points=points,normals=normals,source_faces=faces,supported=supported,distances=distances,face_scores=scores)
    report=dict(requested=count,supported=int(supported.sum()),opposite_or_unsupported=int((~supported).sum()),
                method='Capped source normal-change sampling; fixed oriented source-to-native UV correspondence',
                warning='Source evidence only, not semantic features or noise/detail ground truth')
    (root/'report.json').write_text(json.dumps(report,indent=2))
    if supported.sum()<64:raise ValueError('Insufficient orientation-consistent source detail anchors')
    return locations[supported],points[supported],normals[supported],scores,report
