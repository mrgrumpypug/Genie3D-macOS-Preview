"""FastAPI routes and SSE stream for desktop notifications."""
from __future__ import annotations

import asyncio
import json
import queue
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from genie3d_api.notifications_store import get_notification_store

router = APIRouter(prefix='/notifications', tags=['Notifications'])


class CreateNotificationRequest(BaseModel):
    title: str = Field(min_length=1, max_length=160)
    message: str = Field('', max_length=600)
    category: Literal['generation', 'batch', 'schedule', 'model', 'system'] = 'system'
    severity: Literal['info', 'success', 'warning', 'error'] = 'info'
    action_kind: Literal['none', 'open_batch', 'open_project', 'open_schedule'] = 'none'
    action_target: str = Field('', max_length=512)
    dedupe_key: str | None = Field(None, max_length=160)
    metadata: dict = Field(default_factory=dict)


@router.get('')
def list_notifications(
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    unread_only: bool = False,
    category: str | None = None,
):
    store = get_notification_store()
    try:
        return store.list(limit=limit, offset=offset, unread_only=unread_only, category=category)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@router.post('', status_code=201)
def create_notification(request: CreateNotificationRequest):
    store = get_notification_store()
    try:
        return store.create(
            title=request.title,
            message=request.message,
            category=request.category,
            severity=request.severity,
            action_kind=request.action_kind,
            action_target=request.action_target,
            dedupe_key=request.dedupe_key,
            metadata=request.metadata,
        )
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@router.post('/read-all')
def mark_all_notifications_read():
    return get_notification_store().mark_all_read()


@router.post('/{notification_id}/read')
def mark_notification_read(notification_id: str):
    try:
        return get_notification_store().mark_read(notification_id)
    except FileNotFoundError as error:
        raise HTTPException(404, str(error)) from error


@router.delete('/{notification_id}')
def delete_notification(notification_id: str):
    try:
        return get_notification_store().delete(notification_id)
    except FileNotFoundError as error:
        raise HTTPException(404, str(error)) from error


@router.delete('')
def clear_notifications(read_only: bool = False):
    return get_notification_store().clear(read_only=read_only)


@router.get('/stream')
async def stream_notifications(request: Request):
    store = get_notification_store()
    sub_id, sub_queue = store.subscribe()

    async def event_stream():
        idle_ticks = 0
        try:
            snapshot = json.dumps({'unread_count': store.unread_count()})
            yield f'event: snapshot\ndata: {snapshot}\n\n'
            while not store.is_closed():
                if await request.is_disconnected():
                    break
                try:
                    event = await asyncio.to_thread(sub_queue.get, True, 1.0)
                except queue.Empty:
                    idle_ticks += 1
                    if idle_ticks >= 20:
                        idle_ticks = 0
                        yield ': keepalive\n\n'
                    continue
                if event is None:
                    break
                idle_ticks = 0
                event_name = str(event.get('type') or 'message')
                payload = json.dumps(event, ensure_ascii=False)
                yield f'event: {event_name}\ndata: {payload}\n\n'
        finally:
            store.unsubscribe(sub_id)

    return StreamingResponse(
        event_stream(),
        media_type='text/event-stream',
        headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'},
    )
