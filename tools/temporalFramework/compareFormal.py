"""Verify the saved unmodified formal entry captures without a Worker probe or another browser run."""
from pathlib import Path
import argparse
import json
import numpy as np
from PIL import Image


def main(directory):
    report=json.loads((directory/'results.json').read_text(encoding='utf-8'))
    assert report['status']=='formal-entry-passed-image-review-pending'
    images=[]
    for path in sorted(directory.glob('*.png')):
        data=np.asarray(Image.open(path).convert('RGBA'),dtype=np.int16)
        red=(data[:,:,0]>data[:,:,1]+8)&(data[:,:,0]>data[:,:,2]+8)
        assert np.count_nonzero(red)>0, f'No real red fixture visible: {path.name}'
        assert np.all(data[:,:,3]==255)
        images.append({'image':path.name,'width':data.shape[1],'height':data.shape[0],'foregroundPixels':int(np.count_nonzero(red))})
    initial=np.asarray(Image.open(directory/'cesium-off-initial.png').convert('RGBA'),dtype=np.int16)
    restored=np.asarray(Image.open(directory/'cesium-off-restored.png').convert('RGBA'),dtype=np.int16)
    assert initial.shape==restored.shape
    maximum=int(np.abs(initial-restored).max())
    result={'status':'passed' if maximum==0 else 'failed','images':images,'cesiumOffRestorationMaxRgbaByte':maximum,'scope':'Formal default-worker screenshots; no temporal raw signal or per-Worker adapter diagnostics. Off/TAA and Cesium/UE are not required to match.'}
    (directory/'imageVerification.json').write_text(json.dumps(result,indent=2)+'\n',encoding='utf-8')
    assert maximum==0, 'Formal Cesium Off restoration must be exact'
    print(json.dumps(result))


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('directory',type=Path);main(parser.parse_args().directory)
