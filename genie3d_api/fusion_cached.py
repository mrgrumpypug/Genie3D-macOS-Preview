"""Re-fuse registered candidates into a new immutable reconstruction version."""
from dataclasses import asdict
import json
from pathlib import Path
import shutil
import time
import numpy as np
import trimesh
from genie3d_api.fusion_buffers import DiskMeshes, save_geometry
from genie3d_api.fusion_evidence import EvidenceBundle, ReconstructionResult, compute_support, evaluate_mesh, surface_labels
from genie3d_api.fusion_geometry import upright_transform, prepare_printable
from genie3d_api.fusion_regions import fuse_candidates, REGIONAL_REVISION
from genie3d_api.fusion_engine import _write_json, _revision
from genie3d_api.fusion_resources import ResourceMonitor
from genie3d_api.fusion_decision import decide_assembly
from genie3d_api.fusion_evidence import refinement_accepted
from genie3d_api.error_formatter import ReconstructionQualityError


def refuse_saved(state_path, output_path, preferred_source_id, *, log=lambda m: None,
                 progress=lambda v: None, check_cancel=lambda: None, generate_texture=None, action='assemble',
                 surface_finish=False, surface_finish_options=None):
    if action not in ('assemble', 'use_candidate'):
        raise ValueError('Unknown cached reconstruction action')
    original = Path(state_path).parent
    state = json.loads(Path(state_path).read_text(encoding='utf-8'))
    output = Path(output_path)
    work = output.with_suffix('.reconstruction')
    if output.exists() or work.exists():
        raise ValueError('Existing reconstruction versions cannot be overwritten')
    priors = [p for p in state.get('priors', []) if p.get('transform') is not None]
    if not any(p['source_id'] == preferred_source_id for p in priors):
        raise ValueError('Preferred source has no registered candidate')
    def asset(name):
        if Path(name).name != name or not (original/name).is_file():
            raise ValueError('Saved reconstruction asset is unavailable')
        return original/name
    # Stable identities and original seeds/revisions remain attached to cached priors.
    work.mkdir(parents=True)
    names = {'evidence.npz'} | {p['path'] for p in priors}
    for source in state['sources']:
        names.update((source['image'], source['mask']))
    for name in names:
        check_cancel()
        shutil.copy2(asset(name), work/name)
    parent_id = state['reconstruction_id']
    state.update(reconstruction_id=output.stem, parent_reconstruction_id=parent_id,
                 status='running', stages={}, cached_candidates_only=True)
    for name in ('result', 'regional_fusion', 'texture', 'generated_fill'):
        state.pop(name, None)
    state['settings'].update(preferred_source_id=preferred_source_id, fusion_strategy=REGIONAL_REVISION)
    if generate_texture is not None:
        state['settings']['generate_texture'] = bool(generate_texture)
    state['settings']['surface_finish'] = bool(surface_finish)
    state['refusion_source'] = {p.name: _revision(p) for p in Path(__file__).parent.glob('fusion_*.py')}
    _write_json(work/'state.json', state)
    started = time.perf_counter()
    monitor = ResourceMonitor().start()
    try:
        evidence = EvidenceBundle.load(work/'evidence.npz')
        if action == 'assemble':
            compute_support(evidence)
            from genie3d_api.fusion_photo_detail import photo_detail_evidence
            patches, quality_maps, state['photo_detail'] = photo_detail_evidence(
                [str(work/s['image']) for s in state['sources']],evidence,work,check_cancel)
            del patches, quality_maps
        priors.sort(key=lambda p: p['source_id'] != preferred_source_id)
        meshes, indices = [], []
        source_ids = [s['id'] for s in state['sources']]
        for p in (priors[:1] if action == 'use_candidate' else priors):
            check_cancel()
            mesh = trimesh.load(work/p['path'], force='mesh', process=False)
            mesh.apply_transform(np.asarray(p['transform']))
            meshes.append(save_geometry(work/f'cached-aligned-{len(meshes)}.npz', mesh))
            del mesh
            indices.append(source_ids.index(p['source_id']))
        progress(.15)
        log('Reusing registered Hunyuan 2.1 candidates and photographic evidence')
        buffered = DiskMeshes(meshes)
        reference = buffered[0]
        before = evaluate_mesh(reference, evidence, resolution=256)
        if action == 'use_candidate':
            mesh, quality = reference, before
            regional = decide_assembly({}, preferred_source_id, action=action)
        else:
            try:
                proposal, report = fuse_candidates(buffered, indices, evidence, work,
                    resolution=int(state['settings'].get('octree_res', 384)), check_cancel=check_cancel)
                proposal.export(work/'regional-proposal.glb')
                proposed_quality = evaluate_mesh(proposal, evidence, resolution=256)
                report.update(quality=proposed_quality, baseline_quality=before,
                              per_view_gate_passed=refinement_accepted(before, proposed_quality))
                regional = decide_assembly(report, preferred_source_id, proposal_asset='regional-proposal.glb')
                if regional['decision'] == 'accepted':
                    mesh, quality = proposal, proposed_quality
                    del reference
                else:
                    mesh, quality = reference, before
                    del proposal
            except ReconstructionQualityError as error:
                regional = decide_assembly({'rejection_reasons':[str(error)]}, preferred_source_id)
                mesh, quality = reference, before
        state['regional_fusion'] = regional
        state['regional_candidate_order'] = [p['path'] for p in priors]
        mesh.export(work/'world-mesh.glb')
        labels = surface_labels(mesh, evidence)
        transform = upright_transform(evidence, mesh)
        mesh.apply_transform(transform)
        if (work/'assembly-regions.glb').is_file():
            regions=trimesh.load(work/'assembly-regions.glb',force='mesh',process=False)
            regions.apply_transform(transform)
            regions.export(work/'assembly-regions.glb')
        mesh.visual = trimesh.visual.TextureVisuals(material=trimesh.visual.material.PBRMaterial(
            baseColorFactor=[.6, .64, .7, 1.], roughnessFactor=.65, metallicFactor=.05))
        mesh.export(work/'geometry.glb')
        overlay = mesh.copy()
        overlay.visual.vertex_colors = np.array([[140,140,140,255],[30,190,120,255],[240,120,40,255]],np.uint8)[labels]
        overlay.export(work/'support.glb')
        np.savez_compressed(work/'provenance.npz', labels=labels, vertices=mesh.vertices, faces=mesh.faces)
        warnings = ['Experimental cached candidate fusion; inspect detail and inferred regions.']
        if regional['decision'] != 'accepted':
            warnings.append(regional['summary'])
        progress(.7)
        printable = None
        if mesh.is_watertight:
            try:
                if regional['decision'] == 'rejected':
                    raise ValueError('Assembly has not passed regional geometry checks; review the proposal before printing.')
                if regional.get('additional_components',0):
                    raise ValueError('Assembly created additional components; review seams before printing.')
                print_mesh, state['print_validation'] = prepare_printable(mesh)
                print_mesh.export(work/'printable.stl')
                printable = 'printable.stl'
            except Exception as error:
                warnings.append('Printable derivative unavailable: '+str(error))
        if surface_finish:
            from genie3d_api.surfaces.finish import finish_mesh
            mesh,state['surface_finish']=finish_mesh(mesh,work/'surface-finish',surface_finish_options,
                log=log,check_cancel=check_cancel)
            mesh.export(canonical)
        if state['settings'].get('generate_texture'):
            from genie3d_api.fusion_texture import bake_photos
            from genie3d_api.gen_runner import validate_textured_glb
            from PIL import Image
            calibrated = EvidenceBundle.load(work/'evidence.npz')
            calibrated.support, calibrated.conflict = evidence.support, evidence.conflict
            calibrated.extrinsics = np.stack([(np.vstack([e[:3], [0,0,0,1]])@np.linalg.inv(transform))[:3] for e in evidence.extrinsics])
            mesh, texture = bake_photos(mesh, calibrated, [str(work/s['image']) for s in state['sources']], check_cancel=check_cancel)
            Image.fromarray(texture.pop('support_mask')).save(work/'texture-support.png')
            state['texture'] = texture
            warnings.append('Photo color rebaked; unsupported regions retain neutral color.')
        check_cancel()
        mesh.export(work/'result.glb')
        if state['settings'].get('generate_texture'):
            validate_textured_glb(work/'result.glb')
        check_cancel()
        shutil.copy2(work/'result.glb', output)
        result = ReconstructionResult(output.stem, 'result.glb', mode='evidence-guided' if regional['decision'] == 'accepted' else 'prior-only', quality=quality,
            warnings=warnings, printable_path=printable,
            texture_path='result.glb' if state['settings'].get('generate_texture') else None)
        state.update(status='complete', result=asdict(result), canonical_transform=transform.tolist(),
                     resources=monitor.finish(), elapsed_seconds=round(time.perf_counter()-started,2))
        _write_json(work/'state.json',state)
        diagnostics = dict(pipeline='fusion-evidence-v1', fusion_strategy=REGIONAL_REVISION,
            surface_finish=state.get('surface_finish'),
            reconstruction_id=output.stem, camera_count=len(evidence.depth), mesh_vertices=len(mesh.vertices),
            mesh_faces=len(mesh.faces), mesh_watertight=bool(mesh.is_watertight), printable_validated=bool(printable),
            quality=quality, warnings=warnings, elapsed_seconds=state['elapsed_seconds'], cached_candidates_only=True,
            regional_fusion=regional, reconstruction_mode=result.mode)
        _write_json(output.with_suffix('.diagnostics.json'),diagnostics)
        progress(1.)
        return diagnostics
    except BaseException:
        state.update(status='failed', resources=monitor.finish())
        _write_json(work/'state.json',state)
        raise
    finally:
        monitor.finish()
