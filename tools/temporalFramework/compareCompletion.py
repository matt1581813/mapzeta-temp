"""Evaluate the predeclared equality and temporal metrics; original captures are never rewritten."""
from pathlib import Path
import argparse
import json
import numpy as np
from PIL import Image, ImageDraw, ImageFont


def _image(directory, capture):
    return np.asarray(Image.open(directory / capture['image']).convert('RGBA'), dtype=np.int16)


def _binary(directory, capture):
    data = (directory / capture['binary']).read_bytes()
    n = capture['roiSize'] ** 2
    result = {'color': np.frombuffer(data[:n * 16], dtype='<f4').reshape(capture['roiSize'], capture['roiSize'], 4)}
    if capture['hasHistory']:
        assert len(data) == n * 32
        result['motion'] = np.frombuffer(data[n*16:n*20], dtype='<f2').reshape(capture['roiSize'], capture['roiSize'], 2)
        result['surface'] = np.frombuffer(data[n*20:n*28], dtype='<f4').reshape(capture['roiSize'], capture['roiSize'], 2)
        result['depth'] = np.frombuffer(data[n*28:n*32], dtype='<f4').reshape(capture['roiSize'], capture['roiSize'])
    else:
        assert len(data) == n * 16
    for name, value in result.items():
        assert np.isfinite(value).all(), f'{capture["binary"]} nonfinite {name}'
    return result


def _crop(image, capture):
    x, y = capture['origin']['x'], capture['origin']['y']
    size = capture['roiSize']
    return image[y:y+size, x:x+size, :3]


def _stable_captures(value, path=()):
    if isinstance(value, dict):
        if 'image' in value:
            if 'first' not in path:
                yield path, value
        else:
            for key, child in value.items():
                yield from _stable_captures(child, path+(key,))
    elif isinstance(value, list):
        for i, child in enumerate(value):
            yield from _stable_captures(child, path+(str(i),))


def _first_captures(value, path=()):
    if isinstance(value, dict):
        if 'image' in value:
            if 'first' in path:
                yield path, value
        else:
            for key, child in value.items():
                yield from _first_captures(child, path+(key,))
    elif isinstance(value, list):
        for i, child in enumerate(value):
            yield from _first_captures(child, path+(str(i),))


def _foreground(image):
    rgb = image[:, :, :3]
    return (rgb[:, :, 0] > rgb[:, :, 1] + 8) & (rgb[:, :, 0] > rgb[:, :, 2] + 8)


def _time_metrics(directory, window, off):
    captures = {c['step']: c for c in window['captures']}
    static = np.stack([_crop(_image(directory, captures[step]), captures[step]) for step in range(16,24)], axis=0).astype(np.float64)
    final = _image(directory, captures[95])
    off_final = _image(directory, next(c for c in off['captures'] if c['step'] == 95))
    off_before = _image(directory, next(c for c in off['captures'] if c['step'] == 56))
    # The fixed red fixture's newly revealed pixels are defined independently of the TAA output being evaluated.
    revealed = _foreground(off_before) & ~_foreground(off_final)
    assert np.count_nonzero(revealed) > 0, 'Fixture must reveal previously covered pixels'
    final_crop = _crop(final, captures[95])
    stopped = []
    for step in [64,65,66,67,68,69,70,71,72,79,95]:
        current = _image(directory, captures[step])
        delta = np.abs(current[:, :, :3] - off_final[:, :, :3])
        crop = _crop(current, captures[step])
        residual = delta[revealed]
        convergence = np.abs(crop - final_crop)
        stopped.append({'step': step, 'acceptedFramesSinceStop': step - 64, 'simulatedMsSinceStop': (step-64)*1000/240, 'nativeMsSinceStop': captures[step]['nativeTimestamp']-captures[64]['nativeTimestamp'], 'revealedPixels': int(np.count_nonzero(revealed)), 'revealedMeanRgbByte': float(residual.mean()), 'revealedMaxRgbByte': int(residual.max()), 'revealedPixelsAboveOneByte': int(np.count_nonzero(np.max(residual, axis=1)>1)), 'sameModeFinalRoiMeanRgbByte': float(convergence.mean()), 'sameModeFinalRoiMaxRgbByte': int(convergence.max())})
    return {'staticStdMeanRgbByte': float(static.std(axis=0).mean()), 'staticStdMaxRgbByte': float(static.std(axis=0).max()), 'staticPeakToPeakMaxRgbByte': int(np.ptp(static, axis=0).max()), 'stop': stopped, 'interpretation': 'Absolute observations, not proof of algorithm quality against ground truth. Candidate/reference equality is the framework acceptance gate.'}


def main(directory):
    report = json.loads((directory/'results.json').read_text(encoding='utf-8'))
    assert report['status'] == 'functional-passed-quantitative-comparison-pending'
    windows = {(w['variant'], w['hdr'], w['aa']): w for w in report['windows']}
    comparisons = []
    firsts = []
    coverage = []
    metrics = []
    figures = []
    for hdr in ('cesium','unreal'):
        for aa in ('off','taa'):
            before = windows['reference',hdr,aa]
            after = windows['candidate',hdr,aa]
            for root_key in ('initialImages','captures','lifecycle'):
                old_items = dict(_stable_captures(before.get(root_key, {})))
                new_items = dict(_stable_captures(after.get(root_key, {})))
                assert old_items.keys() == new_items.keys()
                for key, old in old_items.items():
                    new = new_items[key]
                    a, b = _image(directory, old), _image(directory, new)
                    assert a.shape == b.shape
                    assert old['visualTime'] == new['visualTime']
                    assert old['origin'] == new['origin']
                    assert (old['history'] is None and new['history'] is None) or old['history']['phase'] == new['history']['phase']
                    diff = np.abs(a-b)
                    raw_old, raw_new = _binary(directory, old), _binary(directory, new)
                    raw_exact = (directory/old['binary']).read_bytes() == (directory/new['binary']).read_bytes()
                    row = {'hdr': hdr, 'aa': aa, 'path': [root_key, *key], 'step': old.get('step'), 'maxRgbaByte': int(diff.max()), 'changedPixels': int(np.count_nonzero(np.max(diff,axis=2))), 'binaryExact': raw_exact, 'reference': old['image'], 'candidate': new['image']}
                    comparisons.append(row)
                    assert row['maxRgbaByte'] == 0 and raw_exact, f'Frozen same-input gate failed: {row}'
                    if root_key == 'captures':
                        for variant, shot, raw in [('reference',old,raw_old),('candidate',new,raw_new)]:
                            if shot['hasHistory']:
                                covered = int(np.count_nonzero(raw['surface'][:,:,1] != -2))
                                background = int(np.count_nonzero(raw['surface'][:,:,1] == -2))
                                coverage.append({'variant': variant, 'hdr': hdr, 'step': shot['step'], 'covered': covered, 'background': background, 'origin': shot['origin']})
                                assert covered > 0 and background > 0, 'Tracked edge ROI must contain both real surface and background'
            for variant in ('reference','candidate'):
                window = windows[variant,hdr,aa]
                if aa == 'taa':
                    for path, shot in _first_captures(window.get('lifecycle',{})):
                        image = _image(directory, shot)
                        _binary(directory, shot)
                        foreground = int(np.count_nonzero(_foreground(image)))
                        assert foreground > 0, 'First adopted frame must show the real red mesh, not only clear color'
                        firsts.append({'variant': variant, 'hdr': hdr, 'path': list(path), 'foregroundPixels': foreground, 'image': shot['image'], 'phase': None if shot['history'] is None else shot['history']['phase'], 'scope': 'Native first adopted frame; async phase/time can differ, excluded from cross-version exact image gate'})
                values = _time_metrics(directory, window, windows[variant,hdr,'off'])
                metrics.append({'variant': variant, 'hdr': hdr, 'aa': aa, **values})
            old_metrics = next(m for m in metrics if m['variant']=='reference' and m['hdr']==hdr and m['aa']==aa)
            new_metrics = next(m for m in metrics if m['variant']=='candidate' and m['hdr']==hdr and m['aa']==aa)
            # Actual native elapsed times are observations, not controlled inputs or an equivalence gate.
            old_values = {k:v for k,v in old_metrics.items() if k not in ('variant','stop')}
            new_values = {k:v for k,v in new_metrics.items() if k not in ('variant','stop')}
            old_values['stop'] = [{k:v for k,v in row.items() if k!='nativeMsSinceStop'} for row in old_metrics['stop']]
            new_values['stop'] = [{k:v for k,v in row.items() if k!='nativeMsSinceStop'} for row in new_metrics['stop']]
            assert old_values == new_values
        for step in (23,56,64,72,95):
            board = Image.new('RGB',(1280,730),'#111827')
            draw = ImageDraw.Draw(board)
            font = ImageFont.truetype('C:/Windows/Fonts/arial.ttf',18)
            draw.text((12,5),f'{hdr.upper()} frame {step}; originals retained; edge ROI nearest 2x',font=font,fill='white')
            for row,aa in enumerate(('off','taa')):
                for col,variant in enumerate(('reference','candidate')):
                    shot = next(c for c in windows[variant,hdr,aa]['captures'] if c['step']==step)
                    image = Image.open(directory/shot['image']).convert('RGB')
                    x,y=shot['origin']['x'],shot['origin']['y']
                    crop=image.crop((x,y,x+128,y+128)).resize((256,256),Image.Resampling.NEAREST)
                    draw.text((col*640+12,row*345+35),f'{variant} | {aa} | ROI {x},{y}',font=font,fill='white')
                    board.paste(image.resize((360,203),Image.Resampling.LANCZOS),(col*640+10,row*345+80))
                    board.paste(crop,(col*640+375,row*345+70))
            name=f'temporal-{hdr}-{step}.png';board.save(directory/name);figures.append(name)
    result={'status':'passed','comparisons':comparisons,'trackedCoverage':coverage,'temporalMetrics':metrics,'firstAdoptedFrames':firsts,'figures':figures,'gates':'Exact same-mode matched-time/phase display and binary equality; temporal metric equality; actual edge coverage; first native adoption frames visible but not compared across differing phases'}
    (directory/'quantitative.json').write_text(json.dumps(result,indent=2)+'\n',encoding='utf-8')
    lines=['# Supplementary quantitative comparison','','Same-input framework equivalence gates passed. Absolute flicker and stop residuals are observations; no TAA quality improvement is claimed.','','|Variant|HDR|AA|Static mean RGB std|Max RGB peak-to-peak|','|---|---|---|---:|---:|']
    for m in metrics:lines.append(f'|{m["variant"]}|{m["hdr"]}|{m["aa"]}|{m["staticStdMeanRgbByte"]:.8f}|{m["staticPeakToPeakMaxRgbByte"]}|')
    lines+=['','Stop residual rows and all first-adoption images/phase metadata are retained in quantitative.json. First adoption is excluded from exact equality because native async preparation can produce different phases.','','## Figures','']+[f'![{name}]({name})' for name in figures]
    (directory/'visualComparison.md').write_text('\n'.join(lines)+'\n',encoding='utf-8')
    print(json.dumps({'status':'passed','exactComparisons':len(comparisons),'coveredTimelineRois':len(coverage),'firstAdoptionFrames':len(firsts),'temporalRows':len(metrics)}))


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('directory',type=Path);main(parser.parse_args().directory)
