"""Evaluate the frozen shadow mechanism gates from the single retained run."""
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
    raise ValueError('Frozen manifest changed')
manifest = json.loads(manifest_bytes)
result = {'manifest': identity, 'scope': 'Default512 ordinary Viewer shadow-input mechanism. CPU extreme geometry is separate. No final cloud quality/GPU<60/presented240FPS/denoising acceptance.', 'failures': [], 'windows': [], 'imageObservations': []}


def require(condition, message):
    if not condition:
        result['failures'].append(message)


require(execution['status'] != 'failed', 'Native execution failed')
require(not execution['errors'], 'Unexpected page errors')
require(len(execution['screenshots']) == manifest['qualityGates']['requiredScreenshots'], 'Two primary screenshots missing')
require(len(execution['workers']) == 4 and all(row.get('closedAt') for row in execution['workers']), 'Four real Workers did not all close')
for row in raw['windows']:
    gaps = np.asarray(row['gapsMs'])
    cpu = np.asarray(row['frameCpuMs'])
    before, after = row['nativeBefore'], row['nativeAfter']
    delta = {key: after['counts'][key] - value for key, value in before['counts'].items()}
    require(not row['frameCap'] and len(cpu) >= 32, row['name'] + ': short or capped window')
    require(all(delta[key] == 0 for key in ('textures', 'buffers', 'views', 'groups', 'waits')), row['name'] + ': stable native creation/waits changed')
    require(before['extent'] == after['extent'] == [2560, 1440], row['name'] + ': physical extent mismatch')
    require(before['adapter']['vendor'] == 'nvidia' and before['adapter']['architecture'] == 'lovelace', row['name'] + ': actual Scene adapter mismatch')
    require(row['before']['shadow']['resolution'] == 512, row['name'] + ': unexpected shadow resolution')
    if not row['move']:
        require(delta['shadow'] > 0 if row['variant'] == 'baseline' else delta['shadow'] == 0, row['name'] + ': stationary shadow mechanism failed')
    path_error = 0
    if row['move']:
        path_error = max(abs(y - row['originY'] - 300 * min(t, manifest['qualityGates']['measureMs']) / 1000) for t, y in row['path'])
        require(path_error < 1e-9, row['name'] + ': actual camera differs from the common time function')
    # nvidia-smi has a rolling window: report only samples safely inside measurement, retaining all raw samples separately.
    telemetry = [sample for sample in execution['telemetry'] if row['startedAt'] + 750 <= sample['at'] <= row['finishedAt']]
    result['windows'].append({'name': row['name'], 'count': len(cpu), 'submittedIntervalFps': float(1000 / gaps.mean()), 'gapMs': {'p95': float(np.quantile(gaps, .95)), 'p99': float(np.quantile(gaps, .99)), 'maximum': float(gaps.max()), 'atLeast25': int((gaps >= 25).sum()), 'atLeast50': int((gaps >= 50).sum())}, 'frameCpuMs': {'mean': float(cpu.mean()), 'maximum': float(cpu.max())}, 'nativeDelta': delta, 'cameraPathMaximumErrorMeters': path_error, 'interiorTelemetry': telemetry})

candidate = next(row for row in raw['variants'] if row['variant'] == 'candidate')
require(len(candidate['raster']) == 8 and all(row['maximum'] == 0 for row in candidate['raster']), 'Eight actual raster controls failed')
for first, second in [('resizeBefore', 'resizeSmall'), ('resizeSmall', 'resizeAfter'), ('resizeAfter', 'lightAfter'), ('lightAfter', 'densityAfter')]:
    require(candidate[second]['shadow']['statistics']['shadowPasses'] > candidate[first]['shadow']['statistics']['shadowPasses'], second + ': real transition did not update shadows')
require(candidate['rejectAfter']['serial'] == candidate['rejectBefore']['serial'] and candidate['rejectAfter']['shadow']['dirtyMask'] != 0, 'Rejected shadow submit lost retry')
require(candidate['recoveryAfter']['serial'] == candidate['rejectAfter']['serial'] + 1 and candidate['recoveryAfter']['shadow']['dirtyMask'] == 0, 'Shadow recovery did not settle')
require(candidate['acceptedAfter']['serial'] == candidate['acceptedBefore']['serial'] + 1 and candidate['acceptedAfter']['shadow']['dirtyMask'] == 0, 'Accepted observer did not settle shadow state')
for row in raw['variants']:
    final = row['final']
    require(all(value == 0 for value in final['before'].values()) and all(value == 0 for value in final['after'].values()), row['variant'] + ': Backend resources remain')
    require(final['counts']['liveNativeTextures'] == final['counts']['liveNativeBuffers'] == final['counts']['waits'] == 0, row['variant'] + ': native resource/wait imbalance')
    require(not final['errors'] and not row['environmentErrors'], row['variant'] + ': native/environment errors')

for variant in ('baseline', 'candidate'):
    path = directory / (variant + '-cesium-static.png')
    rgb = np.asarray(Image.open(path).convert('RGB'), dtype=np.float64)
    luma = rgb[64:, :, :] @ np.array([.2126, .7152, .0722])
    detail = {}
    for scale in (1, 2, 4, 8, 16):
        down = luma.reshape(luma.shape[0] // 2, 2, luma.shape[1] // 2, 2).mean(axis=(1, 3))
        residual = luma - down.repeat(2, axis=0).repeat(2, axis=1)
        detail[f'{scale}-to-{scale * 2}'] = float(np.sqrt(np.mean(residual * residual)))
        luma = down
    result['imageObservations'].append({'variant': variant, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'encodedLumaDetailRms': detail, 'limitation': 'Same static pose, no converged truth or matched STBN/jitter/dither phase guarantee. This describes coarse texture; it is not a new image-quality gate.'})

result['status'] = 'failed' if result['failures'] else 'passed-shadow-mechanism-awaiting-main-review'
(directory / 'quantitative.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
print(json.dumps({'status': result['status'], 'failures': result['failures'], 'windows': [{key: row[key] for key in ('name', 'count', 'submittedIntervalFps', 'nativeDelta', 'cameraPathMaximumErrorMeters', 'interiorTelemetry')} for row in result['windows']]}, indent=2))
if result['failures']:
    raise SystemExit(1)
