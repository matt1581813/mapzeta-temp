"""Fetch and bake a 4096x2048 WGS84 equirectangular Esri World_Imagery RGBA basemap.

RGB: Esri ArcGIS World_Imagery (zoom 4, 16x16 = 256 tiles, 4096x4096 Web Mercator -> 4096x2048 WGS84).
A:   Esri Ocean/World_Ocean_Base ocean-water mask (zoom 3, 8x8 = 64 tiles -> pixel-accurate coastlines).

Output: .tmp/.assets/unifiedCloudLab/esri_world_imagery_4k.png
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import io
import math
from pathlib import Path
import sys
import time
import urllib.request
import numpy as np
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
OUT_DIR = REPO_ROOT / ".tmp" / ".assets" / "unifiedCloudLab"
OUT_PATH = OUT_DIR / "esri_world_imagery_4k.png"

OUT_W = 4096
OUT_H = 2048
IMAGERY_Z = 4
OCEAN_Z = 3
TILE_PX = 256
MAX_WORKERS = 24
USER_AGENT = "MapZeta-UnifiedCloudLab/1.0"


def fetch_tile(service: str, z: int, x: int, y: int) -> tuple[int, int, np.ndarray]:
    url = f"https://server.arcgisonline.com/ArcGIS/rest/services/{service}/MapServer/tile/{z}/{y}/{x}"
    last_err: Exception | None = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=15) as resp:
                data = resp.read()
            im = Image.open(io.BytesIO(data)).convert("RGB")
            return x, y, np.asarray(im, dtype=np.uint8)
        except Exception as err:  # noqa: BLE001
            last_err = err
            time.sleep(0.35 * (attempt + 1))
    raise RuntimeError(f"Failed to fetch {url}: {last_err}")


def download_mercator_mosaic(service: str, z: int) -> np.ndarray:
    n = 1 << z
    mosaic = np.zeros((n * TILE_PX, n * TILE_PX, 3), dtype=np.uint8)
    total = n * n
    done = 0
    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
        futures = [pool.submit(fetch_tile, service, z, x, y) for y in range(n) for x in range(n)]
        for fut in as_completed(futures):
            x, y, arr = fut.result()
            mosaic[y * TILE_PX : (y + 1) * TILE_PX, x * TILE_PX : (x + 1) * TILE_PX] = arr
            done += 1
    print(f"Downloaded {service} z={z}: {done}/{total} tiles -> {mosaic.shape[1]}x{mosaic.shape[0]}")
    return mosaic


def mercator_to_equirect_bilinear(merc: np.ndarray, out_w: int, out_h: int) -> np.ndarray:
    mh, mw, ch = merc.shape
    # Equirectangular pixel centers: lon in [-pi, pi], lat in [+pi/2, -pi/2]
    u = (np.arange(out_w, dtype=np.float64) + 0.5) / out_w
    v = (np.arange(out_h, dtype=np.float64) + 0.5) / out_h
    lat = (0.5 - v) * math.pi  # +pi/2 at top -> -pi/2 at bottom

    # Web Mercator covers +-85.05112878 deg; clamp beyond that so poles fill cleanly from border rows.
    max_lat = math.atan(math.sinh(math.pi))
    lat_clamped = np.clip(lat, -max_lat, max_lat)
    merc_v = 0.5 - np.log(np.tan(math.pi * 0.25 + lat_clamped * 0.5)) / (2.0 * math.pi)

    fx = u * mw - 0.5
    fy = np.clip(merc_v * mh - 0.5, 0.0, mh - 1.000001)

    x0 = np.floor(fx).astype(np.int64) % mw
    x1 = (x0 + 1) % mw
    wx = (fx - np.floor(fx)).astype(np.float32)[None, :, None]

    y0 = np.floor(fy).astype(np.int64)
    y1 = np.minimum(y0 + 1, mh - 1)
    wy = (fy - y0).astype(np.float32)[:, None, None]

    # Sample row-by-row chunks to keep peak RAM tiny.
    out = np.empty((out_h, out_w, ch), dtype=np.float32)
    chunk = 128
    for r0 in range(0, out_h, chunk):
        r1 = min(out_h, r0 + chunk)
        ry0 = y0[r0:r1][:, None]
        ry1 = y1[r0:r1][:, None]
        rwy = wy[r0:r1]
        c00 = merc[ry0, x0[None, :]].astype(np.float32)
        c10 = merc[ry0, x1[None, :]].astype(np.float32)
        c01 = merc[ry1, x0[None, :]].astype(np.float32)
        c11 = merc[ry1, x1[None, :]].astype(np.float32)
        top = c00 * (1.0 - wx) + c10 * wx
        bot = c01 * (1.0 - wx) + c11 * wx
        out[r0:r1] = top * (1.0 - rwy) + bot * rwy

    # Smooth polar caps (|lat| > 84.5 deg): Arctic deep blue/ice north, Antarctic bright snow/ice south.
    north_mask = np.clip((lat - math.radians(83.5)) / math.radians(2.0), 0.0, 1.0).astype(np.float32)[:, None, None]
    south_mask = np.clip((-lat - math.radians(83.5)) / math.radians(2.0), 0.0, 1.0).astype(np.float32)[:, None, None]
    if np.any(north_mask > 0.0):
        north_edge = out[int(out_h * (0.5 - 83.5 / 180.0))].mean(axis=0)
        out = out * (1.0 - north_mask) + north_edge[None, None, :] * north_mask
    if np.any(south_mask > 0.0):
        south_edge = out[int(out_h * (0.5 + 83.5 / 180.0))].mean(axis=0)
        out = out * (1.0 - south_mask) + south_edge[None, None, :] * south_mask
    return np.clip(np.rint(out), 0, 255).astype(np.uint8)


def build_ocean_mask(ocean_eq: np.ndarray) -> np.ndarray:
    r = ocean_eq[:, :, 0].astype(np.float32)
    g = ocean_eq[:, :, 1].astype(np.float32)
    b = ocean_eq[:, :, 2].astype(np.float32)
    # In Esri World_Ocean_Base: land is neutral light grey (b - r ~ 0..6); oceans/seas/lakes are blue (b - r >= 18).
    blue_excess = b - r
    chroma = b - 0.5 * (r + g)
    score = 0.65 * blue_excess + 0.35 * chroma
    t = np.clip((score - 10.0) / 14.0, 0.0, 1.0)
    mask = t * t * (3.0 - 2.0 * t)
    # Keep Antarctica (lat < -78 deg) strictly land (0), Arctic cap (lat > 84 deg) water/ice (0.55).
    h = ocean_eq.shape[0]
    v = (np.arange(h, dtype=np.float32) + 0.5) / h
    lat_deg = (0.5 - v) * 180.0
    antarctic = np.clip((-lat_deg - 78.0) / 3.0, 0.0, 1.0)[:, None]
    mask = mask * (1.0 - antarctic)
    return np.clip(np.rint(mask * 255.0), 0, 255).astype(np.uint8)


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()
    imagery_merc = download_mercator_mosaic("World_Imagery", IMAGERY_Z)
    ocean_merc = download_mercator_mosaic("Ocean/World_Ocean_Base", OCEAN_Z)

    rgb_eq = mercator_to_equirect_bilinear(imagery_merc, OUT_W, OUT_H)
    ocean_eq = mercator_to_equirect_bilinear(ocean_merc, OUT_W, OUT_H)
    alpha = build_ocean_mask(ocean_eq)

    rgba = np.dstack([rgb_eq, alpha])
    Image.fromarray(rgba, mode="RGBA").save(OUT_PATH, format="PNG", compress_level=6)
    elapsed = time.perf_counter() - t0
    ocean_pct = float((alpha > 128).mean() * 100.0)
    print(f"Saved {OUT_PATH} ({OUT_PATH.stat().st_size / (1024*1024):.2f} MB, ocean={ocean_pct:.1f}%) in {elapsed:.1f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
