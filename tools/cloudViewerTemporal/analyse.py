"""Inspect the single retained ordinary-Viewer run without another browser launch."""
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

directory = Path(sys.argv[1])
execution = json.loads((directory / 'results.json').read_text(encoding='utf-8'))
raw = json.loads((directory / 'raw.json').read_text(encoding='utf-8'))
identity = execution['preflight']['manifest']
manifest_bytes = Path(identity['path']).read_bytes()
if hashlib.sha256(manifest_bytes).hexdigest() != identity['sha256']:
    raise ValueError('Execution manifest changed')
manifest = json.loads(manifest_bytes)
gate_row = next(row for row in manifest['sources'] if row['path'].endswith('/qualityGates.json'))
gate_bytes = Path(gate_row['archive']).read_bytes()
if hashlib.sha256(gate_bytes).hexdigest() != gate_row['sha256']:
    raise ValueError('Archived gates changed')
gates = json.loads(gate_bytes)
absolute, relative = gates['absolute'], gates['relative']
result = {'manifest': identity, 'scope': 'Ordinary Viewer integration, exact signal controls and bounded visible main-screen observations; no global cloud quality/performance acceptance', 'failures': [], 'references': [], 'windows': [], 'qualityGates': gates}


def require(condition, message):
    if not condition:
        result['failures'].append(message)


def difference_metrics(values, reference, mask):
    indices = np.flatnonzero(mask.ravel())
    if not len(indices):
        return {'pixels': 0}
    a = values.reshape(-1, 4)[indices].astype(np.float64)
    b = reference.reshape(-1, 4)[indices].astype(np.float64)
    delta = np.abs(a - b)
    worst = np.unravel_index(np.argmax(delta), delta.shape)
    pixel = int(indices[worst[0]])
    return {'pixels': int(len(indices)), 'rgbMAE': float(delta[:, :3].mean()), 'alphaMAE': float(delta[:, 3].mean()), 'rgbMaximum': float(delta[:, :3].max()), 'alphaMaximum': float(delta[:, 3].max()), 'worstPixel': [pixel % values.shape[1], pixel // values.shape[1]], 'worstChannel': int(worst[1]), 'rgba': a[worst[0]].tolist(), 'referenceRgba': b[worst[0]].tolist()}


def display_preview(color):
    alpha = np.clip(color[:, :, 3:4], 0, 1)
    x = np.maximum(color[:, :, :3], 0) / np.maximum(alpha, 1e-20)
    return np.clip(np.rint(np.power(x / (1 + x), 1 / 2.2) * alpha * 255), 0, 255).astype(np.uint8)


def correlated(cloud, scene, resolved, jitter, exposure, complete=None):
    height, width = scene.shape[:2]
    yy, xx = np.mgrid[:height, :width]
    px, py = xx + np.float32(jitter[0]) * width, yy + np.float32(jitter[1]) * height
    bx, by = np.floor(px).astype(int), np.floor(py).astype(int)
    fx, fy = px - bx, py - by
    cmean = np.zeros_like(scene, dtype=np.float64)
    smean = np.zeros_like(scene, dtype=np.float64)
    blocked = np.zeros_like(scene, dtype=np.float64)
    for y in range(2):
        for x in range(2):
            weight = ((fx if x else 1 - fx) * (fy if y else 1 - fy))[:, :, None]
            qx, qy = np.clip(bx + x, 0, width - 1), np.clip(by + y, 0, height - 1)
            c, s = cloud[qy, qx].astype(np.float64), scene[qy, qx].astype(np.float64)
            if complete is not None:
                c = np.where((complete & complete[qy, qx])[:, :, None], cloud, c)
            cmean += c * weight
            smean += s * weight
            blocked += s * c[:, :, 3:4] * weight
    cmean[:, :, :3] *= exposure
    # Independent numerical evaluation from retained physical rays, not a replacement shader implementation.
    value = cmean + (1 - cmean[:, :, 3:4]) * resolved + smean * cmean[:, :, 3:4] - blocked
    naive = cmean + (1 - cmean[:, :, 3:4]) * resolved
    return value, naive


controls = raw.get('compositionControls', {})
require(controls.get('status') == 'passed' and len(controls.get('rows', [])) == gates['productionCompositionControls'], 'Production composition controls did not pass')
result['compositionControls'] = controls
for row in controls.get('rows', []):
    require(np.isfinite(row['raw']).all(), row['name'] + ': nonfinite raw control')
    if row['name'] == 'negative-history-residual-retained':
        require(min(row['raw'][:3]) < -.2 and max(row['bounded'][:3]) == 0, 'Negative RGB residual/range handling was not retained')
    if row['name'] == 'alpha-history-residual-above-one-retained':
        require(row['raw'][3] > 1.2 and row['bounded'][3] == 1, 'Alpha>1 residual/range handling was not retained')
jitter = raw.get('jitter', [])
require(len(jitter) == gates['jitterSamples'] and all(row['maximum'] == 0 for row in jitter), 'Eight real jittered cloud/opaque projection controls failed')
require(len({tuple(row['sceneJitter']) for row in jitter}) == 8, 'Scene jitter did not advance eight distinct accepted samples')

for capture in execution.get('captures', []):
    name = capture['name']
    metadata = json.loads((directory / (name + '.json')).read_text(encoding='utf-8'))
    file = directory / (name + '.bin')
    with file.open('rb') as source:
        digest = hashlib.file_digest(source, 'sha256').hexdigest()
    require(digest == metadata['binary']['sha256'], name + ': binary identity mismatch')
    binary = np.memmap(file, mode='r', dtype='u1')
    layout = metadata['layout']
    height, width = layout['height'], layout['width']
    planes = {row['name']: np.ndarray((row.get('height', height), row.get('width', width), row['channels']), dtype='<f4' if row['bytes'] == 4 else 'u1', buffer=binary, offset=row['offset'], strides=(row['stride'], row['channels'] * row['bytes'], row['bytes'])) for row in layout['planes']}
    for key, plane in planes.items():
        require(np.isfinite(plane).all(), name + ': nonfinite ' + key)
    foreground = planes['surface'][:, :, 1] != -2
    silhouette = np.zeros_like(foreground)
    silhouette[:, 1:] |= foreground[:, 1:] != foreground[:, :-1]
    silhouette[:, :-1] |= foreground[:, 1:] != foreground[:, :-1]
    silhouette[1:, :] |= foreground[1:, :] != foreground[:-1, :]
    silhouette[:-1, :] |= foreground[1:, :] != foreground[:-1, :]
    require(foreground.any() and (~foreground).any() and silhouette.any(), name + ': real opaque foreground/background/silhouette coverage missing')
    full, candidate = planes['fullColor'], planes['cloudColor']
    truncated = planes['limit'][:, :, 0] >= 0
    yy, xx = np.mgrid[:height, :width]
    offset = metadata['samplingUniform'][:2]
    fresh = (np.minimum((xx // 4) * 4 + offset[0], width - 1) == xx) & (np.minimum((yy // 4) * 4 + offset[1], height - 1) == yy)
    exact = truncated | fresh
    require(np.all(np.abs(candidate.astype(np.float64) - full.astype(np.float64))[exact] <= (absolute + relative * np.abs(full.astype(np.float64)))[exact]), name + ': truncated/fresh cloud RGBA gate')
    a, b = planes['cloudFront'][:, :, 0], planes['fullFront'][:, :, 0]
    require(np.all(np.abs(a.astype(np.float64) - b.astype(np.float64))[exact] <= absolute + relative * np.abs(b.astype(np.float64))[exact]), name + ': truncated/fresh cloud front gate')
    require(np.all(planes['cloudComplete'][:, :, 0][truncated] == 0), name + ': truncated cloud history became complete')
    require(metadata['projectionMaximum'] == 0 and metadata['samplingUniform'][2] == metadata.get('noiseSlice', metadata['phase']) == metadata['bayerSamplingUniform'][2], name + ': raster projection/STBN phase mismatch')
    # Keep the numerical interpretation of archived raster-only runs.
    stable_cloud = planes['cloudComplete'][:, :, 0] > 127 if 'noiseSlice' in metadata else None
    current, naive = correlated(candidate, planes['commonHdr'], planes['resolvedScene'], metadata['jitter'], metadata['composition'][0], stable_cloud)
    reference, _ = correlated(full, planes['commonHdr'], planes['resolvedScene'], metadata['jitter'], metadata['composition'][0])
    row = {'name': name, 'phase': metadata['phase'], 'metadata': metadata, 'truncatedPixels': int(truncated.sum()), 'freshPixels': int(fresh.sum()), 'cloud': {}, 'displayLinear': {}, 'naiveVersusCorrelatedReference': {}}
    for region, mask in [('all', np.ones_like(foreground)), ('foreground', foreground), ('sky', ~foreground), ('silhouette', silhouette), ('truncated', truncated), ('untruncated', ~truncated)]:
        row['cloud'][region] = difference_metrics(candidate, full, mask)
        row['displayLinear'][region] = difference_metrics(current, reference, mask)
        row['naiveVersusCorrelatedReference'][region] = difference_metrics(naive, reference, mask)
    row['rawRangeLimitedPixels'] = int(np.count_nonzero(np.any(current[:, :, :3] < 0, axis=2) | (current[:, :, 3] < 0) | (current[:, :, 3] > 1)))
    row['referenceRawRangeLimitedPixels'] = int(np.count_nonzero(np.any(reference[:, :, :3] < 0, axis=2) | (reference[:, :, 3] < 0) | (reference[:, :, 3] > 1)))
    for label, value in [('candidate', current), ('full-reference', reference), ('naive', naive)]:
        Image.fromarray(display_preview(value)).resize((640, 360), Image.Resampling.NEAREST).save(directory / (name + '-' + label + '-4x.png'))
    result['references'].append(row)
    del planes, binary
require(len(result['references']) == gates['smallReferenceFrames'], 'Three same-raster small Viewer references missing')

before = raw.get('shadowBefore', {}).get('outputs', {}).get('surface')
after = raw.get('shadowAfter', {}).get('outputs', {}).get('surface')
if before is not None and after is not None:
    before, after = np.asarray(before).reshape(-1, 4), np.asarray(after).reshape(-1, 4)
    result['groundShadow'] = {'nontrivialBefore': int(np.count_nonzero(before[:, 3] < 1 - 1e-5)), 'nontrivialAfter': int(np.count_nonzero(after[:, 3] < 1 - 1e-5)), 'transmissionMaximumChange': float(np.abs(before[:, 3] - after[:, 3]).max()), 'litRgbMaximumChange': float(np.abs(before[:, :3] - after[:, :3]).max())}
    require(result['groundShadow']['nontrivialBefore'] + result['groundShadow']['nontrivialAfter'] > 0 and result['groundShadow']['transmissionMaximumChange'] > 1e-5 and result['groundShadow']['litRgbMaximumChange'] > 1e-7, 'Real cloudShadow/GlobeLighting did not demonstrate a ground illumination change')
else:
    result['failures'].append('Real ground-shadow component evidence missing')
for name in ['enabled', 'contentChanged', 'disabled']:
    require(bool(raw.get(name, {}).get('sceneFlags', 0) & 4), name + ': native cloud-shadow ground history rejection missing')

for name, delta, failed in [('submitFault', 0, True), ('recovery', 1, False), ('acceptedFault', 1, True)]:
    row = raw.get(name, {})
    a, b = row.get('before', {}).get('record', {}), row.get('after', {}).get('record', {})
    require(bool(row.get('failure')) == failed and row.get('frameActive') is False, name + ': fault/transaction evidence mismatch')
    require(a.get('sceneSerial') is not None and b.get('sceneSerial') == a['sceneSerial'] + delta, name + ': scene history advanced incorrectly')
    require(a.get('cloudPhase') is not None and b.get('cloudPhase') == (a['cloudPhase'] + delta) % 64, name + ': cloud history advanced incorrectly')
a, b = raw.get('exposureBefore', {}).get('record', {}), raw.get('exposureAfter', {}).get('record', {})
require(a.get('id') is not None and a.get('id') == b.get('id') and b.get('cloudValid') and a.get('cloudReset') == b.get('cloudReset'), 'Exposure replaced or invalidated the unexposed cloud history')

for row in raw.get('windows', []):
    gaps, cpu = np.asarray(row['gapsMs']), np.asarray(row['frameCpuMs'])
    summary = {key: row[key] for key in ['name', 'count', 'durationMs', 'submittedIntervalFps', 'requestWindowFps', 'move', 'before', 'after']}
    for label, values in [('gapMs', gaps), ('frameCpuMs', cpu)]:
        summary[label] = {'mean': float(values.mean()), 'p95': float(np.percentile(values, 95)), 'p99': float(np.percentile(values, 99)), 'maximum': float(values.max()), 'atLeast25ms': int(np.count_nonzero(values >= 25)), 'atLeast50ms': int(np.count_nonzero(values >= 50))} if len(values) else {}
    summary['nativeCountDelta'] = {key: row['after']['counts'][key] - row['before']['counts'][key] for key in row['before']['counts']}
    result['windows'].append(summary)
    require(row['count'] >= gates['windowFrames'] and row['durationMs'] >= gates['windowDurationMs'] and row['count'] <= gates['maximumWindowFrames'], row['name'] + ': finite3-second interval requirement failed')
    require(row['before']['extent'] == [execution['preflight']['host']['primaryScreen']['width'], execution['preflight']['host']['primaryScreen']['height']], row['name'] + ': physical main extent mismatch')
    require(summary['nativeCountDelta']['waits'] == 0, row['name'] + ': added completion waits in performance window')
require(len(result['windows']) == 8, 'Eight visible main-screen performance windows missing')
require(len(execution.get('screenshots', [])) == gates['requiredScreenshotCount'], 'Six physical-extent screenshots missing')
require(raw.get('visibleWindow', {}).get('visibility') == 'visible' and raw.get('visibleWindow', {}).get('focused'), 'Visible primary browser evidence missing')
require(all(value == 0 for value in raw.get('final', {}).get('after', {'missing': 1}).values()), 'Final Backend resources did not reach0')
require(len(execution.get('workers', [])) == 2 and all(row.get('closedAt') for row in execution.get('workers', [])), 'Two actual ordinary workers did not close')
require(not raw.get('environmentErrors') and not raw.get('final', {}).get('errors') and not execution.get('errors'), 'Unexpected native/environment errors')
require(execution.get('status') != 'failed', 'Native group failed: ' + execution.get('failure', 'unknown'))
result['status'] = 'passed-integration-controls-awaiting-main-visual-review' if not result['failures'] else 'failed'
(directory / 'quantitative.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
print(json.dumps({'directory': str(directory), 'status': result['status'], 'references': len(result['references']), 'windows': len(result['windows']), 'failures': result['failures']}))
sys.exit(1 if result['failures'] else 0)
