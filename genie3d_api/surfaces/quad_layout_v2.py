"""Isolated qualification adapter for feature-driven QuadWild-BiMDF layout.

Layout alone is not geometric reconstruction and does not approve an output.
"""
from pathlib import Path
import json
import hashlib
import os
import shutil
import subprocess
import time
import numpy as np
from .subdivision import document,validate,ROOT

RELEASE=ROOT/'output/experiments/requad-v0.11.3'
BINARIES={'quad_from_patches.exe':'8732f758143babf73801a8c11e0e651c5ff48b5ce9adb168f1ffc4e20194f20c',
          'quadwild.exe':'c64c602756dd4c6207d58f9cec7abfa5a9c4562d4b59fc3ab95981fa4bca211a'}


def terminate_tree(proc):
    """Stop only this owned worker tree, including Windows venv redirectors."""
    import psutil
    try:
        parent=psutil.Process(proc.pid);owned=[*reversed(parent.children(recursive=True)),parent]
    except psutil.NoSuchProcess:return
    for process in owned:
        try:process.terminate()
        except psutil.NoSuchProcess:pass
    _,alive=psutil.wait_procs(owned,timeout=3)
    for process in alive:
        try:process.kill()
        except psutil.NoSuchProcess:pass
    psutil.wait_procs(alive,timeout=3);proc.wait(10)


def run(command,log_path,timeout,check_cancel=lambda:None):
    import psutil
    def guard():
        check_cancel()
    guard();started=time.monotonic();peak=0;minimum=psutil.virtual_memory().available
    env={**os.environ,'OMP_NUM_THREADS':'1','OPENBLAS_NUM_THREADS':'1','MKL_NUM_THREADS':'1'}
    with Path(log_path).open('wb') as log:
        proc=subprocess.Popen([str(v) for v in command],cwd=RELEASE,env=env,stdout=log,stderr=log,
            creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        try:
            while proc.poll() is None:
                guard();minimum=min(minimum,psutil.virtual_memory().available)
                try:
                    parent=psutil.Process(proc.pid)
                    peak=max(peak,sum(p.memory_info().rss for p in [parent,*parent.children(recursive=True)] if p.is_running()))
                except psutil.NoSuchProcess:pass
                if time.monotonic()-started>timeout:raise TimeoutError('Layout worker exceeded its bounded stage budget')
                time.sleep(.1)
            if proc.returncode:raise RuntimeError(f'Layout worker exit{proc.returncode}; see {log_path}')
            guard()
        finally:
            if proc.poll() is None:terminate_tree(proc)
            # Failed diagnostic candidates need resource evidence too; callers
            # still receive the original exception/nonzero worker outcome.
            receipt=dict(seconds=time.monotonic()-started,peak_sampled_rss_bytes=peak,
                minimum_available_ram_bytes=minimum,available_ram_reserve_bytes=0,
                worker_exit_code=proc.returncode)
            Path(str(log_path)+'.resources.json').write_text(json.dumps(receipt,indent=2))
    return dict(seconds=time.monotonic()-started,peak_sampled_rss_bytes=peak,minimum_available_ram_bytes=minimum)


def read_quads(path):
    vertices=[];faces=[]
    for line in Path(path).read_text().splitlines():
        row=line.split()
        if not row:continue
        if row[0]=='v':vertices.append([float(x) for x in row[1:4]])
        elif row[0]=='f':
            if len(row)!=5:raise ValueError('Layout contains non-quad cells')
            faces.append([int(v.split('/')[0])-1 for v in row[1:]])
    if not vertices or not faces:raise ValueError('Incomplete layout output')
    return np.asarray(vertices),np.asarray(faces,dtype=int)


def layout(mesh,output_dir,*,target_quads=1500,mechanical=False,sharp_edges=None,check_cancel=lambda:None,trace_cache=None,field_cache=None,preserve_topology=False,guide_mesh=None):
    if trace_cache is not None and (field_cache is not None or preserve_topology):raise ValueError('Choose either trace or field evidence reuse')
    for name,digest in BINARIES.items():
        if hashlib.sha256((RELEASE/name).read_bytes()).hexdigest()!=digest:raise RuntimeError('Pinned layout executable changed')
    if not 32<=target_quads<=8000:raise ValueError('Invalid layout density')
    if not np.isfinite(mesh.vertices).all() or not mesh.is_winding_consistent or len(mesh.faces)>500000:
        raise ValueError('Layout input is invalid or exceeds500000triangles')
    root=Path(output_dir).resolve();root.mkdir(parents=True,exist_ok=False)
    # GLB shading seams may duplicate geometrically identical vertices. Weld only
    # exact positions in the analysis copy, never alter the immutable source.
    # Explicit triangle/local-edge feature references remain unchanged.
    import trimesh
    vertices,inverse=np.unique(np.asarray(mesh.vertices),axis=0,return_inverse=True)
    before_vertices=len(mesh.vertices)
    mesh=trimesh.Trimesh(vertices=vertices,faces=inverse[mesh.faces],process=False)
    if np.any(mesh.area_faces==0):raise ValueError('Exact seam welding exposed degenerate source faces')
    source=root/'source.obj'
    from trimesh.exchange.obj import export_obj
    source.write_text(export_obj(mesh,include_normals=False,include_color=False,include_texture=False),encoding='ascii')
    # Keep supplied topology/feature references stable; no hidden upstream pre-remesh.
    prep=root/'prep.txt';prep.write_text(f'do_remesh 0\nsharp_feature_thr {35 if mechanical else -1}\nalpha 0.01\nscaleFact 1\n')
    average=float(mesh.edges_unique_length.mean())
    factor=float(np.sqrt(mesh.area/target_quads)/average)
    flow=(RELEASE/'config/main_config/flow.txt').read_text()
    flow=flow.replace('timeLimit 200','timeLimit 120').replace('scaleFact 1\n',f'scaleFact {factor:.12g}\n')
    config=root/'flow.txt';config.write_text(flow)
    guide_report=None
    if guide_mesh is not None:
        if not preserve_topology or trace_cache is not None:raise ValueError('Partition guides require a fresh topology-preserving field pass')
        from .field_v2 import topology_guides
        guides,guide_report=topology_guides(mesh,guide_mesh,check_cancel=check_cancel)
        sharp_edges=sorted(set([*(sharp_edges or []),*guides]))
    feature=[]
    if sharp_edges is not None:
        # Upstream .sharp lists concavity, triangle index, local triangle edge.
        # The actual vcglib parser uses comma delimiters (including a trailing
        # comma), unlike the abbreviated space-delimited README description.
        path=root/'features.sharp';rows=[f'{int(c)},{int(f)},{int(e)},' for c,f,e in sharp_edges]
        path.write_text(str(len(rows))+'\n'+'\n'.join(rows)+'\n');feature=[path]
    report={'engine':'QuadWild-BiMDF / ReQuadv0.11.3','target_quads':target_quads,'scale_factor':factor,
            'source_exact_weld':{'before_vertices':before_vertices,'after_vertices':len(vertices),'position_displacement':0.},
            'feature_edges_supplied':len(sharp_edges) if sharp_edges is not None else None}
    if guide_report:report['partition_guides']=guide_report
    external=[]
    if preserve_topology and field_cache is None:
        seed=root/'field_seed';seed.mkdir();shutil.copyfile(source,seed/'source.obj');shutil.copyfile(prep,seed/'prep.txt')
        seed_features=[]
        for f in feature:shutil.copyfile(f,seed/f.name);seed_features.append(seed/f.name)
        # The disposable first pass supplies directions only. Its geometry is
        # never the reconstruction target; .rosy import below uses the original.
        report['seed_field']=run([RELEASE/'quadwild.exe',seed/'source.obj','1',seed/'prep.txt',*seed_features],seed/'worker.log',120,check_cancel)
        field_cache=seed
    if field_cache is not None:
        from .field_v2 import transfer
        path,evidence=transfer(source,field_cache,root/'field',check_cancel=check_cancel)
        external=[path];report['external_field']=evidence
        if not feature:
            path=root/'features.sharp';path.write_text('0\n');feature=[path]
    if trace_cache is not None:
        cached=Path(trace_cache)
        if bool(feature)!=(cached/'features.sharp').is_file():raise ValueError('Diagnostic trace reuse feature inputs differ')
        for new,old in [(source,cached/'source.obj'),(prep,cached/'prep.txt'),*[(f,cached/f.name) for f in feature]]:
            if new.read_bytes()!=old.read_bytes():raise ValueError('Diagnostic trace reuse input/config differs')
        cached_files=[cached/('source_rem_p0'+suffix) for suffix in ('.obj','.patch','.corners','.feature','.c_feature')]
        if any(not p.is_file() for p in cached_files):raise ValueError('Diagnostic trace cache is incomplete')
        hashes={}
        for file in cached_files:
            shutil.copyfile(file,root/file.name);hashes[file.name]=hashlib.sha256(file.read_bytes()).hexdigest()
        report['field_and_trace']={'reused':True,'input_sha256':hashlib.sha256(source.read_bytes()).hexdigest(),'artifact_sha256':hashes}
    else:report['field_and_trace']=run([RELEASE/'quadwild.exe',source,'2',prep,*feature,*external],root/'trace.log',180,check_cancel)
    patch=root/'source_rem_p0.obj'
    if not patch.is_file():raise ValueError('Layout tracing did not produce its required patch mesh')
    if field_cache is not None:
        from .field_v2 import read_triangles
        stages=[];original_serialized=read_triangles(source)
        for filename in ('source_rem.obj','source_rem_p0.obj'):
            intermediate=read_triangles(root/filename)
            stages.append(dict(stage=filename,faces=len(intermediate.faces),euler=int(intermediate.euler_number),
                               closed=bool(intermediate.is_watertight),oriented=bool(intermediate.is_winding_consistent)))
            if filename=='source_rem.obj':
                same=intermediate.vertices.shape==original_serialized.vertices.shape and np.array_equal(intermediate.faces,original_serialized.faces)
                gap=float(np.linalg.norm(intermediate.vertices-original_serialized.vertices,axis=1).max()/max(mesh.extents)) if same else float('inf')
                stages[-1].update(same_faces_as_input=same,max_export_rounding_fraction=gap)
                if not same or gap>2e-6:raise ValueError('Field import changed target geometry beyond serialization precision')
        report['stage_topology']=stages
        (root/'stage-report.json').write_text(json.dumps(report,indent=2))
        if any(not s['closed'] or not s['oriented'] or s['euler']!=int(mesh.euler_number) for s in stages):
            raise ValueError('External-field native stage changed closed source topology; quantization withheld')
    # ReQuad's attributed operator.py uses a stronger regularity blend on
    # complex patch layouts, then bounded count correction. The strict simple
    # fixture configuration is retained; coarse complex output is requalified.
    patch_ids=(root/'source_rem_p0.patch').read_text().split()[1:]
    patch_count=len(set(patch_ids));attempts=[]
    if patch_count>20:flow=flow.replace('alpha 0.005','alpha 0.3').replace('repeatLosingConstraintsAlign 1','repeatLosingConstraintsAlign 0')
    for attempt in range(1,4):
        check_cancel();config.write_text(flow)
        stage=run([RELEASE/'quad_from_patches.exe',patch,str(attempt),config],root/f'quad-{attempt}.log',180,check_cancel)
        candidate=root/f'source_rem_p0_{attempt}_quadrangulation.obj'
        if not candidate.is_file():raise ValueError('Layout quantizer omitted its output')
        count=sum(line.startswith('f ') for line in candidate.open());stage.update(base_quads=count,scale_factor=factor);attempts.append(stage)
        if patch_count<=20 or abs(count-target_quads)<=target_quads*.15 or attempt==3 or count<=target_quads:break
        old=factor;factor*=float(np.sqrt(count/target_quads))
        flow=flow.replace(f'scaleFact {old:.12g}\n',f'scaleFact {factor:.12g}\n')
    report['quadrangulation']={'patch_count':patch_count,'attempts':attempts,'complex_regularity':patch_count>20}
    if not candidate.is_file():
        matches=list(root.glob('*quadrangulation.obj'))
        if len(matches)!=1:raise ValueError('Layout did not produce exactly one raw quad mesh')
        candidate=matches[0]
    vertices,faces=read_quads(candidate)
    doc=document(vertices,faces)
    audit=validate(doc)
    report.update(controls=len(vertices),base_quads=len(faces),boundary_edges=audit['boundary_edges'],euler_number=audit['euler_number'],
        source_euler_number=int(mesh.euler_number),raw_layout=str(candidate.name),
        warning='Validated layout only; no SubD fit or feature reconstruction quality implied')
    (root/'layout-report.json').write_text(json.dumps(report,indent=2))
    return doc,report
