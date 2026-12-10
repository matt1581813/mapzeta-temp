"""Separate production resolve paths from the same-frame raw cloud integral."""
import json
import sys
from pathlib import Path
import numpy as np


def main():
    directory = Path(sys.argv[1])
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
    rows = []
    for name, start, end in [('settledBeforeMotion', 32, 48), ('moving', 48, 80), ('settledAfterMotion', 96, 128)]:
        routes = planes['diagnostic'][start:end, ..., 0]
        rendered = planes['cloudColor'][start:end]
        reference = planes['fullColor'][start:end]
        raw_luma = reference[..., :3] @ np.array([.2126, .7152, .0722])
        output_luma = rendered[..., :3] @ np.array([.2126, .7152, .0722])
        cloud = reference[..., 3] > .01
        rows.append({'phase': name, 'frames': end - start,
                     'routes': {str(int(key)): int(value) for key, value in zip(*np.unique(routes, return_counts=True))},
                     'cloudPixels': int(cloud.sum()),
                     'partialFraction': float((routes == 8).mean()),
                     'rejectedFraction': float(np.isin(routes, [4, 5, 6, 7]).mean()),
                     'cloudRejectedFraction': float(np.isin(routes[cloud], [4, 5, 6, 7]).mean()),
                     'rawWholeROIMeanLuminance': float(raw_luma.mean()),
                     'resolvedWholeROIMeanLuminance': float(output_luma.mean()),
                     'cloudMeanConfidence': float((planes['cloudComplete'][start:end, ..., 1][cloud] / 31).mean()),
                     'rawMeanLuminance': float(raw_luma[cloud].mean()),
                     'resolvedMeanLuminance': float(output_luma[cloud].mean()),
                     'sameFrameLuminanceRMSE': float(np.sqrt(((raw_luma - output_luma)[cloud] ** 2).mean())),
                     'sameFrameAlphaRMSE': float(np.sqrt(((reference[..., 3] - rendered[..., 3])[cloud] ** 2).mean())),
                     'rawMeanAlpha': float(reference[..., 3][cloud].mean()),
                     'resolvedMeanAlpha': float(rendered[..., 3][cloud].mean())})
    result = {'source': str(directory), 'rows': rows,
              'limitations': 'Raw is one noisy physical integration, not a converged ground truth. Before/after positions differ by 64 m. This test identifies actual paths and confidence, not final visual acceptance.'}
    Path(sys.argv[2]).write_text(json.dumps(result, indent=2), encoding='utf-8')
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
