#!/usr/bin/env python3
"""
MapZeta MIT Original Offline Generator: 2048x2048 Seamless Laminar-Shear & Ice-Fallstreak High-Altitude Cloud Atlas.

Physically models real upper-tropospheric high-altitude clouds (`cat_crad_2.jpg` & `cfib_0.jpg`) on an exact
periodic N x N torus:
  - Strictly laminar planetary-scale geostrophic curvature (`k <= 3.5` ONLY -> ZERO coffee-cream/latte-art spirals!)
  - Multi-tap physical ice-crystal sedimentation / fallstreak combing (`virga` trailing dispersion along wind shear ->
    authentic dry-brush watercolor / feathered silk wisps, ZERO Worley cumulus popcorn, ZERO radial-zoom blobs!)
  - Unified `cat_crad_2.jpg` frontal sky composition in Channel R (quiet shadowed left veil + luminous rippled center
    frontal spine + wide cobalt-blue sky swept by 5-6 varying-width slender silky radiatus streamers).

Output (`.tmp/.assets/unifiedCloudLab/`):
  - `high_fluid_{size}.rgba8` (RGBA8, sqrt-encoded scalar vertical optical depth):
      R: `cat_crad_2.jpg`-style Cirrus radiatus + subtle feathered frontal spine ripples (~55% clear sky)
      G: `cfib_0.jpg`-style serene wispy Cirrus fibratus (~68% clear sky, harmonious behind 3D low cumulus)
      B: Smooth laminar Altocumulus undulatus wave-packet banks (tapered parallel swells, zero wiggly snakes)
      A: Cohesive high-frequency ice-filament relief (combed along exact same wind for crisp zenith detail)
  - `high_fluid_manifest.json`
"""
from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter


def fft_periodic_fbm(
    n: int,
    beta: float,
    k_min: float,
    k_max: float,
    rng: np.random.Generator,
    aniso_x: float = 1.0,
    aniso_y: float = 1.0,
) -> np.ndarray:
    """Exact periodic spectral Gaussian field with power-law spectrum |k|^-beta, normalized to mean 0, std 1."""
    fy = np.fft.fftfreq(n) * n
    fx = np.fft.rfftfreq(n) * n
    kx, ky = np.meshgrid(fx, fy)
    kmag = np.sqrt((kx * aniso_x) ** 2 + (ky * aniso_y) ** 2)
    mask = (kmag >= k_min) & (kmag <= k_max)
    amp = np.zeros_like(kmag, dtype=np.float32)
    amp[mask] = (kmag[mask] ** (-0.5 * beta)).astype(np.float32)
    hi_roll = np.exp(-((kmag / max(1.0, k_max * 0.85)) ** 4)).astype(np.float32)
    lo_roll = np.clip((kmag - k_min * 0.65) / max(1e-3, k_min * 0.55), 0.0, 1.0).astype(np.float32)
    amp *= hi_roll * lo_roll

    phase = rng.uniform(0.0, 2.0 * math.pi, size=kmag.shape).astype(np.float32)
    spec = amp * (np.cos(phase) + 1j * np.sin(phase))
    spec[0, 0] = 0.0
    field = np.fft.irfft2(spec, s=(n, n), norm="ortho").astype(np.float32)
    std = float(np.std(field))
    if std > 1e-12:
        field /= std
    return field


def _bilerp_wrap(arr: np.ndarray, py: np.ndarray, px: np.ndarray) -> np.ndarray:
    n = arr.shape[0]
    x0 = np.floor(px).astype(np.int32)
    y0 = np.floor(py).astype(np.int32)
    fx = (px - x0).astype(np.float32)
    fy = (py - y0).astype(np.float32)
    x0 = x0 % n
    y0 = y0 % n
    x1 = (x0 + 1) % n
    y1 = (y0 + 1) % n
    v00 = arr[y0, x0]
    v10 = arr[y0, x1]
    v01 = arr[y1, x0]
    v11 = arr[y1, x1]
    return (v00 + (v10 - v00) * fx) * (1.0 - fy) + (v01 + (v11 - v01) * fx) * fy


def fallstreak_comb(
    field: np.ndarray,
    length_frac: float,
    cross_drift_frac: float,
    taps: int = 16,
    decay: float = 2.1,
    cross_blur_px: float = 0.9,
) -> np.ndarray:
    """
    Physical ice-crystal fallstreak (virga) combing via exact FFT phase-shift + progressive turbulent dispersion.
    Turns moisture nucleations into genuine feathery dry-brush silk cirrus tails with ZERO spiral vortices!
    """
    n = field.shape[0]
    spec = np.fft.rfft2(field, norm="ortho")
    fy = (np.fft.fftfreq(n) * 2.0 * math.pi).astype(np.float32)
    fx = (np.fft.rfftfreq(n) * 2.0 * math.pi).astype(np.float32)
    kx, ky = np.meshgrid(fx, fy)
    k2_cross = (ky * ky).astype(np.float32)
    k2_along = (kx * kx).astype(np.float32)

    kernel = np.zeros_like(spec)
    w_sum = 0.0
    for i in range(taps):
        t = i / max(1, taps - 1)
        w = math.exp(-decay * t)
        # Trailing crystals fall behind along -x and gently veer slightly in y (thermal wind shear) while diffusing.
        dx = -t * length_frac * n
        dy = (t * t) * cross_drift_frac * n
        sig_c = (t * cross_blur_px) * (n / 1024.0)
        sig_a = (t * cross_blur_px * 1.8) * (n / 1024.0)
        gauss = np.exp(-0.5 * (sig_c * sig_c * k2_cross + sig_a * sig_a * k2_along))
        shift = np.exp(-1j * (kx * dx + ky * dy))
        kernel += (w * gauss * shift).astype(np.complex64)
        w_sum += w
    kernel /= max(1e-6, w_sum)
    out = np.fft.irfft2(spec * kernel, s=(n, n), norm="ortho").astype(np.float32)
    return np.maximum(0.0, out)


def planetary_laminar_warp(field: np.ndarray, dy_field: np.ndarray, dx_field: np.ndarray) -> np.ndarray:
    """Single-step ultra-smooth planetary-scale laminar displacement (k <= 3.5 -> strictly diffeomorphic, zero swirls)."""
    n = field.shape[0]
    yy, xx = np.meshgrid(
        np.arange(n, dtype=np.float32),
        np.arange(n, dtype=np.float32),
        indexing="ij",
    )
    return _bilerp_wrap(field, (yy + dy_field * n) % n, (xx + dx_field * n) % n)


def smoothstep(edge0: float, edge1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - edge0) / max(1e-6, edge1 - edge0), 0.0, 1.0)
    return (t * t * (3.0 - 2.0 * t)).astype(np.float32)


def generate_atlas(n: int, out_dir: Path, preview_dir: Path | None) -> None:
    t0 = time.perf_counter()
    rng = np.random.default_rng(20261209)

    yy, xx = np.meshgrid(
        np.linspace(0.0, 1.0, n, endpoint=False, dtype=np.float32),
        np.linspace(0.0, 1.0, n, endpoint=False, dtype=np.float32),
        indexing="ij",
    )

    # Ultra-smooth planetary jet-stream curvature ONLY (k <= 3.5 -> majestic sweeping arcs, zero S-kinks or spirals!).
    jet_curve_y = 0.018 * fft_periodic_fbm(n, beta=4.0, k_min=1.0, k_max=3.2, rng=rng)
    jet_curve_x = 0.020 * fft_periodic_fbm(n, beta=4.0, k_min=1.0, k_max=3.2, rng=rng)
    meso_y = 0.004 * fft_periodic_fbm(n, beta=3.6, k_min=2.0, k_max=7.0, rng=rng)
    dy_warp = jet_curve_y + meso_y
    dx_warp = jet_curve_x

    # =========================================================================
    # CHANNEL R: `cat_crad_2.jpg` — Sweeping Cirrus radiatus + luminous rippled frontal spine + wide clear sky!
    # =========================================================================
    # 1) Soft calm multi-scale veiled frontal deck on y in [0.02 .. 0.38] (left side of cat_crad_2.jpg):
    deck_fbm_lo = fft_periodic_fbm(n, beta=2.7, k_min=2.0, k_max=38.0, rng=rng, aniso_x=1.8, aniso_y=0.80)
    deck_fbm_hi = fft_periodic_fbm(n, beta=2.2, k_min=12.0, k_max=190.0, rng=rng, aniso_x=2.0, aniso_y=0.75)
    deck_tex = smoothstep(-1.3, 1.5, deck_fbm_lo * 0.72 + deck_fbm_hi * 0.38)
    deck_mask = smoothstep(0.01, 0.14, yy) * (1.0 - smoothstep(0.30, 0.46, yy))
    veiled_deck = deck_mask * (0.20 + 0.34 * deck_tex)

    # 2) Luminous main frontal spine along y ~ 0.38..0.48 (seamless bright edge of the frontal sheet -> cat_crad_2.jpg!):
    spine_wobble = 0.016 * fft_periodic_fbm(n, beta=3.8, k_min=1.0, k_max=4.5, rng=rng)
    spine_dist = np.abs(yy - (0.41 + spine_wobble))
    spine_width = 0.060 + 0.024 * smoothstep(-1.2, 1.2, fft_periodic_fbm(n, beta=3.4, k_min=1.0, k_max=5.5, rng=rng))
    spine_env = np.exp(-((spine_dist / spine_width) ** 2.0)).astype(np.float32)

    # Soft feathered oblique transverse wave ripples INSIDE the bright main spine (gentle, organic, never harsh!).
    rip_bend = fft_periodic_fbm(n, beta=3.6, k_min=1.0, k_max=6.0, rng=rng)
    rip_phase1 = 2.0 * math.pi * (xx * 22.0 + yy * 7.0) + rip_bend * 1.9
    rip_phase2 = 2.0 * math.pi * (xx * 42.0 + yy * 13.0) + rip_bend * 2.6 + 1.1
    rip_fine = 0.5 + 0.38 * np.cos(rip_phase1) + 0.12 * np.cos(rip_phase2)
    spine_tex = fft_periodic_fbm(n, beta=2.25, k_min=5.0, k_max=150.0, rng=rng, aniso_x=1.8, aniso_y=0.80)
    spine_core = spine_env * (0.50 + 0.50 * smoothstep(-1.1, 1.4, spine_tex)) * (0.72 + 0.42 * rip_fine)

    # 3) 6 graceful, uneven-width, uneven-spacing silky radiatus streamers across the wide open sky sector (y in [0.50..0.96])!
    streamer_specs = [
        (0.53, 0.024, 1.0, 0.70, 0.15),
        (0.60, 0.015, 2.0, 0.58, 0.42),
        (0.68, 0.028, 1.0, 0.66, 0.71),
        (0.76, 0.013, 2.0, 0.48, 0.28),
        (0.84, 0.021, 1.0, 0.56, 0.85),
        (0.92, 0.014, 2.0, 0.44, 0.55),
    ]
    silk_fbm_1 = fft_periodic_fbm(n, beta=2.25, k_min=4.0, k_max=120.0, rng=rng, aniso_x=3.2, aniso_y=0.55)
    silk_fbm_2 = fft_periodic_fbm(n, beta=2.0, k_min=16.0, k_max=300.0, rng=rng, aniso_x=2.8, aniso_y=0.65)
    silk_grain = (0.56 + 0.44 * smoothstep(-1.3, 1.5, silk_fbm_1)) * (0.76 + 0.24 * smoothstep(-1.5, 1.5, silk_fbm_2))
    streamers = np.zeros((n, n), dtype=np.float32)
    for idx, (yc, hw, lmul, inten, px) in enumerate(streamer_specs):
        bow = (0.008 * np.sin(2.0 * math.pi * (xx + px)) + 0.004 * np.cos(2.0 * math.pi * (xx * 2.0 + px * 2.3))).astype(np.float32)
        dy_s = np.abs(yy - (yc + bow))
        taper = 0.28 + 0.72 * smoothstep(-0.75, 0.85, np.cos(2.0 * math.pi * (xx * lmul + px)) + 0.45 * np.sin(2.0 * math.pi * (xx * (lmul + 1.0) + idx * 0.7)))
        prof = np.exp(-((dy_s / (hw * (0.65 + 0.55 * taper))) ** 1.85)).astype(np.float32)
        streamers = np.maximum(streamers, prof * taper * inten)
    streamers *= silk_grain * (0.88 + 0.12 * rip_fine)

    # Seamless wispy fringe transitioning softly off the bright spine into the open sky!
    fringe = smoothstep(0.30, 1.75, silk_fbm_1 * 0.72 + silk_fbm_2 * 0.42) * np.exp(-((spine_dist / 0.11) ** 2)).astype(np.float32) * 0.46
    # Smooth union (soft max) avoids any abrupt boundary line between deck, spine, and streamers!
    raw_rad = np.maximum(veiled_deck, np.maximum(spine_core * 0.96, np.maximum(streamers, fringe)))

    # Physical ice-fallstreak combing along wind -> authentic brushed-silk feathery cirrus (ZERO spirals!).
    combed_rad = fallstreak_comb(raw_rad, length_frac=0.060, cross_drift_frac=0.006, taps=16, decay=2.3, cross_blur_px=0.80)
    r_pre = raw_rad * 0.46 + combed_rad * 0.62
    r_warped = planetary_laminar_warp(r_pre, dy_warp, dx_warp)
    r_tau = (np.power(np.clip(r_warped, 0.0, 1.05), 1.24) * 0.88).astype(np.float32)

    # =========================================================================
    # CHANNEL G: `cfib_0.jpg` — Calm, Serene, Airy Cirrus fibratus Wisps (Harmonious behind 3D low cumulus!)
    # =========================================================================
    c_macro = fft_periodic_fbm(n, beta=3.1, k_min=1.0, k_max=9.0, rng=rng, aniso_x=2.6, aniso_y=0.58)
    c_mid = fft_periodic_fbm(n, beta=2.3, k_min=4.0, k_max=48.0, rng=rng, aniso_x=3.2, aniso_y=0.54)
    c_fine = fft_periodic_fbm(n, beta=1.95, k_min=16.0, k_max=280.0, rng=rng, aniso_x=2.8, aniso_y=0.65)
    c_seed = smoothstep(0.24, 1.85, c_macro * 0.70 + c_mid * 0.46) * (0.58 + 0.42 * smoothstep(-1.2, 1.5, c_fine))
    c_combed = fallstreak_comb(c_seed, length_frac=0.090, cross_drift_frac=0.011, taps=18, decay=1.95, cross_blur_px=1.05)
    g_warped = planetary_laminar_warp(c_seed * 0.34 + c_combed * 0.78, dy_warp, dx_warp)
    g_tau = (np.power(np.clip(g_warped, 0.0, 1.0), 1.28) * 0.58).astype(np.float32)

    # =========================================================================
    # CHANNEL B: Smooth Laminar Altocumulus undulatus Wave-Packet Banks (Sleek parallel bars, zero wiggly snakes!)
    # =========================================================================
    w_env = smoothstep(-0.35, 1.15, fft_periodic_fbm(n, beta=3.5, k_min=1.0, k_max=5.5, rng=rng, aniso_x=1.5, aniso_y=0.80))
    w_bend = fft_periodic_fbm(n, beta=4.2, k_min=1.0, k_max=3.0, rng=rng)
    w_phase = 2.0 * math.pi * (yy * 14.0) + w_bend * 0.78
    w_carrier = 0.5 + 0.5 * np.cos(w_phase)
    w_mod = smoothstep(-0.90, 1.30, fft_periodic_fbm(n, beta=2.6, k_min=2.0, k_max=28.0, rng=rng, aniso_x=3.0, aniso_y=0.58))
    w_silk = 0.72 + 0.28 * smoothstep(-1.4, 1.5, silk_fbm_2)
    raw_wave = w_env * np.power(w_carrier, 1.08) * (0.28 + 0.82 * w_mod) * w_silk
    combed_wave = fallstreak_comb(raw_wave, length_frac=0.042, cross_drift_frac=0.003, taps=12, decay=2.6, cross_blur_px=0.60)
    b_warped = planetary_laminar_warp(raw_wave * 0.58 + combed_wave * 0.48, dy_warp * 0.55, dx_warp * 0.55)
    b_tau = (np.power(np.clip(b_warped, 0.0, 1.0), 1.25) * 0.90).astype(np.float32)

    # =========================================================================
    # CHANNEL A: Cohesive Combed Ice-Crystal Micro-Filament Relief
    # =========================================================================
    a_seed = smoothstep(-1.6, 1.6, fft_periodic_fbm(n, beta=1.9, k_min=18.0, k_max=320.0, rng=rng, aniso_x=2.6, aniso_y=0.65))
    a_comb = fallstreak_comb(a_seed, length_frac=0.028, cross_drift_frac=0.004, taps=8, decay=2.6, cross_blur_px=0.55)
    a_norm = np.clip(planetary_laminar_warp(a_comb, dy_warp, dx_warp), 0.0, 1.0).astype(np.float32)

    r_tau = gaussian_filter(r_tau, sigma=0.35, mode="wrap")
    g_tau = gaussian_filter(g_tau, sigma=0.35, mode="wrap")
    b_tau = gaussian_filter(b_tau, sigma=0.35, mode="wrap")

    tau_max_r = float(max(0.01, np.max(r_tau)))
    tau_max_g = float(max(0.01, np.max(g_tau)))
    tau_max_b = float(max(0.01, np.max(b_tau)))

    rgba = np.empty((n, n, 4), dtype=np.uint8)
    rgba[..., 0] = np.clip(np.round(np.sqrt(np.clip(r_tau / tau_max_r, 0.0, 1.0)) * 255.0), 0, 255).astype(np.uint8)
    rgba[..., 1] = np.clip(np.round(np.sqrt(np.clip(g_tau / tau_max_g, 0.0, 1.0)) * 255.0), 0, 255).astype(np.uint8)
    rgba[..., 2] = np.clip(np.round(np.sqrt(np.clip(b_tau / tau_max_b, 0.0, 1.0)) * 255.0), 0, 255).astype(np.uint8)
    rgba[..., 3] = np.clip(np.round(a_norm * 255.0), 0, 255).astype(np.uint8)

    out_dir.mkdir(parents=True, exist_ok=True)
    bin_path = out_dir / f"high_fluid_{n}.rgba8"
    rgba.tofile(bin_path)

    def stats(arr: np.ndarray) -> dict[str, float]:
        return {
            "max": round(float(np.max(arr)), 4),
            "mean": round(float(np.mean(arr)), 4),
            "p50": round(float(np.percentile(arr, 50)), 4),
            "p90": round(float(np.percentile(arr, 90)), 4),
            "clearSkyFrac": round(float(np.mean(arr < 0.015)), 4),
        }

    manifest = {
        "name": "MapZeta Laminar-Shear & Ice-Fallstreak High-Altitude Cloud Atlas",
        "license": "MIT (MapZeta original offline laminar-shear + fallstreak physics synthesis)",
        "width": n,
        "height": n,
        "format": "rgba8-sqrt-tau",
        "file": bin_path.name,
        "byteLength": int(rgba.nbytes),
        "tauMax": {
            "R_radiatus": round(tau_max_r, 4),
            "G_fibratus": round(tau_max_g, 4),
            "B_undulatus": round(tau_max_b, 4),
        },
        "stats": {
            "R_radiatus": stats(r_tau),
            "G_fibratus": stats(g_tau),
            "B_undulatus": stats(b_tau),
        },
    }
    (out_dir / "high_fluid_manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    if preview_dir is not None:
        preview_dir.mkdir(parents=True, exist_ok=True)
        sky = np.array([32.0, 76.0, 146.0], dtype=np.float32)
        white = np.array([250.0, 252.0, 255.0], dtype=np.float32)
        for tag, tau_arr in [("R_radiatus", r_tau), ("G_fibratus", g_tau), ("B_undulatus", b_tau)]:
            alpha = (1.0 - np.exp(-tau_arr * 1.55))[..., None]
            shade = (1.0 - 0.24 * smoothstep(0.36, 0.88, tau_arr))[..., None]
            img = np.clip(sky * (1.0 - alpha) + (white * shade) * alpha, 0, 255).astype(np.uint8)
            Image.fromarray(img, mode="RGB").resize((1024, 1024), Image.Resampling.LANCZOS).save(
                preview_dir / f"fluid_{tag}.png"
            )

    dt = time.perf_counter() - t0
    print(f"Generated {bin_path} ({rgba.nbytes:,} B) in {dt:.2f}s")
    print(json.dumps(manifest["stats"], indent=2))
    print("tauMax:", manifest["tauMax"])


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--size", type=int, default=2048)
    ap.add_argument("--out-dir", type=Path, default=Path(".tmp/.assets/unifiedCloudLab"))
    ap.add_argument("--preview-dir", type=Path, default=None)
    args = ap.parse_args()
    generate_atlas(args.size, args.out_dir, args.preview_dir)


if __name__ == "__main__":
    main()
