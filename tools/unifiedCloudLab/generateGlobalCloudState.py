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
from pathlib import Path
import time
import numpy as np
from PIL import Image, ImageDraw, ImageFont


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

    # Upsample cleanly to 4096x2048 and carve crisp full-res 3D spherical micro-detail into CL & CH without polar seams.
    def up2x(a: np.ndarray) -> np.ndarray:
        return np.asarray(Image.fromarray(np.clip(a * 255.0, 0, 255).astype(np.uint8), mode='L').resize((width, height), Image.Resampling.BILINEAR), dtype=np.float32) * (1.0 / 255.0)

    cl4, cm4, ch4, cv4 = up2x(cl), up2x(cm), up2x(ch), up2x(conv)
    lat4 = (0.5 - (np.arange(height, dtype=np.float32) + 0.5) / height) * np.pi
    lon4 = ((np.arange(width, dtype=np.float32) + 0.5) / width - 0.5) * (2.0 * np.pi)
    c4 = np.cos(lat4)[:, None]
    s4 = np.sin(lat4)[:, None]
    sx4 = (c4 * np.cos(lon4)[None, :]).astype(np.float32)
    sy4 = (c4 * np.sin(lon4)[None, :]).astype(np.float32)
    sz4 = np.broadcast_to(s4, (height, width)).astype(np.float32)
    hi_cell = value_noise_3d(sx4, sy4, sz4, 38.0, seed + 509) * 0.65 + value_noise_3d(sx4, sy4, sz4, 78.0, seed + 613) * 0.35
    hi_fil = value_noise_3d(sx4 * 0.65, sy4 * 0.65, sz4 * 2.4, 34.0, seed + 709)
    cl4 = np.clip(cl4 + (hi_cell - 0.5) * 0.30 * smoothstep(0.03, 0.30, cl4) * (1.0 - smoothstep(0.75, 1.0, cl4) * 0.5), 0.0, 1.0)
    cm4 = np.clip(cm4 + (hi_fil - 0.5) * 0.22 * smoothstep(0.04, 0.34, cm4), 0.0, 1.0)
    ch4 = np.clip(ch4 + (hi_fil - 0.5) * 0.32 * smoothstep(0.03, 0.32, ch4), 0.0, 1.0)

    recon = 1.0 - (1.0 - cl4) * (1.0 - cm4 * 0.80) * (1.0 - ch4 * 0.66)
    rgba_u8 = np.clip(np.rint(np.stack([cl4, cm4, ch4, cv4], axis=-1) * 255.0), 0.0, 255.0).astype(np.uint8)
    return recon.astype(np.float32), rgba_u8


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
    parser = argparse.ArgumentParser(description='Generate 4K RGBA8 stratified global cloud state texture.')
    parser.add_argument('--mode', choices=['nasa', 'procedural'], default='nasa')
    parser.add_argument('--seed', type=int, default=42)
    parser.add_argument(
        '--input',
        type=Path,
        default=Path('src/render/features/volume/clouds/assets/global_clouds_4k.jpg'),
    )
    parser.add_argument('--output', type=Path, default=None)
    parser.add_argument('--preview', type=Path, default=None)
    args = parser.parse_args()

    out_path = args.output or (
        Path('.tmp/.assets/unifiedCloudLab/global_weather_state_nasa_4k.png')
        if args.mode == 'nasa'
        else Path('.tmp/.assets/unifiedCloudLab/global_weather_state_proc_4k.png')
    )
    t0 = time.perf_counter()
    if args.mode == 'nasa':
        sat, rgba_u8 = decompose_nasa_mask(args.input)
        title_src = 'Source: NASA global_clouds_4k.jpg (lifted coverage)'
    else:
        sat, rgba_u8 = synthesize_procedural_state(4096, 2048, seed=args.seed)
        title_src = f'Source: Procedural 3D spherical synthesis (seed={args.seed})'
    out_path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rgba_u8, mode='RGBA').save(out_path, format='PNG', compress_level=4)
    if args.preview is not None:
        write_preview(sat, rgba_u8, args.preview, title_src)

    elapsed = time.perf_counter() - t0
    f = rgba_u8.astype(np.float32) * (1.0 / 255.0)
    recon = 1.0 - (1.0 - f[..., 0]) * (1.0 - f[..., 1] * 0.80) * (1.0 - f[..., 2] * 0.66)
    size_mb = out_path.stat().st_size / (1024.0 * 1024.0)
    print(f'Wrote {out_path} ({rgba_u8.shape[1]}x{rgba_u8.shape[0]} RGBA8, {size_mb:.2f} MB) in {elapsed:.2f}s')
    for i, name in enumerate(['CL(R)', 'CM(G)', 'CH(B)', 'CONV(A)']):
        ch = f[..., i]
        print(f'  {name:8s}: mean={ch.mean():.3f} p50={np.percentile(ch,50):.3f} p90={np.percentile(ch,90):.3f} p99={np.percentile(ch,99):.3f}')
    print(f'  SAT orig: mean={sat.mean():.3f} | recon mean={recon.mean():.3f} | mae={np.abs(sat - recon).mean():.3f}')


if __name__ == '__main__':
    main()
