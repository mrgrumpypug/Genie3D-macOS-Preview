"""Bounded tessellation audit using the already pinned MeshLab/VCG runtime.

Floating-point intersection detection is evidence, not an exact solid proof.
Run the native filter in a disposable process; never ignore its exit status.
"""
import json
from pathlib import Path
import sys
import time
import numpy as np


def stitch(doc, basis):
    """Join only samples with the same topological identity, never nearby parts."""
    import trimesh
    from .subdivision import evaluate, grid_layout
    points=evaluate(doc,basis)['positions'];r=basis['resolution'];n=r+1
    canonical={};vertices=[];mapping=[];gap=0.
    for fi,face in enumerate(doc['faces']):
        for i in range(n):
            for j in range(n):
                corner={(0,0):face[0],(r,0):face[1],(r,r):face[2],(0,r):face[3]}.get((i,j))
                if corner is not None:key=('v',corner)
                else:
                    edge=None
                    if j==0:edge=(face[0],face[1],i)
                    elif i==r:edge=(face[1],face[2],j)
                    elif j==r:edge=(face[2],face[3],r-i)
                    elif i==0:edge=(face[3],face[0],r-j)
                    if edge:
                        a,b,t=edge;key=('e',min(a,b),max(a,b),t if a<b else r-t)
                    else:key=('f',fi,i,j)
                point=points[fi*n*n+i*n+j]
                if key not in canonical:canonical[key]=len(vertices);vertices.append(point)
                index=canonical[key];gap=max(gap,float(np.linalg.norm(point-vertices[index])));mapping.append(index)
    extent=float(np.ptp(points,axis=0).max())
    if gap>extent*1e-6:raise ValueError('Shared surface samples exceed the seam tolerance')
    faces=np.asarray(mapping)[grid_layout(doc,r)['triangles'].reshape(-1,3)]
    result=trimesh.Trimesh(vertices,faces,process=False)
    return result,{'join':'topological sample identity','maximum_shared_sample_gap':gap,'extent':extent}


def native_audit(vertices,faces):
    import importlib.metadata
    import pymeshlab
    import trimesh
    mesh=trimesh.Trimesh(vertices,faces,process=False)
    ms=pymeshlab.MeshSet();ms.add_mesh(pymeshlab.Mesh(vertex_matrix=np.asarray(vertices,dtype=float),face_matrix=np.asarray(faces,dtype=np.int32)))
    ms.compute_selection_by_self_intersections_per_face()
    selected=np.flatnonzero(ms.current_mesh().face_selection_array())
    coplanar=coplanar_overlaps(mesh)
    # VCG skips shared-edge triangle pairs. Distinct planes meet on that edge;
    # coplanar triangles on the same side overlap and need a separate check.
    pairs=mesh.face_adjacency
    folded=np.zeros(len(pairs),bool)
    if len(pairs):
        dot=np.einsum('ij,ij->i',mesh.face_normals[pairs[:,0]],mesh.face_normals[pairs[:,1]])
        folded=dot<(-1+1e-10)
    degenerate=np.flatnonzero(mesh.area_faces<=max(mesh.extents)**2*1e-16)
    return dict(engine='PyMeshLab/VCG SelfIntersections',version=importlib.metadata.version('pymeshlab'),
        triangles=len(faces),self_intersecting_face_count=len(selected),self_intersecting_faces=selected.tolist(),
        shared_edge_foldover_pairs=pairs[folded].tolist(),degenerate_face_count=len(degenerate),
        coplanar_overlap_pairs=coplanar,
        watertight=bool(mesh.is_watertight),winding_consistent=bool(mesh.is_winding_consistent),oriented_volume=bool(mesh.is_volume),euler=int(mesh.euler_number),
        no_detected_defects=bool(not len(selected) and not folded.any() and not len(degenerate) and not coplanar),
        precision='floating point; finite tessellation, not exact limit-surface solid certification')


def coplanar_overlaps(mesh):
    """Fill VCG's coplanar blind spot using a spatial index and strict 2D SAT.

    Shared edges/vertices are allowed. Positive-area overlap is not. Normalize
    coordinates so the stated tolerances do not depend on model units.
    """
    from rtree.index import Index,Property
    extent=float(max(mesh.extents))
    triangles=(mesh.triangles-mesh.bounds[0])/extent
    lo=triangles.min(axis=1);hi=triangles.max(axis=1)
    properties=Property();properties.dimension=3
    index=Index(((i,tuple(np.r_[a,b]),None) for i,(a,b) in enumerate(zip(lo,hi))),properties=properties)
    normal=mesh.face_normals;found=[]
    for start in range(0,len(triangles),128):
        end=min(start+128,len(triangles))
        ids,counts=index.intersection_v(np.ascontiguousarray(lo[start:end]-1e-12),np.ascontiguousarray(hi[start:end]+1e-12))
        if len(ids)>1000000:raise RuntimeError('Coplanar audit spatial candidate budget exceeded; no certification')
        left=np.repeat(np.arange(start,end),counts.astype(np.int64));right=ids.astype(np.int64)
        keep=right>left;left=left[keep];right=right[keep]
        if not len(left):continue
        dot=np.abs(np.einsum('ij,ij->i',normal[left],normal[right]));keep=dot>1-1e-10
        left=left[keep];right=right[keep]
        delta=triangles[right]-triangles[left,0,None,:]
        keep=np.max(np.abs(np.einsum('bni,bi->bn',delta,normal[left])),axis=1)<1e-10
        left=left[keep];right=right[keep]
        if not len(left):continue
        a=triangles[left];b=triangles[right]
        # Drop the largest normal coordinate for a non-singular 2D projection.
        drop=np.abs(normal[left]).argmax(axis=1)
        axes=np.array([[1,2],[0,2],[0,1]])[drop]
        a=np.take_along_axis(a,axes[:,None,:],axis=2);b=np.take_along_axis(b,axes[:,None,:],axis=2)
        edges=np.concatenate([np.roll(a,-1,axis=1)-a,np.roll(b,-1,axis=1)-b],axis=1)
        direction=np.stack([-edges[:,:,1],edges[:,:,0]],axis=2)
        direction/=np.maximum(np.linalg.norm(direction,axis=2)[:,:,None],1e-30)
        pa=np.einsum('bvi,bni->bnv',a,direction);pb=np.einsum('bvi,bni->bnv',b,direction)
        overlaps=np.minimum(pa.max(axis=2),pb.max(axis=2))-np.maximum(pa.min(axis=2),pb.min(axis=2))
        keep=np.all(overlaps>1e-12,axis=1)
        found.extend(np.column_stack([left[keep],right[keep]]).tolist())
        if len(found)>50000:raise RuntimeError('Coplanar intersection report budget exceeded; no certification')
    index.close();return found


def audit_mesh(mesh,output_dir,*,check_cancel=lambda:None):
    import psutil
    import subprocess
    from .quad_layout_v2 import terminate_tree
    check_cancel()
    root=Path(output_dir).resolve();root.mkdir(parents=True,exist_ok=False)
    if len(mesh.faces)>500000 or not np.isfinite(mesh.vertices).all():raise ValueError('Intersection mesh exceeds its finite triangle budget')
    np.savez(root/'mesh.npz',vertices=mesh.vertices,faces=mesh.faces)
    started=time.monotonic();peak=0;minimum=psutil.virtual_memory().available
    with (root/'worker.log').open('wb') as log:
        proc=subprocess.Popen([sys.executable,str(Path(__file__).resolve()),str(root/'mesh.npz'),str(root/'native.json')],stdout=log,stderr=log,
                              creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        try:
            while proc.poll() is None:
                check_cancel();minimum=min(minimum,psutil.virtual_memory().available)
                try:
                    parent=psutil.Process(proc.pid)
                    owned=[parent,*parent.children(recursive=True)]
                    peak=max(peak,sum(p.memory_info().rss for p in owned if p.is_running()))
                except psutil.NoSuchProcess:pass
                if time.monotonic()-started>120:raise TimeoutError('Intersection audit exceeded120seconds; no certification')
                time.sleep(.1)
            if proc.returncode:raise RuntimeError(f'Intersection audit exited{proc.returncode}; no certification')
        finally:
            if proc.poll() is None:terminate_tree(proc)
    report=json.loads((root/'native.json').read_text());report.update(seconds=time.monotonic()-started,
        peak_sampled_rss_bytes=peak,minimum_available_ram_bytes=minimum)
    (root/'report.json').write_text(json.dumps(report,indent=2));return report


def audit(doc,basis,output_dir,*,check_cancel=lambda:None):
    from .subdivision import validate
    topology=validate(doc)
    check_cancel();mesh,seam=stitch(doc,basis)
    mesh.vertices=np.asarray(mesh.vertices,dtype=np.float32).astype(float)
    report=audit_mesh(mesh,output_dir,check_cancel=check_cancel);report['seam']=seam
    report['position_precision']='Float32 rendered/exported tessellation, topological seam identities'
    report['topology_preserved']=bool(report['euler']==topology['euler_number'] and report['winding_consistent'] and
                                    (topology['boundary_edges']!=0 or report['watertight']))
    report['no_detected_defects']=bool(report['no_detected_defects'] and report['topology_preserved'])
    (Path(output_dir)/'report.json').write_text(json.dumps(report,indent=2));return report


if __name__=='__main__':
    data=np.load(sys.argv[1],allow_pickle=False)
    result=native_audit(data['vertices'],data['faces'])
    Path(sys.argv[2]).write_text(json.dumps(result,indent=2))
