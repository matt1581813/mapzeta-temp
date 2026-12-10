import argparse
import hashlib
import json
from pathlib import Path

import numpy as np


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('sequence_directory')
    parser.add_argument('output')
    args = parser.parse_args()
    source = Path(args.sequence_directory)
    result_bytes = (source / 'result.json').read_bytes()
    metadata = json.loads(result_bytes)['metadata']
    data = (source / 'sequence.bin').read_bytes()
    frames = metadata['frames']
    count = len(frames)
    roi = metadata['roi']
    expected_bytes = count * metadata['frameStride']
    if len(data) != expected_bytes:
        raise ValueError(f'Binary footprint {len(data)} != metadata {expected_bytes}')
    planes = {}
    plane_summary = {}
    for plane in metadata['planes']:
        dtype = '<f4' if plane['type'] == 'f32' else 'u1'
        channels, width, height = plane['channels'], roi['width'], roi['height']
        values = np.ndarray((count, height, width, channels), dtype=dtype, buffer=data,
                            offset=plane['offset'], strides=(metadata['frameStride'], plane['stride'],
                                                            channels * plane['bytes'], plane['bytes']))
        planes[plane['name']] = values
        finite = np.isfinite(values)
        plane_summary[plane['name']] = {
            'shape': list(values.shape), 'finite': int(finite.sum()), 'nonfinite': int((~finite).sum()),
            'minimum': float(values[finite].min()), 'maximum': float(values[finite].max())}

    position = np.array([frame['camera'] for frame in frames], dtype=np.float64)
    direction = np.array([frame['direction'] for frame in frames], dtype=np.float64)
    up = np.array([frame['up'] for frame in frames], dtype=np.float64)
    movement = np.linalg.norm(np.diff(position, axis=0), axis=1)
    direction_delta = np.linalg.norm(np.diff(direction, axis=0), axis=1)
    serials = np.array([frame['acceptedSerial'] for frame in frames], dtype=np.int64)
    raw = planes['fullColor']
    cloud = planes['cloudColor']
    front = planes['cloudFront'][..., 0]
    raw_front = planes['fullFront'][..., 0]
    complete = planes['cloudComplete'][..., 0] >= 128
    confidence = planes['cloudComplete'][..., 1].astype(np.float64) / 31
    partial = planes['limit'][..., 0] >= 0
    route_values = planes['diagnostic'][..., 0]
    if not np.isfinite(route_values).all():
        raise ValueError('Nonfinite branch route; do not cast it to an integer')
    route = np.rint(route_values).astype(np.int32)
    stages = {}
    for name, section in [('initial', slice(0, 24)), ('motion_window', slice(24, 56)), ('stopped', slice(56, count))]:
        r = route[section]
        mask = cloud[section, ..., 3] > 0
        values, occurrences = np.unique(r, return_counts=True)
        cloud_values, cloud_occurrences = np.unique(r[mask], return_counts=True)
        stages[name] = {
            'frames': len(frames[section]), 'pixels': int(r.size), 'resolvedPositiveOpacityPixels': int(mask.sum()),
            'routesAllPixels': {str(int(v)): int(n) for v, n in zip(values, occurrences)},
            'routesPositiveOpacityOnly': {str(int(v)): int(n) for v, n in zip(cloud_values, cloud_occurrences)},
            'confidenceAllPixels': {'minimum': float(confidence[section].min()),
                                    'maximum': float(confidence[section].max()), 'mean': float(confidence[section].mean())},
            'partialReferencePixels': int(partial[section].sum()), 'incompleteOutputPixels': int((~complete[section]).sum())}

    analysis = {
        'source': source.as_posix(), 'resultSHA256': hashlib.sha256(result_bytes).hexdigest(),
        'binarySHA256': hashlib.sha256(data).hexdigest(), 'frames': count, 'extent': [metadata['width'], metadata['height']],
        'roi': roi, 'binaryBytes': len(data), 'frameStride': metadata['frameStride'], 'planes': plane_summary,
        'metadata': {
            'indexIsSequential': all(frame['index'] == index for index, frame in enumerate(frames)),
            'acceptedSerialFirstLast': [int(serials[0]), int(serials[-1])],
            'acceptedSerialIncrements': sorted(set(int(v) for v in np.diff(serials))),
            'phaseMatchesFrozen64': all(frame['phase'] == index % 64 for index, frame in enumerate(frames)),
            'maximumProjectionMismatch': max(frame['projectionMaximum'] for frame in frames),
            'jitterIndices': sorted(set(frame['jitterIndex'] for frame in frames)),
            'cameraStart': position[0].tolist(), 'cameraEnd': position[-1].tolist(),
            'totalTranslationMetres': float(np.linalg.norm(position[-1] - position[0])),
            'changedPositionFrames': (np.flatnonzero(movement > 1e-12) + 1).tolist(),
            'changedDirectionFrames': (np.flatnonzero(direction_delta > 1e-12) + 1).tolist(),
            'nonzeroTranslationStepRangeMetres': [float(v) for v in [movement[movement > 1e-12].min(), movement.max()]],
            'totalDirectionAngleRadians': float(np.arccos(np.clip(np.dot(direction[0], direction[-1]), -1, 1))),
            'maximumDirectionUnitError': float(np.abs(np.linalg.norm(direction, axis=1) - 1).max()),
            'maximumUpUnitError': float(np.abs(np.linalg.norm(up, axis=1) - 1).max()),
            'maximumDirectionUpDot': float(np.abs(np.sum(direction * up, axis=1)).max()),
            'initialPoseMaximumPositionVariationMetres': float(np.linalg.norm(position[:25] - position[0], axis=1).max()),
            'stoppedMaximumPositionVariationMetres': float(np.linalg.norm(position[56:] - position[56], axis=1).max()),
            'stoppedMaximumDirectionVariation': float(np.linalg.norm(direction[56:] - direction[56], axis=1).max()),
            'driver': metadata['driver']},
        'signalChecks': {
            'rawAlphaOutside0To1': int(((raw[..., 3] < 0) | (raw[..., 3] > 1)).sum()),
            'resolvedAlphaOutside0To1': int(((cloud[..., 3] < 0) | (cloud[..., 3] > 1)).sum()),
            'rawPositiveOpacityNegativeFront': int(((raw[..., 3] > 0) & (raw_front < 0)).sum()),
            'resolvedPositiveOpacityNegativeFront': int(((cloud[..., 3] > 0) & (front < 0)).sum()),
            'rawZeroOpacityNonnegativeFront': int(((raw[..., 3] == 0) & (raw_front >= 0)).sum()),
            'resolvedZeroOpacityNonnegativeFront': int(((cloud[..., 3] == 0) & (front >= 0)).sum()),
            'negativeVariance': int((planes['cloudMoments'][..., 1] < 0).sum()),
            'confidenceOutside0To8': int(((confidence < 0) | (confidence > 8)).sum()),
            'partialReferenceMarkedComplete': int((partial & complete).sum()),
            'branchRouteNotInteger': int((route_values != route).sum())},
        'stages': stages,
        'limitations': [
            'Exactly the metadata frame count; page Saved128 text is a known stale diagnostic label.',
            'Controlled original FramePipeline submissions, not an rAF or FPS benchmark.',
            'Positive-opacity masks are stated separately and must not be used to infer brightness bias.',
            'No raw-versus-resolve noise/brightness or visual-quality acceptance is inferred from these checks.',
            'Stage windows are 0:24,24:56,56:96; actual pose changes occur at frames25..56.']}
    Path(args.output).write_text(json.dumps(analysis, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'frames': count, 'bytes': len(data), 'signalChecks': analysis['signalChecks'],
                      'nonfinite': {name: row['nonfinite'] for name, row in plane_summary.items()},
                      'changedPositionFrames': analysis['metadata']['changedPositionFrames'],
                      'angle': analysis['metadata']['totalDirectionAngleRadians'], 'stages': stages}))


if __name__ == '__main__':
    main()
