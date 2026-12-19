"""Portable folder groups with atomic metadata and a bounded SQLite item journal."""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import time
import uuid
import zipfile
from contextlib import contextmanager
from pathlib import Path

GROUP_FILE = 'group.genie3d-group.json'
FORMAT = 'Genie3D Group Project'
_GENERIC_GROUP_NAMES = {'', 'batch project', 'untitled', 'untitled project', 'untitled group', 'batch'}


def is_generic_group_name(name: str | None) -> bool:
    return (name or '').strip().casefold() in _GENERIC_GROUP_NAMES


def derive_group_name_from_text(text: str | None, *, max_len: int = 48, fallback: str = 'Batch project') -> str:
    """Derive a concise, Windows-safe folder name from a prompt or filename stem."""
    raw = (text or '').strip()
    if not raw:
        return fallback
    # Take the base subject before variation separators or clause breaks.
    import re
    head = re.split(r'\s*(?:—|–|--|\|)\s*|(?:\.\s+|,\s+|\r?\n)', raw, maxsplit=1)[0].strip()
    candidate = head or raw
    candidate = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', ' ', candidate)
    if ' ' not in candidate and '_' in candidate:
        candidate = candidate.replace('_', ' ')
    candidate = re.sub(r'\s+', ' ', candidate).strip(' .,-_•·')
    if not candidate:
        return fallback
    if len(candidate) > max_len:
        cut = candidate[:max_len].rsplit(' ', 1)[0].strip(' .,-_•·')
        candidate = cut if len(cut) >= 8 else candidate[:max_len].strip(' .,-_•·')
    if candidate and candidate[0].islower() and candidate.islower():
        candidate = candidate[0].upper() + candidate[1:]
    try:
        from genie3d_api.project_library import clean_name
        return clean_name(candidate)
    except ValueError:
        return fallback


def derive_group_name_from_items(items: list[dict], *, fallback: str = 'Batch project') -> str:
    """Derive a readable group folder name from stored item prompts or names."""
    for entry in items:
        source_text = entry.get('prompt') or entry.get('name') or ''
        derived = derive_group_name_from_text(source_text, fallback='')
        if derived and not is_generic_group_name(derived):
            return derived
    return fallback


class GroupLease:
    """OS-owned single writer lease; process death releases it automatically."""
    def __init__(self, folder: Path):
        self.stream = (folder / '.scheduler.lock').open('a+b')
        if self.stream.seek(0, os.SEEK_END) == 0:
            self.stream.write(b'\0')
            self.stream.flush()
        self.stream.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(self.stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            self.stream.close()
            self.stream = None
            raise ValueError('Another backend owns this group. Wait for its workers to stop before resuming.') from error

    def close(self):
        if self.stream is None:
            return
        try:
            self.stream.seek(0)
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(self.stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.stream.fileno(), fcntl.LOCK_UN)
        finally:
            self.stream.close()
            self.stream = None


def atomic_json(path: Path, value: dict) -> None:
    temporary = path.with_name(f'.{path.name}-{uuid.uuid4().hex}.tmp')
    try:
        with temporary.open('w', encoding='utf-8') as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def file_hash(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def group_metadata(path: Path) -> dict:
    if path.name != GROUP_FILE or path.is_symlink() or path.stat().st_size > 1024 * 1024:
        raise ValueError('Invalid group project.')
    value = json.loads(path.read_text(encoding='utf-8'))
    if value.get('format') != FORMAT or value.get('version') != 1:
        raise ValueError('Unsupported group project format.')
    uuid.UUID(value['id'])
    return value


class BatchStore:
    def __init__(self, root: Path):
        self.root = Path(root)

    def folder(self, identity: str) -> Path:
        identity = str(uuid.UUID(identity))
        # ID-named directories avoid mutable names becoming queue identities.
        path = self.root / identity
        if path.is_symlink() or not (path / GROUP_FILE).is_file():
            raise FileNotFoundError('Group project not found.')
        return path

    @contextmanager
    def db(self, identity: str):
        connection = sqlite3.connect(self.folder(identity) / 'queue.sqlite3', timeout=30)
        connection.row_factory = sqlite3.Row
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def create(self, name: str, kind: str, settings: dict, mode: str, workers: int, override: bool, *, stop_after_concepts: bool = False) -> dict:
        from genie3d_api.project_library import clean_name
        name = clean_name(name)
        identity = str(uuid.uuid4())
        folder = self.root / identity
        folder.mkdir(parents=True)
        (folder / 'items').mkdir()
        value = dict(format=FORMAT, version=1, id=identity, name=name, input_kind=kind,
                     settings=settings, mode=mode, requested_workers=workers, manual_override=override,
                     stop_after_concepts=bool(stop_after_concepts),
                     created_at=time.time(), queue='queue.sqlite3')
        db = sqlite3.connect(folder / 'queue.sqlite3')
        try:
            db.executescript('''
                CREATE TABLE state (id INTEGER PRIMARY KEY CHECK(id=1), status TEXT NOT NULL,
                  message TEXT NOT NULL DEFAULT '', effective_workers INTEGER NOT NULL DEFAULT 1,
                  updated_at REAL NOT NULL);
                CREATE TABLE items (ordinal INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
                  name TEXT NOT NULL, kind TEXT NOT NULL, prompt TEXT, seed INTEGER NOT NULL,
                  source TEXT, status TEXT NOT NULL DEFAULT 'QUEUED', progress REAL NOT NULL DEFAULT 0,
                  stage TEXT NOT NULL DEFAULT '', error TEXT, attempt INTEGER NOT NULL DEFAULT 0,
                  result TEXT, updated_at REAL NOT NULL, phase TEXT NOT NULL DEFAULT 'full');
                CREATE INDEX item_status_order ON items(status, ordinal);
            ''')
            db.execute('INSERT INTO state(id,status,updated_at) VALUES(1,?,?)', ('DRAFT', time.time()))
            db.commit()
        finally:
            db.close()
        # Publish only a fully initialized collection. A crash before this
        # atomic rename cannot expose a header with a missing journal/schema.
        atomic_json(folder / GROUP_FILE, value)
        return self.summary(identity)

    @staticmethod
    def _ensure_phase_column(db) -> None:
        columns = {row[1] for row in db.execute('PRAGMA table_info(items)')}
        if 'phase' not in columns:
            db.execute("ALTER TABLE items ADD COLUMN phase TEXT NOT NULL DEFAULT 'full'")

    def update_metadata(self, identity: str, **updates) -> dict:
        meta = self.metadata(identity)
        meta.update(updates)
        atomic_json(self.folder(identity) / GROUP_FILE, meta)
        return meta

    def add(self, identity: str, *, name: str, kind: str, prompt: str | None = None,
            source: str | None = None, item_id: str | None = None, seed: int | None = None,
            phase: str = 'full') -> str:
        item_id = item_id or str(uuid.uuid4())
        with self.db(identity) as db:
            self._ensure_phase_column(db)
            if db.execute('SELECT status FROM state').fetchone()[0] != 'DRAFT':
                raise ValueError('Inputs can only be added before starting the batch.')
            cursor = db.execute('INSERT INTO items(id,name,kind,prompt,seed,source,updated_at,phase) VALUES(?,?,?,?,?,?,?,?)',
                       (item_id, name[:240], kind, prompt, seed or 0, source, time.time(), phase))
            if seed is None:
                db.execute('UPDATE items SET seed=? WHERE id=?', ((uuid.UUID(identity).int + cursor.lastrowid) % 2147483647, item_id))
        return item_id

    def metadata(self, identity: str) -> dict:
        meta = group_metadata(self.folder(identity) / GROUP_FILE)
        meta.setdefault('stop_after_concepts', False)
        return meta

    def add_prompts(self, identity: str, definitions, *, phase: str | None = None):
        if phase is None:
            phase = 'concepts' if self.metadata(identity).get('stop_after_concepts') else 'full'
        with self.db(identity) as db:
            self._ensure_phase_column(db)
            if db.execute('SELECT status FROM state').fetchone()[0] != 'DRAFT':
                raise ValueError('Inputs can only be added before starting the batch.')
            for prompt, count in definitions:
                for index in range(count):
                    item_id = str(uuid.uuid4())
                    name = prompt[:90] + (f' · {index + 1}' if count > 1 else '')
                    cursor = db.execute('INSERT INTO items(id,name,kind,prompt,seed,updated_at,phase) VALUES(?,?,?,?,?,?,?)',
                               (item_id, name, 'prompt', prompt, 0, time.time(), phase))
                    db.execute('UPDATE items SET seed=? WHERE id=?', ((uuid.UUID(identity).int + cursor.lastrowid) % 2147483647, item_id))

    def summary(self, identity: str) -> dict:
        meta = self.metadata(identity)
        folder = self.folder(identity)
        with self.db(identity) as db:
            state = dict(db.execute('SELECT * FROM state').fetchone())
            counts = dict(db.execute('SELECT status, COUNT(*) FROM items GROUP BY status').fetchall())
            total, progress = db.execute(
                "SELECT COUNT(*), COALESCE(SUM(CASE WHEN status IN ('SUCCEEDED','FAILED','CANCELLED','CONCEPT_READY') THEN 1 ELSE progress END),0) FROM items"
            ).fetchone()
        return {**meta, **state, 'id': meta['id'], 'counts': counts, 'total': total,
                'progress': progress / total if total else 0, 'directory': str(folder),
                'path': str(folder / GROUP_FILE)}

    def state(self, identity: str, status: str | None = None, message: str = '', workers: int | None = None):
        with self.db(identity) as db:
            db.execute('UPDATE state SET status=COALESCE(?,status), message=?, effective_workers=COALESCE(?,effective_workers), updated_at=? WHERE id=1',
                       (status, message, workers, time.time()))

    def page(self, identity: str, offset: int = 0, limit: int = 48) -> list[dict]:
        with self.db(identity) as db:
            return [self.serialize(row) for row in db.execute('SELECT * FROM items ORDER BY ordinal LIMIT ? OFFSET ?', (limit, offset))]

    @staticmethod
    def serialize(row) -> dict:
        item = dict(row)
        item['result'] = json.loads(item['result']) if item.get('result') else None
        item.setdefault('phase', 'full')
        return item

    def item(self, identity: str, item_id: str) -> dict:
        with self.db(identity) as db:
            row = db.execute('SELECT * FROM items WHERE id=?', (item_id,)).fetchone()
        if row is None:
            raise FileNotFoundError('Batch item not found.')
        return self.serialize(row)

    def update_item(self, identity: str, item_id: str, **values):
        allowed = {'status', 'progress', 'stage', 'error', 'attempt', 'result', 'phase'}
        if not values or not values.keys() <= allowed:
            raise ValueError('Invalid item update.')
        if 'result' in values:
            values['result'] = json.dumps(values['result']) if values['result'] is not None else None
        values['updated_at'] = time.time()
        with self.db(identity) as db:
            if 'phase' in values:
                self._ensure_phase_column(db)
            db.execute('UPDATE items SET ' + ','.join(f'{key}=?' for key in values) + ' WHERE id=?', (*values.values(), item_id))

    def next_queued_phase(self, identity: str) -> str:
        with self.db(identity) as db:
            row = db.execute("SELECT * FROM items WHERE status='QUEUED' ORDER BY ordinal LIMIT 1").fetchone()
            if row is None:
                return 'full'
            return dict(row).get('phase') or 'full'

    def queue_for_mesh(self, identity: str, item_ids: list[str] | None = None) -> list[str]:
        now = time.time()
        with self.db(identity) as db:
            self._ensure_phase_column(db)
            db.execute('BEGIN IMMEDIATE')
            if item_ids is not None:
                unique_ids = list(dict.fromkeys(str(i) for i in item_ids))
                if not unique_ids:
                    raise ValueError('Select at least one ready item for 3D generation.')
                placeholders = ','.join('?' for _ in unique_ids)
                rows = db.execute(f'SELECT id, kind, status, result FROM items WHERE id IN ({placeholders}) ORDER BY ordinal', unique_ids).fetchall()
                if len(rows) != len(unique_ids):
                    raise ValueError('One or more selected batch items were not found.')
                eligible = []
                for row in rows:
                    status = row['status']
                    if status == 'CONCEPT_READY':
                        eligible.append(row['id'])
                    elif row['kind'] == 'image' and status in ('QUEUED', 'FAILED', 'CANCELLED'):
                        eligible.append(row['id'])
                    elif row['kind'] == 'prompt' and status in ('FAILED', 'CANCELLED') and row['result']:
                        try:
                            prior = json.loads(row['result'])
                            if prior.get('concept'):
                                eligible.append(row['id'])
                        except (ValueError, TypeError):
                            pass
            else:
                rows = db.execute("SELECT id FROM items WHERE status='CONCEPT_READY' ORDER BY ordinal").fetchall()
                eligible = [row['id'] for row in rows]
            if not eligible:
                raise ValueError('No concept-ready items are available for 3D generation.')
            placeholders = ','.join('?' for _ in eligible)
            db.execute(
                f"UPDATE items SET status='QUEUED', phase='mesh', progress=0, stage='', error=NULL, updated_at=? WHERE id IN ({placeholders})",
                (now, *eligible),
            )
        return eligible

    def claim(self, identity: str) -> dict | None:
        with self.db(identity) as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute("SELECT * FROM items WHERE status='QUEUED' ORDER BY ordinal LIMIT 1").fetchone()
            if row is None:
                return None
            db.execute("UPDATE items SET status='RUNNING', progress=0, stage='Starting', error=NULL, attempt=attempt+1, updated_at=? WHERE id=?", (time.time(), row['id']))
            return self.serialize(db.execute('SELECT * FROM items WHERE id=?', (row['id'],)).fetchone())

    def recover(self, identity: str, *, retry_failed: bool = False):
        # Iterate the journal, not an in-memory mesh/image collection. A saved
        # Generated geometry must match; normal edits to a valid child archive
        # are preserved rather than mistaken for an incomplete generation.
        with self.db(identity) as db:
            self._ensure_phase_column(db)
            rows = db.execute("SELECT id,result FROM items WHERE status='SUCCEEDED'")
            for row in rows:
                try:
                    result = json.loads(row['result'])
                    root = self.folder(identity)
                    valid = file_hash(root / result['glb']) == result['glb_sha256']
                    project_hash = file_hash(root / result['project'])
                    if project_hash != result['project_sha256']:
                        # Child projects are editable. An intentional normal
                        # Save must not turn a completed item into regeneration.
                        with zipfile.ZipFile(root / result['project']) as archive:
                            manifest = json.loads(archive.read('manifest.json'))
                            valid = valid and manifest.get('format') == 'Genie3D Project' and archive.testzip() is None
                            archive.getinfo('project.json')
                        if valid:
                            result.update(project_sha256=project_hash, project_modified=True)
                            db.execute('UPDATE items SET result=? WHERE id=?', (json.dumps(result), row['id']))
                except (OSError, ValueError, TypeError, KeyError, zipfile.BadZipFile):
                    valid = False
                if not valid:
                    db.execute("UPDATE items SET status='QUEUED',progress=0,stage='',result=NULL,error='Saved artifacts missing or changed' WHERE id=?", (row['id'],))
            concept_rows = db.execute("SELECT id,result FROM items WHERE status='CONCEPT_READY'").fetchall()
            for row in concept_rows:
                try:
                    result = json.loads(row['result'])
                    root = self.folder(identity)
                    valid = file_hash(root / result['concept']) == result['concept_sha256']
                except (OSError, ValueError, TypeError, KeyError):
                    valid = False
                if not valid:
                    db.execute("UPDATE items SET status='QUEUED',phase='concepts',progress=0,stage='',result=NULL,error='Saved concept image missing or changed' WHERE id=?", (row['id'],))
            statuses = ('RUNNING', 'CANCELLED', 'FAILED') if retry_failed else ('RUNNING', 'CANCELLED')
            db.execute("UPDATE items SET status='QUEUED',progress=0,stage='',error=NULL WHERE status IN (" + ','.join('?' for _ in statuses) + ')', statuses)

    def list_groups(self, limit: int = 100) -> list[dict]:
        if not self.root.exists():
            return []
        groups = []
        for path in self.root.glob(f'*/{GROUP_FILE}'):
            try:
                groups.append(group_metadata(path))
            except (OSError, ValueError, KeyError):
                continue
        groups.sort(key=lambda g: g['created_at'], reverse=True)
        summaries = []
        for group in groups[:limit]:
            try:
                summaries.append(self.summary(group['id']))
            except (OSError, ValueError, sqlite3.Error):
                continue
        return summaries
