"""Bounded mesh -> shared analytic/B-spline control document reconstruction.

Freeform fitting calls the original compiled quadfit sample-grid routine. Truck
is the independently qualified native evaluator. Blender's QuadriFlow supplies
the named alternative layout stage, without opening a user scene.
"""
from __future__ import annotations
import hashlib
import json
import math
from pathlib import Path
import subprocess
import time
import uuid
import numpy as np

from .document import METADATA_KEY, evaluate, tessellate, validate
from .runtime import ROOT, require_runtime


def options(value=None):
    value={} if value is None else value
    if not isinstance(value,dict) or set(value)-{'version','strength','detail'} or value.get('version',1)!=1:
        raise ValueError('Invalid surface finish options')
    result={'version':1,'strength':float(value.get('strength',.3)),'detail':float(value.get('detail',.75))}
    if any(not math.isfinite(result[k]) or not 0<=result[k]<=1 for k in ('strength','detail')):
        raise ValueError('Surface finish strength/detail must be between zero and one')
    return result


def run(command, *, timeout=120):
    creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0)
    result=subprocess.run([str(v) for v in command],capture_output=True,timeout=timeout,creationflags=creationflags)
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout).decode(errors='replace')[-2000:] or 'Surface worker failed')
    if len(result.stdout)>64*1024**2:raise RuntimeError('Surface worker exceeded output budget')
    return result.stdout


def document():
    return {'version':1,'id':str(uuid.uuid4()),'revision':0,'points':[],'patches':[],
            'pins':[],'features':[],'calibration':{'unit':'model','scale':1.},'appearance_stale':False}


def analytic(mesh):
    """Recognize well-supported whole-component spheres/cylinders, not arbitrary patches."""
    v=np.asarray(mesh.vertices)
    if len(v)>50_000:v=v[np.linspace(0,len(v)-1,50_000,dtype=int)]
    extent=float(max(mesh.extents))
    if extent<=0:return None
    center=v.mean(axis=0)
    a=np.column_stack([2*(v-center),np.ones(len(v))])
    solution=np.linalg.lstsq(a,np.sum((v-center)**2,axis=1),rcond=None)[0]
    sphere_center=center+solution[:3]
    radius=float(np.median(np.linalg.norm(v-sphere_center,axis=1)))
    residual=np.abs(np.linalg.norm(v-sphere_center,axis=1)-radius)
    center_vectors=np.asarray(mesh.triangles_center)-sphere_center
    radial_normals=center_vectors/np.maximum(np.linalg.norm(center_vectors,axis=1)[:,None],1e-12)
    normal_agreement=np.abs(np.einsum('ij,ij->i',radial_normals,mesh.face_normals))
    if len(v)>16 and mesh.is_watertight and radius>extent*.1 and np.quantile(residual,.99)<extent*.002 and np.quantile(normal_agreement,.05)>.995:
        return {'kind':'sphere','center':sphere_center.tolist(),'radius':radius}
    # Axes come from PCA; caps may contain interior radial vertices.
    _,_,axes=np.linalg.svd(v-center,full_matrices=False)
    for axis in axes:
        axial=(v-center)@axis
        radial=v-center-np.outer(axial,axis)
        distances=np.linalg.norm(radial,axis=1)
        r=float(np.quantile(distances,.9))
        lo,hi=float(axial.min()),float(axial.max())
        side=np.abs(distances-r)<extent*.002
        cap=(np.abs(axial-lo)<extent*.002)|(np.abs(axial-hi)<extent*.002)
        if len(v)>16 and r>extent*.02 and hi-lo>extent*.05 and side.mean()>.6 and np.mean(side|cap)>.995 and mesh.is_watertight:
            return {'kind':'cylinder','center':center.tolist(),'axis':axis.tolist(),'radius':r,'low':lo,'high':hi}
    return None


def analytic_document(feature):
    doc=document();lookup={}
    def point(p):
        key=tuple(np.round(p,11))
        if key not in lookup:lookup[key]=len(doc['points']);doc['points'].append(list(map(float,p)))
        return lookup[key]
    center=np.asarray(feature['center']);radius=feature['radius']
    if feature['kind']=='cylinder':
        axis=np.asarray(feature['axis']);helper=np.eye(3)[np.argmin(np.abs(axis))]
        x=np.cross(axis,helper);x/=np.linalg.norm(x);y=np.cross(axis,x)
    else:x,y,axis=np.eye(3)
    w=[1.,math.sqrt(.5),1.]
    for quadrant in range(4):
        angle=quadrant*math.pi/2
        arc=[np.array([math.cos(angle),math.sin(angle)]),
             np.array([math.cos(angle+math.pi/4),math.sin(angle+math.pi/4)])/math.sqrt(.5),
             np.array([math.cos(angle+math.pi/2),math.sin(angle+math.pi/2)])]
        if feature['kind']=='sphere':
            for sign in (-1,1):
                controls=[];weights=[]
                for i,xy in enumerate(arc):
                    controls.append([point(center+radius*(xy[0]*x+xy[1]*y)*r+radius*z*axis*sign)
                                     for r,z in [(1,0),(1,1),(0,1)]])
                    weights.append([w[i]*wj for wj in w])
                doc['patches'].append({'id':f'sphere-{quadrant}-{sign}','controls':controls,'weights':weights,
                    'knots_u':[0]*3+[1]*3,'knots_v':[0]*3+[1]*3})
        else:
            for section in ('side','low','high'):
                controls=[];weights=[]
                for i,xy in enumerate(arc):
                    if section=='side':rz=[(1,feature['low']),(1,feature['high'])]
                    else:rz=[(0,feature[section]),(1,feature[section])]
                    controls.append([point(center+radius*(xy[0]*x+xy[1]*y)*r+z*axis) for r,z in rz])
                    weights.append([w[i],w[i]])
                doc['patches'].append({'id':f'cylinder-{quadrant}-{section}','controls':controls,'weights':weights,
                    'knots_u':[0]*3+[1]*3,'knots_v':[0]*2+[1]*2})
    doc['features']=[{**feature,'id':'feature-0','point_ids':list(range(len(doc['points']))),'edited':False}]
    tessellate(doc,3,orient=True)
    doc['solid']=True
    return doc


def freeform_document(mesh, root, settings, runtime, log, check_cancel):
    import trimesh
    source=root/'layout-input.npz';output=root/'layout.npz'
    np.savez(source,vertices=mesh.vertices,faces=mesh.faces)
    # Explicit budget follows detail/area complexity, independent of input ordering.
    target=int(300+settings['detail']*1700)
    log(f'Surface finish: constructing a bounded quad layout ({target} target patches)')
    if runtime.get('instant'):
        obj=root/'layout-input.obj';result=root/'layout.obj'
        from trimesh.exchange.obj import export_obj
        obj.write_text(export_obj(mesh,include_normals=False,include_color=False,include_texture=False),encoding='utf-8')
        run([runtime['instant'],'-d','-t','1','-b','-c','45','-f',max(50,target//4),'-o',result,obj],timeout=240)
        vv,ff=[],[]
        for line in result.read_text(encoding='utf-8').splitlines():
            row=line.split()
            if not row:continue
            if row[0]=='v':vv.append([float(v) for v in row[1:4]])
            elif row[0]=='f':
                if len(row)!=5:raise ValueError('Instant Meshes did not produce a complete quad layout')
                ff.append([int(v.split('/')[0])-1 for v in row[1:]])
        np.savez(output,vertices=np.asarray(vv,dtype=float),quads=np.asarray(ff,dtype=int))
        layout_engine='Instant Meshes deterministic single-thread batch'
    else:
        run([runtime['blender'],'--background','--factory-startup','--disable-autoexec','--python-exit-code','1',
             '--python',runtime['layout_script'],'--',source,output,target],timeout=240)
        layout_engine='Blender QuadriFlow'
    check_cancel()
    with np.load(output,allow_pickle=False) as data:
        vertices=data['vertices'].copy();quads=data['quads'].copy()
    if len(quads)>4096 or not len(quads):raise ValueError('Surface layout exceeded the patch budget')
    # Obtain source normals at layout vertices in bounded exact surface queries.
    normals=[]
    for start in range(0,len(vertices),256):
        check_cancel()
        nearest,_,face=trimesh.proximity.closest_point(mesh,vertices[start:start+256])
        vertices[start:start+256]=nearest
        normals.extend(mesh.face_normals[face])
    normals=np.asarray(normals)
    doc=document();doc['points']=vertices.tolist();edges={}
    def edge(a,b):
        key=tuple(sorted((int(a),int(b))))
        if key not in edges:
            i,j=key;delta=vertices[j]-vertices[i]
            left=vertices[i]+(delta-normals[i]*np.dot(delta,normals[i]))/3
            right=vertices[j]-(delta-normals[j]*np.dot(delta,normals[j]))/3
            ids=[i,len(doc['points']),len(doc['points'])+1,j]
            doc['points'].extend([left.tolist(),right.tolist()]);edges[key]=ids
        return edges[key] if a<b else edges[key][::-1]
    for index,(a,b,c,d) in enumerate(quads):
        bottom,right,top,left=edge(a,b),edge(b,c),edge(d,c),edge(a,d)
        grid=np.zeros((4,4),dtype=int)
        grid[:,0]=bottom;grid[3,:]=right;grid[:,3]=top;grid[0,:]=left
        p=np.asarray(doc['points'])
        for i in (1,2):
            for j in (1,2):
                u,v=i/3,j/3
                bilinear=(1-u)*(1-v)*vertices[a]+u*(1-v)*vertices[b]+u*v*vertices[c]+(1-u)*v*vertices[d]
                coons=(1-v)*p[bottom[i]]+v*p[top[i]]+(1-u)*p[left[j]]+u*p[right[j]]-bilinear
                grid[i,j]=len(doc['points']);doc['points'].append(coons.tolist())
        doc['patches'].append({'id':f'patch-{index}','controls':grid.tolist(),'weights':[[1.]*4 for _ in range(4)],
                               'knots_u':[0]*4+[1]*4,'knots_v':[0]*4+[1]*4})
    validate(doc)
    # Project a small grid per patch onto exact source triangles. The native
    # fitter only owns this bounded sample grid and four free interior poles.
    resolution=6;parameters=[(i/resolution,j/resolution) for i in range(7) for j in range(7)]
    lines=[str(len(doc['patches']))]
    points=np.asarray(doc['points'])
    max_projection=0.
    for index,patch in enumerate(doc['patches']):
        check_cancel()
        initial=evaluate(patch,points,parameters)
        samples,distance,_=trimesh.proximity.closest_point(mesh,initial)
        max_projection=max(max_projection,float(distance.max()))
        if distance.max()>max(mesh.extents)*.1:raise ValueError('A surface chart spans unsupported geometry')
        lines.append(f'{resolution} {settings["strength"]*2}')
        lines.extend(' '.join(format(v,'.17g') for v in p) for p in points[np.asarray(patch['controls'])].reshape(-1,3))
        lines.extend(' '.join(format(v,'.17g') for v in p) for p in samples)
        if index%50==0:log(f'Surface finish: sampling patch {index+1}/{len(doc["patches"])}')
    (root/'fit-input.txt').write_text('\n'.join(lines),encoding='utf-8')
    lines=None
    log('Surface finish: fitting connected B-spline surfaces with quadfit')
    run([runtime['fit'],root/'fit-input.txt',root/'fit-output.txt'],timeout=120)
    check_cancel()
    raw=np.fromstring((root/'fit-output.txt').read_text(),sep=' ')
    if len(raw)!=1+len(doc['patches'])*48 or int(raw[0])!=len(doc['patches']):raise ValueError('Incomplete native fitting result')
    fitted=raw[1:].reshape(-1,4,4,3)
    for patch,poles in zip(doc['patches'],fitted):
        ids=np.asarray(patch['controls'])
        for i in (1,2):
            for j in (1,2):doc['points'][int(ids[i,j])]=poles[i,j].tolist()
    doc['layout']={'engine':layout_engine,'seed':0,'target_faces':target,'max_projection':max_projection}
    return doc


def continuity(document):
    """Measure shared-edge position and tangent planes; exact G1 is not assumed."""
    points=np.asarray(document['points']);edges={};angles=[];position_error=0.;pairs=0
    for patch in document['patches']:
        grid=np.asarray(patch['controls']);t=np.array([.2,.5,.8]);zero=np.zeros(3);one=np.ones(3)
        sides=[(grid[0,:],np.column_stack([zero,t])),(grid[-1,:],np.column_stack([one,t])),
               (grid[:,0],np.column_stack([t,zero])),(grid[:,-1],np.column_stack([t,one]))]
        parameters=np.concatenate([side[1] for side in sides]);h=1e-5
        du=evaluate(patch,points,np.clip(parameters+[h,0],0,1))-evaluate(patch,points,np.clip(parameters-[h,0],0,1))
        dv=evaluate(patch,points,np.clip(parameters+[0,h],0,1))-evaluate(patch,points,np.clip(parameters-[0,h],0,1))
        normals=np.cross(du,dv)*patch.get('orientation',1)
        normals/=np.maximum(np.linalg.norm(normals,axis=1)[:,None],1e-30)
        values=evaluate(patch,points,parameters)
        for i,(edge,_) in enumerate(sides):
            edge=tuple(int(n) for n in edge)
            if len(set(edge))==1:continue
            p,n=values[i*3:i*3+3],normals[i*3:i*3+3]
            if edge>edge[::-1]:edge,p,n=edge[::-1],p[::-1],n[::-1]
            if edge in edges:
                previous,normal=edges[edge];pairs+=1
                position_error=max(position_error,float(np.linalg.norm(p-previous,axis=1).max()))
                angles.extend(np.degrees(np.arccos(np.clip(np.einsum('ij,ij->i',n,normal),-1,1))).tolist())
            else:edges[edge]=(p,n)
    return {'shared_edge_pairs':pairs,'max_position_gap':position_error,'position_continuity':'shared controls / C0',
        'tangent_plane_angle_degrees':{'median':float(np.median(angles)) if angles else 0.,
            'p95':float(np.quantile(angles,.95)) if angles else 0.,'max':float(max(angles)) if angles else 0.},
        'tangent_continuity':'measured; includes intended creases, exact G1/G2 is not enforced'}


def rebuild(source_path, output_dir, settings=None, *, log=lambda _:None,progress=lambda _:None,check_cancel=lambda:None):
    import trimesh
    runtime=require_runtime();settings=options(settings)
    root=Path(output_dir);root.mkdir(parents=True,exist_ok=True)
    started=time.monotonic()
    mesh=trimesh.load(source_path,force='mesh',process=False)
    if not len(mesh.faces) or not np.isfinite(mesh.vertices).all() or max(mesh.extents)<=0:raise ValueError('Invalid source mesh')
    if len(mesh.faces)>2_000_000:raise ValueError('Surface input exceeds the current two-million-triangle budget')
    progress(.08);check_cancel()
    feature=analytic(mesh)
    if feature:
        log('Surface finish: rebuilding recognized '+feature['kind']+' as exact rational surfaces')
        doc=analytic_document(feature)
    else:doc=freeform_document(mesh,root,settings,runtime,log,check_cancel)
    progress(.7);check_cancel()
    doc['source_sha256']=hashlib.sha256(Path(source_path).read_bytes()).hexdigest()
    doc['settings']=settings
    proposal=tessellate(doc,12 if feature else 6,check_cancel,orient=True)
    doc['solid']=bool(proposal.is_volume)
    (root/'document.json').write_text(json.dumps(doc,separators=(',',':')),encoding='utf-8')
    proposal.export(root/'proposal.glb')
    # Independently validate sampled native evaluations against the neutral evaluator.
    selected=doc['patches'][::max(1,len(doc['patches'])//32)]
    request={'parameters':[[.13,.27],[.5,.5],[.91,.82]],'patches':[]}
    points=np.asarray(doc['points'])
    for patch in selected:
        request['patches'].append({**patch,'controls':points[np.asarray(patch['controls'])].tolist()})
    (root/'native-evaluate.json').write_text(json.dumps(request),encoding='utf-8')
    evaluated=json.loads(run([runtime['kernel'],root/'native-evaluate.json','-'],timeout=30))
    native_error=max(float(np.max(np.abs(np.asarray(actual['positions'])-evaluate(patch,points,request['parameters']))))
                     for patch,actual in zip(selected,evaluated))
    if native_error>max(mesh.extents)*1e-9:raise ValueError('Native/control-document evaluators disagree')
    progress(.85)
    # Admission is separate from worker completion, always preserving the original.
    from genie3d_api.cadfit_finish import validate_fit
    report={'version':1,'requested':True,'executed':True,'accepted':False,'status':'rejected',
            'engine':'Truck + quadfit / '+doc.get('layout',{}).get('engine','exact analytic'),'patch_count':len(doc['patches']),
            'control_count':len(doc['points']),'reconstructed_fraction':1.,'native_evaluation_error':native_error,
            'elapsed_seconds':time.monotonic()-started}
    report['continuity']=continuity(doc)
    report['topology']={'watertight':bool(proposal.is_watertight),'oriented_volume':bool(proposal.is_volume),
        'euler_number':int(proposal.euler_number),'source_euler_number':int(mesh.euler_number)}
    try:
        report['geometry']=validate_fit(mesh,proposal,check_cancel=check_cancel)
        report.update(accepted=True,status='completed')
    except ValueError as error:report['reason']=str(error)
    report['elapsed_seconds']=time.monotonic()-started
    (root/'report.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
    progress(1.)
    return report
