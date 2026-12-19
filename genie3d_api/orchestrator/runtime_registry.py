"""Lightweight runtime capability registry, independent of downloaded checkpoints."""
RUNTIME_ADAPTERS = {
    'flux2-klein': {'capability': 'text_to_image', 'execution_path': 'reference'},
    'flux2-klein-gguf': {'capability': 'text_to_image', 'execution_path': 'reference'},
    'da3-reconstruction': {'capability': 'unordered_photos_to_mesh', 'execution_path': 'mesh'},
    'sdcpp': {'capability': 'text_to_image', 'execution_path': 'reference'},
}


def inspect_runtime(manifest: dict) -> dict:
    adapter_id = manifest.get('model', {}).get('adapter_id')
    adapter = RUNTIME_ADAPTERS.get(adapter_id)
    unavailable = manifest.get('availability', {}).get('state') == 'UNAVAILABLE'
    return {
        'adapter_id': adapter_id,
        'adapter_available': bool(adapter) and not unavailable,
        'runtime_state': 'REGISTERED' if adapter and not unavailable else 'UNAVAILABLE',
        'runtime_reason': manifest.get('availability', {}).get('reason') if unavailable else
            None if adapter else 'Runtime adapter is not implemented for this model; downloaded weights alone cannot run.',
        'execution_path': adapter['execution_path'] if adapter else None,
    }


def require_reference_adapter(manifest: dict) -> str:
    runtime = inspect_runtime(manifest)
    if not runtime['adapter_available'] or runtime['execution_path'] != 'reference':
        raise ValueError(runtime['runtime_reason'] or 'This model does not generate text references.')
    return runtime['adapter_id']
