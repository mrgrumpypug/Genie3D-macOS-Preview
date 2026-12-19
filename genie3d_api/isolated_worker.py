"""Run a heavy model function in a disposable child process.

Why: every model in Genie3D used to load inside the long-lived API process.
CPython, PyTorch's CPU allocator, CUDA host buffers and mmap'd weights are not
reliably returned to Windows after ``del model; gc.collect(); empty_cache()``,
so each job left gigabytes committed. ``EmptyWorkingSet`` only pages that
memory out. A child process that exits is the one release the OS guarantees.

Protocol: the child prints ordinary log lines plus tagged JSON control lines
(``PROTOCOL_PREFIX + json``) for progress, result and error. Only targets in
``ALLOWED_TARGETS`` may be executed.
"""
from __future__ import annotations

import importlib
import gc
import json
import os
import subprocess
import sys
import threading
import time
import traceback
from pathlib import Path
from typing import Callable

from genie3d_api.error_formatter import ReconstructionQualityError, ReconstructionResourceError, ReconstructionWorkerCrash

PROTOCOL_PREFIX = "@@G3D@@"
ALLOWED_TARGETS = {
    "genie3d_api.surfaces.reconstruction:rebuild",
    "genie3d_api.materials.reconstruction_worker:prepare_reference",
    "genie3d_api.materials.reconstruction_worker:estimate",
    "genie3d_api.materials.reconstruction_worker:paint_proposal",
    "genie3d_api.materials.reconstruction_worker:region_mask",
    "genie3d_api.da3_reconstruction:reconstruct_to_mesh",
    "genie3d_api.fusion_pipeline:extract_da3_evidence_isolated",
    "genie3d_api.fusion_pipeline:generate_hunyuan_prior_isolated",
    "genie3d_api.fusion_pipeline:run_hybrid_reconstruction",
    "genie3d_api.fusion_25:run_engine",
    "genie3d_api.fusion_texture:paint_fallback_isolated",
    "genie3d_api.fusion_alternative:match_pairs",
    "genie3d_api.fusion_alternative:solve_cameras",
    "genie3d_api.fusion_alternative:estimate_depth",
    "genie3d_api.fusion_cadfit:fit_mesh",
    "genie3d_api.fusion_cached:refuse_saved",
    "genie3d_api.fusion_patch_cells:cut_cells",
    "genie3d_api.fusion_automatic:assemble_from_spec",
    "genie3d_api.fusion_automatic:rejoin_from_spec",
    "genie3d_api.isolated_worker:_selftest_target",
    "genie3d_api.materials.uv_worker:unwrap",
    "genie3d_api.materials.learned_worker:infer_reference",
    "genie3d_api.batch_worker:run_item",
}
ROOT = Path(__file__).resolve().parents[1]


class IsolatedJobCancelled(RuntimeError):
    pass


def _wait_for_memory(log, check_cancel, timeout_s=10.0):
    """Compatibility hook: collect released references and log, never wait on RAM."""
    import psutil
    gc.collect()
    check_cancel()
    available = psutil.virtual_memory().available
    log(f"Host RAM telemetry: {available / 1024**3:.2f} GiB available; OS paging manages allocations.")


def _emit(kind: str, payload) -> None:
    sys.stdout.write(PROTOCOL_PREFIX + json.dumps({"kind": kind, "payload": payload}) + "\n")
    sys.stdout.flush()


def _selftest_target(*, size_mb: int = 1, fail: str = "", log=None, progress=None, check_cancel=None, **_):
    """Used by tests: allocates memory, reports progress, optionally fails."""
    block = bytearray(size_mb * 1024 * 1024)
    log("allocated")
    progress(0.5)
    log(f"worker_pid={os.getpid()}")
    if fail == "nested":
        return run_isolated("genie3d_api.isolated_worker:_selftest_target", kwargs={"fail": "hang"}, log=log)
    if fail == "nested_crash":
        def nested_log(message):
            log(message)
            if message.startswith("worker_pid="):
                os._exit(17)
        return run_isolated("genie3d_api.isolated_worker:_selftest_target", kwargs={"fail": "hang"}, log=nested_log)
    if fail == "quality":
        from genie3d_api.error_formatter import ReconstructionQualityError
        raise ReconstructionQualityError("selftest quality failure")
    if fail == "resource":
        raise ReconstructionResourceError("selftest memory failure")
    if fail == "native":
        raise ReconstructionWorkerCrash("selftest native crash")
    if fail == "native_exit":
        os._exit(-1073741819)  # Windows 0xC0000005, no Python error protocol.
    if fail == "crash":
        raise RuntimeError("selftest crash")
    if fail == "hang":
        while True:
            check_cancel()
            time.sleep(0.05)
    if fail == 'environment':
        return {'cuda_visible_devices': os.environ.get('CUDA_VISIBLE_DEVICES')}
    return {"bytes": len(block)}


def _watch_parent(parent_pid: int, created: float | None = None) -> None:
    """Exit after the owning parent disappears, including PID reuse."""
    try:
        import psutil
    except Exception:
        return
    while True:
        try:
            parent = psutil.Process(parent_pid)
            alive = created is None or abs(parent.create_time()-created) < .001
        except psutil.NoSuchProcess:
            alive = False
        if not alive:
            os._exit(3)
        time.sleep(1.0)


def _child_main(spec_path: str) -> int:
    spec = json.loads(Path(spec_path).read_text(encoding="utf-8"))
    target = spec["target"]
    if target not in ALLOWED_TARGETS:
        _emit("error", {"type": "RuntimeError", "message": f"Target not allowed: {target}"})
        return 2
    threading.Thread(target=_watch_parent, args=(int(spec["parent_pid"]), spec.get("parent_created")), daemon=True).start()
    module_name, func_name = target.split(":")
    try:
        if target in ('genie3d_api.fusion_pipeline:generate_hunyuan_prior_isolated', 'genie3d_api.batch_worker:run_item'):
            import torch
            torch.set_num_threads(int(os.environ.get('GENIE_WORKER_CPU_THREADS', '2')))
            torch.set_num_interop_threads(1)
        func = getattr(importlib.import_module(module_name), func_name)
        result = func(
            *spec.get("args", []),
            **spec.get("kwargs", {}),
            log=lambda message: (sys.stdout.write(str(message).rstrip() + "\n"), sys.stdout.flush()),
            progress=lambda value: _emit("progress", float(value)),
            check_cancel=lambda *_a: None,  # parent cancels by terminating the child
        )
        _emit("result", result)
        return 0
    except BaseException as exc:  # report everything, including KeyboardInterrupt
        from genie3d_api.error_formatter import ReconstructionQualityError
        _emit("error", {
            "type": "native" if isinstance(exc, ReconstructionWorkerCrash) else "resource" if isinstance(exc, (ReconstructionResourceError, MemoryError)) or type(exc).__name__ == 'OutOfMemoryError' else "quality" if isinstance(exc, ReconstructionQualityError) else type(exc).__name__,
            "message": str(exc),
            "trace": traceback.format_exc()[-4000:],
        })
        return 1


def run_isolated(
    target: str,
    *,
    args: list | None = None,
    kwargs: dict | None = None,
    log: Callable[[str], None] = lambda _m: None,
    progress: Callable[[float], None] = lambda _v: None,
    check_cancel: Callable[[], None] = lambda: None,
    work_dir: str | os.PathLike | None = None,
    timeout_s: float | None = None,
    python_executable: str | None = None,
    cpu_threads: int | None = None,
    cuda_device: str | None = None,
):
    """Execute ``target`` in a fresh Python process and return its JSON result.

    Raises ``ReconstructionQualityError`` for typed quality failures, the
    cancellation error raised by ``check_cancel`` when the caller cancels, and
    ``RuntimeError`` otherwise. The child is always terminated on exit.
    """
    if target not in ALLOWED_TARGETS:
        raise ValueError(f"Target not allowed: {target}")
    if target.startswith("genie3d_api.fusion_"):
        _wait_for_memory(log, check_cancel)
    work = Path(work_dir or (ROOT / "output" / "isolated_jobs"))
    work.mkdir(parents=True, exist_ok=True)
    import psutil
    spec_path = work / f"spec-{os.getpid()}-{time.time_ns()}.json"
    spec_path.write_text(json.dumps({
        "target": target, "args": args or [], "kwargs": kwargs or {}, "parent_pid": os.getpid(),
        "parent_created": psutil.Process().create_time(),
    }), encoding="utf-8")

    env = dict(os.environ)
    if target.startswith('genie3d_api.materials.'):
        # UV work is CPU-only; bound fresh-child library pools before imports.
        for variable in ('OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS'):
            env[variable] = '2'
        env['CUBLAS_WORKSPACE_CONFIG'] = ':4096:8'
        env['HF_HUB_OFFLINE'] = '1'
        env['TRANSFORMERS_OFFLINE'] = '1'
        env['TOKENIZERS_PARALLELISM'] = 'false'
    if cuda_device is not None:
        # Must be set before the child imports torch. It sees its assigned GPU
        # as cuda:0, preserving existing model adapters' device conventions.
        env['CUDA_VISIBLE_DEVICES'] = str(cuda_device)
    if target == 'genie3d_api.batch_worker:run_item':
        env['GENIE_WORKER_CPU_THREADS'] = str(max(1, min(int(cpu_threads or 2), 2)))
        for variable in ('OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS'):
            env[variable] = str(max(1, min(int(cpu_threads or 2), 2)))
    if target == 'genie3d_api.fusion_pipeline:generate_hunyuan_prior_isolated':
        # Bound CPU pools before NumPy/PyTorch imports in this disposable child.
        # The retry uses one thread; GPU quality settings and weights stay exact.
        threads = max(1, min(int(cpu_threads or 2), 2))
        for variable in ('OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS'):
            env[variable] = str(threads)
        env['GENIE_WORKER_CPU_THREADS'] = str(threads)
    env['PYTHONFAULTHANDLER'] = '1'
    if target in ("genie3d_api.fusion_patch_cells:cut_cells", "genie3d_api.fusion_automatic:assemble_from_spec", "genie3d_api.fusion_automatic:rejoin_from_spec"):
        # This CPU geometry runtime loads separate NumPy/SciPy BLAS pools.
        # On this laptop their default pools commit >1 GiB before mesh work.
        # Set before imports in the fresh child; do not alter model workers
        # or the parent's environment. Geometry/extraction settings are unchanged.
        env["OPENBLAS_NUM_THREADS"] = "2"
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONPATH"] = str(ROOT) + os.pathsep + env.get("PYTHONPATH", "")
    venv_python = ROOT / "venv" / "Scripts" / "python.exe"
    python_exe = python_executable or (str(venv_python) if venv_python.is_file() else sys.executable)
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    proc = subprocess.Popen(
        [python_exe, "-X", "faulthandler", "-m", "genie3d_api.isolated_worker", str(spec_path)],
        cwd=str(ROOT), env=env, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        encoding="utf-8", errors="replace", bufsize=1, creationflags=creationflags,
    )
    outcome: dict = {}
    diagnostic_path = spec_path.with_suffix('.worker.log')

    def _reader():
        assert proc.stdout is not None
        for line in proc.stdout:
            line = line.rstrip("\r\n")
            # Local-only native stacks survive child death and UI log truncation.
            try:
                with diagnostic_path.open('a', encoding='utf-8') as diagnostic:
                    diagnostic.write(line + '\n')
            except OSError:
                pass  # Diagnostic failure must not strand a live child.
            if line.startswith(PROTOCOL_PREFIX):
                try:
                    message = json.loads(line[len(PROTOCOL_PREFIX):])
                except json.JSONDecodeError:
                    continue
                if message["kind"] == "progress":
                    progress(message["payload"])
                else:
                    outcome[message["kind"]] = message["payload"]
            elif line.strip():
                try:
                    log(line)
                except Exception:
                    try:
                        log(line.encode("ascii", "replace").decode("ascii"))
                    except Exception:
                        pass

    reader = threading.Thread(target=_reader, daemon=True, name="isolated-job-reader")
    reader.start()
    started = time.monotonic()
    descendants = {}
    from genie3d_api.worker_pressure import MemoryPressure, available_commit
    from genie3d_api.worker_job import WorkerJob
    pressure = MemoryPressure()
    job = None
    try:
        job = WorkerJob()
        job.assign(proc)
        while proc.poll() is None:
            if target.startswith('genie3d_api.fusion_') or target == 'genie3d_api.batch_worker:run_item':
                pressure.check(psutil.virtual_memory().available, available_commit(), log)
            try:
                descendants.update({child.pid: child for child in psutil.Process(proc.pid).children(recursive=True)})
            except psutil.NoSuchProcess:
                pass
            except OSError as error:
                if getattr(error, 'winerror', None) != 1455:
                    raise
                raise ReconstructionResourceError('Windows ran out of committed memory (paging-file limit). Completed stages are preserved.') from error
            check_cancel()  # raises in the caller's own cancellation type
            if timeout_s is not None and time.monotonic() - started > timeout_s:
                raise RuntimeError("Isolated model job timed out.")
            time.sleep(0.2)
        reader.join(timeout=5)
    finally:
        # Kernel job ownership includes children born between enumeration polls.
        # Terminate the entire owned job before waiting, including hard crashes.
        if job is not None:
            try:
                job.terminate()
            except OSError:
                pass  # Closing is also kill-on-close; retain psutil fallback below.
            finally:
                job.close()
        if proc.poll() is None:
            # Kill owned descendants before the parent; otherwise a nested model
            # can outlive cancellation and keep the GPU while a new job starts.
            try:
                descendants.update({child.pid: child for child in psutil.Process(proc.pid).children(recursive=True)})
            except (psutil.Error, OSError):
                pass
        # Also reap known descendants after a hard parent crash. Process objects
        # guard against PID reuse; parent watchers handle children born between polls.
        for child in reversed(list(descendants.values())):
            try:
                child.kill()
            except (psutil.Error, OSError):
                pass
        if proc.poll() is None:
            proc.kill()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass
        try:
            psutil.wait_procs(list(descendants.values()), timeout=10)
        except (psutil.Error, OSError):
            pass
        reader.join(timeout=5)
        if proc.stdout:
            try:
                proc.stdout.close()
            except OSError:
                pass
        try:
            spec_path.unlink()
        except OSError:
            pass
        active_error = sys.exc_info()[1]
        if isinstance(active_error, ReconstructionResourceError):
            alive = [child for child in descendants.values() if child.is_running()]
            if proc.poll() is None or alive:
                cleanup = "Worker cleanup is incomplete; another stage must not start."
            else:
                cleanup = (f"Reconstruction workers stopped; {psutil.virtual_memory().available / 1024**3:.2f} "
                           "GiB system RAM available after cleanup.")
            active_error.args = (f"{active_error} {cleanup}",)
            log(cleanup)

    if "result" in outcome:
        if proc.returncode != 0:
            raise RuntimeError(f"Model worker failed after reporting a result (code {proc.returncode}).")
        return outcome["result"]
    error = outcome.get("error")
    if error and error.get("type") == "resource":
        raise ReconstructionResourceError(error["message"])
    if error and error.get("type") == "quality":
        from genie3d_api.error_formatter import ReconstructionQualityError
        raise ReconstructionQualityError(error["message"])
    if error and error.get('type') == 'native':
        raise ReconstructionWorkerCrash(error['message'])
    if error:
        raise RuntimeError(f"{error.get('type')}: {error.get('message')}")
    code = (proc.returncode or 0) & 0xffffffff
    if code == 0xC0000005:
        raise ReconstructionWorkerCrash(
            'The model worker crashed with a native Windows access violation (0xC0000005). '
            f'Diagnostic log: {diagnostic_path.name}')
    raise RuntimeError(f"Model worker exited unexpectedly (code {proc.returncode}).")


def run_hunyuan_candidate(*, log=lambda _m: None, check_cancel=lambda: None, **kwargs):
    """Retry only a native candidate crash, once, after run_isolated reaps its tree."""
    target = 'genie3d_api.fusion_pipeline:generate_hunyuan_prior_isolated'
    try:
        return run_isolated(target, log=log, check_cancel=check_cancel, **kwargs)
    except ReconstructionWorkerCrash:
        check_cancel()
        log('Hunyuan worker crashed. Completed candidates remain saved; retrying this '
            'candidate once in a fresh worker with one CPU thread and unchanged quality settings.')
    return run_isolated(target, log=log, check_cancel=check_cancel, cpu_threads=1, **kwargs)


if __name__ == "__main__":
    sys.exit(_child_main(sys.argv[1]))
