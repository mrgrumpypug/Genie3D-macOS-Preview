"""Local manifest catalog; adding a model never requires a UI catalog edit."""
from pathlib import Path
from typing import Optional
import yaml

_MANIFESTS_DIR = Path(__file__).resolve().parents[2] / 'models' / 'manifests'
MANIFEST_CATALOG: dict[str, dict] = {}
MODEL_TIERS: dict[str, dict] = {}


def load_manifest(file_path: Path) -> Optional[dict]:
    with file_path.open(encoding='utf-8') as stream:
        data = yaml.safe_load(stream)
    if not isinstance(data, dict) or not isinstance(data.get('model'), dict):
        raise ValueError(f'Invalid manifest: {file_path.name}')
    model_id = data['model'].get('id')
    if not isinstance(model_id, str) or not model_id or any(c not in 'abcdefghijklmnopqrstuvwxyz0123456789-_' for c in model_id):
        raise ValueError(f'Invalid model identifier in {file_path.name}')
    return data


def reload_catalog() -> dict[str, dict]:
    catalog = {}
    for path in sorted(_MANIFESTS_DIR.glob('*.yaml')):
        manifest = load_manifest(path)
        model_id = manifest['model']['id']
        if model_id in catalog:
            raise ValueError(f'Duplicate model identifier: {model_id}')
        catalog[model_id] = manifest
    MANIFEST_CATALOG.clear()
    MANIFEST_CATALOG.update(catalog)
    MODEL_TIERS.clear()
    MODEL_TIERS.update({mid: m.get('display', {'name': mid, 'tier': 'Experimental', 'description': ''}) for mid, m in catalog.items()})
    return MANIFEST_CATALOG


def get_manifest(model_id: str) -> Optional[dict]:
    if not MANIFEST_CATALOG:
        reload_catalog()
    return MANIFEST_CATALOG.get(model_id)


def list_manifests() -> list[dict]:
    if not MANIFEST_CATALOG:
        reload_catalog()
    return sorted(MANIFEST_CATALOG.values(), key=lambda m: m.get('display', {}).get('order', 99))
