#!/usr/bin/env python3
"""
MapZeta Phase B2: Offline VDB / Procedural Nubis3-Inspired Giant Vortex & Hurricane
-> Curved Spherical-Shell 3D Texture Baker (.mzcv).

Synthesizes a 100% MapZeta original, sculptural 3D volumetric storm vortex inspired by
meteorological supercell/Category-5 hurricane morphology and real-time Nubis Evolved /
Nubis3 voxel sculpting principles (M.D.R. helical vortex advection, discrete overlapping
3D cauliflower cumulonimbus cells, multi-tiered amphitheater eye-wall shelves, 3D inverted
Worley Dimensional-Profile erosion, and true 3D cavity + zenith ambient occlusion).

Channel layout (rgba8unorm, [z][y][x][c]):
  R : Volumetric cloud density [0..1]
  G : Cloud-type / convective sculpting factor (1 = convective cauliflower/eyewall, 0.14 = silky cirrus)
  B : Pre-baked 3D cavity + zenith + terraced-amphitheater ambient occlusion [0..1]
  A : Trilinear-conservative normalized 3D Euclidean empty-space SDF mapped linearly from [sdfMin, sdfMax]

Supports:
  --preset cat5              : Built-in sculptural HFW/Nubis3-caliber Giant Storm Vortex / Cat-5 Super-Cyclone
  --input-vdb <path.vdb>     : Import OpenVDB density grid (via openvdb/pyopenvdb if installed)
  --input-npz <path.npz>     : Import 3D numpy array ('density' key, shape [D,H,W])
  --input-raw <path.bin>     : Import raw float32 [D,H,W] volume (with --raw-dims WxHxD)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import struct
import time
import zlib
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import binary_dilation, distance_transform_edt, gaussian_filter, map_coordinates, zoom
from scipy.spatial import cKDTree

MZCV_MAGIC = b"MZCV"
MZCV_VERSION = 1
MZCV_HEADER_BYTES = 64
MZCV_FORMAT_RGBA8 = 0
MZCV_COMPRESS_RAW = 0
MZCV_COMPRESS_DEFLATE = 1


def smoothstep(e0: float | np.ndarray, e1: float | np.ndarray, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - e0) / np.maximum(e1 - e0, 1e-6), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def tileable_worley_3d(size: int, cell_count: int, rng: np.random.Generator) -> np.ndarray:
    """Exact seamlessly tileable 3D inverted Worley cauliflower billows via toroidal cKDTree."""
    pts = rng.random((cell_count, 3), dtype=np.float64)
    tree = cKDTree(pts, boxsize=1.0)
    coords = (np.arange(size, dtype=np.float64) + 0.5) / size
    zz, yy, xx = np.meshgrid(coords, coords, coords, indexing="ij")
    query = np.stack([xx, yy, zz], axis=-1).reshape(-1, 3)
    dists, _ = tree.query(query, k=1, workers=-1)
    scale = cell_count ** (1.0 / 3.0)
    # Convex cauliflower lobes with crisp concave valleys between cells
    billow = np.clip(1.0 - dists.reshape((size, size, size)) * scale * 1.18, 0.0, 1.0)
    return np.power(billow, 0.85).astype(np.float32)


def multi_scale_noise_2d(
    shape: tuple[int, int],
    octaves: list[tuple[tuple[int, int], float]],
    rng: np.random.Generator,
) -> np.ndarray:
    h, w = shape
    acc = np.zeros(shape, dtype=np.float32)
    weight_sum = 0.0
    for (gh, gw), amp in octaves:
        grid = rng.random((gh, gw), dtype=np.float32)
        up = zoom(grid, (h / gh, w / gw), order=1, mode="nearest")
        up = gaussian_filter(up, sigma=(max(0.6, h / gh * 0.35), max(0.6, w / gw * 0.35)), mode="nearest")
        acc += amp * up.astype(np.float32, copy=False)
        weight_sum += amp
    acc /= max(weight_sum, 1e-6)
    lo, hi = float(np.percentile(acc, 2)), float(np.percentile(acc, 98))
    return np.clip((acc - lo) / max(hi - lo, 1e-5), 0.0, 1.0)


def sample_tiled_3d(
    tile: np.ndarray,
    ux: np.ndarray,
    uy: np.ndarray,
    uz: np.ndarray,
) -> np.ndarray:
    """Fast vectorized trilinear sampling of a periodic cubic 3D Worley tile."""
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


def mdr_vortex_advect(
    x: np.ndarray,
    y: np.ndarray,
    z: float,
    swirl_strength: float,
    inflow_strength: float,
    eye_r: float,
) -> tuple[np.ndarray, np.ndarray]:
    """
    M.D.R.-style helical rotational vortex advection (Rankine-Holland radial profile):
    Backward-advects coordinates along curving spiral inflow/outflow streamlines so
    discrete 3D cauliflower noise & cloud puffs shear naturally into turbulent storm bands
    (zero synthetic cosine stripes or pinwheel blades).
    """
    r = np.sqrt(x * x + y * y)
    r_safe = np.maximum(r, 1e-4)
    # Rankine-Holland swirl speed peaks near eyewall and decays gracefully outward
    rn = r_safe / max(eye_r, 0.03)
    omega = swirl_strength * (rn / (1.0 + np.power(rn, 1.65))) / np.maximum(r_safe, 0.07)
    # Lower troposphere spirals inward; upper anvil fans anticyclonically outward
    radial_vel = inflow_strength * (0.55 - 1.15 * z) * np.exp(-r_safe * 2.1)
    # Two-step RK2 backward advection for crisp non-distorting streamline curvature
    ang1 = -0.5 * omega
    c1, s1 = np.cos(ang1), np.sin(ang1)
    xm = (x * c1 - y * s1) * (1.0 + 0.5 * radial_vel)
    ym = (x * s1 + y * c1) * (1.0 + 0.5 * radial_vel)

    rm = np.maximum(np.sqrt(xm * xm + ym * ym), 1e-4)
    rnm = rm / max(eye_r, 0.03)
    omega2 = swirl_strength * (rnm / (1.0 + np.power(rnm, 1.65))) / np.maximum(rm, 0.07)
    ang2 = -omega2
    c2, s2 = np.cos(ang2), np.sin(ang2)
    xr = (x * c2 - y * s2) * (1.0 + radial_vel)
    yr = (x * s2 + y * c2) * (1.0 + radial_vel)
    return xr, yr


def generate_vortex_supercell_cells(
    rng: np.random.Generator,
) -> list[tuple[float, float, float, float, float, float, float, float, float]]:
    """
    Generate ~290 discrete, overlapping 3D cauliflower cumulonimbus & cumulus congestus
    cloud lobes arranged into:
      1. 3-tier overhanging amphitheater eye-wall buttresses & boiling overshooting crown turrets
      2. 5 asymmetric logarithmic spiral feeder / mesocyclone storm arms built from chains of
         individual sculpted storm cells of varying sizes & heights (NOT smooth ribbons!)
      3. Outer broken convective squall clusters & isolated cumulus puff streets
    Each tuple: (cx, cy, cz, r_tan, r_rad, rz, angle, peak_density, flat_base_z)
    """
    cells: list[tuple[float, float, float, float, float, float, float, float, float]] = []

    # 1. Three-tier overhanging amphitheater eyewall cauliflower buttresses & crown turrets
    # Tier 1: Lower-mid turbulent inflow wall-cloud shelves (z = 0.08..0.38)
    n_t1 = 22
    for i in range(n_t1):
        ang = (i / n_t1) * 2.0 * math.pi + rng.uniform(-0.10, 0.10)
        r = 0.074 + 0.012 * math.cos(2.0 * ang - 0.5) + rng.uniform(-0.008, 0.014)
        cx, cy = r * math.cos(ang), r * math.sin(ang)
        cz = rng.uniform(0.14, 0.28)
        r_tan = rng.uniform(0.032, 0.048)
        r_rad = rng.uniform(0.022, 0.034)
        rz = rng.uniform(0.14, 0.22)
        cells.append((cx, cy, cz, r_tan, r_rad, rz, ang + 1.38, rng.uniform(0.88, 1.04), 0.03))

    # Tier 2: Massive stepped mid-troposphere mesocyclone amphitheater cliffs (z = 0.26..0.72)
    n_t2 = 28
    for i in range(n_t2):
        ang = (i / n_t2) * 2.0 * math.pi + 0.14 + rng.uniform(-0.09, 0.09)
        r = 0.108 + 0.018 * math.cos(2.0 * ang + 0.35) + rng.uniform(-0.012, 0.018)
        cx, cy = r * math.cos(ang), r * math.sin(ang)
        cz = rng.uniform(0.42, 0.58)
        r_tan = rng.uniform(0.042, 0.068)
        r_rad = rng.uniform(0.030, 0.048)
        rz = rng.uniform(0.20, 0.30)
        cells.append((cx, cy, cz, r_tan, r_rad, rz, ang + 1.34, rng.uniform(0.92, 1.08), 0.08))

    # Tier 3: Towering sunlit boiling overshooting cauliflower crown domes (z = 0.56..0.98)
    n_t3 = 34
    for i in range(n_t3):
        ang = (i / n_t3) * 2.0 * math.pi - 0.08 + rng.uniform(-0.08, 0.08)
        r = 0.142 + 0.026 * math.cos(ang - 0.65) + rng.uniform(-0.018, 0.028)
        cx, cy = r * math.cos(ang), r * math.sin(ang)
        cz = rng.uniform(0.68, 0.84)
        r_tan = rng.uniform(0.044, 0.072)
        r_rad = rng.uniform(0.034, 0.055)
        rz = rng.uniform(0.16, 0.24)
        cells.append((cx, cy, cz, r_tan, r_rad, rz, ang + 1.28, rng.uniform(0.90, 1.10), 0.22))

    # 2. Five Asymmetric Multi-Scale Logarithmic Spiral Storm Arms (discrete chained supercells!)
    # Format: (base_theta, r_start, r_end, spiral_tightness, count, thickness_scale, height_scale, density_scale)
    arm_specs = [
        # Dominant grand sweeping primary supercell feeder tail (extends dramatically to r = 0.93!)
        (0.35, 0.150, 0.93, 2.75, 68, 1.32, 1.00, 1.02),
        # Strong counter-opposed main inner spiral canyon arm
        (3.48, 0.145, 0.72, 3.05, 52, 1.12, 0.95, 0.96),
        # Sculpted northern convective shoulder & secondary feeder band
        (1.92, 0.165, 0.64, 3.40, 38, 0.96, 0.88, 0.90),
        # Fragmented southern outer squall street over deep open ocean
        (4.92, 0.250, 0.84, 3.15, 34, 0.88, 0.78, 0.84),
        # Tight inner eyewall secondary helical terrace wrap (monumental stepped amphitheater!)
        (2.60, 0.130, 0.44, 3.85, 30, 0.88, 0.94, 0.94),
    ]

    for base_theta, r_start, r_end, k_log, count, thick_s, h_s, d_s in arm_specs:
        for j in range(count):
            t = j / max(count - 1, 1)
            # Small natural breaks only in outer tail so main arms flow coherently without "beaded dots"
            if t > 0.58 and rng.random() < 0.12:
                continue
            r = r_start * math.pow(r_end / r_start, t)
            theta = base_theta - k_log * math.log(max(r / r_start, 1e-4))
            r_jit = r + rng.uniform(-0.022, 0.022) * (0.40 + 0.90 * t)
            theta_jit = theta + rng.uniform(-0.09, 0.09) * (0.50 + 0.80 * t)
            cx, cy = r_jit * math.cos(theta_jit), r_jit * math.sin(theta_jit)

            tangent_ang = theta_jit + math.atan2(-1.0, k_log) + 0.5 * math.pi + rng.uniform(-0.14, 0.14)

            # Longer tangential overlap builds flowing sweeping storm fronts while keeping rich 3D turrets!
            core_factor = max(0.0, 1.0 - t)
            r_tan = (0.058 + 0.068 * math.sin(t * math.pi * 0.85) + 0.028 * core_factor) * thick_s * rng.uniform(0.78, 1.25)
            r_rad = r_tan * rng.uniform(0.42, 0.66)

            top_z = np.clip((0.90 - 0.44 * t) * h_s + rng.uniform(-0.10, 0.12), 0.26, 0.95)
            base_z = float(np.clip(0.02 + 0.05 * t + rng.uniform(0.0, 0.04), 0.02, 0.16))
            cz = base_z + (top_z - base_z) * rng.uniform(0.46, 0.62)
            rz = max(0.12, (top_z - base_z) * rng.uniform(0.48, 0.65))
            peak = d_s * (0.74 + 0.34 * core_factor) * rng.uniform(0.84, 1.10)
            cells.append((cx, cy, cz, r_tan, r_rad, rz, tangent_ang, peak, base_z))

            # Add boiling overhanging cauliflower upper turret + spreading anvil cap on inner/mid cells!
            if t < 0.76 and rng.random() < 0.62:
                sub_off = rng.uniform(-0.32, 0.32) * r_tan
                sub_rad_off = rng.uniform(-0.24, 0.24) * r_rad
                ct, st = math.cos(tangent_ang), math.sin(tangent_ang)
                sx = cx + ct * sub_off - st * sub_rad_off
                sy = cy + st * sub_off + ct * sub_rad_off
                scz = float(np.clip(cz + rz * rng.uniform(0.45, 0.80), 0.28, 0.92))
                s_tan = r_tan * rng.uniform(0.55, 0.84)
                s_rad = r_rad * rng.uniform(0.65, 1.05)
                srz = rz * rng.uniform(0.42, 0.62)
                cells.append((sx, sy, scz, s_tan, s_rad, srz, tangent_ang + rng.uniform(-0.22, 0.22), peak * 1.02, base_z + 0.10))

    # 3. Overhanging Upper Anvil & Outflow Canopy Lobes (flares gracefully outward at z = 0.64..0.95!)
    # Gives the classic HFW Superstorm / Cat-5 Hurricane flared amphitheater silhouette!
    n_anvil = 44
    for i in range(n_anvil):
        ang = (i / n_anvil) * 2.0 * math.pi + rng.uniform(-0.08, 0.08)
        r = rng.uniform(0.14, 0.42) * (0.84 + 0.34 * math.cos(ang - 0.55))
        cx, cy = r * math.cos(ang), r * math.sin(ang)
        cz = rng.uniform(0.68, 0.86)
        r_tan = rng.uniform(0.068, 0.118)
        r_rad = rng.uniform(0.048, 0.084)
        rz = rng.uniform(0.10, 0.16)
        # Anvil fans slightly anticyclonically outward compared to inner cyclonic arms
        cells.append((cx, cy, cz, r_tan, r_rad, rz, ang + 0.92 + rng.uniform(-0.20, 0.20), rng.uniform(0.66, 0.92), 0.50))

    # 4. Outer Feathered Cumulus Inflow Streets (elongated wispy cloud lines, zero round bubbles!)
    for _ in range(36):
        r = rng.uniform(0.52, 0.86)
        theta = rng.uniform(-math.pi, math.pi)
        cx, cy = r * math.cos(theta), r * math.sin(theta)
        tangent_ang = theta + 1.24 + rng.uniform(-0.18, 0.18)
        r_tan = rng.uniform(0.056, 0.105)
        r_rad = r_tan * rng.uniform(0.24, 0.42)
        cz = rng.uniform(0.14, 0.30)
        rz = rng.uniform(0.08, 0.15)
        cells.append((cx, cy, cz, r_tan, r_rad, rz, tangent_ang, rng.uniform(0.38, 0.62), 0.03))

    return cells


def bake_cat5_hurricane(width: int, height: int, depth: int, seed: int = 20261128) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Synthesize a 100% MapZeta original HFW/Nubis3-inspired Giant Volumetric Storm Vortex
    & Category-5 Super-Cyclone:
      - Crisp terraced 3-tier overhanging amphitheater eye wall (base eye ~0.048 -> top ~0.118)
      - ~320 discrete overlapping 3D cauliflower cumulonimbus supercell towers & sub-turrets
        chained along asymmetric logarithmic spiral inflow streamlines (ZERO cinnamon-roll ribbons!)
      - Deep clear-ocean spiral canyons & dramatic vertical cauliflower relief
      - True 3D inverted Worley Dimensional-Profile erosion advected by M.D.R. helical vortex flow
      - Delicate anticyclonic filamentous cirrus outflow canopy + low inflow scud collar
      - True 3D multi-scale cavity + zenith ambient occlusion for chiaroscuro volumetric depth
    """
    rng = np.random.default_rng(seed)
    t0 = time.perf_counter()

    xs = np.linspace(-1.0, 1.0, width, dtype=np.float32)
    ys = np.linspace(-1.0, 1.0, height, dtype=np.float32)
    zs = np.linspace(0.0, 1.0, depth, dtype=np.float32)
    yy, xx = np.meshgrid(ys, xs, indexing="ij")  # [H, W]
    r2d = np.sqrt(xx * xx + yy * yy)
    theta2d = np.arctan2(yy, xx)

    # True 3D periodic inverted Worley cauliflower tiles (64^3 = fast <1.5s, exact convex cloud puffs!)
    w_coarse = tileable_worley_3d(64, 48, rng)
    w_mid = tileable_worley_3d(64, 240, rng)
    w_fine = tileable_worley_3d(64, 960, rng)
    worley_billow_tile = np.clip(w_coarse * 0.44 + w_mid * 0.36 + w_fine * 0.20, 0.0, 1.0)
    worley_erode_tile = np.clip(w_mid * 0.50 + w_fine * 0.50, 0.0, 1.0)

    # Broad asymmetric 2D turbulence for organic flow meander & cirrus streaks
    n2_macro = multi_scale_noise_2d((height, width), [((6, 6), 0.52), ((14, 14), 0.30), ((30, 30), 0.18)], rng)
    n2_fine = multi_scale_noise_2d((height, width), [((24, 24), 0.44), ((56, 56), 0.36), ((112, 112), 0.20)], rng)

    # Subtle natural mesovortex eye eccentricity (polygonal 3/4-lobe organic storm eye)
    eye_wobble = (
        0.0042 * np.cos(2.0 * theta2d + 0.55)
        + 0.0028 * np.sin(3.0 * theta2d - 1.15)
        + (n2_macro - 0.5) * 0.0075
    )
    r_eff = np.maximum(0.0, r2d + eye_wobble)

    # Strongly asymmetric outer containment: grand sweeping SE/E comma tail out to r = 0.95,
    # tighter feathered NW edge (~0.62) so the storm silhouette NEVER looks circular!
    asym_outer = 0.75 + 0.20 * np.cos(theta2d + 0.65 + (n2_macro - 0.5) * 0.95) + (n2_fine - 0.5) * 0.09
    asym_outer = np.clip(asym_outer, 0.58, 0.95)
    outer_contain = (1.0 - smoothstep(asym_outer - 0.20, asym_outer, r2d)) * (1.0 - smoothstep(0.86, 0.96, r2d))

    # Generate discrete 3D cauliflower supercell cloud cells
    cells = generate_vortex_supercell_cells(rng)
    print(f"Generated {len(cells)} discrete 3D cauliflower vortex supercell lobes")

    density = np.zeros((depth, height, width), dtype=np.float32)
    convective = np.zeros((depth, height, width), dtype=np.float32)

    # Precompute anticyclonic outer cirrus streak field (delicate wispy filaments fanning outward)
    log_r_safe = np.log(np.maximum(r_eff, 0.03))
    out_ang = theta2d - 1.65 * log_r_safe
    cirrus_filaments = (
        0.34 * (0.5 + 0.5 * np.cos(7.0 * out_ang + (n2_macro - 0.5) * 4.5 + 0.4))
        + 0.36 * (0.5 + 0.5 * np.cos(15.0 * out_ang + (n2_fine - 0.5) * 5.2 - 1.7))
        + 0.30 * (0.5 + 0.5 * np.cos(27.0 * out_ang + (n2_fine - 0.5) * 6.0 + 2.1))
    )
    outflow_jet = 0.38 + 0.62 * smoothstep(-0.30, 0.80, np.cos(theta2d - 0.65 + (n2_macro - 0.5) * 1.1))

    for k in range(depth):
        z = float(zs[k])  # 0.0 = cloud base (~500 m), 1.0 = tropopause anvil (~15 km)

        # Smooth outward-flaring stadium eye funnel (ZERO horizontal pancake steps!)
        # Sculpted organically by vertical billowing convective ridges & 3D cauliflower buttresses.
        eye_r = 0.048 + 0.068 * (z ** 1.22)

        # M.D.R. helical vortex advection of coordinates for 3D Worley cauliflower sculpting
        ax, ay = mdr_vortex_advect(xx, yy, z, swirl_strength=0.62, inflow_strength=0.14, eye_r=eye_r)
        # Sample advected 3D inverted Worley cauliflower billows & fine erosion
        uz_arr = np.full_like(xx, z * 1.45)
        w_macro = sample_tiled_3d(worley_billow_tile, ax * 2.15 + 0.5, ay * 2.15 + 0.5, uz_arr)
        w_detail = sample_tiled_3d(worley_erode_tile, ax * 5.20 + 0.25, ay * 5.20 + 0.25, uz_arr * 2.2 + 0.13)
        # Vertical convective cauliflower ribs along the stadium eyewall (vertical towers, NOT horizontal stripes!)
        w_vertical = sample_tiled_3d(
            worley_billow_tile,
            (theta2d / (2.0 * math.pi)) * 4.0 - z * 0.28,
            r2d * 6.0,
            uz_arr * 0.85,
        )
        # Radial-aligned shear Worley for wispy torn outer cloud filaments
        w_shear = sample_tiled_3d(
            worley_erode_tile,
            (theta2d / (2.0 * math.pi)) * 3.0 + z * 0.30,
            r2d * 5.2 - z * 0.25,
            uz_arr * 1.4,
        )

        # Dramatic organic billowing cauliflower lobes jutting gently along the eye wall
        eye_lobe_sculpt = (
            (w_macro - 0.50) * (0.018 + 0.016 * z)
            + (w_vertical - 0.50) * 0.014
            + (w_detail - 0.50) * 0.008
        )
        r_eye_local = r_eff + eye_lobe_sculpt
        inner_eye_mask = smoothstep(eye_r - 0.008, eye_r + 0.015, r_eye_local)

        # 1. Sculpted Vertical-Turret Stadium Eye Wall (deeply textured with vertical convective buttresses,
        #    zero concentric horizontal pancake rings!)
        wall_outer_r = eye_r + 0.064 + 0.056 * (z ** 0.92) + 0.026 * (w_macro - 0.5)
        wall_radial = inner_eye_mask * (1.0 - smoothstep(eye_r + 0.022, wall_outer_r, r_eff))
        vert_buttress = 0.62 + 0.48 * (w_vertical * 0.58 + w_macro * 0.42)
        wall_top = 0.74 + 0.24 * (w_macro * 0.55 + w_vertical * 0.45)
        wall_vert = smoothstep(0.01, 0.08, z) * (1.0 - smoothstep(wall_top - 0.20, wall_top, z))
        core_wall_profile = wall_radial * wall_vert * vert_buttress

        # 2. Vectorized Soft-Union Accumulation of All Discrete 3D Cauliflower Supercell Lobes!
        # Apply gentle M.D.R. + turbulent domain warp so stacked metaballs flow seamlessly in a vortex!
        warp_scale = 0.024 + 0.016 * z
        wx = xx + (w_macro - 0.5) * warp_scale * 1.35 + (n2_macro - 0.5) * 0.028
        wy = yy + (w_detail - 0.5) * warp_scale * 1.10 + (n2_fine - 0.5) * 0.022
        # Mild vertical helical twist with altitude (realistic warm-core cyclonic updraft lean!)
        twist_ang = -0.36 * z
        ctw, stw = math.cos(twist_ang), math.sin(twist_ang)
        tx = wx * ctw - wy * stw
        ty = wx * stw + wy * ctw

        cell_profile = core_wall_profile.copy()

        for cx, cy, cz, r_tan, r_rad, rz, ang, peak, flat_base in cells:
            if z < flat_base - 0.03 or z < cz - rz * 1.32 or z > cz + rz * 1.32:
                continue
            dz = (z - cz) / max(rz, 1e-3)
            dz2 = dz * dz
            if dz2 >= 1.62:
                continue
            # Tight bounding box culling in array indices (huge speedup: 5-12x faster!)
            rad_bound = max(r_tan, r_rad) * 1.35 + 0.055
            ix0 = max(0, int((cx - rad_bound + 1.0) * 0.5 * (width - 1)))
            ix1 = min(width, int((cx + rad_bound + 1.0) * 0.5 * (width - 1)) + 2)
            iy0 = max(0, int((cy - rad_bound + 1.0) * 0.5 * (height - 1)))
            iy1 = min(height, int((cy + rad_bound + 1.0) * 0.5 * (height - 1)) + 2)
            if ix0 >= ix1 or iy0 >= iy1:
                continue

            dx_loc = tx[iy0:iy1, ix0:ix1] - cx
            dy_loc = ty[iy0:iy1, ix0:ix1] - cy
            ca, sa = math.cos(ang), math.sin(ang)
            u_tan = (dx_loc * ca + dy_loc * sa) / max(r_tan, 1e-3)
            u_rad = (-dx_loc * sa + dy_loc * ca) / max(r_rad, 1e-3)
            d3 = np.sqrt(u_tan * u_tan + u_rad * u_rad + dz2)

            # Nubis3-style Dimensional Profile: smooth radial+vertical gradient [0..1]
            # with authentic flat condensation base and rounded boiling cauliflower dome top!
            base_cut = smoothstep(flat_base - 0.015, flat_base + 0.075, z)
            raw_p = np.clip(1.0 - d3, 0.0, 1.0) * base_cut * peak

            # Polynomial smooth-max merges adjacent supercell lobes organically into towering cloud banks
            dst = cell_profile[iy0:iy1, ix0:ix1]
            k_smooth = 0.14
            h_blend = np.clip(0.5 + 0.5 * (raw_p - dst) / k_smooth, 0.0, 1.0)
            merged = dst * (1.0 - h_blend) + raw_p * h_blend + k_smooth * h_blend * (1.0 - h_blend) * ((dst > 0.01) & (raw_p > 0.01))
            cell_profile[iy0:iy1, ix0:ix1] = np.clip(merged, 0.0, 1.15)

        # Keep central calm eye sharply carved open
        cell_profile *= inner_eye_mask

        # 3. Nubis3 Dimensional-Profile 3D Worley Cauliflower Erosion!
        # Stronger wind-shear erosion on outer arms removes any round bubble appearance while carving
        # crisp boiling 3D cauliflower silhouettes across the entire vortex!
        billow_composite = w_macro * 0.44 + w_detail * 0.34 + w_shear * 0.22
        outer_shear = smoothstep(0.45, 0.88, r2d)
        erode_strength = 0.36 + 0.14 * outer_shear - 0.08 * z
        eroded = cell_profile - (1.0 - billow_composite) * erode_strength * (1.0 - 0.48 * np.clip(cell_profile, 0.0, 1.0))
        d_conv = smoothstep(0.04, 0.56, eroded) * np.clip(0.54 + 0.68 * billow_composite, 0.0, 1.15)
        d_conv = np.clip(d_conv, 0.0, 1.0)

        # 4. Low-Level Swirling Inflow Scud & Eye-Floor Mist Collar (z = 0.02..0.22)
        low_vert = smoothstep(0.0, 0.05, z) * (1.0 - smoothstep(0.11, 0.23, z))
        if low_vert > 1e-4:
            # Swirling ragged wisps clinging beneath outer arms and curling into the eye collar
            inflow_halo = smoothstep(0.04, 0.28, cell_profile) * smoothstep(0.42, 0.86, w_shear * 0.55 + w_detail * 0.45)
            collar_ring = smoothstep(eye_r - 0.008, eye_r + 0.012, r_eff) * (1.0 - smoothstep(eye_r + 0.022, eye_r + 0.075, r_eff))
            collar_wisp = collar_ring * smoothstep(0.46, 0.85, w_shear * 0.60 + w_macro * 0.40) * 0.42
            # Delicate sparse hub-cloud wisp near calm eye ocean floor
            hub_wisp = (1.0 - smoothstep(0.008, 0.024, r_eff)) * smoothstep(0.62, 0.90, w_detail) * 0.16
            d_low = np.clip((inflow_halo * 0.34 + collar_wisp + hub_wisp) * low_vert, 0.0, 1.0)
        else:
            d_low = np.zeros_like(r2d)

        # 5. Silky Translucent Anticyclonic Cirrus Outflow Veils + Mid-Level Spiral Feeder Mist (z = 0.56..0.98)
        # Feathery high-altitude ice-crystal streamers sweeping gracefully outward from the flaring anvil
        # over the dark ocean moats & bridging outer spiral arms!
        outflow_vert = smoothstep(0.56, 0.74, z) * (1.0 - smoothstep(0.86, 0.99, z))
        if outflow_vert > 1e-4:
            streak_mask = smoothstep(0.40, 0.86, cirrus_filaments * 0.56 + w_shear * 0.28 + w_detail * 0.16)
            out_rad = smoothstep(eye_r + 0.01, eye_r + 0.12, r_eff) * (1.0 - smoothstep(0.48, 0.94, r_eff))
            d_cirrus = np.clip(out_rad * outflow_vert * outflow_jet * streak_mask * 0.34, 0.0, 1.0)
        else:
            d_cirrus = np.zeros_like(r2d)

        slice_d = np.clip(np.maximum(d_conv, np.maximum(d_low, d_cirrus)), 0.0, 1.0)
        slice_d *= outer_contain
        slice_d = np.where(slice_d > 0.016, slice_d, 0.0)

        # Channel G: convective cauliflower sculpting factor (1.0 on storm towers/eyewall, ~0.15 on cirrus)
        conv_share = d_conv / np.maximum(slice_d, 1e-4)
        type_val = np.clip(0.14 + 0.84 * np.clip(conv_share, 0.0, 1.0) * (0.94 - 0.26 * z), 0.12, 1.0)
        type_val = np.where(slice_d > 0.0, type_val, 0.0)

        density[k] = slice_d
        convective[k] = type_val

    # 6. True 3D Volumetric Cavity + Terraced-Canyon + Zenith Ambient Occlusion (Channel B)
    # Gives dramatic HFW/Nubis3 chiaroscuro depth: sunlit boiling turret crowns blaze bright (0.95-1.0),
    # while deep recessed spiral canyons, inter-arm crevices & under-shelves fall into rich storm shadow (0.10-0.35)!
    cum_top = np.cumsum(density[::-1], axis=0)[::-1]
    sky_trans = np.exp(-cum_top * 0.34)
    # Multi-scale 3D local enclosure (measures whether voxel sits inside a canyon/under-shelf vs exposed ridge)
    local_mid = gaussian_filter(density, sigma=(1.8, 3.6, 3.6), mode="constant", cval=0.0)
    local_broad = gaussian_filter(density, sigma=(3.5, 9.0, 9.0), mode="constant", cval=0.0)
    # Compare current height against surrounding canopy height (crevice detector!)
    enclosure = np.clip(local_mid * 0.62 + local_broad * 0.38, 0.0, 1.0)
    cavity_open = np.clip(1.0 - 0.62 * enclosure * (1.0 - 0.55 * zs[:, None, None]), 0.14, 1.0)
    z_lift = 0.22 + 0.78 * np.power(zs[:, None, None], 0.82)
    ambient = np.clip(sky_trans * cavity_open * 0.76 + z_lift * 0.24, 0.10, 1.0).astype(np.float32)

    dt = time.perf_counter() - t0
    occ_pct = 100.0 * float(np.mean(density > 0.0))
    print(f"Synthesized HFW/Nubis3 Giant Vortex {width}x{height}x{depth} in {dt:.2f}s (occupied: {occ_pct:.2f}%)")
    return density, convective, ambient


def load_vdb_or_external(args: argparse.Namespace) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Load an external OpenVDB (.vdb), NumPy (.npz), or raw float32 density volume and resample."""
    width, height, depth = args.width, args.height, args.depth
    raw_density: np.ndarray | None = None

    if args.input_vdb:
        vdb_path = Path(args.input_vdb)
        try:
            import openvdb as vdb_mod  # type: ignore
        except ImportError:
            try:
                import pyopenvdb as vdb_mod  # type: ignore
            except ImportError as exc:
                raise RuntimeError(
                    "Reading .vdb files requires 'openvdb' or 'pyopenvdb' installed in Python "
                    "(or export to .npz/.bin and pass --input-npz / --input-raw)."
                ) from exc
        grids = vdb_mod.readAllGridMetadata(str(vdb_path))
        grid_name = args.vdb_grid or (grids[0].name if grids else "density")
        grid = vdb_mod.read(str(vdb_path), grid_name)
        bbox = grid.evalActiveVoxelBoundingBox()
        bmin, bmax = np.array(bbox[0], dtype=np.int64), np.array(bbox[1], dtype=np.int64)
        ext = np.maximum(bmax - bmin + 1, 1)
        dense = np.zeros(tuple(int(x) for x in ext), dtype=np.float32)
        grid.copyToArray(dense, ijk=tuple(int(x) for x in bmin))
        if args.vdb_y_up:
            dense = np.transpose(dense, (1, 2, 0))
        else:
            dense = np.transpose(dense, (2, 1, 0))
        raw_density = dense
    elif args.input_npz:
        data = np.load(args.input_npz)
        key = args.vdb_grid or ("density" if "density" in data else list(data.keys())[0])
        raw_density = np.asarray(data[key], dtype=np.float32)
    elif args.input_raw:
        rw, rh, rd = (int(x) for x in args.raw_dims.lower().split("x"))
        raw_density = np.fromfile(args.input_raw, dtype=np.float32).reshape((rd, rh, rw))

    assert raw_density is not None
    sd, sh, sw = raw_density.shape
    density = zoom(raw_density, (depth / sd, height / sh, width / sw), order=1, mode="constant", cval=0.0)
    peak = float(np.percentile(density[density > 0], 99.5)) if np.any(density > 0) else 1.0
    density = np.clip(density / max(peak, 1e-5), 0.0, 1.0).astype(np.float32)
    density = np.where(density > 0.01, density, 0.0)
    zs = np.linspace(0.0, 1.0, depth, dtype=np.float32)[:, None, None]
    convective = np.where(density > 0.0, np.clip(0.35 + 0.65 * density * (1.0 - 0.3 * zs), 0.15, 1.0), 0.0).astype(np.float32)
    cum_top = np.cumsum(density[::-1], axis=0)[::-1]
    local_mid = gaussian_filter(density, sigma=(1.8, 3.6, 3.6), mode="constant", cval=0.0)
    ambient = np.clip(np.exp(-cum_top * 0.30) * (1.0 - 0.45 * local_mid) * 0.74 + (0.28 + 0.72 * zs) * 0.26, 0.12, 1.0).astype(np.float32)
    return density, convective, ambient


def compute_conservative_sdf_normalized(density: np.ndarray) -> tuple[np.ndarray, float, float]:
    """
    Compute exact 26-connected trilinear-conservative 3D Euclidean SDF in normalized horizontal
    radius units (horizontal diameter = 2.0 units across W/H, vertical span = 0.025 units).
    """
    d, h, w = density.shape
    occupied = density > 0.0
    struct26 = np.ones((3, 3, 3), dtype=bool)
    support = binary_dilation(occupied, structure=struct26, iterations=1)
    dx = 2.0 / w
    dy = 2.0 / h
    dz = 0.025 / d
    ext_dist = distance_transform_edt(~support, sampling=(dz, dy, dx)).astype(np.float32)
    int_dist = distance_transform_edt(occupied, sampling=(dz, dy, dx)).astype(np.float32)
    trilinear_margin = float(math.sqrt(dx * dx + dy * dy + dz * dz))
    sdf = np.where(support, -np.maximum(min(dx, dy), int_dist), np.maximum(0.0, ext_dist - trilinear_margin))
    sdf_min = -0.10
    sdf_max = 0.45
    sdf_norm = np.clip((sdf - sdf_min) / (sdf_max - sdf_min), 0.0, 1.0)
    return sdf_norm, sdf_min, sdf_max


def write_mzcv(
    path: Path,
    rgba: np.ndarray,
    sdf_min: float,
    sdf_max: float,
    compress: bool = True,
) -> dict:
    depth, height, width, channels = rgba.shape
    assert channels == 4 and rgba.dtype == np.uint8
    raw = rgba.tobytes(order="C")
    if compress:
        payload = zlib.compress(raw, level=9)
        comp_id = MZCV_COMPRESS_DEFLATE
    else:
        payload = raw
        comp_id = MZCV_COMPRESS_RAW

    header = struct.pack(
        "<4sIIIIIIffI24s",
        MZCV_MAGIC,
        MZCV_VERSION,
        width,
        height,
        depth,
        MZCV_FORMAT_RGBA8,
        comp_id,
        float(sdf_min),
        float(sdf_max),
        len(payload),
        b"\x00" * 24,
    )
    assert len(header) == MZCV_HEADER_BYTES
    blob = header + payload
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(blob)
    sha256 = hashlib.sha256(blob).hexdigest()
    return {
        "path": str(path),
        "width": width,
        "height": height,
        "depth": depth,
        "format": "rgba8unorm",
        "compression": "deflate" if compress else "raw",
        "rawBytes": len(raw),
        "bytes": len(blob),
        "ratio": round(len(blob) / len(raw), 4),
        "sdfMinNorm": sdf_min,
        "sdfMaxNorm": sdf_max,
        "sha256": sha256,
    }


def write_audit_png(path: Path, density: np.ndarray, ambient: np.ndarray, sdf_norm: np.ndarray) -> None:
    """Save 2x2 diagnostic visual sheet: Oblique-Sun Top Render, Mid slice, Upper Crown/Cirrus slice, Vertical Cross-Section."""
    d, h, w = density.shape
    # Panel 1: Directional oblique-sun + cavity-AO top-down render over deep sapphire ocean
    # Shift density slightly along sun vector (+x, -y) to visualize true 3D turret shadows!
    sun_blocker = np.roll(np.roll(density, shift=-4, axis=2), shift=2, axis=1)
    sun_shadow = np.exp(-np.cumsum(sun_blocker[::-1], axis=0) * 0.28)
    trans = np.exp(-np.cumsum(density[::-1], axis=0) * 0.26)
    direct = np.sum(density[::-1] * sun_shadow * trans, axis=0) * 0.36
    amb_lit = np.sum(density[::-1] * ambient[::-1] * trans, axis=0) * 0.16
    alpha = 1.0 - np.exp(-np.sum(density, axis=0) * 0.28)
    ocean = np.array([0.05, 0.17, 0.38], dtype=np.float32)
    cloud_rgb = (
        direct[:, :, None] * np.array([1.05, 1.00, 0.94], dtype=np.float32)
        + amb_lit[:, :, None] * np.array([0.52, 0.66, 0.88], dtype=np.float32)
    )
    top_rgb = ocean[None, None, :] * (1.0 - alpha[:, :, None]) + np.clip(cloud_rgb, 0.0, 1.0)
    p1 = (np.clip(top_rgb, 0.0, 1.0) * 255).astype(np.uint8)

    # Panel 2: Mid-troposphere sculpted supercell terrace slice (z ~ 44%)
    mid = density[int(d * 0.44)]
    p2 = np.repeat((np.clip(mid, 0, 1) * 255).astype(np.uint8)[:, :, None], 3, axis=2)

    # Panel 3: High-altitude overshooting turrets & anticyclonic cirrus outflow slice (z ~ 78%)
    hi = density[int(d * 0.78)]
    p3 = np.repeat((np.clip(hi, 0, 1) * 255).astype(np.uint8)[:, :, None], 3, axis=2)

    # Panel 4: Vertical East-West cross-section through the terraced eye (y = H/2)
    cross = density[:, h // 2, :][::-1]
    cross_img = Image.fromarray((np.clip(cross, 0, 1) * 255).astype(np.uint8)).resize((w, h), Image.Resampling.BILINEAR)
    p4 = np.repeat(np.asarray(cross_img)[:, :, None], 3, axis=2)

    sheet = np.zeros((h * 2, w * 2, 3), dtype=np.uint8)
    sheet[0:h, 0:w] = p1
    sheet[0:h, w : 2 * w] = p2
    sheet[h : 2 * h, 0:w] = p3
    sheet[h : 2 * h, w : 2 * w] = p4
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(sheet).save(path)


def main() -> None:
    parser = argparse.ArgumentParser(description="Bake MapZeta curved spherical-shell 3D vortex/cyclone volume (.mzcv)")
    parser.add_argument("--preset", default="cat5", choices=["cat5"])
    parser.add_argument("--input-vdb", default=None)
    parser.add_argument("--input-npz", default=None)
    parser.add_argument("--input-raw", default=None)
    parser.add_argument("--raw-dims", default="384x384x48")
    parser.add_argument("--vdb-grid", default=None)
    parser.add_argument("--vdb-y-up", action="store_true")
    parser.add_argument("--width", type=int, default=384)
    parser.add_argument("--height", type=int, default=384)
    parser.add_argument("--depth", type=int, default=48)
    parser.add_argument("--raw", action="store_true", help="Write uncompressed payload")
    parser.add_argument(
        "--output",
        default="src/render/features/volume/clouds/assets/cyclone_cat5_384.mzcv",
    )
    parser.add_argument(
        "--audit-png",
        default=".ai/subagents_tasks/2026-11-24/horizon-regional-cloud-stage1/phase-b-captures/cyclone_cat5_384_audit.png",
    )
    args = parser.parse_args()

    if args.input_vdb or args.input_npz or args.input_raw:
        density, convective, ambient = load_vdb_or_external(args)
    else:
        density, convective, ambient = bake_cat5_hurricane(args.width, args.height, args.depth)

    t_sdf = time.perf_counter()
    sdf_norm, sdf_min, sdf_max = compute_conservative_sdf_normalized(density)
    print(f"Computed exact 26-connected conservative 3D EDT SDF in {time.perf_counter() - t_sdf:.2f}s")

    rgba = np.empty((args.depth, args.height, args.width, 4), dtype=np.uint8)
    rgba[..., 0] = np.clip(np.round(density * 255.0), 0, 255).astype(np.uint8)
    rgba[..., 1] = np.clip(np.round(convective * 255.0), 0, 255).astype(np.uint8)
    rgba[..., 2] = np.clip(np.round(ambient * 255.0), 0, 255).astype(np.uint8)
    rgba[..., 3] = np.clip(np.round(sdf_norm * 255.0), 0, 255).astype(np.uint8)

    meta = write_mzcv(Path(args.output), rgba, sdf_min, sdf_max, compress=not args.raw)
    if args.audit_png:
        write_audit_png(Path(args.audit_png), density, ambient, sdf_norm)
    print(json.dumps(meta, indent=2))


if __name__ == "__main__":
    main()
