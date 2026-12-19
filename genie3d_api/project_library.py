"""File-backed project library. Removal moves one validated project to local trash."""
import json
import os
import re
import shutil
import tempfile
import uuid
import zipfile
import io
import threading
from functools import lru_cache
from pathlib import Path
import time
import urllib.parse
from typing import Optional, List

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response

router = APIRouter(prefix="/project/library")
_thumbnail_lock = threading.Lock()


@lru_cache(maxsize=64)
def subject_thumbnail(path: str, modified_ns: int, size: int) -> bytes:
    """Read saved assets only; never run segmentation when browsing projects."""
    from PIL import Image, ImageChops
    with zipfile.ZipFile(path) as archive:
        def read(entry, limit):
            info = archive.getinfo(entry)
            if info.file_size > limit:
                raise ValueError("Thumbnail asset exceeds preview limit")
            return archive.read(info)

        document = json.loads(read("project.json", 16 * 1024 * 1024))
        concepts = document.get("concepts", [])
        concept = next((c for c in concepts if c.get("id") == document.get("active_concept_id")), None)
        concept = concept or (concepts[-1] if concepts else {})
        source = document.get("source", {})
        image_path = concept.get("path") or source.get("original")
        cutter = document.get("cookie_cutter")
        if cutter:
            images = {entry['role']: entry['path'] for entry in cutter.get('images', [])}
            image_path = images.get('drawing') or images.get('image') or images.get('original')
        mask_path = concept.get("mask_path") if concept.get("path") else source.get("mask")
        if not image_path:
            image_path = next((m["preview_path"] for m in reversed(document.get("meshes", [])) if m.get("preview_path")), None)
        if not image_path and cutter:
            from PIL import ImageDraw
            image = Image.new('RGBA', (240, 180))
            outline = cutter['design']['points']
            if outline:
                low_x, low_y = min(p[0] for p in outline), min(p[1] for p in outline)
                span_x = max(p[0] for p in outline) - low_x
                span_y = max(p[1] for p in outline) - low_y
                scale = min(216 / max(span_x, 1), 156 / max(span_y, 1))
                def transform(points):
                    return [(12 + (x - low_x) * scale, 12 + (y - low_y) * scale) for x, y in points]
                draw = ImageDraw.Draw(image)
                if len(outline) > 1:
                    draw.line(transform(outline + [outline[0]]), fill='#efb866', width=3)
                for stroke in (cutter['design'].get('details') or {}).get('paths', []):
                    if len(stroke['points']) > 1:
                        draw.line(transform(stroke['points']), fill='#62cee8', width=2)
            output = io.BytesIO()
            image.save(output, 'PNG')
            return output.getvalue()
        if not image_path:
            raise ValueError("No saved preview image")

        def decode(entry):
            with Image.open(io.BytesIO(read(entry, 32 * 1024 * 1024))) as image:
                if image.width * image.height > 25_000_000:
                    raise ValueError("Image exceeds preview pixel limit")
                image.thumbnail((768, 768), Image.Resampling.LANCZOS)
                return image.copy()

        image = decode(image_path).convert("RGBA")
        if mask_path:
            mask = decode(mask_path)
            # Editor masks are RGBA cutouts; legacy binary masks use luminance.
            alpha = mask.getchannel("A") if "A" in mask.getbands() else mask.convert("L")
            alpha = alpha.resize(image.size, Image.Resampling.LANCZOS)
            image.putalpha(ImageChops.multiply(image.getchannel("A"), alpha))
        bounds = image.getchannel("A").getbbox()
        if not bounds:
            raise ValueError("Subject mask is empty")
        image = image.crop(bounds)
        image.thumbnail((240, 180), Image.Resampling.LANCZOS)
        output = io.BytesIO()
        image.save(output, "PNG")
        return output.getvalue()


@lru_cache(maxsize=64)
def group_thumbnail_bytes(preview_path: str, modified_ns: int, size: int) -> bytes:
    """Read and bound a saved group item preview PNG without running inference."""
    from PIL import Image
    with Image.open(preview_path) as image:
        if image.width * image.height > 25_000_000:
            raise ValueError("Image exceeds preview pixel limit")
        rgba = image.convert("RGBA")
        bounds = rgba.getchannel("A").getbbox()
        if bounds:
            rgba = rgba.crop(bounds)
        rgba.thumbnail((240, 180), Image.Resampling.LANCZOS)
        output = io.BytesIO()
        rgba.save(output, "PNG")
        return output.getvalue()


def _group_file(value: str) -> Path:
    from genie3d_api.batch_store import GROUP_FILE, group_metadata
    path = Path(value)
    if not path.is_absolute() or path.name != GROUP_FILE or path.is_symlink():
        raise ValueError("Choose a saved group project file.")
    resolved = path.resolve(strict=True)
    if not resolved.is_file():
        raise ValueError("Group project file is missing.")
    group_metadata(resolved)
    return resolved


def _group_info(group_file_path: Path, group: dict) -> tuple[str, int, Optional[Path], float]:
    """Read lightweight folder metadata (display name, count, first preview, mtime) from a group."""
    import sqlite3
    from genie3d_api.batch_store import is_generic_group_name, derive_group_name_from_items
    folder = group_file_path.parent
    root = folder.resolve()
    stat = group_file_path.stat()
    modified_s = stat.st_mtime
    db_path = folder / "queue.sqlite3"
    item_count = 0
    rows: list[dict] = []
    if db_path.is_file():
        try:
            modified_s = max(modified_s, db_path.stat().st_mtime)
            con = sqlite3.connect(db_path, timeout=5)
            con.row_factory = sqlite3.Row
            try:
                item_count = int(con.execute("SELECT COUNT(*) FROM items").fetchone()[0])
                rows = [dict(r) for r in con.execute(
                    "SELECT id, name, prompt, status, attempt, result FROM items ORDER BY ordinal LIMIT 20"
                )]
            finally:
                con.close()
        except (sqlite3.Error, OSError):
            pass

    display_name = str(group.get("name") or "").strip()
    if is_generic_group_name(display_name) and rows:
        display_name = derive_group_name_from_items(rows, fallback=display_name or "Batch project")
    elif not display_name:
        display_name = "Batch project"

    preview_path: Optional[Path] = None
    def valid_preview(candidate: Path) -> Optional[Path]:
        try:
            if candidate.is_symlink() or not candidate.is_file():
                return None
            resolved = candidate.resolve()
            if not resolved.is_relative_to(root):
                return None
            return resolved
        except OSError:
            return None

    for row in rows:
        candidates: list[Path] = []
        raw_result = row.get("result")
        if raw_result:
            try:
                res = json.loads(raw_result) if isinstance(raw_result, str) else raw_result
                if isinstance(res, dict) and res.get("preview"):
                    candidates.append(folder / str(res["preview"]))
            except (ValueError, TypeError):
                pass
        item_id = row.get("id")
        attempt = int(row.get("attempt") or 0)
        if item_id:
            if attempt > 0:
                candidates.append(folder / "items" / str(item_id) / f"attempt-{attempt:04d}" / "preview.png")
            candidates.append(folder / "items" / str(item_id) / "intake-preview.png")
            candidates.append(folder / "items" / str(item_id) / "prepared.png")
        for cand in candidates:
            found = valid_preview(cand)
            if found is not None:
                preview_path = found
                break
        if preview_path is not None:
            break

    if preview_path is None and (folder / "items").is_dir():
        for pattern in ("items/*/attempt-*/preview.png", "items/*/intake-preview.png"):
            for cand in sorted(folder.glob(pattern)):
                found = valid_preview(cand)
                if found is not None:
                    preview_path = found
                    break
            if preview_path is not None:
                break

    return display_name, item_count, preview_path, modified_s * 1000.0


def _group_entry(candidate: Path, group: dict) -> dict:
    display_name, item_count, preview_path, modified_ms = _group_info(candidate, group)
    entry = dict(
        id=str(candidate).casefold(),
        path=str(candidate),
        name=display_name,
        kind="group",
        groupId=group["id"],
        group_id=group["id"],
        item_count=item_count,
        itemCount=item_count,
        modifiedAt=modified_ms,
        createdAt=group["created_at"] * 1000,
    )
    if preview_path is not None:
        thumb_url = f"http://127.0.0.1:8765/project/library/thumbnail?path={urllib.parse.quote(str(candidate), safe='')}&revision={int(modified_ms)}"
        entry["thumbnailUrl"] = thumb_url
        entry["thumbnail_url"] = thumb_url
    return entry


@router.get("/thumbnail")
def read_thumbnail(path: str, revision: str = ""):
    from genie3d_api.batch_store import GROUP_FILE, group_metadata
    try:
        if Path(path).name == GROUP_FILE:
            source = _group_file(path)
            group = group_metadata(source)
            _, _, preview_path, _ = _group_info(source, group)
            if preview_path is None:
                raise ValueError("No saved group preview image")
            stat = preview_path.stat()
            with _thumbnail_lock:
                png = group_thumbnail_bytes(str(preview_path), stat.st_mtime_ns, stat.st_size)
            return Response(png, media_type="image/png", headers={"Cache-Control": "private, max-age=0, must-revalidate"})
        source = project_file(path)
        stat = source.stat()
        with _thumbnail_lock:
            png = subject_thumbnail(str(source), stat.st_mtime_ns, stat.st_size)
        return Response(png, media_type="image/png", headers={"Cache-Control": "private, max-age=0, must-revalidate"})
    except (OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile) as error:
        raise HTTPException(404, str(error))


def project_file(value: str) -> Path:
    path = Path(value)
    if not path.is_absolute() or path.suffix.lower() != ".genie3d" or path.is_symlink():
        raise ValueError("Choose a saved .genie3d project file.")
    path = path.resolve(strict=True)
    if not path.is_file():
        raise ValueError("Project file is missing.")
    with zipfile.ZipFile(path) as archive:
        info = archive.getinfo("manifest.json")
        if info.file_size > 1024 * 1024:
            raise ValueError("Invalid project manifest.")
        manifest = json.loads(archive.read(info))
        if manifest.get("format") != "Genie3D Project" or "project.json" not in archive.namelist():
            raise ValueError("Invalid project container.")
    return path


def _is_group_child(path: Path) -> bool:
    from genie3d_api.batch_store import GROUP_FILE
    return any((parent / GROUP_FILE).is_file() for parent in path.parents)


def _archive_name(path: Path) -> str:
    try:
        with zipfile.ZipFile(path) as archive:
            info = archive.getinfo("project.json")
            if info.file_size <= 16 * 1024 * 1024:
                document = json.loads(archive.read(info))
                name = str(document.get("name") or "").strip()
                if name:
                    return name
    except (OSError, ValueError, KeyError, zipfile.BadZipFile):
        pass
    return path.stem


def item(path: Path) -> dict:
    stat = path.stat()
    name = _archive_name(path) if path.stem.casefold() == "project" else path.stem
    return dict(id=str(path).casefold(), path=str(path), name=name,
                modifiedAt=stat.st_mtime * 1000, createdAt=stat.st_ctime * 1000)


def clean_name(name: str) -> str:
    name = name.strip()
    if not name or len(name) > 120 or re.search(r'[<>:"/\\|?*\x00-\x1f]', name) or name.endswith((".", " ")):
        raise ValueError("Use 1–120 characters without filename punctuation or trailing dots.")
    if name.split(".")[0].upper() in {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}:
        raise ValueError("That name is reserved by Windows.")
    return name


@router.post("/list")
def list_projects(folder: str = Form(""), known_paths: str = Form("[]")):
    try:
        known = json.loads(known_paths)
        if not isinstance(known, list) or len(known) > 2000 or any(not isinstance(p, str) for p in known):
            raise ValueError("Invalid project list.")
        root = Path(folder) if folder else Path.home() / "Documents" / "Genie 3D" / "Projects"
        if not root.is_absolute():
            raise ValueError("Project folder must be absolute.")
        candidates = [*root.glob("*.genie3d"), *(Path(p) for p in known)]
        projects = {}
        for candidate in candidates:
            try:
                resolved = project_file(str(candidate))
                if _is_group_child(resolved):
                    continue
                entry = item(resolved)
                projects[entry["id"]] = entry
            except (OSError, ValueError, KeyError, zipfile.BadZipFile):
                continue
        from genie3d_api.batch_store import GROUP_FILE, group_metadata
        group_paths = [*root.glob(f'Groups/*/{GROUP_FILE}'), *(Path(p) for p in known if p.endswith(GROUP_FILE))]
        from genie3d_api.batch_scheduler import get_manager
        group_paths.extend(get_manager().store.root.glob(f'*/{GROUP_FILE}'))
        for candidate in group_paths:
            try:
                resolved = candidate.resolve(strict=True)
                group = group_metadata(resolved)
                entry = _group_entry(resolved, group)
                projects[entry['id']] = entry
            except (OSError, ValueError, KeyError):
                continue
        return {"projects": list(projects.values()), "folder": str(root)}
    except (ValueError, OSError) as error:
        raise HTTPException(422, str(error))


@router.get("/file")
def read_project(path: str):
    try:
        source = project_file(path)
        return FileResponse(source, filename=source.name, media_type="application/octet-stream")
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        raise HTTPException(404, str(error))


@router.post("/rename")
def rename_project(path: str = Form(...), name: str = Form(...)):
    from genie3d_api.batch_store import GROUP_FILE, atomic_json, group_metadata
    try:
        if Path(path).name == GROUP_FILE:
            source = _group_file(path)
            cleaned = clean_name(name)
            group = group_metadata(source)
            group["name"] = cleaned
            atomic_json(source, group)
            return _group_entry(source, group)
        source = project_file(path)
        destination = source.with_name(clean_name(name) + ".genie3d")
        if source == destination:
            return item(source)
        if destination.exists():
            raise ValueError("A project with that name already exists.")
        # Keep the document title consistent when opened through File > Open too.
        # Stream assets through disk; never load the whole mesh history into RAM.
        fd, temporary = tempfile.mkstemp(prefix=".rename-", suffix=".tmp", dir=source.parent)
        os.close(fd)
        try:
            with zipfile.ZipFile(source) as original, zipfile.ZipFile(temporary, "w", allowZip64=True) as updated:
                for info in original.infolist():
                    if info.filename == "project.json":
                        if info.file_size > 16 * 1024 * 1024:
                            raise ValueError("Project metadata is too large.")
                        document = json.loads(original.read(info))
                        document["name"] = name.strip()
                        updated.writestr(info, json.dumps(document))
                    else:
                        with original.open(info) as reader, updated.open(info, "w", force_zip64=True) as writer:
                            shutil.copyfileobj(reader, writer, 1024 * 1024)
            # Exclusively publish the new name. Original survives any conversion error.
            if os.name == "nt":
                Path(temporary).rename(destination)
            else:
                os.link(temporary, destination)
            try:
                source.unlink()
            except OSError:
                destination.unlink()
                raise
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        return item(destination)
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        raise HTTPException(409, str(error))


@router.post("/delete")
def delete_project(path: str = Form(...)):
    from genie3d_api.batch_store import GROUP_FILE, group_metadata
    try:
        if Path(path).name == GROUP_FILE:
            source = _group_file(path)
            group = group_metadata(source)
            from genie3d_api.batch_scheduler import get_manager
            manager = get_manager()
            with manager._lock:
                if group["id"] in manager._enabled or any(k[0] == group["id"] for k in manager._active):
                    raise ValueError("Cancel this batch before deleting it.")
            group_dir = source.parent
            trash = group_dir.parent / ".trash"
            if trash.is_symlink():
                raise ValueError("Project trash must be a local directory.")
            trash.mkdir(exist_ok=True)
            destination = trash / f"{group_dir.name}-{uuid.uuid4().hex}"
            group_dir.rename(destination)
            return {"status": "deleted", "trash_path": str(destination)}
        source = project_file(path)
        trash = source.parent / ".trash"
        if trash.is_symlink():
            raise ValueError("Project trash must be a local directory.")
        trash.mkdir(exist_ok=True)
        destination = trash / f"{source.stem}-{uuid.uuid4().hex}.genie3d"
        source.rename(destination)
        return {"status": "deleted", "trash_path": str(destination)}
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        raise HTTPException(409, str(error))


@router.post("/trash/list")
def list_trash(folder: str = Form("")):
    try:
        root = Path(folder) if folder else Path.home() / "Documents" / "Genie 3D" / "Projects"
        trash = root / ".trash"
        items = []
        if trash.is_dir():
            for p in trash.glob("*.genie3d"):
                try:
                    stem = p.stem
                    m = re.match(r"^(.*?)-[0-9a-f]{32}$", stem, re.IGNORECASE)
                    orig_name = m.group(1) if m else stem
                    stat = p.stat()
                    items.append({
                        "id": str(p).casefold(),
                        "path": str(p),
                        "name": orig_name.replace("_", " "),
                        "rawName": orig_name,
                        "deletedAt": stat.st_mtime * 1000,
                        "size": stat.st_size
                    })
                except OSError:
                    continue
        items.sort(key=lambda x: x["deletedAt"], reverse=True)
        return {"items": items, "count": len(items)}
    except Exception as error:
        raise HTTPException(500, str(error))


@router.post("/trash/restore")
def restore_trash(path: str = Form(...)):
    try:
        p = Path(path)
        if not p.is_file() or p.suffix.lower() != ".genie3d":
            raise ValueError("Choose a valid trash file.")
        parent_projects = p.parent.parent
        stem = p.stem
        m = re.match(r"^(.*?)-[0-9a-f]{32}$", stem, re.IGNORECASE)
        base_name = m.group(1) if m else stem
        target = parent_projects / f"{base_name}.genie3d"
        count = 1
        while target.exists():
            target = parent_projects / f"{base_name} ({count}).genie3d"
            count += 1
        p.rename(target)
        return item(target)
    except Exception as error:
        raise HTTPException(409, str(error))


@router.post("/trash/empty")
def empty_trash(folder: str = Form("")):
    try:
        root = Path(folder) if folder else Path.home() / "Documents" / "Genie 3D" / "Projects"
        trash = root / ".trash"
        deleted_count = 0
        if trash.is_dir():
            for p in trash.glob("*.genie3d"):
                try:
                    p.unlink()
                    deleted_count += 1
                except OSError:
                    continue
        return {"status": "ok", "deleted_count": deleted_count}
    except Exception as error:
        raise HTTPException(500, str(error))


@router.get("/autosave/check")
def check_autosave(folder: str = ""):
    try:
        root = Path(folder) if folder else Path.home() / "Documents" / "Genie 3D" / "Projects"
        autosave = root / ".autosave" / "autosave.genie3d"
        if not autosave.is_file():
            return {"hasAutosave": False}
        stat = autosave.stat()
        with zipfile.ZipFile(autosave) as archive:
            info = archive.getinfo("project.json")
            doc = json.loads(archive.read(info))
            name = doc.get("name", "Untitled project")
        return {
            "hasAutosave": True,
            "path": str(autosave),
            "name": name,
            "modifiedAt": stat.st_mtime * 1000
        }
    except Exception:
        return {"hasAutosave": False}


@router.post("/autosave/discard")
def discard_autosave(folder: str = Form("")):
    try:
        root = Path(folder) if folder else Path.home() / "Documents" / "Genie 3D" / "Projects"
        autosave = root / ".autosave" / "autosave.genie3d"
        if autosave.is_file():
            autosave.unlink()
        return {"status": "ok"}
    except Exception as error:
        raise HTTPException(500, str(error))


# ── Media & Asset Library ────────────────────────────────────────────────────

from genie3d_api.runtime_paths import OUTPUT
_MEDIA_DIR = OUTPUT / 'media_library'


_media_lock = threading.RLock()
_MEDIA_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.webp'}


def _get_file_hash(content: bytes) -> str:
    """Stable photo identity, independent of filename and embedded metadata."""
    import hashlib
    from PIL import Image, ImageOps, UnidentifiedImageError
    try:
        with Image.open(io.BytesIO(content)) as image:
            image = ImageOps.exif_transpose(image).convert('RGBA')
            digest = hashlib.sha256(str(image.size).encode() + image.tobytes())
            return digest.hexdigest()
    except (UnidentifiedImageError, OSError, ValueError):
        return hashlib.sha256(content).hexdigest()


def _read_media_index():
    try:
        return json.loads((_MEDIA_DIR / '.metadata.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {'version': 1, 'files': {}, 'assets': {}, 'projects': {}}


def _write_media_index(index):
    _MEDIA_DIR.mkdir(parents=True, exist_ok=True)
    temporary = _MEDIA_DIR / '.metadata.tmp'
    temporary.write_text(json.dumps(index, ensure_ascii=False), encoding='utf-8')
    os.replace(temporary, _MEDIA_DIR / '.metadata.json')


def _index_media_files(index):
    """Adopt legacy files without deleting them; cache identities by file revision."""
    files = index['files']
    present = set()
    for path in sorted(_MEDIA_DIR.iterdir()):
        if not path.is_file() or path.suffix.lower() not in _MEDIA_EXTENSIONS:
            continue
        present.add(path.name)
        stat = path.stat()
        revision = [stat.st_size, stat.st_mtime_ns]
        if files.get(path.name, {}).get('revision') != revision:
            files[path.name] = {'id': _get_file_hash(path.read_bytes()), 'revision': revision}
    for name in set(files) - present:
        del files[name]


def _register_media(index, content, name, role='original', reference=None):
    identity = _get_file_hash(content)
    asset = index['assets'].setdefault(identity, {'roles': [], 'references': []})
    if role not in asset['roles']:
        asset['roles'].append(role)
    if reference and reference not in asset['references']:
        asset['references'].append(reference)
    # Derivatives are provenance only, never new library files.
    if role != 'original':
        return identity
    existing = next((name for name, info in index['files'].items() if info['id'] == identity), None)
    if existing:
        return identity
    safe_name = Path(name.replace('\\', '/')).name
    if Path(safe_name).suffix.lower() not in _MEDIA_EXTENSIONS:
        safe_name += '.png'
    target = _MEDIA_DIR / safe_name
    if target.exists():
        target = target.with_name(f'{target.stem}_{identity[:12]}{target.suffix}')
    target.write_bytes(content)
    stat = target.stat()
    index['files'][target.name] = {'id': identity, 'revision': [stat.st_size, stat.st_mtime_ns]}
    return identity


def extract_pictures_from_archive(project_path: Path, stem: Optional[str] = None):
    """Use archive metadata to relate originals/derivatives to shared photo identities."""
    with _media_lock:
        _MEDIA_DIR.mkdir(parents=True, exist_ok=True)
        index = _read_media_index()
        _index_media_files(index)
        try:
            stat = project_path.stat()
            project_key = str(project_path.resolve())
            revision = [stat.st_size, stat.st_mtime_ns]
            if index['projects'].get(project_key) == revision:
                return
            with zipfile.ZipFile(project_path) as archive:
                names = set(archive.namelist())
                document = json.loads(archive.read('project.json')) if 'project.json' in names else {}
                source = document.get('source', {})
                originals = set()
                derivatives = set()
                if source.get('original'):
                    originals.add(source['original'])
                elif 'source/original.png' in names:
                    originals.add('source/original.png')
                for entry in document.get('multi_sources', []):
                    if entry.get('path'):
                        (derivatives if entry.get('role') in ('mask', 'masked', 'edited') else originals).add(entry['path'])
                for entry in document.get('concepts', []):
                    if entry.get('path'):
                        originals.add(entry['path'])
                    derivatives.update(entry.get(key) for key in ('mask_path', 'edited_path', 'preview_path') if entry.get(key))
                derivatives.update(source.get(key) for key in ('mask', 'edited') if source.get(key))
                # Legacy archives still have explicit source/concept conventions.
                originals.update(n for n in names if n.startswith('source/original') or (n.startswith('concepts/') and n.endswith('/image.png')))
                if document.get('multi_sources'):
                    # Multi-photo projects save the reconstruction cutout in the
                    # single-source slot; multi_sources owns the original inputs.
                    reconstruction_previews = {n for n in originals if n.startswith('source/')}
                    originals.difference_update(reconstruction_previews)
                    derivatives.update(reconstruction_previews)
                derivatives.update(n for n in names if n.startswith(('source/', 'multi/', 'concepts/')) and Path(n).suffix.lower() in _MEDIA_EXTENSIONS and n not in originals)
                for entry in sorted(originals | derivatives):
                    if entry not in names:
                        continue
                    role = 'original' if entry in originals else 'derivative'
                    ref = {'project': project_key, 'entry': entry, 'role': role}
                    base = re.sub(r'[<>:"/\\|?*\s]+', '_', stem or project_path.stem)
                    filename = f'{base}_source{Path(entry).suffix}' if entry.startswith('source/original') else f'{base}_{Path(entry).name}'
                    _register_media(index, archive.read(entry), filename, role, ref)
            index['projects'][project_key] = revision
            _write_media_index(index)
        except (OSError, ValueError, zipfile.BadZipFile, KeyError):
            # A single unavailable/malformed project must not prevent library access.
            return


def _sync_project_pictures_to_library(specific_path: Optional[Path] = None):
    if specific_path and specific_path.is_file():
        extract_pictures_from_archive(specific_path)
        return
    projects_dir = Path.home() / 'Documents' / 'Genie 3D' / 'Projects'
    if projects_dir.is_dir():
        for project_path in projects_dir.glob('*.genie3d'):
            extract_pictures_from_archive(project_path)


def _ensure_media_library():
    _MEDIA_DIR.mkdir(parents=True, exist_ok=True)
    _sync_project_pictures_to_library()


def _media_items(index):
    items = []
    seen = set()
    for name, info in index['files'].items():
        identity = info['id']
        roles = index['assets'].get(identity, {}).get('roles', [])
        if identity in seen or (roles and 'original' not in roles):
            continue
        path = _MEDIA_DIR / name
        if not path.is_file():
            continue
        seen.add(identity)
        stat = path.stat()
        items.append({'id': identity, 'name': name, 'path': str(path),
                      'url': f'http://127.0.0.1:8765/project/library/media/file?name={urllib.parse.quote(name)}',
                      'size': stat.st_size, 'modifiedAt': int(stat.st_mtime * 1000), 'role': 'original'})
    return sorted(items, key=lambda item: item['modifiedAt'], reverse=True)


@router.get('/media/list')
def list_media():
    with _media_lock:
        _ensure_media_library()
        index = _read_media_index()
        _index_media_files(index)
        _write_media_index(index)
        items = _media_items(index)
        return {'items': items, 'count': len(items)}


@router.get("/media/file")
def get_media_file(name: str):
    _ensure_media_library()
    safe_name = os.path.basename(name)
    target = _MEDIA_DIR / safe_name
    if not target.is_file():
        raise HTTPException(404, "Media file not found")
    media_type = {".png": "image/png", ".webp": "image/webp"}.get(target.suffix.lower(), "image/jpeg")
    return FileResponse(
        target,
        media_type=media_type,
        headers={
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
            "Access-Control-Allow-Headers": "*",
            "Access-Control-Expose-Headers": "*",
            "Vary": "Origin",
            "Cache-Control": "no-cache, must-revalidate",
        },
    )


@router.post('/media/save')
async def save_media(file: UploadFile = File(...)):
    content = await file.read()
    with _media_lock:
        _ensure_media_library()
        index = _read_media_index()
        _index_media_files(index)
        identity = _register_media(index, content, file.filename or 'upload.jpg', reference={'origin': 'import'})
        _write_media_index(index)
        return {'status': 'ok', 'item': next(item for item in _media_items(index) if item['id'] == identity)}


@router.post('/media/delete')
def delete_media(name: str = Form(...)):
    with _media_lock:
        _ensure_media_library()
        index = _read_media_index()
        _index_media_files(index)
        identity = index['files'].get(os.path.basename(name), {}).get('id')
        # Remove the entire library identity so hidden legacy duplicates cannot reappear.
        # Saved project archives remain independent and keep their photo bytes.
        for filename, info in list(index['files'].items()):
            if info['id'] == identity:
                (_MEDIA_DIR / filename).unlink(missing_ok=True)
                del index['files'][filename]
        _write_media_index(index)
    return {'status': 'ok'}
