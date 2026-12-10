"""Stream native UE CSV windows; frame throughput is separate from GPU timing."""
import argparse
import csv
import datetime
import json
import math
import pathlib
import re
import statistics
import struct


def distribution(values):
    ordered = sorted(values)
    def percentile(fraction):
        at = (len(ordered)-1)*fraction
        low = math.floor(at)
        high = math.ceil(at)
        return ordered[low]+(ordered[high]-ordered[low])*(at-low)
    return {"mean": statistics.fmean(values), "p50": percentile(.5), "p95": percentile(.95), "p99": percentile(.99), "maximum": max(values)}


def window(path, seconds):
    with path.open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.reader(stream)
        header = next(reader)
        indices = {name: i for i, name in enumerate(header) if name in ("FrameTime", "GameThreadTime", "RenderThreadTime", "RHIThreadTime", "GPUTime", "RHI/DrawCalls", "RHI/PrimitivesDrawn") or name.startswith("GPU/")}
        data = {name: [] for name in indices}
        for row in reader:
            try:
                frame = float(row[indices["FrameTime"]])
            except (ValueError, IndexError):
                continue  # CSV profiler metadata footer has no numeric frame.
            if not math.isfinite(frame) or frame <= 0:
                raise ValueError("Invalid actual frame duration")
            for name, index in indices.items():
                data[name].append(float(row[index]))
    frames = data["FrameTime"]
    duration = sum(frames)/1000
    if duration < seconds-.25:
        raise ValueError(f"Incomplete native window: {duration} seconds")
    summaries = {name: distribution(values) for name, values in data.items()}
    frame = summaries["FrameTime"]
    fps = len(frames)/duration
    return {"frames": len(frames), "durationSeconds": duration, "fps": fps, "timingsAndCounters": summaries, "intervalsAtLeast25ms": sum(t >= 25 for t in frames), "intervalsAtLeast50ms": sum(t >= 50 for t in frames), "exploratory240Criterion": fps >= 240 and frame["p95"] <= 1000/240, "gpuCountersAreNotNaniteTriangleCounts": True}


def tick_window(path, seconds):
    """Read real OnBeginFrame intervals; these contain no GPU/CPU stage timings."""
    with path.open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream)
        frames = [float(row["frameIntervalMs"]) for row in reader]
    if not frames or any(not math.isfinite(t) or t <= 0 for t in frames):
        raise ValueError("Invalid native begin-frame interval")
    duration = sum(frames)/1000
    if duration < seconds-.25:
        raise ValueError(f"Incomplete native window: {duration} seconds")
    frame = distribution(frames)
    fps = len(frames)/duration
    return {"frames": len(frames), "durationSeconds": duration, "fps": fps, "timingsAndCounters": {"BeginFrameInterval": frame}, "intervalsAtLeast25ms": sum(t >= 25 for t in frames), "intervalsAtLeast50ms": sum(t >= 50 for t in frames), "exploratory240Criterion": fps >= 240 and frame["p95"] <= 1000/240, "measurement": "OnBeginFrame QPC intervals; detailed CSV and GPU CSV disabled"}


def summarize(capture):
    environment = json.loads((capture/"environment.json").read_text(encoding="utf-8-sig"))
    config = environment["configuration"]
    complete = json.loads((capture/"capture-complete.json").read_text(encoding="utf-8-sig"))
    with (capture/"view00000.png").open("rb") as stream:
        png = stream.read(24)
    dimensions = struct.unpack(">2I", png[16:24])
    if dimensions != (config["width"], config["height"]):
        raise ValueError("Actual screenshot/drawing extent differs from native display")
    engine = (capture/"engine.log").read_text(encoding="utf-8-sig", errors="replace")
    errors = [line for line in engine.splitlines() if re.search(r"Log\w+: Error:|Fatal error:|Default Material will be used|DXGI_ERROR_DEVICE", line)]
    starts = {}
    for stamp, phase in re.findall(r"\[(\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}:\d{3})\].*NaniteBenchmark capture started: (static|moving)", engine):
        starts[phase] = datetime.datetime.strptime(stamp, "%Y.%m.%d-%H.%M.%S:%f").replace(tzinfo=datetime.timezone.utc)
    result = {"status": "measured-not-visually-accepted", "environment": environment, "actualDimensions": dimensions, "errors": errors, "windows": {}}
    for phase in ("static", "moving"):
        if complete.get("csvEnabled", True):
            result["windows"][phase] = window(capture/(phase+".csv"), complete["sampleSeconds"])
        else:
            result["windows"][phase] = tick_window(capture/(phase+"-ticks.csv"), complete["sampleSeconds"])
        gpu, vram, power, temperature = [], [], [], []
        start = starts[phase]
        end = start+datetime.timedelta(seconds=complete["sampleSeconds"])
        offset = datetime.timezone(datetime.timedelta(minutes=environment["telemetryLocalUtcOffsetMinutes"]))
        with (capture/"gpu.csv").open(encoding="utf-8-sig", newline="") as stream:
            for row in csv.reader(stream):
                instant = datetime.datetime.strptime(row[0].strip(), "%Y/%m/%d %H:%M:%S.%f").replace(tzinfo=offset)
                if start <= instant <= end:
                    gpu.append(float(row[1])); vram.append(float(row[3])); power.append(float(row[5])); temperature.append(float(row[6]))
        if gpu:
            result["windows"][phase]["wholeCard"] = {"samples": len(gpu), "gpuPercent": distribution(gpu), "vramMiB": distribution(vram), "powerWatts": distribution(power), "temperatureCelsius": distribution(temperature)}
    result["limitations"] = ["One run per variant; not proof that long tails are eliminated.", "Unlit model-only offscreen Development frames; final HDR/TAA and physical presentation are untested.", "GPU pass counters may be nested; do not sum them as independent frame costs.", "Source geometry, image inspection, actual Nanite execution and process exit must be reviewed separately."]
    if not complete.get("csvEnabled", True):
        result["limitations"].append("No GPU pass or CPU-thread timing in the light capture; do not substitute another run's timings.")
    if config.get("cpuTrace"):
        result["limitations"].append("CPU/task/context-switch trace is intrusive diagnostic evidence, not a throughput acceptance run.")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("capture", type=pathlib.Path)
    args = parser.parse_args()
    result = summarize(args.capture)
    with (args.capture/"summary.json").open("x", encoding="utf-8") as stream:
        json.dump(result, stream, indent=2)
    print(json.dumps({phase: {k: v for k, v in data.items() if k != "timingsAndCounters"} for phase, data in result["windows"].items()}))
