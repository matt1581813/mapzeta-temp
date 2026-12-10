"""Trace saved production fronts; descriptive replay, not a replacement correctness oracle or GPU run."""
import hashlib
import json
import sys
from pathlib import Path

import numpy as np

directory = Path(sys.argv[1])


def describe(values):
    a = np.asarray(values, dtype=np.float64)
    a = a[np.isfinite(a)]
    if not len(a):
        return {'count': 0}
    return {'count': int(len(a)), 'minimum': float(a.min()), 'p50': float(np.quantile(a, .5)), 'p95': float(np.quantile(a, .95)), 'maximum': float(a.max()), 'mean': float(a.mean())}


def load(name):
    metadata = json.loads((directory / (name + '.json')).read_text(encoding='utf-8'))
    path = directory / (name + '.bin')
    raw = np.memmap(path, mode='r', dtype='u1')
    count = len(metadata['frames'])
    roi = metadata['roi']
    planes = {}
    for row in metadata['planes']:
        dtype = '<f4' if row['type'] == 'f32' else 'u1'
        planes[row['name']] = np.ndarray((count, roi['height'], roi['width'], row['channels']), dtype=dtype, buffer=raw, offset=row['offset'], strides=(metadata['frameStride'], row['stride'], row['channels'] * row['bytes'], row['bytes']))
    return metadata, planes, {'path': path.as_posix(), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}


def analyse(name):
    metadata, planes, identity = load(name)
    front = planes['fullFront'][..., 0]
    stored = planes['cloudFront'][..., 0]
    limit = planes['limit'][..., 0]
    complete = planes['cloudComplete'][..., 0] > 127
    routes = planes['diagnostic'][..., 0].astype(int)
    roi = metadata['roi']
    count, height, width = front.shape
    fresh = np.zeros(front.shape, dtype=bool)
    guide = np.full(front.shape, np.nan)
    observed_guide_upper_bound = np.full(front.shape, np.nan)
    observed_supports = np.zeros(front.shape, dtype=np.uint8)
    # Only reconstruct the guide where every source in its real 3x3 Bayer support was retained in the ROI.
    for frame, row in enumerate(metadata['frames']):
        ox, oy = (int(value) for value in row['sampling'][:2])
        for y in range(height):
            gy = roi['y'] + y
            for x in range(width):
                gx = roi['x'] + x
                fresh[frame, y, x] = min(gx // 4 * 4 + ox, metadata['width'] - 1) == gx and min(gy // 4 * 4 + oy, metadata['height'] - 1) == gy
                samples = []
                available = True
                for dy in (-1, 0, 1):
                    sy = min(max(gy // 4 + dy, 0) * 4 + oy, metadata['height'] - 1) - roi['y']
                    for dx in (-1, 0, 1):
                        sx = min(max(gx // 4 + dx, 0) * 4 + ox, metadata['width'] - 1) - roi['x']
                        if not (0 <= sx < width and 0 <= sy < height):
                            available = False
                        elif limit[frame, sy, sx] < 0 and front[frame, sy, sx] >= 0:
                            samples.append(float(front[frame, sy, sx]))
                if available and samples:
                    guide[frame, y, x] = min(samples)
                if samples:
                    observed_guide_upper_bound[frame, y, x] = min(samples)
                    observed_supports[frame, y, x] = len(samples)
    eligible = complete & (limit < 0) & (stored >= 0)
    eligible[0] = False
    selected_fresh = eligible & fresh
    selected_spatial = eligible & ~fresh & np.isfinite(guide)
    result = {'name': name, 'input': identity, 'scope': 'Static camera, unchanged physical field. Guide/source tracing is restricted to fully retained 3x3 supports; original complete/front gates remain unchanged.',
              'frontMeters': describe(front[(limit < 0) & (front >= 0)]),
              'freshStoredMinusPhysicalMeters': describe(stored[selected_fresh] - front[selected_fresh]),
              'spatialStoredMinusReconstructedGuideMeters': describe(stored[selected_spatial] - guide[selected_spatial]),
              'freshPhysicalMinusNearestGuideMeters': describe((front - guide)[selected_fresh & np.isfinite(guide)]),
              'freshPhysicalGuideNormalizedDifference': describe(((front - guide) / (1 + .02 * np.abs(front)))[selected_fresh & np.isfinite(guide)]),
              'freshKnownSupportGapLowerBoundMeters': describe((front - observed_guide_upper_bound)[selected_fresh & (observed_supports >= 2)]),
              'freshKnownSupportGapLowerBoundOverTolerance': describe(((front - observed_guide_upper_bound) / (1 + .02 * np.abs(front)))[selected_fresh & (observed_supports >= 2)]),
              'routesFresh': {str(k): int((routes[selected_fresh] == k).sum()) for k in np.unique(routes[selected_fresh])},
              'routesNonfresh': {str(k): int((routes[eligible & ~fresh] == k).sum()) for k in np.unique(routes[eligible & ~fresh])}, 'lags': {}}
    for lag in (8, 16, 64):
        same = np.array([metadata['frames'][i]['camera'] == metadata['frames'][i - lag]['camera'] and metadata['frames'][i]['jitter'] == metadata['frames'][i - lag]['jitter'] for i in range(lag, count)])
        mask = (limit[lag:] < 0) & (limit[:-lag] < 0) & (front[lag:] >= 0) & (front[:-lag] >= 0) & same[:, None, None]
        delta = np.abs(front[lag:] - front[:-lag])
        ratios = delta / (1 + .02 * np.abs(front[lag:]))
        row = {'physicalAbsoluteDifferenceMeters': describe(delta[mask]), 'physicalDifferenceOverOriginalTolerance': describe(ratios[mask]), 'physicalExceedsTolerance': int((ratios[mask] > 1).sum()), 'physicalBitwiseEqual': int((front[lag:][mask] == front[:-lag][mask]).sum())}
        if lag != 8:
            valid = mask & np.isfinite(guide[lag:]) & np.isfinite(guide[:-lag])
            values = np.abs(guide[lag:] - guide[:-lag]) / (1 + .02 * np.abs(guide[lag:]))
            row['sameBayerGuideDifferenceOverTolerance'] = describe(values[valid])
            row['guideExceedsTolerance'] = int((values[valid] > 1).sum())
        result['lags'][str(lag)] = row
    original = []
    uniform = []
    agreements = []
    examples = []
    source_pairs = {}
    # Stationary-origin reprojection changes raster UV by previous minus current scene jitter.
    # The expected mapped distance remains the current guide distance; no exposure/color scale enters it.
    for frame in range(1, count):
        shift = (np.array(metadata['frames'][frame - 1]['jitter']) - np.array(metadata['frames'][frame]['jitter'])) * [metadata['width'], metadata['height']]
        for y, x in np.argwhere(eligible[frame]):
            px, py = x + shift[0], y + shift[1]
            bx, by = int(np.floor(px)), int(np.floor(py))
            fx, fy = px - bx, py - by
            taps = [(by + dy, bx + dx, (fx if dx else 1 - fx) * (fy if dy else 1 - fy)) for dy in range(2) for dx in range(2)]
            if any(not (0 <= sx < width and 0 <= sy < height) for sy, sx, w in taps if w > 0):
                continue
            def gate(expected, corrected):
                for sy, sx, weight in taps:
                    if weight <= 0:
                        continue
                    if not complete[frame - 1, sy, sx]:
                        return 7
                    prior = float(stored[frame - 1, sy, sx])
                    if corrected and fresh[frame - 1, sy, sx]:
                        if not np.isfinite(guide[frame - 1, sy, sx]):
                            return -1
                        prior = guide[frame - 1, sy, sx]
                    if prior < 0 or abs(prior - expected) > 1 + .02 * abs(expected):
                        return 6
                return 0
            observed = int(routes[frame, y, x])
            predicted = gate(float(stored[frame, y, x]), False)
            agreements.append((observed in (6, 7)) == (predicted in (6, 7)))
            if observed == predicted == 6:
                for sy, sx, weight in taps:
                    if weight <= 0 or not complete[frame - 1, sy, sx]:
                        break
                    previous = float(stored[frame - 1, sy, sx])
                    value = float(stored[frame, y, x])
                    if previous < 0 or abs(previous - value) > 1 + .02 * abs(value):
                        label = ('fresh' if fresh[frame, y, x] else 'spatial') + '-current_vs_' + ('fresh' if fresh[frame - 1, sy, sx] else 'spatial') + '-prior'
                        source_pairs.setdefault(label, []).append(value - previous)
                        break
            if not np.isfinite(guide[frame, y, x]):
                continue
            corrected = gate(float(guide[frame, y, x]), True)
            if corrected < 0:
                continue
            original.append((bool(fresh[frame, y, x]), predicted))
            uniform.append((bool(fresh[frame, y, x]), corrected))
            if fresh[frame, y, x] and predicted == 6 and corrected == 0 and len(examples) < 5:
                examples.append({'frame': frame, 'pixel': [roi['x'] + int(x), roi['y'] + int(y)], 'physicalCurrentMeters': float(front[frame, y, x]), 'storedCurrentMeters': float(stored[frame, y, x]), 'nearestCurrentGuideMeters': float(guide[frame, y, x]), 'priorTaps': [{'pixel': [roi['x'] + sx, roi['y'] + sy], 'weight': float(w), 'storedMeters': float(stored[frame - 1, sy, sx]), 'fresh': bool(fresh[frame - 1, sy, sx]), 'guideMeters': float(guide[frame - 1, sy, sx])} for sy, sx, w in taps if w > 0]})
    result['stationaryFootprintGateReplay'] = {'observations': len(agreements), 'rejectClassificationAgreement': sum(agreements) / len(agreements)}
    result['sameSupportCounterfactual'] = {'scope': 'Descriptive source-consistency experiment only: replace fresh guide with the same saved 3x3 nearest complete guide used by nonfresh, for both current and previous fresh texels. Not a product change or accepted quality oracle.'}
    for label, rows in [('original', original), ('uniformGuide', uniform)]:
        result['sameSupportCounterfactual'][label] = {kind: {'pixels': sum(flag == flag_value for flag, reason in rows), 'distanceRejected': sum(flag == flag_value and reason == 6 for flag, reason in rows), 'completeRejected': sum(flag == flag_value and reason == 7 for flag, reason in rows), 'geometryAccepted': sum(flag == flag_value and reason == 0 for flag, reason in rows)} for kind, flag_value in [('fresh', True), ('nonfresh', False)]}
    result['examples'] = examples
    result['firstDistanceRejectSourcePairs'] = {key: describe(value) for key, value in source_pairs.items()}
    result['completeGuideCoverageLimit'] = 'The16x16 ROI encloses the real Box; complete fresh rays lie mostly outside its silhouette near ROI borders. No eligible fresh ray has its full3x3 Bayer support retained. Fresh guide counterfactual cannot be completed from this evidence; known-support minima give only an upper bound on the actual min-guide, hence a lower bound on source discrepancy.'
    return result


report = {'scope': 'Offline retained fronts and source provenance; no GPU, threshold change, or product edit.', 'rows': [analyse('candidate-' + pose + '-static') for pose in ('local', 'below')]}
(directory / 'frontAnalysis.json').write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
for row in report['rows']:
    print(json.dumps({key: row[key] for key in ('name', 'freshKnownSupportGapLowerBoundMeters', 'freshKnownSupportGapLowerBoundOverTolerance', 'firstDistanceRejectSourcePairs', 'stationaryFootprintGateReplay')}, indent=2))
