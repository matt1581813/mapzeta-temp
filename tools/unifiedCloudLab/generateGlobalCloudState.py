"""Generate 4096x2048 RGBA8 stratified global cloud state maps for MapZeta UnifiedCloud Phase B.

Channel contract (2:1 equirectangular, north pole at v=0, lon in [-180, +180), straight non-premultiplied RGBA8):
  R: clCov     [0, 1] - Low boundary-layer cloud coverage (stratocumulus, trade cumulus, frontal base; ~1.8-2.0 km)
  G: cmCov     [0, 1] - Mid-level stratified cloud coverage (altostratus, altocumulus shields; ~5.0 km)
  B: chCov     [0, 1] - High-level ice cloud coverage (cirrus streaks, cirrostratus, anvil outflow; ~8.8-9.2 km)
  A: convIndex [0, 1] - Convective vs. stratiform regime index (0 = stable marine stratocumulus, 0.5 = baroclinic
                        frontal mix, 1 = deep ITCZ / convective storm cores)

Modes:
  - nasa: Physically inspired multi-scale & zonal-circulation decomposition of NASA Visible Earth Blue Marble
          4K grayscale cloud mask (public domain; NASA Visible Earth credit retained).
  - procedural: Synthesized spherical general circulation + ITCZ convective clusters + subtropical eastern-ocean
                marine stratocumulus decks + baroclinic comma cyclones with hemisphere-correct Coriolis spiral
                handedness, warm-front shields, trailing cold fronts, and post-frontal cellular cumulus.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import time
from typing import Any
import numpy as np
from PIL import Image, ImageDraw, ImageFont

SCHEMA_VERSION = 'mapzeta.globalWeatherState.v1'


def smoothstep(edge0: float, edge1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def box_blur_x_wrap(arr: np.ndarray, radius: int) -> np.ndarray:
    if radius <= 0:
        return arr
    k = 2 * radius + 1
    padded = np.concatenate([arr[:, -radius:], arr, arr[:, :radius]], axis=1)
    cs = np.empty((padded.shape[0], padded.shape[1] + 1), dtype=np.float32)
    cs[:, 0] = 0.0
    np.cumsum(padded, axis=1, out=cs[:, 1:])
    return (cs[:, k:] - cs[:, :-k]) * (1.0 / k)


def box_blur_y_edge(arr: np.ndarray, radius: int) -> np.ndarray:
    if radius <= 0:
        return arr
    k = 2 * radius + 1
    padded = np.pad(arr, ((radius, radius), (0, 0)), mode='edge')
    cs = np.empty((padded.shape[0] + 1, padded.shape[1]), dtype=np.float32)
    cs[0, :] = 0.0
    np.cumsum(padded, axis=0, out=cs[1:, :])
    return (cs[k:, :] - cs[:-k, :]) * (1.0 / k)


def approx_gauss_equirect(arr: np.ndarray, sigma: float, passes: int = 3) -> np.ndarray:
    radius = max(1, int(round(np.sqrt((12.0 * sigma * sigma) / passes + 1.0) * 0.5 - 0.5)))
    out = arr.astype(np.float32, copy=True)
    for _ in range(passes):
        out = box_blur_x_wrap(out, radius)
        out = box_blur_y_edge(out, radius)
    return out


def advect_zonal(field: np.ndarray, shift_px_per_row: np.ndarray) -> np.ndarray:
    """Sub-pixel wrap-periodic longitudinal shift representing upper-tropospheric thermal-wind anvil outflow."""
    h, w = field.shape
    out = np.empty_like(field)
    base_x = np.arange(w, dtype=np.int32)
    for y in range(h):
        s = float(shift_px_per_row[y])
        si = int(np.floor(s))
        sf = s - si
        x0 = (base_x - si) % w
        x1 = (x0 - 1) % w
        out[y] = field[y, x0] * (1.0 - sf) + field[y, x1] * sf
    return out


def _bilinear_sample_equirect(arr: np.ndarray, lon_rad: np.ndarray, lat_rad: np.ndarray) -> np.ndarray:
    h, w = arr.shape
    u = ((lon_rad / (2.0 * np.pi)) + 0.5) % 1.0
    v = np.clip(0.5 - lat_rad / np.pi, 0.0, 1.0)
    fx = u * w - 0.5
    fy = np.clip(v * h - 0.5, 0.0, h - 1.0001)
    x0 = np.floor(fx).astype(np.int32)
    y0 = np.floor(fy).astype(np.int32)
    tx = (fx - x0).astype(np.float32)
    ty = (fy - y0).astype(np.float32)
    x0m = x0 % w
    x1m = (x0 + 1) % w
    y1 = np.minimum(y0 + 1, h - 1)
    c00 = arr[y0, x0m]
    c10 = arr[y0, x1m]
    c01 = arr[y1, x0m]
    c11 = arr[y1, x1m]
    return (c00 * (1.0 - tx) + c10 * tx) * (1.0 - ty) + (c01 * (1.0 - tx) + c11 * tx) * ty


def _bilinear_sample_plane(img: np.ndarray, px: np.ndarray, py: np.ndarray) -> np.ndarray:
    n = img.shape[0]
    fx = np.clip(px, 0.0, n - 1.0001)
    fy = np.clip(py, 0.0, n - 1.0001)
    x0 = np.floor(fx).astype(np.int32)
    y0 = np.floor(fy).astype(np.int32)
    tx = (fx - x0).astype(np.float32)
    ty = (fy - y0).astype(np.float32)
    return (
        (img[y0, x0] * (1.0 - tx) + img[y0, x0 + 1] * tx) * (1.0 - ty)
        + (img[y0 + 1, x0] * (1.0 - tx) + img[y0 + 1, x0 + 1] * tx) * ty
    )


def repair_south_pole_pinch(sat: np.ndarray) -> np.ndarray:
    """Replace the localized radial pinch right at the South Pole (< -84 deg) via seam-matched orthographic cloning.

    Leaves the North Pole untouched because the NASA Blue Marble source mask is already crisp and pinch-free to 90 deg N.
    """
    h, w = sat.shape
    max_angle_deg = 28.0
    r_max = float(np.sin(np.deg2rad(max_angle_deg)))
    n = 768
    lin = np.linspace(-r_max, r_max, n, dtype=np.float32)
    yy, xx = np.meshgrid(lin, lin, indexing='ij')
    rr = np.sqrt(xx * xx + yy * yy)
    lat = -np.arccos(np.clip(rr, 0.0, 0.9999))
    lon = np.arctan2(yy, xx)
    plane = _bilinear_sample_equirect(sat, lon, lat)

    # Search nearby pinch-free Antarctic regions for the shifted/rotated exemplar with lowest seam collar error.
    ds = 4
    small = plane[::ds, ::ds]
    sn = small.shape[0]
    slin = np.linspace(-r_max, r_max, sn, dtype=np.float32)
    syy, sxx = np.meshgrid(slin, slin, indexing='ij')
    srr = np.sqrt(sxx * sxx + syy * syy)
    r_pinch = float(np.sin(np.deg2rad(6.8)))
    r_outer = float(np.sin(np.deg2rad(10.2)))
    collar = (srr >= r_pinch) & (srr <= r_outer)
    cy, cx = np.nonzero(collar)
    target_vals = small[cy, cx]

    best_err = float('inf')
    best_cfg: tuple[int, int, int] | None = None
    min_shift_px = int((r_pinch * 2.05) / (2.0 * r_max) * sn)
    max_shift_px = int((r_max - r_outer - 0.01) / (2.0 * r_max) * sn)
    for rot_k in range(4):
        cand = np.rot90(small, rot_k)
        for dy in range(-max_shift_px, max_shift_px + 1, 2):
            for dx in range(-max_shift_px, max_shift_px + 1, 2):
                dist2 = dx * dx + dy * dy
                if dist2 < min_shift_px * min_shift_px or dist2 > max_shift_px * max_shift_px:
                    continue
                sy = cy + dy
                sx = cx + dx
                if sy.min() < 0 or sy.max() >= sn or sx.min() < 0 or sx.max() >= sn:
                    continue
                diff = cand[sy, sx] - target_vals
                err = float(np.mean(diff * diff))
                if err < best_err:
                    best_err = err
                    best_cfg = (rot_k, dx * ds, dy * ds)

    if best_cfg is None:
        raise RuntimeError(f'South-pole seam search window empty: min={min_shift_px}, max={max_shift_px}')
    rot_k, dx_px, dy_px = best_cfg
    src_plane = np.rot90(plane, rot_k)
    gy, gx = np.mgrid[0:n, 0:n].astype(np.float32)
    donor = _bilinear_sample_plane(src_plane, gx + dx_px, gy + dy_px)

    # Organic non-circular feather mask driven by low-frequency trigonometric warp on the orthographic plane.
    ang = np.arctan2(yy, xx)
    warp = (
        0.013 * np.sin(ang * 3.0 + 0.7)
        + 0.009 * np.cos(ang * 5.0 - 1.2)
        + 0.006 * np.sin((xx * 18.0 - yy * 14.0))
    ).astype(np.float32)
    blend = 1.0 - smoothstep(r_pinch * 0.78, r_outer, rr + warp)
    repaired = plane * (1.0 - blend) + donor * blend

    out = sat.copy()
    row_start = int(np.floor((0.5 + 78.5 / 180.0) * h))
    lat_rows = (0.5 - (np.arange(row_start, h, dtype=np.float32) + 0.5) / h) * np.pi
    lon_cols = ((np.arange(w, dtype=np.float32) + 0.5) / w - 0.5) * (2.0 * np.pi)
    r_eq = np.cos(lat_rows)[:, None]
    px = (r_eq * np.cos(lon_cols)[None, :] / r_max * 0.5 + 0.5) * (n - 1)
    py = (r_eq * np.sin(lon_cols)[None, :] / r_max * 0.5 + 0.5) * (n - 1)
    out[row_start:h, :] = _bilinear_sample_plane(repaired, px, py)
    return out


def decompose_nasa_mask(src_path: Path) -> tuple[np.ndarray, np.ndarray]:
    sat = np.asarray(Image.open(src_path).convert('L'), dtype=np.float32) * (1.0 / 255.0)
    h, w = sat.shape
    if w != h * 2:
        raise ValueError(f'Expected 2:1 equirectangular mask, got {w}x{h}')
    sat = repair_south_pole_pinch(sat)

    # Latitude coordinate per row: +90 deg at top, -90 deg at bottom.
    lat_deg = (0.5 - (np.arange(h, dtype=np.float32) + 0.5) / h) * 180.0
    abs_lat = np.abs(lat_deg)[:, None]

    # Zonal three-cell general-circulation priors.
    w_itcz = np.exp(-((abs_lat / 13.0) ** 2)).astype(np.float32)
    w_subtrop = np.exp(-(((abs_lat - 25.5) / 11.5) ** 2)).astype(np.float32)
    w_storm = np.exp(-(((abs_lat - 50.5) / 15.5) ** 2)).astype(np.float32)
    w_polar = smoothstep(64.0, 82.0, abs_lat).astype(np.float32)

    # Multi-scale spherical-wrap pyramid on perceptually lifted coverage so thin cirrus ribbons & frontal mid decks
    # utilize full 8-bit precision (the raw NASA Blue Marble mask is heavily skewed toward low values, mean ~0.155).
    s_fine = np.power(np.clip((sat - 0.012) / 0.88, 0.0, 1.0), 0.72).astype(np.float32)
    s_meso = approx_gauss_equirect(s_fine, sigma=3.8)
    s_broad = approx_gauss_equirect(s_fine, sigma=18.0)

    # Structure-tensor coherence identifies elongated jet-stream streaks & warm-front cirrus bands.
    gx = (np.roll(s_fine, -1, axis=1) - np.roll(s_fine, 1, axis=1)) * 0.5
    gy = np.zeros_like(s_fine)
    gy[1:-1, :] = (s_fine[2:, :] - s_fine[:-2, :]) * 0.5
    jxx = approx_gauss_equirect(gx * gx, sigma=5.5, passes=2)
    jyy = approx_gauss_equirect(gy * gy, sigma=5.5, passes=2)
    jxy = approx_gauss_equirect(gx * gy, sigma=5.5, passes=2)
    trace = jxx + jyy
    diff = jxx - jyy
    aniso = np.sqrt(diff * diff + 4.0 * jxy * jxy) / (trace + 0.0012)
    aniso = np.clip(aniso, 0.0, 1.0)

    peak = np.clip((s_fine - s_meso) * 2.8, 0.0, 1.0)
    bright_core = smoothstep(0.42, 0.84, s_meso)
    subtrop_cap = w_subtrop * (1.0 - bright_core * 0.82)

    # Upper-tropospheric anvil outflow shifted gently downstream; taper cleanly to zero near the poles to avoid swirl pinching.
    cos_lat = np.maximum(0.32, np.cos(np.deg2rad(np.abs(lat_deg))))
    pole_taper = smoothstep(86.0, 76.0, np.abs(lat_deg))
    zonal_shift_eq = (-6.0 * w_itcz[:, 0] + 8.5 * w_storm[:, 0] - 2.5 * w_polar[:, 0]) * pole_taper
    zonal_shift_px = np.clip(zonal_shift_eq / cos_lat, -18.0, 22.0)
    anvil_src = bright_core * s_meso * np.clip(1.0 * w_itcz + 0.95 * w_storm + 0.30 * w_polar, 0.0, 1.0)
    anvil_soft = approx_gauss_equirect(anvil_src, sigma=5.5, passes=2)
    ch_anvil = advect_zonal(anvil_soft, zonal_shift_px) * 1.08

    # High-level ice clouds (CH): elongated jet cirrus streaks + bright convective/frontal shields + downstream outflow.
    ch_lat_gain = np.clip(0.24 + 0.78 * w_itcz + 0.82 * w_storm + 0.24 * w_polar, 0.0, 1.05)
    ch_streak = s_fine * (0.20 + 0.92 * aniso) * ch_lat_gain * (1.0 - 0.84 * subtrop_cap)
    ch_shield = smoothstep(0.30, 0.80, s_meso) * (0.48 + 0.56 * s_fine) * ch_lat_gain * (1.0 - 0.82 * subtrop_cap)
    ch = np.clip(np.maximum(np.maximum(ch_streak, ch_shield), ch_anvil), 0.0, 1.0)
    ch *= smoothstep(0.025, 0.13, np.maximum(s_fine, ch_anvil * 0.95))

    # Mid-level clouds (CM): baroclinic warm-front decks & convective transition skirts beneath anvils.
    cm_env = smoothstep(0.10, 0.50, s_broad)
    cm_lat_gain = np.clip(0.26 + 0.88 * w_storm + 0.58 * w_itcz * (0.38 + 0.62 * bright_core) + 0.30 * w_polar, 0.0, 1.08)
    cm_base = smoothstep(0.16, 0.78, s_meso) * (0.50 + 0.54 * s_fine) * cm_env * cm_lat_gain * (1.0 - 0.86 * subtrop_cap)
    cm = np.clip(cm_base * smoothstep(0.03, 0.14, s_fine), 0.0, 1.0)

    # Low-level clouds (CL): dominates subtropical marine stratocumulus, cellular cold-air outbreaks, and polar decks;
    # suppressed beneath thin fibrous cirrus ribbons so translucent high cirrus float cleanly over dark ocean.
    thin_cirrus = (
        smoothstep(0.56, 0.14, s_meso)
        * smoothstep(0.26, 0.66, aniso)
        * np.clip(w_itcz + w_storm, 0.0, 1.0)
    )
    cl_base_share = np.clip(0.74 + 0.26 * w_subtrop + 0.16 * w_polar - 0.14 * w_itcz * (1.0 - bright_core), 0.50, 1.0)
    cl = np.clip(s_fine * cl_base_share * (1.0 - 0.84 * thin_cirrus) + bright_core * 0.18 * s_fine, 0.0, 1.0)
    cl *= smoothstep(0.02, 0.09, s_fine)

    # Conserve lifted column coverage on genuine thick decks without filling clear sky.
    recon = 1.0 - (1.0 - cl) * (1.0 - cm * 0.80) * (1.0 - ch * 0.66)
    deficit = np.clip(s_fine * 0.92 - recon, 0.0, 1.0) * smoothstep(0.06, 0.20, s_fine)
    mid_share = np.clip(0.54 * w_storm * (1.0 - subtrop_cap), 0.0, 0.58)
    cm = np.clip(cm + deficit * mid_share, 0.0, 1.0)
    cl = np.clip(cl + deficit * (1.0 - mid_share) * (1.0 - 0.68 * thin_cirrus), 0.0, 1.0)

    # Convective vs. stratiform regime index modulated by synoptic cloud envelope to avoid a ruler-straight equatorial band.
    s_syn = approx_gauss_equirect(s_broad, sigma=32.0, passes=2)
    itcz_mod = w_itcz * (0.48 + 0.95 * smoothstep(0.06, 0.42, s_syn))
    conv_raw = (
        0.28
        + 0.34 * itcz_mod
        + 0.42 * bright_core
        + 0.28 * peak * smoothstep(0.05, 0.30, s_fine)
        + 0.20 * w_storm * bright_core
        - 0.30 * subtrop_cap
        - 0.22 * w_polar
    )
    conv = np.clip(approx_gauss_equirect(np.clip(conv_raw, 0.0, 1.0), sigma=3.0, passes=2), 0.0, 1.0)

    rgba = np.stack([cl, cm, ch, conv], axis=-1)
    return s_fine, np.clip(np.rint(rgba * 255.0), 0.0, 255.0).astype(np.uint8)


def _hash3(ix: np.ndarray, iy: np.ndarray, iz: np.ndarray, seed: int) -> np.ndarray:
    h = (ix * 374761393 + iy * 668265263 + iz * 2147483647 + seed * 1274126177) & 0xFFFFFFFF
    h = ((h ^ (h >> 13)) * 1274126177) & 0xFFFFFFFF
    h = h ^ (h >> 16)
    return (h & 0xFFFFFF).astype(np.float32) * (1.0 / 16777216.0)


def value_noise_3d(x: np.ndarray, y: np.ndarray, z: np.ndarray, freq: float, seed: int) -> np.ndarray:
    """Seamless 3D spherical value noise (zero longitude seam, zero polar pinch)."""
    px = x * freq
    py = y * freq
    pz = z * freq
    ix = np.floor(px).astype(np.int64)
    iy = np.floor(py).astype(np.int64)
    iz = np.floor(pz).astype(np.int64)
    fx = (px - ix).astype(np.float32)
    fy = (py - iy).astype(np.float32)
    fz = (pz - iz).astype(np.float32)
    ux = fx * fx * (3.0 - 2.0 * fx)
    uy = fy * fy * (3.0 - 2.0 * fy)
    uz = fz * fz * (3.0 - 2.0 * fz)
    c000 = _hash3(ix, iy, iz, seed)
    c100 = _hash3(ix + 1, iy, iz, seed)
    c010 = _hash3(ix, iy + 1, iz, seed)
    c110 = _hash3(ix + 1, iy + 1, iz, seed)
    c001 = _hash3(ix, iy, iz + 1, seed)
    c101 = _hash3(ix + 1, iy, iz + 1, seed)
    c011 = _hash3(ix, iy + 1, iz + 1, seed)
    c111 = _hash3(ix + 1, iy + 1, iz + 1, seed)
    x00 = c000 + (c100 - c000) * ux
    x10 = c010 + (c110 - c010) * ux
    x01 = c001 + (c101 - c001) * ux
    x11 = c011 + (c111 - c011) * ux
    y0 = x00 + (x10 - x00) * uy
    y1 = x01 + (x11 - x01) * uy
    return y0 + (y1 - y0) * uz


def fbm_sphere(
    sx: np.ndarray, sy: np.ndarray, sz: np.ndarray, base_freq: float, octaves: int, seed: int, lac: float = 2.05
) -> np.ndarray:
    acc = np.zeros_like(sx, dtype=np.float32)
    amp = 0.5
    norm = 0.0
    freq = base_freq
    for o in range(octaves):
        acc += value_noise_3d(sx, sy, sz, freq, seed + o * 31) * amp
        norm += amp
        freq *= lac
        amp *= 0.52
    return acc * (1.0 / norm)


def synthesize_procedural_state(width: int = 4096, height: int = 2048, seed: int = 42) -> tuple[np.ndarray, np.ndarray]:
    """Synthesize a seamless 2:1 equirectangular 4K RGBA8 stratified global weather field on the unit sphere."""
    if width != height * 2:
        raise ValueError(f'Expected 2:1 output dimensions, got {width}x{height}')
    # Build macro/synoptic bands at half-res (2048x1024) for speed, then inject crisp full-res 4K spherical filament/cell detail.
    hm, wm = height // 2, width // 2
    lat = (0.5 - (np.arange(hm, dtype=np.float32) + 0.5) / hm) * np.pi
    lon = ((np.arange(wm, dtype=np.float32) + 0.5) / wm - 0.5) * (2.0 * np.pi)
    cos_l = np.cos(lat)[:, None]
    sin_l = np.sin(lat)[:, None]
    cos_o = np.cos(lon)[None, :]
    sin_o = np.sin(lon)[None, :]
    sx = (cos_l * cos_o).astype(np.float32)
    sy = (cos_l * sin_o).astype(np.float32)
    sz = np.broadcast_to(sin_l, (hm, wm)).astype(np.float32)
    lat_deg = np.rad2deg(lat)[:, None]

    # Broad diffeomorphic spherical warp for organic Rossby waves.
    wx = (fbm_sphere(sx + 1.3, sy - 0.7, sz + 0.4, 2.2, 3, seed + 3) - 0.5) * 0.28
    wy = (fbm_sphere(sx - 0.9, sy + 1.6, sz - 0.5, 2.2, 3, seed + 17) - 0.5) * 0.28
    wz = (fbm_sphere(sx + 0.5, sy + 0.8, sz - 1.4, 2.2, 3, seed + 29) - 0.5) * 0.22
    psx, psy, psz = sx + wx, sy + wy, sz + wz

    n_macro = fbm_sphere(psx, psy, psz, 3.4, 4, seed + 101)
    n_cell = fbm_sphere(sx, sy, sz, 11.5, 4, seed + 211)
    n_streak = fbm_sphere(psx * 0.72, psy * 0.72, psz * 2.35, 8.2, 4, seed + 307)

    # 1) Undulating equatorial ITCZ convective belt with westward upper-level cirrus anvil plumes.
    itcz_center = (5.5 * np.sin(lon + 0.4) + 3.8 * np.cos(2.0 * lon - 0.9) - 2.2 * np.sin(3.0 * lon + 1.7))[None, :]
    itcz_env = np.exp(-(((lat_deg - itcz_center) / 8.8) ** 2)).astype(np.float32)
    itcz_patch = smoothstep(0.42, 0.78, n_macro * 0.65 + n_cell * 0.35) * itcz_env
    itcz_core = smoothstep(0.32, 0.82, itcz_patch)
    itcz_anvil_src = approx_gauss_equirect(itcz_core, sigma=4.2, passes=2)
    itcz_anvil = advect_zonal(itcz_anvil_src, np.full(hm, -5.5, dtype=np.float32)) * (0.58 + 0.52 * n_streak)

    # 2) Subtropical eastern-ocean marine stratocumulus sheets (pure stable low deck, minimal CM/CH).
    sc_centers = [(-125.0, 24.0, 22.0, 10.5), (-88.0, -19.0, 24.0, 11.5), (4.0, -18.0, 20.0, 10.5), (102.0, -24.0, 21.0, 9.5), (-26.0, 23.0, 17.0, 8.5)]
    sc_mask = np.zeros((hm, wm), dtype=np.float32)
    lon_deg = np.rad2deg(lon)[None, :]
    for clon, clat, rx, ry in sc_centers:
        dlon = ((lon_deg - clon + 180.0) % 360.0) - 180.0
        d2 = (dlon / rx) ** 2 + ((lat_deg - clat) / ry) ** 2
        sc_mask = np.maximum(sc_mask, np.exp(-d2 * 1.15).astype(np.float32))
    sc_cl = np.clip(sc_mask * smoothstep(0.30, 0.68, n_macro * 0.58 + n_cell * 0.42) * 0.92, 0.0, 0.92)
    # Scattered trade-wind cumulus outside arid subtropical subsidence cores.
    trade_env = np.exp(-(((np.abs(lat_deg) - 18.0) / 8.5) ** 2)).astype(np.float32) * (1.0 - sc_mask * 0.7)
    trade_cl = smoothstep(0.56, 0.84, n_macro * 0.45 + n_cell * 0.55) * trade_env * 0.56

    # 3) Mid-latitude baroclinic storm tracks & hemisphere-accurate comma extratropical cyclones.
    storm_env = np.exp(-(((np.abs(lat_deg) - 51.0) / 14.0) ** 2)).astype(np.float32)
    storm_wave = smoothstep(0.42, 0.78, n_macro * 0.60 + n_streak * 0.40) * storm_env
    cl = np.clip(np.maximum(np.maximum(sc_cl, trade_cl), itcz_patch * 0.86) + storm_wave * 0.48 * n_cell, 0.0, 1.0)
    cm = np.clip(itcz_core * 0.72 + storm_wave * smoothstep(0.36, 0.74, n_macro) * 0.58, 0.0, 1.0)
    ch = np.clip(np.maximum(itcz_anvil * 0.96, storm_wave * smoothstep(0.38, 0.80, n_streak) * 0.72), 0.0, 1.0)
    conv_cyc = np.zeros((hm, wm), dtype=np.float32)

    cyclones = [
        # (lonDeg, latDeg, radiusDeg, aspectX, tiltRad, intensity, phaseRad, coldSpan) - staggered sizes & maturity
        (-148.0, 48.0, 21.0, 1.85, 0.28, 0.96, 0.2, 1.55),
        (-28.0, 56.0, 16.5, 1.55, 0.36, 0.84, 1.7, 1.25),
        (132.0, 42.0, 15.0, 2.25, 0.22, 0.68, 2.9, 1.80),
        (-106.0, -50.0, 24.0, 1.95, 0.30, 0.98, 0.7, 1.75),
        (18.0, -45.0, 18.0, 2.15, 0.25, 0.82, 2.4, 1.65),
        (114.0, -54.0, 20.5, 1.60, 0.34, 0.90, 4.1, 1.40),
    ]
    for clon, clat, rad_deg, aspect_x, tilt, inten, ph, cold_span in cyclones:
        hemi = 1.0 if clat >= 0.0 else -1.0
        raw_x = (((lon_deg - clon + 180.0) % 360.0) - 180.0) * np.cos(np.deg2rad(clat))
        raw_y = (lat_deg - clat) * hemi
        # Organic Rossby domain displacement prevents cloned oval cyclone stamps.
        dx_w = raw_x + (n_macro - 0.5) * rad_deg * 0.82
        dy_w = raw_y + (n_streak - 0.5) * rad_deg * 0.54
        ct, st_t = np.cos(tilt), np.sin(tilt)
        ux = (dx_w * ct + dy_w * st_t) / (rad_deg * aspect_x)
        uy = (-dx_w * st_t + dy_w * ct) / rad_deg
        r = np.sqrt(ux * ux + uy * uy)
        if float(r.min()) > 2.2:
            continue
        ang = np.arctan2(uy, ux) + ph
        # Sweeping asymmetric baroclinic comma ribbon (CCW in NH, CW in SH via mirrored poleward axis).
        spiral = np.cos(ang - 2.9 * np.log(r + 0.18) + (n_macro - 0.5) * 1.9)
        head_arc = smoothstep(0.05, 0.88, spiral) * np.exp(-((r - 0.36) / 0.44) ** 2) * smoothstep(0.04, 0.18, r)
        warm_shield = np.exp(-(((ux - 0.30) / 0.62) ** 2 + ((uy - 0.14) / 0.40) ** 2)) * smoothstep(0.30, 0.72, n_macro * 0.55 + n_streak * 0.45)
        front_y = -0.52 + 0.48 * ux - 0.16 * ux * ux
        cold_arc = (
            np.exp(-(((uy - front_y) / 0.15) ** 2))
            * smoothstep(-cold_span, -0.15, ux)
            * smoothstep(0.68, -0.05, ux)
            * smoothstep(0.28, 0.72, n_macro * 0.45 + n_streak * 0.55)
        )
        post_cold = np.exp(-(((ux + 0.66) / 0.68) ** 2 + ((uy + 0.32) / 0.44) ** 2))
        w_tex = 0.25 + 0.85 * n_streak
        c_tex = 0.22 + 0.88 * n_cell
        cl = np.clip(cl + inten * (head_arc * 0.68 * c_tex + warm_shield * 0.56 * w_tex + cold_arc * 0.88 * c_tex + post_cold * smoothstep(0.46, 0.80, n_cell) * 0.70), 0.0, 1.0)
        cm = np.clip(cm + inten * (head_arc * 0.84 * w_tex + warm_shield * 0.86 * w_tex + cold_arc * 0.80 * c_tex), 0.0, 1.0)
        ch = np.clip(ch + inten * (head_arc * 0.90 * w_tex + warm_shield * 0.82 * (0.35 + 0.70 * n_streak) + cold_arc * 0.76 * w_tex), 0.0, 1.0)
        conv_cyc = np.maximum(conv_cyc, inten * (cold_arc * 0.92 + head_arc * 0.45))

    # 4) Broken polar cyclonic boundary-layer decks (inherently seamless on unit sphere; never a flat solid cap).
    polar_env = smoothstep(64.0, 79.0, np.abs(lat_deg)).astype(np.float32)
    polar_cl = smoothstep(0.38, 0.76, n_macro * 0.55 + n_cell * 0.45) * polar_env * 0.72
    polar_ch = smoothstep(0.52, 0.84, n_streak) * polar_env * 0.34
    cl = np.clip(np.maximum(cl, polar_cl), 0.0, 1.0)
    ch = np.clip(np.maximum(ch, polar_ch), 0.0, 1.0)

    # Smooth regime index (0 = stable marine stratocumulus, 0.48 = baroclinic shield, 0.85+ = ITCZ / cold-front core).
    conv = np.clip(
        0.26
        + 0.46 * itcz_env * (0.55 + 0.65 * itcz_patch)
        + 0.38 * itcz_core
        + conv_cyc * 0.52
        + 0.14 * storm_wave
        - 0.28 * sc_mask
        - 0.16 * polar_env,
        0.0,
        1.0,
    )

    # Upsample cleanly with bicubic filtering to avoid bilinear diamond facets, then inject chunked full-res
    # rotated 3D spherical high-frequency cloud breakup, marine Sc cellular rifts, and cirrus filaments (zero polar seams).
    def up2x(a: np.ndarray) -> np.ndarray:
        return (
            np.asarray(
                Image.fromarray(np.clip(np.rint(a * 255.0), 0, 255).astype(np.uint8), mode='L').resize(
                    (width, height), Image.Resampling.BICUBIC
                ),
                dtype=np.float32,
            )
            * (1.0 / 255.0)
        )

    cl4, cm4, ch4, cv4 = up2x(cl), up2x(cm), up2x(ch), up2x(conv)
    sc4 = up2x(sc_mask)
    lat4 = (0.5 - (np.arange(height, dtype=np.float32) + 0.5) / height) * np.pi
    lon4 = ((np.arange(width, dtype=np.float32) + 0.5) / width - 0.5) * (2.0 * np.pi)
    cos_o4 = np.cos(lon4)[None, :].astype(np.float32)
    sin_o4 = np.sin(lon4)[None, :].astype(np.float32)

    # Exact orthonormal 3D rotations break axis-aligned value-noise lattice alignment at low-Earth orbit altitudes.
    chunk_rows = 256
    for y0 in range(0, height, chunk_rows):
        y1 = min(height, y0 + chunk_rows)
        c4 = np.cos(lat4[y0:y1])[:, None].astype(np.float32)
        s4 = np.sin(lat4[y0:y1])[:, None].astype(np.float32)
        sx = c4 * cos_o4
        sy = c4 * sin_o4
        sz = np.broadcast_to(s4, (y1 - y0, width))

        # Slight spherical domain micro-warp turns smooth synoptic borders into jagged frontal cloud bands.
        dw_x = (value_noise_3d(sx + 0.71, sy - 0.37, sz + 0.19, 26.0, seed + 457) - 0.5) * 0.022
        dw_y = (value_noise_3d(sx - 0.43, sy + 0.83, sz - 0.29, 26.0, seed + 479) - 0.5) * 0.022
        dw_z = (value_noise_3d(sx + 0.29, sy + 0.41, sz - 0.77, 26.0, seed + 491) - 0.5) * 0.018
        wx4 = sx + dw_x
        wy4 = sy + dw_y
        wz4 = sz + dw_z

        # Rotation A (Pythagorean orthonormal matrix) and Rotation B for crisp isotropic cloud clusters up to 4K Nyquist.
        ax = wx4 * 0.8 - wz4 * 0.6
        ay = wx4 * 0.36 + wy4 * 0.8 + wz4 * 0.48
        az = wx4 * 0.48 - wy4 * 0.6 + wz4 * 0.64

        bx = wx4 * 0.6 + wy4 * 0.8
        by = -wx4 * 0.64 + wy4 * 0.48 + wz4 * 0.6
        bz = wx4 * 0.48 - wy4 * 0.36 + wz4 * 0.8

        n32 = value_noise_3d(wx4, wy4, wz4, 34.0, seed + 509)
        n68 = value_noise_3d(ax, ay, az, 72.0, seed + 613)
        n142 = value_noise_3d(bx, by, bz, 146.0, seed + 677)
        billow_hi = 1.0 - np.abs(n68 * 2.0 - 1.0)
        hi_cluster = n32 * 0.44 + n68 * 0.28 + billow_hi * 0.14 + n142 * 0.14

        # Closed/open marine stratocumulus pocket rifts along stable subtropical decks (low convIndex).
        sc_raw = value_noise_3d(ax + 1.1, ay - 0.8, az + 0.5, 96.0, seed + 733)
        sc_fine = value_noise_3d(bx - 0.6, by + 0.9, bz - 0.4, 168.0, seed + 761)
        sc_cells = smoothstep(0.18, 0.78, (1.0 - np.abs(sc_raw * 2.0 - 1.0)) * 0.68 + sc_fine * 0.32)

        # Stretched, domain-warped spherical filaments for mid warm-front decks and high jet-stream cirrus wisps.
        f36 = value_noise_3d(wx4 * 0.68, wy4 * 0.68, wz4 * 2.15, 36.0, seed + 809)
        f86 = value_noise_3d(ax * 0.74, ay * 0.74, az * 1.95, 86.0, seed + 853)
        f156 = value_noise_3d(bx * 0.80, by * 0.80, bz * 1.75, 156.0, seed + 887)
        hi_fil = f36 * 0.46 + f86 * 0.34 + f156 * 0.20

        cl_s = cl4[y0:y1]
        cm_s = cm4[y0:y1]
        ch_s = ch4[y0:y1]
        cv_s = cv4[y0:y1]
        sc_w = np.clip(sc4[y0:y1] * smoothstep(0.48, 0.16, cv_s), 0.0, 1.0)

        # Strong edge breakup carves sharp satellite-like gaps along cloud perimeters while preserving dense cores.
        cl_edge = smoothstep(0.025, 0.26, cl_s) * (1.0 - smoothstep(0.76, 1.0, cl_s) * 0.58)
        cl_delta = (hi_cluster - 0.50) * 0.56 * cl_edge
        cl_sc_mod = (sc_cells - 0.58) * 0.42 * sc_w * smoothstep(0.05, 0.32, cl_s)
        cl_core_relief = (n142 - 0.5) * 0.16 * smoothstep(0.45, 0.90, cl_s) * (0.45 + 0.55 * cv_s)
        cl4[y0:y1] = np.clip((cl_s + cl_delta + cl_sc_mod + cl_core_relief) * smoothstep(0.035, 0.11, cl_s + cl_delta * 0.55), 0.0, 1.0)

        cm_edge = smoothstep(0.03, 0.30, cm_s) * (1.0 - smoothstep(0.80, 1.0, cm_s) * 0.52)
        cm_mix = hi_fil * 0.58 + hi_cluster * 0.42
        cm_delta = (cm_mix - 0.50) * 0.44 * cm_edge
        cm4[y0:y1] = np.clip((cm_s + cm_delta) * smoothstep(0.035, 0.12, cm_s + cm_delta * 0.45), 0.0, 1.0)

        ch_edge = smoothstep(0.025, 0.28, ch_s) * (1.0 - smoothstep(0.82, 1.0, ch_s) * 0.44)
        ch_delta = (hi_fil - 0.50) * 0.54 * ch_edge
        ch4[y0:y1] = np.clip((ch_s + ch_delta) * smoothstep(0.03, 0.10, ch_s + ch_delta * 0.5), 0.0, 1.0)

        cv_bump = ((billow_hi - 0.5) * 0.14 + (n32 - 0.5) * 0.10) * smoothstep(0.18, 0.65, np.maximum(cl4[y0:y1], cm4[y0:y1]))
        cv4[y0:y1] = np.clip(cv_s + cv_bump, 0.0, 1.0)

    recon = 1.0 - (1.0 - cl4) * (1.0 - cm4 * 0.80) * (1.0 - ch4 * 0.66)
    rgba_u8 = np.clip(np.rint(np.stack([cl4, cm4, ch4, cv4], axis=-1) * 255.0), 0.0, 255.0).astype(np.uint8)
    return recon.astype(np.float32), rgba_u8


class _NetCdfDatasetAdapter:
    """Thin read-only wrapper unifying scipy NetCDF-3 and optional NetCDF-4/HDF5 Python packages."""

    def __init__(self, path: Path) -> None:
        self._path = path
        self._kind = ''
        self._handle: Any = None
        if not path.is_file():
            raise FileNotFoundError(f'NetCDF input not found: {path}')
        with path.open('rb') as fh:
            magic = fh.read(8)
        if magic == b'\x89HDF\r\n\x1a\n':
            self._open_hdf5(path)
        elif magic[:3] == b'CDF':
            from scipy.io import netcdf_file  # type: ignore[import-untyped]

            self._handle = netcdf_file(str(path), mode='r', mmap=False)
            self._kind = 'scipy'
        else:
            # Try NetCDF-4 readers first before failing on unknown signature.
            self._open_hdf5(path)

    def _open_hdf5(self, path: Path) -> None:
        errors: list[str] = []
        for mod_name in ('netCDF4', 'h5netcdf', 'h5py', 'xarray'):
            try:
                mod = __import__(mod_name)
            except ImportError as exc:
                errors.append(f'{mod_name}: not installed ({exc})')
                continue
            if mod_name == 'netCDF4':
                self._handle = mod.Dataset(str(path), mode='r')
            elif mod_name == 'h5netcdf':
                self._handle = mod.File(str(path), mode='r')
            elif mod_name == 'h5py':
                self._handle = mod.File(str(path), mode='r')
            else:
                self._handle = mod.open_dataset(str(path), mask_and_scale=False)
            self._kind = mod_name
            return
        raise RuntimeError(
            f'NetCDF-4/HDF5 input "{path}" requires an installed HDF5 reader (none available: '
            + '; '.join(errors)
            + '). Install one via `pip install netCDF4` or `pip install h5py`.'
        )

    def close(self) -> None:
        if self._handle is not None:
            self._handle.close()
            self._handle = None

    def __enter__(self) -> _NetCdfDatasetAdapter:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def variable_names(self) -> list[str]:
        if self._kind in ('scipy', 'netCDF4', 'h5netcdf'):
            return list(self._handle.variables.keys())
        if self._kind == 'xarray':
            return list(self._handle.variables.keys())
        names: list[str] = []
        for key, obj in self._handle.items():
            if hasattr(obj, 'shape'):
                names.append(str(key))
        return names

    def get_dims(self, name: str) -> tuple[str, ...]:
        var = self._handle[name] if self._kind == 'h5py' else self._handle.variables[name]
        if self._kind == 'h5py':
            dims: list[str] = []
            for idx in range(len(var.shape)):
                label = ''
                if idx < len(var.dims):
                    if var.dims[idx].label:
                        label = str(var.dims[idx].label)
                    elif len(var.dims[idx]) > 0:
                        label = Path(str(var.dims[idx][0].name)).name
                dims.append(label or f'dim_{idx}')
            return tuple(dims)
        return tuple(str(d) for d in var.dimensions)

    def get_attrs(self, name: str) -> dict[str, Any]:
        var = self._handle[name] if self._kind == 'h5py' else self._handle.variables[name]
        if self._kind == 'scipy':
            return dict(var._attributes)
        if self._kind == 'netCDF4':
            return {k: var.getncattr(k) for k in var.ncattrs()}
        return dict(var.attrs)

    def read_array(self, name: str, slices: tuple[slice | int, ...] | None = None) -> np.ndarray:
        var = self._handle[name] if self._kind == 'h5py' else self._handle.variables[name]
        if self._kind == 'netCDF4':
            var.set_auto_maskandscale(False)
        if slices is None:
            raw = var.data if (self._kind == 'scipy' and len(var.shape) == 0) else var[:]
        else:
            raw = var[slices]
        if self._kind == 'xarray':
            raw = raw.values
        arr = np.asarray(raw, dtype=np.float64)
        attrs = self.get_attrs(name)
        mask = ~np.isfinite(arr)
        for fill_key in ('_FillValue', 'missing_value'):
            if fill_key in attrs:
                fv = attrs[fill_key]
                fv_arr = np.asarray(fv, dtype=np.float64)
                for val in fv_arr.ravel():
                    if np.isfinite(val):
                        mask |= arr == val
        scale = attrs.get('scale_factor', None)
        offset = attrs.get('add_offset', None)
        if scale is not None:
            arr = arr * float(np.asarray(scale).ravel()[0])
        if offset is not None:
            arr = arr + float(np.asarray(offset).ravel()[0])
        arr[mask] = np.nan
        return arr.astype(np.float32)


def _decode_attr_str(value: Any) -> str:
    if isinstance(value, bytes):
        return value.decode('utf-8', errors='replace').strip()
    return str(value).strip()


def _parse_var_overrides(spec: str | None) -> dict[str, str]:
    out: dict[str, str] = {}
    if not spec:
        return out
    for item in spec.split(','):
        part = item.strip()
        if not part:
            continue
        if '=' not in part:
            raise ValueError(f'Invalid --vars entry "{part}"; expected key=varName.')
        k, v = part.split('=', 1)
        out[k.strip().lower()] = v.strip()
    return out


def _pick_var(available: list[str], override: str | None, candidates: tuple[str, ...]) -> str | None:
    if override is not None:
        if override not in available:
            raise KeyError(f'Requested NetCDF variable "{override}" not found; available: {available}')
        return override
    lower_map = {n.lower(): n for n in available}
    for cand in candidates:
        if cand in lower_map:
            return lower_map[cand]
    return None


def _parse_cf_time_iso(value: float, units: str) -> str:
    m = re.match(
        r'^(seconds?|minutes?|hours?|days?)\s+since\s+(\d{4}-\d{1,2}-\d{1,2})(?:[T\s](\d{1,2}:\d{2}(?::\d{2})?))?(?:\s*Z)?',
        units,
        flags=re.IGNORECASE,
    )
    if not m or not np.isfinite(value):
        return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    unit = m.group(1).lower()
    date_part = m.group(2)
    time_part = m.group(3) or '00:00:00'
    if len(time_part.split(':')) == 2:
        time_part += ':00'
    base = datetime.strptime(f'{date_part} {time_part}', '%Y-%m-%d %H:%M:%S').replace(tzinfo=timezone.utc)
    if unit.startswith('second'):
        dt = base + timedelta(seconds=float(value))
    elif unit.startswith('minute'):
        dt = base + timedelta(minutes=float(value))
    elif unit.startswith('hour'):
        dt = base + timedelta(hours=float(value))
    else:
        dt = base + timedelta(days=float(value))
    return dt.strftime('%Y-%m-%dT%H:%M:%SZ')


def _max_random_overlap(layers_top_down: np.ndarray) -> np.ndarray:
    """Geleyn & Hollingsworth (1979) maximum-random overlap across sorted vertical layers (shape: [K, H, W])."""
    if layers_top_down.shape[0] == 0:
        raise ValueError('Cannot reduce zero vertical cloud layers.')
    c = np.clip(np.nan_to_num(layers_top_down, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0).astype(np.float32)
    clear = 1.0 - c[0].copy()
    for k in range(1, c.shape[0]):
        prev = c[k - 1]
        curr = c[k]
        denom = np.maximum(1e-6, 1.0 - prev)
        ratio = np.where(prev >= 1.0 - 1e-6, 0.0, (1.0 - np.maximum(prev, curr)) / denom)
        clear *= ratio
    return np.clip(1.0 - clear, 0.0, 1.0)


def _normalize_fraction(arr: np.ndarray, attrs: dict[str, Any], fill_value: float = 0.0) -> np.ndarray:
    finite = np.isfinite(arr)
    out = arr.copy()
    units = _decode_attr_str(attrs.get('units', '')).lower()
    is_percent = '%' in units or 'percent' in units
    if not is_percent and np.any(finite):
        vmax = float(np.max(out[finite]))
        if 1.05 < vmax <= 100.5:
            is_percent = True
    if is_percent:
        out = out * 0.01
    out = np.where(finite, out, fill_value)
    return np.clip(out, 0.0, 1.0).astype(np.float32)


def _even_at_least_two(n: int) -> int:
    return max(2, n - (n % 2))


def _resample_f32(arr: np.ndarray, out_w: int, out_h: int) -> np.ndarray:
    if arr.shape == (out_h, out_w):
        return arr.astype(np.float32, copy=False)
    return np.asarray(
        Image.fromarray(arr.astype(np.float32, copy=False), mode='F').resize((out_w, out_h), Image.Resampling.BILINEAR),
        dtype=np.float32,
    )


def _reorient_grid(
    field: np.ndarray,
    lat: np.ndarray,
    lon: np.ndarray,
    region: tuple[float, float, float, float] | None,
    target_size: tuple[int, int] | None,
) -> np.ndarray:
    data = field.astype(np.float32, copy=False)
    lat_v = lat.astype(np.float64, copy=True)
    lon_v = lon.astype(np.float64, copy=True)
    if lat_v.ndim != 1 or lon_v.ndim != 1:
        raise ValueError('Only 1D rectilinear latitude/longitude NetCDF axes are supported.')
    if lat_v[0] < lat_v[-1]:
        lat_v = lat_v[::-1]
        data = data[::-1, :]

    if region is None:
        # Remove cyclic duplicate tail longitude column (e.g. both 0 and 360 deg present).
        if lon_v.size > 2 and abs((lon_v[-1] - lon_v[0]) - 360.0) <= abs(lon_v[1] - lon_v[0]) * 0.51:
            lon_v = lon_v[:-1]
            data = data[:, :-1]
        if float(np.max(lon_v)) > 180.5:
            lon_wrapped = ((lon_v + 180.0) % 360.0) - 180.0
            order = np.argsort(lon_wrapped, kind='mergesort')
            lon_v = lon_wrapped[order]
            data = data[:, order]
        if target_size is not None:
            out_w, out_h = target_size
        else:
            out_h = _even_at_least_two(data.shape[0])
            out_w = out_h * 2
        if out_w != out_h * 2:
            raise ValueError(f'Global output dimensions must stay 2:1, got {out_w}x{out_h}.')
        return _resample_f32(data, out_w, out_h)

    west, south, east, north = region
    if not (west < east and south < north):
        raise ValueError(f'Invalid --region boundsDeg {region}; require west < east and south < north.')
    if west < 0.0 and float(np.max(lon_v)) > 180.5:
        lon_wrapped = ((lon_v + 180.0) % 360.0) - 180.0
        order = np.argsort(lon_wrapped, kind='mergesort')
        lon_v = lon_wrapped[order]
        data = data[:, order]
    lat_mask = (lat_v >= south - 1e-6) & (lat_v <= north + 1e-6)
    lon_mask = (lon_v >= west - 1e-6) & (lon_v <= east + 1e-6)
    if not np.any(lat_mask) or not np.any(lon_mask):
        raise ValueError(
            f'--region {region} does not overlap NetCDF domain lat=[{lat_v.min():.3f}, {lat_v.max():.3f}], '
            f'lon=[{lon_v.min():.3f}, {lon_v.max():.3f}].'
        )
    sub = data[np.ix_(lat_mask, lon_mask)]
    if target_size is not None:
        out_w, out_h = max(2, target_size[0]), max(2, target_size[1])
        return _resample_f32(sub, out_w, out_h)
    return _resample_f32(sub, max(2, sub.shape[1]), max(2, sub.shape[0]))


def _extract_2d_slice(
    ds: _NetCdfDatasetAdapter,
    var_name: str,
    time_index: int,
    lat_dim: str,
    lon_dim: str,
    time_dim: str | None,
) -> np.ndarray:
    dims = ds.get_dims(var_name)
    slices: list[slice | int] = []
    kept: list[str] = []
    for d in dims:
        if time_dim is not None and d == time_dim:
            slices.append(time_index)
        elif d in (lat_dim, lon_dim):
            slices.append(slice(None))
            kept.append(d)
        else:
            slices.append(0)
    arr = ds.read_array(var_name, tuple(slices))
    if kept == [lon_dim, lat_dim]:
        arr = arr.T
    elif kept != [lat_dim, lon_dim]:
        raise ValueError(f'Variable "{var_name}" dims {dims} do not contain ({lat_dim}, {lon_dim}).')
    return arr


def _extract_3d_cloud_bands(
    ds: _NetCdfDatasetAdapter,
    cc_var: str,
    time_index: int,
    lat_dim: str,
    lon_dim: str,
    time_dim: str | None,
    available: list[str],
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    dims = ds.get_dims(cc_var)
    attrs = ds.get_attrs(cc_var)
    level_candidates = [d for d in dims if d not in (lat_dim, lon_dim, time_dim)]
    if not level_candidates:
        raise ValueError(f'3D cloud variable "{cc_var}" has no vertical pressure dimension (dims={dims}).')
    lev_dim = level_candidates[0]
    lev_var = _pick_var(available, lev_dim if lev_dim in available else None, ('level', 'pressure_level', 'isobaricinhpa', 'plev', 'pres'))
    if lev_var is None:
        raise ValueError(f'Cannot find vertical pressure coordinate variable for dimension "{lev_dim}".')
    pressure = ds.read_array(lev_var).astype(np.float64)
    lev_units = _decode_attr_str(ds.get_attrs(lev_var).get('units', '')).lower()
    if lev_units in ('pa', 'pascal', 'pascals') or float(np.nanmax(pressure)) > 2000.0:
        pressure = pressure * 0.01

    slices: list[slice | int] = []
    kept: list[str] = []
    for d in dims:
        if time_dim is not None and d == time_dim:
            slices.append(time_index)
        elif d in (lev_dim, lat_dim, lon_dim):
            slices.append(slice(None))
            kept.append(d)
        else:
            slices.append(0)
    raw = ds.read_array(cc_var, tuple(slices))
    perm = [kept.index(lev_dim), kept.index(lat_dim), kept.index(lon_dim)]
    vol = _normalize_fraction(np.transpose(raw, perm), attrs, fill_value=0.0)
    order = np.argsort(pressure)
    p_sorted = pressure[order]
    vol_sorted = vol[order]
    shape2d = vol_sorted.shape[1:]

    high_mask = p_sorted < 440.0
    mid_mask = (p_sorted >= 440.0) & (p_sorted <= 680.0)
    low_mask = p_sorted > 680.0
    ch = _max_random_overlap(vol_sorted[high_mask]) if np.any(high_mask) else np.zeros(shape2d, dtype=np.float32)
    cm = _max_random_overlap(vol_sorted[mid_mask]) if np.any(mid_mask) else np.zeros(shape2d, dtype=np.float32)
    cl = _max_random_overlap(vol_sorted[low_mask]) if np.any(low_mask) else np.zeros(shape2d, dtype=np.float32)
    return cl, cm, ch


def convert_netcdf_frames(
    src_path: Path,
    time_index: int,
    all_times: bool,
    var_overrides: dict[str, str],
    region: tuple[float, float, float, float] | None,
    target_size: tuple[int, int] | None,
    include_layer1: bool,
    precip_max_mm_hr: float,
    lwp_max_kg_m2: float,
    wind_abs_max_mps: float,
) -> tuple[list[tuple[str, np.ndarray, np.ndarray | None, np.ndarray]], dict[str, Any] | None]:
    """Transcode one or all time steps of a NetCDF-3/4 file into mapzeta.globalWeatherState.v1 RGBA8 arrays."""
    with _NetCdfDatasetAdapter(src_path) as ds:
        available = ds.variable_names()
        lat_name = _pick_var(available, var_overrides.get('lat'), ('lat', 'latitude', 'y'))
        lon_name = _pick_var(available, var_overrides.get('lon'), ('lon', 'longitude', 'x'))
        if lat_name is None or lon_name is None:
            raise KeyError(f'NetCDF input requires 1D lat/lon coordinate variables; available: {available}')
        lat = ds.read_array(lat_name)
        lon = ds.read_array(lon_name)
        lat_dim = ds.get_dims(lat_name)[0]
        lon_dim = ds.get_dims(lon_name)[0]

        time_name = _pick_var(available, var_overrides.get('time'), ('time', 'valid_time', 't'))
        time_dim = ds.get_dims(time_name)[0] if time_name is not None and ds.get_dims(time_name) else None
        if time_name is not None:
            t_vals = ds.read_array(time_name)
            t_units = _decode_attr_str(ds.get_attrs(time_name).get('units', ''))
            n_times = int(t_vals.size)
            indices = list(range(n_times)) if all_times else [time_index]
            for idx in indices:
                if idx < 0 or idx >= n_times:
                    raise IndexError(f'--time-index {idx} out of range [0, {n_times - 1}].')
        else:
            t_vals = np.array([0.0], dtype=np.float32)
            t_units = ''
            indices = [0]

        cl_var = _pick_var(available, var_overrides.get('cl'), ('lcc', 'cll', 'low_cloud_cover', 'low_cloud_cover_low_cloud', 'cl_cov', 'clcov'))
        cm_var = _pick_var(available, var_overrides.get('cm'), ('mcc', 'clm', 'medium_cloud_cover', 'medium_cloud_cover_middle_cloud', 'mid_cloud_cover', 'cm_cov', 'cmcov'))
        ch_var = _pick_var(available, var_overrides.get('ch'), ('hcc', 'clh', 'high_cloud_cover', 'high_cloud_cover_high_cloud', 'ch_cov', 'chcov'))
        cc_var = _pick_var(available, var_overrides.get('cc'), ('cc', 'cl', 'cloud_fraction', 'total_cloud_cover_isobaric', 'tcdc'))
        conv_var = _pick_var(available, var_overrides.get('conv'), ('conv', 'conv_index', 'convindex', 'cape', 'convective_available_potential_energy_surface'))
        precip_var = _pick_var(available, var_overrides.get('precip'), ('precip', 'precip_rate', 'precipitation_rate_surface', 'tp', 'prate')) if include_layer1 else None
        lwp_var = _pick_var(available, var_overrides.get('lwp'), ('lwp', 'tclw', 'cwp', 'clwvi', 'cloud_water_entire_atmosphere_single_layer')) if include_layer1 else None
        u_var = _pick_var(available, var_overrides.get('u'), ('u', 'u10', 'u850', 'u_wind', 'wind_u', 'u-component_of_wind_height_above_ground')) if include_layer1 else None
        v_var = _pick_var(available, var_overrides.get('v'), ('v', 'v10', 'v850', 'v_wind', 'wind_v', 'v-component_of_wind_height_above_ground')) if include_layer1 else None

        if cl_var is None and cm_var is None and ch_var is None and cc_var is None:
            raise KeyError(
                f'No cloud cover variables found (expected lcc/mcc/hcc or 3D cc; use --vars to map explicitly). Available: {available}'
            )

        layer1_scale = (
            {
                'precipMaxMmHr': float(precip_max_mm_hr),
                'precipEncoding': 'log1p',
                'lwpMaxKgM2': float(lwp_max_kg_m2),
                'lwpEncoding': 'sqrt',
                'windAbsMaxMps': float(wind_abs_max_mps),
                'windEncoding': 'linear',
            }
            if include_layer1
            else None
        )

        frames: list[tuple[str, np.ndarray, np.ndarray | None, np.ndarray]] = []
        for idx in indices:
            time_iso = _parse_cf_time_iso(float(t_vals.ravel()[idx]), t_units) if t_units else '1970-01-01T00:00:00Z'
            b_cl = b_cm = b_ch = None
            if (cl_var is None or cm_var is None or ch_var is None) and cc_var is not None:
                cc_dims = ds.get_dims(cc_var)
                extra_dims = [d for d in cc_dims if d not in (lat_dim, lon_dim, time_dim)]
                if extra_dims:
                    b_cl, b_cm, b_ch = _extract_3d_cloud_bands(ds, cc_var, idx, lat_dim, lon_dim, time_dim, available)
            zeros = np.zeros((lat.size, lon.size), dtype=np.float32)
            cl = _normalize_fraction(_extract_2d_slice(ds, cl_var, idx, lat_dim, lon_dim, time_dim), ds.get_attrs(cl_var)) if cl_var else (b_cl if b_cl is not None else zeros)
            cm = _normalize_fraction(_extract_2d_slice(ds, cm_var, idx, lat_dim, lon_dim, time_dim), ds.get_attrs(cm_var)) if cm_var else (b_cm if b_cm is not None else zeros)
            ch = _normalize_fraction(_extract_2d_slice(ds, ch_var, idx, lat_dim, lon_dim, time_dim), ds.get_attrs(ch_var)) if ch_var else (b_ch if b_ch is not None else zeros)

            if conv_var is not None:
                raw_conv = _extract_2d_slice(ds, conv_var, idx, lat_dim, lon_dim, time_dim)
                conv_attrs = ds.get_attrs(conv_var)
                conv_units = _decode_attr_str(conv_attrs.get('units', '')).lower()
                if 'cape' in conv_var.lower() or 'j kg' in conv_units or 'j/kg' in conv_units:
                    clean_cape = np.where(np.isfinite(raw_conv), np.maximum(0.0, raw_conv), 0.0)
                    conv = np.clip(np.log1p(clean_cape / 120.0) / np.log1p(3000.0 / 120.0), 0.0, 1.0).astype(np.float32)
                else:
                    conv = _normalize_fraction(raw_conv, conv_attrs, fill_value=0.25)
            else:
                conv = np.clip(0.22 + 0.52 * cl * ch + 0.20 * cm, 0.0, 1.0).astype(np.float32)

            cl_g = _reorient_grid(cl, lat, lon, region, target_size)
            cm_g = _reorient_grid(cm, lat, lon, region, target_size)
            ch_g = _reorient_grid(ch, lat, lon, region, target_size)
            cv_g = _reorient_grid(conv, lat, lon, region, target_size)
            l0_u8 = np.clip(np.rint(np.stack([cl_g, cm_g, ch_g, cv_g], axis=-1) * 255.0), 0.0, 255.0).astype(np.uint8)

            l1_u8: np.ndarray | None = None
            if include_layer1:
                pr = np.zeros_like(cl_g)
                if precip_var is not None:
                    raw_pr = np.nan_to_num(_extract_2d_slice(ds, precip_var, idx, lat_dim, lon_dim, time_dim), nan=0.0, posinf=precip_max_mm_hr, neginf=0.0)
                    pr_units = _decode_attr_str(ds.get_attrs(precip_var).get('units', '')).lower().replace(' ', '')
                    if ('s-1' in pr_units or '/s' in pr_units) and ('kg' in pr_units or 'mm' in pr_units):
                        raw_pr = raw_pr * 3600.0
                    elif pr_units in ('m', 'meter', 'meters', 'metre', 'metres'):
                        raw_pr = raw_pr * 1000.0
                    pr_g = np.maximum(0.0, _reorient_grid(raw_pr, lat, lon, region, target_size))
                    pr = np.clip(np.log1p(pr_g) / np.log1p(max(1e-3, precip_max_mm_hr)), 0.0, 1.0)
                lw = np.zeros_like(cl_g)
                if lwp_var is not None:
                    raw_lw = np.nan_to_num(_extract_2d_slice(ds, lwp_var, idx, lat_dim, lon_dim, time_dim), nan=0.0, posinf=lwp_max_kg_m2, neginf=0.0)
                    lw_g = np.maximum(0.0, _reorient_grid(raw_lw, lat, lon, region, target_size))
                    lw = np.clip(np.sqrt(lw_g / max(1e-4, lwp_max_kg_m2)), 0.0, 1.0)
                wu = np.full_like(cl_g, 0.5)
                if u_var is not None:
                    raw_u = np.nan_to_num(_extract_2d_slice(ds, u_var, idx, lat_dim, lon_dim, time_dim), nan=0.0, posinf=wind_abs_max_mps, neginf=-wind_abs_max_mps)
                    wu = np.clip(_reorient_grid(raw_u, lat, lon, region, target_size) / (2.0 * max(1e-3, wind_abs_max_mps)) + 0.5, 0.0, 1.0)
                wv = np.full_like(cl_g, 0.5)
                if v_var is not None:
                    raw_v = np.nan_to_num(_extract_2d_slice(ds, v_var, idx, lat_dim, lon_dim, time_dim), nan=0.0, posinf=wind_abs_max_mps, neginf=-wind_abs_max_mps)
                    wv = np.clip(_reorient_grid(raw_v, lat, lon, region, target_size) / (2.0 * max(1e-3, wind_abs_max_mps)) + 0.5, 0.0, 1.0)
                l1_u8 = np.clip(np.rint(np.stack([pr, lw, wu, wv], axis=-1) * 255.0), 0.0, 255.0).astype(np.uint8)

            recon = (1.0 - (1.0 - cl_g) * (1.0 - cm_g * 0.80) * (1.0 - ch_g * 0.66)).astype(np.float32)
            frames.append((time_iso, l0_u8, l1_u8, recon))
        return frames, layer1_scale


def _parse_grid(spec: str | None) -> tuple[int, int] | None:
    if not spec:
        return None
    m = re.match(r'^(\d+)[xX](\d+)$', spec.strip())
    if not m:
        raise ValueError(f'Invalid grid specification "{spec}"; expected WxH (e.g. 900x450).')
    return int(m.group(1)), int(m.group(2))


def _relative_ref(target: Path, manifest_dir: Path) -> str:
    try:
        return target.resolve().relative_to(manifest_dir.resolve()).as_posix()
    except ValueError:
        return target.name


def write_manifest(
    manifest_path: Path,
    source_kind: str,
    source_label: str,
    seed: int | None,
    width: int,
    height: int,
    layer1_scale: dict[str, Any] | None,
    frames: list[dict[str, Any]],
) -> None:
    payload = {
        'schema': SCHEMA_VERSION,
        'sourceKind': source_kind,
        'sourceLabel': source_label,
        'seed': seed,
        'width': int(width),
        'height': int(height),
        'layer1Scale': layer1_scale,
        'frames': frames,
    }
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')


def _attach_region_to_manifest(manifest_path: Path, frame_index: int, region_entry: dict[str, Any]) -> None:
    data = json.loads(manifest_path.read_text(encoding='utf-8'))
    if data.get('schema') != SCHEMA_VERSION:
        raise ValueError(f'Expected manifest schema {SCHEMA_VERSION}, got {data.get("schema")}.')
    frames = data.get('frames', [])
    if frame_index < 0 or frame_index >= len(frames):
        raise IndexError(f'Frame index {frame_index} out of range for manifest with {len(frames)} frame(s).')
    regions = list(frames[frame_index].get('regions', []))
    regions = [r for r in regions if r.get('id') != region_entry['id']]
    regions.append(region_entry)
    regions.sort(key=lambda r: float(r.get('priority', 0)))
    frames[frame_index]['regions'] = regions
    manifest_path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')


def write_preview(sat: np.ndarray, rgba_u8: np.ndarray, preview_path: Path, title_src: str) -> None:
    tw, th = 1024, 512
    bh = 30
    def resize_rgb(arr_u8: np.ndarray) -> Image.Image:
        return Image.fromarray(arr_u8, mode='RGB').resize((tw, th), Image.Resampling.BOX)

    sat_u8 = np.clip(np.rint(sat * 255.0), 0, 255).astype(np.uint8)
    sat_rgb = np.repeat(sat_u8[..., None], 3, axis=2)
    strat_rgb = rgba_u8[..., :3]
    ch_u8 = rgba_u8[..., 2]
    ch_rgb = np.stack([(ch_u8 * 0.55).astype(np.uint8), (ch_u8 * 0.78).astype(np.uint8), ch_u8], axis=2)
    cv = rgba_u8[..., 3].astype(np.float32) * (1.0 / 255.0)
    conv_rgb = np.clip(
        np.stack([smoothstep(0.35, 0.88, cv), smoothstep(0.10, 0.55, cv) * (1.0 - smoothstep(0.65, 1.0, cv) * 0.55), 1.0 - smoothstep(0.25, 0.75, cv)], axis=2) * 255.0,
        0,
        255,
    ).astype(np.uint8)

    tiles = [
        (resize_rgb(sat_rgb), title_src),
        (resize_rgb(strat_rgb), 'Decomposed RGB (R=CL low, G=CM mid, B=CH high)'),
        (resize_rgb(ch_rgb), 'Channel B: CH high ice clouds + thermal-wind anvil outflow'),
        (resize_rgb(conv_rgb), 'Channel A: convIndex (blue=stratiform Sc, green=front, red/gold=ITCZ)'),
    ]
    canvas = Image.new('RGB', (tw * 2, (th + bh) * 2), (16, 18, 24))
    draw = ImageDraw.Draw(canvas)
    try:
        font = ImageFont.truetype('C:/Windows/Fonts/consola.ttf', 18)
    except OSError:
        font = ImageFont.load_default()
    for i, (im, label) in enumerate(tiles):
        r, c = divmod(i, 2)
        x0, y0 = c * tw, r * (th + bh)
        draw.text((x0 + 10, y0 + 6), label, fill=(238, 242, 248), font=font)
        canvas.paste(im, (x0, y0 + bh))
    preview_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(preview_path)


def main() -> None:
    parser = argparse.ArgumentParser(
        description='Generate lossless RGBA8 weather state PNGs + mapzeta.globalWeatherState.v1 manifest.json.'
    )
    parser.add_argument('--mode', choices=['nasa', 'procedural', 'nc'], default='nasa')
    parser.add_argument('--seed', type=int, default=42)
    parser.add_argument(
        '--input',
        type=Path,
        default=Path('src/render/features/volume/clouds/assets/global_clouds_4k.jpg'),
    )
    parser.add_argument('--output', type=Path, default=None)
    parser.add_argument('--manifest', type=Path, default=None, help='Explicit manifest output path (default: <output>.manifest.json).')
    parser.add_argument('--no-manifest', action='store_true', help='Skip emitting mapzeta.globalWeatherState.v1 manifest.json.')
    parser.add_argument('--preview', type=Path, default=None, help='Optional 2x2 diagnostic RGB overview PNG.')
    parser.add_argument('--preview-grid', type=str, default=None, help='Optional fast-boot lossless RGBA8 preview size, e.g. 900x450.')
    parser.add_argument('--grid', type=str, default=None, help='Optional explicit output size WxH (procedural default 4096x2048; nc defaults to native even 2:1).')
    parser.add_argument('--source-label', type=str, default=None)
    parser.add_argument('--time-iso', type=str, default='2026-06-21T12:00:00Z')
    parser.add_argument('--time-index', type=int, default=0)
    parser.add_argument('--all-times', action='store_true')
    parser.add_argument('--vars', type=str, default=None, help='Comma-separated NetCDF variable mapping, e.g. cl=lcc,cm=mcc,ch=hcc,conv=cape.')
    parser.add_argument('--layer1', action='store_true', help='Also emit Layer 1 hydrological/wind RGBA8 PNG in --mode nc.')
    parser.add_argument('--precip-max-mm-hr', type=float, default=64.0)
    parser.add_argument('--lwp-max-kg-m2', type=float, default=2.5)
    parser.add_argument('--wind-abs-max-mps', type=float, default=60.0)
    parser.add_argument('--region', type=float, nargs=4, metavar=('WEST', 'SOUTH', 'EAST', 'NORTH'), default=None)
    parser.add_argument('--region-id', type=str, default='regional-nest')
    parser.add_argument('--feather-deg', type=float, default=1.2)
    parser.add_argument('--priority', type=int, default=10)
    parser.add_argument('--attach-manifest', type=Path, default=None, help='Attach --region entry into an existing global manifest.json.')
    parser.add_argument('--attach-frame-index', type=int, default=0)
    args = parser.parse_args()

    out_path = args.output or (
        Path('.tmp/.assets/unifiedCloudLab/global_weather_state_nasa_4k.png')
        if args.mode == 'nasa'
        else Path('.tmp/.assets/unifiedCloudLab/global_weather_state_proc_4k.png')
        if args.mode == 'procedural'
        else Path('.tmp/.assets/unifiedCloudLab/global_weather_state_nc.png')
    )
    manifest_path = args.manifest or out_path.with_suffix('.manifest.json')
    target_size = _parse_grid(args.grid)
    preview_grid = _parse_grid(args.preview_grid)
    t0 = time.perf_counter()

    def save_preview_rgba(rgba_u8: np.ndarray, base_file: Path) -> str | None:
        if preview_grid is None:
            return None
        pw, ph = preview_grid
        p_path = base_file.with_name(f'{base_file.stem}_preview{base_file.suffix}')
        Image.fromarray(rgba_u8, mode='RGBA').resize((pw, ph), Image.Resampling.BOX).save(
            p_path, format='PNG', compress_level=4
        )
        return _relative_ref(p_path, manifest_path.parent)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    if args.mode in ('nasa', 'procedural'):
        if args.mode == 'nasa':
            sat, rgba_u8 = decompose_nasa_mask(args.input)
            title_src = 'Source: NASA global_clouds_4k.jpg (lifted coverage)'
            source_kind = 'satellite-derived'
            source_label = args.source_label or 'NASA Visible Earth Blue Marble 4K (heuristic stratification)'
            seed_val: int | None = None
        else:
            pw, ph = target_size if target_size is not None else (4096, 2048)
            sat, rgba_u8 = synthesize_procedural_state(pw, ph, seed=args.seed)
            title_src = f'Source: Procedural 3D spherical synthesis (seed={args.seed})'
            source_kind = 'procedural'
            source_label = args.source_label or f'MapZeta Procedural 3D Spherical Circulation (seed={args.seed})'
            seed_val = int(args.seed)
        Image.fromarray(rgba_u8, mode='RGBA').save(out_path, format='PNG', compress_level=4)
        if args.preview is not None:
            write_preview(sat, rgba_u8, args.preview, title_src)
        preview_ref = save_preview_rgba(rgba_u8, out_path)
        frame_entry: dict[str, Any] = {
            'timeIso': args.time_iso,
            'layer0': _relative_ref(out_path, manifest_path.parent),
        }
        if preview_ref is not None:
            frame_entry['preview'] = preview_ref
        if not args.no_manifest:
            write_manifest(
                manifest_path=manifest_path,
                source_kind=source_kind,
                source_label=source_label,
                seed=seed_val,
                width=rgba_u8.shape[1],
                height=rgba_u8.shape[0],
                layer1_scale=None,
                frames=[frame_entry],
            )
        last_u8 = rgba_u8
    else:
        region_tuple = tuple(float(v) for v in args.region) if args.region is not None else None
        frames_data, layer1_scale = convert_netcdf_frames(
            src_path=args.input,
            time_index=args.time_index,
            all_times=args.all_times,
            var_overrides=_parse_var_overrides(args.vars),
            region=region_tuple,  # type: ignore[arg-type]
            target_size=target_size,
            include_layer1=args.layer1,
            precip_max_mm_hr=args.precip_max_mm_hr,
            lwp_max_kg_m2=args.lwp_max_kg_m2,
            wind_abs_max_mps=args.wind_abs_max_mps,
        )
        manifest_frames: list[dict[str, Any]] = []
        multi = len(frames_data) > 1
        sat = frames_data[0][3]
        last_u8 = frames_data[0][1]
        for i, (time_iso, l0_u8, l1_u8, recon) in enumerate(frames_data):
            frame_file = (
                out_path.with_name(f'{out_path.stem}_t{i:04d}{out_path.suffix}') if multi else out_path
            )
            Image.fromarray(l0_u8, mode='RGBA').save(frame_file, format='PNG', compress_level=4)
            l1_ref: str | None = None
            if l1_u8 is not None:
                l1_file = frame_file.with_name(f'{frame_file.stem}_l1{frame_file.suffix}')
                Image.fromarray(l1_u8, mode='RGBA').save(l1_file, format='PNG', compress_level=4)
                l1_ref = _relative_ref(l1_file, (args.attach_manifest or manifest_path).parent)
            if region_tuple is not None:
                ref_dir = (args.attach_manifest or manifest_path).parent
                reg_entry: dict[str, Any] = {
                    'id': args.region_id,
                    'boundsDeg': list(region_tuple),
                    'featherDeg': float(args.feather_deg),
                    'priority': int(args.priority),
                    'width': int(l0_u8.shape[1]),
                    'height': int(l0_u8.shape[0]),
                    'layer0': _relative_ref(frame_file, ref_dir),
                }
                if l1_ref is not None:
                    reg_entry['layer1'] = l1_ref
                if args.attach_manifest is not None:
                    _attach_region_to_manifest(args.attach_manifest, args.attach_frame_index + i, reg_entry)
                else:
                    manifest_frames.append({'timeIso': time_iso, 'regions': [reg_entry]})
            else:
                preview_ref = save_preview_rgba(l0_u8, frame_file)
                f_entry: dict[str, Any] = {
                    'timeIso': time_iso,
                    'layer0': _relative_ref(frame_file, manifest_path.parent),
                }
                if preview_ref is not None:
                    f_entry['preview'] = preview_ref
                if l1_ref is not None:
                    f_entry['layer1'] = l1_ref
                manifest_frames.append(f_entry)
            sat = recon
            last_u8 = l0_u8
        if args.preview is not None:
            write_preview(sat, last_u8, args.preview, f'Source: NetCDF {args.input.name}')
        if not args.no_manifest and args.attach_manifest is None:
            write_manifest(
                manifest_path=manifest_path,
                source_kind='real-nwp',
                source_label=args.source_label or f'NetCDF ({args.input.name})',
                seed=None,
                width=last_u8.shape[1],
                height=last_u8.shape[0],
                layer1_scale=layer1_scale,
                frames=manifest_frames,
            )

    elapsed = time.perf_counter() - t0
    f = last_u8.astype(np.float32) * (1.0 / 255.0)
    recon = 1.0 - (1.0 - f[..., 0]) * (1.0 - f[..., 1] * 0.80) * (1.0 - f[..., 2] * 0.66)
    size_mb = out_path.stat().st_size / (1024.0 * 1024.0) if out_path.exists() else 0.0
    print(f'Wrote {out_path} ({last_u8.shape[1]}x{last_u8.shape[0]} RGBA8, {size_mb:.2f} MB) in {elapsed:.2f}s')
    if not args.no_manifest and args.attach_manifest is None:
        print(f'Wrote manifest {manifest_path} ({SCHEMA_VERSION})')
    elif args.attach_manifest is not None:
        print(f'Attached region "{args.region_id}" to {args.attach_manifest}')
    for i, name in enumerate(['CL(R)', 'CM(G)', 'CH(B)', 'CONV(A)']):
        ch = f[..., i]
        print(f'  {name:8s}: mean={ch.mean():.3f} p50={np.percentile(ch,50):.3f} p90={np.percentile(ch,90):.3f} p99={np.percentile(ch,99):.3f}')
    print(f'  SAT orig: mean={sat.mean():.3f} | recon mean={recon.mean():.3f} | mae={np.abs(sat - recon).mean():.3f}')


if __name__ == '__main__':
    main()
