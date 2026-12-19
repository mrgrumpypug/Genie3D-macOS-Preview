"""Pinned local-only text inference. Each owned CPU process dies after its request."""
from __future__ import annotations

import hashlib
import json
import os
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

from .runtime_paths import DATA, WEIGHTS

MODEL_ID = 'qwen3-4b-instruct-2507-q4_k_m'
MODEL_FILE = 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf'
MODEL_REVISION = 'a06e946bb6b655725eafa393f4a9745d460374c9'
MODEL_SHA256 = '3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597'
MODEL_SIZE = 2497281120
MODEL_URL = f'https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/{MODEL_REVISION}/{MODEL_FILE}'
RUNTIME_VERSION = 'b12608'
RUNTIME_SHA256 = '7f83ea573f23eb3233ccea0ef4dbcb6eb84aec4b558034e39f08270989f4c3c6'
RUNTIME_URL = f'https://github.com/ggml-org/llama.cpp/releases/download/{RUNTIME_VERSION}/llama-{RUNTIME_VERSION}-bin-win-cpu-x64.zip'
_install_lock = threading.Lock()
_inference_lock = threading.Lock()


class PlannerCancelled(Exception):
    pass


def paths():
    return WEIGHTS / MODEL_ID / MODEL_FILE, DATA / 'runtimes' / 'prompt-planner' / RUNTIME_VERSION / 'llama-server.exe'


def status():
    model, executable = paths()
    ready = model.is_file() and model.stat().st_size == MODEL_SIZE and executable.is_file()
    return {'ready': ready, 'model': MODEL_ID, 'download_bytes': MODEL_SIZE,
            'message': 'Local planner is ready.' if ready else 'Download the local prompt planner to create variations.'}


def _check(cancel):
    if cancel.is_set():
        raise PlannerCancelled('Prompt planning cancelled.')


def _hash(path, cancel):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        while chunk := stream.read(8 * 1024 * 1024):
            _check(cancel)
            digest.update(chunk)
    return digest.hexdigest()


def _download(url, target, expected_hash, cancel, report):
    if target.is_file() and _hash(target, cancel) == expected_hash:
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_suffix(target.suffix + '.partial')
    offset = partial.stat().st_size if partial.exists() else 0
    headers = {'User-Agent': 'Genie3D-local-prompt-planner'}
    if offset:
        headers['Range'] = f'bytes={offset}-'
    request = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(request, timeout=30) as response:
        append = response.status == 206 and offset > 0
        with partial.open('ab' if append else 'wb') as output:
            while chunk := response.read(4 * 1024 * 1024):
                _check(cancel)
                output.write(chunk)
    if _hash(partial, cancel) != expected_hash:
        import uuid
        # Preserve a bad transfer for inspection, but do not resume its corrupt
        # bytes on the next setup attempt. Existing verified targets stay intact.
        os.replace(partial, partial.with_suffix(partial.suffix + f'.invalid-{uuid.uuid4().hex}'))
        raise ValueError('Local planner download failed its integrity check. Retry setup.')
    os.replace(partial, target)
    report(f'Installed {target.name}.')


def install(cancel=None, report=lambda _: None):
    cancel = cancel or threading.Event()
    if os.name != 'nt':
        raise ValueError('The bundled local prompt runtime currently supports Windows x64.')
    while not _install_lock.acquire(timeout=.2):
        _check(cancel)
    try:
        _check(cancel)
        model, executable = paths()
        archive = executable.parent.parent / f'llama-{RUNTIME_VERSION}-cpu.zip'
        report('Downloading the local CPU text runtime.')
        _download(RUNTIME_URL, archive, RUNTIME_SHA256, cancel, report)
        if not executable.is_file():
            executable.parent.mkdir(parents=True, exist_ok=True)
            with zipfile.ZipFile(archive) as package:
                for item in package.infolist():
                    _check(cancel)
                    destination = (executable.parent / item.filename).resolve()
                    if not destination.is_relative_to(executable.parent.resolve()):
                        raise ValueError('Invalid path in local runtime archive.')
                package.extractall(executable.parent)
            # Release archives place the executables at the archive root.
            if not executable.is_file():
                raise ValueError('The local text runtime executable is missing from its archive.')
        report('Downloading the local instruction model (2.5 GB).')
        _download(MODEL_URL, model, MODEL_SHA256, cancel, report)
        return status()
    finally:
        _install_lock.release()


def _read_json(url, *, body=None, timeout=2, token=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = f'Bearer {token}'
    request = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(), headers=headers)
    # Never route local prompts through system HTTP proxy configuration.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=timeout) as response:
        return json.load(response)


def complete(messages, schema, *, seed, cancel, log_path):
    """CPU-only ownership is separate from the GPU arbiter; no RAM admission floor.

    The process owns all text-model mappings and KV arrays. Waiting for its exit in
    finally releases them on success, cancellation, malformed output or failure.
    """
    while not _inference_lock.acquire(timeout=.2):
        _check(cancel)
    process = None
    job = None
    try:
        _check(cancel)
        if not status()['ready']:
            raise FileNotFoundError('Download the local prompt planner first.')
        import secrets
        model, executable = paths()
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        token = secrets.token_hex(24)
        command = [str(executable), '--model', str(model), '--host', '127.0.0.1', '--port', str(port),
                   '--api-key', token, '--ctx-size', '8192', '--parallel', '1', '--n-gpu-layers', '0',
                   '--threads', str(min(4, os.cpu_count() or 1)), '--jinja', '--no-webui']
        Path(log_path).parent.mkdir(parents=True, exist_ok=True)
        with Path(log_path).open('wb') as log:
            from .worker_job import WorkerJob
            job = WorkerJob()
            process = subprocess.Popen(command, cwd=executable.parent, stdin=subprocess.DEVNULL,
                                       stdout=log, stderr=log,
                                       creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            job.assign(process)
            base = f'http://127.0.0.1:{port}'
            deadline = time.monotonic() + 180
            while True:
                _check(cancel)
                if process.poll() is not None:
                    raise RuntimeError('Local prompt runtime exited during loading. See its local diagnostic log.')
                try:
                    _read_json(base + '/health', token=token)
                    break
                except (urllib.error.URLError, TimeoutError, OSError):
                    if time.monotonic() >= deadline:
                        raise TimeoutError('Local prompt model did not finish loading. Retry planning.')
                    cancel.wait(.15)
            payload = {'messages': messages, 'seed': seed, 'temperature': .7, 'max_tokens': 2300,
                       'response_format': {'type': 'json_schema', 'json_schema': {'name': 'variation_plan', 'strict': True, 'schema': schema}}}
            # The network call runs independently so cancellation can terminate the
            # owned server immediately instead of waiting for a long completion.
            from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
            with ThreadPoolExecutor(max_workers=1) as pool:
                future = pool.submit(_read_json, base + '/v1/chat/completions', body=payload, timeout=240, token=token)
                try:
                    while True:
                        _check(cancel)
                        try:
                            result = future.result(timeout=.15)
                            if result['choices'][0].get('finish_reason') != 'stop':
                                raise ValueError('The local planner response was incomplete. Retry planning.')
                            return json.loads(result['choices'][0]['message']['content'])
                        except FutureTimeout:
                            continue
                finally:
                    # End the server before executor shutdown waits for its request.
                    if process.poll() is None:
                        process.terminate()
    finally:
        try:
            if process is not None:
                try:
                    if process.poll() is None:
                        process.terminate()
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
        finally:
            try:
                if job is not None:
                    job.close()
            finally:
                try:
                    # A retained cancellation traceback can keep Popen alive.
                    # Close its waited Windows handle explicitly so the process
                    # object/PID is released without waiting for traceback GC.
                    if os.name == 'nt' and process is not None and process.returncode is not None:
                        process._handle.Close()
                finally:
                    _inference_lock.release()
