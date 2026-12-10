"""Bake the six Teacher water fields into the fixed two-slot MZWV v1 GPU ABI."""
import gzip
import json
import math
from pathlib import Path
import shutil
import struct

import numpy as np
from scipy.ndimage import distance_transform_edt, map_coordinates


ROOT = Path(__file__).resolve().parents[2]
TEACHER = ROOT / ".ai/subagents_tasks/2026-12-01/teacher-clouds-6styles"
ASSETS = ROOT / "src/render/features/volume/clouds/assets"
OUT = ASSETS / "weather"
WIDTH, HEIGHT, DEPTH = 256, 256, 48
SDF_RANGE = 6400.0
HEADER = struct.Struct("<4sHHHHHH7fII12x")


def resample(path, size):
    # Exact box integration in XY and Z. Voxel centres and the periodic seam retain
    # the Teacher's texture coordinates even for 120 -> 48 and 176 -> 48 layers.
    w, h, d = size
    raw = np.memmap(path, dtype="u1", mode="r", shape=(d, h, w))
    result = np.empty((DEPTH, HEIGHT, WIDTH), dtype=np.uint8)
    for z in range(DEPTH):
        low, high = z * d / DEPTH, (z + 1) * d / DEPTH
        accum = np.zeros((HEIGHT, WIDTH), dtype=np.float32)
        for k in range(math.floor(low), math.ceil(high)):
            weight = (min(high, k + 1) - max(low, k)) / (high - low)
            plane = raw[k].reshape(HEIGHT, h // HEIGHT, WIDTH, w // WIDTH)
            accum += weight * plane.mean(axis=(1, 3), dtype=np.float32)
        result[z] = np.rint(accum)
    return result


def smooth(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def bake_billow(water, noise, style, floor, ceiling, extent):
    """Central chart, mean synoptic state. Fold three curl octaves into one trilinear lookup."""
    y, x = np.mgrid[0:HEIGHT, 0:WIDTH].astype("f")
    x = (x + .5) * (extent / WIDTH)
    y = (y + .5) * (extent / HEIGHT)
    span = ceiling - floor
    def sample_noise(px, py, pz):
        zz, yy, xx = np.broadcast_arrays(pz * 64 - .5, py * 64 - .5, px * 64 - .5)
        return [map_coordinates(noise[..., k], (zz, yy, xx), order=1, mode="grid-wrap")
                for k in range(4)]
    result = np.empty_like(water)
    for z in range(DEPTH):
        elev = (z + .5) / DEPTH
        h = floor + span * elev
        ex, ey, ez = x * .00058, y * .00058, h * .00077
        d = sample_noise(ex, ey, ez)
        c = sample_noise(ex * 2.83 + d[0] * .18, ey * 2.83 + d[1] * .18, ez * 2.83 + d[3] * .18)
        b = sample_noise(ex * 5.13 + c[1] * .14, ey * 5.13 + c[2] * .14, ez * 5.13 + c[0] * .14)
        scale = .56 + .5 * smooth(.40, .72, elev) if style in (2, 3, 4) else 1.
        wx = scale * ((d[0] - .5) * 235 + (c[1] - .5) * 105 + (b[2] - .5) * 36)
        wy = scale * ((d[1] - .5) * 235 + (c[2] - .5) * 105 + (b[3] - .5) * 36)
        ground = smooth(0, 500, h) if style >= 4 else 1
        wz = scale * ground * ((d[1] - .5) * 146 + (c[0] - .5) * 77 + (b[3] - .5) * 25)
        ice = smooth(.53, .79, elev) if style == 5 else 0
        fibre = .5
        if ice > 0:
            along = -.164399 * x + .986394 * y
            cross = .986394 * x + .164399 * y
            st = sample_noise(cross * .00021, along * .000019, h * .00026)
            wx = (1 - ice) * wx + ice * .986394 * (st[0] - .5) * 26
            wy = (1 - ice) * wy + ice * .164399 * (st[0] - .5) * 26
            wz = (1 - ice) * wz + ice * (st[1] - .5) * 115
            fibre = st[2]
        zz = np.clip(z + wz * (DEPTH / span), 0, DEPTH - 1)
        mass = map_coordinates(water, (zz, (y + wy) * HEIGHT / extent - .5, (x + wx) * WIDTH / extent - .5),
                               output=np.float32, order=1, mode="grid-wrap") / 255
        boundary = 1 - smooth(.22, .87, mass)
        lobe = .49 * d[2] + .31 * c[1] + .20 * b[2]
        erosion = np.maximum(0, .089 + .83 * (lobe - .43))
        strand = smooth(.24, .73, fibre)
        ice_mass = np.maximum(0, mass * (.56 + .66 * strand) - .054 * (1 - strand) * boundary)
        vapour = (1 - ice) * np.maximum(0, mass - scale * boundary * erosion) + ice * ice_mass
        entrain = .45 + .89 * smooth(.23, .71, .56 * c[2] + .44 * b[1])
        liquid = vapour * smooth(0, .14 * (1 - ice) + .035 * ice, vapour) * (1 + (entrain - 1) * boundary * (1 - ice))
        result[z] = np.rint(np.clip(liquid, 0, 1) * 255)
    return result


def bake(name, style, noise):
    folder = TEACHER / "assets" / name
    meta = json.loads((folder / "volume.json").read_text())
    floor, ceiling, extent = meta["bottomMetres"], meta["topMetres"], meta["spanMetres"]
    dx, dz = extent / WIDTH, (ceiling - floor) / DEPTH
    rgba = np.zeros((DEPTH, HEIGHT, WIDTH, 4), dtype="u1")
    rgba[..., 0] = resample(folder / "water.r8", meta["size"])
    if meta.get("precipitation"):
        rgba[..., 1] = resample(folder / "rain.r8", meta["size"])
    rgba[..., 3] = bake_billow(rgba[..., 0], noise, style["index"], floor, ceiling, extent)
    occupied = (rgba[..., 0] != 0) | (rgba[..., 1] != 0) | (rgba[..., 3] != 0)
    # Bound both sample and destination curl displacement, trilinear liquid
    # support and interpolation of distances. Round distances towards zero.
    warp = math.hypot(math.sqrt(2) * 199.3, 131.5)
    margin = 2 * warp + 2 * math.sqrt(2 * dx * dx + dz * dz)
    pad = math.ceil((SDF_RANGE + margin) / dx) + 1
    periodic = np.pad(~occupied, ((0, 0), (pad, pad), (pad, pad)), mode="wrap")
    distance = distance_transform_edt(periodic, sampling=(dz, dx, dx))
    safe = distance[:, pad:pad + HEIGHT, pad:pad + WIDTH] - margin
    rgba[..., 2] = np.floor(np.clip(safe / SDF_RANGE, 0, 1) * 255)
    payload = gzip.compress(rgba.tobytes(), compresslevel=6, mtime=0)
    header = HEADER.pack(b"MZWV", 1, HEADER.size, WIDTH, HEIGHT, DEPTH, style["index"],
                         floor, ceiling, extent, *style["offset"], 0, SDF_RANGE, 1, rgba.nbytes)
    path = OUT / (name + ".mzwv")
    path.write_bytes(header + payload)
    return {"path": "weather/" + path.name, "bytes": path.stat().st_size,
            "encoding": "MZWV-v1-RGBA8-gzip", "width": WIDTH, "height": HEIGHT,
            "depth": DEPTH, "url": "local:teacher-clouds-6styles/assets/" + name}


def main():
    OUT.mkdir(exist_ok=True)
    styles = json.loads((TEACHER / "config.json").read_text())["styles"]
    noise_data = np.fromfile(TEACHER / 'assets/weatherNoise.rgba8', dtype='u1').reshape(64, 64, 64, 4).astype('f') / 255
    entries = []
    for name, style in sorted(styles.items(), key=lambda item: item[1]["index"]):
        entry = bake(name, style, noise_data)
        print(name, entry["bytes"], flush=True)
        entries.append(entry)
    noise = OUT / "weather_noise_64.rgba8"
    shutil.copyfile(TEACHER / "assets/weatherNoise.rgba8", noise)
    entries.append({"path": "weather/" + noise.name, "bytes": noise.stat().st_size,
                    "encoding": "RGBA8", "width": 64, "height": 64, "depth": 64,
                    "url": "local:teacher-clouds-6styles/assets/weatherNoise.rgba8"})
    manifest = ASSETS / "sources.json"
    sources = json.loads(manifest.read_text(encoding="utf-8"))
    sources["assets"] = [a for a in sources["assets"] if not a["path"].startswith("weather/")] + entries
    manifest.write_text(json.dumps(sources, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
