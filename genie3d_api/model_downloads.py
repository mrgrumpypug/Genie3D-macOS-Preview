"""Optional model installation. Downloads never load models or reserve the GPU."""
import threading
import json
from pathlib import Path

from fastapi import APIRouter, HTTPException

from .runtime_paths import WEIGHTS
from .orchestrator.manifest_registry import get_manifest
from .orchestrator.installation import inspect_installation
from .orchestrator.runtime_registry import inspect_runtime


class InstallationError(ValueError):
    """A local diagnostic safe to show without exposing download URLs."""


def install_model(manifest, weights_root=WEIGHTS, report=lambda message: None, snapshot=None):
    """Resume Hub downloads in the same storage inspected by preflight/runtime."""
    runtime = inspect_runtime(manifest)
    if not runtime['adapter_available']:
        raise ValueError('Installation unavailable: this model has no supported runtime in this app. ' +
                         (runtime.get('runtime_reason') or ''))
    # Validate identifiers and requirements before creating any directory.
    inspect_installation(manifest, weights_root)
    spec = manifest.get('installation', {})
    if not spec.get('repository') or not spec.get('required_files'):
        raise ValueError('Model download requirements are not configured.')
    if snapshot is None:
        from huggingface_hub import snapshot_download
        snapshot = snapshot_download
    target = Path(weights_root) / manifest['model']['id']
    target.mkdir(parents=True, exist_ok=True)
    report('Downloading model files. Existing completed files will be reused.')
    snapshot(repo_id=spec['repository'], revision=spec.get('revision'),
             local_dir=str(target), allow_patterns=spec.get('allow_patterns'))
    for extra in spec.get('extras', []):
        destination = (target / extra['subdirectory']).resolve()
        if not destination.is_relative_to(target.resolve()):
            raise ValueError('Invalid model dependency directory.')
        report('Downloading required model components.')
        snapshot(repo_id=extra['repository'], revision=extra.get('revision'),
                 local_dir=str(destination), allow_patterns=extra.get('allow_patterns'))
    for shared in spec.get('shared_components', []):
        component = get_manifest(shared['model'])
        if not component:
            raise InstallationError('A required shared model component is not configured.')
        # inspect_installation validates the sibling model identifier first.
        inspect_installation(component, weights_root)
        source = component['installation']
        report('Downloading shared tokenizer, scheduler and VAE components.')
        snapshot(repo_id=source['repository'], revision=source.get('revision'),
                 local_dir=str(Path(weights_root) / shared['model']),
                 allow_patterns=shared['allow_patterns'])
    # Same fixed 9B GGUF transformer metadata used by the existing CLI/adapter.
    # The GGUF repository does not consistently ship a Diffusers config.
    if manifest['model']['id'] == 'flux2-klein-9b' and not (target / 'config.json').exists():
        config = {
            '_class_name': 'Flux2Transformer2DModel', '_diffusers_version': '0.37.0.dev0',
            'attention_head_dim': 128, 'axes_dims_rope': [32, 32, 32, 32],
            'eps': 1e-06, 'guidance_embeds': False, 'in_channels': 128,
            'joint_attention_dim': 12288, 'mlp_ratio': 3.0, 'num_attention_heads': 32,
            'num_layers': 8, 'num_single_layers': 24, 'out_channels': None,
            'patch_size': 1, 'rope_theta': 2000, 'timestep_guidance_channels': 256,
        }
        temporary = target / 'config.json.installing'
        temporary.write_text(json.dumps(config, indent=2), encoding='utf-8')
        temporary.replace(target / 'config.json')
    report('Verifying required files and weight shards.')
    result = inspect_installation(manifest, weights_root)
    if not result['installed']:
        raise InstallationError('Download incomplete. Missing: ' + ', '.join(result['missing']))
    return result


class ModelDownloads:
    def __init__(self, installer=install_model):
        self.installer = installer
        self.lock = threading.Lock()
        self.jobs = {}
        self.active = None

    def status(self, model_id):
        with self.lock:
            return dict(self.jobs.get(model_id, {'model_id': model_id, 'state': 'idle', 'message': ''}))

    def start(self, manifest):
        model_id = manifest['model']['id']
        runtime = inspect_runtime(manifest)
        if not runtime['adapter_available']:
            raise ValueError('Installation unavailable: this model has no supported runtime in this app. ' +
                             (runtime.get('runtime_reason') or ''))
        with self.lock:
            if self.active:
                if self.active == model_id:
                    return dict(self.jobs[model_id])
                raise RuntimeError('Another model is downloading. Wait for it to finish.')
            self.active = model_id
            self.jobs[model_id] = {'model_id': model_id, 'state': 'downloading', 'message': 'Preparing download.'}
            initial = dict(self.jobs[model_id])
        threading.Thread(target=self._run, args=(manifest,), daemon=True, name='model-download').start()
        return initial

    def _run(self, manifest):
        model_id = manifest['model']['id']
        def report(message):
            with self.lock:
                self.jobs[model_id]['message'] = message
        try:
            self.installer(manifest, report=report)
            state, message = 'complete', 'Files installed and verified. Model loading has not been tested.'
        except Exception as cause:
            # Do not return Hub exception strings: they can include signed URLs/tokens.
            state, message = 'failed', ('Installation failed. Check free disk space, your connection and repository access. '
                                        'Completed files are retained; Retry resumes the download.')
            if isinstance(cause, InstallationError):
                message = str(cause)
            elif type(cause).__name__ in ('GatedRepoError', 'RepositoryNotFoundError'):
                message = 'Model repository is unavailable or requires access approval. Check access in your Hugging Face account, then Retry.'
            elif isinstance(cause, OSError) and cause.errno == 28:
                message = 'Not enough disk space to install this model. Free space and Retry; completed files are retained.'
        finally:
            with self.lock:
                self.jobs[model_id].update(state=state, message=message)
                self.active = None
            from genie3d_api.notifications_store import emit_notification
            display_name = (manifest.get('display') or {}).get('name') or model_id
            emit_notification(
                category='model',
                severity='success' if state == 'complete' else 'error',
                title=f'{display_name} installed' if state == 'complete' else f'{display_name} installation failed',
                message=message,
                dedupe_key=f'model-install:{model_id}:{state}',
            )


downloads = ModelDownloads()
router = APIRouter(prefix='/models', tags=['model installation'])


def known_model(model_id):
    manifest = get_manifest(model_id)
    if not manifest:
        raise HTTPException(404, 'Unknown model.')
    return manifest


@router.get('/{model_id}/installation')
def installation_status(model_id: str):
    known_model(model_id)
    return downloads.status(model_id)


@router.post('/{model_id}/installation', status_code=202)
def start_installation(model_id: str):
    manifest = known_model(model_id)
    try:
        return downloads.start(manifest)
    except (ValueError, RuntimeError) as cause:
        raise HTTPException(409, str(cause)) from cause
