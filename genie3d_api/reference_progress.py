"""Request-scoped reference milestones; no prompts, images or tensors retained.

Stage weights estimate overall work, not remaining wall time. Denoising advances
only on completed steps; loading/decoding/cleanup never creep on a timer.
ContextVars propagate through asyncio.to_thread without changing legacy callers.
"""
from contextlib import contextmanager
from contextvars import ContextVar
from threading import Lock
from time import monotonic

_current = ContextVar("reference_progress", default=None)
_lock = Lock()
_records = {}
_stages = {
    "starting": (0, "Starting"),
    "preparing": (5, "Preparing model"),
    "generating": (25, "Generating image"),
    "decoding": (85, "Decoding image"),
    "releasing": (90, "Finishing generation"),
    "background": (94, "Preparing reference"),
    "transferring": (98, "Sending image"),
    "ready": (99, "Opening image"),
}


def _prune():
    now = monotonic()
    for key, value in list(_records.items()):
        if value["done"] and now - value["updated"] > 600:
            del _records[key]
    while len(_records) >= 64:
        oldest = next((key for key, value in _records.items() if value["done"]), None)
        if oldest is None:
            raise ValueError("Too many active reference requests")
        del _records[oldest]


@contextmanager
def track(request_id):
    if request_id is None:
        yield
        return
    with _lock:
        _prune()
        if request_id in _records:
            raise ValueError("Reference request ID already used")
        _records[request_id] = dict(percent=0, stage="Starting", done=False,
                                    estimated=True, updated=monotonic())
    token = _current.set(request_id)
    try:
        yield
    except BaseException:
        with _lock:
            _records[request_id].update(stage="Generation interrupted", done=True, updated=monotonic())
        raise
    finally:
        _current.reset(token)


def report(stage, step=None, total=None):
    request_id = _current.get()
    if request_id is None:
        return
    percent, label = _stages[stage]
    if stage == "generating" and step is not None and total and total > 0:
        completed = min(total, max(0, step))
        percent += int(60 * completed / total)
        label = f"Generating image · {completed}/{total} steps"
    with _lock:
        record = _records[request_id]
        # A backend retry may repeat stages, but the visible overall estimate
        # must not jump backwards. The stage label still describes current work.
        record.update(percent=max(record["percent"], percent), stage=label,
                      done=stage == "ready", updated=monotonic())


def snapshot(request_id):
    with _lock:
        record = _records.get(request_id)
        if record is None or (record["done"] and monotonic() - record["updated"] > 600):
            return None
        return {key: value for key, value in record.items() if key != "updated"}
