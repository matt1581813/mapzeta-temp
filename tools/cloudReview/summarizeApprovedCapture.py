"""Join saved review recordings with in-window whole-card telemetry; absent samples stay absent."""
import hashlib
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path


def main():
    root = Path('.ai/subagents_tasks/2026-11-17/cloud-history-convergence/visualCaptures')
    evidence = Path('.ai/subagents_tasks/2026-11-17/cloud-motion-reconstruction')
    config = json.loads(Path('tools/cloudReview/approvedVideoAnalysisConfig.json').read_text(encoding='utf-8'))
    recovery = json.loads((evidence / 'runs/approvedWorkerVideoComparison.json').read_text(encoding='utf-8'))
    telemetry = {}
    for filename in ['approvedWorkerComparisonGpu.csv', 'approvedAboveBaselineGpu.csv', 'approvedAboveCandidateGpu.csv']:
        for line in (evidence / 'runs' / filename).read_text(encoding='utf-8-sig').splitlines():
            timestamp, usage, memory, power = line.split(', ')
            epoch = datetime.strptime(timestamp, '%Y/%m/%d %H:%M:%S.%f').replace(tzinfo=timezone(timedelta(hours=8))).timestamp() * 1000
            telemetry[epoch] = {'gpuPercent': float(usage.split()[0]), 'memoryMiB': float(memory.split()[0]), 'powerW': float(power.split()[0])}
    rows = []
    for name, metrics in zip(config['runs'], recovery['rows']):
        metadata_path = root / (name + '-metadata.json')
        video = root / (name + '-motion.webm')
        metadata = json.loads(metadata_path.read_text(encoding='utf-8'))
        seconds = (metadata['final']['timestamp'] - metadata['initial']['timestamp']) / 1000
        window = [value for timestamp, value in telemetry.items() if metadata['wallStarted'] <= timestamp <= metadata['wallStarted'] + seconds * 1000]
        before, after = metadata['initial']['camera'], metadata['final']['camera']
        with video.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        row = {**metrics, 'video': str(video), 'metadata': str(metadata_path),
               'videoBytes': video.stat().st_size, 'sha256': digest,
               'endpointPositionMaxDifference': max(abs(before['position'][axis] - after['position'][axis]) for axis in range(3)),
               'endpointDirectionMaxDifference': max(abs(before['direction'][axis] - after['direction'][axis]) for axis in range(3)),
               'wholeCardGpuSamples': len(window),
               'wholeCardGpuAverage': sum(item['gpuPercent'] for item in window) / len(window) if window else None,
               'wholeCardGpuMax': max((item['gpuPercent'] for item in window), default=None),
               'wholeCardMemoryMaxMiB': max((item['memoryMiB'] for item in window), default=None)}
        rows.append(row)
    (evidence / 'runs/approvedCaptureSummary.json').write_text(json.dumps({'rows': rows,
        'limitations': 'Identical continuous worker trajectory, not identical per-frame sampling timestamps. Video compression and capture overhead apply. Whole-card GPU includes other applications; no CPU or p95/p99 telemetry was collected. No visual acceptance follows from capture success.'}, indent=2), encoding='utf-8')
    print(json.dumps(rows, indent=2))


if __name__ == '__main__':
    main()
