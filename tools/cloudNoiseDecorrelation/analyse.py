"""Evaluate retained GPU noise bytes and physical screenshots, without rerunning the renderer."""
import base64
import json
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

directory = Path(sys.argv[1])
common = subprocess.run([sys.executable, 'tools/cloudTemporalDenoising/analyse.py', str(directory)], capture_output=True, text=True, timeout=60)
raw = json.loads((directory / 'raw.json').read_text(encoding='utf-8'))
execution = json.loads((directory / 'results.json').read_text(encoding='utf-8'))
manifest = json.loads(Path(execution['preflight']['manifest']['path']).read_text(encoding='utf-8'))
gates = manifest['qualityGates']
report = {'commonAnalysisExitCode': common.returncode, 'failures': [], 'images': []}
if common.returncode:
    report['failures'].append('Existing lifecycle/geometry/temporal integration gates failed')
    report['commonAnalysisOutput'] = common.stdout + common.stderr


def correlation(a, b):
    a = a - a.mean()
    b = b - b.mean()
    return float((a * b).sum() / np.sqrt((a * a).sum() * (b * b).sum()))


noise = next(row for row in raw['variants'] if row['variant'] == 'candidate')['controls']['noise']
pixels = np.frombuffer(base64.b64decode(noise['rgba8Base64']), dtype=np.uint8).reshape(256, 256, 4)
old = pixels[..., 0].astype(float)
new = pixels[..., 1].astype(float)
report['gpuNoise'] = {
    'badCyclePixels': int((pixels[..., 2] != 255).sum()),
    'firstTileDifferentPixels': int((old[:128, :128] != new[:128, :128]).sum()),
    'legacyCorrelation128': [correlation(old[:, :128], old[:, 128:]), correlation(old[:128], old[128:])],
    'candidateCorrelation128': [correlation(new[:, :128], new[:, 128:]), correlation(new[:128], new[128:])],
    'tileMeans': [float(new[y:y + 128, x:x + 128].mean()) for y in (0, 128) for x in (0, 128)],
    'tileVariances': [float(new[y:y + 128, x:x + 128].var()) for y in (0, 128) for x in (0, 128)],
}
if report['gpuNoise']['badCyclePixels'] or report['gpuNoise']['firstTileDifferentPixels']:
    report['failures'].append('Actual sampler range/cycle/first-tile contract failed')
if max(abs(value) for value in report['gpuNoise']['candidateCorrelation128']) > gates['noiseCorrelationMaximum']:
    report['failures'].append('Actual GPU sampling still strongly repeats at128 pixels')

for variant in ('baseline', 'candidate'):
    image = np.asarray(Image.open(directory / (variant + '-cesium-local.png')).convert('RGB'), dtype=np.float64)
    luma = image[64:1344, 128:2432] @ np.array([.2126, .7152, .0722])
    reduced = luma.reshape(320, 4, 576, 4).mean(axis=(1, 3))
    high = reduced[1:-1, 1:-1] - .25 * (reduced[:-2, 1:-1] + reduced[2:, 1:-1] + reduced[1:-1, :-2] + reduced[1:-1, 2:])
    repeated = [correlation(high[:, :-32], high[:, 32:]), correlation(high[:-32], high[32:])]
    # Original pixel coordinates remain explicit: the crop starts at x128/y64.
    dx = np.diff(luma, axis=1)
    dy = np.diff(luma, axis=0)
    boundary_x = np.array([x - 129 for x in range(256, 2432, 128)])
    boundary_y = np.array([y - 65 for y in range(128, 1344, 128)])
    interior_x = np.concatenate([boundary_x + offset for offset in (-16, -8, 8, 16)])
    interior_y = np.concatenate([boundary_y + offset for offset in (-16, -8, 8, 16)])
    seams = [float(np.sqrt(np.mean(dx[:, boundary_x] ** 2) / np.mean(dx[:, interior_x] ** 2))), float(np.sqrt(np.mean(dy[boundary_y] ** 2) / np.mean(dy[interior_y] ** 2)))]
    report['images'].append({'variant': variant, 'repeatCorrelation128': repeated, 'boundaryToInteriorDifferenceRms': seams})
    if variant == 'candidate':
        if max(abs(value) for value in repeated) > gates['noiseCorrelationMaximum']:
            report['failures'].append('Rendered cloud still strongly repeats at128 pixels')
        if max(seams) > gates['seamEnergyRatioMaximum']:
            report['failures'].append('Rendered tile-boundary energy exceeds frozen threshold')

report['status'] = 'failed' if report['failures'] else 'passed-repeat-and-boundary-gates-awaiting-visual-review'
report['limits'] = 'Fixed screen-tile offsets preserve local ordering and64-cycle; this is not a proof of the original full blue-noise spectrum across tile boundaries. Static screenshot gates do not replace broader animated visual review or performance acceptance.'
(directory / 'noiseAnalysis.json').write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
print(json.dumps(report, indent=2))
if report['failures']:
    raise SystemExit(1)
