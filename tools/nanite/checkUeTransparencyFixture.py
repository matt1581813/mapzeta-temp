"""Check captured native fixture pixels; this tool does not render substitutes."""
import argparse
import hashlib
import json
import pathlib

import numpy as np
from PIL import Image


def check(preparation, geometry, capture):
    report = json.loads(preparation.read_text(encoding='utf-8-sig'))
    if report['status'] != 'prepared-awaiting-native-render-validation':
        raise ValueError('A successfully prepared native fixture is required')
    scene = next(item for item in report['maps'] if item['geometry'] == geometry)
    complete = json.loads((capture/'capture-complete.json').read_text(encoding='utf-8-sig'))
    if complete['screenshotViews'] != 1:
        raise ValueError('The fixed-camera fixture must capture exactly one view')
    image_path = capture/'view00000.png'
    with Image.open(image_path) as image:
        expected_size = (report['config']['width'], report['config']['height'])
        if image.size != expected_size:
            raise ValueError('Fixture capture differs from the prepared viewport')
        pixels = np.array(image.convert('RGBA'), dtype=np.int16)

    def interior(position):
        x, y = (round(value) for value in position)
        # Seventeen square pixels fit well inside the 80 cm panels. Bounds
        # mistakes are fixture failures, never silently clipped sample windows.
        if x-8 < 0 or y-8 < 0 or x+8 >= pixels.shape[1] or y+8 >= pixels.shape[0]:
            raise ValueError('Prepared sample is outside the native viewport')
        return pixels[y-8:y+9, x-8:x+9]

    background = interior(report['backgroundPixel'])
    cases = []
    for sample in scene['samples']:
        actual = interior(sample['actualPixel'])
        reference = interior(sample['referencePixel'])
        difference = np.abs(actual-reference)
        reference_contrast = float(np.max(np.abs(reference[:, :, :3].mean(axis=(0, 1))-background[:, :, :3].mean(axis=(0, 1)))))
        reference_rgb = reference[:, :, :3].mean(axis=(0, 1))
        expected_dominant = max(range(3), key=lambda channel: sample['expectedLinear'][channel])
        # Pending/default shaders can make both panels gray. These known red/blue
        # references must retain channel order through the shared output transform.
        reference_color_order = bool(reference_rgb[expected_dominant]-max(reference_rgb[channel] for channel in range(3) if channel != expected_dominant) > 8)
        cases.append({
            'case': sample['case'],
            'actualRgbaMean': actual.mean(axis=(0, 1)).tolist(),
            'referenceRgbaMean': reference.mean(axis=(0, 1)).tolist(),
            'expectedLinear': sample['expectedLinear'],
            'maximumChannelDifference': int(difference.max()),
            'pixelsAbove2': int(np.any(difference > 2, axis=2).sum()),
            'referenceContrastAgainstBackground': reference_contrast,
            'referencePresent': reference_contrast > 8,
            'expectedDominantChannel': expected_dominant,
            'referenceColorOrderPassed': reference_color_order,
            'pixelGatePassed': bool(difference.max() <= 2 and reference_contrast > 8 and reference_color_order),
        })
    audit = json.loads((capture/'routing-audit.json').read_text(encoding='utf-8-sig'))
    expected_nanite = scene['glassComponents'] if geometry == 'nanite' else 0
    proxy_gate = (audit['allowTranslucency'] == 1
                  and audit['glassComponents'] == scene['glassComponents']
                  and audit['naniteGlassProxies'] == expected_nanite
                  and all(item['proxyExists'] for item in audit['meshes']))
    result = {
        'scope': 'Native single/stacked/back-facing color and proxy checks;not model FPS or complete GPU-route acceptance',
        'geometry': geometry,
        'image': str(image_path),
        'imageSha256': hashlib.sha256(image_path.read_bytes()).hexdigest(),
        'preparationSha256': hashlib.sha256(preparation.read_bytes()).hexdigest(),
        'cases': cases,
        'allPixelGatesPassed': all(case['pixelGatePassed'] for case in cases),
        'proxyGatePassed': proxy_gate,
        'actualOitGpuRoute': 'Requires matching engine log and GPU trace;not established by this pixel checker',
    }
    with (capture/'fixture-pixel-check.json').open('x', encoding='utf-8') as stream:
        json.dump(result, stream, indent=2)
        stream.write('\n')
    print(json.dumps(result))
    return result['allPixelGatesPassed'] and proxy_gate


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('preparation', type=pathlib.Path)
    parser.add_argument('geometry', choices=('ordinary', 'nanite'))
    parser.add_argument('capture', type=pathlib.Path)
    args = parser.parse_args()
    raise SystemExit(0 if check(args.preparation, args.geometry, args.capture) else 1)
