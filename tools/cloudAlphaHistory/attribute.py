"""Inspect retained GPU samples for attribution; this CPU calculation is not a production acceptance test."""
import json
from pathlib import Path

import numpy as np

root = Path('.ai/subagents_tasks/2026-11-16/cloud-temporal-quality/runs/2026-11-16T03-40-14-877Z-native')
output = Path('.ai/subagents_tasks/2026-11-16/cloud-alpha-history/attribution.json')
bayer_indices = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]
results = []
for name, target, current_source in [('thin-inside-phase-4', (15, 8), (9, 9)), ('thin-inside-phase-13', (0, 10), (6, 11))]:
    meta = json.loads((root / (name + '.json')).read_text())
    binary = (root / (name + '.bin')).read_bytes()
    planes = {}
    for row in meta['layout']['planes']:
        planes[row['name']] = np.ndarray((16, 16, row['channels']), dtype='<f4' if row['bytes'] == 4 else 'u1', buffer=binary, offset=row['offset'], strides=(row['stride'], row['channels'] * row['bytes'], row['bytes']))
    full = planes['fullColor']
    x, y = target
    sx, sy = current_source
    current = full[sy, sx]
    assert np.array_equal(current, planes['candidateColor'][y, x])
    front = planes['fullFront'][sy, sx, 0]
    phase_index = bayer_indices.index(meta['phase'] % 16)
    offset = (phase_index % 4, phase_index // 4)
    samples = [float(current[3])]
    neighbours = []
    low_position = (np.asarray(target, dtype=np.float32) + np.float32(.5)) / np.float32(4) - np.float32(.5)
    for delta in [(1, 0), (0, -1), (0, 1), (-1, 0)]:
        position = low_position + np.asarray(delta, dtype=np.float32)
        base = np.floor(position).astype(int)
        fraction = position - base
        weighted = np.float32(0)
        weight = np.float32(0)
        taps = []
        for ty in range(2):
            for tx in range(2):
                w = np.float32((fraction[0] if tx else 1 - fraction[0]) * (fraction[1] if ty else 1 - fraction[1]))
                low = np.clip(base + (tx, ty), 0, 3)
                px, py = low * 4 + offset
                tap_front = planes['fullFront'][py, px, 0]
                valid = w > 0 and planes['rays'][py, px, 0] < 0 and tap_front >= 0 and abs(tap_front - front) <= np.float32(1) + np.float32(.02) * abs(front)
                taps.append({'pixel': [int(px), int(py)], 'weight': float(w), 'valid': bool(valid), 'alpha': float(full[py, px, 3]), 'front': float(tap_front)})
                if valid:
                    weighted = np.float32(weighted + np.float32(full[py, px, 3] * w))
                    weight = np.float32(weight + w)
        value = np.float32(weighted / weight) if weight else current[3]
        samples.append(float(value))
        neighbours.append({'direction': delta, 'alpha': float(value), 'fallback': bool(weight == 0), 'taps': taps})
    values = np.asarray(samples, dtype=np.float32)
    mean = np.mean(values, dtype=np.float32)
    sigma = np.sqrt(np.maximum(np.mean(values * values, dtype=np.float32) - mean * mean, np.float32(0)))
    interval = [float(max(0, mean - 2 * sigma)), float(min(1, mean + 2 * sigma))]
    alpha_taps = []
    for dy in range(-1, 2):
        for dx in range(-1, 2):
            low = np.clip(np.asarray((x // 4 + dx, y // 4 + dy)), 0, 3)
            px, py = low * 4 + offset
            limit = float(planes['rays'][py, px, 0])
            alpha_taps.append({'lowOffset': [dx, dy], 'low': low.tolist(), 'pixel': [int(px), int(py)], 'front': float(planes['fullFront'][py, px, 0]), 'alpha': float(full[py, px, 3]), 'truncatedLimit': limit, 'complete': limit < 0})
    complete_alpha = np.asarray([tap['alpha'] for tap in alpha_taps if tap['complete']], dtype=np.float32)
    broad_mean = np.mean(complete_alpha, dtype=np.float32)
    broad_sigma = np.sqrt(np.maximum(np.mean(complete_alpha * complete_alpha, dtype=np.float32) - broad_mean * broad_mean, np.float32(0)))
    broad = {'taps': alpha_taps, 'count': len(complete_alpha), 'minMax': [float(complete_alpha.min()), float(complete_alpha.max())], 'mean': float(broad_mean), 'standardDeviation': float(broad_sigma), 'gamma2MomentIntervalClippedToPhysicalRange': [float(max(0, broad_mean - 2 * broad_sigma)), float(min(1, broad_mean + 2 * broad_sigma))]}
    center_x, center_y = (np.asarray((x // 4, y // 4)) * 4 + offset)
    center = {'pixel': [int(center_x), int(center_y)], 'color': full[center_y, center_x].tolist(), 'front': float(planes['fullFront'][center_y, center_x, 0]), 'truncatedLimit': float(planes['rays'][center_y, center_x, 0]), 'rgbMAEToTargetFull': float(np.abs(full[center_y, center_x, :3].astype(np.float64) - full[y, x, :3].astype(np.float64)).mean()), 'alphaErrorToTargetFull': float(abs(full[center_y, center_x, 3] - full[y, x, 3]))}
    nearest_error = {'rgbMAEToTargetFull': float(np.abs(current[:3].astype(np.float64) - full[y, x, :3].astype(np.float64)).mean()), 'alphaErrorToTargetFull': float(abs(current[3] - full[y, x, 3]))}
    results.append({'name': name, 'acceptedPhase': meta['phase'], 'target': target, 'hardFallbackSource': current_source, 'full': full[y, x].tolist(), 'hard': planes['candidateColor'][y, x].tolist(), 'baselineResolved': planes['baselineColor'][y, x].tolist(), 'currentFront': float(front), 'nearestError': nearest_error, 'centerLow': center, 'currentAndNeighbourAlpha': samples, 'neighbours': neighbours, 'sampleMinMax': [float(values.min()), float(values.max())], 'mean': float(mean), 'standardDeviation': float(sigma), 'gamma2MomentIntervalClippedToPhysicalRange': interval, 'complete3x3Alpha': broad, 'scope': 'Counterfactual interval analysis from retained same-slice full/Bayer samples; not GPU observation of helper inputs or a production test'})
output.write_text(json.dumps({'cases': results}, indent=2) + '\n')
print(json.dumps([{'case': row['name'], 'full': row['full'], 'nearestError': row['nearestError'], 'centerLow': row['centerLow'], 'currentAlpha': row['hard'][3], 'baselineResolvedAlpha': row['baselineResolved'][3], 'sampleMinMax': row['sampleMinMax'], 'momentInterval': row['gamma2MomentIntervalClippedToPhysicalRange'], 'complete3x3': row['complete3x3Alpha']} for row in results]))
