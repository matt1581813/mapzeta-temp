"""Bounded decode of the final stationary section; display-space evidence, not raw radiance truth."""
import json
import sys
from collections import deque
from pathlib import Path
import cv2
import numpy as np


def main():
    root = Path('.ai/subagents_tasks/2026-11-17/cloud-history-convergence/visualCaptures')
    configuration = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8')) if len(sys.argv) > 1 else {
        'runs': ['grid-1794881662020', 'grid-1794881980145', 'motion-1794886486135', 'motion-1794886963392'],
        'output': '.ai/subagents_tasks/2026-11-17/cloud-motion-reconstruction/runs/videoRecoveryComparison.json',
    }
    result = []
    for name in configuration['runs']:
        video = cv2.VideoCapture(str(root / (name + '-motion.webm')))
        tail = deque(maxlen=90)
        first = None
        count = 0
        while True:
            valid, frame = video.read()
            if not valid:
                break
            timestamp = video.get(cv2.CAP_PROP_POS_MSEC) / 1000
            if first is None:
                first = timestamp
            # Analysis footprint only: original recordings remain 2560x1440.
            small = cv2.resize(frame, (640, 360), interpolation=cv2.INTER_AREA)
            luminance = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY).astype(np.float32)
            tail.append((timestamp, luminance))
            count += 1
        video.release()
        end = tail[-1][0]
        samples = np.stack([sample for time, sample in tail if time >= end - 2])
        metadata = json.loads((root / (name + '-metadata.json')).read_text(encoding='utf-8'))
        start_state, end_state = metadata['initial'], metadata['final']
        result.append({'name': name, 'scenario': metadata['scenario']['label'],
                       'cameraUpdates': end_state['camera']['revision'] - start_state['camera']['revision'],
                       'motionDriver': metadata.get('motionDriver', 'main thread rAF'),
                       'decodedFrames': count, 'videoFirstPTS': first, 'videoLastPTS': end,
                       'tailFrames': len(samples), 'tailMeanLuma8bit': float(samples.mean()),
                       'tailGlobalMeanStd8bit': float(samples.mean((1, 2)).std()),
                       'tailMeanPixelStd8bit': float(samples.std(0).mean()),
                       'submitsPerSecondDuringRecording': (end_state['frameSerial'] - start_state['frameSerial']) * 1000 / (end_state['timestamp'] - start_state['timestamp']),
                       'drawingBuffer': metadata['canvas'], 'recordingOverheadIncluded': True})
    report = {'rows': result, 'limits': 'Video is lossy and may omit initial capture time. Tail is the final stationary section; no exact per-frame cross-run phase match, no GPU-completion FPS, and no motion-flicker acceptance follows from tail variance alone.'}
    output = Path(configuration['output'])
    output.write_text(json.dumps(report, indent=2), encoding='utf-8')
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
