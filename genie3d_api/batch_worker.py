"""One independent image/prompt → one standard project, in a disposable process."""
from __future__ import annotations

import gc
import os
from pathlib import Path

from genie3d_api.batch_store import atomic_json, file_hash


def publish_preview(image, target: Path) -> None:
    """Publish only a complete, bounded PNG while the UI polls the live item."""
    image.thumbnail((320, 240))
    temporary = target.with_suffix('.png.tmp')
    image.save(temporary, format='PNG')
    os.replace(temporary, target)


def validate_mesh(path: Path) -> dict:
    import numpy as np
    import trimesh
    mesh = trimesh.load(path, force='mesh', process=False)
    if not len(mesh.vertices) or not len(mesh.faces) or not np.isfinite(mesh.vertices).all():
        raise ValueError('Generated GLB is empty or contains non-finite geometry.')
    return {'vertex_count': len(mesh.vertices), 'triangle_count': len(mesh.faces)}


def run_item(folder: str, item: dict, settings: dict, *, log=lambda _: None,
             progress=lambda _: None, check_cancel=lambda: None) -> dict:
    import uuid
    uuid.UUID(item['id'])
    if item['kind'] not in ('image', 'prompt') or item['attempt'] < 1:
        raise ValueError('Invalid batch worker item.')
    from PIL import Image, ImageOps
    from genie3d_api.gen_runner import release_generation_models, load_texture_pipeline, format_image_for_hunyuan
    from genie3d_api.fusion_pipeline import generate_hunyuan_prior_isolated
    from genie3d_api.project_service import ProjectService

    group = Path(folder)
    work = group / 'items' / item['id']
    work.mkdir(parents=True, exist_ok=True)
    attempt = work / f"attempt-{item['attempt']:04d}"
    attempt.mkdir()  # Attempts never overwrite another worker's partial result.
    original = attempt / 'source.png'
    mask = attempt / 'mask.png'
    view_plan = None
    actual_model = None
    phase = item.get('phase') or 'full'
    check_cancel()
    if item['kind'] == 'prompt':
        if phase == 'mesh':
            prior = item.get('result') or {}
            saved_rel = prior.get('concept')
            if not saved_rel:
                raise ValueError('Saved concept image is required before 3D generation.')
            group_root = group.resolve()
            saved_concept = (group_root / saved_rel).resolve()
            if saved_concept.is_symlink() or not saved_concept.is_relative_to(group_root) or not saved_concept.is_file():
                raise ValueError('Saved concept image is missing.')
            expected_hash = prior.get('concept_sha256')
            if expected_hash and file_hash(saved_concept) != expected_hash:
                raise ValueError('Saved concept image failed integrity check.')
            original.write_bytes(saved_concept.read_bytes())
            with Image.open(original) as image:
                publish_preview(image, attempt / 'preview.png')
            view_plan = prior.get('view_plan')
            actual_model = prior.get('concept_model') or settings.get('concept_model')
        else:
            log('Generating concept image')
            concept_only = phase == 'concepts'
            progress(.05 if concept_only else .03)
            import threading
            from genie3d_api.concept_generator import generate_2d_concept
            from genie3d_api import reference_progress
            req_id = f"batch-{item['id']}-{item['attempt']}"
            stop_poll = threading.Event()
            def poll_concept_progress():
                last_stage = None
                last_percent = -1
                while not stop_poll.wait(.25):
                    snap = reference_progress.snapshot(req_id)
                    if not snap:
                        continue
                    pct = int(snap.get('percent', 0))
                    stage = snap.get('stage') or ''
                    if pct > last_percent:
                        last_percent = pct
                        low, span = (.05, .90) if concept_only else (.03, .07)
                        progress(low + span * min(1.0, max(0.0, pct / 100.0)))
                    if stage and stage != last_stage:
                        last_stage = stage
                        log(stage)
            poller = threading.Thread(target=poll_concept_progress, daemon=True, name='batch-concept-progress')
            with reference_progress.track(req_id):
                poller.start()
                try:
                    concept = generate_2d_concept(item['prompt'], seed=item['seed'],
                                                 model_id=settings['concept_model'], view_mode='auto')
                finally:
                    stop_poll.set()
                    poller.join(timeout=2)
            original.write_bytes(concept[0])
            with Image.open(original) as image:
                publish_preview(image, attempt / 'preview.png')
            view_plan = concept.view_plan
            actual_model = concept.model_id
            # Drop reference adapter owners before segmentation/shape admission.
            concept = None
            release_generation_models()
            if concept_only:
                relative = lambda path: path.relative_to(group).as_posix()
                concept_result = {
                    'phase': 'concepts',
                    'concept': relative(original),
                    'preview': relative(attempt / 'preview.png'),
                    'concept_sha256': file_hash(original),
                    'view_plan': view_plan,
                    'concept_model': actual_model,
                }
                atomic_json(attempt / 'concept.json', concept_result)
                log('Concept image ready')
                progress(1)
                return concept_result
            progress(.10)
            log('Concept image ready')
    else:
        with Image.open(group / item['source']) as image:
            ImageOps.exif_transpose(image).convert('RGBA').save(original)
    check_cancel()
    log('Isolating subject')
    progress(.12)
    from genie3d_api.batch_prepared import reviewed_subject
    prepared = reviewed_subject(group / item['source']) if item['kind'] == 'image' else None
    with Image.open(prepared or original) as image:
        rgba = image.convert('RGBA')
        has_mask = prepared is not None or rgba.getchannel('A').getextrema()[0] < 255
        if has_mask:
            rgba.save(mask)
        rgba = None
    if not has_mask:
        from genie3d_api.segmentation import remove_background
        isolated, _ = remove_background(original.read_bytes(), engine_id='birefnet_general')
        mask.write_bytes(isolated)
        isolated = None
    with Image.open(mask) as image:
        if image.convert('RGBA').getchannel('A').getbbox() is None:
            raise ValueError('Subject isolation produced an empty mask.')
        publish_preview(image, attempt / 'preview.png')
    release_generation_models()
    check_cancel()
    log('Generating Hunyuan 3D 2.1 mesh')
    output = attempt / 'model.glb'
    generation = generate_hunyuan_prior_isolated(str(mask), str(output), steps=settings['steps'],
        guidance=settings['guidance'], octree_res=settings['octree_res'], seed=item['seed'],
        log=log, progress=lambda value: progress(.2 + .6 * value), check_cancel=check_cancel)
    release_generation_models()
    gc.collect()
    check_cancel()
    surface_report = None
    if settings['cadfit'] or settings.get('surface_finish') or settings['generate_texture']:
        import trimesh
        mesh = trimesh.load(output, force='mesh', process=False)
        if settings['cadfit']:
            from genie3d_api.cadfit_finish import finish_mesh
            mesh, _ = finish_mesh(mesh, str(attempt / 'cadfit'), log=log, check_cancel=check_cancel)
        if settings.get('surface_finish'):
            from genie3d_api.surfaces.finish import finish_mesh
            mesh,surface_report=finish_mesh(mesh,attempt/'surface',settings.get('surface_finish_options'),log=log,check_cancel=check_cancel)
        if settings['generate_texture']:
            from genie3d_api.surfaces.document import capture_controls,retain_controls
            surface_snapshot=capture_controls(mesh)
            with Image.open(mask) as image:
                formatted = format_image_for_hunyuan(image.convert('RGBA'))
            paint = load_texture_pipeline(log_fn=log)
            from genie3d_api.surfaces.document import paint_preserving_controls
            mesh,texture_error = paint_preserving_controls(mesh,paint,image=formatted)
            if texture_error:
                log('Texture failed; editable surface retained: '+texture_error)
                surface_report['texture_error']=texture_error
            retain_controls(surface_snapshot,mesh)
            surface_snapshot=None
            paint = None
        mesh.export(output)
        mesh = None
        release_generation_models()
    counts = validate_mesh(output)
    check_cancel()
    progress(.9)
    log('Saving child project')
    provenance = {**settings, 'model_version': '2.1', 'seed': item['seed'],
                  'surface_report': surface_report,
                  'surface_document': bool(surface_report and surface_report.get('accepted')),
                  'batch_id': group.name, 'batch_item_id': item['id'],
                  'concept_model': actual_model, 'view_plan': view_plan}
    if item['kind'] == 'image':
        sheet_receipt = (group / item['source']).parent / 'sheet.json'
        if sheet_receipt.is_file():
            import json
            provenance['sheet'] = json.loads(sheet_receipt.read_text(encoding='utf-8'))
    project = attempt / 'project.genie3d'
    # One item is packaged at a time; archive file paths stream directly from
    # disk. No mesh list or original dataset is retained in the API/renderer.
    state = {'name': item['name'], 'uuid': item['id'], 'prompt': item.get('prompt') or '',
             'active_concept_id': 'concept_01', 'active_mesh_id': 'mesh_01',
             'concepts': [{'id': 'concept_01', 'prompt': item.get('prompt') or '', 'view_plan': view_plan}],
             'meshes': [{'id': 'mesh_01', 'source_concept_id': 'concept_01',
                         'generation': provenance, **counts}]}
    mesh_paths=[str(output)]
    if surface_report and surface_report.get('accepted'):
        provenance['surface_original_mesh_id']='original_surface'
        state['meshes'].insert(0,{'id':'original_surface','label':'Original before surface finish','generation':{**provenance,'surface_finish':False,'surface_document':False}})
        mesh_paths.insert(0,str(attempt/'surface/original.glb'))
    ProjectService.save_project(str(project), state, source_image_path=str(original), mask_image_path=str(mask),
        concept_image_paths=[str(original)], concept_mask_bytes_list=[mask.read_bytes()],
        mesh_paths_list=mesh_paths, mesh_preview_bytes_list=[(attempt / 'preview.png').read_bytes()]*len(mesh_paths))
    import zipfile
    with zipfile.ZipFile(project) as archive:
        if archive.testzip() is not None:
            raise ValueError('Saved child project failed archive validation.')
    relative = lambda path: path.relative_to(group).as_posix()
    result = {'project': relative(project), 'glb': relative(output), 'preview': relative(attempt / 'preview.png'),
              'project_sha256': file_hash(project), 'glb_sha256': file_hash(output),
              **counts, 'generation': generation}
    atomic_json(attempt / 'result.json', result)
    progress(1)
    return result
