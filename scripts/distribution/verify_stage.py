"""Refuse bundling a stage that acquired logs, user inputs or changed payloads."""
import argparse
import hashlib
import json
from pathlib import Path


def verify(stage: Path) -> int:
    stage = stage.resolve(strict=True)
    expected = json.loads((stage / 'inventory.json').read_text())
    actual = {path.relative_to(stage).as_posix(): path for folder in ('payload', 'python')
              for path in (stage / folder).rglob('*') if path.is_file()}
    extra, missing = set(actual) - set(expected), set(expected) - set(actual)
    changed = [name for name in set(actual) & set(expected)
               if actual[name].stat().st_size != expected[name]['bytes'] or
               hashlib.sha256(actual[name].read_bytes()).hexdigest() != expected[name]['sha256']]
    if extra or missing or changed:
        raise ValueError(f'Unsealed stage: extra={sorted(extra)}, missing={sorted(missing)}, changed={changed}')
    return len(actual)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('stage', type=Path)
    args = parser.parse_args()
    print(json.dumps(dict(status='pass', files=verify(args.stage), unexpected_files=0, changed_files=0)))


if __name__ == '__main__':
    main()
