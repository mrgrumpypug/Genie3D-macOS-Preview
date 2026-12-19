"""
remote_sessions.py — Server-owned headless remote session engine for Genie3D Companion.

Each paired phone/device owns an isolated SQLite-backed workspace session in
`OUTPUT / "remote_sessions.db"` so mobile browsing, photo staging, prompt edits,
3D generation, and preview manipulation run 100% headlessly without requiring or
hijacking the desktop React UI.
"""

from __future__ import annotations

from contextlib import closing
import hashlib
import io
import json
import os
import re
import sqlite3
import threading
import time
import uuid
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from PIL import Image

from genie3d_api.generation_availability import generation_availability
from genie3d_api.preview_3d import (
    DEFAULT_CACHE_DIR as GLB_PREVIEW_CACHE_DIR,
    default_preview_edit_state,
    generate_preview_3d,
    sanitize_preview_edit_state,
)
from genie3d_api.preview_impostor import (
    DEFAULT_IMPOSTOR_CACHE_DIR,
    generate_impostor_preview,
)
from genie3d_api.runtime_paths import OUTPUT
from genie3d_api.telemetry_hub import telemetry_hub

REMOTE_SESSIONS_DB = OUTPUT / "remote_sessions.db"
REMOTE_SESSIONS_DIR = OUTPUT / "remote_sessions"

_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_LIGHTING_PRESETS = ("studio", "soft", "dramatic")
_MATERIAL_PRESETS = ("original", "clay", "matte", "gloss")
_VIEW_OPTIONS: List[Dict[str, str]] = [
    {"id": "auto", "label": "Auto (3/4)"},
    {"id": "three_quarter", "label": "Front 3/4"},
    {"id": "front", "label": "Front"},
    {"id": "side", "label": "Side Profile"},
    {"id": "rear_three_quarter", "label": "Rear 3/4"},
]
_VALID_VIEW_IDS = {opt["id"] for opt in _VIEW_OPTIONS}
_VALID_TOOLS = ("none", "batch", "photogrammetry", "cutter")
_EXPORT_UNIT_OPTIONS: List[Dict[str, str]] = [
    {"id": "mm", "label": "mm"},
    {"id": "cm", "label": "cm"},
    {"id": "m", "label": "m"},
    {"id": "in", "label": "in"},
]


def _desktop_models_for_tool(tool: str) -> List[Dict[str, str]]:
    """Return live desktop models matching the selected intake mode without importing torch."""
    from genie3d_api.orchestrator.installation import inspect_installation
    from genie3d_api.orchestrator.manifest_registry import MODEL_TIERS, list_manifests
    from genie3d_api.orchestrator.runtime_registry import inspect_runtime

    installed_matches: List[Dict[str, str]] = []
    adapter_matches: List[Dict[str, str]] = []

    try:
        manifests = list_manifests()
    except Exception:
        manifests = []

    for m in manifests:
        mid = str((m.get("model") or {}).get("id") or "")
        if not mid or mid == "llada-image-turbo":
            continue
        caps = m.get("capabilities") or {}
        is_multi = bool(
            caps.get("arbitrary_multiview_reconstruction")
            or caps.get("unordered_photos_to_mesh")
        )
        if tool == "photogrammetry":
            if not is_multi:
                continue
        elif tool == "cutter":
            if not caps.get("text_to_image"):
                continue
        else:
            if is_multi:
                continue

        runtime = inspect_runtime(m)
        if not runtime.get("adapter_available"):
            continue

        label = str((MODEL_TIERS.get(mid) or {}).get("name") or mid)
        entry = {"id": mid, "label": label}
        adapter_matches.append(entry)
        try:
            if inspect_installation(m).get("installed"):
                installed_matches.append(entry)
        except Exception:
            pass

    if installed_matches:
        return installed_matches
    if adapter_matches:
        return adapter_matches
    if tool == "photogrammetry":
        return [{"id": "da3-base", "label": "Genie Fusion (experimental)"}]
    return [{"id": "flux2-klein-4b", "label": "FLUX.2 klein 4B"}]


def _resolve_active_model(settings: Dict[str, Any], tool: str, options: List[Dict[str, str]]) -> str:
    key = "multi_model" if tool == "photogrammetry" else "single_model"
    candidate = str(settings.get(key) or settings.get("model") or "")
    valid_ids = {opt["id"] for opt in options}
    if candidate in valid_ids:
        return candidate
    return options[0]["id"] if options else "flux2-klein-4b"


def _safe_id(raw: str, fallback: str = "default") -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]", "_", str(raw or "").strip())
    return cleaned[:96] or fallback


def _default_settings() -> Dict[str, Any]:
    single_opts = _desktop_models_for_tool("none")
    multi_opts = _desktop_models_for_tool("photogrammetry")
    first_single = single_opts[0]["id"] if single_opts else "flux2-klein-4b"
    first_multi = multi_opts[0]["id"] if multi_opts else "da3-base"
    return {
        "tool": "none",
        "view_mode": "auto",
        "single_model": first_single,
        "multi_model": first_multi,
        "model": first_single,
        "steps": 40,
        "octree_resolution": 256,
        "generate_texture": False,
        "units": "mm",
        "repair": True,
        "auto_level": False,
        "apply_transforms": True,
    }


def _apply_preview_edit_op(state: Dict[str, Any], raw_op: Any) -> Dict[str, Any]:
    if isinstance(raw_op, str):
        raw_op = json.loads(raw_op)
    if not isinstance(raw_op, dict):
        raise ValueError("Invalid preview edit payload.")
    op = raw_op.get("op")
    next_state = sanitize_preview_edit_state(state)

    def _wrap(deg: float) -> float:
        v = ((deg + 180.0) % 360.0) - 180.0
        return round(v, 3)

    if op == "rotate_x":
        deg = float(raw_op.get("degrees", 0.0))
        next_state["pitchDeg"] = _wrap(next_state["pitchDeg"] + max(-360.0, min(360.0, deg)))
        next_state["autoLeveled"] = False
    elif op == "rotate_y":
        deg = float(raw_op.get("degrees", 0.0))
        next_state["yawDeg"] = _wrap(next_state["yawDeg"] + max(-360.0, min(360.0, deg)))
    elif op == "rotate_z":
        deg = float(raw_op.get("degrees", 0.0))
        next_state["rollDeg"] = _wrap(next_state["rollDeg"] + max(-360.0, min(360.0, deg)))
        next_state["autoLeveled"] = False
    elif op == "auto_level":
        next_state["autoLeveled"] = True
    elif op == "reset_orientation":
        next_state["pitchDeg"] = 0.0
        next_state["yawDeg"] = 0.0
        next_state["rollDeg"] = 0.0
        next_state["autoLeveled"] = False
    elif op == "toggle_textures":
        enabled = raw_op.get("enabled")
        next_state["textures"] = bool(enabled) if isinstance(enabled, bool) else (not next_state["textures"])
    elif op == "toggle_wireframe":
        enabled = raw_op.get("enabled")
        next_state["wireframe"] = bool(enabled) if isinstance(enabled, bool) else (not next_state["wireframe"])
    elif op == "toggle_spin":
        enabled = raw_op.get("enabled")
        next_state["spin"] = bool(enabled) if isinstance(enabled, bool) else (not next_state["spin"])
    elif op == "set_lighting":
        lighting = raw_op.get("lighting")
        if lighting not in _LIGHTING_PRESETS:
            raise ValueError("Invalid lighting preset.")
        next_state["lighting"] = lighting
    elif op == "set_material":
        preset = raw_op.get("materialPreset")
        if preset not in _MATERIAL_PRESETS:
            raise ValueError("Invalid material preset.")
        next_state["materialPreset"] = preset
        if "tintHex" in raw_op:
            tint = raw_op.get("tintHex")
            if tint is not None and (not isinstance(tint, str) or not _HEX_COLOR_RE.match(tint)):
                raise ValueError("Invalid material tint hex color.")
            next_state["tintHex"] = tint
    else:
        raise ValueError(f"Unsupported preview edit operation: {op}")
    return next_state


class RemoteSessionManager:
    def __init__(self, db_path: Optional[Path] = None, files_root: Optional[Path] = None) -> None:
        self._db_path = Path(db_path) if db_path is not None else REMOTE_SESSIONS_DB
        self._files_root = Path(files_root) if files_root is not None else REMOTE_SESSIONS_DIR
        self._lock = threading.Lock()
        self._epoch = uuid.uuid4().hex[:8]
        self._preview_index: Dict[str, Tuple[str, str]] = {}  # sha256 -> (format, path)
        self._asset_index: Dict[str, Tuple[str, str]] = {}    # asset_id -> (mime, path)
        self._download_index: Dict[str, Dict[str, Any]] = {}  # download_id -> { name, path, sha256, size }
        self.availability = generation_availability
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self._db_path), timeout=15.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        return conn

    def _init_db(self) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS remote_work (
                        id TEXT PRIMARY KEY, device TEXT NOT NULL, name TEXT NOT NULL,
                        due REAL NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS idx_remote_work_due ON remote_work(state,due);
                    CREATE TABLE IF NOT EXISTS remote_sessions (
                        device_id TEXT PRIMARY KEY,
                        session_mode TEXT NOT NULL DEFAULT 'headless',
                        active_project_id TEXT NOT NULL DEFAULT '',
                        project_name TEXT NOT NULL DEFAULT 'Remote Workspace',
                        stage TEXT NOT NULL DEFAULT 'Input',
                        mode TEXT NOT NULL DEFAULT 'Text to 3D',
                        prompt TEXT NOT NULL DEFAULT '',
                        settings_json TEXT NOT NULL,
                        preview_edit_json TEXT NOT NULL,
                        active_job_id TEXT NOT NULL DEFAULT '',
                        active_mesh_path TEXT NOT NULL DEFAULT '',
                        notice TEXT NOT NULL DEFAULT '',
                        revision INTEGER NOT NULL DEFAULT 1,
                        updated_at REAL NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS remote_session_inputs (
                        id TEXT PRIMARY KEY,
                        device_id TEXT NOT NULL,
                        name TEXT NOT NULL,
                        role TEXT NOT NULL DEFAULT 'staged',
                        selected INTEGER NOT NULL DEFAULT 1,
                        sort_order INTEGER NOT NULL DEFAULT 0,
                        file_path TEXT NOT NULL,
                        thumb_path TEXT NOT NULL DEFAULT '',
                        created_at REAL NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS idx_rsi_device ON remote_session_inputs(device_id, sort_order);
                    """
                )
                conn.commit()
            finally:
                conn.close()

    def _ensure_session(self, conn: sqlite3.Connection, device_id: str) -> sqlite3.Row:
        row = conn.execute("SELECT * FROM remote_sessions WHERE device_id = ?", (device_id,)).fetchone()
        if row is not None:
            return row
        now = time.time()
        conn.execute(
            """
            INSERT INTO remote_sessions (
                device_id, session_mode, active_project_id, project_name, stage, mode,
                prompt, settings_json, preview_edit_json, active_job_id, active_mesh_path,
                notice, revision, updated_at
            ) VALUES (?, 'headless', '', 'Remote Workspace', 'Input', 'Text to 3D', '', ?, ?, '', '', '', 1, ?)
            """,
            (
                device_id,
                json.dumps(_default_settings()),
                json.dumps(default_preview_edit_state()),
                now,
            ),
        )
        conn.commit()
        return conn.execute("SELECT * FROM remote_sessions WHERE device_id = ?", (device_id,)).fetchone()

    def _device_dir(self, device_id: str) -> Path:
        return self._files_root / _safe_id(device_id)

    def _make_thumbnail(self, raw_bytes: bytes, dest: Path) -> bool:
        try:
            with Image.open(io.BytesIO(raw_bytes)) as img:
                img.load()
                rgb = img.convert("RGB")
                rgb.thumbnail((480, 480), Image.Resampling.LANCZOS)
                dest.parent.mkdir(parents=True, exist_ok=True)
                rgb.save(dest, format="WEBP", quality=75)
            return True
        except Exception:
            return False

    def ingest_file(
        self,
        device_id: str,
        filename: str,
        raw_bytes: bytes,
        *,
        role: str = "staged",
    ) -> Dict[str, Any]:
        """Store an uploaded photo into the device's headless session."""
        if not raw_bytes:
            raise ValueError("Uploaded image is empty.")
        safe_name = re.sub(r"[^a-zA-Z0-9._-]", "_", Path(filename or "photo.jpg").name)[:96] or "photo.jpg"
        input_id = f"in-{uuid.uuid4().hex[:12]}"
        dev_dir = self._device_dir(device_id)
        inputs_dir = dev_dir / "inputs"
        thumbs_dir = dev_dir / "thumbs"
        inputs_dir.mkdir(parents=True, exist_ok=True)

        img_path = inputs_dir / f"{input_id}_{safe_name}"
        img_path.write_bytes(raw_bytes)

        thumb_path = thumbs_dir / f"{input_id}.webp"
        has_thumb = self._make_thumbnail(raw_bytes, thumb_path)

        with self._lock:
            conn = self._connect()
            try:
                sess = self._ensure_session(conn, device_id)
                count_row = conn.execute(
                    "SELECT COALESCE(MAX(sort_order), -1) AS m FROM remote_session_inputs WHERE device_id = ?",
                    (device_id,),
                ).fetchone()
                next_order = int(count_row["m"]) + 1
                conn.execute(
                    """
                    INSERT INTO remote_session_inputs (id, device_id, name, role, selected, sort_order, file_path, thumb_path, created_at)
                    VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)
                    """,
                    (
                        input_id,
                        device_id,
                        safe_name,
                        role,
                        next_order,
                        str(img_path),
                        str(thumb_path) if has_thumb else "",
                        time.time(),
                    ),
                )
                mode_label = "Multi-view reconstruction" if next_order >= 1 else "Image to 3D"
                new_rev = int(sess["revision"]) + 1
                conn.execute(
                    "UPDATE remote_sessions SET mode = ?, revision = ?, updated_at = ? WHERE device_id = ?",
                    (mode_label, new_rev, time.time(), device_id),
                )
                conn.commit()
            finally:
                conn.close()

        if has_thumb:
            self._asset_index[f"remote:{device_id}:{input_id}"] = ("image/webp", str(thumb_path))
        telemetry_hub.publish_event(
            {
                "topic": "workspace_delta",
                "deviceId": device_id,
                "workspaceRev": f"{self._epoch}:{new_rev}",
            }
        )
        return {"id": input_id, "name": safe_name, "role": role}

    def _resolve_mesh_bytes(self, sess: sqlite3.Row) -> Optional[Tuple[bytes, str]]:
        mesh_path_str = str(sess["active_mesh_path"] or "")
        if mesh_path_str and Path(mesh_path_str).is_file():
            return Path(mesh_path_str).read_bytes(), Path(mesh_path_str).stem

        proj_id = str(sess["active_project_id"] or "")
        if proj_id:
            from genie3d_api.companion_receiver import _inspect_project_archive, _resolve_project_path

            p = _resolve_project_path(proj_id)
            if p and p.is_file():
                inspected = _inspect_project_archive(p)
                if inspected:
                    project, _, names = inspected
                    meshes = project.get("meshes") if isinstance(project.get("meshes"), list) else []
                    active_id = project.get("active_mesh_id")
                    active_mesh = next((m for m in meshes if isinstance(m, dict) and m.get("id") == active_id), None)
                    if active_mesh is None and meshes:
                        active_mesh = meshes[-1] if isinstance(meshes[-1], dict) else None
                    candidates: List[Optional[str]] = []
                    if active_mesh:
                        candidates.extend([active_mesh.get("edited_path"), "sculpt/current.glb", active_mesh.get("path"), active_mesh.get("model_path")])
                    else:
                        candidates.append("sculpt/current.glb")
                    for entry in candidates:
                        if isinstance(entry, str) and entry in names:
                            with zipfile.ZipFile(p, "r") as zf:
                                return zf.read(entry), str((active_mesh or {}).get("id") or p.stem)
        return None

    def _build_preview_metadata(
        self,
        sess: sqlite3.Row,
        *,
        route: str = "direct_p2p",
    ) -> Optional[Dict[str, Any]]:
        resolved = self._resolve_mesh_bytes(sess)
        if resolved is None:
            return None
        glb_bytes, mesh_id = resolved
        edit_state = sanitize_preview_edit_state(json.loads(sess["preview_edit_json"]))
        quality = "fast" if route in ("relayed", "signaling_only") else "studio"
        rev = int(sess["revision"])
        imp = generate_impostor_preview(
            glb_bytes,
            quality=quality,
            preview_id=mesh_id,
            revision=rev,
            edit_state=edit_state,
            include_normals=True,
        )
        self._preview_index[imp["sha256"]] = ("octa_atlas_v1", imp["path"])

        meta: Dict[str, Any] = {
            "id": imp["id"],
            "revision": rev,
            "sha256": imp["sha256"],
            "size": imp["size"],
            "triangles": imp["triangles"],
            "format": "octa_atlas_v1",
            "gridSize": imp["gridSize"],
            "cellPx": imp["cellPx"],
            "hasNormals": imp["hasNormals"],
            "editState": edit_state,
        }

        # Register opt-in Tier 2 compact GLB metadata if requested/cached
        try:
            glb_prev = generate_preview_3d(
                glb_bytes,
                max_faces=12_000,
                max_edge_px=512,
                preview_id=mesh_id,
                revision=rev,
                edit_state=edit_state,
            )
            self._preview_index[glb_prev["sha256"]] = ("glb", glb_prev["path"])
            meta["fallbackGlb"] = {
                "sha256": glb_prev["sha256"],
                "size": glb_prev["size"],
                "triangles": glb_prev["triangles"],
            }
        except Exception:
            pass

        return meta

    def get_snapshot(self, device_id: str, *, route: str = "direct_p2p") -> Dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                sess = self._ensure_session(conn, device_id)
                input_rows = conn.execute(
                    "SELECT * FROM remote_session_inputs WHERE device_id = ? ORDER BY sort_order ASC",
                    (device_id,),
                ).fetchall()
            finally:
                conn.close()

        settings = json.loads(sess["settings_json"])
        rev_num = int(sess["revision"])
        rev_str = f"{self._epoch}:{rev_num}"
        stage = str(sess["stage"])
        active_job_id = str(sess["active_job_id"] or "")
        work = self.work_list(device_id)
        current = next((w for w in work if w["id"] == active_job_id), None)
        waiting = current and current["state"] == "waiting"
        job_snap = telemetry_hub._active_job_snapshot(active_job_id) if active_job_id and not waiting else None
        if job_snap and job_snap["id"] != active_job_id:
            job_snap = None

        inputs_out: List[Dict[str, Any]] = []
        for row in input_rows:
            asset_id = f"remote:{device_id}:{row['id']}"
            if row["thumb_path"] and Path(row["thumb_path"]).is_file():
                self._asset_index[asset_id] = ("image/webp", str(row["thumb_path"]))
            inputs_out.append(
                {
                    "id": row["id"],
                    "name": row["name"],
                    "selected": bool(row["selected"]),
                    "role": row["role"],
                    "order": int(row["sort_order"]),
                    **({"preview": asset_id} if row["thumb_path"] else {}),
                }
            )

        fields_out: List[Dict[str, Any]] = []
        if stage == "Input":
            tool = str(settings.get("tool") or "none")
            if tool not in _VALID_TOOLS:
                tool = "none"
            model_options = _desktop_models_for_tool(tool)
            active_model = _resolve_active_model(settings, tool, model_options)
            view_mode = str(settings.get("view_mode") or "auto")
            if view_mode not in _VALID_VIEW_IDS:
                view_mode = "auto"

            fields_out = [
                {
                    "id": "model",
                    "label": "Model",
                    "value": active_model,
                    "options": model_options,
                    "readOnly": len(model_options) <= 1,
                },
                {"id": "batch_mode", "label": "Batch processing", "value": tool == "batch"},
                {"id": "photogrammetry_mode", "label": "Advanced photogrammetry", "value": tool == "photogrammetry"},
                {"id": "cookie_cutter_mode", "label": "Cookie cutter", "value": tool == "cutter"},
            ]
            if tool not in ("photogrammetry", "cutter") and len(inputs_out) == 0:
                fields_out.append(
                    {
                        "id": "view_mode",
                        "label": "View",
                        "value": view_mode,
                        "options": _VIEW_OPTIONS,
                    }
                )
        elif stage == "Result":
            fields_out = [
                {
                    "id": "units",
                    "label": "Export units",
                    "value": str(settings.get("units", "mm")),
                    "options": _EXPORT_UNIT_OPTIONS,
                },
                {
                    "id": "repair",
                    "label": "Repair mesh on export",
                    "value": bool(settings.get("repair", True)),
                },
                {
                    "id": "auto_level",
                    "label": "Auto-level mesh",
                    "value": bool(settings.get("auto_level", False)),
                },
                {
                    "id": "apply_transforms",
                    "label": "Apply transforms",
                    "value": bool(settings.get("apply_transforms", True)),
                },
            ]
        else:
            fields_out = [
                {
                    "id": "steps",
                    "label": "Steps",
                    "value": int(settings.get("steps", 40)),
                    "min": 10,
                    "max": 80,
                    "step": 5,
                },
                {
                    "id": "octree_resolution",
                    "label": "Octree resolution",
                    "value": int(settings.get("octree_resolution", 256)),
                    "options": [
                        {"id": "128", "label": "128"},
                        {"id": "256", "label": "256"},
                        {"id": "384", "label": "384"},
                    ],
                },
                {
                    "id": "generate_texture",
                    "label": "Generate textures",
                    "value": bool(settings.get("generate_texture", False)),
                },
            ]

        preview3d = None
        if stage == "Result":
            try:
                preview3d = self._build_preview_metadata(sess, route=route)
            except Exception:
                preview3d = None

        actions_out: List[Dict[str, Any]] = []
        if stage == "Input":
            can_gen = bool(str(sess["prompt"] or "").strip()) or len(inputs_out) > 0
            actions_out.append({"id": "generate", "label": "Generate 3D", "enabled": can_gen})
            actions_out.extend([
                {"id": "queue_generation", "label": "Add to queue", "enabled": can_gen},
                {"id": "schedule_generation", "label": "Schedule", "enabled": can_gen},
            ])
        elif waiting:
            actions_out.append({"id": "cancel_queued", "label": "Remove from queue", "enabled": True})
        elif stage == "Generation" and job_snap and job_snap.get("state") == "running":
            actions_out.append({"id": "cancel_job", "label": "Request cancellation", "enabled": True})
        elif stage == "Result":
            actions_out.extend(
                [
                    {"id": "prepare_download", "label": "Prepare current GLB for phone download", "enabled": True},
                    {"id": "preview_edit", "label": "Edit 3D preview", "enabled": preview3d is not None},
                    {"id": "open_on_desktop", "label": "Open on desktop", "enabled": True},
                    {"id": "export:glb", "label": "Save GLB on desktop", "enabled": True},
                    {"id": "export:stl", "label": "Save STL on desktop", "enabled": True},
                    {"id": "export:obj", "label": "Save OBJ on desktop", "enabled": True},
                    {"id": "export:3mf", "label": "Save 3MF on desktop", "enabled": True},
                ]
            )

        ws_job = None
        if job_snap is not None:
            ws_job = {
                "id": job_snap["id"],
                "state": job_snap["state"].capitalize(),
                "progress": job_snap["progress"],
                "stage": job_snap.get("stage"),
                **({"error": job_snap["error"]} if job_snap.get("error") else {}),
            }

        snap: Dict[str, Any] = {
            "protocol": 1,
            "revision": rev_str,
            "project": str(sess["project_name"]),
            "mode": str(sess["mode"]),
            "stage": stage,
            "prompt": str(sess["prompt"]),
            "inputs": inputs_out,
            "fields": fields_out,
            "actions": actions_out,
            "notice": str(sess["notice"] or ""),
            "busy": stage == "Generation",
            "hostBusy": not self.availability()["available"],
            "remoteWork": work,
            "currentWorkId": active_job_id,
            "sessionMode": str(sess["session_mode"]),
            "telemetry": telemetry_hub.snapshot(
                device_id,
                workspace_rev=rev_str,
                session_mode=str(sess["session_mode"]),
                job_id=active_job_id or None,
            ),
        }
        if not job_snap:
            snap["telemetry"].pop("job", None)
        if ws_job is not None:
            snap["job"] = ws_job
        if preview3d is not None:
            snap["preview3d"] = preview3d

        # Attach prepared download metadata if present for this device
        dl = self._download_index.get(f"latest:{device_id}")
        if dl and Path(dl["path"]).is_file():
            snap["download"] = {
                "id": dl["id"],
                "name": dl["name"],
                "size": dl["size"],
                "sha256": dl["sha256"],
            }

        return snap

    def apply_edit(self, device_id: str, field: str, value: Any) -> Dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                sess = self._ensure_session(conn, device_id)
                settings = json.loads(sess["settings_json"])
                prompt = str(sess["prompt"])
                session_mode = str(sess["session_mode"])
                mode = str(sess["mode"])

                if field == "prompt":
                    if not isinstance(value, str) or len(value) > 4000:
                        raise ValueError("Use a prompt up to 4,000 characters.")
                    prompt = value
                elif field == "session_mode":
                    if value not in ("headless", "mirror_desktop"):
                        raise ValueError("Unsupported remote session mode.")
                    session_mode = str(value)
                elif field in ("batch_mode", "photogrammetry_mode", "cookie_cutter_mode", "tool"):
                    tool_map = {
                        "batch_mode": ("batch", "Batch processing"),
                        "photogrammetry_mode": ("photogrammetry", "Advanced photogrammetry"),
                        "cookie_cutter_mode": ("cutter", "Cookie cutter"),
                    }
                    if field == "tool":
                        next_tool = str(value or "none")
                        if next_tool not in _VALID_TOOLS:
                            raise ValueError("Unsupported mode.")
                    else:
                        target_tool, _ = tool_map[field]
                        if bool(value):
                            next_tool = target_tool
                        else:
                            current_tool = str(settings.get("tool") or "none")
                            next_tool = "none" if current_tool == target_tool else current_tool
                    settings["tool"] = next_tool
                    if next_tool == "batch":
                        mode = "Batch processing"
                    elif next_tool == "photogrammetry":
                        mode = "Advanced photogrammetry"
                    elif next_tool == "cutter":
                        mode = "Cookie cutter"
                    else:
                        input_count = conn.execute(
                            "SELECT COUNT(*) FROM remote_session_inputs WHERE device_id = ?",
                            (device_id,),
                        ).fetchone()[0]
                        mode = "Image to 3D" if input_count > 0 else "Text to 3D"
                elif field == "view_mode":
                    view_val = str(value or "auto")
                    if view_val not in _VALID_VIEW_IDS:
                        raise ValueError("Unsupported view mode.")
                    settings["view_mode"] = view_val
                elif field == "steps":
                    steps = int(value)
                    if steps < 10 or steps > 80:
                        raise ValueError("Steps must be between 10 and 80.")
                    settings["steps"] = steps
                elif field == "octree_resolution":
                    res = int(value)
                    if res not in (128, 256, 384):
                        raise ValueError("Unsupported octree resolution.")
                    settings["octree_resolution"] = res
                elif field == "generate_texture":
                    settings["generate_texture"] = bool(value)
                elif field == "units":
                    unit_val = str(value or "mm")
                    if unit_val not in ("mm", "cm", "m", "in"):
                        raise ValueError("Unsupported export units.")
                    settings["units"] = unit_val
                elif field in ("repair", "auto_level", "apply_transforms"):
                    settings[field] = bool(value)
                elif field == "model":
                    tool = str(settings.get("tool") or "none")
                    if tool not in _VALID_TOOLS:
                        tool = "none"
                    allowed = {opt["id"] for opt in _desktop_models_for_tool(tool)}
                    if str(value) not in allowed:
                        raise ValueError("Choose an available desktop model.")
                    key = "multi_model" if tool == "photogrammetry" else "single_model"
                    settings[key] = str(value)
                    settings["model"] = str(value)
                else:
                    raise ValueError(f"Setting '{field}' is not editable.")

                new_rev = int(sess["revision"]) + 1
                conn.execute(
                    """
                    UPDATE remote_sessions
                    SET session_mode = ?, prompt = ?, settings_json = ?, mode = ?, revision = ?, updated_at = ?
                    WHERE device_id = ?
                    """,
                    (session_mode, prompt, json.dumps(settings), mode, new_rev, time.time(), device_id),
                )
                conn.commit()
            finally:
                conn.close()

        telemetry_hub.publish_event(
            {
                "topic": "workspace_delta",
                "deviceId": device_id,
                "workspaceRev": f"{self._epoch}:{new_rev}",
            }
        )
        return self.get_snapshot(device_id)

    def _enqueue(self, device: str, action: str, selected: Optional[List[str]], value: Any) -> None:
        now = time.time()
        due = now
        if action == "schedule_generation":
            if type(value) is not int or not now < value <= 253402300799:
                raise ValueError("Choose a future start time.")
            due = value
        with self._lock, closing(self._connect()) as db, db:
            session = self._ensure_session(db, device)
            if session["stage"] != "Input":
                raise ValueError("Check the existing job or start a new project first.")
            rows = db.execute("SELECT id,file_path FROM remote_session_inputs WHERE device_id=? ORDER BY sort_order", (device,)).fetchall()
            if selected is not None and (rows or selected):
                if not all(isinstance(item, str) for item in selected):
                    raise ValueError("Choose valid photos.")
                rows = [r for r in rows if r["id"] in selected]
                if len(rows) != len(selected) or not selected:
                    raise ValueError("The selection changed. Review the photos again.")
            paths = [r["file_path"] for r in rows]
            prompt = session["prompt"].strip()
            if not paths and not prompt:
                raise ValueError("Enter a prompt or add at least one photo before generating.")
            if not all(Path(path).is_file() for path in paths):
                raise ValueError("A photo is missing. Send it again.")
            settings = json.loads(session["settings_json"])
            payload = dict(input_path=paths[0] if len(paths) == 1 else None,
                           photo_paths=paths if len(paths) > 1 else None, prompt=prompt or None,
                           generate_texture=bool(settings.get("generate_texture", False)),
                           steps=int(settings.get("steps", 40)),
                           octree_res=int(settings.get("octree_resolution", 256)), model_version="2.1",
                           fusion25=settings.get("tool") == "photogrammetry" or len(paths) > 1)
            job_id = f"rem-{uuid.uuid4().hex[:12]}"
            db.execute("INSERT INTO remote_work(id, device, name, due, payload, state) VALUES(?,?,?,?,?, 'waiting')",
                       (job_id, device, session["project_name"], due, json.dumps(payload)))
            db.execute("""UPDATE remote_sessions SET stage='Generation', active_job_id=?, notice='',
                          revision=revision+1, updated_at=? WHERE device_id=?""", (job_id, now, device))

    def work_list(self, device: Optional[str] = None) -> list:
        with closing(self._connect()) as db:
            query = "SELECT id,name,due,state FROM remote_work "
            if device is None:
                rows = db.execute(query + "WHERE state IN ('waiting','running') ORDER BY due").fetchall()
            else:
                rows = db.execute(query + """WHERE device=? AND (state IN ('waiting','running') OR id IN
                    (SELECT id FROM remote_work WHERE device=? ORDER BY rowid DESC LIMIT 20))
                    ORDER BY rowid DESC""", (device, device)).fetchall()
        return [dict(row) for row in rows]

    @staticmethod
    def _end_work(db, job_id, state, message):
        db.execute("UPDATE remote_work SET state=?,payload='' WHERE id=?", (state, job_id))
        db.execute("""UPDATE remote_sessions SET stage='Input', active_job_id='', notice=?,
                      revision=revision+1, updated_at=? WHERE active_job_id=?""", (message, time.time(), job_id))

    def recover_work(self):
        # A previous process may already have submitted. Never replay ambiguous work.
        with self._lock, closing(self._connect()) as db, db:
            db.execute("""UPDATE remote_sessions SET stage='Input',active_job_id='',
                          notice='Previous generation unavailable. Check the host before retrying.',
                          revision=revision+1 WHERE stage='Generation' AND active_job_id NOT IN
                          (SELECT id FROM remote_work WHERE state IN ('waiting','running'))""")
            for row in db.execute("SELECT id FROM remote_work WHERE state='running'").fetchall():
                self._end_work(db, row["id"], "interrupted", "Host restarted. Check the result before trying again.")

    def cancel_queued(self, job_id: str, device: Optional[str] = None):
        with self._lock, closing(self._connect()) as db, db:
            row = db.execute("SELECT device FROM remote_work WHERE id=? AND state='waiting'", (job_id,)).fetchone()
            if not row or (device is not None and row["device"] != device):
                raise ValueError("This request is no longer waiting. Refresh its status.")
            self._end_work(db, job_id, "cancelled", "Removed from the queue.")

    def dispatch_due(self):
        # Only the host scheduler and immediate Generate call this. Serialize with cancellation.
        with self._lock, closing(self._connect()) as db, db:
            row = db.execute("SELECT * FROM remote_work WHERE state='waiting' AND due<=? ORDER BY due,rowid LIMIT 1",
                             (time.time(),)).fetchone()
            if not row or not self.availability()["available"]:
                return
            job_id, device = row["id"], row["device"]
            # Commit before the side effect, even if the host exits during submission.
            if not db.execute("UPDATE remote_work SET state='running' WHERE id=? AND state='waiting'", (job_id,)).rowcount:
                return
            db.commit()
            try:
                from genie3d_api import gen_runner
                payload = json.loads(row["payload"])
                paths = payload["photo_paths"] or ([payload["input_path"]] if payload["input_path"] else [])
                if not all(Path(path).is_file() for path in paths):
                    raise ValueError("A queued photo is missing.")
                gen_runner.submit_job(job_id=job_id, **payload)
            except Exception as exc:
                if isinstance(exc, RuntimeError) and str(exc) == "Generation already in progress on hardware":
                    db.execute("UPDATE remote_work SET state='waiting' WHERE id=?", (job_id,))
                else:
                    self._end_work(db, job_id, "failed", "Could not start generation. Check the photos and model on the host.")
                return
            db.execute("UPDATE remote_sessions SET revision=revision+1 WHERE active_job_id=?", (job_id,))
            threading.Thread(target=self._watch_job_completion, args=(device, job_id),
                             daemon=True, name=f"remote-watch-{job_id}").start()

    def _watch_job_completion(self, device_id: str, job_id: str) -> None:
        from genie3d_api import gen_runner

        last_progress = -1.0
        while True:
            job = gen_runner.get_job(job_id)
            if job is None:
                with self._lock, closing(self._connect()) as db, db:
                    self._end_work(db, job_id, "interrupted", "Job status was lost. Check the host before retrying.")
                return
            prog = float(getattr(job, "progress", 0.0) or 0.0)
            if abs(prog - last_progress) >= 0.02 or job.done.is_set():
                last_progress = prog
                telemetry_hub.publish_event(
                    {
                        "topic": "telemetry",
                        "deviceId": device_id,
                        "telemetry": telemetry_hub.snapshot(device_id, job_id=job_id),
                    }
                )
            if job.done.is_set():
                break
            time.sleep(0.4)

        err = getattr(job, "error", None)
        out_path = getattr(job, "output_path", None)
        with self._lock:
            conn = self._connect()
            try:
                sess = self._ensure_session(conn, device_id)
                new_rev = int(sess["revision"]) + 1
                if getattr(job, "status", "") == "CANCELLED":
                    self._end_work(conn, job_id, "cancelled", "Generation cancelled.")
                elif err or not out_path or not Path(out_path).is_file():
                    self._end_work(conn, job_id, "failed", "Generation failed. Check the host before retrying.")
                else:
                    saved_glb = self._device_dir(device_id) / "results" / f"{job_id}.glb"
                    try:
                        saved_glb.parent.mkdir(parents=True, exist_ok=True)
                        saved_glb.write_bytes(Path(out_path).read_bytes())
                    except OSError:
                        self._end_work(conn, job_id, "failed", "Could not save the mesh. Check host storage.")
                    else:
                        conn.execute("UPDATE remote_work SET state='completed',payload='' WHERE id=?", (job_id,))
                        conn.execute("""UPDATE remote_sessions SET stage='Result', active_mesh_path=?, notice='',
                                      revision=?, updated_at=? WHERE device_id=? AND active_job_id=?""",
                                     (str(saved_glb), new_rev, time.time(), device_id, job_id))
                conn.commit()
                updated_sess = conn.execute("SELECT * FROM remote_sessions WHERE device_id = ?", (device_id,)).fetchone()
            finally:
                conn.close()

        # Pre-bake octahedral impostor immediately in background & notify phone
        if updated_sess is not None and updated_sess["stage"] == "Result":
            try:
                meta = self._build_preview_metadata(updated_sess, route="direct_p2p")
                if meta:
                    telemetry_hub.notify_preview_ready(device_id, meta)
            except Exception:
                pass
        telemetry_hub.publish_event(
            {
                "topic": "workspace_delta",
                "deviceId": device_id,
                "workspaceRev": f"{self._epoch}:{new_rev}",
            }
        )

    def execute_action(
        self,
        device_id: str,
        action: str,
        value: Any = None,
        selected_ids: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        if action == "preview_edit":
            with self._lock:
                conn = self._connect()
                try:
                    sess = self._ensure_session(conn, device_id)
                    updated_edit = _apply_preview_edit_op(json.loads(sess["preview_edit_json"]), value)
                    new_rev = int(sess["revision"]) + 1
                    conn.execute(
                        "UPDATE remote_sessions SET preview_edit_json = ?, revision = ?, updated_at = ? WHERE device_id = ?",
                        (json.dumps(updated_edit), new_rev, time.time(), device_id),
                    )
                    conn.commit()
                finally:
                    conn.close()
            return self.get_snapshot(device_id)

        if action in ("generate", "start", "queue_generation", "schedule_generation"):
            self._enqueue(device_id, action, selected_ids, value)
            if action in ("generate", "start"):
                self.dispatch_due()
            return self.get_snapshot(device_id)

        if action == "cancel_queued":
            self.cancel_queued(str(value), device_id)
            return self.get_snapshot(device_id)

        if action == "cancel_job":
            from genie3d_api import gen_runner

            with self._lock:
                conn = self._connect()
                try:
                    sess = self._ensure_session(conn, device_id)
                    job_id = str(sess["active_job_id"] or "")
                finally:
                    conn.close()
            if value and value != job_id:
                raise ValueError("The active job changed. Refresh its status.")
            if job_id:
                job = gen_runner.get_job(job_id)
                if job is not None and hasattr(job, "request_cancel"):
                    job.request_cancel()
            return self.get_snapshot(device_id)

        if action == "prepare_download":
            with self._lock:
                conn = self._connect()
                try:
                    sess = self._ensure_session(conn, device_id)
                finally:
                    conn.close()
            if value:
                with closing(self._connect()) as db:
                    item = db.execute("SELECT id FROM remote_work WHERE device=? AND id=? AND state='completed'",
                                      (device_id, str(value))).fetchone()
                if not item:
                    raise ValueError("Result unavailable for this device.")
                path = self._device_dir(device_id) / "results" / (item["id"] + ".glb")
                resolved = (path.read_bytes(), item["id"]) if path.is_file() else None
            else:
                resolved = self._resolve_mesh_bytes(sess)
            if resolved is None:
                raise ValueError("No 3D mesh is ready for download.")
            glb_bytes, mesh_id = resolved
            if len(glb_bytes) > 32 * 1024 * 1024:
                raise ValueError("Phone GLB downloads support up to 32 MiB.")
            dl_dir = self._device_dir(device_id) / "downloads"
            dl_dir.mkdir(parents=True, exist_ok=True)
            dl_id = uuid.uuid4().hex
            dl_path = dl_dir / f"{dl_id}.glb"
            dl_path.write_bytes(glb_bytes)
            sha = hashlib.sha256(glb_bytes).hexdigest()
            safe_proj = re.sub(r"[^a-zA-Z0-9._-]", "_", str(mesh_id if value else sess["project_name"] or mesh_id))[:64] or "model"
            rec = {
                "id": dl_id,
                "name": f"{safe_proj}.glb",
                "path": str(dl_path),
                "size": len(glb_bytes),
                "sha256": sha,
            }
            self._download_index[dl_id] = rec
            self._download_index[f"latest:{device_id}"] = rec
            return self.get_snapshot(device_id)

        if action == "open_on_desktop":
            with self._lock:
                conn = self._connect()
                try:
                    sess = self._ensure_session(conn, device_id)
                    proj_id = str(sess["active_project_id"] or "")
                    proj_name = str(sess["project_name"] or "Remote Workspace")
                    new_rev = int(sess["revision"]) + 1
                    conn.execute(
                        "UPDATE remote_sessions SET notice = 'Sent open-on-desktop request.', revision = ?, updated_at = ? WHERE device_id = ?",
                        (new_rev, time.time(), device_id),
                    )
                    conn.commit()
                finally:
                    conn.close()
            telemetry_hub.publish_event(
                {
                    "topic": "desktop_handoff",
                    "deviceId": device_id,
                    "projectId": proj_id,
                    "projectName": proj_name,
                }
            )
            return self.get_snapshot(device_id)

        if action.startswith("export:"):
            fmt = action.split(":", 1)[1].lower()
            if fmt not in ("glb", "stl", "obj", "3mf", "ply"):
                raise ValueError(f"Unsupported export format: {fmt}")
            with self._lock:
                conn = self._connect()
                try:
                    sess = self._ensure_session(conn, device_id)
                finally:
                    conn.close()
            resolved = self._resolve_mesh_bytes(sess)
            if resolved is None:
                raise ValueError("No 3D mesh is available to export.")
            glb_bytes, mesh_id = resolved
            export_dir = Path.home() / "Documents" / "Genie 3D" / "Exports"
            export_dir.mkdir(parents=True, exist_ok=True)
            safe_proj = re.sub(r"[^a-zA-Z0-9._-]", "_", str(sess["project_name"] or mesh_id))[:64] or "model"
            out_file = export_dir / f"{safe_proj}.{fmt}"
            if fmt == "glb":
                out_file.write_bytes(glb_bytes)
            else:
                import trimesh

                loaded = trimesh.load(io.BytesIO(glb_bytes), file_type="glb")
                loaded.export(str(out_file), file_type=fmt)
            with self._lock:
                conn = self._connect()
                try:
                    sess = self._ensure_session(conn, device_id)
                    new_rev = int(sess["revision"]) + 1
                    conn.execute(
                        "UPDATE remote_sessions SET notice = ?, revision = ?, updated_at = ? WHERE device_id = ?",
                        (f"Saved on desktop: {out_file.name}", new_rev, time.time(), device_id),
                    )
                    conn.commit()
                finally:
                    conn.close()
            return self.get_snapshot(device_id)

        raise ValueError(f"Unsupported remote action: {action}")

    def list_projects(self, device_id: str, *, offset: int = 0, limit: int = 20, query: str = "") -> Dict[str, Any]:
        from genie3d_api.companion_receiver import _discover_projects

        all_projects = _discover_projects()
        with self._lock:
            conn = self._connect()
            try:
                sess = self._ensure_session(conn, device_id)
                active_id = str(sess["active_project_id"] or "")
            finally:
                conn.close()

        q = query.strip().lower()
        if q:
            all_projects = [p for p in all_projects if q in str(p.get("name", "")).lower()]

        total = len(all_projects)
        sliced = all_projects[offset : offset + limit]
        mapped = []
        for p in sliced:
            mapped.append(
                {
                    "id": p["id"],
                    "name": p["name"],
                    "updatedAt": p["updatedAt"],
                    "photoCount": p["photoCount"],
                    "stage": p.get("stage"),
                    "mode": p.get("mode"),
                    "hasPreview3d": bool(p.get("hasPreview3d")),
                    "isActive": p["id"] == active_id,
                }
            )
        return {
            "projects": mapped,
            "total": total,
            "offset": offset,
            "limit": limit,
            "hasMore": (offset + len(mapped)) < total,
        }

    def open_project(self, device_id: str, project_id: str) -> Dict[str, Any]:
        from genie3d_api.companion_receiver import _build_project_summary, _inspect_project_archive, _resolve_project_path

        path = _resolve_project_path(project_id)
        if path is None or not path.is_file():
            raise ValueError(f"Project '{project_id}' was not found.")
        inspected = _inspect_project_archive(path)
        if not inspected:
            raise ValueError(f"Project '{project_id}' could not be read.")
        project, manifest, names = inspected
        summary = _build_project_summary(path, project, manifest, names)
        edit_state = sanitize_preview_edit_state((project.get("ui_state") or {}).get("previewEditState") if isinstance(project.get("ui_state"), dict) else None)

        with self._lock:
            conn = self._connect()
            try:
                sess = self._ensure_session(conn, device_id)
                new_rev = int(sess["revision"]) + 1
                conn.execute(
                    """
                    UPDATE remote_sessions
                    SET active_project_id = ?, project_name = ?, stage = ?, mode = ?, active_job_id = '',
                        prompt = ?, preview_edit_json = ?, active_mesh_path = '',
                        notice = '', revision = ?, updated_at = ?
                    WHERE device_id = ?
                    """,
                    (
                        summary["id"],
                        summary["name"],
                        "Result" if summary.get("hasPreview3d") else "Input",
                        summary.get("mode") or "image-to-3d",
                        str(project.get("prompt") or ""),
                        json.dumps(edit_state),
                        new_rev,
                        time.time(),
                        device_id,
                    ),
                )
                conn.commit()
            finally:
                conn.close()
        return self.get_snapshot(device_id)

    def create_project(self, device_id: str, name: Optional[str] = None, mode: Optional[str] = None) -> Dict[str, Any]:
        proj_name = (name or "Remote Project").strip()[:128] or "Remote Project"
        proj_mode = (mode or "Text to 3D").strip()[:64] or "Text to 3D"
        with self._lock:
            conn = self._connect()
            try:
                sess = self._ensure_session(conn, device_id)
                new_rev = int(sess["revision"]) + 1
                conn.execute("DELETE FROM remote_session_inputs WHERE device_id = ?", (device_id,))
                conn.execute(
                    """
                    UPDATE remote_sessions
                    SET active_project_id = '', project_name = ?, stage = 'Input', mode = ?,
                        prompt = '', active_job_id = '', active_mesh_path = '',
                        preview_edit_json = ?, notice = '', revision = ?, updated_at = ?
                    WHERE device_id = ?
                    """,
                    (proj_name, proj_mode, json.dumps(default_preview_edit_state()), new_rev, time.time(), device_id),
                )
                conn.commit()
            finally:
                conn.close()
        return self.get_snapshot(device_id)

    def get_preview_asset(self, sha256: str, fmt: Optional[str] = None) -> Optional[Tuple[str, bytes]]:
        entry = self._preview_index.get(sha256)
        if entry is not None:
            entry_fmt, path_str = entry
            p = Path(path_str)
            if p.is_file():
                mime = "application/x-genie-octa-atlas" if entry_fmt == "octa_atlas_v1" else "model/gltf-binary"
                return mime, p.read_bytes()

        # Fallback disk cache lookup by SHA-256
        for cache_dir, ext, mime in (
            (DEFAULT_IMPOSTOR_CACHE_DIR, ".goct", "application/x-genie-octa-atlas"),
            (GLB_PREVIEW_CACHE_DIR, ".glb", "model/gltf-binary"),
        ):
            if fmt and ((fmt == "glb" and ext != ".glb") or (fmt == "octa_atlas_v1" and ext != ".goct")):
                continue
            if cache_dir.is_dir():
                for meta_file in cache_dir.glob("*.json"):
                    try:
                        meta = json.loads(meta_file.read_text(encoding="utf-8"))
                        if meta.get("sha256") == sha256:
                            bin_file = meta_file.with_suffix(ext)
                            if bin_file.is_file():
                                return mime, bin_file.read_bytes()
                    except Exception:
                        continue
        return None

    def get_input_asset(self, asset_id: str) -> Optional[Tuple[str, bytes]]:
        entry = self._asset_index.get(asset_id)
        if entry is None:
            return None
        mime, path_str = entry
        p = Path(path_str)
        if not p.is_file():
            return None
        return mime, p.read_bytes()

    def get_download_asset(self, download_id: str) -> Optional[Tuple[str, bytes]]:
        rec = self._download_index.get(download_id)
        if rec is None:
            return None
        p = Path(rec["path"])
        if not p.is_file():
            return None
        return rec["name"], p.read_bytes()


remote_sessions = RemoteSessionManager()
