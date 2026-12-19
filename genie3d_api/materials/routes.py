"""Local uploaded-asset reconstruction API. No client-supplied filesystem paths."""
from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path
import uuid

from fastapi import APIRouter, File, Form, HTTPException, UploadFile, Request

router = APIRouter(prefix='/materials', tags=['materials'])
MAX_ASSET = 96*1024**2


async def read_asset(upload):
    data = await upload.read(MAX_ASSET+1)
    if len(data) > MAX_ASSET or data[:4] != b'glTF':
        raise HTTPException(422, 'Upload a GLB smaller than 96 MiB')
    return data


def surface(data):
    import trimesh
    from .reconstruction import load_surface
    try:
        result = load_surface(trimesh.load(io.BytesIO(data), file_type='glb', process=False))
        import numpy as np
        if (not len(result.faces) or not np.isfinite(result.vertices).all()
                or result.faces.min() < 0 or result.faces.max() >= len(result.vertices)):
            raise ValueError('Invalid triangle surface')
        return result
    except MemoryError:
        raise
    except Exception as error:
        raise ValueError('The uploaded GLB could not be decoded as a finite triangle surface') from error


def output_root():
    from genie3d_api.gen_runner import OUTPUT_DIR
    return Path(OUTPUT_DIR)


@router.post('/inspect')
async def inspect(mesh: UploadFile = File(...)):
    data = await read_asset(mesh)
    def inspect_data():
        import numpy as np
        from .reconstruction import portable_metadata, decode_png, png_data
        metadata = portable_metadata(surface(data))
        return {key: value for key, value in metadata.items() if key != 'images'} | {
            'images': {'reference': metadata['images']['reference'], **{
                name: png_data(np.stack([decode_png(metadata['images'][name]) % 256,
                    decode_png(metadata['images'][name]) // 256,
                    np.zeros_like(decode_png(metadata['images'][name]))], axis=-1).astype(np.uint8))
                for name in ('reference_regions', 'region_atlas')}}}
    try:
        return await asyncio.to_thread(inspect_data)
    except (ValueError, KeyError) as error:
        raise HTTPException(422, str(error)) from error


@router.post('/reconstruct')
async def reconstruct(request: Request, mesh: UploadFile = File(...), reference: UploadFile | None = File(None),
                      camera: str = Form(''), atlas_size: int = Form(0), request_id: str = Form(''),
                      source_job: str = Form(''), use_fusion_sources: bool = Form(False),
                      rebuild_topology: bool = Form(True)):
    from .supermat_runtime import inspect_installation
    from .observations import MaterialCamera
    if atlas_size not in (0, 1024, 2048, 4096):
        raise HTTPException(422, 'Choose Auto or a 1024, 2048 or 4096 atlas')
    import re
    if source_job and not re.fullmatch(r'[a-fA-F0-9-]{8,36}', source_job):
        raise HTTPException(422, 'Invalid source asset identity')
    if inspect_installation() is None:
        raise HTTPException(409, 'Install the pinned SuperMat reconstruction backend')
    try:
        camera_data = MaterialCamera.from_dict(json.loads(camera)).to_dict() if camera else None
    except (ValueError, KeyError, TypeError) as error:
        raise HTTPException(422, 'Invalid material camera') from error
    data = await read_asset(mesh)
    if use_fusion_sources and (not source_job or reference is not None or camera_data is not None):
        raise HTTPException(422, 'Choose saved Fusion views or a custom reference and camera')
    if not use_fusion_sources and reference is None:
        raise HTTPException(422, 'Choose the matching reference image')
    image_data = await reference.read(32*1024**2+1) if reference is not None else b''
    if len(image_data) > 32*1024**2:
        raise HTTPException(422, 'Reference image exceeds 32 MiB')
    try:
        job_id = str(uuid.UUID(request_id)) if request_id else str(uuid.uuid4())
    except ValueError as error:
        raise HTTPException(422, 'Invalid material request identity') from error
    root = output_root() / f'{job_id}-materials'
    def prepare():
        from PIL import Image
        # Validate before persisting an uploaded asset or reserving hardware.
        uploaded = surface(data)
        rgba = None
        if use_fusion_sources:
            from .fusion_observations import fusion_source_state
            fusion_source_state(uploaded, output_root(), source_job)
        else:
            with Image.open(io.BytesIO(image_data)) as image:
                if image.width*image.height > 16_000_000:
                    raise ValueError('Reference image exceeds 16 megapixels')
                rgba = image.convert('RGBA')
        root.mkdir(parents=True, exist_ok=False)
        (root / 'input.glb').write_bytes(data)
        if rgba is not None:
            rgba.save(root / 'reference.png')
    try:
        await asyncio.to_thread(prepare)
        if await request.is_disconnected():
            raise HTTPException(499, 'Material request disconnected before admission')
        from .jobs import submit
        job = submit(job_id, root, 'reconstruct', {'camera': camera_data, 'atlas_size': atlas_size,
            'source_job': source_job, 'use_fusion_sources': use_fusion_sources,
            'rebuild_topology': bool(rebuild_topology)})
        return {'job_id': job_id, 'state': job.status}
    except RuntimeError as error:
        raise HTTPException(409, str(error)) from error
    except (ValueError, OSError) as error:
        raise HTTPException(422, str(error)) from error


@router.post('/revise')
async def revise(request: Request, mesh: UploadFile = File(...), changes: str = Form('[]'), regions: UploadFile | None = File(None),
                 strokes: str = Form('[]'), request_id: str = Form(''),
                 rebuild_topology: bool = Form(False)):
    data = await read_asset(mesh)
    try:
        edits = json.loads(changes)
        surface_strokes = json.loads(strokes)
        if not isinstance(edits, list) or len(edits) > 4096:
            raise ValueError('Invalid region changes')
        if not isinstance(surface_strokes, list) or len(surface_strokes) > 256:
            raise ValueError('Invalid surface strokes')
        # Revision validation happens before hardware reservation and job creation.
        from .reconstruction import revise as apply_revision
        await asyncio.to_thread(lambda: apply_revision(
            surface(data), edits, surface_strokes=surface_strokes,
            rebuild_topology=bool(rebuild_topology), validate_only=True
        ))
        identity = str(uuid.UUID(request_id)) if request_id else str(uuid.uuid4())
        root = output_root() / f'{identity}-materials'
        root.mkdir(parents=True, exist_ok=False)
        (root / 'input.glb').write_bytes(data)
        if regions is not None:
            raw = await regions.read(16*1024**2+1)
            if len(raw) > 16*1024**2:
                raise ValueError('Region mask exceeds 16 MiB')
            from PIL import Image
            with Image.open(io.BytesIO(raw)) as mask:
                if mask.width*mask.height > 4096**2:
                    raise ValueError('Region mask is too large')
                import numpy as np
                values = np.asarray(mask)
                if values.ndim == 3:
                    values = values[..., 0].astype(np.uint16) + (values[..., 1].astype(np.uint16) << 8)
                Image.fromarray(values.astype(np.uint16)).save(root / 'regions.png')
        from .jobs import submit
        job_id = root.name.removesuffix('-materials')
        if await request.is_disconnected():
            raise HTTPException(499, 'Material request disconnected before admission')
        job = submit(job_id, root, 'revise', {'changes': edits, 'surface_strokes': surface_strokes,
            'rebuild_topology': bool(rebuild_topology)})
        return {'job_id': job_id, 'state': job.status}
    except RuntimeError as error:
        raise HTTPException(409, str(error)) from error
    except (ValueError, KeyError, TypeError, OSError) as error:
        raise HTTPException(422, str(error)) from error


@router.post('/alignment')
async def alignment(mesh: UploadFile = File(...), reference: UploadFile = File(...),
                    camera: str = Form(''), adjustments: str = Form('{}')):
    data = await read_asset(mesh)
    raw = await reference.read(32*1024**2+1)
    if len(raw) > 32*1024**2:
        raise HTTPException(422, 'Reference image exceeds 32 MiB')
    def preview():
        import numpy as np
        from PIL import Image
        from .observations import MaterialCamera, fit_reference_camera, look_at_camera, render_preview
        from .reconstruction import png_data
        model = surface(data)
        with Image.open(io.BytesIO(raw)) as image:
            if image.width*image.height > 16_000_000:
                raise ValueError('Reference image exceeds 16 megapixels')
            rgba = np.asarray(image.convert('RGBA'))
        if np.mean(rgba[..., 3] > 127) > .98:
            from genie3d_api.hardware_arbiter import arbiter
            from genie3d_api.gen_runner import release_generation_models
            from .reconstruction import prepare_reference
            owner = 'material-alignment-'+str(uuid.uuid4())
            if not arbiter.acquire_exclusive(owner):
                raise RuntimeError('Wait for the current model operation before preparing this reference')
            try:
                release_generation_models()
                folder = output_root()/owner
                folder.mkdir(parents=True, exist_ok=False)
                Image.fromarray(rgba).save(folder/'source.png')
                _, rgba, _ = prepare_reference(folder/'source.png', folder)
            finally:
                arbiter.release(owner)
        if camera:
            fitted = MaterialCamera.from_dict(json.loads(camera))
            report = {'provenance': 'user_corrected'}
        else:
            fitted, report = fit_reference_camera(model, rgba)
        values = json.loads(adjustments)
        limits = {'yaw': (-180, 180), 'pitch': (-45, 45), 'distance': (.6, 1.8), 'x': (-.2, .2), 'y': (-.2, .2)}
        if not isinstance(values, dict) or any(key not in limits for key in values):
            raise ValueError('Invalid camera adjustments')
        for key, value in values.items():
            if not np.isfinite(float(value)) or not limits[key][0] <= value <= limits[key][1]:
                raise ValueError('Camera adjustment is outside its supported range')
        if values:
            center = model.bounds.mean(axis=0)
            delta = fitted.center-center
            yaw = np.arctan2(delta[0], delta[2])+np.deg2rad(values.get('yaw', 0))
            pitch = np.arctan2(delta[1], np.linalg.norm(delta[[0, 2]]))+np.deg2rad(values.get('pitch', 0))
            radius = np.linalg.norm(delta)*values.get('distance', 1)
            position = center+radius*np.array([np.sin(yaw)*np.cos(pitch), np.sin(pitch), np.cos(yaw)*np.cos(pitch)])
            result = look_at_camera(position, center, fitted.width, fitted.height)
            result.intrinsics = fitted.intrinsics.copy()
            result.intrinsics[0, 2] += fitted.width*values.get('x', 0)
            result.intrinsics[1, 2] += fitted.height*values.get('y', 0)
            result.provenance = 'user_corrected'
            fitted = result
        if (fitted.width, fitted.height) != (rgba.shape[1], rgba.shape[0]):
            raise ValueError('Camera/reference dimensions disagree')
        return {'camera': fitted.to_dict(), 'report': report,
                'preview': png_data(render_preview(model, fitted)), 'reference': png_data(rgba)}
    try:
        return await asyncio.to_thread(preview)
    except RuntimeError as error:
        raise HTTPException(409, str(error)) from error
    except (ValueError, KeyError, TypeError, OSError) as error:
        raise HTTPException(422, str(error)) from error
