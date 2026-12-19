"""Local-only surface API; client uploads never select worker filesystem paths."""
import asyncio
import json
from pathlib import Path
import re
import threading
import uuid
from collections import OrderedDict
from fastapi import APIRouter,File,Form,HTTPException,UploadFile
from fastapi.responses import FileResponse,Response
from fastapi.routing import APIRoute

from .runtime import capabilities,ROOT
from .document import load_mesh,apply_edit,tessellate,validate,METADATA_KEY
from .finish import validate_request

class SurfaceRoute(APIRoute):
    def get_route_handler(self):
        handler=super().get_route_handler()
        async def bounded_form(request):
            # A real control document exceeds Starlette's default 1 MiB field
            # limit. Bound surface forms explicitly and cache them before DI.
            if request.headers.get('content-type','').startswith('multipart/form-data'):
                await request.form(max_files=1,max_fields=8,max_part_size=16*1024**2)
            return await handler(request)
        return bounded_form


router=APIRouter(prefix='/surfaces',tags=['surfaces'],route_class=SurfaceRoute)
_revision_lock=threading.Lock()
_revisions=OrderedDict()


def revision_key(session, doc):
    if session != 'legacy':uuid.UUID(session)
    return (session,doc['id'])


def remember(key, revision):
    _revisions[key]=revision
    _revisions.move_to_end(key)
    while len(_revisions)>1024:_revisions.popitem(last=False)


def output_root():
    from genie3d_api.gen_runner import OUTPUT_DIR
    return Path(OUTPUT_DIR)


@router.get('/capabilities')
def readiness():return capabilities()


async def read_mesh(upload):
    data=await upload.read(256*1024**2+1)
    if not data or len(data)>256*1024**2:raise HTTPException(422,'Choose a GLB up to 256 MiB')
    return data


@router.post('/inspect')
async def inspect(mesh:UploadFile=File(...),session:str=Form('legacy')):
    try:
        loaded=await asyncio.to_thread(load_mesh,await read_mesh(mesh))
        doc=loaded.metadata.get(METADATA_KEY)
        if doc:
            with _revision_lock:
                key=revision_key(session,doc)
                remember(key,_revisions.get(key,doc['revision']))
        return {'document':doc}
    except (ValueError,KeyError,TypeError) as error:raise HTTPException(422,str(error)) from error


@router.post('/reconstruct')
async def reconstruct(mesh:UploadFile=File(...),settings:str=Form('{}')):
    try:
        normalized=validate_request(True,False,json.loads(settings))
        data=await read_mesh(mesh)
        await asyncio.to_thread(load_mesh,data)
        identity=str(uuid.uuid4());root=output_root()/f'{identity}-surface'
        root.mkdir(parents=True,exist_ok=False);(root/'input.glb').write_bytes(data)
        from .jobs import submit
        job=submit(identity,root,normalized)
        return {'job_id':identity,'state':job.status}
    except RuntimeError as error:raise HTTPException(409,str(error)) from error
    except (ValueError,KeyError,TypeError) as error:raise HTTPException(422,str(error)) from error


@router.post('/bake')
async def bake(mesh:UploadFile=File(...)):
    data=await read_mesh(mesh)
    def execute():
        result=load_mesh(data)
        doc=result.metadata.get(METADATA_KEY)
        if doc and doc['calibration']['unit']!='model':
            from .document import calibration_meters
            result.apply_scale(calibration_meters(doc))
        result.metadata.pop(METADATA_KEY,None)
        return result.export(file_type='glb')
    try:return Response(await asyncio.to_thread(execute),media_type='model/gltf-binary')
    except (ValueError,KeyError,TypeError) as error:raise HTTPException(422,str(error)) from error


@router.post('/revise')
async def revise(document:str=Form(...),operation:str=Form(...),base_revision:int=Form(...),session:str=Form('legacy')):
    if len(document)>16*1024**2 or len(operation)>16*1024**2:raise HTTPException(422,'Surface edit exceeds document limits')
    try:
        doc=json.loads(document);change=json.loads(operation);validate(doc)
        key=revision_key(session,doc)
        def execute():
            # Solves for one document serialize; a stale caller never commits over a
            # newer revision. Expensive evaluation runs off the async event loop.
            with _revision_lock:
                revision=_revisions.get(key,doc['revision'])
                if revision!=base_revision:raise ValueError('Surface revision changed; reload current controls')
                updated=apply_edit(doc,change,base_revision)
                result=tessellate(updated)
                if len(result.vertices)>300_000:raise ValueError('Edited surface exceeds mesh budget')
                if (result.area_faces<=max(float(result.extents.max())**2,1e-24)*1e-16).any():
                    raise ValueError('The edit collapses part of the surface; reduce the movement')
                if updated.get('solid') and not result.is_volume:
                    raise ValueError('The edit breaks the oriented solid; reduce the movement')
                data=result.export(file_type='glb')
                remember(key,updated['revision'])
                return data
        return Response(await asyncio.to_thread(execute),media_type='model/gltf-binary')
    except (ValueError,KeyError,TypeError) as error:raise HTTPException(409 if 'revision changed' in str(error) else 422,str(error)) from error


@router.get('/{identity}/{asset}')
def asset(identity:str,asset:str):
    if not re.fullmatch(r'[a-fA-F0-9-]{8,36}',identity) or asset not in ('original','proposal','report'):
        raise HTTPException(404,'Surface asset not found')
    root=output_root()/f'{identity}-surface'
    work=root/'work' if (root/'work').is_dir() else root
    if not work.is_dir():
        work=output_root()/f'{identity}.reconstruction'/'surface-finish'
    target={'original':work/'original.glb','proposal':work/'fit/proposal.glb','report':work/'finish.json'}[asset]
    if not target.is_file():raise HTTPException(404,'Surface asset not available')
    return FileResponse(target,media_type='application/json' if asset=='report' else 'model/gltf-binary')
