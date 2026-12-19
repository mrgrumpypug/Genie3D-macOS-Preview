"""Resumable verified downloads. Only promote a complete, hashed file."""
import hashlib
import os
import shutil
import time
import urllib.request
from pathlib import Path


class DownloadPaused(Exception):
    """Raised cooperatively from progress callbacks when setup is paused."""


def verified(path, specification):
    path = Path(path)
    if not path.is_file():
        return False
    expected_size = specification.get('size')
    if expected_size is not None and path.stat().st_size != expected_size:
        return False
    expected_sha256 = specification.get('sha256')
    expected_blob = specification.get('git_blob')
    if not expected_sha256 and not expected_blob:
        return path.stat().st_size > 0
    algorithm = 'sha256' if expected_sha256 else 'sha1'
    digest = hashlib.new(algorithm)
    if algorithm == 'sha1':
        size_for_blob = expected_size if expected_size is not None else path.stat().st_size
        digest.update(f"blob {size_for_blob}\0".encode())
    with path.open('rb') as reader:
        while block := reader.read(4 * 1024 * 1024):
            digest.update(block)
    return digest.hexdigest() == (expected_sha256 or expected_blob)


def verify_local_file(source_path, specification, destination, copy_mode=True):
    """Verify a user-supplied local file read-only without mutating the original."""
    source = Path(source_path).expanduser().resolve(strict=True)
    if not source.is_file():
        raise FileNotFoundError(f'Local file not found: {source}')
    if not verified(source, specification):
        raise ValueError(f'Local file {source.name} failed size/checksum verification.')
    destination = Path(destination)
    if not copy_mode:
        return source
    if destination.resolve() == source:
        return destination
    if verified(destination, specification):
        return destination
    destination.parent.mkdir(parents=True, exist_ok=True)
    staged = destination.with_name(destination.name + f'.staging-{time.time_ns()}')
    try:
        shutil.copy2(source, staged)
        if not verified(staged, specification):
            raise ValueError(f'Copied file {destination.name} failed verification.')
        os.replace(staged, destination)
    finally:
        if staged.exists():
            staged.unlink(missing_ok=True)
    return destination


def download(urls, destination, specification, progress=lambda *_: None, headers=None, custom_url=False):
    destination = Path(destination)
    if verified(destination, specification):
        total = specification.get('size') or destination.stat().st_size
        progress(total, total)
        return destination
    destination.parent.mkdir(parents=True, exist_ok=True)
    partial = destination.with_name(destination.name + '.partial')
    expected_size = specification.get('size')
    extra_headers = dict(headers or {})
    failure = None
    for attempt in range(3):
        for url in urls:
            try:
                offset = partial.stat().st_size if partial.exists() else 0
                if expected_size is not None and offset > expected_size:
                    raise ValueError('Partial file is larger than the pinned payload; choose a fresh download folder.')
                if expected_size is not None and offset == expected_size:
                    if verified(partial, specification):
                        os.replace(partial, destination)
                        return destination
                    # Retain rejected bytes as evidence; retry from zero.
                    partial.rename(partial.with_name(partial.name + f'.rejected-{time.time_ns()}'))
                    offset = 0
                req_headers = {'User-Agent': 'Genie3D-Setup/0.1', **extra_headers}
                if offset:
                    req_headers['Range'] = f'bytes={offset}-'
                request = urllib.request.Request(url, headers=req_headers)
                with urllib.request.urlopen(request, timeout=60) as response:
                    if offset and response.status == 206:
                        if not response.headers.get('Content-Range', '').startswith(f'bytes {offset}-'):
                            raise ValueError('Server returned the wrong resume range')
                    elif response.status == 200:
                        offset = 0  # Server ignored Range; restart this partial safely.
                    else:
                        raise ValueError(f'Unexpected download status {response.status}')
                    content_len = response.headers.get('Content-Length')
                    reported_total = expected_size if expected_size is not None else (
                        (offset + int(content_len)) if content_len and content_len.isdigit() else 0
                    )
                    with partial.open('ab' if offset else 'wb') as writer:
                        while block := response.read(1024 * 1024):
                            offset += len(block)
                            if expected_size is not None and offset > expected_size:
                                raise ValueError('Server sent more bytes than the pinned payload')
                            writer.write(block)
                            progress(offset, reported_total)
                if not verified(partial, specification):
                    if expected_size is not None and partial.stat().st_size == expected_size:
                        partial.rename(partial.with_name(partial.name + f'.rejected-{time.time_ns()}'))
                    raise ValueError('Downloaded file is incomplete or its checksum differs; retry is safe.')
                os.replace(partial, destination)
                return destination
            except DownloadPaused:
                raise
            except Exception as error:
                failure = error
        if attempt < 2:
            time.sleep(attempt + 1)
    prefix = 'Custom URL download failed' if custom_url else 'Download failed after retries'
    raise RuntimeError(f'{prefix}: {failure}') from failure
