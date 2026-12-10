"""Explain saved revealed-region residuals; no new GPU run or acceptance threshold is introduced."""
from pathlib import Path
import argparse
import json
import numpy as np
from PIL import Image


def _rgb(directory, capture):
    return np.asarray(Image.open(directory/capture['image']).convert('RGB'),dtype=np.int16)


def _red(image):
    return (image[:,:,0]>image[:,:,1]+8)&(image[:,:,0]>image[:,:,2]+8)


def main(directory):
    report=json.loads((directory/'results.json').read_text(encoding='utf-8'))
    windows={(w['variant'],w['hdr'],w['aa']):w for w in report['windows']}
    rows=[]
    for variant in ('reference','candidate'):
        for hdr in ('cesium','unreal'):
            off={c['step']:c for c in windows[variant,hdr,'off']['captures']}
            final=_rgb(directory,off[95])
            foreground=_red(final)
            revealed=_red(_rgb(directory,off[56]))&~foreground
            # Existing quality semantics allow a two-pixel edge neighborhood; use it only to explain these saved samples.
            padded=np.pad(foreground,2)
            near=np.zeros_like(foreground)
            for y in range(5):
                for x in range(5):
                    near|=padded[y:y+foreground.shape[0],x:x+foreground.shape[1]]
            far=revealed&~near
            captures={c['step']:c for c in windows[variant,hdr,'taa']['captures']}
            for step in (64,65,66,67,68,69,70,71,72,79,95):
                error=np.abs(_rgb(directory,captures[step])-final)[far]
                rows.append({'variant':variant,'hdr':hdr,'step':step,'revealedPixels':int(revealed.sum()),'revealedFarPixels':int(far.sum()),'revealedFarMeanRgbByte':float(error.mean()) if len(error) else None,'revealedFarMaxRgbByte':int(error.max()) if len(error) else None,'pixelsAboveOneByte':int(np.count_nonzero(np.max(error,axis=1)>1)) if len(error) else None})
    result={'scope':'Offline explanatory diagnostic only; no acceptance line added or changed','interpretation':'The original revealed mask includes legal TAA edge coverage, so its error to Off is not pure ghosting. Excluding the final Off foreground 2px neighborhood isolates a farther revealed region. A difference to same-mode frame95 is a residual to that captured frame, not independent ground truth or a measured full convergence time.','rows':rows}
    (directory/'revealedFarDiagnostic.json').write_text(json.dumps(result,indent=2)+'\n',encoding='utf-8')
    print(json.dumps({'scope':result['scope'],'rows':len(rows),'maxFarRgbByte':max(x['revealedFarMaxRgbByte'] or 0 for x in rows),'minFarPixels':min(x['revealedFarPixels'] for x in rows)}))


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('directory',type=Path);main(parser.parse_args().directory)
