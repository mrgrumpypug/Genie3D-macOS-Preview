"""Lightweight model catalog imports; GPU runtime is initialized only on demand."""
from .manifest_registry import load_manifest, list_manifests, get_manifest, MANIFEST_CATALOG

__all__ = ['load_manifest', 'list_manifests', 'get_manifest', 'MANIFEST_CATALOG',
           'check_memory_availability', 'get_all_preflight_statuses', 'ModelOrchestrator', 'get_orchestrator']


def __getattr__(name):
    if name in ('check_memory_availability', 'get_all_preflight_statuses'):
        from . import preflight
        return getattr(preflight, name)
    if name in ('ModelOrchestrator', 'get_orchestrator'):
        from . import model_orchestrator
        return getattr(model_orchestrator, name)
    raise AttributeError(name)
