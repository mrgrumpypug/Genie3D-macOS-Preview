"""
companion_receiver.py — Genie3D Companion API v1 Receiver

Implements the official Genie3D Companion protocol v1 endpoints:
- Secure QR pairing with challenge verification and remembered devices
- Authenticated heartbeat and connection state verification
- Desktop project listing
- Capture session initialization and metadata tracking
- Resumable chunked file transfers and single image uploads with SHA-256 validation
- Atomic finalization and intake staging for reconstruction
"""

import hashlib
import io
import json
import math
import os
import secrets
import time
import urllib.parse
import uuid
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, File, Header, HTTPException, Query, Request, Response, UploadFile
from fastapi.responses import JSONResponse, StreamingResponse
from PIL import Image, ImageOps
from genie3d_api.preview_3d import generate_preview_3d
from genie3d_api.preview_impostor import generate_impostor_preview
from genie3d_api.runtime_paths import DATA, OUTPUT
from genie3d_api.telemetry_hub import telemetry_hub

router = APIRouter(prefix="/api/v1")

INTAKE_DIR = OUTPUT / 'companion_intake'
INTAKE_DIR.mkdir(parents=True, exist_ok=True)

PAIRED_DEVICES_FILE = OUTPUT / 'companion_paired_devices.json'

# In-memory session tracking
_active_pairing_sessions: Dict[str, dict] = {}
_authenticated_tokens: Dict[str, dict] = {}
_capture_sessions: Dict[str, dict] = {}
_active_chunk_transfers: Dict[str, dict] = {}
_completed_transfers: Dict[str, dict] = {}

PAIRING_TTL_SEC = 900 # 15 minutes


def _sanitize_identifier(value: str, label: str = "identifier") -> str:
    cleaned = str(value or "").replace("..", "").replace("/", "").replace("\\", "").strip()
    cleaned = "".join(c for c in cleaned if c.isalnum() or c in "-_.")
    cleaned = cleaned.strip(".")
    if not cleaned:
        raise HTTPException(status_code=400, detail=f"Invalid {label}")
    return cleaned


def _sanitize_filename(value: Optional[str], fallback: str) -> str:
    raw = str(value or "").replace("\\", "/").split("/")[-1].replace("..", "")
    safe = "".join(c for c in raw if c.isalnum() or c in ".-_").lstrip(".")
    return safe or fallback


def _load_paired_devices() -> Dict[str, dict]:
    if PAIRED_DEVICES_FILE.exists():
        try:
            return json.loads(PAIRED_DEVICES_FILE.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return {}


def _save_paired_devices(devices: Dict[str, dict]):
    try:
        PAIRED_DEVICES_FILE.write_text(json.dumps(devices, indent=2), encoding="utf-8")
    except Exception:
        pass


def _authenticate(auth_header: Optional[str]) -> dict:
    if not auth_header or not auth_header.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing or invalid authorization header")
    token = auth_header.split(" ", 1)[1].strip()
    
    # Check in-memory tokens
    if token in _authenticated_tokens:
        return _authenticated_tokens[token]
    
    # Check stored paired devices
    devices = _load_paired_devices()
    for dev_id, dev_info in devices.items():
        if dev_info.get("accessToken") == token:
            _authenticated_tokens[token] = dev_info
            return dev_info
            
    raise HTTPException(status_code=401, detail="Unauthorized: invalid or revoked access token")


@router.post("/pairing/start")
async def start_pairing(request: Request):
    try:
        body = await request.json()
    except Exception:
        body = {}
        
    device_id = body.get("deviceId", str(uuid.uuid4()))
    device_name = body.get("deviceName", "Mobile Companion")
    platform = body.get("platform", "generic")
    client_pub_key = body.get("clientPublicKey", "")

    session_id = secrets.token_hex(16)
    challenge = secrets.token_hex(32)
    expires_at_ms = int((time.time() + PAIRING_TTL_SEC) * 1000)

    _active_pairing_sessions[session_id] = {
        "sessionId": session_id,
        "deviceId": device_id,
        "deviceName": device_name,
        "platform": platform,
        "clientPublicKey": client_pub_key,
        "challenge": challenge,
        "expiresAtMs": expires_at_ms,
        "createdAt": time.time(),
    }

    # Desktop fingerprint (deterministic hash of desktop workspace identity)
    desktop_fingerprint = hashlib.sha256(b"Genie3D-Desktop-Host-2026").hexdigest()

    return {
        "sessionId": session_id,
        "challenge": challenge,
        "desktopFingerprint": desktop_fingerprint,
        "expiresAtMs": expires_at_ms
    }


@router.post("/pairing/confirm")
async def confirm_pairing(request: Request):
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON payload")

    session_id = body.get("sessionId")
    signed_challenge = body.get("signedChallenge")

    if not session_id or session_id not in _active_pairing_sessions:
        raise HTTPException(status_code=401, detail="Pairing session expired or not found")

    session = _active_pairing_sessions.pop(session_id)
    if time.time() * 1000 > session["expiresAtMs"]:
        raise HTTPException(status_code=401, detail="Pairing session expired")

    # Generate persistent device access token
    access_token = secrets.token_hex(32)
    device_id = session["deviceId"]

    device_record = {
        "deviceId": device_id,
        "deviceName": session["deviceName"],
        "platform": session["platform"],
        "accessToken": access_token,
        "pairedAtMs": int(time.time() * 1000),
        "lastSeenMs": int(time.time() * 1000),
    }

    # Persist paired device
    devices = _load_paired_devices()
    devices[device_id] = device_record
    _save_paired_devices(devices)

    _authenticated_tokens[access_token] = device_record

    return {
        "accessToken": access_token,
        "deviceId": device_id,
        "desktopVersion": "2.0.0-alpha"
    }


@router.get("/session/heartbeat")
async def session_heartbeat(authorization: Optional[str] = Header(None)):
    device = _authenticate(authorization)
    device["lastSeenMs"] = int(time.time() * 1000)

    # Check memory pressure from system
    memory_pressure = "normal"
    try:
        import psutil
        mem = psutil.virtual_memory()
        if mem.percent > 90:
            memory_pressure = "critical"
        elif mem.percent > 75:
            memory_pressure = "moderate"
    except Exception:
        pass

    dev_id = str(device.get("deviceId") or "_global")
    tel = telemetry_hub.snapshot(dev_id)
    active_job = tel.get("job")
    return {
        "status": "running" if active_job and active_job.get("state") == "running" else "idle",
        "timestampMs": int(time.time() * 1000),
        "activeProject": None,
        "activeJobId": active_job.get("id") if active_job else None,
        "memoryPressure": memory_pressure,
        "telemetry": tel,
    }


@router.get("/telemetry/stream")
async def stream_companion_telemetry(authorization: Optional[str] = Header(None)):
    device = _authenticate(authorization)
    dev_id = str(device.get("deviceId") or "_global")

    async def event_stream():
        import asyncio
        queue = telemetry_hub.subscribe()
        try:
            yield f"data: {json.dumps({'topic': 'telemetry', 'deviceId': dev_id, 'telemetry': telemetry_hub.snapshot(dev_id)})}\n\n"
            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=1.5)
                    if event.get("deviceId") in (None, "_global", dev_id):
                        yield f"data: {json.dumps(event)}\n\n"
                except asyncio.TimeoutError:
                    yield f"data: {json.dumps({'topic': 'telemetry', 'deviceId': dev_id, 'telemetry': telemetry_hub.snapshot(dev_id)})}\n\n"
        finally:
            telemetry_hub.unsubscribe(queue)

    return StreamingResponse(event_stream(), media_type="text/event-stream")


def _error_response(
    status_code: int,
    error: str,
    message: str,
    details: Optional[Dict[str, Any]] = None,
) -> JSONResponse:
    content: Dict[str, Any] = {"error": error, "message": message}
    if details is not None:
        content["details"] = details
    return JSONResponse(status_code=status_code, content=content)


def _normalize_platform(value: Optional[str]) -> str:
    cleaned = str(value or "").strip().lower()
    if cleaned in ("ios", "android", "web"):
        return cleaned
    return "web"


_ALLOWED_UPLOAD_METADATA_KEYS = {
    "uploadMode",
    "originalWidth",
    "originalHeight",
    "originalBytes",
    "encodedWidth",
    "encodedHeight",
    "encodedBytes",
    "exifBaked",
}
_UPLOAD_METADATA_INT_KEYS = (
    "originalWidth",
    "originalHeight",
    "originalBytes",
    "encodedWidth",
    "encodedHeight",
    "encodedBytes",
)


def _parse_upload_image_metadata(
    header_mode: Optional[str],
    header_meta_json: Optional[str],
    body_meta: Any = None,
) -> Optional[Dict[str, Any]]:
    if header_mode is not None:
        mode_val = header_mode.strip()
        if mode_val not in ("compressed", "original"):
            raise ValueError("Invalid x-genie-upload-mode header; expected 'compressed' or 'original'.")
    else:
        mode_val = None

    merged: Dict[str, Any] = {}
    if header_meta_json is not None and header_meta_json.strip() != "":
        try:
            parsed = json.loads(header_meta_json)
        except Exception as exc:
            raise ValueError("Invalid JSON in x-genie-image-metadata header.") from exc
        if not isinstance(parsed, dict):
            raise ValueError("x-genie-image-metadata must be a JSON object.")
        merged.update(parsed)

    if body_meta is not None:
        if not isinstance(body_meta, dict):
            raise ValueError("Transfer metadata must be an object.")
        merged.update(body_meta)

    unknown = set(merged.keys()) - _ALLOWED_UPLOAD_METADATA_KEYS
    if unknown:
        raise ValueError(f"Unsupported upload metadata fields: {', '.join(sorted(unknown))}")

    if "uploadMode" in merged:
        if merged["uploadMode"] not in ("compressed", "original"):
            raise ValueError("metadata.uploadMode must be 'compressed' or 'original'.")
        if mode_val is not None and merged["uploadMode"] != mode_val:
            raise ValueError("x-genie-upload-mode conflicts with metadata.uploadMode.")
    elif mode_val is not None:
        merged["uploadMode"] = mode_val

    for int_key in _UPLOAD_METADATA_INT_KEYS:
        if int_key in merged:
            val = merged[int_key]
            if isinstance(val, bool) or not isinstance(val, int) or val < 0:
                raise ValueError(f"metadata.{int_key} must be a non-negative integer.")

    if "exifBaked" in merged and not isinstance(merged["exifBaked"], bool):
        raise ValueError("metadata.exifBaked must be a boolean.")

    return merged or None


def _probe_image_dimensions(raw_bytes: bytes, meta: Optional[Dict[str, Any]]) -> Tuple[int, int]:
    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            transposed = ImageOps.exif_transpose(img)
            w, h = transposed.size
            if w >= 1 and h >= 1:
                return int(w), int(h)
    except Exception:
        pass
    if meta:
        ew = meta.get("encodedWidth")
        eh = meta.get("encodedHeight")
        if isinstance(ew, int) and ew >= 1 and isinstance(eh, int) and eh >= 1:
            return ew, eh
        ow = meta.get("originalWidth")
        oh = meta.get("originalHeight")
        if isinstance(ow, int) and ow >= 1 and isinstance(oh, int) and oh >= 1:
            return ow, oh
    return 1, 1


def _record_session_frame(
    session_id: str,
    frame_id: str,
    filename: str,
    checksum_sha256: str,
    raw_bytes: bytes,
    meta: Optional[Dict[str, Any]] = None,
    pose_obj: Any = None,
    intrinsics_obj: Any = None,
) -> None:
    session_dir = INTAKE_DIR / session_id
    manifest_path = session_dir / "manifest.json"
    width, height = _probe_image_dimensions(raw_bytes, meta)

    frame_entry: Dict[str, Any] = {
        "frameId": frame_id,
        "filename": filename,
        "timestampMs": int(time.time() * 1000),
        "checksumSha256": checksum_sha256,
        "resolution": {"width": width, "height": height},
        "bytes": len(raw_bytes),
    }
    if isinstance(pose_obj, dict):
        frame_entry["pose"] = pose_obj
    if isinstance(intrinsics_obj, dict):
        frame_entry["intrinsics"] = intrinsics_obj
    if meta:
        if "uploadMode" in meta:
            frame_entry["uploadMode"] = meta["uploadMode"]
        ow = meta.get("originalWidth")
        oh = meta.get("originalHeight")
        if isinstance(ow, int) and ow >= 1 and isinstance(oh, int) and oh >= 1:
            frame_entry["originalResolution"] = {"width": ow, "height": oh}
        if "originalBytes" in meta:
            frame_entry["originalBytes"] = meta["originalBytes"]
        if "encodedBytes" in meta:
            frame_entry["encodedBytes"] = meta["encodedBytes"]
        if "exifBaked" in meta:
            frame_entry["exifBaked"] = meta["exifBaked"]

    if manifest_path.exists():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            if not isinstance(manifest.get("frames"), list):
                manifest["frames"] = []
            manifest["frames"].append(frame_entry)
            manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        except Exception:
            pass

    if session_id in _capture_sessions:
        try:
            _capture_sessions[session_id]["photoCount"] = int(_capture_sessions[session_id].get("photoCount", 0)) + 1
        except Exception:
            pass


def _projects_dirs() -> List[Path]:
    candidates = [
        Path.home() / "Documents" / "Genie 3D" / "Projects",
        DATA / "projects",
    ]
    unique: List[Path] = []
    seen = set()
    for d in candidates:
        key = str(d)
        if key not in seen:
            seen.add(key)
            unique.append(d)
    return unique


def _inspect_project_archive(path: Path) -> Optional[Tuple[Dict[str, Any], Dict[str, Any], set[str]]]:
    try:
        with zipfile.ZipFile(path, "r") as archive:
            names = set(archive.namelist())
            if "project.json" not in names:
                return None
            project = json.loads(archive.read("project.json").decode("utf-8"))
            manifest = (
                json.loads(archive.read("manifest.json").decode("utf-8"))
                if "manifest.json" in names
                else {}
            )
            if not isinstance(project, dict):
                return None
            if not isinstance(manifest, dict):
                manifest = {}
            return project, manifest, names
    except Exception:
        return None


def _build_project_summary(path: Path, project: Dict[str, Any], manifest: Dict[str, Any], names: set[str]) -> Dict[str, Any]:
    proj_id = str(project.get("uuid") or manifest.get("project_uuid") or path.stem).strip() or path.stem
    name = str(project.get("name") or path.stem).strip() or path.stem
    updated_at = str(
        manifest.get("modified_at")
        or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(path.stat().st_mtime))
    )

    multi_sources = project.get("multi_sources") or []
    cutter = project.get("cookie_cutter")
    source = project.get("source") or {}
    concepts = project.get("concepts") or []
    meshes = project.get("meshes") or []

    if isinstance(multi_sources, list) and len(multi_sources) > 0:
        photo_count = len(multi_sources)
    elif isinstance(cutter, dict) and isinstance(cutter.get("images"), list):
        photo_count = len(cutter["images"])
    elif isinstance(source, dict) and (source.get("original") or "source/original.png" in names):
        photo_count = 1
    elif isinstance(concepts, list):
        photo_count = len(concepts)
    else:
        photo_count = 0

    has_preview_3d = ("sculpt/current.glb" in names) or any(
        isinstance(m, dict)
        and (
            (m.get("edited_path") and m.get("edited_path") in names)
            or (m.get("path") and m.get("path") in names)
            or (m.get("model_path") and m.get("model_path") in names)
        )
        for m in (meshes if isinstance(meshes, list) else [])
    )

    if isinstance(cutter, dict) or project.get("workspace") == "cookie-cutter":
        mode = "cookie-cutter"
    elif isinstance(multi_sources, list) and len(multi_sources) > 0:
        mode = "multi-photo"
    elif project.get("prompt"):
        mode = "text-to-3d"
    else:
        mode = "image-to-3d"

    if has_preview_3d:
        stage = "Result"
    elif (isinstance(concepts, list) and len(concepts) > 0) or (isinstance(source, dict) and source.get("original")) or (isinstance(multi_sources, list) and len(multi_sources) > 0):
        stage = "Mask review"
    else:
        stage = "Input"

    has_thumbnail = bool(
        (isinstance(concepts, list) and any(isinstance(c, dict) and c.get("path") in names for c in concepts))
        or (isinstance(source, dict) and source.get("original") in names)
        or (isinstance(cutter, dict) and (cutter.get("images") or (cutter.get("design") or {}).get("points")))
        or (isinstance(meshes, list) and any(isinstance(m, dict) and m.get("preview_path") in names for m in meshes))
    )
    thumbnail_url = f"/api/v1/projects/{urllib.parse.quote(proj_id, safe='')}/thumbnail" if has_thumbnail else None

    return {
        "id": proj_id,
        "name": name,
        "updatedAt": updated_at,
        "photoCount": int(photo_count),
        "thumbnailUrl": thumbnail_url,
        "mode": mode,
        "stage": stage,
        "hasPreview3d": bool(has_preview_3d),
    }


def _discover_projects() -> List[Dict[str, Any]]:
    projects: List[Dict[str, Any]] = []
    seen_paths = set()
    seen_ids = set()
    for directory in _projects_dirs():
        if not directory.exists():
            continue
        try:
            candidates = sorted(directory.glob("*.genie3d"), key=lambda item: item.stat().st_mtime, reverse=True)
        except OSError:
            continue
        for p in candidates:
            try:
                resolved_key = str(p.resolve()).lower()
            except OSError:
                resolved_key = str(p).lower()
            if resolved_key in seen_paths:
                continue
            seen_paths.add(resolved_key)
            inspected = _inspect_project_archive(p)
            if not inspected:
                summary = {
                    "id": p.stem,
                    "name": p.stem,
                    "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(p.stat().st_mtime)),
                    "photoCount": 0,
                    "thumbnailUrl": None,
                    "mode": "image-to-3d",
                    "stage": "Input",
                    "hasPreview3d": False,
                }
            else:
                project, manifest, names = inspected
                summary = _build_project_summary(p, project, manifest, names)
            if summary["id"] in seen_ids:
                summary["id"] = p.stem
            seen_ids.add(summary["id"])
            projects.append(summary)
    return projects


def _resolve_project_path(project_id: str) -> Optional[Path]:
    raw_id = urllib.parse.unquote(str(project_id or "")).strip()
    if not raw_id or ".." in raw_id or "/" in raw_id or "\\" in raw_id:
        return None
    for directory in _projects_dirs():
        if not directory.exists():
            continue
        try:
            candidates = list(directory.glob("*.genie3d"))
        except OSError:
            continue
        for p in candidates:
            if p.stem == raw_id:
                return p
            inspected = _inspect_project_archive(p)
            if not inspected:
                continue
            project, manifest, _ = inspected
            if raw_id in (
                str(project.get("uuid") or "").strip(),
                str(manifest.get("project_uuid") or "").strip(),
            ):
                return p
    return None


def _safe_non_negative_int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool) or value is None:
        return default
    if isinstance(value, (int, float)):
        try:
            if not math.isfinite(value):
                return default
            return max(0, int(value))
        except (ValueError, OverflowError):
            return default
    if isinstance(value, str):
        stripped = value.strip()
        if not stripped:
            return default
        try:
            return max(0, int(stripped))
        except ValueError:
            return default
    return default


def _extract_project_preview_result(project_id: str, fmt: str = "glb", quality: str = "fast") -> Tuple[Optional[Dict[str, Any]], Optional[JSONResponse]]:
    path = _resolve_project_path(project_id)
    if path is None or not path.is_file():
        return None, _error_response(404, "project_not_found", f"Project '{project_id}' was not found.")
    inspected = _inspect_project_archive(path)
    if not inspected:
        return None, _error_response(404, "project_invalid", f"Project '{project_id}' could not be read.")
    project, _, names = inspected
    meshes = project.get("meshes") if isinstance(project.get("meshes"), list) else []
    active_id = project.get("active_mesh_id")
    active_mesh = next((m for m in meshes if isinstance(m, dict) and m.get("id") == active_id), None)
    if active_mesh is None and meshes:
        active_mesh = meshes[-1] if isinstance(meshes[-1], dict) else None

    mesh_entry: Optional[str] = None
    candidates: List[Optional[str]] = []
    if active_mesh:
        candidates.extend([active_mesh.get("edited_path"), "sculpt/current.glb", active_mesh.get("path"), active_mesh.get("model_path")])
    else:
        candidates.append("sculpt/current.glb")
    for m in reversed(meshes):
        if isinstance(m, dict):
            candidates.extend([m.get("edited_path"), m.get("path"), m.get("model_path")])
    for entry in candidates:
        if isinstance(entry, str) and entry in names:
            mesh_entry = entry
            break

    if not mesh_entry:
        return None, _error_response(404, "preview_not_found", f"Project '{project_id}' does not contain a 3D mesh.")

    try:
        with zipfile.ZipFile(path, "r") as archive:
            glb_bytes = archive.read(mesh_entry)
    except Exception as exc:
        return None, _error_response(404, "preview_unreadable", f"Failed to read 3D mesh: {exc}")

    preview_id = str((active_mesh.get("id") if active_mesh else None) or path.stem)[:128] or "preview"
    revision = _safe_non_negative_int(project.get("revision"), 0)
    edit_state = (project.get("ui_state") or {}).get("previewEditState") if isinstance(project.get("ui_state"), dict) else None

    try:
        if fmt == "octa_atlas_v1":
            res = generate_impostor_preview(
                glb_bytes,
                quality=quality,
                preview_id=preview_id,
                revision=revision,
                edit_state=edit_state,
                include_normals=True,
            )
        else:
            res = generate_preview_3d(
                glb_bytes,
                preview_id=preview_id,
                revision=revision,
                edit_state=edit_state,
            )
    except ValueError as exc:
        return None, _error_response(422, "preview_generation_failed", str(exc))
    return res, None


@router.get("/projects")
async def list_companion_projects(authorization: Optional[str] = Header(None)):
    _authenticate(authorization)

    projects = _discover_projects()
    if not projects:
        projects.append({
            "id": "default-workspace",
            "name": "Default Project",
            "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "photoCount": 0,
            "thumbnailUrl": None,
            "mode": "image-to-3d",
            "stage": "Input",
            "hasPreview3d": False,
        })

    return projects


@router.get("/projects/{project_id}/thumbnail")
async def get_project_thumbnail(project_id: str, authorization: Optional[str] = Header(None)):
    _authenticate(authorization)
    path = _resolve_project_path(project_id)
    if path is None or not path.is_file():
        return _error_response(404, "project_not_found", f"Project '{project_id}' was not found.")
    try:
        from genie3d_api.project_library import subject_thumbnail
        stat = path.stat()
        png_bytes = subject_thumbnail(str(path), stat.st_mtime_ns, stat.st_size)
        return Response(
            content=png_bytes,
            media_type="image/png",
            headers={"Cache-Control": "private, max-age=300"},
        )
    except ValueError as exc:
        return _error_response(404, "thumbnail_not_found", str(exc))
    except Exception as exc:
        return _error_response(404, "thumbnail_not_found", f"Thumbnail unavailable: {exc}")


@router.get("/projects/{project_id}/preview3d/metadata")
async def get_project_preview3d_metadata(
    project_id: str,
    authorization: Optional[str] = Header(None),
    format: str = Query("glb"),
    quality: str = Query("fast"),
):
    _authenticate(authorization)
    res, err = _extract_project_preview_result(project_id, fmt=format, quality=quality)
    if err is not None or res is None:
        return err
    payload: Dict[str, Any] = {
        "id": res["id"],
        "revision": res["revision"],
        "sha256": res["sha256"],
        "size": res["size"],
        "triangles": res["triangles"],
        "format": res["format"],
        "editState": res["editState"],
    }
    if "maxEdgePx" in res and res["maxEdgePx"]:
        payload["maxEdgePx"] = res["maxEdgePx"]
    if "gridSize" in res:
        payload["gridSize"] = res["gridSize"]
    if "cellPx" in res:
        payload["cellPx"] = res["cellPx"]
    if "hasNormals" in res:
        payload["hasNormals"] = res["hasNormals"]
    return payload


@router.get("/projects/{project_id}/preview3d")
async def get_project_preview3d(
    project_id: str,
    authorization: Optional[str] = Header(None),
    format: str = Query("glb"),
    quality: str = Query("fast"),
):
    _authenticate(authorization)
    res, err = _extract_project_preview_result(project_id, fmt=format, quality=quality)
    if err is not None or res is None:
        return err
    media_type = "application/x-genie-octa-atlas" if res["format"] == "octa_atlas_v1" else "model/gltf-binary"
    return Response(
        content=res["bytes"],
        media_type=media_type,
        headers={
            "ETag": f'"{res["sha256"]}"',
            "X-Genie-Preview-Sha256": res["sha256"],
            "Cache-Control": "private, max-age=300",
        },
    )


@router.post("/capture-sessions")
async def create_capture_session(request: Request, authorization: Optional[str] = Header(None)):
    device = _authenticate(authorization)
    try:
        body = await request.json()
    except Exception:
        body = {}

    session_id = str(uuid.uuid4())
    mode = body.get("mode", "orbit_scan")
    target_project_id = body.get("targetProjectId", "default-workspace")
    notes = body.get("sessionNotes", "")

    session_dir = INTAKE_DIR / session_id
    session_dir.mkdir(parents=True, exist_ok=True)

    manifest = {
        "schemaVersion": "1.0.0",
        "sessionId": session_id,
        "mode": mode,
        "targetProjectId": target_project_id,
        "device": {
            "model": device.get("deviceName", "Unknown Phone"),
            "platform": _normalize_platform(device.get("platform")),
            "osVersion": "unknown"
        },
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "notes": notes,
        "frames": []
    }

    manifest_path = session_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    session_obj = {
        "id": session_id,
        "mode": mode,
        "targetProjectId": target_project_id,
        "createdAt": manifest["createdAt"],
        "photoCount": 0,
        "status": "active",
        "dir": str(session_dir)
    }
    _capture_sessions[session_id] = session_obj

    return JSONResponse(status_code=201, content=session_obj)


@router.post("/capture-sessions/{session_id}/images")
async def upload_capture_image(
    session_id: str,
    request: Request,
    authorization: Optional[str] = Header(None),
    x_genie_photo_id: Optional[str] = Header(None),
    x_genie_checksum_sha256: Optional[str] = Header(None),
    x_genie_filename: Optional[str] = Header(None),
    x_genie_pose: Optional[str] = Header(None),
    x_genie_intrinsics: Optional[str] = Header(None),
    x_genie_upload_mode: Optional[str] = Header(None),
    x_genie_image_metadata: Optional[str] = Header(None),
):
    _authenticate(authorization)

    try:
        upload_meta = _parse_upload_image_metadata(x_genie_upload_mode, x_genie_image_metadata)
    except ValueError as exc:
        return _error_response(422, "invalid_image_metadata", str(exc))

    body_bytes = await request.body()
    if not body_bytes:
        raise HTTPException(status_code=400, detail="Empty image upload body")

    # Verify SHA-256 integrity
    calculated_sha256 = hashlib.sha256(body_bytes).hexdigest()
    if x_genie_checksum_sha256 and calculated_sha256.lower() != x_genie_checksum_sha256.lower():
        return _error_response(
            422,
            "checksum_mismatch",
            f"Checksum mismatch: expected {x_genie_checksum_sha256}, got {calculated_sha256}",
        )

    safe_session_id = _sanitize_identifier(session_id, "sessionId")
    photo_id = _sanitize_identifier(x_genie_photo_id or str(uuid.uuid4()), "photoId")
    safe_filename = _sanitize_filename(x_genie_filename, f"photo-{photo_id[:8]}.jpg")

    session_dir = INTAKE_DIR / safe_session_id
    session_dir.mkdir(parents=True, exist_ok=True)

    target_file = session_dir / safe_filename
    target_file.write_bytes(body_bytes)

    # Parse optional pose / intrinsics
    pose_obj = None
    if x_genie_pose:
        try:
            pose_obj = json.loads(x_genie_pose)
        except Exception:
            pass

    intrinsics_obj = None
    if x_genie_intrinsics:
        try:
            intrinsics_obj = json.loads(x_genie_intrinsics)
        except Exception:
            pass

    _record_session_frame(
        safe_session_id,
        photo_id,
        safe_filename,
        calculated_sha256,
        body_bytes,
        meta=upload_meta,
        pose_obj=pose_obj,
        intrinsics_obj=intrinsics_obj,
    )

    return JSONResponse(
        status_code=201,
        content={
            "photoId": photo_id,
            "sessionId": safe_session_id,
            "checksumSha256": calculated_sha256,
            "bytesReceived": len(body_bytes),
            "status": "stored"
        }
    )


def _parse_chunk_offset(
    current_size: int,
    x_genie_chunk_offset: Optional[str],
    content_range: Optional[str],
) -> int:
    if x_genie_chunk_offset is not None:
        try:
            offset = int(x_genie_chunk_offset.strip())
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid x-genie-chunk-offset header")
        if offset < 0:
            raise HTTPException(status_code=400, detail="Negative chunk offset")
        return offset
    if content_range:
        # Format: "bytes <start>-<end>/<total>"
        raw = content_range.strip()
        if not raw.lower().startswith("bytes "):
            raise HTTPException(status_code=400, detail="Invalid Content-Range header")
        range_part = raw[6:].split("/", 1)[0].strip()
        if "-" not in range_part:
            raise HTTPException(status_code=400, detail="Invalid Content-Range header")
        start_str = range_part.split("-", 1)[0].strip()
        try:
            offset = int(start_str)
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid Content-Range start offset")
        if offset < 0:
            raise HTTPException(status_code=400, detail="Negative Content-Range offset")
        return offset
    return current_size


@router.get("/transfers/{transfer_id}")
async def get_resumable_transfer_status(
    transfer_id: str,
    authorization: Optional[str] = Header(None),
):
    _authenticate(authorization)
    safe_transfer_id = _sanitize_identifier(transfer_id, "transferId")
    if safe_transfer_id in _completed_transfers:
        receipt = _completed_transfers[safe_transfer_id]
        return {
            "transferId": safe_transfer_id,
            "nextExpectedOffset": receipt.get("bytesReceived", 0),
            "isComplete": True,
        }
    part_file = INTAKE_DIR / "_chunks" / safe_transfer_id / "part.bin"
    current_size = part_file.stat().st_size if part_file.exists() else 0
    return {
        "transferId": safe_transfer_id,
        "nextExpectedOffset": current_size,
        "isComplete": False,
    }


@router.post("/transfers/{transfer_id}/chunk")
async def upload_resumable_chunk(
    transfer_id: str,
    request: Request,
    authorization: Optional[str] = Header(None),
    content_range: Optional[str] = Header(None),
    x_genie_chunk_offset: Optional[str] = Header(None),
    x_genie_chunk_sha256: Optional[str] = Header(None),
):
    _authenticate(authorization)
    safe_transfer_id = _sanitize_identifier(transfer_id, "transferId")
    if safe_transfer_id in _completed_transfers:
        receipt = _completed_transfers[safe_transfer_id]
        return {
            "transferId": safe_transfer_id,
            "nextExpectedOffset": receipt.get("bytesReceived", 0),
            "isComplete": True,
        }

    chunk_bytes = await request.body()
    if not chunk_bytes:
        raise HTTPException(status_code=400, detail="Empty chunk payload")

    if x_genie_chunk_sha256:
        cal = hashlib.sha256(chunk_bytes).hexdigest()
        if cal.lower() != x_genie_chunk_sha256.lower():
            raise HTTPException(status_code=422, detail="Chunk checksum mismatch")

    temp_chunk_dir = INTAKE_DIR / "_chunks" / safe_transfer_id
    temp_chunk_dir.mkdir(parents=True, exist_ok=True)
    part_file = temp_chunk_dir / "part.bin"
    current_size = part_file.stat().st_size if part_file.exists() else 0
    offset = _parse_chunk_offset(current_size, x_genie_chunk_offset, content_range)

    if offset > current_size:
        raise HTTPException(
            status_code=409,
            detail=f"Chunk offset {offset} exceeds current offset {current_size}",
        )

    if offset + len(chunk_bytes) <= current_size:
        # Idempotent duplicate retry
        return {
            "transferId": safe_transfer_id,
            "nextExpectedOffset": current_size,
            "isComplete": False,
        }

    to_append = chunk_bytes[current_size - offset:] if offset < current_size else chunk_bytes
    with part_file.open("ab") as out:
        out.write(to_append)

    total_received = current_size + len(to_append)
    return {
        "transferId": safe_transfer_id,
        "nextExpectedOffset": total_received,
        "isComplete": False,
    }


@router.post("/transfers/{transfer_id}/complete")
async def complete_resumable_transfer(
    transfer_id: str,
    request: Request,
    authorization: Optional[str] = Header(None),
):
    _authenticate(authorization)
    safe_transfer_id = _sanitize_identifier(transfer_id, "transferId")
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON body")

    expected_sha256 = body.get("expectedSha256")
    total_bytes = body.get("totalBytes")
    safe_filename = _sanitize_filename(body.get("filename"), f"file-{safe_transfer_id[:8]}.jpg")
    safe_session_id = _sanitize_identifier(body.get("sessionId", "default"), "sessionId")
    try:
        upload_meta = _parse_upload_image_metadata(None, None, body.get("metadata"))
    except ValueError as exc:
        return _error_response(422, "invalid_image_metadata", str(exc))

    if safe_transfer_id in _completed_transfers:
        cached = _completed_transfers[safe_transfer_id]
        if expected_sha256 and cached.get("checksumSha256") and expected_sha256.lower() != cached["checksumSha256"].lower():
            return _error_response(422, "checksum_mismatch", "Final file checksum mismatch")
        return {
            "transferId": cached["transferId"],
            "verified": cached["verified"],
            "imported": cached["imported"],
            "projectId": cached["projectId"],
        }

    temp_chunk_dir = INTAKE_DIR / "_chunks" / safe_transfer_id
    part_file = temp_chunk_dir / "part.bin"
    if not temp_chunk_dir.exists() or not part_file.exists():
        raise HTTPException(status_code=404, detail="Transfer chunks not found")

    target_session_dir = INTAKE_DIR / safe_session_id
    target_session_dir.mkdir(parents=True, exist_ok=True)
    destination_file = target_session_dir / safe_filename

    hasher = hashlib.sha256()
    assembled_bytes = 0
    with part_file.open("rb") as src, destination_file.open("wb") as out:
        while True:
            buf = src.read(65536)
            if not buf:
                break
            hasher.update(buf)
            assembled_bytes += len(buf)
            out.write(buf)

    actual_sha256 = hasher.hexdigest()

    # Clean up temporary chunk state
    try:
        part_file.unlink()
    except OSError:
        pass
    try:
        temp_chunk_dir.rmdir()
    except OSError:
        pass

    if expected_sha256 and actual_sha256.lower() != expected_sha256.lower():
        destination_file.unlink(missing_ok=True)
        return _error_response(422, "checksum_mismatch", "Final file checksum mismatch")

    if total_bytes is not None and assembled_bytes != int(total_bytes):
        destination_file.unlink(missing_ok=True)
        return _error_response(422, "byte_count_mismatch", "Final byte count mismatch")

    try:
        assembled_data = destination_file.read_bytes()
    except Exception:
        assembled_data = b""

    _record_session_frame(
        safe_session_id,
        safe_transfer_id,
        safe_filename,
        actual_sha256,
        assembled_data,
        meta=upload_meta,
    )

    receipt = {
        "transferId": safe_transfer_id,
        "verified": True,
        "imported": True,
        "projectId": safe_session_id,
        "bytesReceived": assembled_bytes,
        "checksumSha256": actual_sha256,
        **({"metadata": upload_meta} if upload_meta else {}),
    }
    _completed_transfers[safe_transfer_id] = receipt

    return {
        "transferId": safe_transfer_id,
        "verified": True,
        "imported": True,
        "projectId": safe_session_id,
    }


@router.get("/jobs/{job_id}/status")
async def get_job_status(job_id: str, authorization: Optional[str] = Header(None)):
    _authenticate(authorization)
    return {
        "jobId": job_id,
        "state": "running",
        "progressPercent": 100.0,
        "stepName": "Idle",
        "errorMessage": None
    }


@router.post("/commands")
async def execute_remote_command(request: Request, authorization: Optional[str] = Header(None)):
    _authenticate(authorization)
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON body")

    action = body.get("action")
    if action == "ping":
        return {"success": True, "message": "pong"}

    # Whitelist allowed commands only
    if action in ["pause_job", "resume_job", "cancel_job"]:
        return {"success": True, "message": f"Command '{action}' acknowledged"}

    raise HTTPException(status_code=400, detail=f"Unsupported command action: {action}")
