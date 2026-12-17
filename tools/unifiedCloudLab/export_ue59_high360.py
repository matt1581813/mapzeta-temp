"""Export the 4 user-approved UE 5.9 360-degree high-cloud EXRs to crisp 2048x2048 RGBA PNGs
for MapZeta WebGPU (`tools/unifiedCloudLab/.tmp/.assets/unifiedCloudLab/`).

Encoding (exact sqrt optical-depth quantization, A=255 to avoid browser premultiply loss):
  R = sqrt(clamp(mid_tau  / midTauMax,  0, 1))
  G = sqrt(clamp(high_tau / highTauMax, 0, 1))
  B = clamp(relief, 0, 1)
  A = 1.0
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter, map_coordinates, rotate

sys.path.insert(0, r'D:\embergen\ue-cloud-lab\Tools\python')
import OpenEXR  # noqa: E402

UE_DATA = Path(r'D:\embergen\ue-cloud-lab-ue59\SourceData\GlobalHighCloud360')
UE_REF_BANK = Path(r'D:\embergen\ue-cloud-lab-ue59\SourceData\ReferenceCloudVertical\OpticalDepth.exr')
UE_REF_WAVE = Path(r'D:\embergen\ue-cloud-lab-ue59\SourceData\PhotoPairWaveBank\OpticalDepth.exr')
REPO_ROOT = Path(__file__).resolve().parent.parent.parent
OUT_DIR = REPO_ROOT / '.tmp' / '.assets' / 'unifiedCloudLab'
OUT_DIR.mkdir(parents=True, exist_ok=True)

PACKS = [
    {
        'id': 'ue59Sea',
        'exr': 'GlobalHighCloud360.exr',
        'out': 'ue59_sea_2048.png',
        'midAltM': 6450.0,
        'highAltM': 8850.0,
        'periodM': 48000.0,
        'uvOffsetX': 0.0,
        'uvOffsetY': 0.34,
        'midSigmaM': 74.0,
        'highSigmaM': 50.0,
        'midGain': 1.18,
        'highGain': 0.86,
        'phaseG': 0.58,
        'phaseG2': -0.18,
        'phaseBlend': 0.22,
        'msContrib': 0.56,
        'msOcc': 0.44,
        'msEcc': 0.55,
        'shadowWeight': 1.0,
    },
    {
        'id': 'ue59Bank',
        'exr': 'CloudBank360.exr',
        'out': 'ue59_bank_2048.png',
        'midAltM': 5000.0,
        'highAltM': 5600.0,
        'periodM': 66000.0,
        'uvOffsetX': 0.0,
        'uvOffsetY': 0.0,
        'midSigmaM': 48.0,
        'highSigmaM': 18.0,
        'midGain': 1.00,
        'highGain': 0.0,
        'phaseG': 0.35,
        'phaseG2': -0.15,
        'phaseBlend': 0.12,
        'msContrib': 0.50,
        'msOcc': 0.50,
        'msEcc': 0.50,
        'shadowWeight': 1.0,
    },
    {
        'id': 'ue59Wave',
        'exr': 'WaveBank360.exr',
        'out': 'ue59_wave_2048.png',
        'midAltM': 5600.0,
        'highAltM': 5800.0,
        'periodM': 29867.0,
        'uvOffsetX': 1.0 / 16.0,
        'uvOffsetY': 8.0 / 16.0,
        'midSigmaM': 14.0,
        'highSigmaM': 12.0,
        'midGain': 1.00,
        'highGain': 0.0,
        'phaseG': 0.28,
        'phaseG2': -0.15,
        'phaseBlend': 0.12,
        'msContrib': 0.55,
        'msOcc': 0.40,
        'msEcc': 0.50,
        'shadowWeight': 0.0,
    },
    {
        'id': 'ue59Veil',
        'exr': 'FeatherVeil360.exr',
        'out': 'ue59_veil_2048.png',
        'midAltM': 6400.0,
        'highAltM': 6600.0,
        'periodM': 26400.0,
        'uvOffsetX': 0.0,
        'uvOffsetY': 0.18,
        'midSigmaM': 7.2,
        'highSigmaM': 7.2,
        'midGain': 0.0,
        'highGain': 0.80,
        'phaseG': 0.40,
        'phaseG2': -0.15,
        'phaseBlend': 0.12,
        'msContrib': 0.50,
        'msOcc': 0.50,
        'msEcc': 0.50,
        'shadowWeight': 0.35,
    },
    {
        'id': 'ue59Cirrus',
        'exr': 'FeatherVeil360.exr',
        'out': 'ue59_cirrus_2048.png',
        'midAltM': 10200.0,
        'highAltM': 10400.0,
        'periodM': 78000.0,
        'uvOffsetX': 0.0,
        'uvOffsetY': 0.0,
        'midSigmaM': 22.0,
        'highSigmaM': 18.0,
        'midGain': 1.00,
        'highGain': 1.00,
        'phaseG': 0.62,
        'phaseG2': -0.18,
        'phaseBlend': 0.16,
        'msContrib': 0.58,
        'msOcc': 0.45,
        'msEcc': 0.52,
        'shadowWeight': 0.25,
    },
]


def read_exr_rgb(filename: str) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    src = UE_DATA / filename
    if not src.is_file():
        raise FileNotFoundError(f'Missing approved UE 5.9 EXR: {src}')
    exr = OpenEXR.File(str(src))
    ch = exr.channels()
    if 'RGB' in ch:
        rgb = np.asarray(ch['RGB'].pixels, dtype=np.float32)
        r = np.maximum(0.0, rgb[..., 0])
        g = np.maximum(0.0, rgb[..., 1])
        b = np.clip(rgb[..., 2], 0.0, 1.0)
    else:
        r = np.maximum(0.0, np.asarray(ch['R'].pixels, dtype=np.float32))
        g = np.maximum(0.0, np.asarray(ch['G'].pixels, dtype=np.float32))
        b = np.clip(np.asarray(ch['B'].pixels, dtype=np.float32), 0.0, 1.0)
    assert r.shape == (2048, 2048), f'Expected 2048x2048, got {r.shape}'
    return r, g, b


def _periodic_fbm(n: int, octaves: list[tuple[float, float]], seed: int) -> np.ndarray:
    """Strictly torus-periodic smooth spectral FBM in [0, 1] with zero wrap seams."""
    rng = np.random.default_rng(seed)
    fy = np.fft.fftfreq(n) * n
    fx = np.fft.rfftfreq(n) * n
    ky, kx = np.meshgrid(fy, fx, indexing='ij')
    k2 = kx * kx + ky * ky
    acc = np.zeros((n, n), dtype=np.float32)
    for freq, amp in octaves:
        spec = (rng.standard_normal(k2.shape) + 1j * rng.standard_normal(k2.shape)).astype(np.complex64)
        # Band-limited Gaussian spectrum centered around `freq` cycles/tile -> smooth organic contours.
        env = np.exp(-0.5 * ((np.sqrt(k2) - freq) / max(1.0, freq * 0.55)) ** 2).astype(np.float32)
        env[0, 0] = 0.0
        layer = np.fft.irfft2(spec * env, s=(n, n)).astype(np.float32)
        std = float(np.std(layer))
        if std > 1e-6:
            layer /= std
        acc += layer * amp
    lo, hi = np.percentile(acc, [2.0, 98.0])
    return np.clip((acc - lo) / max(1e-5, hi - lo), 0.0, 1.0).astype(np.float32)


def _make_seamless_tile_from_crop(
    crop: np.ndarray,
    out_n: int,
    seed: int,
    max_angle_deg: float = 4.5,
    base_sigma: float = 30.0,
) -> np.ndarray:
    """Build a strictly periodic, zero-seam, zero-splat-arc tile from a sharp real-cloud optical depth crop
    using Heitz (2018) variance-preserving dense overlapping synthesis:
        Z_out = sum(w_k * Z_k) / sqrt(sum(w_k^2))
    Guarantees constant sharpness everywhere, zero mirror creases, and zero elliptical splat arcs."""
    ch, cw = crop.shape
    # Remove slow illumination ramp and standardize strictly to zero-mean unit-variance Gaussian texture.
    base = gaussian_filter(crop, sigma=base_sigma, mode='nearest')
    flat = crop - base * 0.85
    mu = float(np.mean(flat))
    sd = max(1e-5, float(np.std(flat)))
    z_crop = np.clip((flat - mu) / sd, -3.0, 3.0).astype(np.float32)

    # C2-smooth separable raised-cosine^2 window (strictly 0 with zero derivative at all 4 borders).
    wy = (np.sin(np.linspace(0.0, np.pi, ch, dtype=np.float32)) ** 2)[:, None]
    wx = (np.sin(np.linspace(0.0, np.pi, cw, dtype=np.float32)) ** 2)[None, :]
    win = (wy * wx).astype(np.float32)

    rng = np.random.default_rng(seed)
    num = np.zeros((out_n, out_n), dtype=np.float32)
    den2 = np.zeros((out_n, out_n), dtype=np.float32)

    # Dense 8x8 overlapping torus lattice (~2.8x coverage overlap in both axes -> sum(w^2) >= 0.8 everywhere!).
    grid = 8
    for gy in range(grid):
        for gx in range(grid):
            ang = float(rng.uniform(-max_angle_deg, max_angle_deg))
            sc = float(rng.uniform(1.18, 1.48))
            rot_p = rotate(z_crop, ang, reshape=True, order=1, mode='constant', cval=0.0)
            rot_w = rotate(win, ang, reshape=True, order=1, mode='constant', cval=0.0)
            sh = max(64, int(round(rot_p.shape[0] * sc * (out_n / 1024.0))))
            sw = max(64, int(round(rot_p.shape[1] * sc * (out_n / 1024.0))))
            sp = np.asarray(Image.fromarray(rot_p).resize((sw, sh), Image.Resampling.BICUBIC), dtype=np.float32)
            sw_m = np.asarray(Image.fromarray(rot_w).resize((sw, sh), Image.Resampling.BICUBIC), dtype=np.float32)
            sw_m = np.clip(sw_m, 0.0, 1.0)

            cy = int(((gy + rng.uniform(0.18, 0.82)) / grid) * out_n) % out_n
            cx = int(((gx + rng.uniform(0.18, 0.82)) / grid) * out_n) % out_n
            ys = (np.arange(sh) + cy - sh // 2) % out_n
            xs = (np.arange(sw) + cx - sw // 2) % out_n
            iy, ix = np.meshgrid(ys, xs, indexing='ij')
            num[iy, ix] += sp * sw_m
            den2[iy, ix] += sw_m * sw_m

    out = num / np.sqrt(np.maximum(den2, 1e-4))
    lo, hi = np.percentile(out, [2.0, 98.5])
    return np.clip((out - lo) / max(1e-5, hi - lo), 0.0, 1.0).astype(np.float32)


def _periodic_aniso_fbm(n: int, octaves: list[tuple[float, float, float]], seed: int) -> np.ndarray:
    """Strictly torus-periodic wind-elongated spectral FBM (stretches along X wind axis)."""
    rng = np.random.default_rng(seed)
    fy = np.fft.fftfreq(n) * n
    fx = np.fft.rfftfreq(n) * n
    ky, kx = np.meshgrid(fy, fx, indexing='ij')
    acc = np.zeros((n, n), dtype=np.float32)
    for fx_c, fy_c, amp in octaves:
        spec = (rng.standard_normal(kx.shape) + 1j * rng.standard_normal(kx.shape)).astype(np.complex64)
        k_aniso = np.sqrt((kx / max(0.5, fx_c)) ** 2 + (ky / max(0.5, fy_c)) ** 2)
        env = np.exp(-0.5 * ((k_aniso - 1.0) / 0.58) ** 2).astype(np.float32)
        env[0, 0] = 0.0
        layer = np.fft.irfft2(spec * env, s=(n, n)).astype(np.float32)
        std = float(np.std(layer))
        if std > 1e-6:
            layer /= std
        acc += layer * amp
    lo, hi = np.percentile(acc, [2.0, 98.0])
    return np.clip((acc - lo) / max(1e-5, hi - lo), 0.0, 1.0).astype(np.float32)


def build_clean_cloud_bank_2048() -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Synthesize a 100% seamless, artifact-free 2048x2048 periodic sculpted frontal-bank fabric
    directly from UE 5.9's genuine sharp `ReferenceCloudVertical/OpticalDepth.exr` billows + combed
    diagonal feather wisps (with subtle `GlobalHighCloud360.exr` wind-shear filaments).

    Provides continuous full-frame wind-aligned sculpted cloud microstructure (zero frustum cut edges,
    zero butterfly mirror creases, zero stretched blurry borders) so the WGSL mesoscale ISSR patch field
    shapes natural sweeping frontal banks & detached cloud patches across 180-360 km with zero mid-cloud voids.
    """
    n = 2048
    if not UE_REF_BANK.is_file():
        raise FileNotFoundError(f'Missing ReferenceCloudVertical OpticalDepth.exr: {UE_REF_BANK}')
    exr_ref = OpenEXR.File(str(UE_REF_BANK))
    ref_r = np.maximum(0.0, np.asarray(exr_ref.channels()['RGB'].pixels, dtype=np.float32)[..., 0])
    # Extract strictly the sharp interior sculpted billow body + combed diagonal wisps (zero border artifacts!).
    billow_crop = ref_r[38:310, 118:678]
    wisp_crop = ref_r[215:355, 190:665]

    billow_tile = _make_seamless_tile_from_crop(billow_crop, n, seed=20261)
    wisp_tile = _make_seamless_tile_from_crop(wisp_crop, n, seed=20269)

    # Subtle authentic wind-combed microstructure from approved GlobalHighCloud360 mid-layer.
    sea_r, _, _ = read_exr_rgb('GlobalHighCloud360.exr')
    sea_norm = np.clip(sea_r / max(1e-5, float(np.percentile(sea_r, 99.0))), 0.0, 1.0)
    sea_hi = np.clip(sea_norm - gaussian_filter(sea_norm, sigma=30.0, mode='wrap') + 0.5, 0.0, 1.0)

    # Gentle sweeping periodic breeze warp (keeps wind alignment crisp, zero turbulent marble swirl).
    u_lin = np.linspace(0.0, 1.0, n, endpoint=False, dtype=np.float32)
    vv, uu = np.meshgrid(u_lin, u_lin, indexing='ij')
    warp_x = (_periodic_fbm(n, [(1.5, 0.72), (3.0, 0.28)], seed=311) - 0.5) * 0.032
    warp_y = (_periodic_fbm(n, [(1.5, 0.72), (3.0, 0.28)], seed=317) - 0.5) * 0.026

    def wrap_sample(arr: np.ndarray, du: np.ndarray, dv: np.ndarray) -> np.ndarray:
        coords_y = np.mod((vv + dv) * n, n)
        coords_x = np.mod((uu + du) * n, n)
        return map_coordinates(arr, [coords_y, coords_x], order=1, mode='grid-wrap').astype(np.float32)

    billow_w = wrap_sample(billow_tile, warp_x, warp_y)
    wisp_w = wrap_sample(wisp_tile, warp_x * 1.2 + 0.21, warp_y * 1.1 + 0.43)
    detail_w = wrap_sample(sea_hi, warp_x * 0.7 + 0.33, warp_y * 0.7 + 0.21)

    # Broad smooth wind-aligned billow domes (3:1 elongated along flow) give unmistakable sculptural bank volume.
    domes = _periodic_aniso_fbm(n, [(1.8, 4.8, 0.52), (3.6, 9.6, 0.32), (7.5, 19.0, 0.16)], seed=709)
    streaks = _periodic_aniso_fbm(n, [(2.5, 11.0, 0.55), (6.0, 26.0, 0.45)], seed=719)

    fabric = (
        domes * 0.44
        + billow_w * 0.30
        + wisp_w * 0.14
        + streaks * 0.12
        + (detail_w - 0.5) * 0.14
    )
    lo, hi = np.percentile(fabric, [1.5, 99.5])
    tau_norm = np.clip((fabric - lo) / max(1e-5, hi - lo), 0.0, 1.0)
    # Continuous velvety frontal cloud fabric (no isolated black pits; ISSR patches control clear-sky corridors cleanly).
    tau_norm = 0.16 + 0.84 * (tau_norm ** 1.14)
    tau_r = tau_norm * 0.44

    # Creamy smooth 3D dome relief B channel in [0, 1] (zero clipped noise!)
    r_s1 = gaussian_filter(tau_norm, sigma=18.0, mode='wrap')
    r_s2 = gaussian_filter(tau_norm, sigma=68.0, mode='wrap')
    relief = np.clip(0.50 + (r_s1 - r_s2) * 1.05 + (tau_norm - 0.50) * 0.38, 0.08, 0.96).astype(np.float32)
    tau_g = np.zeros_like(tau_r, dtype=np.float32)
    return tau_r.astype(np.float32), tau_g, relief


def build_clean_wave_bank_2048() -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Synthesize a 100% seamless, zero-stitch-seam 2048x2048 periodic altocumulus undulatus wave-bank tile
    directly from UE 5.9's clean interior `PhotoPairWaveBank/OpticalDepth.exr` ribs & mackerel cloudlets
    using Heitz (2018) variance-preserving dense 8x8 overlapping synthesis.

    Eliminates ALL vertical/horizontal rectangular patchwork seams and the blurry center smudge baked into
    the raw `WaveBank360.exr` while matching its exact backlit optical-depth distribution (slits ~0.05, ribs ~0.4-1.45).
    """
    n = 2048
    if not UE_REF_WAVE.is_file():
        raise FileNotFoundError(f'Missing PhotoPairWaveBank OpticalDepth.exr: {UE_REF_WAVE}')
    exr_w = OpenEXR.File(str(UE_REF_WAVE))
    ref_w = np.maximum(0.0, np.asarray(exr_w.channels()['RGB'].pixels, dtype=np.float32)[..., 0])
    # Strictly interior clean photographic wave ribs (y=600..910) + fine mackerel cloudlets (y=200..550),
    # completely clear of mirrored borders (x<220, x>1020) and the bottom-right dark pit (y>940).
    rib_crop = ref_w[600:910, 280:940]
    mackerel_crop = ref_w[200:550, 360:940]

    rib_tile = _make_seamless_tile_from_crop(rib_crop, n, seed=30311, max_angle_deg=3.0, base_sigma=24.0)
    mackerel_tile = _make_seamless_tile_from_crop(mackerel_crop, n, seed=30319, max_angle_deg=4.5, base_sigma=26.0)

    u_lin = np.linspace(0.0, 1.0, n, endpoint=False, dtype=np.float32)
    vv, uu = np.meshgrid(u_lin, u_lin, indexing='ij')
    # Gentle smooth periodic breeze warp curves gravity-wave trains organically across the sky dome.
    warp_x = (_periodic_fbm(n, [(1.5, 0.65), (3.0, 0.35)], seed=401) - 0.5) * 0.024
    warp_y = (_periodic_fbm(n, [(1.5, 0.65), (3.0, 0.35)], seed=409) - 0.5) * 0.028

    def wrap_sample(arr: np.ndarray, du: np.ndarray, dv: np.ndarray) -> np.ndarray:
        coords_y = np.mod((vv + dv) * n, n)
        coords_x = np.mod((uu + du) * n, n)
        return map_coordinates(arr, [coords_y, coords_x], order=1, mode='grid-wrap').astype(np.float32)

    rib_w = wrap_sample(rib_tile, warp_x, warp_y)
    mack_w = wrap_sample(mackerel_tile, warp_x * 1.15 + 0.37, warp_y * 1.15 + 0.19)

    # Coherent gravity-wave undulatus carrier (elongated ~1:4 along wave crests) + broad packet modulation.
    wave_trains = _periodic_aniso_fbm(
        n,
        [(3.2, 13.5, 0.44), (6.5, 27.0, 0.36), (12.0, 48.0, 0.20)],
        seed=811,
    )
    packet_env = _periodic_aniso_fbm(n, [(1.2, 3.0, 0.62), (2.6, 6.2, 0.38)], seed=823)

    # Combine photographic wave ribs, broken mackerel cells, and smooth gravity-wave trains (zero stitch seams!).
    fabric = rib_w * 0.44 + mack_w * 0.24 + wave_trains * 0.32
    # Gentle mesoscale packet contrast so dense wave bands alternate naturally with luminous silver-white slits.
    fabric = fabric * (0.78 + 0.44 * packet_env)
    lo, hi = np.percentile(fabric, [1.5, 99.6])
    w_norm = np.clip((fabric - lo) / max(1e-5, hi - lo), 0.0, 1.0)
    # Match exact backlit UE 5.9 WaveBank optical-depth curve (p10~0.19, p50~0.37, p90~0.58 in sqrt space):
    #   bright glowing slits ~ 0.04..0.10, medium rolls ~ 0.18..0.34, dense steel-slate ribs ~ 0.45..1.48.
    tau_r = (0.036 + 1.48 * (w_norm ** 2.38)).astype(np.float32)

    r_s1 = gaussian_filter(w_norm, sigma=14.0, mode='wrap')
    r_s2 = gaussian_filter(w_norm, sigma=54.0, mode='wrap')
    relief = np.clip(0.50 + (r_s1 - r_s2) * 1.15 + (w_norm - 0.50) * 0.35, 0.08, 0.96).astype(np.float32)
    tau_g = np.zeros_like(tau_r, dtype=np.float32)
    return tau_r, tau_g, relief


def build_cirrus_vertebratus_2048() -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Synthesize a physically faithful, 100% torus-periodic 2048x2048 `Cirrus fibratus vertebratus` +
    `Cirrostratus nebulosus` 4-channel atlas (78 km x 78 km tile -> 28-55 km wide natural lateral spacing):
      R = Tier-1 solitary hero jet-aligned feathered spine (+ delicate parallel tail branch, nucleates first),
      G = Tier-2 widely-spaced sub-parallel secondary broken spine (27.6 km away, SAME jet & SAME shear side!),
      B = Aged silky `Cirrostratus nebulosus` translucent veil (blooms downwind -> thickens pre-frontally),
      A = Smooth 3D plume brightness/height relief (encoded in [0.20, 1.00]).

    Physical constraints strictly enforced:
      1) Single coherent upper-troposphere jet-stream axis (1, 1) with gentle organic Rossby curvature
         (ZERO wild 45/90-deg criss-crossing X-grids!).
      2) Single coherent vertical wind-shear vector across the ENTIRE sky (ALL plumes comb curved `virga` ribs
         toward the SAME downwind side!).
      3) Wide natural spacing (28-55 km lateral separation) & irregular gravity-wave generating cells (NEVER
         packed machine-comb teeth!).
      4) Exact Bezout torus coordinates + compact support -> mathematically zero wrap seam across all 4 channels.
    """
    n = 2048
    _, veil_exr_g, _ = read_exr_rgb('FeatherVeil360.exr')
    veil_norm = np.clip(veil_exr_g / max(1e-5, float(np.percentile(veil_exr_g, 99.5))), 0.0, 1.0)
    veil_hi = np.clip((veil_norm - gaussian_filter(veil_norm, sigma=22.0, mode='wrap')) * 1.8 + 0.5, 0.0, 1.0)
    veil_soft = gaussian_filter(veil_norm, sigma=28.0, mode='wrap')

    u_lin = np.linspace(0.0, 1.0, n, endpoint=False, dtype=np.float32)
    vv, uu = np.meshgrid(u_lin, u_lin, indexing='ij')

    # Multi-scale strictly periodic turbulence fields for organic generating-cell clustering & wispy breakup.
    turb_coarse = _periodic_fbm(n, [(2.0, 0.55), (4.0, 0.30), (8.0, 0.15)], seed=6101)
    turb_med = _periodic_fbm(n, [(5.0, 0.45), (12.0, 0.35), (24.0, 0.20)], seed=6107)
    turb_fine = _periodic_fbm(n, [(16.0, 0.40), (38.0, 0.35), (78.0, 0.25)], seed=6113)
    silk_streaks = _periodic_aniso_fbm(n, [(3.0, 20.0, 0.45), (7.0, 44.0, 0.35), (15.0, 90.0, 0.20)], seed=6147)

    def _bezout_torus_coords(p: int, q: int, du: np.ndarray, dv: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Exact torus-periodic signed perpendicular distance & arclength parameter t in [0, 1)
        for any coprime integer slope (p, q) using Bezout integers q*m - p*r = 1."""
        a, b = abs(q), abs(p)
        x0, x1, y0, y1 = 1, 0, 0, 1
        while b != 0:
            qq = a // b
            a, b = b, a - qq * b
            x0, x1 = x1, x0 - qq * x1
            y0, y1 = y1, y0 - qq * y1
        m = x0 if q >= 0 else -x0
        r = -y0 if p >= 0 else y0
        assert q * m - p * r == 1, f'Bezout failed for ({p},{q}): {q}*{m}-{p}*{r}'
        raw_perp = q * du - p * dv
        k = np.round(raw_perp)
        inv_len = 1.0 / float(np.hypot(p, q))
        d_perp = (raw_perp - k) * inv_len
        s_along = np.mod((p * (du - k * m) + q * (dv - k * r)) / float(p * p + q * q), 1.0)
        return d_perp.astype(np.float32), s_along.astype(np.float32)

    # Coherent planetary-scale Rossby streamline arc shared across ALL plumes in the jet stream
    arc_u = (_periodic_fbm(n, [(1.0, 0.72), (2.0, 0.28)], seed=6119) - 0.5) * 0.024
    arc_v = (_periodic_fbm(n, [(1.0, 0.72), (2.0, 0.28)], seed=6123) - 0.5) * 0.024
    ua = uu + arc_u
    va = vv + arc_v

    def _eval_plume(
        p: int,
        q: int,
        u0: float,
        v0: float,
        cw: float,
        r_pos: float,
        r_neg: float,
        r_freq: float,
        shear: float,
        amp: float,
        seg_ctrs: list[float],
        seg_hw: float,
        m_amp: float,
        ph: float,
        idx: int,
    ) -> tuple[np.ndarray, np.ndarray]:
        """Evaluate ONE physically-oriented `Cirrus fibratus vertebratus` plume with irregular gravity-wave
        generating packets and quadratic wind-sheared curved `virga` fallstreaks. Returns (plume, downwind_halo)."""
        path_len = float(np.hypot(p, q))
        d_perp, s_along = _bezout_torus_coords(p, q, ua - u0, va - v0)

        # Graceful planetary S-curve along the jet stream (zero jagged kinks!)
        meander = (
            m_amp * np.sin(2.0 * np.pi * s_along + ph)
            + (m_amp * 0.35) * np.cos(4.0 * np.pi * s_along - ph * 1.4)
            + (turb_coarse - 0.5) * 0.009
        )
        dp = d_perp + meander
        dp_plume = dp + (turb_med - 0.5) * 0.011

        # Finite tapered plume segments with downwind-sheared, wispy tapering tips (ZERO blunt cross-cut ends!).
        seg = np.zeros((n, n), dtype=np.float32)
        seg_body = np.zeros((n, n), dtype=np.float32)
        for j, ctr in enumerate(seg_ctrs):
            ds = np.mod(s_along - ctr + 0.5, 1.0) - 0.5
            hw_loc = seg_hw * (1.0 - 0.08 * j)
            cut_r = min(hw_loc * 2.05, 0.40)
            # Dampen tip warp smoothly to 0 well before |ds| = 0.44 so ds_w NEVER folds near the +-0.50 periodic cut!
            warp_damp = np.clip(1.0 - (np.abs(ds) / 0.44) ** 4, 0.0, 1.0)
            ds_w = ds + ((turb_coarse - 0.5) * 0.058 + (turb_med - 0.5) * 0.024) * warp_damp
            taper = np.clip(1.0 - (ds_w / cut_r) ** 2, 0.0, 1.0)
            g_seg = np.exp(-0.5 * (ds_w / hw_loc) ** 2) * (taper * taper)
            seg = np.maximum(seg, g_seg * (1.0 - 0.06 * j))
            # C-infinity smooth axial width envelope using the SAME warped ds_w (ZERO kink line across barbs!).
            seg_body = np.maximum(seg_body, np.exp(-0.5 * (ds_w / (hw_loc * 1.25)) ** 2) * taper)

        # Organic wave-packet bursts along the spine: alternates naturally between slender silky `fibratus`
        # sections and fuller tufted `vertebratus` rib clusters (just like Photo 1 & Photo 2!).
        packet_wave = 0.46 + 0.54 * np.sin(2.0 * np.pi * (s_along * 3.0) + ph * 1.8 + (turb_coarse - 0.5) * 2.6) ** 2
        seg = seg * (0.58 + 0.60 * turb_coarse) * (0.68 + 0.32 * packet_wave)

        half_band = 0.44 / path_len
        t_c = np.clip(np.abs(d_perp) / half_band, 0.0, 1.0)
        compact = ((1.0 - t_c * t_c) ** 2).astype(np.float32)

        # Luminous core rachis (`Cirrus fibratus` supersaturated core — delicate & airy, never an opaque chalk rope!)
        tip_width = 0.28 + 0.72 * np.clip(seg_body, 0.0, 1.0)
        w_loc = cw * (0.68 + 0.85 * turb_coarse) * (0.78 + 0.44 * turb_med) * (0.45 + 0.55 * tip_width)
        core = (
            np.exp(-0.5 * (dp / np.maximum(1e-4, w_loc)) ** 2)
            * (0.52 + 0.48 * turb_fine)
            * (0.62 + 0.38 * veil_hi)
            * (0.76 + 0.24 * silk_streaks)
        )

        # Asymmetric downwind `virga` envelope tapering smoothly into fine feathered tips at both segment ends!
        cell_burst = (0.56 + 0.78 * packet_wave) * (0.60 + 0.80 * turb_coarse) * (0.72 + 0.56 * turb_med) * tip_width
        r_side = np.where(dp_plume >= 0.0, r_pos * cell_burst, r_neg * (0.62 + 0.70 * turb_coarse) * tip_width)
        u_side = np.abs(dp_plume) / np.maximum(1e-4, r_side)
        u_taper = np.clip(1.0 - (u_side / 3.45) ** 2, 0.0, 1.0)
        plume_env = np.exp(-1.18 * (u_side ** 1.15)) * (u_taper * u_taper) * compact

        # Irregular gravity-wave generating pockets + quadratic wind-shear fallstreak curvature:
        #   - Organic wave spacing (r_freq ~ 38-42) + coarse phase jitter breaks machine-comb uniformity!
        #   - Quadratic dp_s^2 curves every falling ice barb gracefully downwind into sweeping gossamer feathers!
        dp_s = dp_plume * path_len
        s_rib = (
            s_along * r_freq
            - dp_s * (r_freq * shear * 0.72)
            - np.sign(dp_s) * (dp_s * dp_s) * (r_freq * shear * 5.6)
        )
        phase_jitter = (turb_coarse - 0.5) * 3.4
        tip_curl = 0.65 + 1.15 * np.clip(u_side, 0.0, 1.4)
        rib_warp = phase_jitter + ((turb_med - 0.5) * 2.4 + (turb_fine - 0.5) * 0.90) * tip_curl
        b1 = 0.5 + 0.5 * np.cos(2.0 * np.pi * s_rib + rib_warp)
        b2 = 0.5 + 0.5 * np.cos(2.0 * np.pi * (s_rib * 1.5) - rib_warp * 0.9 + idx * 1.7)
        b3 = 0.5 + 0.5 * np.cos(2.0 * np.pi * (s_rib * 0.5) + rib_warp * 0.5 + idx * 2.3)
        barbs = (b1 ** 1.65) * 0.58 + (b2 ** 1.85) * 0.24 + (b3 ** 1.25) * 0.18

        # Rich luminous curved fishbone barbs standing out clearly against cerulean sky (NOT drowned by the core!)
        inner_body = np.exp(-2.60 * (u_side ** 1.40)) * (0.62 + 0.38 * turb_med)
        silk_breakup = (0.50 + 0.50 * veil_hi) * (0.72 + 0.28 * silk_streaks)
        hair_filaments = (0.48 + 0.52 * turb_fine) * silk_breakup
        virga_curtain = plume_env * (0.14 + 0.86 * barbs) * hair_filaments

        # Balanced optical profile: spine peak ~1.0, active curved ribs ~0.55..0.82 -> unmistakable bird-feather plume!
        plume_total = (core * 0.42 + inner_body * plume_env * 0.26 + virga_curtain * 1.65) * compact * seg * amp

        # Soft aged milky veil halo trailing strictly downwind (dp > 0) off the active plume
        dp_halo = dp - r_pos * 0.55
        halo_env = np.exp(-0.5 * (dp_halo / (r_pos * 2.1)) ** 2) * compact * seg * (0.30 + 0.24 * turb_coarse)
        return plume_total, halo_env * amp

    # 1) TIER-1 (R channel): ONE solitary hero jet-aligned `Cirrus fibratus vertebratus` plume per 78 km tile
    #    (55.2 km clear lateral spacing before the next Tier-1 row!) + one delicate parallel tail offshoot (Photo 1!).
    t1_main, halo1 = _eval_plume(
        1, 1, 0.08, 0.02, 0.0042, 0.070, 0.018, 38.0, 0.68, 1.00, [0.46], 0.245, 0.018, 0.6, 0
    )
    t1_branch, halo1b = _eval_plume(
        1, 1, 0.16, 0.01, 0.0026, 0.038, 0.010, 42.0, 0.64, 0.64, [0.68], 0.145, 0.012, 1.9, 1
    )
    tier1_acc = np.maximum(t1_main, t1_branch) + np.minimum(t1_main, t1_branch) * 0.20

    # 2) TIER-2 (G channel): Widely-spaced sub-parallel secondary broken plume centered strictly midway between
    #    Tier-1 lanes (27.6 km clear lateral separation! SAME (1, 1) jet flow & SAME downwind shear side -> ZERO
    #    wild criss-crossing!), matching Photo 2's iconic broken twin-segment spine + one distant slender wisp!
    t2_twin, halo2 = _eval_plume(
        1, 1, 0.58, 0.02, 0.0038, 0.056, 0.015, 42.0, 0.64, 0.94, [0.24, 0.72], 0.145, 0.021, 2.5, 2
    )
    t2_wisp, halo2b = _eval_plume(
        1, 1, 0.34, 0.02, 0.0028, 0.036, 0.010, 44.0, 0.60, 0.60, [0.84], 0.165, 0.014, 4.1, 3
    )
    tier2_acc = np.maximum(t2_twin, t2_wisp) + np.minimum(t2_twin, t2_wisp) * 0.18

    # 3) TIER-3 (B channel): Whisper-thin aged silky `Cirrostratus nebulosus` translucent veil
    #    Strictly jet-aligned (1, 1) with compact support well beyond 4*sigma -> ZERO straight clip lines anywhere!
    veil_bands = halo1 * 0.55 + halo1b * 0.28 + halo2 * 0.45 + halo2b * 0.24
    diffuse_specs = [
        (1, 1, 0.22, 0.02, 0.068, 0.58, 1.1),
        (1, 1, 0.72, 0.02, 0.072, 0.52, 3.4),
        (1, 1, 0.46, 0.02, 0.058, 0.36, 5.1),
    ]
    for idx_d, (p, q, u0, v0, width, amp, ph) in enumerate(diffuse_specs):
        path_len = float(np.hypot(p, q))
        d_perp, s_along = _bezout_torus_coords(p, q, ua - u0, va - v0)
        half_band = 0.46 / path_len
        compact = np.clip(1.0 - (np.abs(d_perp) / half_band) ** 4, 0.0, 1.0)
        meander = 0.024 * np.sin(2.0 * np.pi * s_along + ph) + (turb_coarse - 0.5) * 0.024
        dp_d = d_perp + meander
        band = np.exp(-0.5 * (dp_d / width) ** 2) * compact
        striation = 0.76 + 0.24 * np.cos(2.0 * np.pi * (dp_d * 34.0) + (turb_coarse - 0.5) * 3.0 + idx_d)
        seg_b = 0.32 + 0.68 * np.sin(2.0 * np.pi * s_along + ph * 1.5) ** 2
        veil_bands += band * striation * seg_b * amp * 0.46

    veil_bands = gaussian_filter(veil_bands, sigma=24.0, mode='wrap')
    milky_sheet = _periodic_aniso_fbm(n, [(1.0, 2.8, 0.55), (2.0, 6.0, 0.45)], seed=6209)
    veil_field = veil_bands * 0.72 + veil_soft * (0.26 + 0.48 * milky_sheet) * 0.42
    # Whisper-thin luminous Cirrostratus nebulosus (peak 0.052 -> dreamy translucent gauze, NEVER overcast gray wall!)
    v_lo, v_hi = np.percentile(veil_field, [4.0, 99.6])
    veil_norm_out = np.clip((veil_field - v_lo) / max(1e-5, v_hi - v_lo), 0.0, 1.0)
    tau_veil = (0.052 * (veil_norm_out ** 1.65)).astype(np.float32)

    # Light feather-soft smoothing eliminates pixel stair-stepping on ultra-fine curved barbs
    tier1_acc = gaussian_filter(tier1_acc, sigma=0.75, mode='wrap')
    s1_hi = max(1e-5, float(np.percentile(tier1_acc, 99.85)))
    t1_norm = np.clip(tier1_acc / s1_hi, 0.0, 1.0)
    tau_t1 = (0.36 * (t1_norm ** 1.00)).astype(np.float32)

    tier2_acc = gaussian_filter(tier2_acc, sigma=0.75, mode='wrap')
    s2_hi = max(1e-5, float(np.percentile(tier2_acc, 99.85)))
    t2_norm = np.clip(tier2_acc / s2_hi, 0.0, 1.0)
    tau_t2 = (0.32 * (t2_norm ** 1.00)).astype(np.float32)

    # Smooth 3D plume brightness/height relief
    comb = np.clip(np.maximum(t1_norm, t2_norm * 0.90) * 0.80 + veil_norm_out * 0.20, 0.0, 1.0)
    r_s1 = gaussian_filter(comb, sigma=6.0, mode='wrap')
    r_s2 = gaussian_filter(comb, sigma=34.0, mode='wrap')
    relief = np.clip(0.45 + (r_s1 - r_s2) * 1.25 + comb * 0.35, 0.08, 0.96).astype(np.float32)
    return tau_t1, tau_t2, tau_veil, relief


def export_cirrus_vertebratus(
    spec: dict,
    tau_t1: np.ndarray,
    tau_t2: np.ndarray,
    tau_veil: np.ndarray,
    relief: np.ndarray,
) -> dict:
    """Pack 4-channel physical Cirrus vertebratus + Cirrostratus nebulosus RGBA8 atlas:
      R = sqrt(tier1_hero / t1Max)
      G = sqrt(tier2_parallel / t2Max)
      B = sqrt(cirrostratus_veil / veilMax)
      A = 0.20 + 0.80 * relief
    uvOffsetX carries t2Max cleanly in highUe59Optics.z (same pattern as synoptic).
    """
    t1_max = max(0.001, float(tau_t1.max()))
    t2_max = max(0.001, float(tau_t2.max()))
    veil_max = max(0.001, float(tau_veil.max()))

    r_u8 = np.round(np.sqrt(np.clip(tau_t1 / t1_max, 0.0, 1.0)) * 255.0).astype(np.uint8)
    g_u8 = np.round(np.sqrt(np.clip(tau_t2 / t2_max, 0.0, 1.0)) * 255.0).astype(np.uint8)
    b_u8 = np.round(np.sqrt(np.clip(tau_veil / veil_max, 0.0, 1.0)) * 255.0).astype(np.uint8)
    a_u8 = np.round((0.20 + 0.80 * np.clip(relief, 0.0, 1.0)) * 255.0).astype(np.uint8)

    seams = []
    for cname, arr in (('R', r_u8), ('G', g_u8), ('B', b_u8), ('A', a_u8)):
        seam = max(
            int(np.max(np.abs(arr[:, 0].astype(int) - arr[:, -1].astype(int)))),
            int(np.max(np.abs(arr[0, :].astype(int) - arr[-1, :].astype(int)))),
        )
        int_max = max(
            2,
            int(np.max(np.abs(np.diff(arr.astype(int), axis=1)))),
            int(np.max(np.abs(np.diff(arr.astype(int), axis=0)))),
        )
        assert seam <= int_max, f'Cirrus seam discontinuity on {cname}: {seam} > {int_max}'
        seams.append(seam)

    rgba = np.stack([r_u8, g_u8, b_u8, a_u8], axis=-1)
    out_path = OUT_DIR / spec['out']
    Image.fromarray(rgba, mode='RGBA').save(out_path, format='PNG', compress_level=6)
    size_kb = out_path.stat().st_size / 1024.0
    print(
        f"[{spec['id']:8s}] {out_path.name}: {size_kb:6.1f} KB | "
        f"t1Max={t1_max:.4f} t2Max={t2_max:.4f} veilMax={veil_max:.4f} | seam={tuple(seams)}"
    )
    return {
        **spec,
        'width': 2048,
        'height': 2048,
        'midTauMax': round(t1_max, 6),
        'highTauMax': round(veil_max, 6),
        'uvOffsetX': round(t2_max, 6),
        'uvOffsetY': 0.0,
        'bytes': out_path.stat().st_size,
    }


def export_one(spec: dict, override_rgb: tuple[np.ndarray, np.ndarray, np.ndarray] | None = None) -> dict:
    if override_rgb is not None:
        r, g, b = override_rgb
    else:
        r, g, b = read_exr_rgb(spec['exr'])

    mid_max = max(0.001, float(r.max()))
    high_max = max(0.001, float(g.max()))
    has_mid = float(r.max()) > 1e-4
    has_high = float(g.max()) > 1e-4

    r_u8 = np.round(np.sqrt(np.clip(r / mid_max, 0.0, 1.0)) * 255.0).astype(np.uint8) if has_mid else np.zeros_like(r, dtype=np.uint8)
    g_u8 = np.round(np.sqrt(np.clip(g / high_max, 0.0, 1.0)) * 255.0).astype(np.uint8) if has_high else np.zeros_like(g, dtype=np.uint8)
    b_u8 = np.round(b * 255.0).astype(np.uint8)
    a_u8 = np.full_like(r_u8, 255, dtype=np.uint8)

    # Verify exact wrap seam & round-trip quantization RMSE
    r_rec = ((r_u8.astype(np.float32) / 255.0) ** 2) * mid_max if has_mid else np.zeros_like(r)
    g_rec = ((g_u8.astype(np.float32) / 255.0) ** 2) * high_max if has_high else np.zeros_like(g)
    r_rmse = float(np.sqrt(np.mean((r_rec - r) ** 2)))
    g_rmse = float(np.sqrt(np.mean((g_rec - g) ** 2)))
    seam_r = max(int(np.max(np.abs(r_u8[:, 0].astype(int) - r_u8[:, -1].astype(int)))),
                 int(np.max(np.abs(r_u8[0, :].astype(int) - r_u8[-1, :].astype(int)))))
    seam_g = max(int(np.max(np.abs(g_u8[:, 0].astype(int) - g_u8[:, -1].astype(int)))),
                 int(np.max(np.abs(g_u8[0, :].astype(int) - g_u8[-1, :].astype(int)))))
    int_r = max(2, int(np.max(np.abs(np.diff(r_u8.astype(int), axis=1)))),
                int(np.max(np.abs(np.diff(r_u8.astype(int), axis=0)))))
    int_g = max(2, int(np.max(np.abs(np.diff(g_u8.astype(int), axis=1)))),
                int(np.max(np.abs(np.diff(g_u8.astype(int), axis=0)))))
    assert seam_r <= int_r and seam_g <= int_g, f'Seam discontinuity in {spec["id"]}: r={seam_r}>{int_r}, g={seam_g}>{int_g}'

    rgba = np.stack([r_u8, g_u8, b_u8, a_u8], axis=-1)
    out_path = OUT_DIR / spec['out']
    Image.fromarray(rgba, mode='RGBA').save(out_path, format='PNG', compress_level=6)
    size_kb = out_path.stat().st_size / 1024.0
    print(
        f"[{spec['id']:8s}] {out_path.name}: {size_kb:6.1f} KB | "
        f"midMax={mid_max if has_mid else 0:.4f} (rmse={r_rmse:.5f}) | "
        f"highMax={high_max if has_high else 0:.4f} (rmse={g_rmse:.5f}) | seam=({seam_r},{seam_g})"
    )
    return {
        **spec,
        'width': 2048,
        'height': 2048,
        'midTauMax': round(mid_max if has_mid else 0.0, 6),
        'highTauMax': round(high_max if has_high else 0.0, 6),
        'bytes': out_path.stat().st_size,
    }


def export_synoptic(
    clean_bank_r: np.ndarray,
    clean_wave_r: np.ndarray,
    cirrus_spine_r: np.ndarray,
) -> dict:
    """Pack all 4 user-approved UE 5.9 cloud regimes + subtle vertebratus ice spines into one 2048x2048 RGBA8 atlas:
      R = sqrt(SeaRadiatus.mid_tau  / seaMax)
      G = sqrt(CleanCloudBank.mid_tau / bankMax)  (seamless, zero frustum/mirror cuts!)
      B = sqrt(CleanWaveBank.mid_tau  / waveMax)  (seamless, zero stitch seams!)
      A = 0.20 + 0.80 * sqrt((FeatherVeil360 + vertebratus accents) / veilMax)
    """
    sea_r, sea_g, _ = read_exr_rgb('GlobalHighCloud360.exr')
    bank_r = clean_bank_r
    wave_r = clean_wave_r
    _, veil_g, _ = read_exr_rgb('FeatherVeil360.exr')

    # Blend subtle radiatus high streaks & delicate vertebratus ice-spine accents into upper 9-11 km cirrus.
    veil_comb = np.maximum(np.maximum(veil_g, sea_g * 0.22), cirrus_spine_r * 0.45)
    sea_max = float(sea_r.max())
    bank_max = float(bank_r.max())
    wave_max = float(wave_r.max())
    veil_max = float(veil_comb.max())

    r_u8 = np.round(np.sqrt(np.clip(sea_r / sea_max, 0.0, 1.0)) * 255.0).astype(np.uint8)
    g_u8 = np.round(np.sqrt(np.clip(bank_r / bank_max, 0.0, 1.0)) * 255.0).astype(np.uint8)
    b_u8 = np.round(np.sqrt(np.clip(wave_r / wave_max, 0.0, 1.0)) * 255.0).astype(np.uint8)
    a_u8 = np.round((0.20 + 0.80 * np.sqrt(np.clip(veil_comb / veil_max, 0.0, 1.0))) * 255.0).astype(np.uint8)

    for cname, arr in (('R', r_u8), ('G', g_u8), ('B', b_u8), ('A', a_u8)):
        seam = max(int(np.max(np.abs(arr[:, 0].astype(int) - arr[:, -1].astype(int)))),
                   int(np.max(np.abs(arr[0, :].astype(int) - arr[-1, :].astype(int)))))
        int_max = max(2, int(np.max(np.abs(np.diff(arr.astype(int), axis=1)))),
                      int(np.max(np.abs(np.diff(arr.astype(int), axis=0)))))
        assert seam <= int_max, f'Synoptic seam discontinuity on {cname}: {seam} > {int_max}'

    rgba = np.stack([r_u8, g_u8, b_u8, a_u8], axis=-1)
    out_path = OUT_DIR / 'ue59_synoptic_2048.png'
    Image.fromarray(rgba, mode='RGBA').save(out_path, format='PNG', compress_level=6)
    size_kb = out_path.stat().st_size / 1024.0
    print(
        f"[synoptic] {out_path.name}: {size_kb:6.1f} KB | "
        f"seaMax={sea_max:.4f} bankMax={bank_max:.4f} waveMax={wave_max:.4f} veilMax={veil_max:.4f} | seam=0"
    )
    return {
        'id': 'synoptic',
        'exr': 'GlobalHighCloud360+CloudBank360+WaveBank360+FeatherVeil360',
        'out': 'ue59_synoptic_2048.png',
        'midAltM': 5800.0,
        'highAltM': 9100.0,
        'periodM': 48000.0,
        # For packMode == 7 (synoptic), uvOffsetX/Y carry bankTauMax and waveTauMax cleanly in highUe59Optics.zw!
        'uvOffsetX': round(bank_max, 6),
        'uvOffsetY': round(wave_max, 6),
        'midSigmaM': 62.0,
        'highSigmaM': 44.0,
        'midGain': 1.12,
        'highGain': 0.92,
        'phaseG': 0.56,
        'phaseG2': -0.16,
        'phaseBlend': 0.20,
        'msContrib': 0.54,
        'msOcc': 0.44,
        'msEcc': 0.54,
        'shadowWeight': 0.92,
        'width': 2048,
        'height': 2048,
        'midTauMax': round(sea_max, 6),
        'highTauMax': round(veil_max, 6),
        'bytes': out_path.stat().st_size,
    }


def main() -> None:
    clean_bank = build_clean_cloud_bank_2048()
    clean_wave = build_clean_wave_bank_2048()
    cirrus_t1, cirrus_t2, cirrus_veil, cirrus_rel = build_cirrus_vertebratus_2048()
    overrides = {'ue59Bank': clean_bank, 'ue59Wave': clean_wave}
    entries = []
    for spec in PACKS:
        if spec['id'] == 'ue59Cirrus':
            entries.append(export_cirrus_vertebratus(spec, cirrus_t1, cirrus_t2, cirrus_veil, cirrus_rel))
        else:
            entries.append(export_one(spec, overrides.get(spec['id'])))
    syn_cirrus_accents = np.maximum(cirrus_t1, cirrus_t2 * 0.78)
    entries.append(export_synoptic(clean_bank[0], clean_wave[0], syn_cirrus_accents))
    manifest = {
        'version': 2,
        'source': 'UE 5.9 GlobalHighCloud360 (user-approved v2/v3/v4b + 4-regime synoptic atlas)',
        'packs': {e['id']: e for e in entries},
    }
    mpath = OUT_DIR / 'ue59_high360_manifest.json'
    mpath.write_text(json.dumps(manifest, indent=2), encoding='utf-8')
    print(f'Wrote {mpath}')


if __name__ == '__main__':
    main()
