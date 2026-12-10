"""Compare real native captures; create labelled evidence without altering originals."""
from pathlib import Path
import argparse
import json
import numpy as np
from PIL import Image, ImageDraw, ImageFont


def main(directory: Path) -> None:
    report = json.loads((directory / 'results.json').read_text(encoding='utf-8'))
    windows = {(w['variant'], w['hdr'], w['aa']): w for w in report['windows']}
    font = ImageFont.truetype('C:/Windows/Fonts/arial.ttf', 19)
    metrics = []
    figures = []
    for hdr in ('cesium', 'unreal'):
        baseline_off = windows[('baseline', hdr, 'off')]
        baseline_taa = windows[('baseline', hdr, 'taa')]
        a = np.asarray(Image.open(directory / baseline_off['captures'][0]['image']).convert('RGB'), dtype=np.int16)
        b = np.asarray(Image.open(directory / baseline_taa['captures'][0]['image']).convert('RGB'), dtype=np.int16)
        peak = np.max(np.abs(a - b), axis=2)
        y, x = np.unravel_index(np.argmax(peak), peak.shape)
        left = max(0, min(int(x) - 160, a.shape[1] - 320))
        top = max(0, min(int(y) - 160, a.shape[0] - 320))
        crop = (left, top, left + 320, top + 320)
        del a, b, peak
        for aa in ('off', 'taa'):
            before = windows[('baseline', hdr, aa)]
            after = windows[('candidate', hdr, aa)]
            for old, new in zip(before['captures'], after['captures'], strict=True):
                assert old['step'] == new['step']
                a = np.asarray(Image.open(directory / old['image']).convert('RGBA'), dtype=np.int16)
                b = np.asarray(Image.open(directory / new['image']).convert('RGBA'), dtype=np.int16)
                assert a.shape == b.shape
                difference = np.abs(a - b)
                pixel_max = np.max(difference[:, :, :3], axis=2)
                maximum_at = np.unravel_index(np.argmax(pixel_max), pixel_max.shape)
                raw_a = np.fromfile(directory / old['roi'], dtype='<f4')
                raw_b = np.fromfile(directory / new['roi'], dtype='<f4')
                assert raw_a.shape == raw_b.shape == (64 * 64 * 4,)
                finite = bool(np.all(np.isfinite(raw_a)) and np.all(np.isfinite(raw_b)))
                metrics.append({
                    'hdr': hdr, 'aa': aa, 'step': old['step'],
                    'maximumRgbByte': int(pixel_max.max()),
                    'meanRgbByte': float(difference[:, :, :3].mean()),
                    'maximumAlphaByte': int(difference[:, :, 3].max()),
                    'changedPixels': int(np.count_nonzero(pixel_max)),
                    'pixelsAboveOneByte': int(np.count_nonzero(pixel_max > 1)),
                    'maximumAtXY': [int(maximum_at[1]), int(maximum_at[0])],
                    'roiRgbMeanByte': float(difference[top:top+320, left:left+320, :3].mean()),
                    'linearRoiExact': (directory / old['roi']).read_bytes() == (directory / new['roi']).read_bytes(),
                    'linearRoiMaxDifference': float(np.max(np.abs(raw_a - raw_b))),
                    'linearRoiFinite': finite,
                    'linearRoiUniqueColors': int(np.unique(raw_a.reshape(-1, 4), axis=0).shape[0]),
                    'baselineImage': old['image'], 'candidateImage': new['image'],
                    'sameTemporalPhase': old['history'] is None or old['history']['phase'] == new['history']['phase'],
                })
                if old['step'] in (16, 32):
                    heat = np.zeros((*pixel_max.shape, 3), dtype=np.uint8)
                    heat[:, :, 0] = np.minimum(pixel_max * 32, 255).astype(np.uint8)
                    name = f'difference-{hdr}-{aa}-frame{old["step"]}-x32.png'
                    Image.fromarray(heat).save(directory / name)
                del a, b, difference, pixel_max
        for step in (16, 32, 49, 64):
            for zoom in (False, True):
                tile_width, tile_height = (640, 640) if zoom else (800, 450)
                board = Image.new('RGB', (tile_width * 2, (tile_height + 34) * 2 + 34), '#111827')
                draw = ImageDraw.Draw(board)
                note = f'{hdr.upper()} | frame {step} | ' + (f'ROI {crop}, nearest 2x' if zoom else 'full image preview; originals retained')
                draw.text((12, 7), note, font=font, fill='white')
                for row, aa in enumerate(('off', 'taa')):
                    for col, variant in enumerate(('baseline', 'candidate')):
                        window = windows[(variant, hdr, aa)]
                        capture = next(c for c in window['captures'] if c['step'] == step)
                        image = Image.open(directory / capture['image']).convert('RGB')
                        image = image.crop(crop).resize((tile_width, tile_height), Image.Resampling.NEAREST) if zoom else image.resize((tile_width, tile_height), Image.Resampling.LANCZOS)
                        x, y = col * tile_width, 34 + row * (tile_height + 34)
                        draw.text((x + 12, y + 5), f'{variant.upper()} | AA {aa.upper()}', font=font, fill='white')
                        board.paste(image, (x, y + 34))
                name = f'comparison-{hdr}-frame{step}-{"detail" if zoom else "full"}.png'
                board.save(directory / name)
                figures.append(name)
    result = {
        'comparisons': metrics, 'figures': figures,
        'displayWithinOriginalOneByte': all(row['maximumRgbByte'] <= 1 and row['maximumAlphaByte'] == 0 for row in metrics),
        'linearRoiAllExact': all(row['linearRoiExact'] for row in metrics),
        'finite': all(row['linearRoiFinite'] for row in metrics),
        'limits': 'Only center64x64 linear ROI was read; frames48/49/56/64 have background-only ROI, so their ROI equality does not establish moving-surface history equality. Full-screen display PNG equality remains independently checked. No full-screen linear/depth/motion equality, clouds, terrain or imagery acceptance. Resize/Off-TAA recovery is state-only without post-recovery PNG; no same-Viewer HDR switch or prepare/cancel/encode failure test. No stationary flicker metric or quantitative ghost metric.',
    }
    (directory / 'visualMetrics.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
    lines = ['# Framework visual comparison', '', 'Actual main-resolution native Worker captures. Visual time input replay is separate from native-time performance windows.', '', '| HDR | AA | Frame | Max RGB byte | Mean RGB byte | Pixels >1 | Linear ROI exact |', '|---|---|---:|---:|---:|---:|---|']
    for row in metrics:
        lines.append(f'| {row["hdr"]} | {row["aa"]} | {row["step"]} | {row["maximumRgbByte"]} | {row["meanRgbByte"]:.6f} | {row["pixelsAboveOneByte"]} | {row["linearRoiExact"]} |')
    lines += ['', 'Difference images use fixed x32 red amplification. ROI selection uses maximum baseline Off/TAA difference on static frame16, independent of candidate results. Full PNGs are retained.', '', result['limits'], '', '## Figures', '']
    lines += [f'![{name}]({name})' for name in figures]
    (directory / 'visualComparison.md').write_text('\n'.join(lines) + '\n', encoding='utf-8')
    print(json.dumps({key: value for key, value in result.items() if key not in ('comparisons', 'figures')}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('directory', type=Path)
    main(parser.parse_args().directory)
