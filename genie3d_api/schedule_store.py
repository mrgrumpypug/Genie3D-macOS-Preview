"""Durable SQLite store for scheduled generation runs and recurrence math."""
from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

RECURRENCES = ('once', 'daily', 'weekly')
SCHEDULE_KINDS = ('prompt_batch', 'batch_group')
_TIME_RE = re.compile(r'^([01]\d|2[0-3]):([0-5]\d)$')


def default_schedules_db() -> Path:
    return Path.home() / 'Documents' / 'Genie 3D' / '.app-state' / 'schedules.sqlite3'


def parse_time_of_day(value: str | None) -> tuple[int, int]:
    match = _TIME_RE.match((value or '').strip())
    if not match:
        raise ValueError('Use HH:MM 24-hour time (e.g. 09:30).')
    return int(match.group(1)), int(match.group(2))


def normalize_days_of_week(days: list[int] | None) -> list[int]:
    if not days:
        raise ValueError('Select at least one day of the week.')
    normalized = sorted({int(day) for day in days})
    if any(day < 0 or day > 6 for day in normalized):
        raise ValueError('Days of week must be between 0 (Mon) and 6 (Sun).')
    return normalized


def compute_next_run_at(
    *,
    recurrence: str,
    run_at: float | None = None,
    time_of_day: str | None = None,
    days_of_week: list[int] | None = None,
    now: float | None = None,
) -> float | None:
    """Compute the next local-timezone run timestamp strictly after `now` (or return `run_at` for once)."""
    if recurrence not in RECURRENCES:
        raise ValueError('Unsupported recurrence mode.')
    current = float(time.time() if now is None else now)
    local_tz = datetime.now().astimezone().tzinfo

    if recurrence == 'once':
        if run_at is None:
            raise ValueError('Select a date and time for a one-time schedule.')
        target = float(run_at)
        return target if target > current else None

    hour, minute = parse_time_of_day(time_of_day)
    local_now = datetime.fromtimestamp(current, tz=local_tz)

    if recurrence == 'daily':
        candidate = local_now.replace(hour=hour, minute=minute, second=0, microsecond=0)
        if candidate.timestamp() <= current:
            candidate = (candidate + timedelta(days=1)).replace(hour=hour, minute=minute, second=0, microsecond=0)
        return candidate.timestamp()

    days = set(normalize_days_of_week(days_of_week))
    for offset in range(0, 8):
        day_dt = (local_now + timedelta(days=offset)).replace(hour=hour, minute=minute, second=0, microsecond=0)
        if day_dt.weekday() in days and day_dt.timestamp() > current:
            return day_dt.timestamp()
    return None


class ScheduleStore:
    """Thread-safe SQLite store for scheduled batch runs and execution history."""

    def __init__(self, db_path: Path | None = None):
        self.db_path = Path(db_path) if db_path is not None else default_schedules_db()
        self._lock = threading.RLock()
        self._initialized = False

    def _ensure_schema(self) -> None:
        if self._initialized:
            return
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.db_path, timeout=30)
        try:
            conn.execute('PRAGMA journal_mode=WAL')
            conn.executescript(
                '''
                CREATE TABLE IF NOT EXISTS schedules (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    status TEXT NOT NULL DEFAULT 'SCHEDULED',
                    recurrence TEXT NOT NULL,
                    run_at REAL,
                    time_of_day TEXT,
                    days_of_week TEXT NOT NULL DEFAULT '[]',
                    next_run_at REAL,
                    last_run_at REAL,
                    last_status TEXT NOT NULL DEFAULT '',
                    last_error TEXT NOT NULL DEFAULT '',
                    last_group_id TEXT,
                    payload_json TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS schedule_runs (
                    id TEXT PRIMARY KEY,
                    schedule_id TEXT NOT NULL,
                    triggered_at REAL NOT NULL,
                    trigger_source TEXT NOT NULL,
                    group_id TEXT,
                    status TEXT NOT NULL,
                    message TEXT NOT NULL DEFAULT ''
                );
                CREATE INDEX IF NOT EXISTS idx_schedules_next
                    ON schedules(enabled, next_run_at);
                CREATE INDEX IF NOT EXISTS idx_schedule_runs_sched
                    ON schedule_runs(schedule_id, triggered_at DESC);
                '''
            )
            conn.commit()
            self._initialized = True
        finally:
            conn.close()

    @contextmanager
    def _db(self):
        with self._lock:
            self._ensure_schema()
            conn = sqlite3.connect(self.db_path, timeout=30)
            conn.row_factory = sqlite3.Row
            try:
                with conn:
                    yield conn
            finally:
                conn.close()

    @staticmethod
    def _serialize(row: sqlite3.Row) -> dict[str, Any]:
        try:
            days = json.loads(row['days_of_week'] or '[]')
            if not isinstance(days, list):
                days = []
        except (ValueError, TypeError):
            days = []
        try:
            payload = json.loads(row['payload_json'] or '{}')
            if not isinstance(payload, dict):
                payload = {}
        except (ValueError, TypeError):
            payload = {}
        return {
            'id': row['id'],
            'name': row['name'],
            'kind': row['kind'],
            'enabled': bool(row['enabled']),
            'status': row['status'],
            'recurrence': row['recurrence'],
            'run_at': float(row['run_at']) if row['run_at'] is not None else None,
            'time_of_day': row['time_of_day'],
            'days_of_week': [int(d) for d in days],
            'next_run_at': float(row['next_run_at']) if row['next_run_at'] is not None else None,
            'last_run_at': float(row['last_run_at']) if row['last_run_at'] is not None else None,
            'last_status': row['last_status'],
            'last_error': row['last_error'],
            'last_group_id': row['last_group_id'],
            'payload': payload,
            'created_at': float(row['created_at']),
            'updated_at': float(row['updated_at']),
        }

    @staticmethod
    def _serialize_run(row: sqlite3.Row) -> dict[str, Any]:
        return {
            'id': row['id'],
            'schedule_id': row['schedule_id'],
            'triggered_at': float(row['triggered_at']),
            'trigger_source': row['trigger_source'],
            'group_id': row['group_id'],
            'status': row['status'],
            'message': row['message'],
        }

    def create(
        self,
        *,
        name: str,
        kind: str,
        recurrence: str,
        payload: dict[str, Any],
        run_at: float | None = None,
        time_of_day: str | None = None,
        days_of_week: list[int] | None = None,
        enabled: bool = True,
        now: float | None = None,
    ) -> dict[str, Any]:
        if kind not in SCHEDULE_KINDS:
            raise ValueError('Unsupported schedule kind.')
        if recurrence not in RECURRENCES:
            raise ValueError('Unsupported recurrence.')
        clean_name = str(name or '').strip()[:120] or 'Scheduled run'
        current = float(time.time() if now is None else now)
        clean_days = normalize_days_of_week(days_of_week) if recurrence == 'weekly' else []
        clean_time = time_of_day.strip() if time_of_day else None
        if recurrence in ('daily', 'weekly'):
            parse_time_of_day(clean_time)

        next_run_at: float | None = None
        if enabled:
            next_run_at = compute_next_run_at(
                recurrence=recurrence,
                run_at=run_at,
                time_of_day=clean_time,
                days_of_week=clean_days,
                now=current,
            )
            if recurrence == 'once' and next_run_at is None:
                raise ValueError('Scheduled time must be in the future.')

        schedule_id = str(uuid.uuid4())
        status = 'SCHEDULED' if enabled else 'PAUSED'
        with self._db() as conn:
            conn.execute(
                '''
                INSERT INTO schedules(
                    id, name, kind, enabled, status, recurrence, run_at, time_of_day,
                    days_of_week, next_run_at, last_run_at, last_status, last_error,
                    last_group_id, payload_json, created_at, updated_at
                ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '', '', NULL, ?, ?, ?)
                ''',
                (
                    schedule_id,
                    clean_name,
                    kind,
                    1 if enabled else 0,
                    status,
                    recurrence,
                    float(run_at) if run_at is not None else None,
                    clean_time,
                    json.dumps(clean_days),
                    next_run_at,
                    json.dumps(payload, ensure_ascii=False),
                    current,
                    current,
                ),
            )
            row = conn.execute('SELECT * FROM schedules WHERE id=?', (schedule_id,)).fetchone()
            return self._serialize(row)

    def list(self) -> list[dict[str, Any]]:
        with self._db() as conn:
            rows = conn.execute(
                '''
                SELECT * FROM schedules
                ORDER BY
                    CASE WHEN status='RUNNING' THEN 0 WHEN enabled=1 THEN 1 ELSE 2 END,
                    CASE WHEN next_run_at IS NULL THEN 1 ELSE 0 END,
                    next_run_at ASC,
                    updated_at DESC
                '''
            ).fetchall()
            return [self._serialize(row) for row in rows]

    def get(self, schedule_id: str) -> dict[str, Any]:
        with self._db() as conn:
            row = conn.execute('SELECT * FROM schedules WHERE id=?', (schedule_id,)).fetchone()
            if row is None:
                raise FileNotFoundError('Schedule not found.')
            return self._serialize(row)

    def update(self, schedule_id: str, **updates: Any) -> dict[str, Any]:
        with self._db() as conn:
            row = conn.execute('SELECT * FROM schedules WHERE id=?', (schedule_id,)).fetchone()
            if row is None:
                raise FileNotFoundError('Schedule not found.')
            current = self._serialize(row)
            merged = {**current, **updates}
            merged['updated_at'] = float(updates.get('updated_at', time.time()))
            conn.execute(
                '''
                UPDATE schedules
                SET name=?, kind=?, enabled=?, status=?, recurrence=?, run_at=?,
                    time_of_day=?, days_of_week=?, next_run_at=?, last_run_at=?,
                    last_status=?, last_error=?, last_group_id=?, payload_json=?, updated_at=?
                WHERE id=?
                ''',
                (
                    str(merged['name'])[:120],
                    merged['kind'],
                    1 if merged['enabled'] else 0,
                    merged['status'],
                    merged['recurrence'],
                    merged['run_at'],
                    merged['time_of_day'],
                    json.dumps(merged['days_of_week']),
                    merged['next_run_at'],
                    merged['last_run_at'],
                    merged['last_status'],
                    merged['last_error'],
                    merged['last_group_id'],
                    json.dumps(merged['payload'], ensure_ascii=False),
                    merged['updated_at'],
                    schedule_id,
                ),
            )
            updated = conn.execute('SELECT * FROM schedules WHERE id=?', (schedule_id,)).fetchone()
            return self._serialize(updated)

    def set_enabled(self, schedule_id: str, enabled: bool, *, now: float | None = None) -> dict[str, Any]:
        current_ts = float(time.time() if now is None else now)
        schedule = self.get(schedule_id)
        if schedule['status'] == 'RUNNING' and not enabled:
            # Allow pausing future recurrence while keeping current status accurate.
            return self.update(schedule_id, enabled=False, next_run_at=None, updated_at=current_ts)
        if not enabled:
            next_status = 'COMPLETED' if schedule['status'] == 'COMPLETED' else 'PAUSED'
            return self.update(schedule_id, enabled=False, status=next_status, next_run_at=None, updated_at=current_ts)
        next_run = compute_next_run_at(
            recurrence=schedule['recurrence'],
            run_at=schedule['run_at'],
            time_of_day=schedule['time_of_day'],
            days_of_week=schedule['days_of_week'],
            now=current_ts,
        )
        if schedule['recurrence'] == 'once' and next_run is None:
            raise ValueError('Choose a future date and time before resuming this one-time schedule.')
        return self.update(
            schedule_id,
            enabled=True,
            status='SCHEDULED',
            next_run_at=next_run,
            last_error='',
            updated_at=current_ts,
        )

    def delete(self, schedule_id: str) -> bool:
        with self._db() as conn:
            cursor = conn.execute('DELETE FROM schedules WHERE id=?', (schedule_id,))
            if cursor.rowcount == 0:
                raise FileNotFoundError('Schedule not found.')
            conn.execute('DELETE FROM schedule_runs WHERE schedule_id=?', (schedule_id,))
            return True

    def record_run(
        self,
        schedule_id: str,
        *,
        trigger_source: str,
        group_id: str | None,
        status: str,
        message: str = '',
        triggered_at: float | None = None,
    ) -> dict[str, Any]:
        run_id = str(uuid.uuid4())
        ts = float(time.time() if triggered_at is None else triggered_at)
        with self._db() as conn:
            conn.execute(
                '''
                INSERT INTO schedule_runs(id, schedule_id, triggered_at, trigger_source, group_id, status, message)
                VALUES(?, ?, ?, ?, ?, ?, ?)
                ''',
                (run_id, schedule_id, ts, trigger_source, group_id, status, str(message or '')[:400]),
            )
            conn.execute(
                '''
                DELETE FROM schedule_runs WHERE id IN (
                    SELECT id FROM schedule_runs
                    WHERE schedule_id=?
                    ORDER BY triggered_at DESC LIMIT -1 OFFSET 50
                )
                ''',
                (schedule_id,),
            )
            row = conn.execute('SELECT * FROM schedule_runs WHERE id=?', (run_id,)).fetchone()
            return self._serialize_run(row)

    def list_runs(self, schedule_id: str, limit: int = 20) -> list[dict[str, Any]]:
        with self._db() as conn:
            rows = conn.execute(
                'SELECT * FROM schedule_runs WHERE schedule_id=? ORDER BY triggered_at DESC LIMIT ?',
                (schedule_id, limit),
            ).fetchall()
            return [self._serialize_run(row) for row in rows]
