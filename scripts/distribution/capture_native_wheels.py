"""Repack two verified local CPython314 native distributions for offline setup.

No compiler on the recipient's machine. Every payload must match installed RECORD;
licenses and metadata stay in the wheel. Runtime qualifications are separate.
"""
import base64
import csv
import hashlib
import io
import json
import sysconfig
import zipfile
from pathlib import Path


def main():
    source = Path(sysconfig.get_paths()['purelib'])
    destination = Path(__file__).parent / 'vendor' / 'wheels'
    destination.mkdir(exist_ok=True)
    report = {}
    for distribution, version in [('xatlas', '0.0.11'), ('pymcubes', '0.1.6')]:
        metadata = source / f'{distribution}-{version}.dist-info'
        target = destination / f'{distribution}-{version}-cp314-cp314-win_amd64.whl'
        rows = []
        with zipfile.ZipFile(target, 'x', compression=zipfile.ZIP_DEFLATED) as wheel:
            for name, digest, size in csv.reader((metadata / 'RECORD').read_text().splitlines()):
                if not digest or '__pycache__' in name or name.endswith(('/INSTALLER', '/REQUESTED', '/direct_url.json')):
                    continue
                path = (source / name).resolve()
                if not path.is_relative_to(source.resolve()):
                    raise ValueError('Native wheel payload escapes site-packages')
                payload = path.read_bytes()
                actual = base64.urlsafe_b64encode(hashlib.sha256(payload).digest()).decode().rstrip('=')
                if digest != 'sha256=' + actual or len(payload) != int(size):
                    raise ValueError(f'Installed payload does not match RECORD: {name}')
                wheel.writestr(name, payload)
                rows.append([name, digest, size])
            record = f'{metadata.name}/RECORD'
            rows.append([record, '', ''])
            content = io.StringIO(newline='')
            csv.writer(content).writerows(rows)
            wheel.writestr(record, content.getvalue())
        report[target.name] = dict(sha256=hashlib.sha256(target.read_bytes()).hexdigest(),
                                   bytes=target.stat().st_size, files=len(rows),
                                   provenance='Recovered installed payload, every file verified against installed RECORD')
    (destination / 'provenance.json').write_text(json.dumps(report, indent=2))
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
