"""Direct source-preserving region cuts in an isolated manifold runtime.

Coverage cells are a first assembly layout, not the final arbitrary patch graph.
Original triangles survive away from cell boundaries. No source mesh is a base.
"""
from pathlib import Path
import json
import numpy as np
import trimesh
from genie3d_api.error_formatter import ReconstructionQualityError, ReconstructionResourceError

REVISION='coverage-cells-v1'


def assemble_cells(meshes, source_indices, evidence, directory, resolution=384, check_cancel=lambda:None):
    from genie3d_api.fusion_assembly import surface_scores
    from genie3d_api.isolated_worker import run_isolated
    root=Path(__file__).resolve().parents[1]
    runtime=root/'output/experiments/cadfit-runtime/Scripts/python.exe'
    if not runtime.is_file():
        raise ReconstructionQualityError('The isolated geometry runtime is unavailable; original candidates retained.')
    directory=Path(directory).resolve()
    center=np.median(np.array([m.bounds.mean(0) for m in meshes]),axis=0)
    items=[]
    quality=None
    if (directory/'photo-quality.npz').is_file():
        with np.load(directory/'photo-quality.npz') as data: quality=data['quality']
    for number,(mesh,source) in enumerate(zip(meshes,source_indices)):
        check_cancel()
        score,support=surface_scores(mesh,source,evidence,quality)
        camera=-evidence.extrinsics[source,:3,:3].T@evidence.extrinsics[source,:3,3]
        direction=camera-center
        length=float(np.linalg.norm(direction))
        if length<1e-9:
            del mesh, score, support
            continue
        weight=float(np.average(score,weights=mesh.area_faces))
        name=f'assembly-input-{number}.glb'
        mesh.export(directory/name)
        items.append(dict(path=name,source_index=int(source),source_id=evidence.source_ids[source],
                          direction=(direction/length).tolist(),quality=weight))
        del mesh, score, support
    # Near-identical viewing directions compete on fit, rather than divide by quotas.
    chosen=[]
    for item in sorted(items,key=lambda item:(-item['quality'],item['source_id'])):
        if not any(np.dot(item['direction'],other['direction'])>.995 for other in chosen):
            chosen.append(item)
    chosen.sort(key=lambda item:item['source_id'])
    if len(chosen)<2:
        raise ReconstructionQualityError('Registered candidates do not cover two distinct directions; no region assembly was applied.')
    spec=dict(center=center.tolist(),candidates=chosen,resolution=int(resolution))
    (directory/'assembly-cells.json').write_text(json.dumps(spec,indent=2),encoding='utf-8')
    del quality
    report=run_isolated('genie3d_api.fusion_patch_cells:cut_cells',
        args=[str(directory/'assembly-cells.json')],python_executable=str(runtime),
        timeout_s=180,check_cancel=check_cancel,work_dir=directory)
    return trimesh.load(directory/'assembled-cells.glb',force='mesh',process=False),report


def cut_cells(spec_path,*,log=lambda m:None,progress=lambda v:None,check_cancel=lambda:None):
    import manifold3d as manifold
    import psutil
    spec_path=Path(spec_path)
    folder=spec_path.parent
    spec=json.loads(spec_path.read_text())
    center=np.asarray(spec['center'])
    candidates=spec['candidates']
    quality=np.asarray([c['quality'] for c in candidates])
    quality=np.clip(np.sqrt(quality/max(float(np.median(quality)),1e-9)),.5,2.)
    sites=np.asarray([c['direction'] for c in candidates])*quality[:,None]
    before_faces=[]
    # Incremental assembly: union each trimmed piece immediately to bound
    # memory. The running accumulator still grows with the assembled solid,
    # and native Boolean temporaries are owned by the kernel, so the `del`
    # calls below only drop our Python references. Actual allocation failures
    # propagate; host-memory snapshots never stop the Boolean work.
    result_solid = None
    for i,item in enumerate(candidates):
        check_cancel()
        if Path(item['path']).name!=item['path']: raise ValueError('Invalid source asset')
        mesh=trimesh.load(folder/item['path'],force='mesh',process=False)
        if not mesh.is_watertight:
            trimesh.repair.fill_holes(mesh)
            trimesh.repair.fix_inversion(mesh)
            trimesh.repair.fix_winding(mesh)
        trimesh.repair.fix_normals(mesh,multibody=True)
        before_faces.append(len(mesh.faces))
        properties=np.column_stack([mesh.vertices,np.full(len(mesh.vertices),i)]).astype(np.float32)
        solid=manifold.Manifold(manifold.Mesh(vert_properties=properties,tri_verts=np.asarray(mesh.faces,np.uint32)))
        if solid.status()!=manifold.Error.NoError:
            raise ReconstructionQualityError(f'Source surface cannot form a valid solid: {solid.status()}')
        for j in range(len(candidates)):
            if i==j: continue
            normal=sites[i]-sites[j]
            normal/=np.linalg.norm(normal)
            solid=solid.trim_by_plane(normal.tolist(),float(normal@center))
        if solid.is_empty(): continue
        # Incremental union: merge this piece into result and release immediately
        if result_solid is None:
            result_solid = solid
        else:
            intermediate = manifold.Manifold.batch_boolean([result_solid, solid], manifold.OpType.Add)
            if intermediate.status() != manifold.Error.NoError or intermediate.is_empty():
                raise ReconstructionQualityError('Incremental region union failed; check source candidates.')
            # Release both inputs to the union, keep only the merged result
            del result_solid
            del solid
            result_solid = intermediate
        progress(.6*(i+1)/len(candidates))
    check_cancel()
    if result_solid is None:
        raise ReconstructionQualityError('No valid region pieces to assemble.')
    result = result_solid
    del result_solid
    if result.status()!=manifold.Error.NoError or result.is_empty():
        raise ReconstructionQualityError('Region boundaries could not be joined; source candidates retained.')
    output=result.to_mesh()
    properties=np.asarray(output.vert_properties)
    faces=np.asarray(output.tri_verts)
    owners=np.rint(properties[faces,3].mean(1)).astype(int).clip(0,len(candidates)-1)
    # Use the kernel's explicit topology map. Position rounding can merge
    # distinct nearby seam vertices and destroy an otherwise valid solid.
    indices=np.arange(len(properties))
    indices[np.asarray(output.merge_from_vert,dtype=int)]=np.asarray(output.merge_to_vert,dtype=int)
    while not np.array_equal(indices,indices[indices]):
        indices=indices[indices]
    mesh=trimesh.Trimesh(properties[:,:3],indices[faces],process=False)
    mesh.remove_unreferenced_vertices()
    if not mesh.is_watertight:
        raise ReconstructionQualityError('Joined region export is not watertight; sources retained.')
    # A closed Boolean result can still contain exposed cut caps: visible steps
    # caused by disagreement between source surfaces. Do not call that a fit.
    extent=max(float(np.ptp(mesh.vertices,axis=0).max()),1e-9)
    exposed_cut=np.zeros(len(mesh.faces),dtype=bool)
    for i in range(len(candidates)):
        for j in range(i):
            normal=sites[i]-sites[j]
            normal/=np.linalg.norm(normal)
            on_plane=np.abs((mesh.triangles-center)@normal).max(axis=1)<extent*2e-6
            parallel=np.abs(mesh.face_normals@normal)>.9999
            exposed_cut|=on_plane&parallel
    cut_area_fraction=float(mesh.area_faces[exposed_cut].sum()/max(mesh.area,1e-12))
    shares=np.bincount(owners,weights=mesh.area_faces,minlength=len(candidates))/max(mesh.area,1e-12)
    sources=np.array([c['source_index'] for c in candidates])
    np.savez_compressed(folder/'assembly-ownership.npz',vertices=mesh.vertices,faces=mesh.faces,source_index=sources[owners])
    mesh.export(folder/'assembled-cells.glb')
    overlay=mesh.copy()
    palette=np.array([[72,156,240,255],[240,171,65,255],[179,105,225,255],[230,95,132,255]],np.uint8)
    overlay.visual.face_colors=palette[owners%len(palette)]
    overlay.export(folder/'assembly-regions.glb')
    components=len(mesh.split(only_watertight=False))
    report=dict(revision=REVISION,method='coverage-weighted direct region cuts and solid union',
        accepted=bool(components==1 and np.count_nonzero(shares>.001)>=2 and cut_area_fraction<.001),topology_preserved=False,
        exposed_cut_area_fraction=cut_area_fraction,seam_review_required=bool(cut_area_fraction>=.001),
        candidate_count=len(candidates),source_indices=sources.tolist(),surface_area_shares=shares.tolist(),
        components=components,additional_components=max(0,components-1),source_faces=before_faces,
        faces=len(mesh.faces),resolution=spec['resolution'],resampled=False,
        summary=f'{np.count_nonzero(shares>.001)} contributing surfaces; {components} components; original surface detail retained between cuts.',
        limitations='Coverage cells use planar boundaries. Seam steps and arbitrary local close-up insertion need further refinement; no automatic CADFit replacement.')
    (folder/'assembly-report.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
    progress(1.)
    return report
