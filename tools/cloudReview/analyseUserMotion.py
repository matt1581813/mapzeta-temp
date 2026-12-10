"""Measure display-space motion/brightness in user evidence; never infer a shader cause from video alone."""
import json
import sys
from pathlib import Path
import cv2
import numpy as np


def main():
    source, output = map(Path, sys.argv[1:3])
    video = cv2.VideoCapture(str(source))
    fps = video.get(cv2.CAP_PROP_FPS)
    frames = []
    while True:
        valid, frame = video.read()
        if not valid:
            break
        # Exclude the UI, window border and bottom taskbar; retain only actual cloud pixels.
        frame = frame[20:-20, int(frame.shape[1] * .22):-20]
        frame = cv2.resize(frame, (768, 432), interpolation=cv2.INTER_AREA)
        frames.append(frame)
    video.release()
    rows = []
    y, x = np.mgrid[0:432, 0:768].astype(np.float32)
    for index in range(1, len(frames)):
        previous, current = frames[index - 1], frames[index]
        previous_gray = cv2.cvtColor(previous, cv2.COLOR_BGR2GRAY)
        current_gray = cv2.cvtColor(current, cv2.COLOR_BGR2GRAY)
        flow = cv2.calcOpticalFlowFarneback(current_gray, previous_gray, None, .5, 3, 21, 3, 5, 1.2, 0)
        warped = cv2.remap(previous_gray.astype(np.float32), x + flow[..., 0], y + flow[..., 1], cv2.INTER_LINEAR)
        cloud = (current[..., 0].astype(float) - current[..., 2] < 18) & (current_gray > 20)
        cloud[:16] = False
        cloud[-16:] = False
        cloud[:, :16] = False
        cloud[:, -16:] = False
        difference = current_gray.astype(float) - warped
        rows.append({"frame": index, "seconds": index / fps,
                     "medianFlowPixels": float(np.median(np.linalg.norm(flow[cloud], axis=1))),
                     "meanCloudLuma8bit": float(current_gray[cloud].mean()),
                     "alignedMeanDelta8bit": float(difference[cloud].mean()),
                     "alignedAbsoluteDelta8bit": float(np.abs(difference[cloud]).mean())})
    result = {"source": str(source), "frames": len(frames), "fps": fps,
              "limitations": "Lossy screen recording, approximate optical flow and cloud mask; display luma, not linear radiance. Residuals do not identify TAA, shadow or atmosphere as cause.",
              "rows": rows}
    output.write_text(json.dumps(result, indent=2), encoding="utf-8")
    largest = sorted(rows, key=lambda row: abs(row["alignedMeanDelta8bit"]), reverse=True)[:8]
    print(json.dumps({"frames": len(frames), "fps": fps, "largestMeanChanges": largest}, indent=2))


if __name__ == '__main__':
    main()
