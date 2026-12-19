"""Measured, topology-preserving analysis proxy; immutable source stays on disk."""
import json
from pathlib import Path
import sys
import numpy as np


def make_proxy(source,output_dir,*,maximum_faces=40000,check_cancel=lambda:None):
    import trimesh
    from .quad_layout_v2 import run
    root=Path(output_dir).resolve();root.mkdir(parents=True,exist_ok=False)
    report=dict(source_triangles=len(source.faces),maximum_faces=maximum_faces)
    if len(source.faces)<=maximum_faces:
        report.update(method='original analysis geometry',proxy_triangles=len(source.faces),maximum_sampled_distance_fraction=0.)
        (root/'report.json').write_text(json.dumps(report,indent=2));return source.copy(),report
    np.savez(root/'source.npz',vertices=source.vertices,faces=source.faces)
    report['worker']=run([sys.executable,Path(__file__).resolve(),root/'source.npz',root/'proxy.npz',str(maximum_faces)],root/'worker.log',120,check_cancel)
    data=np.load(root/'proxy.npz',allow_pickle=False);proxy=trimesh.Trimesh(data['vertices'],data['faces'],process=False)
    proxy.remove_unreferenced_vertices()
    if len(proxy.faces)>maximum_faces*1.1:raise ValueError('Topology preservation prevented the bounded proxy density')
    if not proxy.is_watertight or not proxy.is_winding_consistent or proxy.euler_number!=source.euler_number:
        raise ValueError('Analysis proxy changed closed source topology')
    extent=float(max(source.extents));distances=[]
    for a,b in ((source,proxy),(proxy,source)):
        points,faces=trimesh.sample.sample_surface(a,4096,seed=20261107)
        # Save provenance of every sampled proxy/source comparison.
        targets=[];ds=[];nearest=[]
        for start in range(0,len(points),128):
            check_cancel();q,d,f=trimesh.proximity.closest_point(b,points[start:start+128]);targets.extend(q);ds.extend(d);nearest.extend(f)
        key='source-to-proxy' if a is source else 'proxy-to-source'
        np.savez(root/(key+'.npz'),points=points,source_faces=faces,nearest_points=targets,distances=ds,target_faces=nearest)
        distances.extend(ds)
    p95=float(np.quantile(distances,.95)/extent);maximum=float(max(distances)/extent)
    report.update(method='MeshLab quadric collapse; topology/boundary/normal preservation requested',proxy_triangles=len(proxy.faces),
                  euler=int(proxy.euler_number),p95_sampled_distance_fraction=p95,maximum_sampled_distance_fraction=maximum,
                  qualification='8192 fixed-seed surface samples; not a Hausdorff bound or protected-detail certification')
    proxy.export(root/'proxy.glb');(root/'report.json').write_text(json.dumps(report,indent=2))
    if p95>.003 or maximum>.01:raise ValueError('Analysis proxy exceeds its sampled deviation envelope')
    return proxy,report


if __name__=='__main__':
    import pymeshlab
    data=np.load(sys.argv[1],allow_pickle=False);ms=pymeshlab.MeshSet()
    ms.add_mesh(pymeshlab.Mesh(vertex_matrix=data['vertices'],face_matrix=data['faces'].astype(np.int32)))
    ms.meshing_decimation_quadric_edge_collapse(targetfacenum=int(sys.argv[3]),preservetopology=True,
        preserveboundary=True,preservenormal=True,optimalplacement=True,planarquadric=True,autoclean=False)
    mesh=ms.current_mesh();np.savez(sys.argv[2],vertices=mesh.vertex_matrix(),faces=mesh.face_matrix())
