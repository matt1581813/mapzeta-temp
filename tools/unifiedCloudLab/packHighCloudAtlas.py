"""Pack ALL THREE local UE 5.9 physical high-altitude cloud fields + Brandon-Cirrus VDBs into 1024x1024 RGBA8.

Output (isolated under `.tmp/.assets/unifiedCloudLab/`):
  - `high_clouds_1024.rgba8` (4,194,304 bytes, raw RGBA8, 100% tileable on both X and Y):
      R: `PhotoPairFeatherVeil` (丝缕薄云) scalar optical depth, `sqrt(tau / tauMaxR)` — full continuous veil preserved
      G: `PhotoPairWaveBank` (波状云层) scalar optical depth, `sqrt(tau / tauMaxG)` — full continuous wave deck preserved
      B: `ReferenceCloudVertical` (之前的云带) scalar optical depth, `sqrt(tau / tauMaxB)` — native aspect sweeping bands
      A: `Brandon-Cirrus` fluid VDB orthogonal column density (toroidally stamped A/B/C), `sqrt(tau / tauMaxA)`
  - `high_clouds_manifest.json`: provenance, exact `tauMax` scaling constants, and licensing notes.

NOTE: UE59 photo-inverted fields (`reference-original.jpg`) and Brandon-Cirrus VDBs are used strictly for
local isolated preview evaluation; verify vendor/photo licenses before any production distribution.
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter, map_coordinates, rotate, zoom

import vdbReader

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
OUT_DIR = REPO_ROOT / ".tmp" / ".assets" / "unifiedCloudLab"
UE59_DIR = Path(r"D:\embergen\ue-cloud-lab-ue59\SourceData")
BRANDON_DIR = Path(r"D:\embergen\UE云资源\Brandon-Cirrus\extracted\VOL3_CIRRUS_CLOUDS\vdbs\lowres")
ATLAS_SIZE = 1024


def _periodic_fbm_1d(length: int, seed: int, freqs: tuple[int, ...] = (2, 4, 7, 11)) -> np.ndarray:
    rng = np.random.default_rng(seed)
    t = np.linspace(0.0, 2.0 * math.pi, length, endpoint=False, dtype=np.float32)
    out = np.zeros(length, dtype=np.float32)
    amp_sum = 0.0
    for f in freqs:
        amp = 1.0 / (f ** 0.85)
        ph = rng.uniform(0.0, 2.0 * math.pi)
        out += amp * np.sin(f * t + ph)
        amp_sum += amp
    return out / max(1e-6, amp_sum)


def _smoothstep(edge0: float | np.ndarray, edge1: float | np.ndarray, x: np.ndarray) -> np.ndarray:
    u = np.clip((x - edge0) / np.maximum(1e-6, edge1 - edge0), 0.0, 1.0)
    return u * u * (3.0 - 2.0 * u)


def _remove_planar_tilt(field: np.ndarray, strength: float = 0.70, preserve_mean: bool = True) -> np.ndarray:
    """Subtract only a gentle global plane so opposite borders meet cleanly without dark crest halos."""
    f = field.astype(np.float32)
    h, w = f.shape
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    yn = (yy / max(1, h - 1)) - 0.5
    xn = (xx / max(1, w - 1)) - 0.5
    design = np.stack([np.ones_like(xn), xn, yn], axis=-1).reshape(-1, 3)
    coef, _, _, _ = np.linalg.lstsq(design, f.reshape(-1), rcond=None)
    plane = coef[1] * xn + coef[2] * yn
    out = f - plane * strength
    if preserve_mean:
        lo_clip = float(np.percentile(f, 0.5)) * 0.65
        out = np.maximum(lo_clip, out)
    return np.maximum(0.0, out)


def _make_seamless_1d_vp(
    primary: np.ndarray,
    axis: int,
    seed: int,
    band_frac: float = 0.26,
    wobble_frac: float = 0.048,
    cross_shift_frac: float = 0.0,
    vp_damp: float = 0.55,
) -> np.ndarray:
    """Damped Heitz-Neyret variance-preserving seamless wrap along one axis with noise-perturbed seam curve."""
    n = primary.shape[axis]
    m = primary.shape[1 - axis]
    shifted = np.roll(primary, n // 2, axis=axis)
    cross_px = int(round(m * cross_shift_frac))
    if cross_px != 0:
        shifted = np.roll(shifted, cross_px, axis=1 - axis)

    coord = np.arange(n, dtype=np.float32) / float(n)
    dist_edge = np.minimum(coord, 1.0 - coord)
    wobble = _periodic_fbm_1d(m, seed=seed) * wobble_frac

    d = dist_edge[None, :] + wobble[:, None] if axis == 1 else dist_edge[:, None] + wobble[None, :]
    lo = 0.06
    hi = min(0.42, lo + band_frac)
    w = _smoothstep(lo, hi, d)

    lo_a = gaussian_filter(primary, sigma=56.0, mode="wrap" if axis == 0 else "nearest")
    lo_b = np.roll(lo_a, n // 2, axis=axis)
    if cross_px != 0:
        lo_b = np.roll(lo_b, cross_px, axis=1 - axis)

    mean_blend = w * lo_a + (1.0 - w) * lo_b
    hi_a = primary - lo_a
    hi_b = shifted - lo_b
    denom = np.sqrt(np.maximum(1e-6, w * w + (1.0 - w) * (1.0 - w) + vp_damp * w * (1.0 - w)))
    hi_blend = (w * hi_a + (1.0 - w) * hi_b) / denom
    min_floor = float(np.percentile(primary, 0.2)) * 0.85
    return np.maximum(min_floor, mean_blend + hi_blend)


def make_seamless_torus_faithful(field: np.ndarray, seed: int, tilt_strength: float = 0.65) -> np.ndarray:
    """Seamless wrap preserving original optical-depth histogram and continuous veil without black holes."""
    eq = _remove_planar_tilt(field, strength=tilt_strength, preserve_mean=True)
    p1 = _make_seamless_1d_vp(eq, axis=1, seed=seed, band_frac=0.26, wobble_frac=0.048, cross_shift_frac=0.0, vp_damp=0.65)
    p2 = _make_seamless_1d_vp(p1, axis=0, seed=seed + 101, band_frac=0.26, wobble_frac=0.048, cross_shift_frac=0.29, vp_damp=0.65)
    return p2


def _deblock_jpeg_8x8_1d(arr: np.ndarray, axis: int, strength: float, thresh: float) -> np.ndarray:
    """DC-preserving, edge-aware 6-tap JPEG 8x8 block-boundary deblocker applied before resampling."""
    out = np.array(arr, dtype=np.float32, copy=True)
    if axis == 1:
        out = out.T
    n = out.shape[0]
    b = np.arange(7, n - 3, 8)
    if b.size > 0:
        p2, p1, p0 = out[b - 2], out[b - 1], out[b]
        q0, q1, q2 = out[b + 1], out[b + 2], out[b + 3]
        inner_slope = 0.25 * ((p0 - p2) + (q2 - q0))
        excess = (q0 - p0) - inner_slope
        # Suppress only quantization-scale discontinuities; preserve genuine sharp cloud filaments.
        activity = np.maximum(np.abs(p0 - p1), np.abs(q1 - q0))
        edge_gate = np.exp(-0.5 * (np.maximum(0.0, np.abs(excess) - thresh * 0.45) / max(1e-6, thresh)) ** 2)
        flat_gate = 1.0 / (1.0 + (activity / max(1e-6, thresh * 0.85)) ** 2)
        delta = excess * (strength * edge_gate * (0.45 + 0.55 * flat_gate))
        out[b - 2] += 0.08 * delta
        out[b - 1] += 0.20 * delta
        out[b] += 0.42 * delta
        out[b + 1] -= 0.42 * delta
        out[b + 2] -= 0.20 * delta
        out[b + 3] -= 0.08 * delta
    if axis == 1:
        out = out.T
    return np.maximum(0.0, out)


def _deblock_jpeg_8x8(field: np.ndarray, strength: float = 0.88, thresh: float = 0.045) -> tuple[np.ndarray, dict[str, float]]:
    """Remove 8x8 JPEG DCT block seams in raw photo-inverted fields without blurring interior silk filaments."""
    def _seam_ratio(a: np.ndarray, ax: int) -> float:
        d = np.abs(np.diff(a, axis=ax)).mean(axis=1 - ax)
        seam = float(d[7::8].mean())
        interior = float(np.mean([d[k::8].mean() for k in range(7)]))
        return seam / max(1e-8, interior)

    before_r = _seam_ratio(field, 0)
    before_c = _seam_ratio(field, 1)
    # Two gentle passes cleanly remove residual staircase curvature across 8px block centers.
    cleaned = _deblock_jpeg_8x8_1d(field, axis=0, strength=strength, thresh=thresh)
    cleaned = _deblock_jpeg_8x8_1d(cleaned, axis=1, strength=strength, thresh=thresh)
    cleaned = _deblock_jpeg_8x8_1d(cleaned, axis=0, strength=strength * 0.45, thresh=thresh)
    cleaned = _deblock_jpeg_8x8_1d(cleaned, axis=1, strength=strength * 0.45, thresh=thresh)
    after_r = _seam_ratio(cleaned, 0)
    after_c = _seam_ratio(cleaned, 1)
    return cleaned, {
        "rowSeamBefore": round(before_r, 3),
        "rowSeamAfter": round(after_r, 3),
        "colSeamBefore": round(before_c, 3),
        "colSeamAfter": round(after_c, 3),
    }


def _resample_2d(arr: np.ndarray, target_h: int, target_w: int) -> np.ndarray:
    sy = target_h / float(arr.shape[0])
    sx = target_w / float(arr.shape[1])
    return np.maximum(0.0, zoom(arr.astype(np.float32), (sy, sx), order=3, mode="nearest"))


def load_ue59_feather() -> tuple[np.ndarray, dict[str, Any]]:
    """UE 5.9 `丝缕薄云` (PhotoPairFeatherVeil) — preserves authentic continuous silky cirrostratus veil."""
    d = UE59_DIR / "PhotoPairFeatherVeil"
    tau_full = np.load(d / "optical-depth.npy").astype(np.float32)
    mask = np.load(d / "observation-mask.npy")
    dy = (tau_full.shape[0] - mask.shape[0]) // 2
    dx = (tau_full.shape[1] - mask.shape[1]) // 2

    inner_tau = tau_full[dy : dy + mask.shape[0], dx : dx + mask.shape[1]]
    deblocked_tau, deblock_stats = _deblock_jpeg_8x8(inner_tau, strength=0.70, thresh=0.045)
    print(
        f"  deblock 8x8 [FeatherVeil]: row {deblock_stats['rowSeamBefore']:.2f}x -> {deblock_stats['rowSeamAfter']:.2f}x | "
        f"col {deblock_stats['colSeamBefore']:.2f}x -> {deblock_stats['colSeamAfter']:.2f}x"
    )
    crop_tau = deblocked_tau[12:1028, 60:1076]  # 1016x1016 strictly unmasked!
    assert bool(mask[12:1028, 60:1076].all())

    rs_tau = _resample_2d(crop_tau, ATLAS_SIZE, ATLAS_SIZE)
    tile_tau = make_seamless_torus_faithful(rs_tau, seed=17, tilt_strength=0.60)
    tau_max = float(np.percentile(tile_tau, 99.85))
    return tile_tau, {
        "name": "丝缕薄云 (PhotoPairFeatherVeil)",
        "source": str(d),
        "crop": [int(dy + 12), int(dy + 1028), int(dx + 60), int(dx + 1076)],
        "deblock8x8": deblock_stats,
        "tauMin": round(float(tile_tau.min()), 4),
        "tauP50": round(float(np.percentile(tile_tau, 50.0)), 4),
        "tauP95": round(float(np.percentile(tile_tau, 95.0)), 4),
        "tauMax": round(tau_max, 4),
        "license": "LOCAL_PREVIEW_ONLY (verify reference-original.jpg before release)",
    }


def load_ue59_wave() -> tuple[np.ndarray, dict[str, Any]]:
    """UE 5.9 `波状云层` (PhotoPairWaveBank) — preserves full continuous mackerel wave ribs & troughs."""
    d = UE59_DIR / "PhotoPairWaveBank"
    tau_full = np.load(d / "optical-depth.npy").astype(np.float32)
    mask = np.load(d / "observation-mask.npy")
    dy = (tau_full.shape[0] - mask.shape[0]) // 2
    dx = (tau_full.shape[1] - mask.shape[1]) // 2

    inner_tau = tau_full[dy : dy + mask.shape[0], dx : dx + mask.shape[1]]
    crop_tau = inner_tau[56:1104, 16:1064]  # 1048x1048 strictly unmasked (excludes bird + bottom-right corner)!
    assert bool(mask[56:1104, 16:1064].all())

    rs_tau = _resample_2d(crop_tau, ATLAS_SIZE, ATLAS_SIZE)
    tile_tau = make_seamless_torus_faithful(rs_tau, seed=53, tilt_strength=0.68)
    tau_max = float(np.percentile(tile_tau, 99.85))
    return tile_tau, {
        "name": "波状云层 (PhotoPairWaveBank)",
        "source": str(d),
        "crop": [int(dy + 56), int(dy + 1104), int(dx + 16), int(dx + 1064)],
        "tauMin": round(float(tile_tau.min()), 4),
        "tauP50": round(float(np.percentile(tile_tau, 50.0)), 4),
        "tauP95": round(float(np.percentile(tile_tau, 95.0)), 4),
        "tauMax": round(tau_max, 4),
        "license": "LOCAL_PREVIEW_ONLY (verify reference-original.jpg before release)",
    }


def load_ue59_cloud_bank() -> tuple[np.ndarray, dict[str, Any]]:
    """UE 5.9 `之前的云带` (ReferenceCloudVertical) — single bold sweeping diagonal band with wide blue-sky corridor."""
    d = UE59_DIR / "ReferenceCloudVertical"
    tau_full = np.load(d / "optical-depth.npy").astype(np.float32)  # (440, 772)
    # Exclude faded black outer frame and bottom flat extrapolation skirt (y > 356).
    crop = tau_full[16:356, 28:736]  # (340, 708), native aspect ~ 1 : 2.08

    # Mild horizontal-only tilt balancing while keeping strong genuine optical-depth contrast.
    w = crop.shape[1]
    xn = np.linspace(-0.5, 0.5, w, dtype=np.float32)[None, :]
    col_mean = crop.mean(axis=0)
    slope = float(np.polyfit(xn[0], col_mean, 1)[0])
    gain = 1.0 / np.clip(1.0 + (slope / max(0.25, float(col_mean.mean()))) * xn * 0.26, 0.78, 1.45)
    bal = np.maximum(0.0, crop * gain)

    # Generous sweeping band height (700 px) with soft organic top/bottom fade (zero straight cutoff edge!).
    strip_h = 700
    strip = _resample_2d(bal, strip_h, ATLAS_SIZE)
    strip_x = _make_seamless_1d_vp(strip, axis=1, seed=89, band_frac=0.28, wobble_frac=0.055, vp_damp=0.72)

    yy = np.linspace(0.0, 1.0, strip_h, dtype=np.float32)[:, None]
    wob_top = _periodic_fbm_1d(ATLAS_SIZE, seed=131, freqs=(2, 3, 5, 9, 15))[None, :] * 0.11
    wob_bot = _periodic_fbm_1d(ATLAS_SIZE, seed=173, freqs=(2, 3, 6, 10, 17))[None, :] * 0.11
    env_top = _smoothstep(0.02, 0.30, yy + wob_top)
    env_bot = _smoothstep(0.02, 0.32, (1.0 - yy) + wob_bot)
    # Soft fibrous erosion on outer fringe so top edge dissolves into wispy tufts, never a straight line.
    edge_mask = np.minimum(env_top, env_bot)
    strip_norm = strip_x / max(1e-5, float(np.percentile(strip_x, 98.0)))
    fibrous_gate = _smoothstep((1.0 - edge_mask) * 0.55, (1.0 - edge_mask) * 0.55 + 0.45, strip_norm)
    strip_feathered = strip_x * edge_mask * (0.35 + 0.65 * fibrous_gate)

    canvas = np.zeros((ATLAS_SIZE, ATLAS_SIZE), dtype=np.float32)
    y0 = (ATLAS_SIZE - strip_h) // 2
    canvas[y0 : y0 + strip_h, :] = strip_feathered

    # Add a gentle periodic vertical meander so the band sweeps naturally across the sky dome (never straight blinds!).
    yy_g, xx_g = np.meshgrid(np.arange(ATLAS_SIZE, dtype=np.float32), np.arange(ATLAS_SIZE, dtype=np.float32), indexing="ij")
    ax = 2.0 * math.pi * xx_g / ATLAS_SIZE
    dy = 82.0 * np.sin(ax + 0.55) + 34.0 * np.cos(2.0 * ax - 0.8)
    canvas = np.maximum(0.0, map_coordinates(canvas, [(yy_g + dy) % ATLAS_SIZE, xx_g], order=1, mode="wrap"))

    tau_max = float(np.percentile(canvas[canvas > 0.02], 99.85)) if np.any(canvas > 0.02) else 1.0
    return canvas, {
        "name": "之前的云带 (ReferenceCloudVertical)",
        "source": str(d),
        "crop": [16, 356, 28, 736],
        "tauMin": round(float(canvas.min()), 4),
        "tauP50": round(float(np.percentile(canvas, 50.0)), 4),
        "tauP95": round(float(np.percentile(canvas, 95.0)), 4),
        "tauMax": round(tau_max, 4),
        "license": "LOCAL_PREVIEW_ONLY (verify original photo license before release)",
    }


def _project_vdb_vertical(vdb_path: Path, stride: int = 1) -> np.ndarray:
    grid, _meta = vdbReader.load_vdb_grid(vdb_path, downsample_stride=stride)
    thin_axis = int(np.argmin(grid.shape))
    col = grid.sum(axis=thin_axis, dtype=np.float32)
    nz_peak = float(np.percentile(col[col > 0], 99.6)) if np.any(col > 0) else 1.0
    col = np.clip(col / max(1e-6, nz_peak), 0.0, 1.25)
    hy = np.hanning(col.shape[0]).astype(np.float32)
    hx = np.hanning(col.shape[1]).astype(np.float32)
    env = np.minimum(1.0, (hy[:, None] ** 0.25) * (hx[None, :] ** 0.25) * 1.45)
    return col * env


def _stamp_toroidal(canvas: np.ndarray, patch: np.ndarray, cx: int, cy: int, weight: float) -> None:
    n = canvas.shape[0]
    ph, pw = patch.shape
    ys = (np.arange(ph) + (cy - ph // 2)) % n
    xs = (np.arange(pw) + (cx - pw // 2)) % n
    sub = canvas[np.ix_(ys, xs)]
    add = patch * weight
    canvas[np.ix_(ys, xs)] = np.maximum(sub, add) + 0.28 * np.minimum(sub, add)


def _dom_streak_angle_deg(arr: np.ndarray, sigma: float = 2.5) -> tuple[float, float]:
    """Return dominant streak tangent angle in [-90, 90) deg (image x=col, y=row) and coherence [0, 1]."""
    s = gaussian_filter(arr.astype(np.float32), sigma=sigma)
    gy, gx = np.gradient(s)
    jxx = float((gx * gx).mean())
    jyy = float((gy * gy).mean())
    jxy = float((gx * gy).mean())
    grad_ang = 0.5 * math.atan2(2.0 * jxy, jxx - jyy)
    tang_ang = grad_ang + 0.5 * math.pi
    deg = ((math.degrees(tang_ang) + 90.0) % 180.0) - 90.0
    l1 = 0.5 * (jxx + jyy + math.hypot(jxx - jyy, 2.0 * jxy))
    l2 = 0.5 * (jxx + jyy - math.hypot(jxx - jyy, 2.0 * jxy))
    coh = (l1 - l2) / max(1e-12, l1 + l2)
    return deg, coh


def load_brandon_cirrus_tile(target_streak_deg: float = -20.0) -> tuple[np.ndarray, dict[str, Any]]:
    """Project Brandon-Cirrus VDBs aligned along a single prevailing jet-stream wind direction (no X-crossing mirrors)."""
    picks = [
        ("Cirrus_A", "cirrus_A_.0008.vdb", 1),
        ("Cirrus_A", "cirrus_A_.0032.vdb", 1),
        ("Cirrus_B", "cirrus_B_.0005.vdb", 1),
        ("Cirrus_B", "cirrus_B_.0028.vdb", 1),
        ("Cirrus_C", "cirrus_C_.0012.vdb", 2),
        ("Cirrus_C", "cirrus_C_.0038.vdb", 2),
    ]
    stamps: list[tuple[str, np.ndarray, float]] = []
    for sub, fname, stride in picks:
        fp = BRANDON_DIR / sub / fname
        if fp.is_file():
            col = _project_vdb_vertical(fp, stride=stride)
            raw_deg, raw_coh = _dom_streak_angle_deg(col, sigma=2.5)
            stamps.append((f"{sub}/{fname}", col, raw_deg))
            print(
                f"  VDB projected {sub}/{fname}: {col.shape} max={col.max():.3f} "
                f"raw_deg={raw_deg:+.1f} coh={raw_coh:.2f}"
            )

    if not stamps:
        raise FileNotFoundError(f"No Brandon-Cirrus VDBs found under {BRANDON_DIR}")

    canvas = np.zeros((ATLAS_SIZE, ATLAS_SIZE), dtype=np.float32)
    # All filaments share one coherent jet-stream wind heading (target_streak_deg +- 3.5 deg),
    # with zero horizontal mirroring (prevents unphysical +-70 deg X-cross streaks!).
    placements = [
        (0, 170, 210, 560, -2.5, 0.94),
        (2, 620, 145, 640, +1.8, 1.00),
        (4, 340, 515, 660, -1.2, 0.96),
        (1, 830, 430, 580, +3.0, 0.90),
        (3, 145, 785, 610, -2.0, 0.95),
        (5, 755, 835, 650, +1.5, 0.98),
        (0, 485, 330, 450, +2.6, 0.72),
        (2, 915, 115, 490, -3.2, 0.78),
        (1, 515, 725, 480, +0.9, 0.80),
        (3, 275, 955, 460, -1.8, 0.75),
        (4, 955, 615, 510, +2.2, 0.70),
        (0, 75, 460, 420, -2.8, 0.66),
    ]
    for idx, cx, cy, target_max, jitter_deg, w in placements:
        _name, base, raw_deg = stamps[idx % len(stamps)]
        scale = target_max / float(max(base.shape))
        # Raw VDB projections are elongated vertically (axis 0); stretch gently along the streak axis.
        patch = zoom(base, (scale * 1.16, scale * 0.84), order=1, mode="constant", cval=0.0)
        # In scipy.ndimage.rotate(arr, angle) with axes=(1, 0), positive angle rotates +x toward -y (decreases atan2(y, x)).
        rot_deg = raw_deg - (target_streak_deg + jitter_deg)
        rot_deg = ((rot_deg + 90.0) % 180.0) - 90.0
        patch = rotate(patch, rot_deg, reshape=True, order=1, mode="constant", cval=0.0)
        _stamp_toroidal(canvas, np.clip(patch, 0.0, 1.25), cx, cy, w)

    # Very subtle long-wavelength sinusoidal jet-stream flow curve (keeps streaks parallel & graceful).
    yy, xx = np.meshgrid(np.arange(ATLAS_SIZE, dtype=np.float32), np.arange(ATLAS_SIZE, dtype=np.float32), indexing="ij")
    ax = 2.0 * math.pi * xx / ATLAS_SIZE
    ay = 2.0 * math.pi * yy / ATLAS_SIZE
    dx = 7.0 * np.sin(ay + 0.7) + 3.0 * np.cos(2.0 * ax - ay)
    dy = 9.0 * np.cos(ax - 0.4) + 3.5 * np.sin(2.0 * ax + ay)
    canvas = np.maximum(0.0, map_coordinates(canvas, [(yy + dy) % ATLAS_SIZE, (xx + dx) % ATLAS_SIZE], order=1, mode="wrap"))
    final_deg, final_coh = _dom_streak_angle_deg(canvas, sigma=3.0)
    print(f"  aligned [BrandonCirrus A]: streak_deg={final_deg:+.1f} (target {target_streak_deg:+.1f}) coh={final_coh:.3f}")
    tau_max = float(np.percentile(canvas[canvas > 0.01], 99.8)) if np.any(canvas > 0.01) else 1.0
    return canvas, {
        "name": "Brandon-Cirrus Fluid VDB",
        "sources": [s[0] for s in stamps],
        "streakDeg": round(final_deg, 2),
        "coherence": round(final_coh, 3),
        "tauMax": round(tau_max, 4),
        "activeFrac": round(float((canvas > 0.03).mean()), 4),
        "tauP95": round(float(np.percentile(canvas, 95.0)), 4),
        "license": "LOCAL_PREVIEW_ONLY (verify Brandon-Cirrus commercial license before release)",
    }


def _check_seam_ratio(tile: np.ndarray, label: str) -> None:
    dx_int = float(np.abs(tile[:, 1:] - tile[:, :-1]).mean())
    dx_wrap = float(np.abs(tile[:, 0] - tile[:, -1]).mean())
    dy_int = float(np.abs(tile[1:, :] - tile[:-1, :]).mean())
    dy_wrap = float(np.abs(tile[0, :] - tile[-1, :]).mean())
    print(
        f"  seam [{label}]: wrapX={dx_wrap:.5f} (int={dx_int:.5f}, ratio={dx_wrap/max(1e-6,dx_int):.2f}x) | "
        f"wrapY={dy_wrap:.5f} (int={dy_int:.5f}, ratio={dy_wrap/max(1e-6,dy_int):.2f}x)"
    )


def _encode_sqrt_u8(arr: np.ndarray, tau_max: float) -> np.ndarray:
    norm = np.clip(arr / max(1e-6, tau_max), 0.0, 1.0)
    return np.clip(np.round(np.sqrt(norm) * 255.0), 0, 255).astype(np.uint8)


def main() -> None:
    parser = argparse.ArgumentParser(description="Pack all 3 UE59 high-cloud fields + Brandon-Cirrus VDB into 1024^2 RGBA8.")
    parser.add_argument("--preview", type=str, default="", help="Optional path to save 2x2 tiled preview PNG.")
    parser.add_argument("--reuse-vdb", action="store_true", help="Reuse cached alpha (Brandon-Cirrus) channel.")
    args = parser.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    raw_path = OUT_DIR / "high_clouds_1024.rgba8"
    man_path = OUT_DIR / "high_clouds_manifest.json"

    print("Loading UE59 PhotoPairFeatherVeil (丝缕薄云 -> R)...")
    feather_tau, feather_meta = load_ue59_feather()
    _check_seam_ratio(feather_tau, "FeatherVeil R")

    print("Loading UE59 PhotoPairWaveBank (波状云层 -> G)...")
    wave_tau, wave_meta = load_ue59_wave()
    _check_seam_ratio(wave_tau, "WaveBank G")

    print("Loading UE59 ReferenceCloudVertical (之前的云带 -> B)...")
    bank_tau, bank_meta = load_ue59_cloud_bank()
    _check_seam_ratio(bank_tau, "CloudBank B")

    if args.reuse_vdb and raw_path.is_file() and man_path.is_file():
        old_rgba = np.frombuffer(raw_path.read_bytes(), dtype=np.uint8).reshape(ATLAS_SIZE, ATLAS_SIZE, 4)
        a_u8 = old_rgba[:, :, 3].copy()
        cirrus_meta = json.loads(man_path.read_text(encoding="utf-8"))["channels"]["A_brandonCirrus"]
        print("Reused cached Brandon-Cirrus alpha channel.")
    else:
        print("Projecting Brandon-Cirrus fluid VDBs aligned to FeatherVeil jet stream (VDB 卷云 -> A)...")
        f_deg, f_coh = _dom_streak_angle_deg(feather_tau, sigma=3.0)
        print(f"  reference [FeatherVeil R]: streak_deg={f_deg:+.1f} coh={f_coh:.3f}")
        cirrus_tau, cirrus_meta = load_brandon_cirrus_tile(target_streak_deg=f_deg)
        _check_seam_ratio(cirrus_tau, "BrandonCirrus A")
        a_u8 = _encode_sqrt_u8(cirrus_tau, cirrus_meta["tauMax"])

    r_u8 = _encode_sqrt_u8(feather_tau, feather_meta["tauMax"])
    g_u8 = _encode_sqrt_u8(wave_tau, wave_meta["tauMax"])
    b_u8 = _encode_sqrt_u8(bank_tau, bank_meta["tauMax"])
    rgba = np.stack([r_u8, g_u8, b_u8, a_u8], axis=-1)
    assert rgba.shape == (ATLAS_SIZE, ATLAS_SIZE, 4) and rgba.dtype == np.uint8

    raw_path.write_bytes(rgba.tobytes())
    print(f"Wrote {raw_path} ({raw_path.stat().st_size:,} bytes)")

    manifest = {
        "width": ATLAS_SIZE,
        "height": ATLAS_SIZE,
        "format": "rgba8unorm",
        "encoding": "sqrt(clamp(tau / tauMax, 0, 1)) on all 4 channels (R/G/B/A)",
        "channels": {
            "R_featherVeil": feather_meta,
            "G_waveBank": wave_meta,
            "B_cloudBank": bank_meta,
            "A_brandonCirrus": cirrus_meta,
        },
        "notice": "Isolated local preview atlas. Verify vendor/photo licenses before production release.",
    }
    man_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"Wrote {man_path}")

    if args.preview:
        def tile_2x2(ch: np.ndarray) -> np.ndarray:
            return np.tile(ch, (2, 2))[::4, ::4]

        top = np.concatenate([tile_2x2(r_u8), tile_2x2(g_u8)], axis=1)
        bot = np.concatenate([tile_2x2(b_u8), tile_2x2(a_u8)], axis=1)
        Image.fromarray(np.concatenate([top, bot], axis=0), mode="L").save(args.preview)
        print(f"Saved 2x2 tiled preview to {args.preview}")


if __name__ == "__main__":
    main()
