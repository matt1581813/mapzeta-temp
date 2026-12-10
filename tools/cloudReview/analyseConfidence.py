"""Compare saved real-kernel cloud sequences; this is not an FPS benchmark."""
import json
import sys
from pathlib import Path
import numpy as np

def decode(directory, scale):
    metadata = json.loads((directory / 'result.json').read_text())['metadata']
    raw = (directory / 'sequence.bin').read_bytes()
    roi = metadata['roi']
    count = len(metadata['frames'])
    planes = {}
    for plane in metadata['planes']:
        planes[plane['name']] = np.ndarray(
            (count, roi['height'], roi['width'], plane['channels']),
            dtype='<f4' if plane['bytes'] == 4 else 'u1', buffer=raw,
            offset=plane['offset'],
            strides=(metadata['frameStride'], plane['stride'], plane['channels'] * plane['bytes'], plane['bytes']),
        ).astype(float)
    planes['count'] = planes['cloudComplete'][..., 1] / scale
    return metadata, planes

baseline_path, candidate_path, output_path = map(Path, sys.argv[1:4])
baseline_meta, baseline = decode(baseline_path, 1)
candidate_meta, candidate = decode(candidate_path, float(sys.argv[4]) if len(sys.argv) > 4 else 31)
views_equal = all(
    all(a[key] == b[key] for key in ['camera', 'direction', 'up', 'jitter', 'phase'])
    for a, b in zip(baseline_meta['frames'], candidate_meta['frames'])
)
reference_delta = float(np.max(np.abs(baseline['fullColor'] - candidate['fullColor'])))
if not views_equal or reference_delta != 0:
    raise ValueError('Pair does not share exactly matching views and full-kernel reference')
alpha = baseline['fullColor'][64:, ..., 3].mean(0)
groups = {}
for index, frame in enumerate(baseline_meta['frames'][64:]):
    groups.setdefault(tuple(frame['jitter']), []).append(index)
result = {'baseline': str(baseline_path), 'candidate': str(candidate_path),
          'fullReferenceMaximumDifference': reference_delta, 'viewsEqual': views_equal, 'rows': []}
for label, planes in [('baseline', baseline), ('candidate', candidate)]:
    for region, mask in [('cloud', alpha > .01), ('edge', (alpha > .01) & (alpha < .95)), ('dense', alpha >= .95)]:
        colors, reference = planes['cloudColor'][64:], planes['fullColor'][64:]
        errors, variances = [], []
        for indices in groups.values():
            errors.extend(((colors[indices] - reference[indices].mean(0)) ** 2)[:, mask].reshape(-1))
            variances.extend(colors[indices].var(0)[mask].reshape(-1))
        counts = planes['count'][64:, mask]
        routes = planes['diagnostic'][64:, ..., 0][:, mask]
        result['rows'].append({
            'variant': label, 'region': region, 'pixels': int(mask.sum()),
            'countMean': float(counts.mean()), 'countP50': float(np.median(counts)),
            'countP90': float(np.quantile(counts, .9)),
            'sameJitterVariance': float(np.mean(variances)),
            'finiteReferenceRMSE': float(np.sqrt(np.mean(errors))),
            'emptyRouteFraction': float((routes == 9).mean()),
            'rejectionFraction': float(np.isin(routes, [4, 5, 6, 7]).mean()),
        })
output_path.write_text(json.dumps(result, indent=2))
print(json.dumps(result, indent=2))
