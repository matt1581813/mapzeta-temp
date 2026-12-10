"""Inspect one retained GPU binary frame at a time and export bounded diagnostic PNGs."""
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

directory = Path(sys.argv[1])
raw = json.loads((directory / 'raw.json').read_text(encoding='utf-8'))
result = {'scope': 'GPU attachment readback, not canvas or main-screen performance', 'cases': [], 'failures': [], 'visuals': []}
visual_rows = []
legacy_red = False


def metrics(color, reference, mask):
    indices = np.flatnonzero(mask.ravel())
    if not len(indices):
        return {'pixels': 0}
    difference = np.abs(color.reshape(-1, 4)[indices].astype(np.float64) - reference.reshape(-1, 4)[indices].astype(np.float64))
    worst = np.unravel_index(np.argmax(difference), difference.shape)
    return {'pixels': int(len(indices)), 'rgbMAE': float(difference[:, :3].mean()), 'alphaMAE': float(difference[:, 3].mean()), 'maximum': float(difference.max()), 'alphaMaximum': float(difference[:, 3].max()), 'worstPixel': int(indices[worst[0]]), 'worstChannel': int(worst[1])}


def preview(color):
    radiance = np.maximum(color[:, :, :3].astype(np.float64), 0)
    display = np.power(radiance / (1 + radiance), 1 / 2.2)
    return np.clip(np.rint(display * 255), 0, 255).astype(np.uint8)


for item in raw.get('result', {}).get('cases', raw.get('evidence', {}).get('cases', [])):
    name = item['name']
    metadata = json.loads((directory / (name + '.json')).read_text(encoding='utf-8'))
    binary = (directory / (name + '.bin')).read_bytes()
    if hashlib.sha256(binary).hexdigest() != metadata['binary']['sha256']:
        raise ValueError('Binary identity mismatch: ' + name)
    layout = metadata['layout']
    width, height = layout['width'], layout['height']
    planes = {}
    for plane in layout['planes']:
        dtype = np.dtype('<f4') if plane['bytes'] == 4 else np.dtype('u1')
        planes[plane['name']] = np.ndarray((height, width, plane['channels']), dtype=dtype, buffer=binary, offset=plane['offset'], strides=(plane['stride'], plane['channels'] * plane['bytes'], plane['bytes']))
    for key, values in planes.items():
        if not np.isfinite(values).all():
            result['failures'].append(name + ': nonfinite GPU output ' + key)
    clipped = planes['rays'][:, :, 0] >= 0
    phase = metadata['phase']
    geometry = metadata.get('geometry')
    if geometry:
        geometry_values = np.asarray(geometry['values'], dtype=np.float32).reshape(height, width, 16)
        fresh = geometry_values[:, :, 14] != 0
        mismatch = np.count_nonzero((geometry_values[:, :, 1] != 0) != clipped)
        if mismatch:
            result['failures'].append(name + ': resolveTarget/production sceneRay classifications differ at ' + str(mismatch) + ' pixels')
    else:
        # Fresh equivalence is checked using the GPU predicate in small numeric fixtures.
        # The visual readback keeps only the actual production truncation mask.
        fresh = np.zeros((height, width), dtype=bool)
    checked = clipped | fresh
    color = planes['candidateColor']
    full = planes['fullColor']
    old = planes['baselineColor']
    difference = np.abs(color.astype(np.float64) - full.astype(np.float64))
    allowed = 1e-5 + 1e-4 * np.abs(full.astype(np.float64))
    if np.any(difference[checked] > allowed[checked]):
        result['failures'].append(name + ': fresh/truncated RGBA exceeds frozen absolute/relative gate')
    front = planes['candidateFront'][:, :, 0]
    full_front = planes['fullFront'][:, :, 0]
    if np.any(np.abs(front[checked].astype(np.float64) - full_front[checked].astype(np.float64)) > 1e-5 + 1e-4 * np.abs(full_front[checked].astype(np.float64))):
        result['failures'].append(name + ': fresh/truncated front exceeds frozen gate')
    if np.any(planes['candidateComplete'][:, :, 0][clipped] != 0):
        result['failures'].append(name + ': truncated target became complete history')
    if name == 'opaque-before-cloud-entry':
        if np.any(color != 0) or np.any(front != -1) or np.any(planes['candidateComplete'] != 0):
            result['failures'].append(name + ': fully occluded zero signal regressed')
    if name == 'empty-content' and np.any(color != 0):
        result['failures'].append(name + ': empty cloud is nonzero')
    legacy_red |= bool(np.any(np.abs(old.astype(np.float64) - full.astype(np.float64))[clipped] > allowed[clipped]))
    row = {'name': name, 'phase': phase, 'width': width, 'height': height, 'historyWasValid': metadata['historyWasValid'], 'canvasDrawingBuffer': metadata['canvasDrawingBuffer'], 'attachmentExtent': metadata['attachmentExtent'], 'exactMaskPixels': int(checked.sum()), 'truncatedPixels': int(clipped.sum()), 'freshPixels': int(fresh.sum()), 'candidate': {}, 'baseline': {}}
    for label, source in [('candidate', color), ('baseline', old)]:
        for group, mask in [('all', np.ones_like(clipped)), ('truncated', clipped), ('untruncated', ~clipped), ('fresh', fresh)]:
            row[label][group] = metrics(source, full, mask)
    candidate_png = preview(planes['candidateComposed'])
    full_png = preview(planes['fullComposed'])
    png_difference = np.abs(candidate_png.astype(np.int16) - full_png.astype(np.int16))
    row['truncatedCompositePngMaximum'] = int(png_difference[clipped].max()) if clipped.any() else 0
    if row['truncatedCompositePngMaximum'] > 1:
        result['failures'].append(name + ': truncated GPU composite display difference exceeds 1 byte')
    result['cases'].append(row)
    if metadata['visual']:
        images = []
        for variant in ['baseline', 'candidate', 'full']:
            image = Image.fromarray(preview(planes[variant + 'Composed']))
            file = directory / (name + '-' + variant + '.png')
            image.save(file)
            crop = image.crop((width // 2 - 32, 0, width // 2 + 32, height)).resize((256, height * 2), Image.Resampling.NEAREST)
            crop.save(directory / (name + '-' + variant + '-edge4x.png'))
            images.append(image.copy())
        alpha_difference = np.abs(color[:, :, 3].astype(np.float64) - full[:, :, 3].astype(np.float64))
        alpha_heat = np.clip(np.rint(alpha_difference * 255), 0, 255).astype(np.uint8)
        Image.fromarray(alpha_heat).save(directory / (name + '-alpha-difference.png'))
        rgb_difference = np.clip(np.rint(np.max(np.abs(color[:, :, :3].astype(np.float64) - full[:, :, :3].astype(np.float64)), axis=2) * 255), 0, 255).astype(np.uint8)
        Image.fromarray(rgb_difference).save(directory / (name + '-radiance-difference.png'))
        visual_rows.append((name, phase, images))
        result['visuals'].append({'name': name, 'phase': phase, 'extent': [width, height], 'files': [name + '-' + variant + '.png' for variant in ['baseline', 'candidate', 'full']], 'display': 'x/(1+x), power1/2.2 as existing diagnostic preview; GPU integrated composition, fixed unexposed storage scale', 'alphaDifferenceScale': 'absolute Alpha difference times255', 'radianceDifferenceScale': 'max absolute RGB difference times255'})
    del planes, binary

result['legacyTruncationDefectReproduced'] = legacy_red
if not legacy_red:
    result['failures'].append('Frozen temporal baseline did not reproduce the known truncated-ray defect')
if raw.get('error'):
    result['failures'].append('Native group failed: ' + raw['error'])
if visual_rows:
    columns = len(visual_rows)
    contact = Image.new('RGB', (columns * 512, 3 * 312), '#101821')
    draw = ImageDraw.Draw(contact)
    for column, (name, phase, images) in enumerate(visual_rows):
        for row, (variant, image) in enumerate(zip(['baseline', 'candidate', 'full'], images)):
            x, y = column * 512, row * 312
            draw.text((x + 8, y + 5), variant + ' | ' + name + ' | phase ' + str(phase) + ' | attachment512x288', fill='white')
            contact.paste(image, (x, y + 24))
    contact.save(directory / 'visual-comparison.png')
result['status'] = 'passed-strict-target-numerics-awaiting-visual-review' if not result['failures'] else 'failed'
(directory / 'quantitative.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
print(json.dumps({'directory': str(directory), 'status': result['status'], 'cases': len(result['cases']), 'visuals': len(result['visuals']), 'failures': result['failures']}))
sys.exit(1 if result['failures'] else 0)
