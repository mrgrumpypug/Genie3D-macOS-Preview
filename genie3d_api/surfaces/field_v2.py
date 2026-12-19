"""Transfer solved cross-field evidence without transferring destructive cleanup.

The native documented .rosy input path imports only directions and preserves
the caller's verified closed mesh. This is not geometry/solid reconstruction.
"""
import hashlib,json
from pathlib import Path
import numpy as np


def read_triangles(path):
    import trimesh
    path=Path(path)
    if path.stat().st_size>80*1024**2:raise ValueError('Field mesh input exceeds file budget')
    vertices=[];faces=[]
    with path.open() as stream:
        for line in stream:
            row=line.split()
            if not row:continue
            if row[0]=='v':vertices.append([float(x) for x in row[1:4]])
            elif row[0]=='f':
                if len(row)!=4:raise ValueError('Field transfer requires triangular faces in native order')
                faces.append([int(x.split('/')[0])-1 for x in row[1:]])
    p=np.asarray(vertices);f=np.asarray(faces,dtype=int)
    if not len(f) or len(f)>500000 or not np.isfinite(p).all() or f.min()<0 or f.max()>=len(p):raise ValueError('Invalid field-transfer mesh')
    return trimesh.Trimesh(p,f,process=False)


def tangent_directions(vectors,donor_normals,recipient_normals):
    """Project the best quarter-turn representative of each unoriented cross."""
    a=np.asarray(vectors,dtype=float);b=np.cross(donor_normals,a)
    a=a-np.einsum('ij,ij->i',a,recipient_normals)[:,None]*recipient_normals
    b=b-np.einsum('ij,ij->i',b,recipient_normals)[:,None]*recipient_normals
    use_b=np.linalg.norm(a,axis=1)<.5;result=np.where(use_b[:,None],b,a)
    lengths=np.linalg.norm(result,axis=1)
    if not np.isfinite(result).all() or (lengths<1e-8).any():raise ValueError('Unsupported tangent field transfer')
    return result/lengths[:,None]


def topology_guides(source,failed_trace,*,rings=2,check_cancel=lambda:None):
    """Partition a small failed trace region using existing source edges only.

    No hole is filled and no vertex moves. These layout guides are not physical
    creases; subdivision feature sharpness is still derived separately.
    """
    import trimesh
    failed_trace=Path(failed_trace);folder=failed_trace if failed_trace.is_dir() else failed_trace.parent
    kind='trace boundary'
    cap=.002
    if failed_trace.is_dir() and (folder/'mesh.npz').exists() and (folder/'native.json').exists():
        failure=json.loads((folder/'native.json').read_text());ids=set(failure['self_intersecting_faces'])
        for key in ('coplanar_overlap_pairs','shared_edge_foldover_pairs'):
            for a,b in failure[key]:ids.add(a);ids.add(b)
        if not ids:raise ValueError('No failed limit-surface region to localize')
        data=np.load(folder/'mesh.npz',allow_pickle=False);query=data['vertices'][data['faces'][sorted(ids)]].mean(axis=1)
        failed_trace=folder/'mesh.npz';kind='limit-surface collision';cap=.01;boundary=[]
    else:
        if failed_trace.is_dir():failed_trace=folder/'source_rem_p0.obj'
        trace=read_triangles(failed_trace);counts=np.bincount(trace.edges_unique_inverse,minlength=len(trace.edges_unique))
        boundary=trace.edges_unique[counts==1]
        if len(boundary):query=trace.vertices[np.unique(boundary)]
    if not len(boundary) and kind!='limit-surface collision':
        from .quad_layout_v2 import read_quads
        candidates=sorted(folder.glob('*_quadrangulation.obj'))
        if not candidates:raise ValueError('No failed layout region to localize')
        failed_trace=candidates[-1];points,quads=read_quads(failed_trace)
        _,inverse,counts=np.unique(np.sort(quads,axis=1),axis=0,return_inverse=True,return_counts=True)
        bad=counts[inverse]>1
        if not bad.any():raise ValueError('No duplicate-quad region to localize')
        query=points[np.unique(quads[bad])];kind='duplicate quad'
    _,distance,face_ids=trimesh.proximity.closest_point(source,query)
    extent=float(max(source.extents))
    if distance.max()>extent*cap:raise ValueError('Failed layout region does not correspond to the source surface')
    region=np.zeros(len(source.faces),bool);region[face_ids]=True;pairs=source.face_adjacency
    for _ in range(rings):
        check_cancel();touch=region[pairs].any(axis=1);region[pairs[touch].ravel()]=True
    area_fraction=float(source.area_faces[region].sum()/source.area)
    if region.sum()>max(64,len(source.faces)*.03) or area_fraction>.03:raise ValueError('Failed trace region exceeds bounded partition-guide budget')
    edges=set()
    for face in source.faces[region]:
        for a,b in zip(face,np.roll(face,-1)):edges.add(tuple(sorted((int(a),int(b)))))
    rows=[]
    for fi,face in enumerate(source.faces):
        for local,(a,b) in enumerate(zip(face,np.roll(face,-1))):
            if tuple(sorted((int(a),int(b)))) in edges:rows.append((1,fi,local))
    return rows,dict(kind='layout partition guides; not physical creases',failure_kind=kind,source_faces=int(region.sum()),
        source_area_fraction=area_fraction,guide_edges=len(edges),rings=rings,max_boundary_correspondence_fraction=float(distance.max()/extent),
        correspondence_cap_fraction=cap,
        source_geometry_displacement=0.,failed_trace_sha256=hashlib.sha256(Path(failed_trace).read_bytes()).hexdigest())


def transfer(source_path,donor_folder,output_dir,*,check_cancel=lambda:None):
    import trimesh
    import psutil
    def guard():
        check_cancel()
    guard()
    source_path=Path(source_path);donor_folder=Path(donor_folder);root=Path(output_dir).resolve();root.mkdir(parents=True,exist_ok=False)
    # Reuse only the solved field for the exact source, never another shape's
    # directions or a failed quadrangulation. Keep all donor geometry on disk.
    if source_path.read_bytes()!=(donor_folder/'source.obj').read_bytes():raise ValueError('Solved-field donor source differs')
    source=read_triangles(source_path);donor=read_triangles(donor_folder/'source_rem.obj')
    if not source.is_watertight or not source.is_winding_consistent:raise ValueError('External-field input must be closed and oriented')
    field_path=donor_folder/'source_rem.rosy'
    with field_path.open() as stream:
        count=int(stream.readline());order=int(stream.readline());vectors=np.loadtxt(stream)
    if count!=len(donor.faces) or order!=4 or vectors.shape!=(count,3) or not np.isfinite(vectors).all():raise ValueError('Invalid donor4ROSY layout')
    vectors/=np.maximum(np.linalg.norm(vectors,axis=1)[:,None],1e-30)
    ids=[];distances=[];centers=source.triangles_center
    for start in range(0,len(centers),128):
        guard();_,d,f=trimesh.proximity.closest_point(donor,centers[start:start+128]);ids.extend(f);distances.extend(d)
    ids=np.asarray(ids);distances=np.asarray(distances);extent=float(max(source.extents))
    if np.quantile(distances,.95)>extent*.001 or distances.max()>extent*.01:raise ValueError('Solved-field evidence exceeds transfer envelope')
    mapped=tangent_directions(vectors[ids],donor.face_normals[ids],source.face_normals)
    path=root/'mapped.rosy'
    with path.open('w') as stream:
        stream.write(f'{len(source.faces)}\n4\n');np.savetxt(stream,mapped,fmt='%.17g')
    np.savez(root/'correspondence.npz',source_face_centers=centers,donor_face_ids=ids,distances=distances)
    report=dict(method='native4ROSY import; geometry cleanup excluded',source_faces=len(source.faces),
        source_euler=int(source.euler_number),geometry_displacement=0.,
        p95_distance_fraction=float(np.quantile(distances,.95)/extent),max_distance_fraction=float(distances.max()/extent),
        maximum_tangency_residual=float(np.abs(np.einsum('ij,ij->i',mapped,source.face_normals)).max()),
        donor_sha256={name:hashlib.sha256((donor_folder/name).read_bytes()).hexdigest() for name in ('source.obj','source_rem.obj','source_rem.rosy')})
    (root/'report.json').write_text(json.dumps(report,indent=2));return path,report
