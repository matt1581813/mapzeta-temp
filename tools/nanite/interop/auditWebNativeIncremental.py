"""Audit a fully captured native group without launching a browser or overwriting its failed result."""
import hashlib
import json
from pathlib import Path
import sys
from PIL import Image, ImageChops


def _sha(path):
    """Identify the exact captured evidence bytes."""
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _pixels(left, right, width, height):
    """Apply the original channel-difference and nonempty-foreground gates to saved compositor PNGs."""
    with Image.open(left) as a, Image.open(right) as b:
        assert a.size == b.size == (width, height)
        a, b = a.convert('RGBA'), b.convert('RGBA')
        difference = ImageChops.difference(a, b)
        histogram = difference.histogram()
        maximum = max(i % 256 for i, count in enumerate(histogram) if count)
        different = sum(count for i, count in enumerate(histogram) if i % 256 > 2)
        masks = [channel.point(lambda x: 255 if x > 40 else 0) for channel in a.split()[:3]]
        foreground = ImageChops.multiply(ImageChops.multiply(masks[0], masks[1]), masks[2]).histogram()[255]
        assert maximum <= 2 and foreground > 1000
        return dict(maximum=maximum, different=different, foreground=foreground, leftSHA256=_sha(left), rightSHA256=_sha(right))


def main(config_path):
    """Verify retained native lifecycle, exact arrays and original pixel gates; no new native execution is implied."""
    config = json.loads(Path(config_path).read_text(encoding='utf-8'))
    out = Path(config['outputDirectory']) / 'attempt1'
    result_path = out / 'results.json'
    result = json.loads(result_path.read_text(encoding='utf-8'))
    assert result['status'] == 'failed' and result['browserLaunched']
    assert 'actual - expected' in result['failure'] and 'runWebNativeIncremental.mjs:57:' in result['failure']
    assert len(result['runs']) == 2 and result['errors'] == []
    candidate, oracle = result['runs']
    expanded = candidate['expanded']
    for run in [candidate['started'], expanded, oracle['started']]:
        before, after = run['before'], run['after']
        assert after['serial'] - before['serial'] == after['submits'] - before['submits'] == 32
        for key in ['bufferCreates', 'computes', 'completions']:
            assert after[key] - before[key] == 0
        assert run['errors'] == []
    assert candidate['started']['metadata']['fullUnavailable']
    assert expanded['fullUnavailableAfterFailure']
    assert 'injected native installation submit failure' in expanded['injectedFailure']
    assert candidate['started']['rootProbe'] == expanded['rootBefore'] == expanded['rootAfterFailure'] == expanded['rootAfter'] == candidate['restored']['rootProbe']
    assert expanded['afterInstall']['dispatches'] == [23, 23, 61, 61, 61, 61]
    assert expanded['duplicate'] is False
    for key in ['bufferCreates', 'computes', 'submits']:
        assert expanded['duplicateBefore'][key] == expanded['duplicateAfter'][key]
    previous = json.loads((Path(config['baselineDirectory']) / 'attempt1/results.json').read_text(encoding='utf-8'))
    baseline = next(row for row in previous['runs'] if row['id'] == 'mesh90Full')['runs'][0]['decoded']
    assert expanded['decoded'] == baseline
    for run, transfers in [(candidate, [0, 0, 0, 0]), (oracle, [0, 0])]:
        remaining = run['remaining']
        assert all(remaining[key] == 0 for key in ['buffers', 'textures', 'registry', 'requests'])
        assert remaining['errors'] == [] and remaining['resource']['type'] == 'closed'
        assert remaining['resource']['metadata'] == dict(entries=0, pages=0, pending=0, reservedBytes=0)
        assert remaining['resource']['detached'] == transfers
    for path in ['/case/mesh90/directory', '/case/mesh90/root', '/case/mesh90/details']:
        assert sum(row['path'] == path for row in result['http']) == 1
    assert _sha(out / 'root-front.png') == _sha(out / 'root-restored.png')
    pixels = [dict(pose=pose, **_pixels(out / f'full-{pose}.png', out / f'oracle-{pose}.png', config['width'], config['height'])) for pose in ['front', 'side', 'restored']]
    report = dict(status='passed_saved_evidence_audit', originalNativeRunStatus='failed', originalResultSHA256=_sha(result_path), browserRerun=False, originalFailure='Oracle teardown expected zero transferred buffers; its two real ArrayBuffer fetches transfer two buffers.', pixels=pixels, allOtherCapturedNativeGatesPassed=True, dynamicLod=False)
    with (Path(config['outputDirectory']) / 'savedEvidenceAudit.json').open('x', encoding='utf-8') as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
    print(json.dumps(report, ensure_ascii=True))


if __name__ == '__main__':
    main(sys.argv[1])
