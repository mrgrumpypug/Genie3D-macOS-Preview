"""Read-only installation checks. Downloaded never means loaded or GPU-ready."""
import json
from pathlib import Path

from genie3d_api.runtime_paths import WEIGHTS as ROOT


def inspect_installation(manifest: dict, weights_root: Path = ROOT) -> dict:
    model_id = manifest['model']['id']
    if not model_id or Path(model_id).name != model_id or '/' in model_id or '\\' in model_id:
        raise ValueError('Invalid model identifier')
    directory = weights_root / model_id
    requirements = manifest.get('installation', {}).get('required_files', [])
    if not requirements:
        return {'installed': False, 'state': 'NOT_INSTALLED', 'missing': ['Installation requirements are not defined']}
    missing = []
    for shared in manifest.get('installation', {}).get('shared_components', []):
        component = {'model': {'id': shared['model']},
                     'installation': {'required_files': shared['required_files']}}
        result = inspect_installation(component, weights_root)
        missing.extend(shared['model'] + ': ' + name for name in result['missing'])
    for pattern in requirements:
        if Path(pattern).is_absolute() or '..' in Path(pattern).parts:
            raise ValueError('Installation paths must remain inside model storage')
        matches = [p for p in directory.glob(pattern) if p.is_file() and p.stat().st_size > 0]
        if not matches:
            missing.append(pattern)
    # A sharded component is incomplete until every shard named by its index exists.
    for index in directory.glob('**/*.index.json') if directory.exists() else []:
        try:
            data = json.loads(index.read_text(encoding='utf-8'))
            for name in set(data.get('weight_map', {}).values()):
                path = (index.parent / name).resolve()
                if not path.is_relative_to(directory.resolve()) or not path.is_file() or not path.stat().st_size:
                    missing.append(str(index.relative_to(directory)) + ': ' + name)
        except (ValueError, OSError, TypeError):
            missing.append(str(index.relative_to(directory)))
    # Hugging Face commits finished files atomically. Temporary downloads never count.
    return {'installed': not missing, 'state': 'DOWNLOADED' if not missing else 'NOT_INSTALLED', 'missing': missing}
