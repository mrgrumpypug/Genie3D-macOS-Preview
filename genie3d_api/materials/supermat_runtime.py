"""File-only installation inspection and resource-bounded SuperMat dispatch."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import time

SOURCE_REVISION = '4fe25bc6cb8cb7a3ed81ce74512f760dd33f80f4'


def automatic_atlas(snapshot, face_count):
    """Surface texel density and GPU workspace determine the automatic atlas."""
    if not snapshot.get('devices'):
        raise RuntimeError('Material reconstruction needs a CUDA device')
    free_vram = max(float(device['free_mb']) for device in snapshot['devices'])
    # Barycentric/depth/mask/color maps and transient encode buffers are bounded
    # independently of model weights, which are released before atlas baking.
    gpu_budget = max(0, free_vram-1024)*1024**2
    desired = max(1024**2, face_count*12)
    candidates = [size for size in (1024, 2048, 4096)
        if size*size <= desired and size*size*128 <= gpu_budget]
    if not candidates:
        raise RuntimeError('Not enough free GPU memory for automatic material atlas selection')
    return max(candidates)


def weights_root():
    from genie3d_api.runtime_paths import WEIGHTS
    return WEIGHTS / 'supermat'


def inspect_installation(root=None):
    root = Path(root or weights_root())
    try:
        receipt = json.loads((root / 'artifacts.json').read_text(encoding='utf-8'))
        from genie3d_api.runtime_paths import SOURCE
        import os
        python = Path(os.environ.get('GENIE3D_SUPERMAT_PYTHON', '') or (SOURCE / receipt['python']))
        if receipt['source_revision'] != SOURCE_REVISION or not python.is_file():
            return None
        required = {'weights/supermat.pth', 'source/src/models/supermat_unet_2d_condition.py',
                    'source/src/pipelines/pipeline_supermat_stable_diffusion.py', 'base/model_index.json'}
        for entry in receipt['files']:
            path = root / entry['file']
            if not path.is_file() or path.stat().st_size != entry['bytes']:
                return None
            required.discard(entry['file'])
        if required:
            return None
        return {**receipt, 'root': str(root.resolve()), 'python_absolute': str(python.resolve())}
    except (OSError, ValueError, KeyError, TypeError):
        return None


def verify_artifacts(root):
    """Hash only at worker load, never in capability/health requests."""
    runtime = inspect_installation(root)
    if runtime is None:
        raise RuntimeError('Pinned SuperMat artifacts/runtime are not installed')
    for entry in runtime['files']:
        h = hashlib.sha256()
        with (Path(root) / entry['file']).open('rb') as stream:
            for block in iter(lambda: stream.read(8*1024**2), b''):
                h.update(block)
        if h.hexdigest() != entry['sha256']:
            raise ValueError(f"SuperMat artifact integrity mismatch: {entry['file']}")
    return runtime


def resource_plan(snapshot, *, resolution=512, atlas_size=2048):
    """Admission and chunking depend on resources, never a GPU model name.

    Native estimator resolution is a model contract. Atlas resolution is separate
    and is never silently reduced in response to resource pressure.
    """
    if resolution != 512 or atlas_size not in (1024, 2048, 4096):
        raise ValueError('Unsupported reconstruction resolution')
    devices = snapshot.get('devices', [])
    if not devices:
        raise RuntimeError('Material reconstruction needs a CUDA device')
    selected_device = max(devices, key=lambda device: float(device['free_mb']))
    free = float(selected_device['free_mb'])
    if free < 3072:
        raise RuntimeError('Not enough free GPU memory for material estimation')
    # Full FP32 UNet + encoder/VAE and activation envelope; staging preserves math.
    mode = 'resident' if free >= 10500 else 'staged'
    # Bounded transient batches preserve output and do not reserve free host RAM.
    budget = 128
    return {'mode': mode, 'native_resolution': resolution, 'atlas_size': atlas_size,
            # Estimator-only residency avoids retaining a full CPU offload copy.
            # Budget a 6.5 GiB free-device envelope for its FP32 workspace;
            # These stage-specific envelopes do not change precision/resolution.
            'estimator_mode': 'resident' if free >= 6656 else 'staged',
            # Whole-pipeline native paint can reserve >10 GiB even when its
            # allocated tensors fit WDDM shared memory. Stream blocks below that
            # envelope rather than relying on driver paging on an 8 GiB device.
            'paint_mode': 'resident' if free >= 10500 else 'streamed',
            'device': str(selected_device.get('id', '0')),
            'sample_chunk': int(budget*1024**2/512), 'ram_reserve_mb': 0,
            'view_batch': 1, 'precision': 'float32', 'free_vram_mb_at_admission': free}


def wait_for_resources(*, face_count=0, atlas_size=0, log=lambda _m: None,
                       check_cancel=lambda: None, timeout_s=180):
    """Wait only for GPU resources; host RAM is passive telemetry."""
    from genie3d_api.hardware_arbiter import memory_snapshot
    started, last_notice = time.monotonic(), -float('inf')
    while True:
        check_cancel()
        snapshot = memory_snapshot()
        try:
            size = atlas_size or automatic_atlas(snapshot, face_count)
            return size, resource_plan(snapshot, atlas_size=size)
        except RuntimeError as error:
            if not snapshot.get('devices'):
                raise
            now = time.monotonic()
            if now-started >= timeout_s:
                raise RuntimeError(f'Materials could not start after waiting for GPU memory: {error}. '
                                   'Geometry is saved; retry materials when GPU memory is available.') from error
            if now-last_notice >= 5:
                log(f'[Materials] Waiting for GPU memory before loading models: {error}. Geometry is saved.')
                last_notice = now
            time.sleep(min(2., max(0., timeout_s-(now-started))))


def estimate(images, output, *, log=lambda _m: None, check_cancel=lambda: None):
    from genie3d_api.isolated_worker import run_isolated
    runtime = inspect_installation()
    if runtime is None:
        raise RuntimeError('Install the pinned SuperMat reconstruction backend first')
    _, plan = wait_for_resources(atlas_size=2048, log=log, check_cancel=check_cancel)
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    weight_index = None
    if plan['estimator_mode'] == 'resident':
        # Index storage without touching tensor pages in the app's newer Torch.
        # The compatible estimator runtime can then read bounded chunks directly
        # to CUDA, avoiding a transient whole-UNet CPU copy during .to('cuda').
        from .native_paint_loader import torch_checkpoint_index
        index = torch_checkpoint_index(Path(runtime['root'])/'weights/supermat.pth')
        weight_index = output/'weights-index.json'
        weight_index.write_text(json.dumps({name: {'offset': item.offset, 'size': item.size,
            'shape': item.shape, 'dtype_name': item.dtype_name} for name, item in index.items()}), encoding='utf-8')
    heartbeat = time.monotonic()
    def poll():
        nonlocal heartbeat
        import psutil
        check_cancel()
        if time.monotonic()-heartbeat > 5:
            log('[Materials] Learned surface estimation active; worker heartbeat.')
            heartbeat = time.monotonic()
    return run_isolated('genie3d_api.materials.reconstruction_worker:estimate',
        kwargs={'root': runtime['root'], 'images': list(map(str, images)),
                'output': str(output), 'plan': plan,
                'weight_index': str(weight_index) if weight_index else None}, work_dir=output,
        python_executable=runtime['python_absolute'], timeout_s=600,
        check_cancel=poll, log=log, cuda_device=plan['device'])
