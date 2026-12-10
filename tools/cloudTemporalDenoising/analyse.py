"""Audit the frozen denoising run; numerical mechanism and visual quality remain separate decisions."""
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

directory = Path(sys.argv[1])
execution = json.loads((directory / 'results.json').read_text(encoding='utf-8'))
raw = json.loads((directory / 'raw.json').read_text(encoding='utf-8'))
pointer = execution['preflight']['manifest']
manifest_bytes = Path(pointer['path']).read_bytes()
if hashlib.sha256(manifest_bytes).hexdigest() != pointer['sha256']:
    raise ValueError('Frozen manifest identity changed')
manifest = json.loads(manifest_bytes)
result = {'manifest': pointer, 'failures': [], 'windows': [], 'sequences': [], 'pairedQuality': [], 'images': []}


def require(condition, message):
    if not condition:
        result['failures'].append(message)


require(execution['status'] != 'failed', 'Native execution failed')
require(not execution['errors'], 'Unexpected native/page errors')
require(len(execution['screenshots']) == 4, 'Four original physical-resolution screenshots are required')
require(len(execution['workers']) == 4 and all(row.get('closedAt') for row in execution['workers']), 'Four real workers did not close')
for row in raw['windows']:
    gaps = np.asarray(row['gapsMs'], dtype=np.float64)
    cpu = np.asarray(row['frameCpuMs'], dtype=np.float64)
    before, after = row['nativeBefore'], row['nativeAfter']
    delta = {key: after['counts'][key] - value for key, value in before['counts'].items()}
    require(len(cpu) >= 32 and not row['frameCap'], row['name'] + ': incomplete native-rAF window')
    require(all(delta[key] == 0 for key in ['textures', 'buffers', 'views', 'groups', 'waits']), row['name'] + ': stable creation/wait regression')
    require(before['extent'] == after['extent'] == [2560, 1440], row['name'] + ': wrong physical extent')
    require(before['adapter']['vendor'] == 'nvidia' and before['adapter']['architecture'] == 'lovelace', row['name'] + ': wrong actual Scene adapter')
    if not row['move']:
        require(row['after']['shadow']['statistics']['shadowPasses'] == row['before']['shadow']['statistics']['shadowPasses'], row['name'] + ': stable shadow rebuilt')
    path_error = 0
    if row['move']:
        path_error = max(abs(y - row['originY'] - 300 * min(t, manifest['qualityGates']['measureMs']) / 1000) for t, y in row['path'])
        require(path_error < 1e-9, row['name'] + ': moving path differs from time function')
    telemetry = [item for item in execution['telemetry'] if row['startedAt'] + 750 <= item['at'] <= row['finishedAt']]
    result['windows'].append({'name': row['name'], 'frames': len(cpu), 'submittedIntervalFps': float(1000 / gaps.mean()), 'gapMs': {'p95': float(np.quantile(gaps, .95)), 'p99': float(np.quantile(gaps, .99)), 'max': float(gaps.max()), 'atLeast25': int((gaps >= 25).sum()), 'atLeast50': int((gaps >= 50).sum())}, 'cpuMs': {'mean': float(cpu.mean()), 'max': float(cpu.max())}, 'nativeDelta': delta, 'pathMaximumErrorMeters': path_error, 'interiorTelemetry': telemetry})

variants = {row['variant']: row for row in raw.get('variants', [])}
candidate = variants.get('candidate', {})
controls = candidate.get('controls', {})
require(controls.get('statistics', {}).get('status') == 'passed', 'Shared statistics GPU controls did not pass')
require(controls.get('resolve', {}).get('status') == 'passed', 'Production resolve feedback/rejection controls did not pass')
result['controlCounts'] = {key: len(controls.get(key, {}).get('rows', [])) for key in ['statistics', 'resolve']}
require(result['controlCounts']['statistics'] == manifest['qualityGates']['sharedStatisticsControls'], 'Incorrect number of executed statistics controls')
require(result['controlCounts']['resolve'] == manifest['qualityGates']['productionResolveControls'], 'Incorrect number of executed production resolve controls')
for kind, increment in [('rejected', 0), ('recovery', 1), ('acceptedObserver', 1)]:
    observation = candidate.get(kind)
    require(observation is not None, kind + ': missing real transaction observation')
    if observation:
        require(not observation['frameActive'] and observation['after']['serial'] - observation['before']['serial'] == increment, kind + ': wrong transaction settlement')
        before_phase = observation['before']['record']['cloudPhase']
        after_phase = observation['after']['record']['cloudPhase']
        require(after_phase == (before_phase + increment) % 64, kind + ': cloud phase advanced incorrectly')
for variant, row in variants.items():
    final = row.get('final')
    require(final is not None, variant + ': missing final resource evidence')
    if final:
        require(all(value == 0 for value in final['before'].values()) and all(value == 0 for value in final['after'].values()), variant + ': backend resources remain')
        require(final['counts']['liveNativeTextures'] == final['counts']['liveNativeBuffers'] == final['counts']['waits'] == 0, variant + ': native resources/waits remain')
        require(not final['errors'] and not row['environmentErrors'], variant + ': native/environment errors')


def decode_sequence(row):
    metadata = json.loads((directory / row['metadataFile']).read_text(encoding='utf-8'))
    data = (directory / row['file']).read_bytes()
    require(hashlib.sha256(data).hexdigest() == row['sha256'], row['file'] + ': binary identity changed')
    roi = metadata['roi']
    frame_count = len(metadata['frames'])
    require(len(data) == metadata['frameStride'] * frame_count, row['file'] + ': unexpected frame layout')
    planes = {}
    for plane in metadata['planes']:
        dtype = '<f4' if plane['bytes'] == 4 else 'u1'
        planes[plane['name']] = np.ndarray((frame_count, roi['height'], roi['width'], plane['channels']), dtype=dtype, buffer=data, offset=plane['offset'], strides=(metadata['frameStride'], plane['stride'], plane['channels'] * plane['bytes'], plane['bytes'])).astype(np.float64)
    return metadata, planes


captures = {}
for row in execution['captures']:
    metadata, planes = decode_sequence(row)
    key = (row['variant'], row['pose'], row['motion'])
    captures[key] = (metadata, planes)
    cloud, reference = planes['cloudColor'], planes['fullColor']
    require(np.isfinite(cloud).all() and np.isfinite(reference).all(), row['file'] + ': nonfinite cloud/reference')
    require(all(frame['projectionMaximum'] == 0 for frame in metadata['frames']), row['file'] + ': raster projection mismatch')
    detail = {'variant': row['variant'], 'pose': row['pose'], 'motion': row['motion'], 'frames': len(metadata['frames']), 'instantaneousReferenceRmse': float(np.sqrt(np.mean((cloud - reference) ** 2))), 'truncatedPixelFrames': int((planes['limit'][..., 0] >= 0).sum())}
    truncated = planes['limit'][..., 0] >= 0
    require(truncated.any(), row['file'] + ': real occluder did not exercise truncated cloud rays')
    if truncated.any():
        detail['truncatedMaximumColorError'] = float(np.max(np.abs(cloud[truncated] - reference[truncated])))
        require(np.allclose(cloud[truncated], reference[truncated], atol=1e-5, rtol=1e-4), row['file'] + ': truncated current ray differs from actual full kernel')
    if planes['cloudComplete'].shape[-1] == 2:
        counts = planes['cloudComplete'][..., 1]
        detail['countHistogram'] = {str(int(value)): int((counts == value).sum()) for value in np.unique(counts)}
        require((counts <= 8).all(), row['file'] + ': confidence exceeded8')
        partial = planes['cloudComplete'][..., 0] == 0
        require((counts[partial] == 0).all(), row['file'] + ': incomplete signal retained confidence')
    if 'diagnostic' in planes:
        routes = planes['diagnostic'][..., 0]
        detail['routeHistogram'] = {str(int(value)): int((routes == value).sum()) for value in np.unique(routes)}
    result['sequences'].append(detail)

for pose, motion in [('local', False), ('below', False), ('local', True)]:
    left, right = captures.get(('baseline', pose, motion)), captures.get(('candidate', pose, motion))
    require(left is not None and right is not None, pose + ': missing paired sequence')
    if left is None or right is None:
        continue
    meta_b, base = left
    meta_c, cand = right
    phases_b = [frame['phase'] for frame in meta_b['frames']]
    phases_c = [frame['phase'] for frame in meta_c['frames']]
    require(phases_b == phases_c, pose + ': unmatched noise phases')
    require([frame['camera'] for frame in meta_b['frames']] == [frame['camera'] for frame in meta_c['frames']], pose + ': unmatched diagnostic camera paths')
    directions_b = [frame['direction'] for frame in meta_b['frames']]
    directions_c = [frame['direction'] for frame in meta_c['frames']]
    ups_b = [frame['up'] for frame in meta_b['frames']]
    ups_c = [frame['up'] for frame in meta_c['frames']]
    require(directions_b == directions_c and ups_b == ups_c, pose + ': unmatched diagnostic orientation')
    require(all(direction == directions_b[0] for direction in directions_b) and all(up == ups_b[0] for up in ups_b), pose + ': diagnostic orientation changed during translation')
    row = {'pose': pose, 'motion': motion, 'fullKernelPairMaximumDifference': float(np.max(np.abs(base['fullColor'] - cand['fullColor'])))}
    require(np.allclose(base['fullColor'], cand['fullColor'], atol=1e-5, rtol=1e-4), pose + ': matched full-kernel inputs did not produce matching reference')
    # Same-jitter groups avoid labelling real subpixel image variation as random temporal noise.
    for name, planes in [('baseline', base), ('candidate', cand)]:
        groups = []
        for phase in range(8):
            indices = [index for index, value in enumerate(phases_b) if index >= 32 and value % 8 == phase]
            samples = planes['cloudColor'][indices]
            target = planes['fullColor'][indices].mean(axis=0)
            complete_domain = np.all(planes['limit'][indices, ..., 0] < 0, axis=0)
            if complete_domain.any():
                groups.append((float(samples.var(axis=0)[complete_domain].mean()), float(np.mean((samples[:, complete_domain, :] - target[complete_domain]) ** 2))))
        require(bool(groups), pose + ': no complete-cloud region left for quality observation')
        row[name] = {'samePhaseTemporalVariance': float(np.mean([item[0] for item in groups])), 'finiteReferenceRmse': float(np.sqrt(np.mean([item[1] for item in groups])))} if groups else None
    row['interpretation'] = 'Complete-ray regions only, grouped by fixed jitter phase. Moving-frame variation includes actual signal change; finite correlated STBN samples are not a converged unbiased ground truth. Metrics require visual review.'
    result['pairedQuality'].append(row)

for item in execution['screenshots']:
    file = directory / item['file']
    pixels = np.asarray(Image.open(file).convert('RGB'))
    require(pixels.shape[:2] == (item['height'], item['width']), item['file'] + ': screenshot dimensions differ')
    result['images'].append({**item, 'sha256': hashlib.sha256(file.read_bytes()).hexdigest()})

result['status'] = 'failed' if result['failures'] else 'passed-numerical-mechanism-awaiting-visual-review'
result['qualityAcceptance'] = 'pending; no performance, mobile or long-term acceptance inferred'
(directory / 'quantitative.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
print(json.dumps({'status': result['status'], 'failures': result['failures'], 'controlCounts': result['controlCounts'], 'pairedQuality': result['pairedQuality']}, indent=2))
if result['failures']:
    raise SystemExit(1)
