"""Seal pip's resolved Windows wheel report with remote lengths and SHA256."""
import argparse
import concurrent.futures
import hashlib
import json
import urllib.parse
import urllib.request
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('report', type=Path)
    args = parser.parse_args()
    rows = json.loads(args.report.read_text(encoding='utf-8'))['install']

    def seal(row):
        info = row['download_info']
        url = info['url']
        name = urllib.parse.unquote(urllib.parse.urlparse(url).path.rsplit('/', 1)[-1])
        result = dict(name=name, package=row['metadata']['name'], version=row['metadata']['version'],
                      sha256=info['archive_info'].get('hashes', {}).get('sha256'))
        if not name.endswith('.whl'):
            raise ValueError('Only precompiled wheels are allowed')
        if url.startswith('file:'):
            path = Path(urllib.request.url2pathname(urllib.parse.urlparse(url).path))
            result.update(bundled=name, size=path.stat().st_size)
        else:
            request = urllib.request.Request(url, method='HEAD')
            with urllib.request.urlopen(request, timeout=60) as response:
                result.update(url=url, size=int(response.headers['Content-Length']))
            if not result['sha256']:
                digest = hashlib.sha256()
                with urllib.request.urlopen(url, timeout=60) as response:
                    while block := response.read(1024 * 1024):
                        digest.update(block)
                result['sha256'] = digest.hexdigest()
        return result

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        result = sorted(pool.map(seal, rows), key=lambda row: row['name'])
    target = Path(__file__).parent / 'runtime-lock.json'
    target.write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(dict(wheels=len(result), bytes=sum(row['size'] for row in result))))


if __name__ == '__main__':
    main()
