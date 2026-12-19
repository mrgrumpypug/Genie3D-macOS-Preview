"""Build an allowlisted, weight-free Windows payload; never alter development data."""
import hashlib
import argparse
import json
import shutil
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if __package__ in (None,''):sys.path.insert(0,str(ROOT))
STAGE = ROOT / 'distribution' / 'stage'
PYTHON_URL = 'https://www.python.org/ftp/python/3.14.6/python-3.14.6-embed-amd64.zip'
PYTHON_SHA256 = 'df901e84a896ff1ee720ad03377e0c8d8c2244fda79808aeeaff6316df1cb75c'
EXTENSIONS = {'.py', '.yaml', '.yml', '.json', '.txt', '.md', '.glsl', '.vert', '.frag'}


def copy_source(source, destination, exclude=()):
    for path in source.rglob('*'):
        if any(p in {'.git', '__pycache__', 'node_modules'} for p in path.relative_to(source).parts):
            continue
        if path.relative_to(source).parts[0] in exclude:
            continue
        if path.is_file() and (path.suffix in EXTENSIONS or path.name in {'LICENSE', 'NOTICE'}):
            target = destination / path.relative_to(source)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)


def main():
    global STAGE
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, default=STAGE)
    parser.add_argument('--bootstrap-from', type=Path, help='Reuse an inventory-verified embedded bootstrap from a prior stage.')
    parser.add_argument('--surface-runtime', type=Path, help='Include a qualified four-worker surface runtime staged by stage_surfaces.py.')
    args = parser.parse_args()
    STAGE = args.output.resolve()
    if not STAGE.is_relative_to((ROOT / 'distribution').resolve()):
        raise SystemExit('Installer staging must stay under the workspace distribution folder.')
    # Refuse reuse: stale private files must never leak into a later installer.
    if STAGE.exists():
        raise SystemExit(f'Staging already exists: {STAGE}. Use a new clean checkout for a rebuild.')
    payload = STAGE / 'payload'
    payload.mkdir(parents=True)
    if args.surface_runtime:
        from scripts.distribution.stage_surfaces import copy_staged
        copy_staged(args.surface_runtime,payload/'runtime'/'surfaces')
    copy_source(ROOT / 'genie3d_api', payload / 'genie3d_api', exclude=('models',))
    # API model caches are explicitly excluded, even if they contain remote Python code.
    if (payload / 'genie3d_api' / 'models').exists():
        raise SystemExit('Unexpected model-cache code in payload; narrow the API allowlist.')
    copy_source(ROOT / 'models' / 'manifests', payload / 'models' / 'manifests')
    copy_source(ROOT / 'scripts' / 'distribution', payload / 'distribution', exclude=('vendor',))
    vendor = ROOT / 'scripts' / 'distribution' / 'vendor'
    if not vendor.is_dir():
        raise SystemExit('Missing reviewed vendor source snapshot. Run capture_vendor.py first.')
    copy_source(vendor / 'Hunyuan3D', payload / 'Hunyuan3D')
    copy_source(vendor / 'DepthAnythingV3', payload / 'models' / 'DepthAnythingV3')
    interpreter = STAGE / 'python'
    interpreter.mkdir()
    archive = STAGE / 'python.zip'
    previous_archive = ROOT / 'distribution' / 'stage' / 'python.zip'
    if previous_archive.is_file() and previous_archive.resolve() != archive.resolve():
        shutil.copy2(previous_archive, archive)
    else:
        urllib.request.urlretrieve(PYTHON_URL, archive)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != PYTHON_SHA256:
        raise SystemExit('Official Python archive SHA256 mismatch')
    if args.bootstrap_from:
        prior = args.bootstrap_from.resolve(strict=True)
        inventory = json.loads((prior / 'inventory.json').read_text())
        for name, record in inventory.items():
            if not name.startswith('python/'):
                continue
            path = prior / name
            if not path.resolve().is_relative_to(prior) or hashlib.sha256(path.read_bytes()).hexdigest() != record['sha256']:
                raise ValueError('Prior bootstrap inventory mismatch')
            target = STAGE / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)
    else:
        with zipfile.ZipFile(archive) as bundle:
            bundle.extractall(interpreter)
        (interpreter / 'python314._pth').write_text('python314.zip\n.\nLib/site-packages\n../payload\nimport site\n')
        packages = interpreter / 'Lib' / 'site-packages'
        subprocess.run([sys.executable, '-m', 'pip', 'install', '--only-binary=:all:',
                        '-c', str(ROOT / 'scripts/distribution/runtime-constraints.txt'),
                        '--target', str(packages), 'pip==26.2.1', 'fastapi==0.141.1',
                        'uvicorn==0.52.2', 'python-multipart==0.0.32', 'PyYAML==6.0.3',
                        'huggingface-hub==1.27.0', 'pillow==12.2.0'], check=True)
    # These pure-Python packages have source-only upstream distributions. Build on
    # the developer/CI machine, so first launch never needs a compiler or tools.
    subprocess.run([sys.executable, '-m', 'pip', 'wheel', '--no-deps', '--wheel-dir',
                    str(payload / 'distribution' / 'wheels'),
                    'antlr4-python3-runtime==4.9.3', 'omegaconf==2.3.1'], check=True)
    for wheel in (vendor / 'wheels').glob('*.whl'):
        shutil.copy2(wheel, payload / 'distribution' / 'wheels' / wheel.name)
    entries = {}
    for base in (payload, interpreter):
        for path in base.rglob('*'):
            if path.is_file():
                entries[str(path.relative_to(STAGE)).replace('\\', '/')] = {
                    'bytes': path.stat().st_size,
                    'sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
                }
    (STAGE / 'inventory.json').write_text(json.dumps(entries, indent=2))
    print(json.dumps({'files': len(entries), 'uncompressed_bytes': sum(v['bytes'] for v in entries.values())}))


if __name__ == '__main__':
    main()
