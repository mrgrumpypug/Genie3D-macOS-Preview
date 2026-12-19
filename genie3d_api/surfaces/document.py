"""Versioned neutral control document; evaluated mesh is derived geometry."""
from __future__ import annotations
import copy
import hashlib
import json
import math
import uuid
import numpy as np
from scipy.interpolate import BSpline

METADATA_KEY = 'genie_surface'
MAX_PATCHES = 4096


def calibration_meters(document):
    calibration=document['calibration']
    return calibration['scale']*{'model':1.,'mm':.001,'cm':.01,'m':1.,'in':.0254}[calibration['unit']]


def capture_controls(mesh):
    doc=mesh.metadata.get(METADATA_KEY)
    return (doc,np.asarray(mesh.vertices)) if doc else None


def retain_controls(snapshot, mesh):
    """UV seams may duplicate vertices; appearance stages must preserve their positions."""
    if snapshot is None:return
    from scipy.spatial import cKDTree
    doc,original=snapshot
    actual=np.asarray(mesh.vertices)
    tolerance=max(float(np.ptp(original,axis=0).max()),1e-12)*1e-6
    for source,target in ((original,actual),(actual,original)):
        distance,_=cKDTree(target).query(source,workers=1)
        if not np.isfinite(distance).all() or float(distance.max())>tolerance:
            raise ValueError('Appearance processing changed editable surface geometry')
    mesh.metadata[METADATA_KEY]=doc


def paint_preserving_controls(mesh, painter, **kwargs):
    snapshot=capture_controls(mesh)
    try:
        result=painter(mesh,**kwargs)
        retain_controls(snapshot,result)
        return result,None
    except Exception as error:
        if snapshot is None:raise
        # Only derived appearance failed. Re-evaluate the accepted controls;
        # never keep a texture on a changed or mismatched triangle surface.
        return tessellate(snapshot[0]),str(error)


def validate(document):
    if not isinstance(document, dict) or document.get('version') != 1:
        raise ValueError('Unsupported surface document version')
    if not isinstance(document.get('id'),str):raise ValueError('Invalid surface document identity')
    uuid.UUID(document['id'])
    if type(document.get('revision')) is not int or document['revision'] < 0:
        raise ValueError('Invalid surface revision')
    points = np.asarray(document.get('points'), dtype=np.float64)
    if points.ndim != 2 or points.shape[1] != 3 or not 4 <= len(points) <= 100_000 or not np.isfinite(points).all():
        raise ValueError('Invalid surface control points')
    patches = document.get('patches')
    if not isinstance(patches, list) or not 1 <= len(patches) <= MAX_PATCHES:
        raise ValueError('Invalid surface patch count')
    ids = set()
    for patch in patches:
        if not isinstance(patch['id'], str) or patch['id'] in ids:
            raise ValueError('Duplicate surface patch identity')
        ids.add(patch['id'])
        if patch.get('orientation',1) not in (-1,1):raise ValueError('Invalid surface orientation')
        grid = np.asarray(patch['controls'])
        if grid.ndim != 2 or any(n < 2 or n > 32 for n in grid.shape) or grid.dtype.kind not in 'iu' or grid.min() < 0 or grid.max() >= len(points):
            raise ValueError('Invalid surface control grid')
        weights = np.asarray(patch['weights'], dtype=float)
        if weights.shape != grid.shape or not np.isfinite(weights).all() or (weights <= 0).any():
            raise ValueError('Invalid rational surface weights')
        for knots, n in [(patch['knots_u'], grid.shape[0]), (patch['knots_v'], grid.shape[1])]:
            k = np.asarray(knots, dtype=float)
            degree = len(k) - n - 1
            if not 1 <= degree <= min(8, n-1) or not np.isfinite(k).all() or (np.diff(k) < 0).any() or k[degree] != 0 or k[n] != 1:
                raise ValueError('Invalid surface knot vector')
    pins = document.get('pins', [])
    if not isinstance(pins, list) or len(pins) > len(points) or any(type(i) is not int or i < 0 or i >= len(points) for i in pins):
        raise ValueError('Invalid pinned controls')
    features=document.get('features',[])
    if not isinstance(features,list) or len(features)>MAX_PATCHES:raise ValueError('Invalid surface features')
    for feature in features:
        if not isinstance(feature,dict):raise ValueError('Invalid recognized feature')
        refs=feature.get('point_ids',[])
        if not isinstance(refs,list) or any(type(i)is not int or i<0 or i>=len(points) for i in refs):
            raise ValueError('Invalid feature controls')
    calibration = document.get('calibration', {'unit': 'model', 'scale': 1.})
    if calibration['unit'] not in ('model', 'mm', 'cm', 'm', 'in') or not math.isfinite(calibration['scale']) or calibration['scale'] <= 0:
        raise ValueError('Invalid surface measurement calibration')
    return points


def evaluate(patch, points, parameters):
    grid = np.asarray(patch['controls'], dtype=int)
    poles = np.asarray(points)[grid]
    weights = np.asarray(patch['weights'])
    parameters = np.asarray(parameters)
    ku, kv = patch['knots_u'], patch['knots_v']
    bu = BSpline.design_matrix(parameters[:, 0], ku, len(ku)-grid.shape[0]-1).toarray()
    bv = BSpline.design_matrix(parameters[:, 1], kv, len(kv)-grid.shape[1]-1).toarray()
    factors = np.einsum('pi,pj,ij->pij', bu, bv, weights)
    denominator = factors.sum(axis=(1, 2))
    return np.einsum('pij,ijk->pk', factors, poles) / denominator[:, None]


def tessellate(document, resolution=None, check_cancel=lambda: None, orient=False):
    import trimesh
    points = validate(document)
    if resolution is None:resolution=12 if len(document['patches'])<32 else 6
    seam_tolerance=1e-7*max(1.,float(np.ptp(points,axis=0).max()))
    if not 2 <= resolution <= 24:
        raise ValueError('Invalid tessellation resolution')
    parameters = np.asarray([(i/resolution, j/resolution) for i in range(resolution+1) for j in range(resolution+1)])
    vertices, faces, keys, ranges = [], [], {}, []
    for patch_index, patch in enumerate(document['patches']):
        first_face=len(faces)
        check_cancel()
        grid = np.asarray(patch['controls'])
        values = evaluate(patch, points, parameters)
        indices = []
        for k, (i, j) in enumerate(( (i,j) for i in range(resolution+1) for j in range(resolution+1))):
            if i in (0,resolution) and j in (0,resolution):
                key = ('corner', int(grid[0 if i==0 else -1, 0 if j==0 else -1]))
            elif i in (0,resolution) or j in (0,resolution):
                edge = tuple(int(n) for n in (grid[0 if i==0 else -1,:] if i in (0,resolution) else grid[:,0 if j==0 else -1]))
                t = j if i in (0,resolution) else i
                if edge > edge[::-1]: edge, t = edge[::-1], resolution-t
                key = ('corner', edge[0]) if len(set(edge)) == 1 else ('edge', edge, t)
            else:
                key = ('interior', patch_index, i, j)
            if key not in keys:
                keys[key] = len(vertices)
                vertices.append(values[k])
            elif np.linalg.norm(np.asarray(vertices[keys[key]])-values[k]) > seam_tolerance:
                raise ValueError('Neighboring patches disagree on a shared boundary')
            indices.append(keys[key])
        for i in range(resolution):
            for j in range(resolution):
                a,b,c,d = (indices[i*(resolution+1)+j], indices[(i+1)*(resolution+1)+j],
                             indices[(i+1)*(resolution+1)+j+1], indices[i*(resolution+1)+j+1])
                # At a valence-two patch corner, a boundary-to-boundary
                # diagonal can coincide with the neighboring patch's diagonal
                # and create a false four-face edge. Always triangulate corner
                # cells through their corner and unique interior grid sample.
                triangles=[(a,b,d),(b,c,d)] if (i==resolution-1 and j==0) or (i==0 and j==resolution-1) else [(a,b,c),(a,c,d)]
                for face in triangles:
                    if len(set(face))==3: faces.append(face if patch.get('orientation',1)==1 else face[::-1])
        ranges.append((first_face,len(faces)))
    mesh = trimesh.Trimesh(vertices=np.asarray(vertices),faces=np.asarray(faces),process=False)
    if not len(mesh.faces) or not np.isfinite(mesh.vertices).all():
        raise ValueError('Surface evaluation produced invalid geometry')
    if orient:
        original=mesh.faces.copy()
        mesh.fix_normals(multibody=True)
        for patch,(start,end) in zip(document['patches'],ranges):
            if end>start and not np.array_equal(original[start],mesh.faces[start]):
                patch['orientation']=-patch.get('orientation',1)
    mesh.metadata[METADATA_KEY] = document
    return mesh


def load_mesh(data):
    """Merge scene geometry while retaining Three.js node-extras surface documents."""
    import io
    import trimesh
    incoming = trimesh.load(io.BytesIO(data),file_type='glb',process=False)
    if isinstance(incoming,trimesh.Trimesh):return incoming
    metadata = None
    portable=dict(incoming.metadata)
    parts=[]
    for node in incoming.graph.nodes_geometry:
        transform,name = incoming.graph[node]
        geometry=incoming.geometry[name]
        part=geometry.copy()
        # Trimesh.copy clears cached data, including imported NORMAL attributes.
        # Retain just those normals, not the potentially large geometry caches.
        source_normals=geometry.vertex_normals.copy()
        part.apply_transform(transform)
        try:
            transformed_normals=np.linalg.solve(transform[:3,:3].T,source_normals.T).T
            transformed_normals/=np.maximum(np.linalg.norm(transformed_normals,axis=1)[:,None],1e-30)
            part.vertex_normals=transformed_normals
        except np.linalg.LinAlgError:
            # A singular node collapses geometry; preserve the old geometric
            # fallback rather than inventing an inverse normal transform.
            pass
        # Exporters may place userData on a parent Group rather than the mesh.
        cursor=node
        visited=set()
        while cursor in incoming.graph.transforms.parents and cursor not in visited:
            visited.add(cursor)
            parent=incoming.graph.transforms.parents[cursor]
            extras=incoming.graph.transforms.edge_data.get((parent,cursor),{}).get('metadata',{})
            portable.update(extras)
            metadata=extras.get(METADATA_KEY,metadata)
            cursor=parent
        metadata=part.metadata.get(METADATA_KEY,metadata)
        parts.append(part)
    if not parts:raise ValueError('Choose a nonempty mesh')
    # concatenate(single_mesh) makes another cache-clearing copy.
    mesh=parts[0] if len(parts)==1 else trimesh.util.concatenate(parts)
    mesh.metadata.update(portable)
    metadata=incoming.metadata.get(METADATA_KEY,metadata)
    if metadata is not None:
        validate(metadata)
        mesh.metadata[METADATA_KEY]=metadata
    return mesh


def apply_edit(document, operation, base_revision):
    points=validate(document)
    if not isinstance(operation,dict):raise ValueError('Invalid surface operation')
    if base_revision != document['revision']:
        raise ValueError('Surface revision changed; reload the current controls')
    result=copy.deepcopy(document)
    kind=operation.get('kind')
    selected=operation.get('ids',[])
    if not isinstance(selected,list) or len(selected)>len(points) or any(type(i)is not int or i<0 or i>=len(points) for i in selected):
        raise ValueError('Invalid control selection')
    selected=sorted(set(selected))
    pins=set(result.get('pins',[]))
    if kind=='restore':
        state=operation.get('state')
        validate(state)
        if state['id']!=document['id'] or state.get('source_sha256')!=document.get('source_sha256'):
            raise ValueError('History belongs to another surface document')
        result=copy.deepcopy(state)
        result['revision']=document['revision']
    elif kind=='refine':
        if pins:raise ValueError('Unpin controls before adding a control row; the evaluated shape will stay unchanged')
        rebuilt=[];new_points=[];shared={}
        for patch in result['patches']:
            grid=np.asarray(patch['controls']);w=np.asarray(patch['weights'])
            h=np.concatenate([points[grid]*w[:,:,None],w[:,:,None]],axis=2)
            ku=np.asarray(patch['knots_u']);kv=np.asarray(patch['knots_v'])
            pu,pv=len(ku)-grid.shape[0]-1,len(kv)-grid.shape[1]-1
            if max(grid.shape)>=16:raise ValueError('This surface already has the current maximum control density')
            su=BSpline(ku,h,pu,axis=0).insert_knot(.5)
            sv=BSpline(kv,su.c,pv,axis=1).insert_knot(.5)
            values=np.moveaxis(sv.c,0,1)
            nu,nv=values.shape[:2]
            ids=np.zeros((nu,nv),dtype=int)
            for i in range(nu):
                for j in range(nv):
                    if i in (0,nu-1) and j in (0,nv-1):
                        key=('corner',int(grid[0 if i==0 else -1,0 if j==0 else -1]))
                    elif i in (0,nu-1) or j in (0,nv-1):
                        edge=tuple(int(n) for n in (grid[0 if i==0 else -1,:] if i in (0,nu-1) else grid[:,0 if j==0 else -1]))
                        k,n=(j,nv) if i in (0,nu-1) else (i,nu)
                        if edge>edge[::-1]:edge,k=edge[::-1],n-1-k
                        key=('corner',edge[0]) if len(set(edge))==1 else ('edge',edge,k)
                    else:key=(patch['id'],i,j)
                    p=values[i,j,:3]/values[i,j,3]
                    if key not in shared:shared[key]=len(new_points);new_points.append(p.tolist())
                    ids[i,j]=shared[key]
            rebuilt.append({**patch,'controls':ids.tolist(),'weights':values[:,:,3].tolist(),
                            'knots_u':su.t.tolist(),'knots_v':sv.t.tolist()})
        result['points']=new_points;result['patches']=rebuilt
        for feature in result.get('features',[]):feature['point_ids']=list(range(len(new_points)))
    elif kind=='convert':
        feature=next((f for f in result.get('features',[]) if f['id']==operation.get('feature')),None)
        if feature is None:raise ValueError('Recognized feature not found')
        feature['edited']=True
    elif kind=='planarize':
        if len(selected)<3 or len(selected)>256:raise ValueError('Select 3–256 controls to make planar')
        if any(not feature.get('edited') and set(feature['point_ids']).intersection(selected) for feature in result.get('features',[])):
            raise ValueError('Convert recognized geometry to freeform controls before making controls planar')
        from pathlib import Path
        import tempfile
        from .runtime import require_runtime
        from .reconstruction import run
        chosen=points[selected];center=chosen.mean(axis=0)
        normal=np.asarray(operation.get('normal',[0,1,0]),dtype=float)
        if normal.shape!=(3,) or not np.isfinite(normal).all() or np.linalg.norm(normal)<1e-12:raise ValueError('Choose a valid working-plane normal')
        normal/=np.linalg.norm(normal)
        with tempfile.TemporaryDirectory(prefix='genie-surface-precision-') as directory:
            path=Path(directory)/'request.json'
            path.write_text(json.dumps({'points':chosen.tolist(),'normal':normal.tolist(),'offset':float(center@normal),
                'pinned':[i for i,n in enumerate(selected) if n in pins]}),encoding='utf-8')
            try:solved=json.loads(run([require_runtime()['precision'],path],timeout=20))
            except RuntimeError as error:raise ValueError(str(error)) from error
        points[selected]=solved;result['points']=points.tolist();result['appearance_stale']=True
    elif kind=='pin':
        result['pins']=sorted(pins.union(selected) if operation.get('enabled',True) else pins.difference(selected))
    elif kind=='calibrate':
        result['calibration']={'unit':operation['unit'],'scale':float(operation['scale'])}
    elif kind in ('move','rotate','scale'):
        if not selected or pins.intersection(selected):raise ValueError('Select movable controls; pinned controls cannot move')
        if any(not feature.get('edited') and set(feature['point_ids']).intersection(selected) for feature in result.get('features',[])):
            raise ValueError('Convert recognized geometry to freeform controls before moving individual controls')
        vector=np.asarray(operation.get('value'),dtype=float)
        if vector.shape!=(3,) or not np.isfinite(vector).all():raise ValueError('Enter three finite values')
        original=points.copy()
        center=points[selected].mean(axis=0)
        if kind=='move':points[selected]+=vector
        elif kind=='scale':
            if (vector<=0).any() or (vector>100).any():raise ValueError('Scale factors must be between zero and 100')
            points[selected]=center+(points[selected]-center)*vector
        else:
            from scipy.spatial.transform import Rotation
            points[selected]=center+Rotation.from_euler('xyz',vector,degrees=True).apply(points[selected]-center)
        symmetry=operation.get('symmetry')
        if symmetry in ('x','y','z'):
            from scipy.spatial import cKDTree
            axis='xyz'.index(symmetry)
            reflected=original[selected].copy();reflected[:,axis]*=-1
            distance,partner=cKDTree(original).query(reflected)
            extent=max(float(np.ptp(original,axis=0).max()),1e-9)
            for source,target,error in zip(selected,partner,distance):
                if target in selected or error>extent*1e-4:continue
                if int(target) in pins:raise ValueError('A mirrored control is pinned')
                points[target]=points[source];points[target,axis]*=-1
        result['points']=points.tolist()
        result['appearance_stale']=True
        # Arbitrary control edits explicitly convert affected analytic features to freeform.
        for feature in result.get('features',[]):
            if set(feature['point_ids']).intersection(selected):feature['edited']=True
    elif kind=='radius':
        features=result.get('features',[])
        feature=next((f for f in features if f['id']==operation.get('feature')),None)
        radius=float(operation.get('radius',0))
        if not feature or feature['kind'] not in ('sphere','cylinder') or feature.get('edited') or not math.isfinite(radius) or radius<=0:
            raise ValueError('Select an unmodified recognized sphere or cylinder and a positive radius')
        ids=feature['point_ids']
        if pins.intersection(ids):raise ValueError('This feature contains pinned controls')
        center=np.asarray(feature['center']);delta=points[ids]-center
        if feature['kind']=='cylinder':
            axis=np.asarray(feature['axis']);axial=np.outer(delta@axis,axis)
            points[ids]=center+axial+(delta-axial)*(radius/feature['radius'])
        else:points[ids]=center+delta*(radius/feature['radius'])
        feature['radius']=radius
        result['points']=points.tolist();result['appearance_stale']=True
    else:raise ValueError('Unsupported surface edit')
    result['revision']+=1
    validate(result)
    return result
