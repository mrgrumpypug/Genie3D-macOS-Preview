"""Durable batch scheduling. The API retains metadata, never model tensors."""
from __future__ import annotations

import threading
import time
import hashlib
import json
import sys
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from genie3d_api.batch_store import BatchStore, GroupLease, GROUP_FILE
from genie3d_api.hardware_arbiter import arbiter, memory_snapshot

MAX_WORKERS = 8


def resource_envelope(settings: dict, kind: str, stage: str = 'full') -> tuple[float, float]:
    # Conservative envelopes for the app-owned 2.1 streaming loader. Higher
    # extraction resolution and optional paint need larger working budgets.
    if stage == 'concepts' and kind == 'prompts':
        from genie3d_api.orchestrator.manifest_registry import get_manifest
        profile = (get_manifest(settings['concept_model']) or {}).get('hardware_profile', {})
        ram = profile.get('tested_ram_mb', profile.get('estimated_ram_mb', 11800))
        vram = profile.get('tested_vram_mb', profile.get('estimated_vram_mb', 7420))
        return float(ram), float(vram)
    ram, vram = (4096, 3072) if settings['octree_res'] <= 256 else (6144, 5120)
    if settings['generate_texture']:
        ram, vram = max(ram, 8192), max(vram, 6144)
    if kind == 'prompts' and stage != 'mesh':
        from genie3d_api.orchestrator.manifest_registry import get_manifest
        profile = (get_manifest(settings['concept_model']) or {}).get('hardware_profile', {})
        ram = max(ram, profile.get('tested_ram_mb', profile.get('estimated_ram_mb', 11800)))
        vram = max(vram, profile.get('tested_vram_mb', profile.get('estimated_vram_mb', 7420)))
    return float(ram), float(vram)


def sole_worker_vram(settings: dict, kind: str, stage: str = 'full') -> float:
    """Minimum free VRAM required to admit a sole worker on an idle GPU.

    Inside a batch worker, concept generation, subject isolation and Hunyuan
    3D 2.1 run sequentially with explicit model teardown between stages.
    Offload-capable concept models (e.g. FLUX.2 klein 4B/9B with selective CPU
    offload) peak at 7.4-7.6 GiB on an 8 GiB GPU; requiring peak + 512 MiB free
    up front would permanently block tandem batches on the exact 8 GiB hardware
    they are tested on. Peak vram from resource_envelope() is still reserved so
    a second concurrent worker cannot oversubscribe the same GPU.
    """
    mesh_vram = 3072.0 if settings['octree_res'] <= 256 else 5120.0
    if settings['generate_texture']:
        mesh_vram = max(mesh_vram, 6144.0)
    if kind != 'prompts' or stage == 'mesh':
        return mesh_vram
    from genie3d_api.orchestrator.manifest_registry import get_manifest
    profile = (get_manifest(settings['concept_model']) or {}).get('hardware_profile', {})
    if profile.get('cpu_offload') in ('selective', 'sequential', 'model'):
        return 3072.0 if stage == 'concepts' else mesh_vram
    concept_vram = float(profile.get('tested_vram_mb', profile.get('estimated_vram_mb', 7420)))
    return concept_vram if stage == 'concepts' else max(mesh_vram, concept_vram)


def profile_key(settings: dict, kind: str, snapshot: dict) -> str:
    code = hashlib.sha256()
    for name in ('batch_scheduler.py', 'hardware_arbiter.py', 'batch_worker.py', 'gen_runner.py', 'hunyuan_memory.py', 'fusion_pipeline.py', 'isolated_worker.py'):
        code.update((Path(__file__).parent / name).read_bytes())
    value = {'pipeline': 'hunyuan21-batch-v1', 'settings': settings, 'kind': kind,
             'code': code.hexdigest(),
             'ram_total_mb': round(snapshot.get('ram_total_mb', 0)),
             'devices': [(d['name'], round(d['total_mb'] / 256) * 256) for d in snapshot['devices']]}
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def capacity(settings: dict, kind: str, snapshot: dict | None = None, qualification_path: Path | None = None, *, stage: str = 'full') -> dict:
    snapshot = snapshot if snapshot is not None else memory_snapshot()
    ram, vram = resource_envelope(settings, kind, stage=stage)
    sole_vram = sole_worker_vram(settings, kind, stage=stage)
    def device_capacity(device: dict) -> int:
        free = float(device['free_mb'])
        packed = int(max(0.0, free - 512.0) // vram)
        if packed > 0:
            return packed
        return 1 if free >= sole_vram + 512.0 else 0
    possible = min(MAX_WORKERS, sum(device_capacity(d) for d in snapshot['devices']))
    verified = 1
    if qualification_path and qualification_path.is_file():
        try:
            profiles = json.loads(qualification_path.read_text(encoding='utf-8'))
            profile = profiles.get(profile_key(settings, kind, snapshot), {})
            if profile.get('real_inference') and profile.get('passed'):
                verified = max(1, min(MAX_WORKERS, int(profile['workers'])))
        except (OSError, ValueError, TypeError, KeyError):
            pass
    recommended = max(1, min(possible, verified))
    return dict(recommended_workers=recommended, estimated_capacity=possible, simultaneous_workers=possible,
                stage=stage, measured_parallel=verified > 1,
                message=('Parallel capacity is measured for these settings and hardware; live admission still applies.' if verified > 1 else
                         'Simultaneous generation uses live GPU admission (512 MiB safety reserve) and falls back to tandem on memory pressure.' if possible > 1 else
                         'Tandem is recommended for these settings on current GPU memory.'),
                per_worker_ram_mb=ram, per_worker_vram_mb=vram, **snapshot)


class BatchCancelled(Exception):
    pass


class BatchScheduler:
    def __init__(self, store: BatchStore, *, snapshot=memory_snapshot, execute=None, hardware=arbiter, background=True, cleanup=None, validate=None):
        self.store, self.snapshot, self.hardware = store, snapshot, hardware
        self.execute = execute or self._execute
        self._lock = threading.RLock()
        self._enabled: set[str] = set()
        self._paused: set[str] = set()
        self._cancel: dict[str, threading.Event] = {}
        self._active = {}
        self._leases = {}
        self._pool = ThreadPoolExecutor(max_workers=MAX_WORKERS, thread_name_prefix='batch-item')
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._owner_seq = 0
        self._thread = None
        self.background = background
        self.cleanup = cleanup or self._cleanup
        self._prepared = set()
        self.validate = validate or self._validate

    def has_pending_work(self) -> bool:
        """Include enabled groups between workers, so interactive queues wait."""
        with self._lock:
            return bool(self._enabled or self._active)

    @staticmethod
    def _cleanup():
        # Importing a model runtime solely to unload it commits hundreds of MiB
        # in an otherwise lightweight queue parent. Only release actual owners.
        module = sys.modules.get('genie3d_api.orchestrator.model_orchestrator')
        owner = getattr(module, '_global_orchestrator', None)
        if owner is not None:
            owner.purge_gpu_memory()
            return
        module = sys.modules.get('genie3d_api.gen_runner')
        if module is not None:
            module.release_mesh_model_owners()
        module = sys.modules.get('genie3d_api.segmentation')
        if module is not None:
            module.purge_all_segmentation_vram(force_all=True)

    @staticmethod
    def _validate(meta):
        from genie3d_api.gen_runner import WEIGHTS_PATH
        shape = Path(WEIGHTS_PATH) / 'tencent' / 'Hunyuan3D-2.1' / 'hunyuan3d-dit-v2-1'
        if not all((shape / name).is_file() for name in ('config.yaml', 'model.fp16.safetensors')):
            raise ValueError('Hunyuan 3D 2.1 shape weights are unavailable. Complete AI setup before starting this group.')
        if meta['input_kind'] == 'prompts':
            from genie3d_api.orchestrator.manifest_registry import get_manifest
            from genie3d_api.orchestrator.installation import inspect_installation
            from genie3d_api.orchestrator.runtime_registry import require_reference_adapter
            manifest = get_manifest(meta['settings']['concept_model'])
            if not manifest or not inspect_installation(manifest)['installed']:
                raise ValueError('The selected concept image model is not installed. Complete AI setup before starting.')
            require_reference_adapter(manifest)
        if meta['settings'].get('surface_finish'):
            from genie3d_api.surfaces.finish import validate_request
            validate_request(True,meta['settings'].get('cadfit',False),meta['settings'].get('surface_finish_options'))
        if meta['settings']['generate_texture']:
            from genie3d_api.fusion_capabilities import texture_requirements
            missing = texture_requirements()
            if missing:
                raise ValueError('Texture dependencies unavailable: ' + ', '.join(missing))

    def recover_startup(self):
        if not self.store.root.exists():
            return
        for path in self.store.root.glob(f'*/{GROUP_FILE}'):
            try:
                identity = path.parent.name
                status = self.store.summary(identity)['status']
                if status == 'PAUSING':
                    # A requested pause survives process death. Reconcile owned
                    # item journals without starting any new worker.
                    lease = GroupLease(self.store.folder(identity))
                    try:
                        self.store.recover(identity)
                        self.store.state(identity, 'PAUSED', 'Queue paused; interrupted items can resume.')
                    finally:
                        lease.close()
                elif status in ('RUNNING', 'WAITING', 'INTERRUPTED'):
                    self.start(identity)
            except (OSError, ValueError, KeyError):
                continue

    def start(self, identity: str, *, retry_failed: bool = False):
        with self._lock:
            if self._stop.is_set():
                raise ValueError('The batch scheduler is stopping. Reopen the backend before resuming.')
            if not retry_failed and identity in self._paused and any(key[0] == identity for key in self._active):
                # Withdraw a pending pause. The current workers, cancellation
                # event and group/hardware leases remain the same owners.
                self._paused.discard(identity)
                self._enabled.add(identity)
                self.store.state(identity, 'RUNNING', '')
                self._wake.set()
                return
            if identity in self._enabled or any(key[0] == identity for key in self._active):
                raise ValueError('This batch is already running.')
            if not self.store.summary(identity)['total']:
                raise ValueError('Add images or prompts before starting.')
            lease = GroupLease(self.store.folder(identity))
            try:
                meta = self.store.metadata(identity)
                try:
                    self.validate(meta)
                except Exception as error:
                    self.store.state(identity, 'PAUSED', str(error))
                    raise ValueError(str(error)) from error
                self.store.recover(identity, retry_failed=retry_failed)
                stage = self.store.next_queued_phase(identity)
                requested = self._requested(meta, stage=stage)
                self.store.state(identity, 'RUNNING', workers=requested)
                self._leases[identity] = lease
                self._enabled.add(identity)
                self._paused.discard(identity)
                self._prepared.discard(identity)
                self._cancel[identity] = threading.Event()
                if self.background and (self._thread is None or not self._thread.is_alive()):
                    self._thread = threading.Thread(target=self._loop, daemon=True, name='batch-scheduler')
                    self._thread.start()
                self._wake.set()
            except BaseException:
                self._enabled.discard(identity)
                self._leases.pop(identity, None)
                self._cancel.pop(identity, None)
                lease.close()
                raise

    def generate_3d(self, identity: str, *, item_ids: list[str] | None = None,
                    mode: str | None = None, workers: int | None = None,
                    manual_override: bool | None = None, settings: dict | None = None) -> dict:
        with self._lock:
            if self._stop.is_set():
                raise ValueError('The batch scheduler is stopping. Reopen the backend before starting 3D generation.')
            if identity in self._enabled or any(key[0] == identity for key in self._active):
                raise ValueError('This batch is already running.')
            lease = GroupLease(self.store.folder(identity))
            try:
                meta = self.store.metadata(identity)
                merged_settings = dict(meta['settings'])
                if settings:
                    normalized = dict(settings)
                    if 'octree_resolution' in normalized and 'octree_res' not in normalized:
                        normalized['octree_res'] = normalized.pop('octree_resolution')
                    for key in ('steps', 'guidance', 'octree_res', 'generate_texture', 'cadfit',
                                'surface_finish', 'surface_finish_options', 'concept_model'):
                        if key in normalized and normalized[key] is not None:
                            merged_settings[key] = normalized[key]
                next_mode = mode or meta['mode']
                next_override = meta['manual_override'] if manual_override is None else bool(manual_override)
                next_workers = meta['requested_workers'] if workers is None else max(1, min(MAX_WORKERS, int(workers)))
                candidate_meta = {**meta, 'settings': merged_settings, 'mode': next_mode,
                                  'requested_workers': next_workers, 'manual_override': next_override}
                try:
                    self.validate(candidate_meta)
                except Exception as error:
                    self.store.state(identity, 'PAUSED', str(error))
                    raise ValueError(str(error)) from error
                self.store.update_metadata(identity, settings=merged_settings, mode=next_mode,
                                           requested_workers=next_workers, manual_override=next_override)
                self.store.queue_for_mesh(identity, item_ids)
                requested = self._requested(candidate_meta, stage='mesh')
                self.store.state(identity, 'RUNNING', '', workers=requested)
                self._leases[identity] = lease
                self._enabled.add(identity)
                self._paused.discard(identity)
                self._prepared.discard(identity)
                self._cancel[identity] = threading.Event()
                if self.background and (self._thread is None or not self._thread.is_alive()):
                    self._thread = threading.Thread(target=self._loop, daemon=True, name='batch-scheduler')
                    self._thread.start()
                self._wake.set()
                return self.store.summary(identity)
            except BaseException:
                self._enabled.discard(identity)
                self._leases.pop(identity, None)
                self._cancel.pop(identity, None)
                lease.close()
                raise

    def pause(self, identity: str):
        """Hold new dispatches; keep queued rows and let owned workers finish."""
        with self._lock:
            summary = self.store.summary(identity)
            if identity not in self._enabled:
                if summary['status'] in ('PAUSED', 'PAUSING'):
                    return
                raise ValueError('This batch is not running.')
            self._enabled.discard(identity)
            self._paused.add(identity)
            active = any(key[0] == identity for key in self._active)
            self.store.state(identity, 'PAUSING' if active else 'PAUSED',
                             'Finishing current items; remaining work is paused.' if active else 'Queue paused.')
            if not active:
                self._release_group(identity)
            self._wake.set()

    def cancel(self, identity: str):
        self.store.summary(identity)  # Validate before creating cancellation state.
        with self._lock:
            if identity not in self._leases:
                self._leases[identity] = GroupLease(self.store.folder(identity))
            self._enabled.discard(identity)
            self._paused.discard(identity)
            self._cancel.setdefault(identity, threading.Event()).set()
            with self.store.db(identity) as db:
                db.execute("UPDATE items SET status='CANCELLED',progress=0,stage='' WHERE status='QUEUED'")
            active = any(key[0] == identity for key in self._active)
            self.store.state(identity, 'CANCELLING' if active else 'CANCELLED')
            if not active:
                self._release_group(identity)
            self._wake.set()

    @staticmethod
    def _notify_batch_ready(identity: str, summary: dict, final_status: str) -> None:
        from genie3d_api.notifications_store import emit_notification
        counts = summary.get('counts') or {}
        name = summary.get('name') or 'Batch project'
        succeeded = int(counts.get('SUCCEEDED', 0))
        concepts = int(counts.get('CONCEPT_READY', 0))
        failed = int(counts.get('FAILED', 0))
        if final_status == 'AWAITING_3D':
            title = f'{name} concepts ready'
            message = f'{concepts} concept' + ('s' if concepts != 1 else '') + ' ready for 3D generation.'
            severity = 'warning' if failed else 'success'
        else:
            title = f'{name} ready'
            parts = [f'{succeeded} completed']
            if failed:
                parts.append(f'{failed} failed')
            message = ', '.join(parts) + '.'
            severity = 'warning' if failed else 'success'
        emit_notification(
            category='batch',
            severity=severity,
            title=title,
            message=message,
            action_kind='open_batch',
            action_target=identity,
            dedupe_key=f'batch-done:{identity}:{final_status}',
        )

    def _release_group(self, identity):
        lease = self._leases.pop(identity, None)
        if lease:
            lease.close()

    def _requested(self, meta, snapshot=None, *, stage: str = 'full'):
        if meta['mode'] != 'parallel':
            return 1
        if meta['manual_override']:
            return max(1, min(MAX_WORKERS, int(meta['requested_workers'])))
        cap = capacity(meta['settings'], meta['input_kind'], snapshot or self.snapshot(),
                       self.store.root / 'parallel-profiles.json', stage=stage)
        estimated = int(cap['estimated_capacity'])
        requested = int(meta.get('requested_workers') or 1)
        upper = requested if requested > 1 else estimated
        return max(1, min(MAX_WORKERS, upper, estimated))

    def _execute(self, identity, item, metadata, device, cancel):
        from genie3d_api.isolated_worker import run_isolated
        from genie3d_api.error_formatter import ReconstructionWorkerCrash
        last_log, last_progress = [0.0], [-1.0]
        milestone_prefixes = (
            'Starting', 'Preparing', 'Generating concept image', 'Generating image',
            'Decoding image', 'Concept image ready', 'Isolating subject',
            'Generating Hunyuan', 'Saving child project', 'Native worker crash',
        )
        def update(value=None, message=None, force_stage=False):
            now = time.monotonic()
            values = {}
            if value is not None:
                bounded = max(last_progress[0], max(0, min(1, value)))
                if bounded > last_progress[0]:
                    values['progress'] = bounded
                    last_progress[0] = bounded
            if message is not None:
                text = str(message).strip()
                if text and not text.startswith('Host memory telemetry:') and (force_stage or now - last_log[0] >= .4):
                    values['stage'] = text[-320:]
                    last_log[0] = now
            if values:
                self.store.update_item(identity, item['id'], **values)
        def log(message):
            # Real diffusion output arrives between coarse stage callbacks.
            # Log throttling must never suppress a distinct progress event or stage milestone.
            text = str(message).strip()
            match = re.search(r'(\d+)%', text) if 'Diffusion' in text else None
            update(message=text, value=.44 + .35 * min(1, int(match[1]) / 100) if match else None,
                   force_stage=text.startswith(milestone_prefixes))
        def check():
            if cancel.is_set() or self._stop.is_set():
                raise BatchCancelled('Batch item cancelled. Resume restarts this item.')
        def dispatch(threads):
            check()
            return run_isolated('genie3d_api.batch_worker:run_item',
                args=[str(self.store.folder(identity)), item, metadata['settings']],
                log=log, progress=lambda value: update(value=value),
                check_cancel=check, work_dir=self.store.folder(identity) / 'workers', cuda_device=device, cpu_threads=threads)
        try:
            return dispatch(2)
        except ReconstructionWorkerCrash:
            check()
            # Mirror Fusion's bounded native-crash retry after tree cleanup,
            # preserving the original attempt and exactly the same seed/settings.
            item = {**item, 'attempt': item['attempt'] + 1}
            self.store.update_item(identity, item['id'], attempt=item['attempt'], progress=0,
                                   stage='Native worker crash; retrying once with one CPU thread.')
            last_progress[0] = -1
            return dispatch(1)

    def tick(self):
        """One scheduler step, also used by deterministic lifecycle tests."""
        with self._lock:
            for key, (future, owner) in list(self._active.items()):
                if not future.done():
                    continue
                identity, item_id = key
                try:
                    result = future.result()
                    if isinstance(result, dict) and result.get('phase') == 'concepts':
                        self.store.update_item(identity, item_id, status='CONCEPT_READY', result=result, progress=1, stage='Concept image ready')
                    else:
                        self.store.update_item(identity, item_id, status='SUCCEEDED', result=result, progress=1, stage='Saved')
                except BatchCancelled as error:
                    self.store.update_item(identity, item_id, status='CANCELLED', progress=0, error=str(error))
                except Exception as error:
                    from genie3d_api.error_formatter import ReconstructionResourceError
                    message = str(error)
                    self.store.update_item(identity, item_id, status='FAILED', progress=0, error=message[-2000:])
                    if isinstance(error, ReconstructionResourceError) or any(t in message.lower() for t in ('out of memory', 'cuda oom', 'paging-file')):
                        # Resource failures lower concurrency, never quality.
                        self.store.state(identity, workers=1, message='Memory pressure reduced parallel processing to tandem. Retry failed items when ready.')
                        from genie3d_api.notifications_store import emit_notification
                        emit_notification(
                            category='batch',
                            severity='warning',
                            title='Batch reduced to tandem',
                            message='Memory pressure reduced parallel processing to tandem. Retry failed items when ready.',
                            action_kind='open_batch',
                            action_target=identity,
                            dedupe_key=f'batch-oom:{identity}',
                        )
                finally:
                    # run_isolated has reaped the complete owned process tree
                    # before this future returns; only now can its lease end.
                    self.hardware.release(owner)
                    del self._active[key]
                if identity not in self._enabled and not any(k[0] == identity for k in self._active):
                    state = 'CANCELLED'
                    summary = self.store.summary(identity)
                    if identity in self._paused:
                        state = 'PAUSED' if summary['counts'].get('QUEUED') else ('AWAITING_3D' if summary['counts'].get('CONCEPT_READY') else 'COMPLETED')
                    self.store.state(identity, state)
                    if state in ('COMPLETED', 'AWAITING_3D'):
                        self._notify_batch_ready(identity, summary, state)
                    if state != 'PAUSED':
                        self._paused.discard(identity)
                    if not self._stop.is_set():
                        self._release_group(identity)

            for identity in list(self._enabled):
                summary = self.store.summary(identity)
                running = sum(k[0] == identity for k in self._active)
                if not summary['counts'].get('QUEUED'):
                    if running == 0:
                        final_status = 'AWAITING_3D' if summary['counts'].get('CONCEPT_READY') else 'COMPLETED'
                        self.store.state(identity, final_status)
                        self._notify_batch_ready(identity, summary, final_status)
                        self._enabled.discard(identity)
                        self._release_group(identity)
                    continue
                # Keep this run's target fixed while workers own memory. Live
                # free capacity excludes running workers, so recomputing it as
                # the total target would starve a second GPU. Admission below
                # checks remaining capacity; resource downgrades persist here.
                effective = summary['effective_workers']
                if running >= effective:
                    continue
                if identity not in self._prepared:
                    if any(k[0] != identity for k in self._active):
                        # Another batch worker already cleared in-process API models
                        # and holds the shared hardware boundary; skip exclusive prep
                        # so multi-GPU systems can admit and single-GPU systems report
                        # the active-batch wait reason below.
                        self._prepared.add(identity)
                    else:
                        owner = f'batch-prepare-{identity}'
                        if not self.hardware.acquire_exclusive(owner):
                            other = any(not r.exclusive for r in self.hardware.reservations())
                            wait_msg = 'Waiting for another active batch to finish.' if other else 'Waiting for interactive generation to finish.'
                            if summary['message'] != wait_msg or summary['status'] != 'WAITING':
                                self.store.state(identity, 'WAITING', wait_msg)
                            continue
                        try:
                            self.cleanup()
                            self._prepared.add(identity)
                        finally:
                            self.hardware.release(owner)
                stage = self.store.next_queued_phase(identity)
                ram, vram = resource_envelope(summary['settings'], summary['input_kind'], stage=stage)
                sole_vram = sole_worker_vram(summary['settings'], summary['input_kind'], stage=stage)
                snap = self.snapshot()
                admitted = False
                reason = 'Waiting for a CUDA GPU and sufficient free memory.'
                for device in sorted(snap['devices'], key=lambda d: d['free_mb'], reverse=True):
                    self._owner_seq += 1
                    owner = f'batch-{identity}-{self._owner_seq}'
                    admitted, reason = self.hardware.acquire_batch(
                        owner, device['id'], ram, vram, snap, max_workers=MAX_WORKERS, sole_vram_mb=sole_vram)
                    if admitted:
                        break
                if not admitted:
                    other_active = next((k[0] for k in self._active if k[0] != identity), None)
                    if other_active is not None:
                        try:
                            other_name = self.store.metadata(other_active).get('name') or 'another batch'
                        except Exception:
                            other_name = 'another batch'
                        reason = f'Waiting for active batch "{other_name}" to finish.'
                    if running == 0 and (summary['message'] != reason or summary['status'] != 'WAITING'):
                        self.store.state(identity, 'WAITING', reason)
                    continue
                item = self.store.claim(identity)
                if item is None:
                    self.hardware.release(owner)
                    continue
                self.store.state(identity, 'RUNNING', summary['message'] if 'reduced' in summary['message'] else '', workers=effective)
                try:
                    future = self._pool.submit(self.execute, identity, item, summary, device['id'], self._cancel[identity])
                    future.add_done_callback(lambda _: self._wake.set())
                    self._active[(identity, item['id'])] = (future, owner)
                except BaseException:
                    self.hardware.release(owner)
                    self.store.update_item(identity, item['id'], status='QUEUED', stage='')
                    raise

    def _loop(self):
        while not self._stop.is_set():
            try:
                self.tick()
            except Exception as error:
                # A metadata/drive error pauses admission, not the API server.
                for identity in list(self._enabled):
                    try:
                        self.store.state(identity, 'WAITING', f'Queue needs attention: {error}')
                    except Exception:
                        pass
            self._wake.wait(.5)
            self._wake.clear()

    def close(self):
        self._stop.set()
        self._wake.set()
        for event in self._cancel.values():
            event.set()
        if self._thread:
            self._thread.join(timeout=3)
        resumable = list(self._enabled)
        self._enabled.clear()
        self._pool.shutdown(wait=True, cancel_futures=True)
        # Persist any finished/cancelled item and release reservations before
        # shutdown completes. Active groups remain resumable on next startup.
        self.tick()
        for identity in resumable:
            self.store.state(identity, 'INTERRUPTED', 'Generation stopped at shutdown; unfinished items resume on startup.')
        for identity in list(self._leases):
            self._release_group(identity)


_manager = None
_manager_lock = threading.Lock()


def get_manager() -> BatchScheduler:
    global _manager
    with _manager_lock:
        if _manager is None or _manager._stop.is_set():
            root = Path.home() / 'Documents' / 'Genie 3D' / 'Projects' / 'Groups'
            _manager = BatchScheduler(BatchStore(root))
        return _manager
