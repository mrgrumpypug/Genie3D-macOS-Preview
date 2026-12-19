"""Materialize tracked vendor snapshots into development paths; never overwrite edits."""
import argparse
import hashlib
import json
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VENDOR = ROOT / 'scripts/distribution/vendor'


def prepare(root, check=False):
    provenance = json.loads((VENDOR / 'provenance.json').read_text(encoding='utf-8'))
    mappings = {'Hunyuan3D': root / 'Hunyuan3D', 'DepthAnythingV3': root / 'models/DepthAnythingV3'}
    planned = []
    # Validate the complete operation before copying anything. Local changes are evidence.
    for name, destination in mappings.items():
        for relative, expected in provenance[name]['files'].items():
            source = VENDOR / name / relative
            target = destination / relative
            if not source.resolve().is_relative_to((VENDOR / name).resolve()) or not target.resolve().is_relative_to(destination.resolve()):
                raise ValueError('Vendor manifest path escapes its destination')
            if hashlib.sha256(source.read_bytes()).hexdigest() != expected:
                raise ValueError('Tracked vendor snapshot differs from provenance: ' + str(source))
            if target.exists():
                if not target.is_file() or hashlib.sha256(target.read_bytes()).hexdigest() != expected:
                    raise ValueError('Existing vendor file differs; preserve and review: ' + str(target))
            else:
                planned.append((source, target))
    if not check:
        for source, target in planned:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
    return {'status': 'pass', 'mode': 'check' if check else 'prepare', 'missing_files': len(planned),
            'copied_files': 0 if check else len(planned), 'weights_downloaded': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Validate snapshot/target parity without writing.')
    args = parser.parse_args()
    print(json.dumps(prepare(ROOT, args.check)))


if __name__ == '__main__':
    main()
