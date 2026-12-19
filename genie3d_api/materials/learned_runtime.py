"""File-only readiness inspection and owned dispatch for the trained backend."""
from __future__ import annotations

import json
from pathlib import Path
import tempfile
import time

import numpy as np

from .mio_library import SEMANTIC_CLASS_ORDER

REVISION = '981d72eee2bc526b1c72fb37460445c59d25fd0e'
RAW_CLASSES = ('background', 'rubber', 'metal brushed', 'metal foil', 'rust metal',
               'paint roll', 'glass', 'leather', 'wood rough', 'wood slice',
               'fabric felt', 'fabric lace', 'plastic composite', 'brick',
               'concrete coarse', 'clay terracotta', 'porcelain', 'flower', 'leaf', 'other')
# Authors' 20-class checkpoint -> app slots. Unsupported masonry/vegetation
# remain Unknown rather than being relabeled as an unrelated material.
RAW_TO_SEMANTIC = ('unknown', 'rubber', 'metal', 'metal', 'metal', 'painted_metal',
                   'glass', 'skin', 'wood', 'wood', 'fabric', 'fabric', 'plastic',
                   'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown')


def inspect_runtime(root: Path):
    """Do not import Torch or load checkpoint tensors from a capability request."""
    try:
        manifest = json.loads((root / 'runtime.json').read_text())
        qualification = json.loads((root / 'qualification.json').read_text())
        if (manifest['source_revision'] != REVISION or qualification['status'] != 'passed'
                or qualification['source_revision'] != REVISION
                or qualification['category'] != manifest['default_category']
                or manifest['default_category'] not in manifest['categories']):
            return None
        workspace = Path(__file__).resolve().parents[2]
        python = (workspace / manifest['python']).resolve()
        if not python.is_file() or not (root / 'source/SAM.py').is_file():
            return None
        artifacts = json.loads((root / 'artifacts.json').read_text())
        for category in manifest['categories']:
            for filename in ('ckpt.pth', f'3D_texture_{category}.py'):
                path = root / 'work_dir' / category / filename
                entry = next(item for item in artifacts['files']
                             if item['file'].replace('\\', '/') == path.relative_to(root).as_posix())
                if path.stat().st_size != entry['bytes']:
                    return None
                if (category == manifest['default_category'] and filename == 'ckpt.pth'
                        and entry['sha256'] != qualification['checkpoint_sha256']):
                    return None
        return {**manifest, 'python_absolute': str(python)}
    except (OSError, KeyError, ValueError, TypeError, StopIteration):
        return None


def predict(root: Path, reference: str, category: str, *, log, check_cancel):
    from genie3d_api.isolated_worker import run_isolated

    runtime = inspect_runtime(root)
    if runtime is None:
        raise RuntimeError('Trained material runtime is not qualified')
    if category not in runtime['categories']:
        raise ValueError('Material category unavailable')
    started = time.monotonic()
    last_message = started
    def poll():
        nonlocal last_message
        check_cancel()
        now = time.monotonic()
        if now - last_message >= 5:
            log(f'[MaterialSeg3D] Trained worker active ({now - started:.0f}s).')
            last_message = now

    with tempfile.TemporaryDirectory(prefix='genie-materialseg-') as directory:
        output = Path(directory) / 'prediction.npz'
        report = run_isolated('genie3d_api.materials.learned_worker:infer_reference',
            kwargs={'weights_root': str(root), 'category': category,
                    'input_path': reference, 'output_path': str(output)},
            python_executable=runtime['python_absolute'], work_dir=directory,
            timeout_s=180, check_cancel=poll, log=log)
        with np.load(output, allow_pickle=False) as data:
            raw, confidence = data['labels'].copy(), data['confidence'].copy()
        if (raw.ndim != 2 or confidence.shape != raw.shape
                or not np.issubdtype(raw.dtype, np.integer) or np.any(raw < 0)
                or np.any(raw >= len(RAW_TO_SEMANTIC)) or not np.isfinite(confidence).all()
                or np.any(confidence < 0) or np.any(confidence > 1)):
            raise ValueError('Invalid trained prediction schema')
        lookup = np.array([SEMANTIC_CLASS_ORDER.index(name) for name in RAW_TO_SEMANTIC], dtype=np.int32)
        labels = lookup[raw]
        labels[confidence < 0.5] = SEMANTIC_CLASS_ORDER.index('unknown')
        report['low_confidence_fraction'] = float(np.mean(confidence < 0.5))
        report['unsupported_raw_classes_map_to_unknown'] = True
        return labels, report
