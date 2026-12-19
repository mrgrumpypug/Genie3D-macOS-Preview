"""FastAPI routes for scheduled generation runs."""
from __future__ import annotations

import time
from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from genie3d_api.batch_routes import BatchSettings
from genie3d_api.batch_scheduler import MAX_WORKERS, get_manager
from genie3d_api.batch_store import derive_group_name_from_text, is_generic_group_name
from genie3d_api.schedule_engine import get_schedule_engine
from genie3d_api.schedule_store import compute_next_run_at, normalize_days_of_week, parse_time_of_day

router = APIRouter(prefix='/schedules', tags=['Scheduled'])


class SchedulePromptInput(BaseModel):
    prompt: str = Field(min_length=1, max_length=4000)
    count: int = Field(1, ge=1, le=10000)


class CreateScheduleRequest(BaseModel):
    name: str = Field('', max_length=120)
    kind: Literal['prompt_batch', 'batch_group']
    recurrence: Literal['once', 'daily', 'weekly'] = 'once'
    run_at: float | None = None
    time_of_day: str | None = None
    days_of_week: list[int] = Field(default_factory=list)
    enabled: bool = True
    prompts: list[SchedulePromptInput] = Field(default_factory=list, max_length=10000)
    settings: BatchSettings = Field(default_factory=BatchSettings)
    stop_after_concepts: bool = False
    mode: Literal['tandem', 'parallel'] = 'tandem'
    workers: int = Field(1, ge=1, le=MAX_WORKERS)
    group_id: str | None = None
    group_action: Literal['start', 'retry_failed', 'generate_3d'] = 'start'


class UpdateScheduleRequest(BaseModel):
    name: str | None = Field(None, max_length=120)
    recurrence: Literal['once', 'daily', 'weekly'] | None = None
    run_at: float | None = None
    time_of_day: str | None = None
    days_of_week: list[int] | None = None
    enabled: bool | None = None
    prompts: list[SchedulePromptInput] | None = None
    settings: BatchSettings | None = None
    stop_after_concepts: bool | None = None
    mode: Literal['tandem', 'parallel'] | None = None
    workers: int | None = Field(None, ge=1, le=MAX_WORKERS)
    group_id: str | None = None
    group_action: Literal['start', 'retry_failed', 'generate_3d'] | None = None


class ToggleScheduleRequest(BaseModel):
    enabled: bool


def _validate_prompt_payload(prompts: list[SchedulePromptInput], settings: BatchSettings) -> None:
    if not prompts:
        raise HTTPException(422, 'Add at least one prompt.')
    if sum(p.count for p in prompts) > 100000 or any(not p.prompt.strip() for p in prompts):
        raise HTTPException(422, 'Use nonempty prompts and at most 100,000 items per schedule.')
    try:
        from genie3d_api.surfaces.finish import validate_request
        validate_request(settings.surface_finish, settings.cadfit, settings.surface_finish_options)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    except RuntimeError as error:
        raise HTTPException(409, str(error)) from error
    from genie3d_api.orchestrator.manifest_registry import get_manifest
    manifest = get_manifest(settings.concept_model)
    if not manifest or not manifest.get('capabilities', {}).get('text_to_image'):
        raise HTTPException(422, 'Choose a supported concept image model.')


def _validate_timing(
    *,
    recurrence: str,
    run_at: float | None,
    time_of_day: str | None,
    days_of_week: list[int] | None,
    enabled: bool,
) -> tuple[list[int], float | None]:
    now = time.time()
    clean_days: list[int] = []
    if recurrence == 'once':
        if run_at is None:
            raise HTTPException(422, 'Select a date and time for a one-time schedule.')
        if enabled and float(run_at) <= now - 5:
            raise HTTPException(422, 'Scheduled time must be in the future.')
        next_run = float(run_at) if enabled else None
        return clean_days, next_run
    try:
        parse_time_of_day(time_of_day)
        if recurrence == 'weekly':
            clean_days = normalize_days_of_week(days_of_week)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    next_run = (
        compute_next_run_at(
            recurrence=recurrence,
            run_at=run_at,
            time_of_day=time_of_day,
            days_of_week=clean_days,
            now=now,
        )
        if enabled
        else None
    )
    return clean_days, next_run


@router.get('')
def list_schedules():
    from genie3d_api.remote_sessions import remote_sessions
    schedules = get_schedule_engine().store.list()
    active_count = sum(1 for item in schedules if item['enabled'] or item['status'] == 'RUNNING')
    remote = remote_sessions.work_list()
    return {'schedules': schedules, 'remoteWork': remote, 'active_count': active_count + len(remote)}


@router.delete('/remote/{job_id}')
def remove_remote_work(job_id: str):
    from genie3d_api.remote_sessions import remote_sessions
    try:
        remote_sessions.cancel_queued(job_id)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    return {'removed': True}


@router.get('/{schedule_id}')
def inspect_schedule(schedule_id: str):
    store = get_schedule_engine().store
    try:
        schedule = store.get(schedule_id)
    except FileNotFoundError as error:
        raise HTTPException(404, str(error)) from error
    return {**schedule, 'runs': store.list_runs(schedule_id)}


@router.post('', status_code=201)
def create_schedule(request: CreateScheduleRequest):
    engine = get_schedule_engine()
    name = request.name.strip()
    if request.kind == 'prompt_batch':
        _validate_prompt_payload(request.prompts, request.settings)
        if is_generic_group_name(name):
            name = derive_group_name_from_text(request.prompts[0].prompt, fallback='Scheduled batch')
        payload = {
            'prompts': [{'prompt': p.prompt.strip(), 'count': p.count} for p in request.prompts],
            'settings': request.settings.model_dump(),
            'stop_after_concepts': bool(request.stop_after_concepts),
            'mode': request.mode,
            'workers': request.workers,
        }
    else:
        group_id = (request.group_id or '').strip()
        if not group_id:
            raise HTTPException(422, 'Choose a saved batch group to schedule.')
        try:
            summary = get_manager().store.summary(group_id)
        except (FileNotFoundError, ValueError) as error:
            raise HTTPException(404, 'Saved batch group not found.') from error
        if not name:
            name = summary.get('name') or 'Scheduled batch'
        payload = {
            'group_id': group_id,
            'group_action': request.group_action,
        }

    clean_days, _ = _validate_timing(
        recurrence=request.recurrence,
        run_at=request.run_at,
        time_of_day=request.time_of_day,
        days_of_week=request.days_of_week,
        enabled=request.enabled,
    )
    try:
        created = engine.store.create(
            name=name,
            kind=request.kind,
            recurrence=request.recurrence,
            payload=payload,
            run_at=request.run_at,
            time_of_day=request.time_of_day,
            days_of_week=clean_days,
            enabled=request.enabled,
        )
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    engine.wake()
    return created


@router.patch('/{schedule_id}')
def update_schedule(schedule_id: str, request: UpdateScheduleRequest):
    engine = get_schedule_engine()
    try:
        current = engine.store.get(schedule_id)
    except FileNotFoundError as error:
        raise HTTPException(404, str(error)) from error
    if current['status'] == 'RUNNING':
        raise HTTPException(409, 'Wait for this scheduled run to finish before editing.')

    recurrence = request.recurrence or current['recurrence']
    run_at = request.run_at if request.run_at is not None else current['run_at']
    time_of_day = request.time_of_day if request.time_of_day is not None else current['time_of_day']
    days_of_week = request.days_of_week if request.days_of_week is not None else current['days_of_week']
    enabled = request.enabled if request.enabled is not None else current['enabled']
    name = request.name.strip() if request.name is not None else current['name']
    payload = dict(current['payload'])

    if current['kind'] == 'prompt_batch':
        next_prompts = request.prompts if request.prompts is not None else [
            SchedulePromptInput(**p) for p in payload.get('prompts', [])
        ]
        next_settings = request.settings if request.settings is not None else BatchSettings(**payload.get('settings', {}))
        _validate_prompt_payload(next_prompts, next_settings)
        if not name:
            name = derive_group_name_from_text(next_prompts[0].prompt, fallback='Scheduled batch')
        payload.update(
            {
                'prompts': [{'prompt': p.prompt.strip(), 'count': p.count} for p in next_prompts],
                'settings': next_settings.model_dump(),
                'stop_after_concepts': (
                    bool(request.stop_after_concepts)
                    if request.stop_after_concepts is not None
                    else bool(payload.get('stop_after_concepts', False))
                ),
                'mode': request.mode or payload.get('mode', 'tandem'),
                'workers': request.workers or payload.get('workers', 1),
            }
        )
    else:
        group_id = (request.group_id if request.group_id is not None else payload.get('group_id') or '').strip()
        try:
            summary = get_manager().store.summary(group_id)
        except (FileNotFoundError, ValueError) as error:
            raise HTTPException(404, 'Saved batch group not found.') from error
        if not name:
            name = summary.get('name') or 'Scheduled batch'
        payload.update(
            {
                'group_id': group_id,
                'group_action': request.group_action or payload.get('group_action', 'start'),
            }
        )

    clean_days, next_run = _validate_timing(
        recurrence=recurrence,
        run_at=run_at,
        time_of_day=time_of_day,
        days_of_week=days_of_week,
        enabled=enabled,
    )
    updated = engine.store.update(
        schedule_id,
        name=name,
        recurrence=recurrence,
        run_at=run_at,
        time_of_day=time_of_day,
        days_of_week=clean_days,
        enabled=enabled,
        status='SCHEDULED' if enabled else 'PAUSED',
        next_run_at=next_run,
        last_error='',
        payload=payload,
    )
    engine.wake()
    return updated


@router.post('/{schedule_id}/toggle')
def toggle_schedule(schedule_id: str, request: ToggleScheduleRequest):
    engine = get_schedule_engine()
    try:
        updated = engine.store.set_enabled(schedule_id, request.enabled)
    except FileNotFoundError as error:
        raise HTTPException(404, str(error)) from error
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    engine.wake()
    return updated


@router.post('/{schedule_id}/run-now')
def run_schedule_now(schedule_id: str):
    engine = get_schedule_engine()
    try:
        result = engine.run_now(schedule_id)
    except FileNotFoundError as error:
        raise HTTPException(404, str(error)) from error
    except RuntimeError as error:
        raise HTTPException(409, str(error)) from error
    if result.get('error'):
        raise HTTPException(422, result['error'])
    return result


@router.delete('/{schedule_id}')
def delete_schedule(schedule_id: str):
    try:
        get_schedule_engine().store.delete(schedule_id)
        return {'deleted': True}
    except FileNotFoundError as error:
        raise HTTPException(404, str(error)) from error
