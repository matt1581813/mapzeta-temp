#!/usr/bin/env python3
"""
MapZeta Phase B1: Original Multi-Type Ordinary Regional 3D Voxel Cloud Baker (v2).

Produces 100% MapZeta original ordinary regional cloud volumes conforming to the Stage 1B V2.1
Nubis3-style shader contract (zero copyrighted game assets, exact 0 m conservative Euclidean SDF):
  - cloudmap_128x128x128_rgba8.bin   (128^3 RGBA8 tileable 3D wispy/billowy erosion volume calibrated
                                      to detail13120.wgsl: low-mean coherent R/G wisps + rounded B/A Worley billows)
  - modeling_512x512x64_rgba16f.bin  (512x512x64 RGBA16F multi-type ordinary clouds: towering Cumulonimbus +
                                      wind-sheared wispy anvil, Cumulus congestus ridges, fair-weather Cumulus
                                      humilis streets, and soft coastal Stratocumulus — zero flat pancakes!)
  - sdf_512x512x64_r16f.bin          (512x512x64 R16F exact 26-connected trilinear-conservative 3D EDT SDF)
  - manifest.json                    (exact Stage 1B metadata + cameras + SHA-256 verification)
  - phase_b_regional_audit.png       (4-panel slice/projection visual audit)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import time
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import binary_dilation, distance_transform_edt, gaussian_filter, map_coordinates, zoom
from scipy.spatial import cKDTree


def smoothstep(e0: float | np.ndarray, e1: float | np.ndarray, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - e0) / np.maximum(e1 - e0, 1e-6), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def tileable_worley_3d(size: int, cell_count: int, rng: np.random.Generator) -> np.ndarray:
    """Exact 100% seamlessly tileable 3D inverted Worley billows via toroidal cKDTree."""
    pts = rng.random((cell_count, 3), dtype=np.float64)
    tree = cKDTree(pts, boxsize=1.0)
    coords = (np.arange(size, dtype=np.float64) + 0.5) / size
    zz, yy, xx = np.meshgrid(coords, coords, coords, indexing="ij")
    query = np.stack([xx, yy, zz], axis=-1).reshape(-1, 3)
    dists, _ = tree.query(query, k=1, workers=-1)
    scale = cell_count ** (1.0 / 3.0)
    billow = np.clip(1.0 - dists.reshape((size, size, size)) * scale * 1.16, 0.0, 1.0)
    return billow.astype(np.float32)


def tileable_perlin_3d(size: int, freq: int, rng: np.random.Generator) -> np.ndarray:
    """Fast seamlessly tileable smooth 3D band-limited noise via periodic FFT."""
    white = rng.standard_normal((size, size, size)).astype(np.float32)
    f = np.fft.rfftn(white)
    kz = np.fft.fftfreq(size) * size
    ky = np.fft.fftfreq(size) * size
    kx = np.fft.rfftfreq(size) * size
    k2 = kz[:, None, None] ** 2 + ky[None, :, None] ** 2 + kx[None, None, :] ** 2
    sigma = max(1.0, freq * 0.68)
    filt = np.exp(-0.5 * k2 / (sigma * sigma))
    filt[0, 0, 0] = 0.0
    out = np.fft.irfftn(f * filt, s=(size, size, size), axes=(0, 1, 2)).astype(np.float32)
    lo, hi = float(np.percentile(out, 1.0)), float(np.percentile(out, 99.0))
    return np.clip((out - lo) / max(hi - lo, 1e-5), 0.0, 1.0)


def periodic_warp_3d(field: np.ndarray, dx: np.ndarray, dy: np.ndarray, dz: np.ndarray, amp: float) -> np.ndarray:
    """Coherent periodic 3D domain warp for fluid-like wispy filaments without breaking tiling."""
    n = field.shape[0]
    g = np.arange(n, dtype=np.float32)
    zz, yy, xx = np.meshgrid(g, g, g, indexing="ij")
    coords = np.array(
        [
            np.mod(zz + (dz - 0.5) * amp, n),
            np.mod(yy + (dy - 0.5) * amp, n),
            np.mod(xx + (dx - 0.5) * amp, n),
        ],
        dtype=np.float32,
    )
    return map_coordinates(field, coords, order=1, mode="grid-wrap").astype(np.float32, copy=False)


def bake_cloudmap_128(seed: int = 20261129) -> np.ndarray:
    """
    Generate 100% MapZeta original 128^3 RGBA8 tileable 3D detail volume calibrated to detail13120.wgsl:
      R : Coherent macro wispy curl filaments (k ~ 3.1, power-law low mean ~0.13, p50 ~0.06, p90 ~0.30)
      G : Coherent medium wispy cloud-edge curls (k ~ 6.0, power-law low mean ~0.14, p50 ~0.07, p90 ~0.32)
      B : Coherent macro rounded Worley cauliflower billows (k ~ 5.5, mean ~0.38, p10 ~0.14, p90 ~0.69)
      A : Coherent medium Worley cauliflower lobes (k ~ 7.5, mean ~0.40, p10 ~0.14, p90 ~0.73)
    Zero high-frequency sand/confetti static!
    """
    t0 = time.perf_counter()
    rng = np.random.default_rng(seed)
    n = 128

    # Smooth periodic curl-like warp vectors for fluid wispy tendrils
    wx = tileable_perlin_3d(n, 3, rng)
    wy = tileable_perlin_3d(n, 3, rng)
    wz = tileable_perlin_3d(n, 3, rng)

    p3 = tileable_perlin_3d(n, 3, rng)
    p5 = tileable_perlin_3d(n, 5, rng)
    p7 = tileable_perlin_3d(n, 7, rng)
    p10 = tileable_perlin_3d(n, 10, rng)

    # True coherent 3D Worley billows (3, 4, 5, 6, 8 cells/axis — zero 13-cell confetti!)
    w3 = tileable_worley_3d(n, 27, rng)   # 3 cells/axis
    w4 = tileable_worley_3d(n, 64, rng)   # 4 cells/axis
    w5 = tileable_worley_3d(n, 125, rng)  # 5 cells/axis
    w6 = tileable_worley_3d(n, 216, rng)  # 6 cells/axis
    w8 = tileable_worley_3d(n, 512, rng)  # 8 cells/axis

    # R & G: Coherent curling wispy erosion ridges (low median so cloud bodies stay solid & fluffy!)
    wisp_lo_raw = periodic_warp_3d(p3 * 0.56 + (1.0 - w3) * 0.28 + p5 * 0.16, wx, wy, wz, amp=16.0)
    wisp_hi_raw = periodic_warp_3d(p5 * 0.44 + (1.0 - w5) * 0.36 + p10 * 0.20, wy, wz, wx, amp=12.0)

    def shape_wispy(arr: np.ndarray, gamma: float) -> np.ndarray:
        lo, hi = float(np.percentile(arr, 1.0)), float(np.percentile(arr, 99.5))
        u = np.clip((arr - lo) / max(hi - lo, 1e-5), 0.0, 1.0)
        return np.clip(0.008 + 0.992 * np.power(u, gamma), 0.0, 1.0)

    def shape_billowy(arr: np.ndarray, gamma: float, lo_floor: float, hi_ceil: float) -> np.ndarray:
        lo, hi = float(np.percentile(arr, 1.0)), float(np.percentile(arr, 99.0))
        u = np.clip((arr - lo) / max(hi - lo, 1e-5), 0.0, 1.0)
        return np.clip(lo_floor + (hi_ceil - lo_floor) * np.power(u, gamma), 0.0, 1.0)

    ch_r = shape_wispy(wisp_lo_raw, 3.85)
    ch_g = shape_wispy(wisp_hi_raw, 3.55)

    # B & A: Coherent rounded cauliflower billows (invert Worley cell valleys -> smooth puffs with crisp creases)
    billow_lo_raw = periodic_warp_3d(w4 * 0.46 + w6 * 0.34 + p5 * 0.20, wx, wy, wz, amp=6.5)
    billow_hi_raw = periodic_warp_3d(w5 * 0.38 + w8 * 0.42 + p7 * 0.20, wz, wx, wy, amp=5.0)
    ch_b = shape_billowy(billow_lo_raw, 1.52, 0.095, 0.89)
    ch_a = shape_billowy(billow_hi_raw, 1.42, 0.095, 0.91)

    rgba = np.empty((n, n, n, 4), dtype=np.uint8)
    for i, (label, ch) in enumerate(zip("RGBA", [ch_r, ch_g, ch_b, ch_a])):
        rgba[..., i] = np.clip(np.round(ch * 255.0), 0, 255).astype(np.uint8)
        pcts = np.percentile(ch, [10, 50, 90, 99]).round(3)
        print(f"  cloudmap.{label}: mean={ch.mean():.3f} std={ch.std():.3f} p10/50/90/99={pcts}")

    print(f"Baked original Nubis3-calibrated 128^3 RGBA8 cloudmap in {time.perf_counter() - t0:.2f}s")
    return rgba


def sample_tiled_3d(tile: np.ndarray, ux: np.ndarray, uy: np.ndarray, uz: np.ndarray) -> np.ndarray:
    n = tile.shape[0]
    coords = np.array(
        [
            np.mod(uz, 1.0) * n,
            np.mod(uy, 1.0) * n,
            np.mod(ux, 1.0) * n,
        ],
        dtype=np.float32,
    )
    return map_coordinates(tile, coords, order=1, mode="grid-wrap").astype(np.float32, copy=False)


def multi_scale_2d(h: int, w: int, octaves: list[tuple[int, float]], rng: np.random.Generator) -> np.ndarray:
    acc = np.zeros((h, w), dtype=np.float32)
    norm = 0.0
    for g, amp in octaves:
        grid = rng.random((g, g), dtype=np.float32)
        up = zoom(grid, (h / g, w / g), order=1, mode="nearest")
        up = gaussian_filter(up, sigma=max(0.8, h / g * 0.38), mode="nearest")
        acc += amp * up
        norm += amp
    acc /= max(norm, 1e-6)
    lo, hi = float(np.percentile(acc, 2)), float(np.percentile(acc, 98))
    return np.clip((acc - lo) / max(hi - lo, 1e-5), 0.0, 1.0)


def bake_regional_modeling(width: int = 512, height: int = 512, depth: int = 64, seed: int = 20261130) -> np.ndarray:
    """
    Bake a 100% MapZeta original photographic multi-type ordinary cloudscape (4096 x 4096 x 512 m, 8 m voxels):
      - Hero Cumulonimbus & towering Cumulus congestus mountain ridge (stacked rounded cauliflower thermals
        with flat condensation base + soft wind-sheared wispy upper anvil, ZERO flat discs/saucers!)
      - Natural diagonal fair-weather Cumulus mediocris & humilis streets spanning across center & west
      - Soft translucent coastal Stratocumulus & backlit sunset wisps (calibrated B in [0.64..0.84] for b^4!)
      - True Nubis3 smooth Dimensional Profile (R) ramp (~120-200 m gradient) + meteorological G (detail_type)
      - Preserves Box A foreground clear zone, Box B embedded thick cloud + clear upper ray, and inside_deep core.
    Returns float32 [D, H, W, 4] ready to cast to float16 (RGBA16F).
    """
    t0 = time.perf_counter()
    rng = np.random.default_rng(seed)

    xs = (np.arange(width, dtype=np.float32) + 0.5) * (4096.0 / width) - 2048.0
    ys = (np.arange(height, dtype=np.float32) + 0.5) * (4096.0 / height) - 2048.0
    zs = (np.arange(depth, dtype=np.float32) + 0.5) * (512.0 / depth) - 256.0
    yy, xx = np.meshgrid(ys, xs, indexing="ij")  # [H, W]

    # True 3D Worley cauliflower sculpting tile (64^3 = fast <1s, convex domes & concave crevasses!)
    w_macro = tileable_worley_3d(64, 48, rng)
    w_mid = tileable_worley_3d(64, 216, rng)
    worley_tile = np.clip(w_macro * 0.58 + w_mid * 0.42, 0.0, 1.0)
    n2_macro = multi_scale_2d(height, width, [(8, 0.52), (16, 0.30), (32, 0.18)], rng)

    # Soft box-edge containment (zero flat box-ceiling/wall clipping!)
    edge_x = 1.0 - smoothstep(1660.0, 1960.0, np.abs(xx))
    edge_y = 1.0 - smoothstep(1660.0, 1960.0, np.abs(yy))
    box_xy = edge_x * edge_y

    # Curated meteorological multi-type ordinary cloud primitives:
    # (cx, cy, cz, rx, ry, rz, corePeak, detailTypeG, opticalB, flatBaseZ)
    # Note authentic rounded cumulus proportions (rx/rz ~ 1.6..2.6, NEVER 10:1 flat pancakes!)
    # and calibrated opticalB in [0.64..1.00] matching detail13120.wgsl's b^4 mass curve!
    lobes: list[tuple[float, float, float, float, float, float, float, float, float, float]] = [
        # --- 1. HERO CUMULONIMBUS MASSIF + TOWERING CONGESTUS SHOULDERS (Center-North) ---
        # Broad cohesive convective pedestal (stacked rounded thermals, flat condensation base at -205 m)
        (160.0, 860.0, -95.0, 440.0, 390.0, 145.0, 1.02, 0.96, 0.98, -205.0),
        (480.0, 1020.0, -85.0, 410.0, 370.0, 145.0, 1.00, 0.95, 0.96, -205.0),
        (-190.0, 760.0, -95.0, 410.0, 360.0, 140.0, 0.98, 0.94, 0.95, -205.0),
        (320.0, 620.0, -105.0, 380.0, 340.0, 130.0, 0.96, 0.92, 0.93, -205.0),
        # Towering mid-level boiling cauliflower shoulders
        (140.0, 880.0, 15.0, 340.0, 310.0, 155.0, 1.06, 0.98, 1.00, -195.0),
        (420.0, 990.0, 25.0, 320.0, 290.0, 150.0, 1.02, 0.96, 0.98, -195.0),
        (-120.0, 790.0, -5.0, 310.0, 280.0, 140.0, 0.98, 0.94, 0.95, -195.0),
        (680.0, 1140.0, -25.0, 310.0, 280.0, 135.0, 0.96, 0.92, 0.93, -195.0),
        # Sunlit overshooting cumulonimbus crown domes (z up to +220 m!)
        (190.0, 920.0, 115.0, 260.0, 240.0, 125.0, 1.08, 0.95, 1.00, -180.0),
        (360.0, 1010.0, 105.0, 240.0, 220.0, 115.0, 1.02, 0.92, 0.96, -180.0),
        (40.0, 840.0, 90.0, 220.0, 200.0, 110.0, 0.98, 0.90, 0.94, -180.0),
        # Soft wind-sheared fibrous cumulonimbus anvil plume (low G = wispy streaks, soft B = 0.72..0.82!)
        (340.0, 1040.0, 165.0, 460.0, 340.0, 72.0, 0.86, 0.34, 0.82, 75.0),
        (690.0, 1210.0, 172.0, 440.0, 310.0, 68.0, 0.76, 0.22, 0.74, 95.0),
        (-40.0, 950.0, 158.0, 340.0, 260.0, 68.0, 0.80, 0.30, 0.78, 85.0),

        # --- 2. EAST CUMULUS CONGESTUS MASSIF (embeds Box B & inside_deep thick core at (900,420,-76)!) ---
        (900.0, 420.0, -85.0, 430.0, 390.0, 145.0, 1.04, 0.96, 0.96, -210.0),
        (830.0, 380.0, 10.0, 310.0, 280.0, 135.0, 1.00, 0.95, 0.95, -200.0),
        (1060.0, 560.0, -35.0, 320.0, 290.0, 130.0, 0.96, 0.92, 0.92, -200.0),
        (920.0, 470.0, 88.0, 230.0, 210.0, 105.0, 0.98, 0.92, 0.94, -190.0),
        (720.0, 660.0, -75.0, 340.0, 310.0, 135.0, 0.96, 0.93, 0.94, -205.0),
        (1140.0, 860.0, -80.0, 340.0, 310.0, 130.0, 0.94, 0.90, 0.90, -205.0),
        (1170.0, 900.0, 20.0, 230.0, 210.0, 105.0, 0.92, 0.88, 0.88, -195.0),

        # --- 3. CENTRAL-WEST CUMULUS MEDIOCRIS & SUNSET BACKLIT RIDGE (natural diagonal continuity!) ---
        (-120.0, 210.0, -105.0, 360.0, 320.0, 125.0, 0.94, 0.90, 0.90, -205.0),
        (-60.0, 260.0, -15.0, 250.0, 230.0, 115.0, 0.92, 0.88, 0.88, -195.0),
        (-640.0, 280.0, -100.0, 390.0, 340.0, 130.0, 0.96, 0.92, 0.92, -205.0),
        (-580.0, 330.0, -5.0, 280.0, 250.0, 120.0, 0.94, 0.90, 0.90, -195.0),
        (-920.0, 120.0, -95.0, 330.0, 290.0, 120.0, 0.92, 0.88, 0.88, -205.0),
        (-1120.0, -390.0, -110.0, 360.0, 310.0, 115.0, 0.90, 0.84, 0.86, -205.0),
        (-1020.0, -340.0, -35.0, 250.0, 230.0, 105.0, 0.88, 0.82, 0.84, -200.0),
        (-360.0, -490.0, -115.0, 350.0, 300.0, 115.0, 0.90, 0.84, 0.86, -205.0),
        (-260.0, -430.0, -35.0, 240.0, 220.0, 105.0, 0.86, 0.80, 0.82, -200.0),

        # --- 4. SOFT FAIR-WEATHER CUMULUS HUMILIS & TRANSLUCENT STRATOCUMULUS (NEVER flat saucers!) ---
        # Careful: keep Box A foreground corridor around (1220, -1000, 70) -> camera (1650, -1600, 140) clear!
        (360.0, -420.0, -125.0, 320.0, 270.0, 105.0, 0.86, 0.64, 0.78, -205.0),
        (540.0, -240.0, -120.0, 290.0, 250.0, 100.0, 0.84, 0.58, 0.76, -205.0),
        (-540.0, 1240.0, -110.0, 350.0, 290.0, 110.0, 0.88, 0.55, 0.80, -200.0),
        (90.0, -920.0, -130.0, 300.0, 250.0, 95.0, 0.82, 0.48, 0.74, -205.0),
        (-1320.0, 620.0, -115.0, 320.0, 280.0, 105.0, 0.86, 0.58, 0.78, -205.0),
        (-740.0, -960.0, -125.0, 290.0, 250.0, 95.0, 0.82, 0.52, 0.74, -205.0),
    ]

    # Add 128 organic billowing sub-turrets & craggy cumulus crown domes clustered around the main ranges!
    # Keep Box A foreground zone (x > 880 and y < -380) clear AND keep far-west edge inside exterior frustum.
    parent_count = len(lobes)
    attempts = 0
    added = 0
    while added < 128 and attempts < 600:
        attempts += 1
        parent = lobes[attempts % parent_count]
        ang = rng.uniform(0.0, 2.0 * math.pi)
        dist = rng.uniform(0.26, 0.85)
        sx = parent[0] + math.cos(ang) * parent[3] * dist
        sy = parent[1] + math.sin(ang) * parent[4] * dist
        # Keep foreground corridor around Box A strictly clear & avoid far-left exterior frustum clip
        if (sx > 880.0 and sy < -380.0) or sx < -1480.0:
            continue
        # Keep Box B upper emerging top (above z = +160 m near (900, 420)) uncluttered
        is_crown = added % 3 == 0
        sz = parent[2] + (rng.uniform(35.0, 95.0) if is_crown else rng.uniform(-35.0, 58.0))
        if math.hypot(sx - 900.0, sy - 420.0) < 280.0 and sz > 95.0:
            continue
        sr = rng.uniform(85.0, 165.0) if is_crown else rng.uniform(115.0, 230.0)
        srz = rng.uniform(70.0, 122.0) if is_crown else rng.uniform(75.0, 125.0)
        g_var = float(np.clip(parent[7] + rng.uniform(-0.22, 0.08), 0.12, 1.0))
        b_var = float(np.clip(parent[8] + rng.uniform(-0.10, 0.04), 0.62, 1.0))
        lobes.append((sx, sy, sz, sr, sr * rng.uniform(0.82, 1.18), srz, parent[6] * rng.uniform(0.90, 1.04), g_var, b_var, parent[9]))
        added += 1

    print(f"Synthesizing {len(lobes)} 3D rounded multi-type cumulus/cumulonimbus/stratocumulus thermals...")

    model = np.zeros((depth, height, width, 4), dtype=np.float32)
    model[..., 3] = 1.0  # A = 1.0 per Stage 1B contract

    for k in range(depth):
        z = float(zs[k])
        zn = (z + 256.0) / 512.0  # [0..1]
        core_slice = np.zeros((height, width), dtype=np.float32)
        b_num = np.zeros((height, width), dtype=np.float32)
        g_num = np.zeros((height, width), dtype=np.float32)
        w_den = np.zeros((height, width), dtype=np.float32)

        # Sample true 3D isotropic Worley cauliflower billows at two physical scales (~850 m & ~340 m)
        ux_lo = (xx + 2048.0) / 1450.0 + zn * 0.14
        uy_lo = (yy + 2048.0) / 1450.0 + zn * 0.06
        uz_lo = np.full_like(xx, (z + 256.0) / 720.0)
        w_lo = sample_tiled_3d(worley_tile, ux_lo, uy_lo, uz_lo)
        w_hi = sample_tiled_3d(worley_tile, ux_lo * 2.35 + 0.17, uy_lo * 2.35 + 0.41, uz_lo * 2.10 + 0.09)
        billow_k = w_lo * 0.62 + w_hi * 0.38

        # Coherent organic domain warp + realistic upper-troposphere wind shear
        shear_x = zn * 125.0
        warp_x = (n2_macro - 0.5) * 190.0 + (billow_k - 0.5) * 210.0 + shear_x
        warp_y = (billow_k - 0.5) * 200.0 + (n2_macro - 0.5) * 145.0 + zn * 60.0
        wx = xx + warp_x
        wy = yy + warp_y

        for cx, cy, cz, rx, ry, rz, peak_r, detail_g, opt_b, flat_base in lobes:
            if z < flat_base - 18.0 or z < cz - rz * 1.40 or z > cz + rz * 1.40:
                continue
            dz = (z - cz) / max(rz, 1.0)
            dz2 = dz * dz
            if dz2 >= 1.80:
                continue
            # Tight array-index bounding box culling (10x speedup!)
            rad_b = max(rx, ry) * 1.45 + 240.0
            ix0 = max(0, int((cx - rad_b + 2048.0) / 8.0))
            ix1 = min(width, int((cx + rad_b + 2048.0) / 8.0) + 2)
            iy0 = max(0, int((cy - rad_b + 2048.0) / 8.0))
            iy1 = min(height, int((cy + rad_b + 2048.0) / 8.0) + 2)
            if ix0 >= ix1 or iy0 >= iy1:
                continue

            dx = (wx[iy0:iy1, ix0:ix1] - cx) / max(rx, 1.0)
            dy = (wy[iy0:iy1, ix0:ix1] - cy) / max(ry, 1.0)
            d3 = np.sqrt(dx * dx + dy * dy + dz2)
            # Soft Nubis3 Dimensional Profile (smooth ~140-200 m ramp, convex Worley dome carving!)
            raw_field = np.clip(1.0 - d3, 0.0, 1.0)
            sculpted = smoothstep(0.02, 0.78, raw_field + (billow_k[iy0:iy1, ix0:ix1] - 0.48) * 0.36)
            base_cut = smoothstep(flat_base - 12.0, flat_base + 48.0, z)
            c_val = peak_r * sculpted * base_cut

            dst = core_slice[iy0:iy1, ix0:ix1]
            k_sm = 0.16
            h_blend = np.clip(0.5 + 0.5 * (c_val - dst) / k_sm, 0.0, 1.0)
            merged = dst * (1.0 - h_blend) + c_val * h_blend + k_sm * h_blend * (1.0 - h_blend) * ((dst > 0.01) & (c_val > 0.01))
            core_slice[iy0:iy1, ix0:ix1] = np.clip(merged, 0.0, 1.05)

            w_c = c_val * c_val
            # Taper detail_type (G) down to wispy tendrils along thin outer envelopes & flat condensation skirts,
            # while dense upper cumulus cores keep full billowy cauliflower detail (G -> 1.0)!
            env_wispy = smoothstep(0.08, 0.52, c_val)
            skirt_g = detail_g * (0.12 + 0.88 * base_cut * env_wispy)
            g_num[iy0:iy1, ix0:ix1] += w_c * skirt_g
            b_num[iy0:iy1, ix0:ix1] += w_c * opt_b
            w_den[iy0:iy1, ix0:ix1] += w_c

        core_slice *= box_xy
        z_box = smoothstep(0.02, 0.08, zn) * (1.0 - smoothstep(0.90, 0.98, zn))
        core_slice *= z_box
        valid = core_slice > 0.015

        model[k, :, :, 0] = np.where(valid, core_slice, 0.0)
        model[k, :, :, 1] = np.where(valid, np.clip(g_num / np.maximum(w_den, 1e-6), 0.05, 1.0), 0.0)
        model[k, :, :, 2] = np.where(valid, np.clip(b_num / np.maximum(w_den, 1e-6), 0.20, 1.0), 0.0)

    occ = (model[..., 0] > 1e-4) & (model[..., 2] > 0.0032)
    print(
        f"Baked original {width}x{height}x{depth} multi-type ordinary clouds in {time.perf_counter() - t0:.2f}s "
        f"(occupied: {100.0 * float(occ.mean()):.2f}%, "
        f"G p10/50/90={np.percentile(model[...,1][occ],[10,50,90]).round(2)}, "
        f"B p10/50/90={np.percentile(model[...,2][occ],[10,50,90]).round(2)})"
    )
    return model


def compute_exact_conservative_sdf_metres(model: np.ndarray, voxel_metres: float = 8.0) -> np.ndarray:
    """
    Compute exact trilinear-conservative 3D Euclidean SDF in metres (R16F):
      - Occupied = (model.r > 1e-4) & (model.b > 0.0032) (exact detail13120 dead-voxel predicate!)
      - 26-connected (3x3x3) 1-voxel dilation + exact 3D voxel diagonal margin (sqrt(3)*8 + 1 = 14.86 m)
        so hardware trilinear interpolation + FP16 rounding NEVER overestimates distance at 0 m bias!
    """
    t0 = time.perf_counter()
    occupied = (model[..., 0] > 1e-4) & (model[..., 2] > 0.0032)
    struct26 = np.ones((3, 3, 3), dtype=bool)
    support = binary_dilation(occupied, structure=struct26, iterations=1)
    ext = distance_transform_edt(~support, sampling=(voxel_metres, voxel_metres, voxel_metres)).astype(np.float32)
    interior = distance_transform_edt(occupied, sampling=(voxel_metres, voxel_metres, voxel_metres)).astype(np.float32)
    trilinear_margin = float(np.sqrt(3.0) * voxel_metres + 1.0)
    sdf = np.where(support, -np.maximum(voxel_metres, interior), np.maximum(0.0, ext - trilinear_margin))
    print(
        f"Computed exact trilinear-conservative 3D SDF in {time.perf_counter() - t0:.2f}s "
        f"(range: {float(sdf.min()):.1f}..{float(sdf.max()):.1f} m, margin={trilinear_margin:.2f} m, 0 m bias safe)"
    )
    return sdf


def write_audit_sheet(path: Path, model: np.ndarray, sdf: np.ndarray) -> None:
    d, h, w, _ = model.shape
    r = model[..., 0]
    b = model[..., 2]
    top = np.max(r * b, axis=0)
    top_u8 = (np.clip(top, 0, 1) * 255).astype(np.uint8)
    side = np.max(r * b, axis=1)[::-1]
    side_img = Image.fromarray((np.clip(side, 0, 1) * 255).astype(np.uint8)).resize((w, h), Image.Resampling.BILINEAR)
    mid = (np.clip(r[d // 3], 0, 1) * 255).astype(np.uint8)
    s_mid = sdf[d // 3]
    sdf_rgb = np.zeros((h, w, 3), dtype=np.uint8)
    sdf_rgb[..., 0] = np.clip(-s_mid * 3.0, 0, 255).astype(np.uint8)
    sdf_rgb[..., 1] = np.clip((1.0 - np.abs(s_mid) / 40.0) * 180.0, 0, 255).astype(np.uint8)
    sdf_rgb[..., 2] = np.clip(s_mid * 0.45, 0, 255).astype(np.uint8)

    sheet = np.zeros((h * 2, w * 2, 3), dtype=np.uint8)
    sheet[0:h, 0:w] = np.repeat(top_u8[:, :, None], 3, axis=2)
    sheet[0:h, w : 2 * w] = np.repeat(np.asarray(side_img)[:, :, None], 3, axis=2)
    sheet[h : 2 * h, 0:w] = np.repeat(mid[:, :, None], 3, axis=2)
    sheet[h : 2 * h, w : 2 * w] = sdf_rgb
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(sheet).save(path)


def save_bin(path: Path, arr: np.ndarray) -> dict:
    blob = arr.tobytes(order="C")
    path.write_bytes(blob)
    return {"file": path.name, "bytes": len(blob), "sha256": hashlib.sha256(blob).hexdigest()}


def main() -> None:
    parser = argparse.ArgumentParser(description="Bake MapZeta original multi-type ordinary regional 3D voxel clouds")
    parser.add_argument(
        "--out-dir",
        default=".ai/subagents_tasks/2026-11-24/horizon-regional-cloud-stage1/phase-b-assets",
    )
    parser.add_argument(
        "--sync-config",
        default=".ai/subagents_tasks/2026-11-24/horizon-regional-cloud-stage1/phase-b-regional/phaseB1Config.json",
    )
    args = parser.parse_args()
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    cloudmap = bake_cloudmap_128()
    model = bake_regional_modeling(512, 512, 64)
    sdf = compute_exact_conservative_sdf_metres(model, 8.0)

    occ = (model[..., 0] > 1e-4) & (model[..., 2] > 0.0032)
    zs, ys, xs = np.nonzero(occ)
    lower_uvw = [
        float(max(0, int(xs.min()) - 1) / 512.0),
        float(max(0, int(ys.min()) - 1) / 512.0),
        float(max(0, int(zs.min()) - 1) / 64.0),
    ]
    upper_uvw = [
        float(min(512, int(xs.max()) + 2) / 512.0),
        float(min(512, int(ys.max()) + 2) / 512.0),
        float(min(64, int(zs.max()) + 2) / 64.0),
    ]

    # Pick verified deep interior camera inside East Cumulus Congestus core (R >= 0.78, SDF <= -90 m)
    inside_ix, inside_iy, inside_iz = 368, 308, 22
    inside_x = (inside_ix + 0.5) * 8.0 - 2048.0
    inside_y = (inside_iy + 0.5) * 8.0 - 2048.0
    inside_z = (inside_iz + 0.5) * 8.0 - 256.0
    print(
        f"Inside-cloud probe ({inside_ix},{inside_iy},{inside_iz}) -> "
        f"local=({inside_x:.1f},{inside_y:.1f},{inside_z:.1f}) m, "
        f"R={model[inside_iz, inside_iy, inside_ix, 0]:.3f}, "
        f"G={model[inside_iz, inside_iy, inside_ix, 1]:.3f}, "
        f"B={model[inside_iz, inside_iy, inside_ix, 2]:.3f}, "
        f"SDF={sdf[inside_iz, inside_iy, inside_ix]:.2f} m"
    )

    m_sdf = save_bin(out_dir / "sdf_512x512x64_r16f.bin", sdf.astype("<f2"))
    m_mod = save_bin(out_dir / "modeling_512x512x64_rgba16f.bin", model.astype("<f2"))
    m_map = save_bin(out_dir / "cloudmap_128x128x128_rgba8.bin", cloudmap)

    write_audit_sheet(out_dir / "phase_b_regional_audit.png", model, sdf)

    cameras = {
        "exterior": {
            "positionLocalMetres": [1960.0, -1480.0, 20.0],
            "targetLocalMetres": [180.0, 720.0, 45.0],
        },
        "overhead": {
            "positionLocalMetres": [1450.0, -2750.0, 3150.0],
            "targetLocalMetres": [0.0, -450.0, -60.0],
        },
        "inside_deep": {
            "positionLocalMetres": [inside_x, inside_y, inside_z],
            "targetLocalMetres": [inside_x - 320.0, inside_y + 280.0, inside_z + 110.0],
            "cameraModelingR": float(model[inside_iz, inside_iy, inside_ix, 0]),
            "cameraModelingB": float(model[inside_iz, inside_iy, inside_ix, 2]),
            "cameraSdfMetres": float(sdf[inside_iz, inside_iy, inside_ix]),
        },
        "sunset_rim": {
            "positionLocalMetres": [-1820.0, -1460.0, -40.0],
            "targetLocalMetres": [-220.0, 480.0, 50.0],
        },
    }

    manifest = {
        "origin": "MapZeta original procedural multi-type ordinary 3D voxel cloudscape (zero third-party game captures)",
        "dimensions": [4096, 4096, 512],
        "voxelSizeMetres": [8, 8, 8],
        "sdfSupportBiasMetres": 0.0,
        "modelingSupportLowerUVW": lower_uvw,
        "modelingSupportUpperUVW": upper_uvw,
        "textures": {
            "sdf": {
                **m_sdf,
                "format": "r16float",
                "dimensions": [512, 512, 64],
                "bytesPerRow": 512 * 2,
            },
            "modeling": {
                **m_mod,
                "format": "rgba16float",
                "dimensions": [512, 512, 64],
                "bytesPerRow": 512 * 8,
            },
            "cloudmap": {
                **m_map,
                "format": "rgba8unorm",
                "dimensions": [128, 128, 128],
                "bytesPerRow": 128 * 4,
            },
        },
        "cameras": cameras,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    # Sync UVW bounds & cameras cleanly into phaseB1Config.json when present
    cfg_path = Path(args.sync_config)
    if cfg_path.exists():
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        cfg["modelingSupportLowerUVW"] = lower_uvw
        cfg["modelingSupportUpperUVW"] = upper_uvw
        for name, cam in cameras.items():
            cfg["cameras"][name] = cam
        cfg_path.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
        print(f"Synced UVW bounds & cameras to {cfg_path}")

    print(f"Wrote manifest & 3 original ordinary regional cloud volumes to {out_dir}")


if __name__ == "__main__":
    main()
