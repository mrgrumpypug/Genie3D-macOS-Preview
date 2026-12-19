"""
remote_session_routes.py — Loopback FastAPI routes for headless remote sessions & live telemetry.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, File, Form, HTTPException, Query, Request, Response, UploadFile
from fastapi.responses import StreamingResponse

from genie3d_api.remote_sessions import remote_sessions
from genie3d_api.telemetry_hub import telemetry_hub

router = APIRouter(prefix="/remote-sessions")


@router.get("/{device_id}/snapshot")
async def get_remote_snapshot(
    device_id: str,
    route: str = Query("direct_p2p"),
):
    return remote_sessions.get_snapshot(device_id, route=route)


@router.post("/{device_id}/edit")
async def post_remote_edit(device_id: str, request: Request):
    body = await request.json()
    field = str(body.get("field") or "")
    value = body.get("value")
    try:
        return remote_sessions.apply_edit(device_id, field, value)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/{device_id}/action")
async def post_remote_action(device_id: str, request: Request):
    body = await request.json()
    action = str(body.get("action") or "")
    value = body.get("value")
    selected_ids = body.get("selectedIds")
    try:
        return remote_sessions.execute_action(
            device_id,
            action,
            value=value,
            selected_ids=selected_ids if isinstance(selected_ids, list) else None,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/{device_id}/inputs")
async def post_remote_input(
    device_id: str,
    file: UploadFile = File(...),
    role: str = Form("staged"),
):
    raw = await file.read(32 * 1024 * 1024 + 1)
    if len(raw) > 32 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Image exceeds 32 MiB.")
    try:
        return remote_sessions.ingest_file(device_id, file.filename or "photo.jpg", raw, role=role)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/{device_id}/projects")
async def get_remote_projects(
    device_id: str,
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=40),
    query: str = Query(""),
):
    return remote_sessions.list_projects(device_id, offset=offset, limit=limit, query=query)


@router.post("/{device_id}/projects/open")
async def post_open_remote_project(device_id: str, request: Request):
    body = await request.json()
    project_id = str(body.get("projectId") or "").strip()
    if not project_id:
        raise HTTPException(status_code=422, detail="projectId is required.")
    try:
        return remote_sessions.open_project(device_id, project_id)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post("/{device_id}/projects/new")
async def post_new_remote_project(device_id: str, request: Request):
    body = await request.json()
    return remote_sessions.create_project(
        device_id,
        name=body.get("name"),
        mode=body.get("mode"),
    )


@router.get("/assets/preview/{sha256}")
async def get_remote_preview_asset(sha256: str, format: Optional[str] = Query(None)):
    resolved = remote_sessions.get_preview_asset(sha256, fmt=format)
    if resolved is None:
        raise HTTPException(status_code=404, detail="Preview asset not found.")
    mime, data = resolved
    return Response(content=data, media_type=mime)


@router.get("/assets/input/{asset_id:path}")
async def get_remote_input_asset(asset_id: str):
    resolved = remote_sessions.get_input_asset(asset_id)
    if resolved is None:
        raise HTTPException(status_code=404, detail="Input thumbnail not found.")
    mime, data = resolved
    return Response(content=data, media_type=mime)


@router.get("/assets/download/{download_id}")
async def get_remote_download_asset(download_id: str):
    resolved = remote_sessions.get_download_asset(download_id)
    if resolved is None:
        raise HTTPException(status_code=404, detail="Download expired or unavailable.")
    filename, data = resolved
    return Response(
        content=data,
        media_type="model/gltf-binary",
        headers={"X-Genie-Filename": filename},
    )


@router.get("/{device_id}/telemetry")
async def get_remote_telemetry(device_id: str):
    return telemetry_hub.snapshot(device_id)


@router.get("/{device_id}/telemetry/stream")
async def stream_remote_telemetry(device_id: str):
    async def event_stream():
        queue = telemetry_hub.subscribe()
        try:
            initial = telemetry_hub.snapshot(device_id)
            yield f"data: {json.dumps({'topic': 'telemetry', 'deviceId': device_id, 'telemetry': initial})}\n\n"
            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=1.5)
                    ev_dev = event.get("deviceId")
                    if device_id == "_global" or ev_dev in (None, "_global", device_id):
                        yield f"data: {json.dumps(event)}\n\n"
                except asyncio.TimeoutError:
                    snap = telemetry_hub.snapshot(device_id)
                    yield f"data: {json.dumps({'topic': 'telemetry', 'deviceId': device_id, 'telemetry': snap})}\n\n"
        finally:
            telemetry_hub.unsubscribe(queue)

    return StreamingResponse(event_stream(), media_type="text/event-stream")
