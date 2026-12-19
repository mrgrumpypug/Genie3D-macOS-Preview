"""Installed builds keep user data outside the uninstallable application directory."""
import os
import json
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1]
PACKAGED = bool(os.environ.get('GENIE_DATA_DIR'))
DATA = Path(os.environ.get('GENIE_DATA_DIR', str(SOURCE)))
try:
    _existing = json.loads((DATA / 'model-roots.json').read_text()).get('existingRoot') if PACKAGED else None
except (OSError, ValueError):
    _existing = None
MODEL_ROOT = Path(_existing) if _existing else DATA
WEIGHTS = MODEL_ROOT / 'models' / 'weights'
HUNYUAN_WEIGHTS = MODEL_ROOT / 'Hunyuan3D-weights'
OUTPUT = DATA / 'output'


def cache(name, legacy_root=None):
    if PACKAGED:
        if _existing:
            candidates = [MODEL_ROOT / 'genie3d_api' / 'models' / name, MODEL_ROOT / 'models' / name]
            for path in candidates:
                if path.is_dir():
                    return path
        return DATA / 'caches' / name
    return Path(legacy_root or SOURCE) / 'models' / name


def model_location(repository, cache_dir):
    if not PACKAGED:
        return repository
    lock = json.loads((SOURCE / 'distribution' / 'model-lock.json').read_text())
    model = next(m for m in lock if m['repository'] == repository)
    path = Path(cache_dir) / ('models--' + repository.replace('/', '--')) / 'snapshots' / model['revision']
    if not path.is_dir():
        raise FileNotFoundError(f'{repository} is not installed. Open AI setup.')
    return str(path)
