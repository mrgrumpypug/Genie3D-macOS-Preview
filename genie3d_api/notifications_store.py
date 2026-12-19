"""Durable SQLite-backed notification store and in-process pub/sub hub."""
from __future__ import annotations

import json
import queue
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any

CATEGORIES = ('generation', 'batch', 'schedule', 'model', 'system')
SEVERITIES = ('info', 'success', 'warning', 'error')
ACTION_KINDS = ('none', 'open_batch', 'open_project', 'open_schedule')


def default_notifications_db() -> Path:
    return Path.home() / 'Documents' / 'Genie 3D' / '.app-state' / 'notifications.sqlite3'


class NotificationStore:
    """Thread-safe SQLite notification journal with bounded retention and live pub/sub."""

    def __init__(self, db_path: Path | None = None, *, max_items: int = 250):
        self.db_path = Path(db_path) if db_path is not None else default_notifications_db()
        self.max_items = max(1, int(max_items))
        self._lock = threading.RLock()
        self._closed = threading.Event()
        self._subscribers: dict[int, queue.Queue] = {}
        self._sub_seq = 0
        self._initialized = False

    def is_closed(self) -> bool:
        return self._closed.is_set()

    def _ensure_schema(self) -> None:
        if self._initialized:
            return
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.db_path, timeout=30)
        try:
            conn.execute('PRAGMA journal_mode=WAL')
            conn.executescript(
                '''
                CREATE TABLE IF NOT EXISTS notifications (
                    id TEXT PRIMARY KEY,
                    created_at REAL NOT NULL,
                    category TEXT NOT NULL,
                    severity TEXT NOT NULL,
                    title TEXT NOT NULL,
                    message TEXT NOT NULL DEFAULT '',
                    read INTEGER NOT NULL DEFAULT 0,
                    read_at REAL,
                    dedupe_key TEXT,
                    action_kind TEXT NOT NULL DEFAULT 'none',
                    action_target TEXT NOT NULL DEFAULT '',
                    metadata_json TEXT NOT NULL DEFAULT '{}'
                );
                CREATE INDEX IF NOT EXISTS idx_notifications_created
                    ON notifications(created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_notifications_read
                    ON notifications(read, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_notifications_dedupe
                    ON notifications(dedupe_key, created_at DESC);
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
            metadata = json.loads(row['metadata_json'] or '{}')
            if not isinstance(metadata, dict):
                metadata = {}
        except (ValueError, TypeError):
            metadata = {}
        return {
            'id': row['id'],
            'created_at': float(row['created_at']),
            'category': row['category'],
            'severity': row['severity'],
            'title': row['title'],
            'message': row['message'],
            'read': bool(row['read']),
            'read_at': float(row['read_at']) if row['read_at'] is not None else None,
            'action_kind': row['action_kind'],
            'action_target': row['action_target'],
            'metadata': metadata,
        }

    def _unread_count_locked(self, conn: sqlite3.Connection) -> int:
        row = conn.execute('SELECT COUNT(*) FROM notifications WHERE read=0').fetchone()
        return int(row[0]) if row else 0

    def _publish(self, event: dict[str, Any]) -> None:
        with self._lock:
            subscribers = list(self._subscribers.values())
        for sub_queue in subscribers:
            try:
                sub_queue.put_nowait(event)
            except queue.Full:
                try:
                    sub_queue.get_nowait()
                except queue.Empty:
                    pass
                try:
                    sub_queue.put_nowait(event)
                except queue.Full:
                    pass

    def subscribe(self) -> tuple[int, queue.Queue]:
        with self._lock:
            self._sub_seq += 1
            sub_id = self._sub_seq
            sub_queue: queue.Queue = queue.Queue(maxsize=64)
            self._subscribers[sub_id] = sub_queue
            return sub_id, sub_queue

    def unsubscribe(self, sub_id: int) -> None:
        with self._lock:
            self._subscribers.pop(sub_id, None)

    def close(self) -> None:
        self._closed.set()
        with self._lock:
            subscribers = list(self._subscribers.values())
        for sub_queue in subscribers:
            try:
                sub_queue.put_nowait(None)
            except queue.Full:
                try:
                    sub_queue.get_nowait()
                except queue.Empty:
                    pass
                try:
                    sub_queue.put_nowait(None)
                except queue.Full:
                    pass

    def unread_count(self) -> int:
        with self._db() as conn:
            return self._unread_count_locked(conn)

    def create(
        self,
        *,
        title: str,
        message: str = '',
        category: str = 'system',
        severity: str = 'info',
        action_kind: str = 'none',
        action_target: str = '',
        dedupe_key: str | None = None,
        dedupe_window_sec: float = 30.0,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        clean_title = str(title or '').strip()[:160]
        if not clean_title:
            raise ValueError('Notification title is required.')
        clean_message = str(message or '').strip()[:600]
        clean_category = category if category in CATEGORIES else 'system'
        clean_severity = severity if severity in SEVERITIES else 'info'
        clean_action_kind = action_kind if action_kind in ACTION_KINDS else 'none'
        clean_action_target = str(action_target or '').strip()[:512]
        clean_dedupe = str(dedupe_key).strip()[:160] if dedupe_key else None
        meta_json = json.dumps(metadata if isinstance(metadata, dict) else {}, ensure_ascii=False)
        now = time.time()

        with self._db() as conn:
            item_id: str | None = None
            if clean_dedupe and dedupe_window_sec > 0:
                existing = conn.execute(
                    '''
                    SELECT id FROM notifications
                    WHERE dedupe_key=? AND read=0 AND created_at >= ?
                    ORDER BY created_at DESC LIMIT 1
                    ''',
                    (clean_dedupe, now - float(dedupe_window_sec)),
                ).fetchone()
                if existing is not None:
                    item_id = existing['id']
                    conn.execute(
                        '''
                        UPDATE notifications
                        SET created_at=?, category=?, severity=?, title=?, message=?,
                            action_kind=?, action_target=?, metadata_json=?
                        WHERE id=?
                        ''',
                        (
                            now,
                            clean_category,
                            clean_severity,
                            clean_title,
                            clean_message,
                            clean_action_kind,
                            clean_action_target,
                            meta_json,
                            item_id,
                        ),
                    )
            if item_id is None:
                item_id = str(uuid.uuid4())
                conn.execute(
                    '''
                    INSERT INTO notifications(
                        id, created_at, category, severity, title, message,
                        read, read_at, dedupe_key, action_kind, action_target, metadata_json
                    ) VALUES(?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?)
                    ''',
                    (
                        item_id,
                        now,
                        clean_category,
                        clean_severity,
                        clean_title,
                        clean_message,
                        clean_dedupe,
                        clean_action_kind,
                        clean_action_target,
                        meta_json,
                    ),
                )
                conn.execute(
                    '''
                    DELETE FROM notifications WHERE id IN (
                        SELECT id FROM notifications ORDER BY created_at DESC LIMIT -1 OFFSET ?
                    )
                    ''',
                    (self.max_items,),
                )
            row = conn.execute('SELECT * FROM notifications WHERE id=?', (item_id,)).fetchone()
            item = self._serialize(row)
            count = self._unread_count_locked(conn)

        self._publish({'type': 'notification', 'item': item, 'unread_count': count})
        return item

    def list(
        self,
        *,
        limit: int = 50,
        offset: int = 0,
        unread_only: bool = False,
        category: str | None = None,
    ) -> dict[str, Any]:
        clauses: list[str] = []
        params: list[Any] = []
        if unread_only:
            clauses.append('read=0')
        if category:
            if category not in CATEGORIES:
                raise ValueError('Unsupported notification category.')
            clauses.append('category=?')
            params.append(category)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ''
        with self._db() as conn:
            total_row = conn.execute(f'SELECT COUNT(*) FROM notifications {where}', params).fetchone()
            rows = conn.execute(
                f'SELECT * FROM notifications {where} ORDER BY created_at DESC LIMIT ? OFFSET ?',
                [*params, limit, offset],
            ).fetchall()
            count = self._unread_count_locked(conn)
        return {
            'items': [self._serialize(row) for row in rows],
            'total': int(total_row[0]) if total_row else 0,
            'unread_count': count,
        }

    def mark_read(self, notification_id: str) -> dict[str, Any]:
        now = time.time()
        with self._db() as conn:
            existing = conn.execute('SELECT * FROM notifications WHERE id=?', (notification_id,)).fetchone()
            if existing is None:
                raise FileNotFoundError('Notification not found.')
            if not existing['read']:
                conn.execute('UPDATE notifications SET read=1, read_at=? WHERE id=?', (now, notification_id))
            row = conn.execute('SELECT * FROM notifications WHERE id=?', (notification_id,)).fetchone()
            item = self._serialize(row)
            count = self._unread_count_locked(conn)
        self._publish({'type': 'updated', 'item': item, 'unread_count': count})
        return item

    def mark_all_read(self) -> dict[str, Any]:
        now = time.time()
        with self._db() as conn:
            cursor = conn.execute('UPDATE notifications SET read=1, read_at=? WHERE read=0', (now,))
            updated = int(cursor.rowcount or 0)
        self._publish({'type': 'updated', 'unread_count': 0})
        return {'updated': updated, 'unread_count': 0}

    def delete(self, notification_id: str) -> dict[str, Any]:
        with self._db() as conn:
            cursor = conn.execute('DELETE FROM notifications WHERE id=?', (notification_id,))
            if cursor.rowcount == 0:
                raise FileNotFoundError('Notification not found.')
            count = self._unread_count_locked(conn)
        self._publish({'type': 'deleted', 'id': notification_id, 'unread_count': count})
        return {'deleted': True, 'unread_count': count}

    def clear(self, *, read_only: bool = False) -> dict[str, Any]:
        with self._db() as conn:
            if read_only:
                cursor = conn.execute('DELETE FROM notifications WHERE read=1')
            else:
                cursor = conn.execute('DELETE FROM notifications')
            deleted = int(cursor.rowcount or 0)
            count = self._unread_count_locked(conn)
        self._publish({'type': 'cleared', 'unread_count': count})
        return {'deleted': deleted, 'unread_count': count}


_store: NotificationStore | None = None
_store_lock = threading.Lock()


def get_notification_store() -> NotificationStore:
    global _store
    with _store_lock:
        if _store is None or _store.is_closed():
            _store = NotificationStore()
        return _store


def emit_notification(**kwargs: Any) -> dict[str, Any] | None:
    """Fire-and-forget notification helper for background workers."""
    try:
        return get_notification_store().create(**kwargs)
    except Exception:
        return None
