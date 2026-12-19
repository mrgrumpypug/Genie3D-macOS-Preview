"""Background schedule execution engine integrated with BatchScheduler and NotificationStore."""
from __future__ import annotations

import threading
import logging
import time
from typing import Any, Callable

from genie3d_api.notifications_store import emit_notification
from genie3d_api.schedule_store import ScheduleStore, compute_next_run_at

ONCE_MISSED_GRACE_SEC = 15 * 60
POLL_INTERVAL_SEC = 5.0


class ScheduleEngine:
    """Polls due schedules, recovers missed runs on startup, and dispatches to BatchScheduler."""

    def __init__(
        self,
        store: ScheduleStore,
        *,
        batch_manager_getter: Callable[[], Any] | None = None,
        notify: Callable[..., Any] | None = None,
        background: bool = True,
        clock: Callable[[], float] | None = None,
    ):
        self.store = store
        self._batch_manager_getter = batch_manager_getter or self._default_batch_manager
        self._notify = notify or emit_notification
        self.background = background
        self._clock = clock or time.time
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._thread: threading.Thread | None = None
        self.dispatch_remote: Callable[[], None] | None = None

    @staticmethod
    def _default_batch_manager():
        from genie3d_api.batch_scheduler import get_manager
        return get_manager()

    def start_background(self) -> None:
        with self._lock:
            if self._stop.is_set():
                return
            self.recover_startup()
            if self.background and (self._thread is None or not self._thread.is_alive()):
                self._thread = threading.Thread(target=self._loop, daemon=True, name='schedule-engine')
                self._thread.start()

    def wake(self) -> None:
        self._wake.set()

    def close(self) -> None:
        self._stop.set()
        self._wake.set()
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=3)

    def recover_startup(self, now: float | None = None) -> None:
        current = float(self._clock() if now is None else now)
        with self._lock:
            for schedule in self.store.list():
                if not schedule['enabled'] or schedule['next_run_at'] is None:
                    continue
                overdue = current - float(schedule['next_run_at'])
                if overdue <= ONCE_MISSED_GRACE_SEC:
                    continue
                if schedule['recurrence'] == 'once':
                    self.store.update(
                        schedule['id'],
                        enabled=False,
                        status='MISSED',
                        next_run_at=None,
                        last_status='MISSED',
                        last_error='Missed while Genie 3D was closed.',
                        updated_at=current,
                    )
                    self.store.record_run(
                        schedule['id'],
                        trigger_source='recovery',
                        group_id=None,
                        status='MISSED',
                        message='Missed while Genie 3D was closed.',
                        triggered_at=current,
                    )
                    self._notify(
                        category='schedule',
                        severity='warning',
                        title=f"Missed {schedule['name']}",
                        message='Scheduled time passed while Genie 3D was closed.',
                        action_kind='open_schedule',
                        action_target=schedule['id'],
                        dedupe_key=f"schedule-missed:{schedule['id']}",
                    )
                else:
                    next_run = compute_next_run_at(
                        recurrence=schedule['recurrence'],
                        run_at=schedule['run_at'],
                        time_of_day=schedule['time_of_day'],
                        days_of_week=schedule['days_of_week'],
                        now=current,
                    )
                    self.store.update(
                        schedule['id'],
                        status='SCHEDULED',
                        next_run_at=next_run,
                        last_status='MISSED',
                        last_error='Missed previous slot while Genie 3D was closed.',
                        updated_at=current,
                    )
                    self.store.record_run(
                        schedule['id'],
                        trigger_source='recovery',
                        group_id=None,
                        status='MISSED',
                        message='Missed previous slot; rescheduled to next occurrence.',
                        triggered_at=current,
                    )
                    self._notify(
                        category='schedule',
                        severity='warning',
                        title=f"Missed {schedule['name']}",
                        message='Previous slot passed while Genie 3D was closed; rescheduled for the next slot.',
                        action_kind='open_schedule',
                        action_target=schedule['id'],
                        dedupe_key=f"schedule-missed:{schedule['id']}",
                    )

    def _sync_running_schedules(self, current: float) -> None:
        manager = self._batch_manager_getter()
        for schedule in self.store.list():
            if schedule['status'] != 'RUNNING':
                continue
            group_id = schedule.get('last_group_id')
            if not group_id:
                next_status = 'SCHEDULED' if schedule['enabled'] and schedule['recurrence'] != 'once' else (
                    'COMPLETED' if schedule['recurrence'] == 'once' else 'PAUSED'
                )
                self.store.update(schedule['id'], status=next_status, updated_at=current)
                continue
            try:
                summary = manager.store.summary(group_id)
                batch_status = summary.get('status', '')
            except FileNotFoundError:
                batch_status = 'CANCELLED'
            except Exception:
                continue

            if batch_status in ('RUNNING', 'WAITING', 'PAUSING', 'CANCELLING'):
                continue

            if batch_status in ('COMPLETED', 'AWAITING_3D'):
                if schedule['recurrence'] == 'once' and not schedule['enabled']:
                    self.store.update(
                        schedule['id'],
                        status='COMPLETED',
                        last_status='COMPLETED',
                        updated_at=current,
                    )
                else:
                    next_status = 'SCHEDULED' if schedule['enabled'] else 'PAUSED'
                    self.store.update(
                        schedule['id'],
                        status=next_status,
                        last_status='COMPLETED',
                        updated_at=current,
                    )
            elif batch_status in ('CANCELLED', 'PAUSED', 'INTERRUPTED', 'DRAFT'):
                next_status = 'SCHEDULED' if (schedule['enabled'] and schedule['recurrence'] != 'once') else (
                    'PAUSED' if not schedule['enabled'] else 'COMPLETED'
                )
                self.store.update(
                    schedule['id'],
                    status=next_status,
                    last_status=batch_status,
                    updated_at=current,
                )

    def tick(self, now: float | None = None) -> list[dict[str, Any]]:
        current = float(self._clock() if now is None else now)
        dispatched: list[dict[str, Any]] = []
        with self._lock:
            self._sync_running_schedules(current)
            for schedule in self.store.list():
                if not schedule['enabled']:
                    continue
                if schedule['status'] not in ('SCHEDULED', 'FAILED'):
                    continue
                next_run = schedule['next_run_at']
                if next_run is None or float(next_run) > current:
                    continue
                result = self._dispatch(schedule, trigger_source='scheduled', now=current)
                dispatched.append(result)
        if self.dispatch_remote:
            self.dispatch_remote()
        return dispatched

    def run_now(self, schedule_id: str, now: float | None = None) -> dict[str, Any]:
        current = float(self._clock() if now is None else now)
        with self._lock:
            schedule = self.store.get(schedule_id)
            if schedule['status'] == 'RUNNING':
                raise RuntimeError('This scheduled run is already in progress.')
            return self._dispatch(schedule, trigger_source='manual', now=current)

    def _dispatch(self, schedule: dict[str, Any], *, trigger_source: str, now: float) -> dict[str, Any]:
        manager = self._batch_manager_getter()
        payload = schedule['payload']
        group_id: str | None = None
        try:
            if schedule['kind'] == 'prompt_batch':
                prompts = [(str(p['prompt']).strip(), int(p.get('count', 1))) for p in payload.get('prompts', [])]
                if not prompts:
                    raise ValueError('Scheduled batch has no prompts.')
                settings = dict(payload.get('settings') or {})
                mode = payload.get('mode', 'tandem')
                workers = int(payload.get('workers', 1))
                stop_after_concepts = bool(payload.get('stop_after_concepts', False))
                group = manager.store.create(
                    schedule['name'],
                    'prompts',
                    settings,
                    mode,
                    workers,
                    False,
                    stop_after_concepts=stop_after_concepts,
                )
                group_id = group['id']
                manager.store.add_prompts(
                    group_id,
                    prompts,
                    phase='concepts' if stop_after_concepts else 'full',
                )
                manager.start(group_id)
            elif schedule['kind'] == 'batch_group':
                group_id = str(payload.get('group_id') or '').strip()
                if not group_id:
                    raise ValueError('Target batch group is missing.')
                summary = manager.store.summary(group_id)
                action = payload.get('group_action', 'start')
                if action == 'generate_3d' or summary.get('status') == 'AWAITING_3D':
                    manager.generate_3d(group_id)
                elif action == 'retry_failed' or (
                    summary.get('counts', {}).get('FAILED', 0) > 0 and summary.get('counts', {}).get('QUEUED', 0) == 0
                ):
                    manager.start(group_id, retry_failed=True)
                else:
                    manager.start(group_id)
            else:
                raise ValueError('Unsupported schedule kind.')

            next_enabled = schedule['enabled']
            next_run = schedule['next_run_at']
            if schedule['recurrence'] == 'once':
                next_enabled = False
                next_run = None
            elif trigger_source == 'scheduled':
                next_run = compute_next_run_at(
                    recurrence=schedule['recurrence'],
                    run_at=schedule['run_at'],
                    time_of_day=schedule['time_of_day'],
                    days_of_week=schedule['days_of_week'],
                    now=now,
                )

            updated = self.store.update(
                schedule['id'],
                enabled=next_enabled,
                status='RUNNING',
                next_run_at=next_run,
                last_run_at=now,
                last_group_id=group_id,
                last_status='STARTED',
                last_error='',
                updated_at=now,
            )
            self.store.record_run(
                schedule['id'],
                trigger_source=trigger_source,
                group_id=group_id,
                status='STARTED',
                message='Added to generation queue.',
                triggered_at=now,
            )
            self._notify(
                category='schedule',
                severity='info',
                title=f"Started {schedule['name']}",
                message='Scheduled run added to the generation queue.',
                action_kind='open_batch',
                action_target=group_id or '',
                dedupe_key=f"schedule-start:{schedule['id']}:{group_id}",
            )
            return {'schedule': updated, 'group_id': group_id}
        except Exception as error:
            message = str(error)[:400]
            next_enabled = schedule['enabled']
            next_run = schedule['next_run_at']
            if schedule['recurrence'] == 'once':
                next_enabled = False
                next_run = None
            elif trigger_source == 'scheduled' and schedule['enabled']:
                next_run = compute_next_run_at(
                    recurrence=schedule['recurrence'],
                    run_at=schedule['run_at'],
                    time_of_day=schedule['time_of_day'],
                    days_of_week=schedule['days_of_week'],
                    now=now,
                )
            updated = self.store.update(
                schedule['id'],
                enabled=next_enabled,
                status='FAILED',
                next_run_at=next_run,
                last_run_at=now,
                last_status='FAILED',
                last_error=message,
                updated_at=now,
            )
            self.store.record_run(
                schedule['id'],
                trigger_source=trigger_source,
                group_id=group_id,
                status='FAILED',
                message=message,
                triggered_at=now,
            )
            self._notify(
                category='schedule',
                severity='error',
                title='Scheduled run failed',
                message=f"{schedule['name']}: {message}",
                action_kind='open_schedule',
                action_target=schedule['id'],
                dedupe_key=f"schedule-fail:{schedule['id']}",
            )
            return {'schedule': updated, 'group_id': group_id, 'error': message}

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                self.tick()
            except Exception:
                logging.getLogger(__name__).exception("Schedule tick failed")
            self._wake.wait(POLL_INTERVAL_SEC)
            self._wake.clear()


_engine: ScheduleEngine | None = None
_engine_lock = threading.Lock()


def get_schedule_engine() -> ScheduleEngine:
    global _engine
    with _engine_lock:
        if _engine is None or _engine._stop.is_set():
            _engine = ScheduleEngine(ScheduleStore())
        return _engine
