"""Capture reviewed inference code, including local patches, without weights or Git data."""
import hashlib
import json
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEST = Path(__file__).resolve().parent / 'vendor'


def main():
    if DEST.exists():
        raise SystemExit('Vendor snapshot already exists; review before replacing it.')
    sources = [(ROOT / 'Hunyuan3D', ['hy3dgen', 'LICENSE', 'NOTICE']),
               (ROOT / 'models' / 'DepthAnythingV3', ['src/depth_anything_3', 'LICENSE'])]
    provenance = {}
    for source, selections in sources:
        target_root = DEST / source.name
        record = {'upstream_commit': subprocess.check_output(['git', '-C', str(source), 'rev-parse', 'HEAD'], text=True).strip(), 'files': {}}
        for selection in selections:
            selected = source / selection
            for path in selected.rglob('*') if selected.is_dir() else [selected]:
                if not path.is_file() or '__pycache__' in path.parts:
                    continue
                if path.suffix not in {'.py', '.yaml', '.yml', '.json', '.txt', '.md', '.glsl', '.vert', '.frag'} and path.name not in {'LICENSE', 'NOTICE'}:
                    continue
                target = target_root / path.relative_to(source)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(path, target)
                record['files'][path.relative_to(source).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
        provenance[source.name] = record
    (DEST / 'provenance.json').write_text(json.dumps(provenance, indent=2))
    print('Captured', sum(len(v['files']) for v in provenance.values()), 'source files; no weights/native builds.')


if __name__ == '__main__':
    main()
