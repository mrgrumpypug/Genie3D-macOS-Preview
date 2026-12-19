"""Resolve local surface workers without loading generation models."""
from pathlib import Path
import os
import sys
import hashlib
import json
from functools import lru_cache

ROOT = Path(__file__).resolve().parents[2]


@lru_cache(maxsize=8)
def verify_bundle(stamps):
    bundled=ROOT/'runtime'/'surfaces'
    try:
        record=json.loads((bundled/'runtime.json').read_text(encoding='utf-8'))
        expected={'genie-surface-kernel.exe','genie-surface-fit.exe','precision.exe','Instant Meshes.exe'}
        if record.get('version')!=1 or set(record.get('files',{}))!=expected:return 'Invalid surface runtime inventory'
        for name,digest in record['files'].items():
            if hashlib.sha256((bundled/name).read_bytes()).hexdigest()!=digest:return 'Surface runtime integrity failure: '+name
    except (OSError,ValueError,TypeError):return 'Surface runtime inventory is missing or invalid'
    return None


def bundle_error():
    bundled=ROOT/'runtime'/'surfaces'
    if not bundled.is_dir():return None
    files=[bundled/name for name in ('runtime.json','genie-surface-kernel.exe','genie-surface-fit.exe','precision.exe','Instant Meshes.exe')]
    return verify_bundle(tuple((p.name,p.stat().st_mtime_ns,p.stat().st_size) if p.is_file() else (p.name,0,0) for p in files))


def paths():
    bundled = ROOT / 'runtime' / 'surfaces'
    def first(*items):
        return next((Path(p) for p in items if p and Path(p).is_file()), None)
    blender = first(os.environ.get('GENIE_SURFACE_BLENDER'), bundled / 'blender.exe',
                    *sorted(Path('C:/Program Files/Blender Foundation').glob('Blender */blender.exe'), reverse=True))
    resolved = {
        'kernel': first(bundled / 'genie-surface-kernel.exe', ROOT / 'tools/surface-kernel/target/release/genie-surface-kernel.exe'),
        'fit': first(bundled / 'genie-surface-fit.exe', ROOT / 'output/experiments/surface-fit-build/Release/genie-surface-fit.exe'),
        'precision': first(bundled / 'precision.exe', ROOT / 'tools/surface-kernel/target/release/precision.exe'),
        'blender': blender,
        'python': first(bundled / 'python.exe', ROOT / 'output/experiments/cadfit-runtime/Scripts/python.exe'),
        'layout_script': first(bundled / 'quad_layout.py', ROOT / 'tools/surface-fit/quad_layout.py'),
        'instant': first(bundled / 'Instant Meshes.exe',ROOT / 'output/experiments/instant-meshes-binary-v1/Instant Meshes.exe'),
    }
    if resolved['python'] is None:
        import importlib.util
        if all(importlib.util.find_spec(name) is not None for name in ('numpy','scipy','trimesh','rtree','psutil')):
            resolved['python'] = Path(sys.executable)
    return resolved


def capabilities():
    resolved = paths()
    integrity=bundle_error()
    missing = [name for name in ('kernel','fit','precision','python') if resolved[name] is None]
    if resolved['instant'] is None and (resolved['blender'] is None or resolved['layout_script'] is None):missing.append('layout')
    return {'version': 1, 'available': not missing and not integrity, 'reason': integrity or ('Missing surface runtime: ' + ', '.join(missing) if missing else None),
            'engine': 'Truck + quadfit / Instant Meshes', 'experimental': True,
            'supports': ['analytic', 'freeform', 'control_editing', 'precision'], 'missing': missing}


def require_runtime():
    status = capabilities()
    if not status['available']:
        raise RuntimeError(status['reason'])
    return paths()
