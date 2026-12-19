"""Stage only qualified surface workers and their original source notices."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil

ROOT=Path(__file__).resolve().parents[2]
WORKERS={'genie-surface-kernel.exe','precision.exe','genie-surface-fit.exe','Instant Meshes.exe'}


def validate_staged(directory):
    directory=Path(directory).resolve(strict=True)
    record=json.loads((directory/'runtime.json').read_text(encoding='utf-8'))
    if record.get('version')!=1 or set(record.get('files',{}))!=WORKERS:raise ValueError('Invalid surface runtime inventory')
    for name,expected in record['files'].items():
        path=directory/name
        if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest()!=expected:raise ValueError('Surface runtime integrity failure: '+name)
    return record


def copy_staged(source,destination):
    source=Path(source).resolve(strict=True);destination=Path(destination)
    validate_staged(source)
    destination.mkdir(parents=True,exist_ok=False)
    for name in sorted(WORKERS|{'runtime.json'}):shutil.copy2(source/name,destination/name)
    for path in (source/'notices').rglob('*'):
        if path.is_file() and (path.name.upper().startswith(('LICENSE','COPYING','NOTICE')) or path.name=='UPSTREAM.json'):
            target=destination/path.relative_to(source);target.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(path,target)


def stage(destination:Path):
    destination=destination.resolve()
    if not destination.is_relative_to(ROOT):raise ValueError('Surface staging must remain inside this workspace')
    if destination.exists():raise ValueError('Use a fresh surface runtime destination')
    source=ROOT/'output/experiments/surface-sources-v1'
    files={
        'genie-surface-kernel.exe':ROOT/'tools/surface-kernel/target/release/genie-surface-kernel.exe',
        'precision.exe':ROOT/'tools/surface-kernel/target/release/precision.exe',
        'genie-surface-fit.exe':ROOT/'output/experiments/surface-fit-build/Release/genie-surface-fit.exe',
        'Instant Meshes.exe':ROOT/'output/experiments/instant-meshes-binary-v1/Instant Meshes.exe',
    }
    if any(not p.is_file() for p in files.values()):raise ValueError('Build and qualify surface workers before staging')
    expected='f1fe5b5f56d1002ae61dbd76a3fd646229fc1fe15322e7a3744f8ce442c76b2d'
    if hashlib.sha256(files['Instant Meshes.exe'].read_bytes()).hexdigest()!=expected:raise ValueError('Unqualified layout binary')
    destination.mkdir(parents=True)
    hashes={}
    for name,path in files.items():
        shutil.copy2(path,destination/name);hashes[name]=hashlib.sha256(path.read_bytes()).hexdigest()
    notices=destination/'notices';notices.mkdir()
    for name in ('quadfit','libgeom','eigen','instant-meshes','truck','cadcraft'):
        folder=source/name
        candidates=[p for p in folder.iterdir() if p.is_file() and (p.name.upper().startswith(('LICENSE','COPYING','NOTICE')) or p.name=='UPSTREAM.json')]
        target=notices/name;target.mkdir()
        for path in candidates:shutil.copy2(path,target/path.name)
        if name=='cadcraft':
            adapter=ROOT/'tools/surface-kernel/third-party/cadcraft'
            for filename in ('NOTICE','UPSTREAM.json'):
                shutil.copy2(adapter/filename,target/f'NOTICE-genie-{filename}')
    record={'version':1,'cpu_only':True,'files':hashes,'dependencies':['numpy','scipy','trimesh','rtree','psutil'],
            'python':'Use the application interpreter; no model weights or CAD demo are packaged'}
    (destination/'runtime.json').write_text(json.dumps(record,indent=2),encoding='utf-8')
    validate_staged(destination)
    return record


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--output',required=True);args=parser.parse_args()
    print(json.dumps(stage(Path(args.output)),indent=2))
