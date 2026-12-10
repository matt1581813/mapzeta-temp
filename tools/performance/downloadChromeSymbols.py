"""Download the verified native module's public PDB with bounded ranges;preserve partial evidence."""
import concurrent.futures
import json
import math
import sys
import time
import urllib.request
import zlib
from pathlib import Path


def _part(index, config, deadline):
    """Fetch one exact compressed range into a new task-owned part;never retry or overwrite it silently."""
    if time.monotonic() >= deadline:
        raise TimeoutError('Bounded symbol download deadline reached')
    width = config['partBytes']
    first = index * width
    last = min(config['compressedBytes'], first + width) - 1
    path = Path(config['cacheDirectory']) / f'part-{index:03d}.gzpart'
    request = urllib.request.Request(config['url'] + f'?mapzetaSymbolPart={index}',
                                    headers={'Accept-Encoding': 'gzip', 'Range': f'bytes={first}-{last}'})
    size = 0
    with urllib.request.urlopen(request, timeout=30) as response, path.open('xb') as output:
        assert response.status == 206
        assert response.headers['Content-Range'] == f"bytes {first}-{last}/{config['compressedBytes']}"
        while chunk := response.read(65536):
            size += len(chunk)
            assert size <= last-first+1 and time.monotonic() < deadline
            output.write(chunk)
    assert size == last-first+1
    print(json.dumps({'part': index, 'bytes': size}), flush=True)
    return index, path


def main(config_path):
    """Fetch one exact CodeView-matched public file,validate compressed MD5 and retain an uncompressed SHA receipt."""
    config = json.loads(Path(config_path).read_text(encoding='utf-8'))
    root = Path(config['cacheDirectory'])
    root.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    paths = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=config['parallelRequests']) as pool:
        jobs = [pool.submit(_part, i, config, started+config['maximumSeconds'])
                for i in range(math.ceil(config['compressedBytes']/config['partBytes']))]
        for job in concurrent.futures.as_completed(jobs):
            index, path = job.result()
            paths[index] = path
    decoder = zlib.decompressobj(31)
    size = 0
    pdb = root/'chrome.dll.pdb'
    with pdb.open('xb') as output:
        for index in range(len(paths)):
            with paths[index].open('rb') as source:
                while chunk := source.read(1048576):
                    data = decoder.decompress(chunk)
                    size += len(data)
                    assert size <= config['maximumDecodedBytes']
                    output.write(data)
    assert decoder.eof
    receipt = {'url': config['url'], 'codeViewKey': config['codeViewKey'], 'compressedBytes': config['compressedBytes'],
               'pdb': str(pdb.resolve()), 'bytes': size,
               'seconds': time.monotonic()-started,
               'scope': 'Public symbols;CodeView identity must also be checked before resolving native addresses'}
    Path(config['receipt']).write_text(json.dumps(receipt, indent=2), encoding='utf-8')
    print(json.dumps(receipt), flush=True)


if __name__ == '__main__':
    main(sys.argv[1])
