"""Read retained GPU frames one at a time; compare unrestricted,hard and independent Alpha policies."""
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

directory = Path(sys.argv[1])
prior = Path('.ai/subagents_tasks/2026-11-16/cloud-temporal-quality/runs/2026-11-16T03-40-14-877Z-native')
raw = json.loads((directory / 'raw.json').read_text(encoding='utf-8'))
result = {'scope': 'Real GPU attachment readback; default gamma2; no main-screen performance claim', 'cases': [], 'failures': [], 'visuals': []}
visual_rows = []


def read_planes(folder, name):
    metadata = json.loads((folder / (name + '.json')).read_text(encoding='utf-8'))
    binary = (folder / (name + '.bin')).read_bytes()
    if hashlib.sha256(binary).hexdigest() != metadata['binary']['sha256']:
        raise ValueError('Binary identity changed: ' + name)
    layout = metadata['layout']
    planes = {}
    for row in layout['planes']:
        planes[row['name']] = np.ndarray((layout['height'], layout['width'], row['channels']), dtype='<f4' if row['bytes'] == 4 else 'u1', buffer=binary, offset=row['offset'], strides=(row['stride'], row['channels'] * row['bytes'], row['bytes']))
    return metadata, planes


def metrics(color, full, mask):
    selected = np.flatnonzero(mask.ravel())
    if not len(selected):
        return {'pixels': 0}
    difference = np.abs(color.reshape(-1, 4)[selected].astype(np.float64) - full.reshape(-1, 4)[selected].astype(np.float64))
    worst = np.unravel_index(np.argmax(difference), difference.shape)
    return {'pixels': int(len(selected)), 'rgbMAE': float(difference[:, :3].mean()), 'alphaMAE': float(difference[:, 3].mean()), 'rgbMaximum': float(difference[:, :3].max()), 'alphaMaximum': float(difference[:, 3].max()), 'worstPixel': int(selected[worst[0]]), 'worstChannel': int(worst[1])}


def preview(color):
    x = np.maximum(color[:, :, :3].astype(np.float64), 0)
    return np.clip(np.rint(np.power(x / (1 + x), 1 / 2.2) * 255), 0, 255).astype(np.uint8)


for item in raw.get('result', {}).get('cases', []):
    name = item['name']
    meta, planes = read_planes(directory, name)
    width, height = meta['layout']['width'], meta['layout']['height']
    for key, values in planes.items():
        if not np.isfinite(values).all():
            result['failures'].append(name + ': nonfinite ' + key)
    truncated = planes['rays'][:, :, 0] >= 0
    fresh = np.zeros((height, width), dtype=bool)
    if meta.get('geometry'):
        geometry = np.asarray(meta['geometry']['values'], dtype=np.float32).reshape(height, width, 16)
        fresh = geometry[:, :, 14] != 0
        if np.any((geometry[:, :, 1] != 0) != truncated):
            result['failures'].append(name + ': production sceneRay/resolveTarget classification differs')
    exact = truncated | fresh
    full = planes['fullColor']
    row = {'name': name, 'phase': meta['phase'], 'width': width, 'height': height, 'historyWasValid': meta['historyWasValid'], 'attachmentExtent': meta['attachmentExtent'], 'canvasDrawingBuffer': meta['canvasDrawingBuffer'], 'truncatedPixels': int(truncated.sum()), 'freshPixels': int(fresh.sum())}
    for variant in ['baseline', 'hard', 'candidate']:
        color = planes[variant + 'Color']
        row[variant] = {group: metrics(color, full, mask) for group, mask in [('all', np.ones_like(truncated)), ('truncated', truncated), ('untruncated', ~truncated), ('fresh', fresh)]}
        allowed = 1e-5 + 1e-4 * np.abs(full.astype(np.float64))
        if np.any(np.abs(color.astype(np.float64) - full.astype(np.float64))[exact] > allowed[exact]):
            result['failures'].append(name + ': ' + variant + ' fresh/truncated RGBA gate')
        front = planes[variant + 'Front'][:, :, 0]
        full_front = planes['fullFront'][:, :, 0]
        if np.any(np.abs(front[exact].astype(np.float64) - full_front[exact].astype(np.float64)) > 1e-5 + 1e-4 * np.abs(full_front[exact].astype(np.float64))):
            result['failures'].append(name + ': ' + variant + ' exact front gate')
        if np.any(planes[variant + 'Complete'][:, :, 0][truncated] != 0):
            result['failures'].append(name + ': ' + variant + ' truncated complete gate')
        if np.any(color[:, :, 3] < 0) or np.any(color[:, :, 3] > 1):
            result['failures'].append(name + ': ' + variant + ' opacity outside physical range')
        if name == 'opaque-before-cloud-entry' and (np.any(color != 0) or np.any(front != -1) or np.any(planes[variant + 'Complete'] != 0)):
            result['failures'].append(name + ': ' + variant + ' fully occluded zero signal')
        if name == 'empty-content' and np.any(color != 0):
            result['failures'].append(name + ': ' + variant + ' empty content retains radiance')
    delta = np.abs(planes['candidateColor'][:, :, :3].astype(np.float64) - planes['baselineColor'][:, :, :3].astype(np.float64))
    row['candidateVsUnrestrictedRgb'] = {'maximum': float(delta.max()), 'differentComponents': int(np.count_nonzero(delta)), 'withinOriginalNumericGate': bool(np.all(delta <= 1e-5 + 1e-4 * np.abs(planes['baselineColor'][:, :, :3].astype(np.float64))))}
    if not row['candidateVsUnrestrictedRgb']['withinOriginalNumericGate']:
        result['failures'].append(name + ': independent Alpha changed unrestricted RGB beyond original gate')
    if not meta['visual']:
        _, previous = read_planes(prior, name)
        row['frozenHardVsPriorHardMaximum'] = float(np.max(np.abs(planes['hardColor'].astype(np.float64) - previous['candidateColor'].astype(np.float64))))
        row['fullVsPriorFullMaximum'] = float(np.max(np.abs(full.astype(np.float64) - previous['fullColor'].astype(np.float64))))
        if row['frozenHardVsPriorHardMaximum'] > 1e-5 or row['fullVsPriorFullMaximum'] > 1e-5:
            result['failures'].append(name + ': retained hard/full control changed across harnesses')
        del previous
    if name == 'orthographic-covered-far-zero':
        covered = planes['coverage'][:, :, 3] > 0
        row['coveredFarZeroPixels'] = int(np.count_nonzero(covered & (planes['depth'][:, :, 0] == 0)))
        if not covered.any() or np.any(planes['depth'][:, :, 0][covered] != 0):
            result['failures'].append(name + ': covered orthographic far zero control failed')
    png_difference = np.abs(preview(planes['candidateComposed']).astype(np.int16) - preview(planes['fullComposed']).astype(np.int16))
    row['truncatedCompositePngMaximum'] = int(png_difference[truncated].max()) if truncated.any() else 0
    if row['truncatedCompositePngMaximum'] > 1:
        result['failures'].append(name + ': exact truncated composition PNG gate')
    result['cases'].append(row)
    if meta['visual'] or name in ['thin-inside-phase-4', 'thin-inside-phase-13']:
        images = []
        for variant in ['baseline', 'hard', 'candidate', 'full']:
            image = Image.fromarray(preview(planes[variant + 'Composed']))
            image.save(directory / (name + '-' + variant + '.png'))
            if meta['visual']:
                image.crop((width // 2 - 32, 0, width // 2 + 32, height)).resize((256, height * 2), Image.Resampling.NEAREST).save(directory / (name + '-' + variant + '-edge4x.png'))
                images.append(image.copy())
            else:
                image.resize((512, 512), Image.Resampling.NEAREST).save(directory / (name + '-' + variant + '-16x16-up32.png'))
        for variant in ['baseline', 'hard', 'candidate']:
            alpha = np.abs(planes[variant + 'Color'][:, :, 3].astype(np.float64) - full[:, :, 3].astype(np.float64))
            Image.fromarray(np.clip(np.rint(alpha * 255), 0, 255).astype(np.uint8)).save(directory / (name + '-' + variant + '-alpha-difference.png'))
        if meta['visual']:
            visual_rows.append((name, meta['phase'], images))
            result['visuals'].append({'name': name, 'phase': meta['phase'], 'extent': [width, height], 'variants': ['baseline', 'hard', 'candidate', 'full'], 'display': 'GPU integrated composition readback; x/(1+x),power1/2.2 diagnostic display'})
    del planes

for name in ['thin-inside-phase-4', 'thin-inside-phase-13']:
    row = next((row for row in result['cases'] if row['name'] == name), None)
    if row:
        baseline_alpha = row['baseline']['untruncated']['alphaMAE']
        new_alpha = row['candidate']['untruncated']['alphaMAE']
        row['knownRegressionAlphaWithinBaselineGate'] = new_alpha <= baseline_alpha + 1e-5 + 1e-4 * abs(baseline_alpha)
        if not row['knownRegressionAlphaWithinBaselineGate']:
            result['failures'].append(name + ': known Alpha regression remains relative to unrestricted baseline')
if visual_rows:
    contact = Image.new('RGB', (512 * len(visual_rows), 4 * 312), '#101821')
    draw = ImageDraw.Draw(contact)
    for column, (name, phase, images) in enumerate(visual_rows):
        for index, (variant, image) in enumerate(zip(['unrestricted', 'hard', 'candidate', 'full'], images)):
            x, y = column * 512, index * 312
            draw.text((x + 8, y + 5), variant + ' | ' + name + ' | accepted' + str(phase) + ' | attachment512x288', fill='white')
            contact.paste(image, (x, y + 24))
    contact.save(directory / 'visual-comparison.png')
if raw.get('error'):
    result['failures'].append('Native failure: ' + raw['error'])
result['status'] = 'passed-local-alpha-gates-awaiting-visual-review' if not result['failures'] else 'failed'
(directory / 'quantitative.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
print(json.dumps({'directory': str(directory), 'status': result['status'], 'cases': len(result['cases']), 'visuals': len(result['visuals']), 'failures': result['failures']}))
sys.exit(1 if result['failures'] else 0)
