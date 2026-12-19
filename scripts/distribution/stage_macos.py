"""Build an allowlisted, weight-free macOS (arm64) payload; never alter development data."""
import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if __package__ in (None, ''):
    sys.path.insert(0, str(ROOT))

STAGE = ROOT / 'distribution' / 'stage-macos'
PYTHON_URL = (
    'https://github.com/astral-sh/python-build-standalone/releases/download/'
    '20261215/cpython-3.12.16%2B20261215-aarch64-apple-darwin-install_only_stripped.tar.gz'
)
PYTHON_SHA256 = '608715a9847420a9928bdf8d2fb8138b85fdd688880a5f957c25513160597255'
PYTHON_VERSION = '3.12'
EXTENSIONS = {'.py', '.yaml', '.yml', '.json', '.txt', '.md', '.glsl', '.vert', '.frag'}
BOOTSTRAP_DEPS = [
    'pip',
    'fastapi',
    'uvicorn',
    'python-multipart',
    'PyYAML',
    'huggingface-hub',
    'pillow',
]


def copy_source(source: Path, destination: Path, exclude=()):
    for path in source.rglob('*'):
        rel = path.relative_to(source)
        if any(p in {'.git', '__pycache__', 'node_modules'} for p in rel.parts):
            continue
        if rel.parts[0] in exclude:
            continue
        if path.is_file() and (path.suffix in EXTENSIONS or path.name in {'LICENSE', 'NOTICE'}):
            target = destination / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)


def _extract_python_tarball(archive: Path, stage_dir: Path) -> Path:
    with tarfile.open(archive, 'r:gz') as tar:
        tar.extractall(stage_dir, filter='tar') if hasattr(tarfile, 'tar_filter') else tar.extractall(stage_dir)
    interpreter = stage_dir / 'python'
    if not (interpreter / 'bin' / 'python3').exists():
        raise SystemExit(f'Extracted Python runtime missing bin/python3 under {interpreter}')
    return interpreter


def _site_packages_dir(interpreter: Path) -> Path:
    candidates = sorted((interpreter / 'lib').glob('python3.*'))
    if candidates:
        sp = candidates[0] / 'site-packages'
        sp.mkdir(parents=True, exist_ok=True)
        return sp
    sp = interpreter / 'lib' / f'python{PYTHON_VERSION}' / 'site-packages'
    sp.mkdir(parents=True, exist_ok=True)
    return sp


def main():
    global STAGE
    parser = argparse.ArgumentParser(description='Stage tiny weight-free macOS arm64 Genie3D payload.')
    parser.add_argument('--output', type=Path, default=STAGE)
    parser.add_argument('--skip-pip', action='store_true', help='Skip pip bootstrap install (dry-run only).')
    args = parser.parse_args()

    STAGE = args.output.resolve()
    if not STAGE.is_relative_to((ROOT / 'distribution').resolve()):
        raise SystemExit('Installer staging must stay under the workspace distribution folder.')
    if STAGE.exists():
        raise SystemExit(f'Staging already exists: {STAGE}. Use a clean directory for a rebuild.')

    payload = STAGE / 'payload'
    payload.mkdir(parents=True)

    copy_source(ROOT / 'genie3d_api', payload / 'genie3d_api', exclude=('models',))
    if (payload / 'genie3d_api' / 'models').exists():
        raise SystemExit('Unexpected model-cache code in payload; narrow the API allowlist.')

    copy_source(ROOT / 'models' / 'manifests', payload / 'models' / 'manifests')
    copy_source(ROOT / 'scripts' / 'distribution', payload / 'distribution', exclude=('vendor',))

    vendor = ROOT / 'scripts' / 'distribution' / 'vendor'
    if not vendor.is_dir():
        raise SystemExit('Missing reviewed vendor source snapshot. Run capture_vendor.py first.')
    copy_source(vendor / 'Hunyuan3D', payload / 'Hunyuan3D')
    copy_source(vendor / 'DepthAnythingV3', payload / 'models' / 'DepthAnythingV3')

    archive = STAGE / 'python.tar.gz'
    previous_archive = ROOT / 'distribution' / 'stage-macos' / 'python.tar.gz'
    if previous_archive.is_file() and previous_archive.resolve() != archive.resolve():
        shutil.copy2(previous_archive, archive)
    else:
        urllib.request.urlretrieve(PYTHON_URL, archive)

    actual_sha = hashlib.sha256(archive.read_bytes()).hexdigest()
    if actual_sha != PYTHON_SHA256:
        raise SystemExit(f'Official Python arm64 archive SHA256 mismatch: {actual_sha} != {PYTHON_SHA256}')

    interpreter = _extract_python_tarball(archive, STAGE)
    archive.unlink(missing_ok=True)

    site_packages = _site_packages_dir(interpreter)
    (site_packages / 'genie3d_payload.pth').write_text('../../../../payload\n', encoding='utf-8')

    if not args.skip_pip:
        py_bin = interpreter / 'bin' / 'python3'
        if sys.platform == 'darwin' and platform.machine() == 'arm64':
            subprocess.run(
                [str(py_bin), '-m', 'pip', 'install', '--no-cache-dir', '--upgrade', *BOOTSTRAP_DEPS],
                check=True,
            )
        else:
            subprocess.run(
                [
                    sys.executable, '-m', 'pip', 'install', '--no-cache-dir',
                    '--only-binary=:all:', '--platform', 'macosx_11_0_arm64',
                    '--python-version', PYTHON_VERSION, '--implementation', 'cp',
                    '--target', str(site_packages), *BOOTSTRAP_DEPS,
                ],
                check=True,
            )

    entries = {}
    for base in (payload, interpreter):
        for path in base.rglob('*'):
            if path.is_file() and not path.is_symlink():
                entries[path.relative_to(STAGE).as_posix()] = {
                    'bytes': path.stat().st_size,
                    'sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
                }
    (STAGE / 'inventory.json').write_text(json.dumps(entries, indent=2), encoding='utf-8')
    print(json.dumps({
        'files': len(entries),
        'uncompressed_bytes': sum(v['bytes'] for v in entries.values()),
    }))


if __name__ == '__main__':
    main()
