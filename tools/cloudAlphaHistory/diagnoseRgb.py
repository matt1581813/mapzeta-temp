"""Attribute retained RGB differences; CPU moment replay here is diagnostic, not an acceptance oracle."""
import json
from pathlib import Path

import numpy as np

root = Path('.ai/subagents_tasks/2026-11-16/cloud-alpha-history/runs/2026-11-16T04-35-26-616Z-native')
raw = json.loads((root / 'raw.json').read_text())
quantitative = json.loads((root / 'quantitative.json').read_text())
bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]


def load(name):
    meta = json.loads((root / (name + '.json')).read_text())
    data = (root / (name + '.bin')).read_bytes()
    width, height = meta['layout']['width'], meta['layout']['height']
    return meta, {row['name']: np.ndarray((height, width, row['channels']), dtype='<f4' if row['bytes'] == 4 else 'u1', buffer=data, offset=row['offset'], strides=(row['stride'], row['channels'] * row['bytes'], row['bytes'])) for row in meta['layout']['planes']}


records = []
case_names = [row['name'] for row in raw['result']['cases']]
for report in quantitative['cases']:
    if report['candidateVsUnrestrictedRgb']['withinOriginalNumericGate']:
        continue
    name = report['name']
    meta, planes = load(name)
    width, height = meta['layout']['width'], meta['layout']['height']
    delta = np.abs(planes['candidateColor'][:, :, :3].astype(np.float64) - planes['baselineColor'][:, :, :3].astype(np.float64))
    y, x, channel = np.unravel_index(np.argmax(delta), delta.shape)
    phase_index = bayer.index(meta['phase'] % 16)
    offset = (phase_index % 4, phase_index // 4)
    chosen = planes['candidateColor'][y, x]
    chosen_front = planes['candidateFront'][y, x, 0]
    matches = []
    for ly in range((height + 3) // 4):
        for lx in range((width + 3) // 4):
            sx, sy = min(lx * 4 + offset[0], width - 1), min(ly * 4 + offset[1], height - 1)
            if np.array_equal(planes['fullColor'][sy, sx], chosen) and planes['fullFront'][sy, sx, 0] == chosen_front:
                matches.append([sx, sy])
    record = {'case': name, 'target': [int(x), int(y)], 'channel': int(channel), 'maximumRGBDifference': float(delta[y, x, channel]), 'candidate': chosen.tolist(), 'baseline': planes['baselineColor'][y, x].tolist(), 'full': planes['fullColor'][y, x].tolist(), 'candidateFront': float(chosen_front), 'freshCurrentMatchesRGBAAndFrontExactly': matches}
    previous_index = case_names.index(name) - 1
    if previous_index >= 0:
        previous_meta, previous = load(case_names[previous_index])
        if previous_meta['layout']['width'] == width and previous_meta['layout']['height'] == height:
            previous_front = previous['candidateFront'][y, x, 0]
            record['previousCapturedFrontAtSamePixel'] = float(previous_front)
            record['frontDifferenceAtSamePixel'] = float(abs(previous_front - chosen_front))
            record['frontTolerance'] = float(np.float32(1) + np.float32(.02) * abs(chosen_front))
        del previous
    if matches:
        current = chosen
        low_position = (np.asarray((x, y), dtype=np.float32) + np.float32(.5)) / np.float32(4) - np.float32(.5)
        samples = [current]
        for direction in [(1, 0), (0, -1), (0, 1), (-1, 0)]:
            p = low_position + np.asarray(direction, dtype=np.float32)
            base = np.floor(p).astype(int)
            fraction = p - base
            value = np.zeros(4, dtype=np.float32)
            weight = np.float32(0)
            for ty in range(2):
                for tx in range(2):
                    w = np.float32((fraction[0] if tx else 1 - fraction[0]) * (fraction[1] if ty else 1 - fraction[1]))
                    low = np.clip(base + (tx, ty), (0, 0), ((width + 3) // 4 - 1, (height + 3) // 4 - 1))
                    sx, sy = min(low[0] * 4 + offset[0], width - 1), min(low[1] * 4 + offset[1], height - 1)
                    front = planes['fullFront'][sy, sx, 0]
                    if w > 0 and planes['rays'][sy, sx, 0] < 0 and front >= 0 and abs(front - chosen_front) <= np.float32(1) + np.float32(.02) * abs(chosen_front):
                        value = np.asarray(value + np.asarray(planes['fullColor'][sy, sx] * w, dtype=np.float32), dtype=np.float32)
                        weight = np.float32(weight + w)
            samples.append(np.asarray(value / weight, dtype=np.float32) if weight else current)
        first = samples[0].copy()
        second = samples[0] * samples[0]
        for sample in samples[1:]:
            first = np.asarray(first + sample, dtype=np.float32)
            second = np.asarray(second + sample * sample, dtype=np.float32)
        mean = np.asarray(first / np.float32(5), dtype=np.float32)
        deviation = np.sqrt(np.maximum(second / np.float32(5) - mean * mean, np.float32(0))) * np.float32(2)
        half_width = np.asarray(deviation[:3] + np.float32(1e-7), dtype=np.float32)
        distance = np.asarray(current[:3] - mean[:3], dtype=np.float32)
        largest = np.max(np.abs(distance / half_width))
        replay = np.asarray(mean[:3] + distance / largest, dtype=np.float32) if largest > 1 else current[:3]
        record['cpuAttributionOnly'] = {'samplesRGB': [sample[:3].tolist() for sample in samples], 'meanRGB': mean[:3].tolist(), 'deviationRGB': deviation[:3].tolist(), 'currentUnitLargest': float(largest), 'fallbackClipRGB': replay.tolist(), 'replayVsBaselineMaximum': float(np.max(np.abs(replay.astype(np.float64) - planes['baselineColor'][y, x, :3].astype(np.float64))))}
    records.append(record)
(root / 'rgbDifferenceAttribution.json').write_text(json.dumps({'scope': 'Saved GPU witnesses plus explicitly labelled CPU attribution; no new GPU or changed acceptance gate', 'cases': records}, indent=2) + '\n')
print(json.dumps(records, indent=2))
