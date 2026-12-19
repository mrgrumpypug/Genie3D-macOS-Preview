"""Weight-free installed bootstrap. No Torch import until verified setup finishes."""
import json
import os
import platform
import shutil
import subprocess
import sys
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from genie3d_api.setup_download import DownloadPaused, download, verified, verify_local_file

SOURCE = Path(__file__).resolve().parents[1]
DATA = Path(os.environ.get('GENIE_DATA_DIR', SOURCE / 'output' / 'installer-sandbox'))
DISTRIBUTION = (
    SOURCE / 'distribution'
    if (SOURCE / 'distribution' / 'model-lock.json').is_file()
    else SOURCE / 'scripts' / 'distribution'
)
RUNTIME = DATA / 'runtime' / 'python'
RUNTIME_SITE = RUNTIME / 'Lib' / 'site-packages'
DERIVED = dict(size=7365943290, sha256='5f21e98a6cb99b13b5e224abaee33929570fff7af2b6a0060001559a04ba9d72')
router = APIRouter(prefix='/setup')


def is_macos() -> bool:
    return sys.platform == 'darwin'


def current_platform() -> str:
    return 'macos' if is_macos() else 'windows'


def current_accelerator() -> str:
    if is_macos():
        return 'mps' if platform.machine().lower() in ('arm64', 'aarch64') else 'cpu'
    return 'cuda'


def runtime_python(runtime_dir: Path | None = None) -> Path:
    base = runtime_dir or RUNTIME
    if is_macos() or os.name != 'nt':
        candidate = base / 'bin' / 'python3'
        if candidate.exists() or is_macos():
            return candidate
    return base / 'python.exe'


def runtime_site_packages(runtime_dir: Path | None = None) -> Path:
    base = runtime_dir or RUNTIME
    if is_macos() or os.name != 'nt':
        lib_dir = base / 'lib'
        if lib_dir.is_dir():
            for child in sorted(lib_dir.glob('python3.*')):
                sp = child / 'site-packages'
                if sp.is_dir():
                    return sp
        return base / 'lib' / 'python3.12' / 'site-packages'
    return base / 'Lib' / 'site-packages'


@asynccontextmanager
async def installed_lifespan(_app):
    try:
        yield
    finally:
        if _backend is not None:
            await _backend.stop_schedules()
            await _backend.stop_notifications()
            await _backend.stop_batches()


app = FastAPI(title='Genie3D installed setup', lifespan=installed_lifespan)
# This middleware also handles preflight for the mounted desktop API.
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        'tauri://localhost',
        'http://tauri.localhost',
        'https://tauri.localhost',
        'http://localhost:1420',
        'http://127.0.0.1:1420',
    ],
    allow_methods=['GET', 'POST', 'PATCH', 'DELETE'],
    allow_headers=['Content-Type', 'X-Genie-Setup'],
)

_lock = threading.Lock()
_resume_event = threading.Event()
_resume_event.set()
_setup_thread: threading.Thread | None = None
_overrides: dict[str, dict] = {}
_last_setup_opts: dict = {'existingRoot': None, 'includeConcepts': False}
_state = dict(
    phase='required',
    message='Preparing setup',
    file='',
    downloaded=0,
    total=0,
    error=None,
    platform=current_platform(),
    accelerator=current_accelerator(),
    paused=False,
    overallDownloaded=0,
    overallTotal=0,
    activeError=None,
    items=[],
)
_backend = None


def update(**values):
    with _lock:
        _state.update(values)


def _update_item(item_id: str, **values):
    with _lock:
        for item in _state.get('items', []):
            if item['id'] == item_id:
                item.update(values)
                break
        _recompute_overall_locked()


def _recompute_overall_locked():
    items = _state.get('items', [])
    if not items:
        return
    _state['overallDownloaded'] = sum(int(i.get('downloaded') or 0) for i in items)
    _state['overallTotal'] = sum(int(i.get('total') or 0) for i in items)


def _build_initial_items(include_concepts: bool = False) -> list[dict]:
    items = [
        {
            'id': 'runtime',
            'kind': 'runtime',
            'name': 'Apple Silicon Metal (MPS) Runtime' if is_macos() else 'Python & CUDA Runtime',
            'filePath': 'runtime-requirements-macos.txt' if is_macos() else 'runtime-lock.json',
            'status': 'queued',
            'downloaded': 0,
            'total': 0 if is_macos() else sum(w.get('size', 0) for w in _load_windows_wheels()),
            'error': None,
            'source': 'pypi',
        }
    ]
    for model in model_lock():
        if not (model['default'] or (include_concepts and model['id'] == 'flux2-klein-4b')):
            continue
        for file in model['files']:
            items.append({
                'id': f"{model['id']}:{file['path']}",
                'kind': 'model',
                'modelId': model['id'],
                'name': f"{model['name']} ({Path(file['path']).name})",
                'filePath': file['path'],
                'status': 'queued',
                'downloaded': 0,
                'total': int(file.get('size') or 0),
                'error': None,
                'source': 'huggingface',
            })
    return items


def _load_windows_wheels() -> list[dict]:
    lock_path = DISTRIBUTION / 'runtime-lock.json'
    if not lock_path.is_file():
        return []
    return json.loads(lock_path.read_text(encoding='utf-8'))


def ensure_clean_workspace(data_dir: Path | None = None) -> None:
    """Create empty workspace subdirectories on fresh install; never delete user data."""
    base = data_dir or DATA
    base.mkdir(parents=True, exist_ok=True)
    for folder in ('projects', 'media', 'trash'):
        (base / folder).mkdir(parents=True, exist_ok=True)


def _check_pause():
    with _lock:
        paused = bool(_state.get('paused'))
    if paused:
        raise DownloadPaused('Setup paused by user')


def setup_complete():
    try:
        if not (DATA / 'setup-complete.json').is_file() or not runtime_python().is_file():
            return False
        roots = json.loads((DATA / 'model-roots.json').read_text(encoding='utf-8'))
        root = Path(roots.get('existingRoot') or DATA)
        for model in model_lock():
            if not model['default']:
                continue
            for file in model['files']:
                path = existing_target(root, model, file)
                if file['path'].endswith('.ckpt'):
                    path, size = path.with_suffix('.safetensors'), DERIVED['size']
                else:
                    size = file['size']
                if not path.is_file() or path.stat().st_size != size:
                    return False
        return True
    except (OSError, ValueError):
        return False


def model_lock():
    return json.loads((DISTRIBUTION / 'model-lock.json').read_text(encoding='utf-8'))


def _find_model_file(item_id: str):
    for model in model_lock():
        for file in model['files']:
            if f"{model['id']}:{file['path']}" == item_id or file['path'] == item_id:
                return model, file
    return None, None


def target(root, model, file):
    relative = Path(file['path'])
    if relative.is_absolute() or '..' in relative.parts:
        raise ValueError('Invalid model manifest path')
    if model['id'] == 'hunyuan21':
        return root / 'Hunyuan3D-weights' / 'tencent' / 'Hunyuan3D-2.1' / relative
    if model['id'] == 'da3-base':
        return root / 'models' / 'weights' / 'da3-base' / relative
    return root / 'caches' / model['id'] / ('models--' + model['repository'].replace('/', '--')) / 'snapshots' / model['revision'] / relative


def existing_target(root, model, file):
    path = target(root, model, file)
    if model['id'] in ('birefnet', 'sam2'):
        suffix = path.relative_to(root / 'caches' / model['id'])
        for legacy in (root / 'genie3d_api' / 'models' / model['id'], root / 'models' / model['id']):
            candidate = legacy / suffix
            if candidate.is_file():
                return candidate
    return path


def write_json(path, document):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix('.pending')
    temporary.write_text(json.dumps(document, indent=2), encoding='utf-8')
    os.replace(temporary, path)


def configure_runtime_files():
    if is_macos():
        configure_runtime_path()
        return
    (RUNTIME / 'python314._pth').write_text(
        f'python314.zip\n.\nLib/site-packages\n{SOURCE}\nimport site\n', encoding='utf-8')
    # pip --target places the pinned MSVC runtime DLLs in site-packages. Native
    # extensions also need them beside python.exe on machines without dev tools.
    for path in runtime_site_packages().glob('*140*.dll'):
        if not path.name.startswith('vcruntime'):
            destination = RUNTIME / path.name
            if not destination.exists():
                shutil.copy2(path, destination)


def configure_runtime_path():
    if is_macos():
        sp = runtime_site_packages()
        sp.mkdir(parents=True, exist_ok=True)
        (sp / 'genie3d_payload.pth').write_text(f'{SOURCE}\n', encoding='utf-8')
        return
    (RUNTIME / 'python314._pth').write_text(
        f'python314.zip\n.\nLib/site-packages\n{SOURCE}\nimport site\n', encoding='utf-8')


def _bundled_python_root() -> Path:
    exe = Path(sys.executable)
    if exe.parent.name == 'bin':
        return exe.parent.parent
    return exe.parent


def install_runtime():
    py_exe = runtime_python()
    if (DATA / 'runtime-ready.json').is_file() and py_exe.is_file():
        configure_runtime_path()
        configure_runtime_files()
        _update_item('runtime', status='verified', error=None)
        return

    update(phase='runtime', message='Preparing the private Python runtime')
    _update_item('runtime', status='downloading', error=None)
    bundled = _bundled_python_root()
    if not py_exe.is_file():
        shutil.copytree(bundled, RUNTIME, dirs_exist_ok=True, symlinks=True)
    configure_runtime_path()

    if is_macos():
        req_file = DISTRIBUTION / 'runtime-requirements-macos.txt'
        if not req_file.is_file():
            raise FileNotFoundError(f'Missing macOS runtime requirements: {req_file}')
        update(
            message='Installing PyTorch (Apple Silicon MPS) & Genie 3D dependencies; this can take several minutes',
            file=req_file.name,
            downloaded=0,
            total=0,
        )
        command = [str(py_exe), '-m', 'pip', 'install', '--no-cache-dir', '-r', str(req_file)]
        with (DATA / 'runtime-install.log').open('a', encoding='utf-8') as log:
            subprocess.run(command, check=True, stdout=log, stderr=subprocess.STDOUT)
        configure_runtime_files()
        _update_item('runtime', status='verified', error=None)
        write_json(DATA / 'runtime-ready.json', dict(platform='macos', completed=time.time()))
        return

    wheels = _load_windows_wheels()
    paths = []
    downloaded_wheels = 0
    for wheel in wheels:
        _check_pause()
        update(file=wheel['name'], downloaded=0, total=wheel['size'])
        if wheel.get('bundled'):
            path = DISTRIBUTION / 'wheels' / wheel['bundled']
            if not verified(path, wheel):
                raise ValueError('Bundled runtime wheel failed verification: ' + wheel['name'])
        else:
            def _wheel_progress(count, total, base=downloaded_wheels):
                _check_pause()
                update(downloaded=count, total=total)
                _update_item('runtime', status='downloading', downloaded=base + count)

            path = download([wheel['url']], DATA / 'downloads' / wheel['name'], wheel, _wheel_progress)
        downloaded_wheels += int(wheel.get('size') or 0)
        _update_item('runtime', downloaded=downloaded_wheels)
        paths.append(str(path))

    update(message='Installing verified runtime packages; this can take several minutes', file='', downloaded=0, total=0)
    command = [
        str(py_exe), '-m', 'pip', 'install', '--no-index', '--no-deps',
        '--upgrade', '--target', str(runtime_site_packages()), *paths,
    ]
    with (DATA / 'runtime-install.log').open('a', encoding='utf-8') as log:
        subprocess.run(
            command, check=True, stdout=log, stderr=subprocess.STDOUT,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
        )
    configure_runtime_files()
    _update_item('runtime', status='verified', error=None)
    write_json(DATA / 'runtime-ready.json', dict(platform='windows', wheels=len(wheels), completed=time.time()))


def convert_shape(checkpoint):
    destination = checkpoint.with_suffix('.safetensors')
    if verified(destination, DERIVED):
        return
    update(phase='models', message='Preparing memory-efficient Hunyuan weights', file=destination.name, downloaded=0, total=0)
    # A fresh process maps the pinned official checkpoint; no model is instantiated.
    subprocess.run(
        [str(runtime_python()), '-m', 'genie3d_api.setup_convert', str(checkpoint), str(destination)],
        check=True,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
    )
    if not verified(destination, DERIVED):
        raise ValueError('Converted Hunyuan weights differ from the qualified checkpoint')


def _download_with_pause(urls, destination, spec, item_id, headers=None, custom_url=False):
    while True:
        _resume_event.wait()
        try:
            def _cb(count, total):
                _check_pause()
                update(downloaded=count, total=total)
                _update_item(item_id, status='downloading', downloaded=count)

            return download(urls, destination, spec, _cb, headers=headers, custom_url=custom_url)
        except DownloadPaused:
            _update_item(item_id, status='paused')
            update(message='Setup paused. Completed downloads are preserved.')
            _resume_event.wait()
            _update_item(item_id, status='downloading')


def install_models(existing_root=None, include_concepts=False):
    models = [
        model for model in model_lock()
        if model['default'] or (include_concepts and model['id'] == 'flux2-klein-4b')
    ]
    if existing_root:
        root = Path(existing_root).expanduser().resolve(strict=True)
        update(phase='models', message='Verifying existing models; original files are read only')
        for model in models:
            for file in model['files']:
                item_id = f"{model['id']}:{file['path']}"
                _update_item(item_id, status='verifying', source='local_folder')
                candidate = existing_target(root, model, file)
                # The converted shape alone is sufficient; no need to retain its original container.
                if file['path'].endswith('.ckpt') and verified(candidate.with_suffix('.safetensors'), DERIVED):
                    _update_item(item_id, status='verified', downloaded=file['size'])
                    continue
                if not verified(candidate, file):
                    err = f"Existing folder lacks the pinned {model['name']} / {file['path']}. Retry without that folder to download into app data."
                    _update_item(item_id, status='fallback_needed', error=err)
                    raise ValueError(err)
                _update_item(item_id, status='verified', downloaded=file['size'])
        shape = root / 'Hunyuan3D-weights/tencent/Hunyuan3D-2.1/hunyuan3d-dit-v2-1/model.fp16.safetensors'
        if not verified(shape, DERIVED):
            raise ValueError('Existing Hunyuan folder lacks the qualified safetensors conversion; use normal download setup.')
        write_json(DATA / 'model-roots.json', dict(existingRoot=str(root)))
        return

    for model in models:
        for file in model['files']:
            item_id = f"{model['id']}:{file['path']}"
            override = _overrides.get(item_id) or {}
            dest = target(DATA, model, file)

            if override.get('localFile'):
                _update_item(item_id, status='verifying', source='local_file', error=None)
                update(phase='models', message=f"Verifying local file for {model['name']}", file=file['path'])
                path = verify_local_file(override['localFile'], file, dest, copy_mode=True)
                _update_item(item_id, status='verified', downloaded=file['size'], error=None)
            else:
                default_url = f"https://huggingface.co/{model['repository']}/resolve/{model['revision']}/{quote(file['path'], safe='/')}"
                urls = [override['url']] if override.get('url') else [default_url, default_url + '?download=true']
                headers = {'Authorization': f"Bearer {override['hfToken']}"} if override.get('hfToken') else None
                source_label = 'custom_url' if override.get('url') else 'huggingface'
                _update_item(item_id, status='downloading', source=source_label, error=None)
                update(phase='models', message=f"Downloading {model['name']}", file=file['path'], downloaded=0, total=file['size'])
                try:
                    path = _download_with_pause(
                        urls, dest, file, item_id,
                        headers=headers, custom_url=bool(override.get('url')),
                    )
                except Exception as exc:
                    _update_item(item_id, status='fallback_needed', error=str(exc))
                    update(activeError={'itemId': item_id, 'filePath': file['path'], 'message': str(exc)})
                    raise
                _update_item(item_id, status='verified', downloaded=file['size'], error=None)

            if file['path'].endswith('.ckpt'):
                convert_shape(path)
    write_json(DATA / 'model-roots.json', dict(existingRoot=None))


def activate_backend():
    global _backend
    if _backend is not None:
        return
    configure_runtime_path()
    site_dir = str(runtime_site_packages())
    if site_dir not in sys.path:
        sys.path.insert(0, site_dir)
    sys.executable = str(runtime_python())
    from genie3d_api import server
    _backend = server
    app.mount('/', server.app)
    # Mounted ASGI sub-apps do not receive the parent's lifespan events. Start
    # recovery here after verified setup, and stop via installed_lifespan above.
    server.begin_batch_recovery()
    server.begin_schedule_engine()


def run_setup(existing_root=None, include_concepts=False):
    try:
        ensure_clean_workspace(DATA)
        with _lock:
            if not _state.get('items'):
                _state['items'] = _build_initial_items(include_concepts)
                _recompute_overall_locked()

        optional_size = sum(f['size'] for m in model_lock() if not m['default'] for f in m['files']) if include_concepts else 0
        min_bytes = (16 if is_macos() else 26) * 1024**3 + optional_size
        if shutil.disk_usage(DATA).free < min_bytes:
            raise ValueError(f"Setup needs at least {min_bytes // 1024**3} GiB of free disk space.")

        if not is_macos():
            try:
                gpu = subprocess.run(
                    ['nvidia-smi', '--query-gpu=memory.total', '--format=csv,noheader,nounits'],
                    capture_output=True, text=True, timeout=20,
                    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
                )
            except (FileNotFoundError, subprocess.TimeoutExpired) as error:
                raise ValueError('Install or update the NVIDIA driver before running setup.') from error
            if gpu.returncode or not any(int(line.strip()) >= 7680 for line in gpu.stdout.splitlines() if line.strip().isdigit()):
                raise ValueError('An NVIDIA GPU with at least 8 GB VRAM and a working NVIDIA driver is required.')

        install_runtime()

        update(phase='checking', message='Checking the installed runtime', file='', downloaded=0, total=0)
        py_exe = str(runtime_python())
        if is_macos():
            probe_cmd = (
                "import torch; mps = getattr(torch.backends, 'mps', None); "
                "print('mps' if (mps and mps.is_available()) else 'cpu'); "
                "import torchvision, transformers, diffusers, mcubes, xatlas, pymeshlab"
            )
        else:
            probe_cmd = (
                "import torch; assert torch.cuda.is_available(), 'NVIDIA CUDA is unavailable; update the NVIDIA driver'; "
                "assert torch.cuda.get_device_properties(0).total_memory >= 7.5*1024**3, 'At least 8 GB NVIDIA VRAM is required'; "
                "import torchvision, transformers, diffusers, mcubes, xatlas, pymeshlab"
            )
        probe = subprocess.run(
            [py_exe, '-c', probe_cmd],
            capture_output=True, text=True, errors='replace',
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
        )
        if probe.returncode:
            raise RuntimeError('Installed runtime check failed: ' + probe.stderr[-1500:])
        if is_macos():
            accel = 'mps' if 'mps' in (probe.stdout or '') else 'cpu'
            update(accelerator=accel)

        install_models(existing_root, include_concepts)
        activate_backend()
        runtime_tag = 'python312-macos-mps' if is_macos() else 'python314-cu126'
        write_json(
            DATA / 'setup-complete.json',
            dict(
                completed=time.time(),
                runtime=runtime_tag,
                platform=current_platform(),
                accelerator=_state.get('accelerator', current_accelerator()),
                models=[m['id'] for m in model_lock() if m['default']],
                inferenceQualified=False,
            ),
        )
        update(phase='ready', message='Setup complete. Ready to generate.', error=None, activeError=None, paused=False)
    except Exception as error:
        with _lock:
            has_fallback_item = any(i.get('status') == 'fallback_needed' for i in _state.get('items', []))
        next_phase = 'fallback' if has_fallback_item else 'error'
        update(
            phase=next_phase,
            message='Setup paused on an item that needs recovery. Completed downloads are kept.' if has_fallback_item
            else 'Setup paused. Completed downloads are kept; retry is safe.',
            error=str(error),
        )


class SetupRequest(BaseModel):
    existingRoot: str | None = None
    includeConcepts: bool = False


class FallbackRequest(BaseModel):
    itemId: str
    filePath: str | None = None
    url: str | None = None
    hfToken: str | None = None
    localFile: str | None = None
    localFolder: str | None = None


def _launch_setup_thread(existing_root=None, include_concepts=False):
    global _setup_thread
    _resume_event.set()
    _setup_thread = threading.Thread(
        target=run_setup, args=(existing_root, include_concepts), daemon=True
    )
    _setup_thread.start()


@router.get('/status')
def setup_status():
    with _lock:
        payload = dict(
            _state,
            dataDirectory=str(DATA),
            requiredBytes=sum(
                file['size'] for model in model_lock() if model['default'] for file in model['files']
            ),
        )
        payload['items'] = [dict(i) for i in _state.get('items', [])]
        return payload


@router.post('/start')
def setup_start(body: SetupRequest, request: Request):
    if request.headers.get('X-Genie-Setup') != '1':
        raise HTTPException(403, 'Open setup in the desktop application.')
    with _lock:
        if _state['phase'] not in ('required', 'error', 'fallback'):
            raise HTTPException(409, 'Setup is already running or complete.')
        _last_setup_opts['existingRoot'] = body.existingRoot
        _last_setup_opts['includeConcepts'] = body.includeConcepts
        _state.update(
            phase='starting',
            error=None,
            activeError=None,
            paused=False,
            items=_build_initial_items(body.includeConcepts),
        )
        _recompute_overall_locked()
    _launch_setup_thread(body.existingRoot, body.includeConcepts)
    return {'status': 'started'}


@router.post('/pause')
def setup_pause(request: Request):
    if request.headers.get('X-Genie-Setup') != '1':
        raise HTTPException(403, 'Open setup in the desktop application.')
    with _lock:
        if _state['phase'] not in ('starting', 'runtime', 'models', 'checking'):
            raise HTTPException(409, 'Setup is not currently downloading.')
        _state['paused'] = True
        _resume_event.clear()
    return {'status': 'paused', 'paused': True}


@router.post('/resume')
def setup_resume(request: Request):
    if request.headers.get('X-Genie-Setup') != '1':
        raise HTTPException(403, 'Open setup in the desktop application.')
    with _lock:
        _state['paused'] = False
        _state['error'] = None
        _state['activeError'] = None
        _resume_event.set()
        phase = _state['phase']
    if phase in ('error', 'fallback'):
        update(phase='starting', error=None, activeError=None)
        _launch_setup_thread(_last_setup_opts.get('existingRoot'), _last_setup_opts.get('includeConcepts', False))
    return {'status': 'resumed', 'paused': False}


@router.post('/fallback')
def setup_fallback(body: FallbackRequest, request: Request):
    if request.headers.get('X-Genie-Setup') != '1':
        raise HTTPException(403, 'Open setup in the desktop application.')

    if body.localFolder:
        folder = Path(body.localFolder).expanduser()
        if not folder.is_dir():
            raise HTTPException(400, f'Local folder does not exist: {body.localFolder}')
        _last_setup_opts['existingRoot'] = str(folder.resolve())
        update(phase='starting', error=None, activeError=None, paused=False)
        _launch_setup_thread(_last_setup_opts['existingRoot'], _last_setup_opts.get('includeConcepts', False))
        return {'status': 'resumed', 'mode': 'local_folder'}

    if body.localFile:
        model, file = _find_model_file(body.itemId)
        if model is None or file is None:
            raise HTTPException(404, f'Unknown setup item: {body.itemId}')
        dest = target(DATA, model, file)
        try:
            verify_local_file(body.localFile, file, dest, copy_mode=True)
        except (FileNotFoundError, ValueError) as exc:
            raise HTTPException(400, str(exc)) from exc
        _overrides[body.itemId] = {'localFile': body.localFile}
        _update_item(body.itemId, status='verified', downloaded=file['size'], error=None, source='local_file')
        update(phase='starting', error=None, activeError=None, paused=False)
        _launch_setup_thread(_last_setup_opts.get('existingRoot'), _last_setup_opts.get('includeConcepts', False))
        return {'status': 'resumed', 'mode': 'local_file', 'itemId': body.itemId}

    if body.url or body.hfToken:
        _overrides[body.itemId] = {
            **({'url': body.url} if body.url else {}),
            **({'hfToken': body.hfToken} if body.hfToken else {}),
        }
        _update_item(body.itemId, status='queued', error=None, source='custom_url' if body.url else 'huggingface')
        update(phase='starting', error=None, activeError=None, paused=False)
        _launch_setup_thread(_last_setup_opts.get('existingRoot'), _last_setup_opts.get('includeConcepts', False))
        return {'status': 'resumed', 'mode': 'custom_url' if body.url else 'hf_token', 'itemId': body.itemId}

    raise HTTPException(400, 'Provide url, hfToken, localFile, or localFolder.')


@app.get('/health')
async def health():
    if _backend:
        return await _backend.health()
    return dict(status='ok', app='Genie 3D API', lifecycle_state='SETUP_REQUIRED', setup_required=True)


@app.post('/start_boot')
async def start_boot():
    return await _backend.start_boot() if _backend else {'status': 'setup_required'}


@app.get('/boot_status')
async def boot_status():
    if _backend:
        return await _backend.boot_status()
    with _lock:
        return dict(progress=0, status=_state['message'], setup_required=True)


app.include_router(router)
if setup_complete():
    try:
        activate_backend()
        update(phase='ready', message='Setup complete. Ready to generate.')
    except Exception as error:
        update(phase='error', message='Installed backend could not start. Retry setup.', error=str(error))
