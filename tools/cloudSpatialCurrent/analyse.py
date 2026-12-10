"""Inspect retained GPU frames one at a time against the passed Alpha baseline."""
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

directory = Path(sys.argv[1])
prior = Path('.ai/subagents_tasks/2026-11-16/cloud-alpha-history/runs/2026-11-16T04-47-32-611Z-native')
execution = json.loads((directory / 'results.json').read_text(encoding='utf-8'))
manifest_identity = execution['preflight']['manifest']
manifest_bytes = Path(manifest_identity['path']).read_bytes()
if hashlib.sha256(manifest_bytes).hexdigest() != manifest_identity['sha256']:
    raise ValueError('Execution manifest identity changed')
manifest = json.loads(manifest_bytes)
gate_row = next(row for row in manifest['sources'] if row['path'] == 'tools/cloudSpatialCurrent/qualityGates.json')
gate_bytes = Path(gate_row['archive']).read_bytes()
if hashlib.sha256(gate_bytes).hexdigest() != gate_row['sha256']:
    raise ValueError('Frozen quality gate archive changed')
gates = json.loads(gate_bytes)
if gates != manifest['qualityGates']:
    raise ValueError('Manifest and archived quality gates differ')
absolute, relative = gates['absolute'], gates['relative']
raw = json.loads((directory / 'raw.json').read_text(encoding='utf-8'))
result = {'scope': 'Real GPU attachment readback; no main-screen performance claim', 'manifest': manifest_identity, 'qualityGates': gates, 'priorPassedAlphaRun': str(prior), 'cases': [], 'groups': [], 'adverseCases': [], 'failures': [], 'visuals': []}
visual_rows = []


def read_planes(folder, name):
    metadata = json.loads((folder / (name + '.json')).read_text(encoding='utf-8'))
    file = folder / (name + '.bin')
    with file.open('rb') as source:
        digest = hashlib.file_digest(source, 'sha256').hexdigest()
    if digest != metadata['binary']['sha256']:
        raise ValueError('Binary identity changed: ' + str(file))
    layout = metadata['layout']
    binary = np.memmap(file, mode='r', dtype='u1')
    planes = {}
    for row in layout['planes']:
        planes[row['name']] = np.ndarray((layout['height'], layout['width'], row['channels']), dtype='<f4' if row['bytes'] == 4 else 'u1', buffer=binary, offset=row['offset'], strides=(row['stride'], row['channels'] * row['bytes'], row['bytes']))
    return metadata, planes


def metrics(color, full, mask):
    selected = np.flatnonzero(mask.ravel())
    if not len(selected):
        return {'pixels': 0}
    values = color.reshape(-1, 4)[selected].astype(np.float64)
    reference = full.reshape(-1, 4)[selected].astype(np.float64)
    difference = np.abs(values - reference)
    rgb_worst = np.unravel_index(np.argmax(difference[:, :3]), difference[:, :3].shape)
    alpha_worst = int(np.argmax(difference[:, 3]))
    rgb_index, alpha_index = int(selected[rgb_worst[0]]), int(selected[alpha_worst])
    width = color.shape[1]
    return {'pixels': int(len(selected)), 'rgbMAE': float(difference[:, :3].mean()), 'alphaMAE': float(difference[:, 3].mean()), 'rgbMaximum': float(difference[:, :3].max()), 'alphaMaximum': float(difference[:, 3].max()), 'worstRgb': {'pixel': [rgb_index % width, rgb_index // width], 'channel': int(rgb_worst[1]), 'rgba': values[rgb_worst[0]].tolist(), 'fullRgba': reference[rgb_worst[0]].tolist()}, 'worstAlpha': {'pixel': [alpha_index % width, alpha_index // width], 'rgba': values[alpha_worst].tolist(), 'fullRgba': reference[alpha_worst].tolist()}}


def exceeds(values, reference):
    return np.abs(values.astype(np.float64) - reference.astype(np.float64)) > absolute + relative * np.abs(reference.astype(np.float64))


def preview(color):
    radiance = np.maximum(color[:, :, :3].astype(np.float64), 0)
    return np.clip(np.rint(np.power(radiance / (1 + radiance), 1 / 2.2) * 255), 0, 255).astype(np.uint8)


def no_worse(candidate, baseline):
    return candidate <= baseline + absolute + relative * abs(baseline)


for item in raw.get('result', {}).get('cases', raw.get('evidence', {}).get('cases', [])):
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
    for variant in ['baseline', 'candidate']:
        color = planes[variant + 'Color']
        front = planes[variant + 'Front'][:, :, 0]
        complete = planes[variant + 'Complete'][:, :, 0]
        row[variant] = {group: metrics(color, full, mask) for group, mask in [('all', np.ones_like(truncated)), ('truncated', truncated), ('untruncated', ~truncated), ('fresh', fresh)]}
        if np.any(exceeds(color, full)[exact]):
            result['failures'].append(name + ': ' + variant + ' fresh/truncated RGBA gate')
        if np.any(exceeds(front, planes['fullFront'][:, :, 0])[exact]):
            result['failures'].append(name + ': ' + variant + ' exact front gate')
        if np.any(complete[truncated] != 0):
            result['failures'].append(name + ': ' + variant + ' truncated complete gate')
        if np.any(color[:, :, 3] < 0) or np.any(color[:, :, 3] > 1):
            result['failures'].append(name + ': ' + variant + ' opacity outside physical range')
        if name == 'opaque-before-cloud-entry' and (np.any(color != 0) or np.any(front != -1) or np.any(complete != 0)):
            result['failures'].append(name + ': ' + variant + ' fully occluded zero signal')
        if name == 'empty-content' and (np.any(color != 0) or np.any(front != -1) or np.any(complete[~truncated] != 255)):
            result['failures'].append(name + ': ' + variant + ' complete empty content gate')
    unsupported = ~truncated & ~fresh & (planes['candidateComplete'][:, :, 0] == 0)
    row['unsupportedUntruncatedPixels'] = int(unsupported.sum())
    if np.any(planes['candidateColor'][unsupported] != 0) or np.any(planes['candidateFront'][:, :, 0][unsupported] != -1):
        result['failures'].append(name + ': no-support signal is not zero/front-1')
    if np.any(exceeds(planes['candidateFront'], planes['baselineFront'])):
        result['failures'].append(name + ': independent front guide changed')
    delta = np.abs(planes['candidateColor'].astype(np.float64) - planes['baselineColor'].astype(np.float64))
    row['candidateVsBaseline'] = {'rgbMaximum': float(delta[:, :, :3].max()), 'alphaMaximum': float(delta[:, :, 3].max()), 'differentRgbComponents': int(np.count_nonzero(delta[:, :, :3])), 'differentAlphaComponents': int(np.count_nonzero(delta[:, :, 3]))}
    candidate_error = np.abs(planes['candidateColor'].astype(np.float64) - full.astype(np.float64))
    baseline_error = np.abs(planes['baselineColor'].astype(np.float64) - full.astype(np.float64))
    adverse = candidate_error > baseline_error + absolute + relative * np.abs(baseline_error)
    row['adverseUntruncatedComponents'] = {'rgb': int(np.count_nonzero(adverse[:, :, :3][~truncated])), 'alpha': int(np.count_nonzero(adverse[:, :, 3][~truncated])), 'retainedEvidence': name + '.bin'}
    # Prior data stays memory-mapped; this does not materialize a second full snapshot.
    previous_name = name.replace('visual-spatial-', 'visual-alpha-')
    previous_meta, previous = read_planes(prior, previous_name)
    if meta['phase'] != previous_meta['phase'] or meta['attachmentExtent'] != previous_meta['attachmentExtent']:
        result['failures'].append(name + ': prior accepted phase/attachment drift')
    row['priorReplay'] = {}
    for current_key, previous_key in [('baselineColor', 'candidateColor'), ('baselineFront', 'candidateFront'), ('baselineComplete', 'candidateComplete'), ('fullColor', 'fullColor'), ('fullFront', 'fullFront'), ('rays', 'rays'), ('background', 'background'), ('coverage', 'coverage'), ('depth', 'depth')]:
        a, z = planes[current_key], previous[previous_key]
        maximum = float(np.max(np.abs(a.astype(np.float64) - z.astype(np.float64))))
        row['priorReplay'][current_key] = maximum
        if np.any(exceeds(a, z)):
            result['failures'].append(name + ': passed Alpha/full replay changed ' + current_key)
    del previous
    if name == 'orthographic-covered-far-zero':
        covered = planes['coverage'][:, :, 3] > 0
        row['coveredFarZeroPixels'] = int(np.count_nonzero(covered & (planes['depth'][:, :, 0] == 0)))
        if not covered.any() or np.any(planes['depth'][:, :, 0][covered] != 0):
            result['failures'].append(name + ': covered orthographic far zero gate')
    png_difference = np.abs(preview(planes['candidateComposed']).astype(np.int16) - preview(planes['fullComposed']).astype(np.int16))
    row['truncatedCompositePngMaximum'] = int(png_difference[truncated].max()) if truncated.any() else 0
    if row['truncatedCompositePngMaximum'] > 1:
        result['failures'].append(name + ': exact truncated composition PNG gate')
    if row['candidate']['untruncated'].get('pixels'):
        regression = [key for key in ['rgbMAE', 'alphaMAE', 'rgbMaximum', 'alphaMaximum'] if not no_worse(row['candidate']['untruncated'][key], row['baseline']['untruncated'][key])]
        if regression:
            result['adverseCases'].append({'name': name, 'metrics': regression, 'candidate': row['candidate']['untruncated'], 'baseline': row['baseline']['untruncated']})
        if meta['visual']:
            for key in ['rgbMAE', 'alphaMAE']:
                if not no_worse(row['candidate']['untruncated'][key], row['baseline']['untruncated'][key]):
                    result['failures'].append(name + ': visual untruncated ' + key + ' regressed')
    result['cases'].append(row)
    if meta['visual'] or name in ['thin-inside-phase-4', 'thin-inside-phase-13']:
        images = []
        for variant in ['baseline', 'candidate', 'full']:
            image = Image.fromarray(preview(planes[variant + 'Composed']))
            image.save(directory / (name + '-' + variant + '.png'))
            if meta['visual']:
                image.crop((width // 2 - 32, 0, width // 2 + 32, height)).resize((256, height * 2), Image.Resampling.NEAREST).save(directory / (name + '-' + variant + '-edge4x.png'))
                images.append(image.copy())
            else:
                image.resize((512, 512), Image.Resampling.NEAREST).save(directory / (name + '-' + variant + '-16x16-up32.png'))
        for variant in ['baseline', 'candidate']:
            difference = np.abs(planes[variant + 'Color'].astype(np.float64) - full.astype(np.float64))
            for label, values in [('alpha', difference[:, :, 3]), ('radiance', difference[:, :, :3].max(axis=2))]:
                Image.fromarray(np.clip(np.rint(values * 255), 0, 255).astype(np.uint8)).save(directory / (name + '-' + variant + '-' + label + '-difference.png'))
        if meta['visual']:
            visual_rows.append((name, meta['phase'], images))
            result['visuals'].append({'name': name, 'phase': meta['phase'], 'extent': [width, height], 'variants': ['baseline', 'candidate', 'full'], 'display': 'GPU integrated composition; x/(1+x),power1/2.2 diagnostic display', 'differenceScale': 'absolute Alpha or maximum absolute RGB difference times255'})
    del planes

for prefix in gates['groups']:
    rows = [row for row in result['cases'] if row['name'].startswith(prefix)]
    group = {'prefix': prefix, 'frames': len(rows), 'candidate': {}, 'baseline': {}}
    if len(rows) != gates['staticFramesPerGroup']:
        result['failures'].append(prefix + ': incomplete static phase group')
    else:
        for variant in ['baseline', 'candidate']:
            for key in ['rgbMAE', 'alphaMAE']:
                values = [row[variant]['untruncated'][key] for row in rows]
                worst = int(np.argmax(values))
                group[variant][key] = {'mean': float(np.mean(values)), 'worstFrame': rows[worst]['name'], 'worstFrameValue': float(values[worst])}
        old_rgb, new_rgb = group['baseline']['rgbMAE']['mean'], group['candidate']['rgbMAE']['mean']
        if not new_rgb < old_rgb - (absolute + relative * abs(old_rgb)):
            result['failures'].append(prefix + ': mean RGB MAE did not improve beyond original tolerance')
        if not no_worse(group['candidate']['alphaMAE']['mean'], group['baseline']['alphaMAE']['mean']):
            result['failures'].append(prefix + ': mean Alpha MAE regressed')
        for key in ['rgbMAE', 'alphaMAE']:
            if not no_worse(group['candidate'][key]['worstFrameValue'], group['baseline'][key]['worstFrameValue']):
                result['failures'].append(prefix + ': worst-frame ' + key + ' regressed')
    result['groups'].append(group)

executed = raw.get('result', {})
if len(result['cases']) != 48 or len(result['visuals']) != 4:
    result['failures'].append('Finite capture requires44 numerical and4 visual frames')
for key, count in [('spatialResults', 16), ('alphaResults', 10), ('fragmentResults', 6)]:
    if len(executed.get(key, [])) != count:
        result['failures'].append('Production control count mismatch: ' + key)
if len(executed.get('varianceControls', {}).get('policy', [])) != 10:
    result['failures'].append('Mathematical control count mismatch')
if executed.get('stable'):
    stable = executed['stable']
    result['stablePassDelta'] = stable['after']['passes'] - stable['before']['passes']
    if result['stablePassDelta'] != 512:
        result['failures'].append('Stable64-frame fixture pass count changed from512')
if raw.get('error'):
    result['failures'].append('Native failure: ' + raw['error'])
if visual_rows:
    contact = Image.new('RGB', (512 * len(visual_rows), 3 * 312), '#101821')
    draw = ImageDraw.Draw(contact)
    for column, (name, phase, images) in enumerate(visual_rows):
        for index, (variant, image) in enumerate(zip(['baseline', 'candidate', 'full'], images)):
            x, y = column * 512, index * 312
            draw.text((x + 8, y + 5), variant + ' | ' + name + ' | accepted' + str(phase) + ' | attachment512x288', fill='white')
            contact.paste(image, (x, y + 24))
    contact.save(directory / 'visual-comparison.png')
result['status'] = 'passed-local-spatial-gates-awaiting-visual-review' if not result['failures'] else 'failed'
(directory / 'quantitative.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
print(json.dumps({'directory': str(directory), 'status': result['status'], 'cases': len(result['cases']), 'visuals': len(result['visuals']), 'failures': result['failures']}))
sys.exit(1 if result['failures'] else 0)
