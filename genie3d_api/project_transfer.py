"""Bounded project upload, streamed assets, and validated reconstruction restoration."""
import os
import tempfile
import time
import uuid
import zipfile
from pathlib import Path

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from .project_service import ProjectService

router = APIRouter(prefix="/project/import")
_sessions = {}
MAX_BYTES = 1024 * 1024 * 1024


def _remove(token):
    session = _sessions.pop(token, None)
    if session:
        try:
            Path(session["path"]).unlink(missing_ok=True)
        except OSError:
            pass


@router.post("")
async def import_project(file: UploadFile = File(...)):
    for token, session in list(_sessions.items()):
        if time.monotonic() - session["created"] > 3600:
            _remove(token)
    descriptor, path = tempfile.mkstemp(prefix="genie-import-", suffix=".genie3d")
    os.close(descriptor)
    restored_folders = []
    try:
        total = 0
        with open(path, "wb") as target:
            while chunk := await file.read(1024 * 1024):
                total += len(chunk)
                if total > MAX_BYTES:
                    raise ValueError("Project exceeds the 1 GiB import limit")
                await run_in_threadpool(target.write, chunk)
        with zipfile.ZipFile(path) as archive:
            if sum(entry.file_size for entry in archive.infolist()) > MAX_BYTES:
                raise ValueError("Expanded project exceeds the 1 GiB import limit")
            if len(archive.namelist()) != len(set(archive.namelist())):
                raise ValueError("Duplicate archive entries")
        result = await run_in_threadpool(ProjectService.load_project, path)
        # Restore only validated, bounded reconstruction members into new private identities.
        reconstruction = result["project"].get("reconstruction")
        if reconstruction:
            import json
            from .gen_runner import OUTPUT_DIR
            remap = {}
            with zipfile.ZipFile(path) as archive:
                for entry in reconstruction["entries"]:
                    new_id = str(uuid.uuid4())
                    folder = Path(OUTPUT_DIR) / f"{new_id}.reconstruction"
                    folder.mkdir(parents=True, exist_ok=False)
                    restored_folders.append(folder)
                    for member in entry["assets"]:
                        filename = member.rsplit("/", 1)[-1]
                        if filename in ("", ".", "..") or ":" in filename or Path(filename).suffix not in (".json", ".npz", ".glb", ".png", ".stl"):
                            raise ValueError("Invalid reconstruction member")
                        with archive.open(member) as source, (folder/filename).open("wb") as target:
                            import shutil
                            shutil.copyfileobj(source, target, length=1024*1024)
                    state_path = folder/"state.json"
                    restored = json.loads(state_path.read_text(encoding="utf-8"))
                    from .fusion_engine import validate_saved_state
                    validate_saved_state(restored)
                    references = [source[key] for source in restored["sources"] for key in ("image", "mask")]
                    references.extend(prior["path"] for prior in restored.get("priors", []))
                    if any(not (folder/name).is_file() for name in references):
                        raise ValueError("Reconstruction archive is missing a referenced source or prior")
                    restored["reconstruction_id"] = new_id
                    state_path.write_text(json.dumps(restored, indent=2), encoding="utf-8")
                    remap[entry["id"]] = new_id
            for mesh in result["project"].get("meshes", []):
                generation = mesh.get("generation") or {}
                old_id = generation.get("reconstruction_id")
                if old_id in remap:
                    generation["reconstruction_id"] = remap[old_id]
        try:
            from .project_library import extract_pictures_from_archive
            extract_pictures_from_archive(Path(path), stem=file.filename)
        except Exception:
            pass
        token = uuid.uuid4().hex
        _sessions[token] = {"path": path, "entries": set(result["file_entries"]), "created": time.monotonic()}
        return {**result, "import_id": token}
    except Exception as exc:
        # Only directories allocated by this import are eligible for cleanup.
        # Never remove a caller-supplied or previously existing reconstruction.
        import shutil
        for folder in restored_folders:
            try:
                if folder.resolve().parent != Path(OUTPUT_DIR).resolve():
                    continue
                shutil.rmtree(folder)
            except OSError:
                pass
        Path(path).unlink(missing_ok=True)
        raise HTTPException(status_code=422, detail=str(exc))


@router.get("/{token}/asset")
def read_asset(token: str, entry: str):
    session = _sessions.get(token)
    if not session or entry not in session["entries"]:
        raise HTTPException(status_code=404, detail="Project asset unavailable")

    def chunks():
        with zipfile.ZipFile(session["path"]) as archive:
            with archive.open(entry) as member:
                while chunk := member.read(1024 * 1024):
                    yield chunk

    media = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
             ".webp": "image/webp", ".glb": "model/gltf-binary"}.get(Path(entry).suffix.lower(), "application/octet-stream")
    return StreamingResponse(chunks(), media_type=media)


@router.delete("/{token}")
def close_import(token: str):
    _remove(token)
    return {"status": "ok"}
