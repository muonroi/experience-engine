"""Fetch only manifest-pinned data. No remote dataset code or credentials."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
import time
import urllib.request

import pyarrow.parquet as pq

MANIFEST = Path(__file__).with_name('sources.json')
SOURCES = json.loads(MANIFEST.read_text())


def verify(path, item):
    if path.is_symlink() or path.stat().st_size != item['size']:
        raise ValueError(f'Unexpected file or size for {path.name}')
    with path.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != item['sha256']:
            raise ValueError(f'SHA256 mismatch for {path.name}')


def obtain(path, item, url, check):
    if check or path.exists() or path.is_symlink():
        verify(path, item)
        return
    with tempfile.TemporaryDirectory(dir=path.parent) as part:
        tmp = Path(part) / 'download'
        for attempt in range(3):
            try:
                with urllib.request.urlopen(url, timeout=90) as resp, tmp.open('wb') as f:
                    if resp.status != 200 or not resp.geturl().startswith('https://'):
                        raise ValueError('Expected a complete HTTPS download')
                    shutil.copyfileobj(resp, f, length=1024 * 1024)
                break
            except OSError:
                if attempt == 2:
                    raise
                time.sleep(2 ** attempt)
        verify(tmp, item)
        os.replace(tmp, path)


def files(root, check=True):
    for name, source in SOURCES.items():
        for idx, item in enumerate(source['files']):
            path = root / f'{name}-{idx:02d}.parquet'
            url = f"https://huggingface.co/datasets/{source['dataset']}/resolve/{source['revision']}/{item['path']}"
            obtain(path, item, url, check)
            yield name, path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('root', type=Path)
    parser.add_argument('--check', action='store_true', help='Require all files locally, never download')
    args = parser.parse_args()
    os.umask(0o077)
    if not args.check:
        args.root.mkdir(parents=True, exist_ok=True)
    for name, path in files(args.root, args.check):
        reader = pq.ParquetFile(path)
        print(path.name, reader.metadata.num_rows, reader.schema_arrow.names, flush=True)


if __name__ == '__main__':
    main()
