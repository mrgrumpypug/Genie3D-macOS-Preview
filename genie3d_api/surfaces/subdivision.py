"""Version2 subdivision proof: shared native/browser basis, not a mesh fitter.

No generation route accepts v2 until reconstruction and persistence gates qualify.
"""
from __future__ import annotations
from collections import defaultdict
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import struct
import subprocess
import time
import uuid

import numpy as np

ROOT=Path(__file__).resolve().parents[2]
REVISION='1d90921ea32b9dcae31d30b907cbacefc0c616bf'
METADATA_KEY='genie_surface_v2'
# One experimental control level has explicit, bounded sample/control caps.
# Transfer/stencil limits are representation bounds, not host-RAM admission.
MAX_POINTS=20000
MAX_FACES=20000
MAX_SAMPLES=300000


def render_resolution(doc):
    # Keep roughly the same face-space sampling after a full control level;
    # retaining the old row budget would make the actual baked mesh coarser.
    budget=280000 if len(doc['faces'])>10000 else 180000
    return max(2,min(12,int(np.sqrt(budget/len(doc['faces'])))-1))


def document(points, faces, creases=(), *, identity=None):
    value=dict(version=2,representation='catmull-clark',id=identity or str(uuid.uuid4()),revision=0,
        points=np.asarray(points,dtype=float).tolist(),faces=np.asarray(faces,dtype=int).tolist(),
        vertex_ids=[f'v{i}' for i in range(len(points))],face_ids=[f'f{i}' for i in range(len(faces))],
        creases=[{'edge':[int(a),int(b)],'sharpness':float(s)} for a,b,s in creases],pins=[],features=[],
        calibration={'unit':'model','scale':1.},evaluator={'name':'OpenSubdiv','revision':REVISION,
            'boundary':'edge-only','crease':'uniform','isolation':4})
    validate(value);return value


def validate(doc):
    if not isinstance(doc,dict) or doc.get('version')!=2 or doc.get('representation')!='catmull-clark':
        raise ValueError('Expected version2 Catmull-Clark document')
    if not isinstance(doc.get('id'),str) or not 1<=len(doc['id'])<=128 or type(doc.get('revision')) is not int or doc['revision']<0:
        raise ValueError('Invalid surface identity/revision')
    points=np.asarray(doc.get('points'),dtype=float)
    if points.ndim!=2 or points.shape[1]!=3 or not 4<=len(points)<=MAX_POINTS or not np.isfinite(points).all() or abs(points).max()>1e10:
        raise ValueError('Invalid or excessive control positions')
    faces=doc.get('faces')
    if not isinstance(faces,list) or not 1<=len(faces)<=MAX_FACES:raise ValueError('Invalid face budget')
    for key,count in [('vertex_ids',len(points)),('face_ids',len(faces))]:
        ids=doc.get(key)
        if not isinstance(ids,list) or len(ids)!=count or any(not isinstance(i,str) or not 1<=len(i)<=128 for i in ids) or len(set(ids))!=count:
            raise ValueError('Invalid or duplicate topology identifiers')
    edges=defaultdict(list);incident=defaultdict(list);face_keys=set()
    extent=float(np.ptp(points,axis=0).max())
    for fi,face in enumerate(faces):
        if not isinstance(face,list) or len(face)!=4 or any(type(v) is not int or not 0<=v<len(points) for v in face) or len(set(face))!=4:
            raise ValueError('Initial v2 adapter requires four distinct vertices per quad')
        key=tuple(sorted(face))
        if key in face_keys:raise ValueError('Duplicate face')
        face_keys.add(key)
        p=points[face]
        area=np.cross(p[1]-p[0],p[2]-p[0])+np.cross(p[2]-p[0],p[3]-p[0])
        if extent<=0 or np.linalg.norm(area)<=1e-12*extent**2:raise ValueError('Degenerate control face')
        for a,b in zip(face,face[1:]+face[:1]):edges[tuple(sorted((a,b)))].append((fi,a,b))
        for v in face:incident[v].append(fi)
    if len(incident)!=len(points):raise ValueError('Unreferenced control vertex')
    for entries in edges.values():
        if len(entries)>2:raise ValueError('Nonmanifold control edge')
        if len(entries)==2 and entries[0][1:]==entries[1][1:]:raise ValueError('Inconsistent face winding')
    # Edge-manifoldness alone misses disconnected face fans meeting at a vertex.
    adjacency=defaultdict(lambda:defaultdict(set));boundary=defaultdict(int)
    for (a,b),entries in edges.items():
        for vertex in (a,b):
            if len(entries)==2:
                f,g=entries[0][0],entries[1][0];adjacency[vertex][f].add(g);adjacency[vertex][g].add(f)
            else:boundary[vertex]+=1
    for vertex,fan in incident.items():
        seen={fan[0]};todo=[fan[0]]
        while todo:
            for neighbor in adjacency[vertex][todo.pop()]:
                if neighbor not in seen:seen.add(neighbor);todo.append(neighbor)
        if len(seen)!=len(fan) or boundary[vertex] not in (0,2):raise ValueError('Nonmanifold control vertex fan')
    used=set()
    if not isinstance(doc.get('creases'),list) or len(doc['creases'])>20000:raise ValueError('Invalid crease budget')
    for crease in doc['creases']:
        edge=crease.get('edge');sharp=crease.get('sharpness')
        if not isinstance(edge,list) or len(edge)!=2 or any(type(v) is not int for v in edge):raise ValueError('Invalid crease edge')
        key=tuple(sorted(edge))
        if key not in edges or key in used or isinstance(sharp,bool) or not isinstance(sharp,(int,float)) or not np.isfinite(sharp) or not (0<=sharp<=3 or sharp==10):
            raise ValueError('Unsupported or duplicate crease')
        used.add(key)
    pins=doc.get('pins')
    if not isinstance(pins,list) or len(set(pins))!=len(pins) or any(type(i) is not int or not 0<=i<len(points) for i in pins):raise ValueError('Invalid pinned controls')
    expected=dict(name='OpenSubdiv',revision=REVISION,boundary='edge-only',crease='uniform',isolation=4)
    if doc.get('evaluator')!=expected:raise ValueError('Unsupported subdivision rules/revision')
    cal=doc.get('calibration',{})
    if cal.get('unit') not in ('model','mm','cm','m','in') or not isinstance(cal.get('scale'),(int,float)) or not np.isfinite(cal['scale']) or cal['scale']<=0:
        raise ValueError('Invalid unit calibration')
    return {'edges':edges,'boundary_edges':sum(len(e)==1 for e in edges.values()),
            'euler_number':len(points)-len(edges)+len(faces)}


def samples(doc, resolution=8):
    validate(doc)
    if type(resolution) is not int or not 2<=resolution<=32 or len(doc['faces'])*(resolution+1)**2>MAX_SAMPLES:
        raise ValueError('Surface sampling exceeds budget')
    return np.asarray([(face,i/resolution,j/resolution) for face in range(len(doc['faces']))
                       for i in range(resolution+1) for j in range(resolution+1)],dtype=float)


def build_basis(doc, locations=None, *, resolution=8, work_dir=None, check_cancel=lambda:None):
    validate(doc);is_grid=locations is None
    locations=samples(doc,resolution) if is_grid else np.asarray(locations,dtype=float)
    if locations.ndim!=2 or locations.shape[1]!=3 or not 1<=len(locations)<=MAX_SAMPLES or not np.isfinite(locations).all() or np.any(locations[:,0]!=locations[:,0].astype(int)) or np.any(locations[:,0]<0) or np.any(locations[:,0]>=len(doc['faces'])) or np.any(locations[:,1:]<0) or np.any(locations[:,1:]>1):
        raise ValueError('Invalid surface locations')
    executable=ROOT/'output/experiments/surface-rebuild-build/Release/genie-subdivision.exe'
    if not executable.is_file():raise RuntimeError('Build the pinned OpenSubdiv adapter before evaluating v2')
    directory=Path(work_dir or ROOT/'output/surface-v2-evaluation'/str(uuid.uuid4())).resolve()
    directory.mkdir(parents=True,exist_ok=False)
    source=directory/'input.txt';target=directory/'basis.bin'
    with source.open('w',encoding='ascii') as stream:
        stream.write(f'2 {len(doc["points"])} {len(doc["faces"])} {len(doc["creases"])} {len(locations)}\n')
        for point in doc['points']:stream.write(' '.join(format(v,'.17g') for v in point)+'\n')
        for face in doc['faces']:stream.write(' '.join(map(str,face))+'\n')
        for crease in doc['creases']:stream.write(' '.join(map(str,[*crease['edge'],crease['sharpness']]))+'\n')
        for face,u,v in locations:stream.write(f'{int(face)} {u:.17g} {v:.17g}\n')
    import psutil
    def guard():
        check_cancel()
    guard();started=time.monotonic();peak=0;minimum=psutil.virtual_memory().available
    with (directory/'worker.log').open('wb') as log:
        process=subprocess.Popen([str(executable),str(source),str(target)],stdout=log,stderr=log,
                                 creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        try:
            while process.poll() is None:
                guard()
                minimum=min(minimum,psutil.virtual_memory().available)
                try:peak=max(peak,psutil.Process(process.pid).memory_info().rss)
                except psutil.NoSuchProcess:pass
                if time.monotonic()-started>120:raise TimeoutError('Subdivision evaluator exceeded120seconds')
                time.sleep(.025)
            if process.returncode:raise RuntimeError((directory/'worker.log').read_text(errors='replace')[-2000:])
            guard()
        finally:
            if process.poll() is None:process.terminate();process.wait(10)
    if target.stat().st_size>256*1024**2:raise ValueError('Subdivision basis exceeds transfer budget')
    with target.open('rb') as stream:
        if stream.read(8)!=b'GNSUBD2\0':raise ValueError('Invalid subdivision basis header')
        nv,ns,nnz,level=struct.unpack('<4I',stream.read(16))
        if nv!=len(doc['points']) or ns!=len(locations) or nnz>8000000 or level!=4:raise ValueError('Invalid subdivision basis dimensions')
        def read(dtype,count):
            value=np.fromfile(stream,dtype=dtype,count=count)
            if len(value)!=count:raise ValueError('Truncated subdivision basis')
            return value
        result=dict(offsets=read('<u4',ns+1),indices=read('<u4',nnz),weights=read('<f8',nnz),
            du=read('<f8',nnz),dv=read('<f8',nnz),native_positions=read('<f8',ns*3).reshape(-1,3),
            native_du=read('<f8',ns*3).reshape(-1,3),native_dv=read('<f8',ns*3).reshape(-1,3))
        if stream.read(1):raise ValueError('Unexpected basis tail')
    if result['offsets'][0]!=0 or result['offsets'][-1]!=nnz or np.any(np.diff(result['offsets'].astype(np.int64))<=0) or result['indices'].max()>=nv or any(not np.isfinite(result[k]).all() for k in ('weights','du','dv','native_positions','native_du','native_dv')):
        raise ValueError('Invalid subdivision basis arrays')
    result.update(locations=locations,resolution=resolution,controls=nv,
        topology_key=topology_key(doc),grid=is_grid,
        topology={k:deepcopy(doc[k]) for k in ('faces','creases','evaluator','vertex_ids','face_ids')},
        evaluator_revision=REVISION,elapsed_seconds=time.monotonic()-started,
        binary_sha256=hashlib.sha256(executable.read_bytes()).hexdigest(),peak_sampled_rss_bytes=peak,minimum_available_ram_bytes=minimum)
    (directory/'resource-report.json').write_text(json.dumps(dict(controls=nv,faces=len(doc['faces']),samples=ns,stencil_entries=nnz,
        seconds=result['elapsed_seconds'],peak_sampled_rss_bytes=peak,minimum_available_ram_bytes=minimum,
        native_sha256=result['binary_sha256'],available_ram_reserve_bytes=0),indent=2))
    return result


def evaluate(doc,basis):
    validate(doc)
    if basis.get('topology_key')!=topology_key(doc) or basis.get('controls')!=len(doc['points']):raise ValueError('Basis topology differs from document')
    from scipy.sparse import csr_matrix
    points=np.asarray(doc['points']);shape=(len(basis['offsets'])-1,len(points))
    def apply(key):return csr_matrix((basis[key],basis['indices'],basis['offsets']),shape=shape)@points
    positions,du,dv=apply('weights'),apply('du'),apply('dv')
    normals=np.cross(du,dv);normals/=np.maximum(np.linalg.norm(normals,axis=1)[:,None],1e-30)
    return dict(positions=positions,normals=normals,du=du,dv=dv)


def topology_key(doc):
    validate(doc)
    return hashlib.sha256(json.dumps({k:doc[k] for k in ('faces','creases','evaluator','vertex_ids','face_ids')},sort_keys=True,separators=(',',':')).encode()).hexdigest()


def grid_layout(doc,resolution):
    audit=validate(doc);n=resolution+1;indices=[];wire=[];edge_ids=[];seen=set()
    valence=np.bincount(np.asarray(doc['faces']).ravel(),minlength=len(doc['points']))
    boundary_vertices={v for edge,entries in audit['edges'].items() if len(entries)==1 for v in edge}
    closed_two={int(v) for v in np.flatnonzero(valence==2) if v not in boundary_vertices}
    for fi,face in enumerate(doc['faces']):
        start=fi*n*n
        for i in range(resolution):
            for j in range(resolution):
                a=start+i*n+j;b=a+n;c=b+1;d=a+1
                # Clipping the same valence-two corner in its two incident
                # patches creates identical triangles after topological seam
                # joining. Include that corner in the diagonal instead; the
                # evaluated surface samples and boundary wire stay unchanged.
                flip=(i==resolution-1 and j==0 and face[1] in closed_two) or (i==0 and j==resolution-1 and face[3] in closed_two)
                indices.extend((a,b,d,b,c,d) if flip else (a,b,c,a,c,d))
        # Parameter corners follow face v0(0,0),v1(1,0),v2(1,1),v3(0,1).
        sides=[[start+i*n for i in range(n)], [start+resolution*n+j for j in range(n)],
               [start+i*n+resolution for i in range(resolution,-1,-1)], [start+j for j in range(resolution,-1,-1)]]
        for (a,b),rows in zip(zip(face,face[1:]+face[:1]),sides):
            key=tuple(sorted((a,b)))
            if key in seen:continue
            seen.add(key);edge_ids.append({'vertices':list(key),'rows':rows,'face':fi})
            for p,q in zip(rows,rows[1:]):wire.extend((p,q))
    return dict(triangles=np.asarray(indices,dtype=np.uint32),wire=np.asarray(wire,dtype=np.uint32),edges=edge_ids,
                boundary_edges=audit['boundary_edges'])


def apply_edit(doc,operation,expected_revision):
    validate(doc)
    if expected_revision!=doc['revision']:raise ValueError('Stale surface revision')
    result=deepcopy(doc);kind=operation.get('kind')
    ids=operation.get('ids',[])
    if not isinstance(ids,list) or len(set(ids))!=len(ids) or any(type(i) is not int or not 0<=i<len(doc['points']) for i in ids):raise ValueError('Invalid control selection')
    if kind=='move':
        value=np.asarray(operation.get('value'),dtype=float)
        if value.shape!=(3,) or not np.isfinite(value).all() or not ids:raise ValueError('Invalid movement')
        if set(ids)&set(doc['pins']):raise ValueError('Pinned control cannot move')
        points=np.asarray(doc['points']);points[ids]+=value;result['points']=points.tolist()
    elif kind=='pin':result['pins']=sorted(set(doc['pins'])|set(ids))
    elif kind=='restore':
        other=operation.get('document');validate(other)
        if other['id']!=doc['id'] or topology_key(other)!=topology_key(doc):raise ValueError('Restore topology/identity mismatch')
        result=deepcopy(other)
    else:raise ValueError('Unsupported v2 proof edit')
    result['revision']=doc['revision']+1;validate(result);return result


def mesh(doc,basis):
    import trimesh
    if not basis.get('grid'):raise ValueError('Mesh export requires a complete grid basis')
    data=evaluate(doc,basis);layout=grid_layout(doc,basis['resolution'])
    result=trimesh.Trimesh(data['positions'],layout['triangles'].reshape(-1,3),vertex_normals=data['normals'],process=False)
    result.metadata[METADATA_KEY]=deepcopy(doc)
    return result
