"""Sheet provenance and idempotent reviewed-child intake."""
from __future__ import annotations
import asyncio
import json
import os
from pathlib import Path
import shutil
import tempfile
import uuid
import weakref

from fastapi import HTTPException
from genie3d_api.batch_sheets import MAX_BYTES, open_sheet, validate_bounds, VERSION
from genie3d_api.batch_store import atomic_json, file_hash

_locks = weakref.WeakValueDictionary()

def intake_lock(identity):
    lock = _locks.get(identity)
    if lock is None:
        lock = asyncio.Lock()
        _locks[identity] = lock
    return lock

async def owned_io(function, *args):
    """A cancelled upload must not delete files while its disk worker uses them."""
    task = asyncio.create_task(asyncio.to_thread(function, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        try:
            await task
        finally:
            raise

async def write_upload(upload, path, maximum=MAX_BYTES):
    total = 0
    with path.open('xb') as stream:
        while block := await upload.read(1024 * 1024):
            total += len(block)
            if total > maximum:
                raise ValueError('Uploaded image exceeds the size limit.')
            stream.write(block)
        stream.flush()
        os.fsync(stream.fileno())
    return total

def inspect_image(path, preview=None):
    with open_sheet(path.read_bytes()) as decoded:
        size = decoded.size
        if preview is not None:
            decoded.thumbnail((320, 240))
            decoded.save(preview)
    return size

def sheet_provenance(root, sheet_id, bounds, version, crop_size):
    import re
    if not re.fullmatch(r'[a-f0-9]{64}', sheet_id) or version != VERSION:
        raise ValueError('Invalid sheet provenance.')
    sheet_path = root / 'sheets' / (sheet_id + '.source')
    if not sheet_path.is_file() or file_hash(sheet_path) != sheet_id:
        raise ValueError('Original sheet is missing or changed. Upload it again.')
    # Only one decoded crop is needed per upload; sheet dimensions were verified
    # when the immutable original was received.
    info = json.loads(sheet_path.with_suffix('.json').read_text())
    region = validate_bounds(json.loads(bounds), (info['width'], info['height']))
    if crop_size != (region[2]-region[0], region[3]-region[1]):
        raise ValueError('Region source dimensions do not match the sheet bounds.')
    return {'source_sha256': sheet_id, 'source': sheet_path.relative_to(root).as_posix(),
            'bounds': region, 'extraction_version': version}

async def save_sheet(store, identity, image):
    async with intake_lock(identity):
        root = store.folder(identity)
        meta = store.summary(identity)
        if meta['status'] != 'DRAFT' or meta['input_kind'] != 'images':
            raise HTTPException(409, 'Add sheets to a draft image group.')
        directory = root / 'sheets'
        directory.mkdir(exist_ok=True)
        temporary = directory / (str(uuid.uuid4()) + '.upload')
        try:
            await write_upload(image, temporary)
            size = await owned_io(inspect_image, temporary)
            digest = await owned_io(file_hash, temporary)
            target = directory / (digest + '.source')
            if target.exists():
                if file_hash(target) != digest:
                    raise ValueError('Saved sheet integrity check failed.')
            else:
                os.replace(temporary, target)
            atomic_json(target.with_suffix('.json'), {'width': size[0], 'height': size[1]})
            return {'id': digest, 'width': size[0], 'height': size[1]}
        finally:
            temporary.unlink(missing_ok=True)

async def save_child(store, identity, image, prepared, upload_id, sheet_id, bounds, version):
    from genie3d_api.batch_prepared import record_prepared
    try:
        item_id = str(uuid.UUID(upload_id))
    except ValueError as error:
        raise ValueError('Invalid upload identity.') from error
    async with intake_lock(identity):
        root = store.folder(identity)
        meta = store.summary(identity)
        if meta['status'] != 'DRAFT' or meta['input_kind'] != 'images':
            raise HTTPException(409, 'Add images to a draft image group.')
        staging = Path(tempfile.mkdtemp(prefix='intake-', dir=root / 'items'))
        try:
            source = staging / 'source.upload'
            total = await write_upload(image, source)
            size = await owned_io(inspect_image, source, staging / 'intake-preview.png')
            provenance = None
            if sheet_id:
                provenance = await owned_io(sheet_provenance, root, sheet_id, bounds, version, size)
                atomic_json(staging / 'sheet.json', provenance)
            if prepared is not None:
                await write_upload(prepared, staging / 'prepared.png', 64 * 1024 * 1024)
                await owned_io(record_prepared, source, staging / 'prepared.png')
            receipt = {'source_sha256': file_hash(source),
                       'prepared_sha256': file_hash(staging / 'prepared.png') if prepared else None,
                       'sheet': provenance}
            atomic_json(staging / 'intake.json', receipt)
            folder = root / 'items' / item_id
            if folder.exists():
                receipt_path = folder / 'intake.json'
                if not receipt_path.is_file() or json.loads(receipt_path.read_text()) != receipt:
                    raise ValueError('This upload identity already belongs to different input. Return to review.')
                if file_hash(folder / 'source.upload') != receipt['source_sha256'] or (prepared and file_hash(folder / 'prepared.png') != receipt['prepared_sha256']):
                    raise ValueError('Previously uploaded input failed integrity verification.')
            else:
                os.replace(staging, folder)
            try:
                store.item(identity, item_id)
            except FileNotFoundError:
                store.add(identity, name=Path(image.filename or 'Image').stem, kind='image',
                          source=f'items/{item_id}/source.upload', item_id=item_id)
            return {'id': item_id, 'bytes': total}
        finally:
            # Only this request's fresh, private staging folder can be removed.
            if staging.exists():
                shutil.rmtree(staging)
