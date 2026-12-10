"""Bake, verify and pack the V2 cloud sea. Requires NumPy, SciPy and Pillow."""
import hashlib
import json
from pathlib import Path
import struct
import zlib

import numpy as np
from PIL import Image

from bakeRegionalCloudSeaV2 import (
    ALTITUDES, BASE, DEPTH, DETAIL_SIZE, DX, DZ, MARGIN, SIZE, SPACING, THICKNESS, TILE, TOP,
    bake_detail, model_clouds, periodic_edt, remove_small_islands, seam_error, write_audits,
)


ROOT = Path(__file__).resolve().parents[2]
STAGES = ROOT / ".ai/subagents_tasks/2026-11-24/horizon-regional-cloud-stage1"
INPUT = STAGES / "stage2-legacy-nubis-bake/assets"
WEATHER = STAGES.parents[1] / "2026-11-21/cloud-nubis-shape/assets/nubis-weather.png"
AUDIT = STAGES / "stage3-integration"
OUTPUT = ROOT / "src/render/features/volume/clouds/assets"
NAME = "regional_cloud_sea_512.mzcs"
SDF_MIN, SDF_MAX = -450, 1867
RADIUS = 6360000
RAYS = 500000


def digest(data):
    return hashlib.sha256(data).hexdigest()


def pack_sdf(model):
    print("Computing exact periodic signed distance", flush=True)
    occupied = model[..., 0] > 0
    inside = periodic_edt(occupied, SPACING)
    outside = periodic_edt(~occupied, SPACING)
    largest_error = -np.inf
    unit = (SDF_MAX - SDF_MIN) / 255
    for mask, interior, exterior, dst in zip(occupied, inside, outside, model):
        # Only positive clearance is used for jumps. The two endpoints bound
        # the signed field representable by the production container.
        sdf = np.clip(np.where(mask, -interior, np.maximum(0, exterior-MARGIN)), SDF_MIN, SDF_MAX)
        dst[..., 3] = np.floor((sdf-SDF_MIN) * 255 / (SDF_MAX-SDF_MIN))
        decoded = SDF_MIN + dst[..., 3].astype(np.float64) * unit
        largest_error = max(largest_error, (decoded - sdf).max())
        if np.any(mask & (decoded >= 0)):
            raise ValueError("Occupied modeling voxel has a nonnegative SDF")
    if largest_error > 0:
        raise ValueError(f"Quantization overestimated SDF by {largest_error} m")
    return dict(
        maxOverestimateMetres=float(largest_error),
        sdfBakedMarginMetres=MARGIN,
        minimumUnclampedSdfMetres=-float(inside.max()),
        occupiedVoxels=int(occupied.sum()),
        occupiedFraction=float(occupied.mean()),
        projectedFraction=float(occupied.any(axis=0).mean()),
        occupiedSampleAltitudesMetres=ALTITUDES[occupied.any(axis=(1, 2))][[0, -1]].tolist(),
        occupiedSdfViolations=0,
    )


def trilinear(alpha, x, y, h):
    grid = (x / DX - .5, y / DX - .5, (h - BASE) / DZ - .5)
    ix, iy, iz = (np.floor(g).astype(int) for g in grid)
    u, v, w = (g - np.floor(g) for g in grid)
    value = np.zeros_like(x)
    for k in range(2):
        for j in range(2):
            for i in range(2):
                corner = alpha[np.clip(iz + k, 0, DEPTH-1), (iy + j) % SIZE, (ix + i) % SIZE]
                value += corner * (u if i else 1-u) * (v if j else 1-v) * (w if k else 1-w)
    return SDF_MIN + value * ((SDF_MAX - SDF_MIN) / 255)


def support_prefix(packed):
    # Any nonzero corner occupies the entire trilinear filter cell for this test.
    occupied = packed[..., 0] != 0
    xy = occupied | np.roll(occupied, -1, 1)
    xy |= np.roll(xy, -1, 2)
    xy[:-1] |= xy[1:]
    prefix = np.zeros((DEPTH+1, SIZE, SIZE), np.uint8)
    np.cumsum(xy, axis=0, dtype=np.uint8, out=prefix[1:])
    return prefix


def altitude(x, y, z):
    xy2 = x*x + y*y
    radial = RADIUS + z
    return z + xy2 / (np.sqrt(radial*radial + xy2) + radial)


def crossings(prefix, x, y, h, dx, dy, dz, end):
    """XY filter-cell DDA. Bound curved altitude by endpoints and radial minimum."""
    xy2 = x*x + y*y
    radial = RADIUS + h
    z = h - xy2 / (np.sqrt(radial*radial - xy2) + radial)
    ix = np.floor(x/DX - .5).astype(int)
    iy = np.floor(y/DX - .5).astype(int)
    sx, sy = np.sign(dx).astype(int), np.sign(dy).astype(int)
    with np.errstate(divide="ignore", invalid="ignore"):
        tx = np.where(dx == 0, np.inf, ((ix + (dx > 0) + .5)*DX - x)/dx)
        ty = np.where(dy == 0, np.inf, ((iy + (dy > 0) + .5)*DX - y)/dy)
        step_x, step_y = DX / abs(dx), DX / abs(dy)
    closest = -(x*dx + y*dy + (RADIUS+z)*dz)
    t = np.zeros_like(x)
    hit = np.zeros(len(x), bool)
    while np.any(t < end):
        stop = np.minimum(end, np.minimum(tx, ty))
        h1 = altitude(x+dx*stop, y+dy*stop, z+dz*stop)
        mid = np.clip(closest, t, stop)
        low = altitude(x+dx*mid, y+dy*mid, z+dz*mid)
        bottom = np.clip(np.floor((low-BASE)/DZ - .5).astype(int), 0, DEPTH-1)
        top = np.clip(np.floor((np.maximum(h, h1)-BASE)/DZ - .5).astype(int), 0, DEPTH-1)
        hit |= (t < end) & (prefix[top+1, iy % SIZE, ix % SIZE] != prefix[bottom, iy % SIZE, ix % SIZE])
        move_x, move_y = stop == tx, stop == ty
        ix += sx*move_x
        iy += sy*move_y
        tx[move_x] += step_x[move_x]
        ty[move_y] += step_y[move_y]
        t, h = stop, h1
    return int(hit.sum())


def verify(packed):
    rng = np.random.default_rng(0x591C32D7)
    prefix = support_prefix(packed)
    report = dict(rays=0, crossings=0, seamX=0, seamY=0, sunset=0, grazing=0,
                  maxJumpMetres=0., stepMultiplier=.95, seed=0x591C32D7)
    for mode in range(6):
        remaining = RAYS//6 + int(mode < RAYS % 6)
        while remaining:
            n = min(32768, 2*remaining + 64)
            az = rng.uniform(0, 2*np.pi, n)
            dz = rng.uniform(-1, 1, n)
            if mode in (2, 3):
                dz.fill(np.sin(np.pi/30) * (1 if mode == 2 else -1))
            if mode == 4:
                dz *= .001
            horizontal = np.sqrt(1-dz*dz)
            dx, dy = horizontal*np.cos(az), horizontal*np.sin(az)
            x = TILE*rng.integers(-5, 6, n) + rng.random(n)*(-np.sign(dx)*2*DX if mode == 0 else TILE)
            y = TILE*rng.integers(-5, 6, n) + rng.random(n)*(-np.sign(dy)*2*DX if mode == 1 else TILE)
            h = BASE + THICKNESS*rng.random(n)
            jump = .95 * trilinear(packed[..., 3], x, y, h)
            seam_x = np.floor(x/TILE) != np.floor((x+dx*jump)/TILE)
            seam_y = np.floor(y/TILE) != np.floor((y+dy*jump)/TILE)
            indices = np.flatnonzero((jump > 1) & (seam_x if mode == 0 else seam_y if mode == 1 else True))[:remaining]
            if not indices.size:
                continue
            report["crossings"] += crossings(prefix, *(a[indices] for a in (x, y, h, dx, dy, dz, jump)))
            report["rays"] += len(indices)
            report["seamX"] += int(seam_x[indices].sum())
            report["seamY"] += int(seam_y[indices].sum())
            report["sunset"] += len(indices) if mode in (2, 3) else 0
            report["grazing"] += len(indices) if mode == 4 else 0
            report["maxJumpMetres"] = max(report["maxJumpMetres"], float(jump[indices].max()))
            remaining -= len(indices)
    if report["crossings"] or report["rays"] != RAYS:
        raise ValueError(f"Conservative SDF verification failed: {report}")
    return report


def load_weather():
    # Weather was sampled with flipY in Stage 2. The cirrus payload used the
    # unflipped source channel, whose original bytes carry forward into V2.
    with Image.open(WEATHER) as image:
        pixels = np.asarray(image.convert("RGBA"))
    cirrus = pixels[..., 2].tobytes()
    manifest = json.loads((INPUT / "manifest.json").read_bytes())
    frozen = manifest["textures"]["cirrus"]
    sha256 = digest(cirrus)
    if len(cirrus) != frozen["bytes"] or sha256 != frozen["sha256"]:
        raise ValueError("Cirrus bytes must match the V1 payload")
    return pixels[::-1].astype(np.float32) / 255, cirrus, sha256


def replace_registry_entry(original, entry):
    assets = json.loads(original)["assets"]
    if len(assets) != 9 or assets[8]["path"] != entry["path"]:
        raise ValueError("Expected the existing regional cloud sea as registry entry 9")
    newline = b"\r\n" if b"\r\n" in original else b"\n"
    start = original.rindex(newline + b"    {", 0, original.index(json.dumps(entry["path"]).encode()))
    end = original.index(newline + b"  ],", start)
    if json.loads(original[start:end]) != assets[8]:
        raise ValueError("Could not isolate the ninth registry entry")
    addition = newline.join(b"    " + line for line in json.dumps(entry, indent=2).encode().splitlines())
    return original[:start] + newline + addition + original[end:]


def main():
    weather, cirrus, cirrus_sha256 = load_weather()
    shape = np.fromfile(OUTPUT / "shape.bin", dtype=np.uint8).reshape((128,) * 3)
    with Image.open(OUTPUT / "turbulence.png") as image:
        turbulence = np.asarray(image.convert("RGB"))[::-1].astype(np.float32) / 255
    packed, model_stats = model_clouds(
        weather, shape.astype(np.float32) / 255, turbulence, np.random.default_rng(20261126)
    )
    occupied = packed[..., 0] > 0
    model_quantiles = {}
    for index, channel in enumerate("RGB"):
        values = np.quantile(packed[..., index][occupied], [.10, .50, .90, .99]) / 255
        model_quantiles[channel] = dict(zip(("p10", "p50", "p90", "p99"), values))
    profile = model_quantiles["R"]
    profile_bounds = dict(p10=(.08, .16), p50=(.34, .50), p90=(.72, .86), p99=(.90, .99))
    if any(not low <= profile[key] <= high for key, (low, high) in profile_bounds.items()):
        raise ValueError(f"Quantized R outside the dimensional profile target: {profile}")
    occupied_fraction = occupied.mean()
    projected_fraction = occupied.any(axis=0).mean()
    if not (.10 <= occupied_fraction <= .16 and .38 <= projected_fraction <= .46):
        raise ValueError(f"Cloud coverage outside target: volume={occupied_fraction:.4f}, "
                         f"projected={projected_fraction:.4f}")
    sdf_stats = pack_sdf(packed)
    detail = bake_detail(np.random.default_rng(20261127))
    macro_error, detail_error = seam_error(packed), seam_error(detail)
    if macro_error != 0 or detail_error != 0:
        raise ValueError("Periodic trilinear samples disagree under a whole-tile shift")
    _, islands = remove_small_islands(occupied.any(axis=0))
    if islands:
        raise ValueError("Projected cloud mask still contains islands smaller than six pixels")
    write_audits(AUDIT / "audit-v2", packed, detail)
    print("Verifying 500,000 SDF jumps", flush=True)
    report = verify(packed)
    print("Compressing three MZCS sections", flush=True)
    sections = [zlib.compress(section, 9) for section in (packed, detail, cirrus)]
    lengths = list(map(len, sections))
    header = struct.pack("<4s7I5f3I32x", b"MZCS", 1, 1, SIZE, SIZE, DEPTH, DETAIL_SIZE, SIZE,
                         TILE, BASE, TOP, SDF_MIN, SDF_MAX, *lengths)
    container = header + b"".join(sections)
    entry = dict(path="clouds/"+NAME, url="local:tools/clouds/packRegionalCloudSea.py",
                 bytes=len(container), sha256=digest(container), encoding="MZCS-v1-deflate",
                 width=SIZE, height=SIZE, depth=DEPTH,
                 attribution="MapZeta V2.5 periodic cumulus and erosion volumes using Takram three-geospatial Nubis weather, shape, turbulence and cirrus.",
                 licenseStatus="MapZeta and Takram three-geospatial repository/package MIT notices retained.")
    index_path = OUTPUT / "sources.json"
    index = replace_registry_entry(index_path.read_bytes(), entry)
    (OUTPUT / NAME).write_bytes(container)
    index_path.write_bytes(index)
    detail_stats = {}
    for i, channel in enumerate("RGBA"):
        data = detail[..., i]
        p10, p50, p90 = np.quantile(data, [.10, .50, .90]) / 255
        detail_stats[channel] = dict(mean=float(data.mean()/255), p10=p10, p50=p50, p90=p90)
    report.update(model_stats, **sdf_stats)
    report.update(tileMetres=TILE, voxelMetresXYZ=[DX, DX, DZ],
                  macroSeamError=macro_error, detailSeamError=detail_error,
                  projectedIslandsUnderSixPixels=islands, modelOccupiedQuantiles=model_quantiles,
                  detailStats=detail_stats,
                  inputSha256=dict(cirrus=cirrus_sha256),
                  compressedSectionBytes=lengths, bytes=len(container), sha256=entry["sha256"])
    summary = json.dumps(report, indent=2)
    (AUDIT / "packVerification.json").write_text(summary+"\n", encoding="utf8")
    print(summary)


if __name__ == "__main__":
    main()
