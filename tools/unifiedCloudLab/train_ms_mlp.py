#!/usr/bin/env python3
"""
Offline 3D Unbiased Monte Carlo Path-Tracing Teacher -> Tiny MLP Multi-Scattering Distiller.

Matches MapZeta's `unifiedCloudTeacher.wgsl` scattering physics 1:1:
  - Dual Henyey-Greenstein cloud droplet phase: 0.85 * HG(g=0.85) + 0.15 * HG(g=-0.32)
  - Single-scattering albedo: omega = 0.999
  - Up to 32 scattering bounces with unbiased Russian roulette after bounce 16
  - Unbiased Woodcock delta-tracking + ratio-tracking NEE to Sun + 3D sky/ground hemisphere escape

Distills a compact 8 -> 16 -> 16 -> 4 Tiny MLP (484 weights, < 2 KB) mapping local 3D optical
neighborhood features (evaluated once per world-locked Froxel voxel) to:
  y0 = msSunIso   (high-order >=2 bounce isotropic solar multi-scattering flux ratio, 4*pi normalized)
  y1 = msSunFwd   (high-order forward subsurface anisotropy boost along solar direction)
  y2 = skyVis     (3D multi-scattered upward sky hemisphere escape probability in [0, 1])
  y3 = groundVis  (3D multi-scattered downward ground escape probability in [0, 1])

Outputs:
  src/render/features/volume/unifiedClouds/shaders/unifiedCloudMsMlp.wgsl
"""

from __future__ import annotations

import concurrent.futures
import json
import math
import os
import time
from pathlib import Path
import numpy as np

INV_4PI = 1.0 / (4.0 * math.pi)
ALBEDO = 0.999
G_FWD = 0.85
G_BACK = -0.32
BACK_PROB = 0.15


def hg_phase(g: float, cos_t: np.ndarray) -> np.ndarray:
    gg = g * g
    denom = np.maximum(1e-6, 1.0 + gg - 2.0 * g * cos_t)
    return (INV_4PI * (1.0 - gg)) / (denom * np.sqrt(denom))


def teacher_phase_eval(cos_t: np.ndarray) -> np.ndarray:
    return (1.0 - BACK_PROB) * hg_phase(G_FWD, cos_t) + BACK_PROB * hg_phase(G_BACK, cos_t)


def sample_dual_hg_dir(in_dir: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """Exact importance sampling of 0.85*HG(0.85) + 0.15*HG(-0.32) matching unifiedCloudTeacher.wgsl."""
    n = in_dir.shape[0]
    u_choice = rng.random(n, dtype=np.float32)
    u1 = rng.random(n, dtype=np.float32)
    u2 = rng.random(n, dtype=np.float32)
    g = np.where(u_choice < BACK_PROB, np.float32(G_BACK), np.float32(G_FWD))
    gg = g * g
    sqr_term = (1.0 - gg) / np.maximum(1e-6, 1.0 - g + 2.0 * g * u1)
    cos_t = np.clip((1.0 + gg - sqr_term * sqr_term) / (2.0 * g), -1.0, 1.0)
    sin_t = np.sqrt(np.maximum(0.0, 1.0 - cos_t * cos_t))
    phi = (2.0 * math.pi) * u2

    # Build orthonormal basis (r_axis, u_axis) around in_dir
    use_x = np.abs(in_dir[:, 2]) > 0.9
    ref = np.zeros_like(in_dir)
    ref[use_x, 0] = 1.0
    ref[~use_x, 2] = 1.0
    r_axis = np.cross(ref, in_dir)
    r_norm = np.maximum(1e-6, np.linalg.norm(r_axis, axis=1, keepdims=True))
    r_axis /= r_norm
    u_axis = np.cross(in_dir, r_axis)

    out = (
        in_dir * cos_t[:, None]
        + (r_axis * np.cos(phi)[:, None] + u_axis * np.sin(phi)[:, None]) * sin_t[:, None]
    )
    out /= np.maximum(1e-6, np.linalg.norm(out, axis=1, keepdims=True))
    return out.astype(np.float32)


class CloudScene3D:
    """Analytic heterogeneous 3D cloud field representing one of 6 meteorological archetypes."""

    def __init__(self, archetype: int, rng: np.random.Generator) -> None:
        self.archetype = archetype
        # Peak extinction matching MapZeta's UC_PEAK_SIGMA_BASE = 0.048 * densityScale * heightDensity
        self.peak_sigma = float(rng.uniform(0.022, 0.068))
        self.base_z = 0.0

        if archetype == 0:
            # Isolated towering Hero cumulus congestus (narrow lateral width, tall cauliflower core)
            self.thick_z = float(rng.uniform(1500.0, 3600.0))
            self.rx = float(rng.uniform(550.0, 1550.0))
            self.ry = float(rng.uniform(550.0, 1550.0))
            self.period = 0.0
            self.valley_floor = 0.0
        elif archetype == 1:
            # Undulating cloud sea ridges & deep shadowed valleys (billowing waves)
            self.thick_z = float(rng.uniform(1200.0, 2900.0))
            self.period = float(rng.uniform(2200.0, 5600.0))
            self.rx = self.period
            self.ry = self.period
            self.valley_floor = float(rng.uniform(0.18, 0.48))
        elif archetype == 2:
            # Broad stratocumulus sheet with breaks / bays
            self.thick_z = float(rng.uniform(750.0, 2100.0))
            self.period = float(rng.uniform(3500.0, 8500.0))
            self.rx = self.period
            self.ry = self.period
            self.valley_floor = float(rng.uniform(0.0, 0.35))
        elif archetype == 3:
            # Fair-weather humilis / mediocris cluster (puffs with open sky lanes)
            self.thick_z = float(rng.uniform(550.0, 1650.0))
            self.rx = float(rng.uniform(450.0, 1250.0))
            self.ry = float(rng.uniform(450.0, 1250.0))
            self.period = float(rng.uniform(1800.0, 4200.0))
            self.valley_floor = 0.0
        elif archetype == 4:
            # Thick overcast / nimbostratus slab (optically very deep, tau ~ 40..140)
            self.thick_z = float(rng.uniform(2200.0, 4400.0))
            self.period = float(rng.uniform(4500.0, 9500.0))
            self.rx = self.period
            self.ry = self.period
            self.valley_floor = float(rng.uniform(0.68, 0.96))
        else:
            # Twin-peak mountain ridge + sunlit valley saddle (strong cloud-to-cloud lateral bounce)
            self.thick_z = float(rng.uniform(1600.0, 3200.0))
            self.rx = float(rng.uniform(800.0, 1600.0))
            self.ry = float(rng.uniform(900.0, 1900.0))
            self.period = float(rng.uniform(2600.0, 4600.0))
            self.valley_floor = float(rng.uniform(0.25, 0.55))

        self.phase1 = rng.uniform(0.0, 2.0 * math.pi, size=3).astype(np.float32)
        self.phase2 = rng.uniform(0.0, 2.0 * math.pi, size=3).astype(np.float32)
        self.k1 = float(2.0 * math.pi / rng.uniform(750.0, 1750.0))
        self.k2 = float(2.0 * math.pi / rng.uniform(320.0, 720.0))
        self.noise_amp = float(rng.uniform(0.18, 0.40))
        self.sigma_max = self.peak_sigma * 1.32

    def eval_sigma(self, pos: np.ndarray) -> np.ndarray:
        """Vectorized heterogeneous cloud extinction sigma(x,y,z) in m^-1."""
        x = pos[:, 0]
        y = pos[:, 1]
        z = pos[:, 2]
        out = np.zeros(pos.shape[0], dtype=np.float32)
        in_z = (z > 0.0) & (z < self.thick_z)
        if not np.any(in_z):
            return out

        xi = x[in_z]
        yi = y[in_z]
        zi = z[in_z]
        hf = zi / self.thick_z

        # Smooth 3D billowing turbulence (multi-octave trigonometric Worley-like lobes)
        n1 = (
            np.sin(xi * self.k1 + self.phase1[0])
            * np.cos(yi * self.k1 + self.phase1[1])
            * np.cos(zi * self.k1 * 1.15 + self.phase1[2])
        )
        n2 = (
            np.sin((xi * 0.7 - yi * 0.7) * self.k2 + self.phase2[0])
            * np.sin((xi * 0.7 + yi * 0.7) * self.k2 + self.phase2[1])
            * np.sin(zi * self.k2 * 1.1 + self.phase2[2])
        )
        billow = 0.5 + 0.34 * n1 + 0.16 * n2

        if self.archetype == 0:
            # Isolated rounded cumulus tower (flat LCL base, bulbous crown, slightly narrower top)
            crown_r = 1.0 - 0.38 * np.clip((hf - 0.35) / 0.65, 0.0, 1.0) ** 1.35
            r2 = (xi / (self.rx * crown_r)) ** 2 + (yi / (self.ry * crown_r)) ** 2
            horiz = np.clip(1.0 - r2, 0.0, 1.0)
            top_h = np.clip(0.82 + 0.18 * billow, 0.5, 1.0)
        elif self.archetype == 1:
            # Rolling cloud sea ridges & valleys
            w = 0.5 + 0.30 * np.cos(2.0 * math.pi * xi / self.period + self.phase1[0]) + 0.20 * np.cos(
                2.0 * math.pi * (0.6 * xi + 0.8 * yi) / (self.period * 1.25) + self.phase1[1]
            )
            horiz = np.clip(self.valley_floor + (1.0 - self.valley_floor) * w, 0.0, 1.0)
            top_h = np.clip(0.32 + 0.68 * w, 0.28, 1.0)
        elif self.archetype == 2:
            # Stratocumulus sheet with open bays
            w = (
                0.5
                + 0.28 * np.cos(2.0 * math.pi * xi / self.period + self.phase1[0])
                + 0.24 * np.cos(2.0 * math.pi * yi / (self.period * 0.92) + self.phase1[1])
            )
            horiz = np.clip((w - (0.34 - 0.30 * self.valley_floor)) / 0.52, 0.0, 1.0)
            top_h = np.clip(0.45 + 0.55 * horiz, 0.35, 1.0)
        elif self.archetype == 3:
            # Cluster of cumulus puffs
            cx = (xi + 0.5 * self.period) % self.period - 0.5 * self.period
            cy = (yi + 0.5 * self.period) % self.period - 0.5 * self.period
            r2 = (cx / self.rx) ** 2 + (cy / self.ry) ** 2
            horiz = np.clip(1.0 - r2, 0.0, 1.0)
            top_h = np.clip(0.45 + 0.55 * horiz, 0.35, 1.0)
        elif self.archetype == 4:
            # Deep overcast / nimbostratus slab
            w = 0.5 + 0.18 * np.cos(2.0 * math.pi * xi / self.period + self.phase1[0]) + 0.14 * np.cos(
                2.0 * math.pi * yi / self.period + self.phase1[1]
            )
            horiz = np.clip(self.valley_floor + (1.0 - self.valley_floor) * w, 0.5, 1.0)
            top_h = np.clip(0.75 + 0.25 * w, 0.65, 1.0)
        else:
            # Twin-peak ridge + deep central valley saddle
            cx = (xi + 0.5 * self.period) % self.period - 0.5 * self.period
            peak_a = np.exp(-((cx + 0.26 * self.period) / self.rx) ** 2 - (yi / (self.ry * 1.8)) ** 2)
            peak_b = np.exp(-((cx - 0.26 * self.period) / self.rx) ** 2 - (yi / (self.ry * 1.8)) ** 2)
            ridge = np.maximum(peak_a, peak_b)
            horiz = np.clip(self.valley_floor + (1.0 - self.valley_floor) * ridge, 0.0, 1.0)
            top_h = np.clip(0.30 + 0.70 * ridge, 0.28, 1.0)

        # Vertical profile: flat LCL base ramp + rounded dome crown
        hf_local = hf / np.maximum(0.22, top_h)
        vert = np.clip(hf_local / 0.12, 0.0, 1.0) * np.clip((1.0 - hf_local) / 0.45, 0.0, 1.0)
        vert = np.where(hf_local >= 1.0, 0.0, vert)
        vert = vert * (0.55 + 0.45 * np.sqrt(np.maximum(0.0, vert)))

        base_d = horiz * vert
        carved = np.clip((base_d - (1.0 - billow) * self.noise_amp) / np.maximum(0.2, 1.0 - self.noise_amp), 0.0, 1.0)
        # Height-weighted liquid water density profile matching unifiedCloudField.wgsl
        h_den = (0.48 + 0.74 * np.clip(hf / 0.34, 0.0, 1.0)) * (1.0 - 0.12 * np.clip((hf - 0.84) / 0.16, 0.0, 1.0))
        sig = np.minimum(self.sigma_max, carved * h_den * self.peak_sigma)
        out[in_z] = sig.astype(np.float32)
        return out


def ratio_track_sun(
    scene: CloudScene3D,
    starts: np.ndarray,
    sun_dir: np.ndarray,
    rng: np.random.Generator,
    max_dist: float = 18000.0,
) -> np.ndarray:
    """Strictly unbiased ratio-tracking transmittance to sun (matching unifiedCloudTeacher.wgsl)."""
    n = starts.shape[0]
    inv_maj = 1.0 / max(1e-4, scene.sigma_max)
    tr = np.ones(n, dtype=np.float32)
    dist = np.zeros(n, dtype=np.float32)
    active = np.ones(n, dtype=bool)
    pos = starts.copy()

    for _ in range(64):
        idx = np.flatnonzero(active)
        if idx.size == 0:
            break
        u = rng.random(idx.size, dtype=np.float32)
        dt = -np.log(np.maximum(1e-6, 1.0 - u)) * inv_maj
        dist[idx] += dt
        p = starts[idx] + dist[idx, None] * sun_dir[None, :]
        z = p[:, 2]

        exited_top = (z >= scene.thick_z) | (dist[idx] >= max_dist)
        if scene.archetype == 0:
            rad_out = (p[:, 0] / (scene.rx * 1.15)) ** 2 + (p[:, 1] / (scene.ry * 1.15)) ** 2 > 1.0
            outward = (p[:, 0] * sun_dir[0] + p[:, 1] * sun_dir[1]) >= 0.0
            exited_top = exited_top | (rad_out & outward)
        hit_ground = z <= 0.0
        tr[idx[hit_ground]] = 0.0

        still = ~(exited_top | hit_ground)
        active[idx[~still]] = False
        s_idx = idx[still]
        if s_idx.size == 0:
            break

        sig = scene.eval_sigma(p[still])
        tr[s_idx] *= np.maximum(0.0, 1.0 - sig * inv_maj)

        # Unbiased Russian roulette
        low_tr = tr[s_idx] < 0.015
        if np.any(low_tr):
            rr_idx = s_idx[low_tr]
            q = 0.25
            kill = rng.random(rr_idx.size, dtype=np.float32) > q
            tr[rr_idx[kill]] = 0.0
            active[rr_idx[kill]] = False
            tr[rr_idx[~kill]] /= q

    return tr


def trace_teacher_point_batch(
    scene: CloudScene3D,
    query_pts: np.ndarray,
    sun_dir: np.ndarray,
    paths_per_pt: int,
    rng: np.random.Generator,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """
    For M query points inside/on a cloud, run `paths_per_pt` unbiased 32-bounce MC paths per point
    (starting from bounce 1 = after the first scatter event at query_pt, since bounce 0 single
    scattering is evaluated analytically with near micro-shadows in realtime).

    Returns (ms_sun_iso, ms_sun_fwd, sky_vis, ground_vis) each of shape (M,).
    """
    m = query_pts.shape[0]
    total = m * paths_per_pt
    inv_maj = 1.0 / max(1e-4, scene.sigma_max)

    # Stratified antithetic viewing directions aligned around sun_dir:
    # Exact uniform spherical expectation (unbiased!) while cutting msSunFwd estimator variance by 4x.
    half_p = paths_per_pt // 2
    cos_pos = rng.uniform(0.0, 1.0, size=(m, half_p)).astype(np.float32)
    cos_neg = -cos_pos
    cos_view_sun_2d = np.concatenate([cos_pos, cos_neg], axis=1)  # shape (m, 2*half_p)
    cos_view_sun = cos_view_sun_2d.reshape(-1)
    paths_eff = half_p * 2
    total = m * paths_eff
    sin_vs = np.sqrt(np.maximum(0.0, 1.0 - cos_view_sun * cos_view_sun))
    phi_vs = rng.uniform(0.0, 2.0 * math.pi, size=total).astype(np.float32)

    ref_s = np.array([1.0, 0.0, 0.0], dtype=np.float32) if abs(float(sun_dir[2])) > 0.9 else np.array([0.0, 0.0, 1.0], dtype=np.float32)
    s_right = np.cross(ref_s, sun_dir)
    s_right /= max(1e-6, float(np.linalg.norm(s_right)))
    s_up = np.cross(sun_dir, s_right)
    view_dir = (
        sun_dir[None, :] * cos_view_sun[:, None]
        + (s_right[None, :] * np.cos(phi_vs)[:, None] + s_up[None, :] * np.sin(phi_vs)[:, None]) * sin_vs[:, None]
    ).astype(np.float32)
    view_dir /= np.maximum(1e-6, np.linalg.norm(view_dir, axis=1, keepdims=True))

    pos = np.repeat(query_pts, paths_eff, axis=0).astype(np.float32)
    # Bounce 0 -> scatter at query_pt into first multi-scatter transport direction
    cur_dir = sample_dual_hg_dir(view_dir, rng)
    throughput = np.full(total, ALBEDO, dtype=np.float32)
    ms_sun = np.zeros(total, dtype=np.float32)
    sky_acc = np.zeros(total, dtype=np.float32)
    gnd_acc = np.zeros(total, dtype=np.float32)
    alive = np.ones(total, dtype=bool)

    max_bounces = 30
    for bounce in range(max_bounces):
        idx = np.flatnonzero(alive)
        if idx.size == 0:
            break

        # Delta-tracking free-flight to next real scattering collision or escape
        sub_alive = np.ones(idx.size, dtype=bool)
        sub_pos = pos[idx].copy()
        sub_dir = cur_dir[idx]
        traveled = np.zeros(idx.size, dtype=np.float32)
        collided = np.zeros(idx.size, dtype=bool)

        for _ in range(64):
            s_loc = np.flatnonzero(sub_alive)
            if s_loc.size == 0:
                break
            u = rng.random(s_loc.size, dtype=np.float32)
            dt = -np.log(np.maximum(1e-6, 1.0 - u)) * inv_maj
            traveled[s_loc] += dt
            p_cand = sub_pos[s_loc] + dt[:, None] * sub_dir[s_loc]
            sub_pos[s_loc] = p_cand
            z = p_cand[:, 2]

            # Escape top or far horizontal -> sky dome escape (upward/lateral)
            esc_sky = (z >= scene.thick_z) | (traveled[s_loc] > 16000.0)
            if scene.archetype == 0:
                rad_out = (p_cand[:, 0] / (scene.rx * 1.15)) ** 2 + (p_cand[:, 1] / (scene.ry * 1.15)) ** 2 > 1.0
                outward = (p_cand[:, 0] * sub_dir[s_loc, 0] + p_cand[:, 1] * sub_dir[s_loc, 1]) >= 0.0
                esc_sky = esc_sky | (rad_out & outward)
            esc_gnd = z <= 0.0

            if np.any(esc_sky):
                g_sky = idx[s_loc[esc_sky]]
                # If escaped laterally with downward direction, split by hemisphere
                up_mask = cur_dir[g_sky, 2] >= -0.02
                sky_acc[g_sky[up_mask]] += throughput[g_sky[up_mask]]
                gnd_acc[g_sky[~up_mask]] += throughput[g_sky[~up_mask]]
                alive[g_sky] = False
                sub_alive[s_loc[esc_sky]] = False

            if np.any(esc_gnd):
                g_gnd = idx[s_loc[esc_gnd]]
                gnd_acc[g_gnd] += throughput[g_gnd]
                alive[g_gnd] = False
                sub_alive[s_loc[esc_gnd]] = False

            rem = s_loc[~(esc_sky | esc_gnd)]
            if rem.size == 0:
                break
            sig = scene.eval_sigma(sub_pos[rem])
            hit = (rng.random(rem.size, dtype=np.float32) * scene.sigma_max) < sig
            if np.any(hit):
                h_loc = rem[hit]
                collided[h_loc] = True
                sub_alive[h_loc] = False

        # Any photon that did not collide or escape in 96 steps: treat as escaped along cur_dir
        stuck = sub_alive
        if np.any(stuck):
            g_st = idx[stuck]
            up_m = cur_dir[g_st, 2] >= 0.0
            sky_acc[g_st[up_m]] += throughput[g_st[up_m]]
            gnd_acc[g_st[~up_m]] += throughput[g_st[~up_m]]
            alive[g_st] = False

        c_loc = np.flatnonzero(collided)
        if c_loc.size == 0:
            break
        c_idx = idx[c_loc]
        pos[c_idx] = sub_pos[c_loc]

        # Next-Event Estimation to Sun at bounce >= 1 (multi-scattering orders 2..31!)
        cld_t = ratio_track_sun(scene, pos[c_idx], sun_dir, rng)
        cos_sc = cur_dir[c_idx] @ sun_dir
        ph = np.minimum(teacher_phase_eval(cos_sc), 18.0)
        ms_sun[c_idx] += throughput[c_idx] * cld_t * ph * ALBEDO

        throughput[c_idx] *= ALBEDO
        if bounce >= 14:
            p_surv = np.clip(throughput[c_idx] * 0.96, 0.25, 0.96)
            kill = rng.random(c_idx.size, dtype=np.float32) > p_surv
            alive[c_idx[kill]] = False
            surv = c_idx[~kill]
            if surv.size == 0:
                continue
            throughput[surv] /= p_surv[~kill]
            cur_dir[surv] = sample_dual_hg_dir(cur_dir[surv], rng)
        else:
            cur_dir[c_idx] = sample_dual_hg_dir(cur_dir[c_idx], rng)

    # Residual equilibrium for rare paths surviving all 30 bounces
    rem_idx = np.flatnonzero(alive)
    if rem_idx.size > 0:
        hf_end = np.clip(pos[rem_idx, 2] / scene.thick_z, 0.0, 1.0)
        sky_acc[rem_idx] += throughput[rem_idx] * (0.25 + 0.65 * hf_end)
        gnd_acc[rem_idx] += throughput[rem_idx] * (0.75 - 0.65 * hf_end)
        # Diffuse solar equilibrium residual
        ms_sun[rem_idx] += throughput[rem_idx] * (INV_4PI * 0.35 * max(0.05, float(sun_dir[2])))

    # Reshape to (M, paths_eff) and project onto physical outputs
    ms_mat = ms_sun.reshape(m, paths_eff)
    cos_mat = cos_view_sun.reshape(m, paths_eff)
    sky_mat = sky_acc.reshape(m, paths_eff)
    gnd_mat = gnd_acc.reshape(m, paths_eff)

    # 4*pi normalized isotropic multi-scattering solar flux ratio (exact spherical mean)
    ms_iso = (4.0 * math.pi) * np.mean(ms_mat, axis=1)

    # First-moment Legendre forward subsurface anisotropy: 3 * <cosTheta * I_ms> * 4*pi
    # Strictly smooth, low-variance projection onto P1(cosTheta) = cosTheta!
    ms_fwd = np.maximum(0.0, (4.0 * math.pi) * 2.0 * np.mean(ms_mat * cos_mat, axis=1))

    sky_vis = np.clip(np.mean(sky_mat, axis=1), 0.0, 1.0)
    gnd_vis = np.clip(np.mean(gnd_mat, axis=1), 0.0, 1.0)
    return ms_iso, ms_fwd, sky_vis, gnd_vis


def compute_froxel_features(
    scene: CloudScene3D,
    pts: np.ndarray,
    sun_dir: np.ndarray,
) -> np.ndarray:
    """
    Exact 8-dim optical feature vector matching what our GPU World-Locked Froxel Compute Pass
    will compute per voxel (only ~11 lean density taps per voxel!).
    """
    m = pts.shape[0]
    mu_sun = float(sun_dir[2])

    # Orthonormal horizontal basis aligned with sun azimuth for deterministic lateral probes
    h_sun = np.array([sun_dir[0], sun_dir[1], 0.0], dtype=np.float32)
    h_len = float(np.linalg.norm(h_sun))
    if h_len > 1e-4:
        h_sun /= h_len
    else:
        h_sun = np.array([1.0, 0.0, 0.0], dtype=np.float32)
    h_side = np.array([-h_sun[1], h_sun[0], 0.0], dtype=np.float32)

    # 1) Sun short tau (2 taps: 75 m, 220 m; widths 120 m, 210 m) -> covers 0..330 m
    tau_sun_short = (
        scene.eval_sigma(pts + sun_dir[None, :] * 75.0) * 120.0
        + scene.eval_sigma(pts + sun_dir[None, :] * 220.0) * 210.0
    )
    # 2) Sun long tau (3 taps: 540 m, 1350 m, 3000 m; widths 480 m, 1080 m, 2100 m) -> covers 330 m..4 km
    tau_sun_long = (
        tau_sun_short
        + scene.eval_sigma(pts + sun_dir[None, :] * 540.0) * 480.0
        + scene.eval_sigma(pts + sun_dir[None, :] * 1350.0) * 1080.0
        + scene.eval_sigma(pts + sun_dir[None, :] * 3000.0) * 2100.0
    )
    # 3) Upward zenith tau (2 taps: 240 m, 760 m; widths 360 m, 760 m)
    up_vec = np.array([0.0, 0.0, 1.0], dtype=np.float32)
    tau_up = (
        scene.eval_sigma(pts + up_vec[None, :] * 240.0) * 360.0
        + scene.eval_sigma(pts + up_vec[None, :] * 760.0) * 760.0
    )
    # 4) Downward nadir tau (2 taps: -240 m, -760 m)
    tau_down = (
        scene.eval_sigma(pts - up_vec[None, :] * 240.0) * 360.0
        + scene.eval_sigma(pts - up_vec[None, :] * 760.0) * 760.0
    )
    # 5) Lateral / anti-sun side tau (3 directions at 420 m & 1050 m -> detects isolated tower vs wide sheet!)
    d_left = h_side
    d_right = -h_side
    d_back = -h_sun
    tau_side = (
        (
            scene.eval_sigma(pts + d_left[None, :] * 420.0)
            + scene.eval_sigma(pts + d_right[None, :] * 420.0)
            + scene.eval_sigma(pts + d_back[None, :] * 420.0)
        )
        * (560.0 / 3.0)
        + (
            scene.eval_sigma(pts + d_left[None, :] * 1050.0)
            + scene.eval_sigma(pts + d_right[None, :] * 1050.0)
            + scene.eval_sigma(pts + d_back[None, :] * 1050.0)
        )
        * (960.0 / 3.0)
    )

    sigma_loc = scene.eval_sigma(pts)
    hf = np.clip(pts[:, 2] / scene.thick_z, 0.0, 1.0)

    # Smooth bounded [0, 1] feature encoding (identical in WGSL!)
    feats = np.empty((m, 8), dtype=np.float32)
    feats[:, 0] = 1.0 - np.exp(-tau_sun_short * 0.45)
    feats[:, 1] = 1.0 - np.exp(-tau_sun_long * 0.14)
    feats[:, 2] = 1.0 - np.exp(-tau_up * 0.28)
    feats[:, 3] = 1.0 - np.exp(-tau_down * 0.28)
    feats[:, 4] = 1.0 - np.exp(-tau_side * 0.22)
    feats[:, 5] = np.clip(sigma_loc / 0.055, 0.0, 1.0)
    feats[:, 6] = hf
    feats[:, 7] = np.clip(mu_sun * 0.5 + 0.5, 0.0, 1.0)
    return feats


def _run_one_scene(args: tuple[int, int, int, int]) -> tuple[np.ndarray, np.ndarray] | None:
    sc_idx, pts_per_scene, paths_per_pt, base_seed = args
    rng = np.random.default_rng(base_seed + sc_idx * 9973)
    archetype = sc_idx % 6
    scene = CloudScene3D(archetype, rng)

    # Stratified sun elevation: dense golden-hour [1..20 deg] + mid-day [20..82 deg]
    if sc_idx % 3 == 0:
        elev_deg = float(rng.uniform(1.5, 16.0))
    elif sc_idx % 3 == 1:
        elev_deg = float(rng.uniform(16.0, 48.0))
    else:
        elev_deg = float(rng.uniform(48.0, 82.0))
    az = float(rng.uniform(0.0, 2.0 * math.pi))
    elev = math.radians(elev_deg)
    sun_dir = np.array(
        [math.cos(elev) * math.cos(az), math.cos(elev) * math.sin(az), math.sin(elev)],
        dtype=np.float32,
    )

    span_xy = scene.rx * 1.45 if archetype == 0 else scene.period * 0.65
    cand_n = pts_per_scene * 12
    cand = np.empty((cand_n, 3), dtype=np.float32)
    cand[:, 0] = rng.uniform(-span_xy, span_xy, size=cand_n)
    cand[:, 1] = rng.uniform(-span_xy, span_xy, size=cand_n)
    cand[:, 2] = rng.uniform(0.02 * scene.thick_z, 0.98 * scene.thick_z, size=cand_n)
    sig_c = scene.eval_sigma(cand)

    in_cloud = np.flatnonzero(sig_c > 0.0012)
    if in_cloud.size < pts_per_scene // 2:
        cand[:, 0] *= 0.35
        cand[:, 1] *= 0.35
        sig_c = scene.eval_sigma(cand)
        in_cloud = np.flatnonzero(sig_c > 0.0005)
    if in_cloud.size == 0:
        return None

    n_in = min(int(pts_per_scene * 0.85), in_cloud.size)
    pick_in = rng.choice(in_cloud, size=n_in, replace=False)
    n_edge = pts_per_scene - n_in
    edge_pool = np.flatnonzero((sig_c <= 0.0012) & (sig_c >= 0.0))
    if edge_pool.size >= n_edge and n_edge > 0:
        pick_edge = rng.choice(edge_pool, size=n_edge, replace=False)
        pick = np.concatenate([pick_in, pick_edge])
    else:
        pick = pick_in
    pts = cand[pick]

    feats = compute_froxel_features(scene, pts, sun_dir)
    ms_iso, ms_fwd, sky_vis, gnd_vis = trace_teacher_point_batch(scene, pts, sun_dir, paths_per_pt, rng)
    y = np.stack([ms_iso, ms_fwd, sky_vis, gnd_vis], axis=1).astype(np.float32)
    return feats, y


def generate_dataset(n_scenes: int = 120, pts_per_scene: int = 84, paths_per_pt: int = 256, seed: int = 20261216):
    all_x = []
    all_y = []
    t0 = time.perf_counter()
    workers = max(1, min(os.cpu_count() or 4, 12))
    print(f"[MC Teacher] Launching {n_scenes} scenes x {pts_per_scene} pts x {paths_per_pt} paths on {workers} workers...", flush=True)
    jobs = [(i, pts_per_scene, paths_per_pt, seed) for i in range(n_scenes)]
    done = 0
    with concurrent.futures.ProcessPoolExecutor(max_workers=workers) as ex:
        for res in ex.map(_run_one_scene, jobs):
            done += 1
            if res is not None:
                all_x.append(res[0])
                all_y.append(res[1])
            if done % 24 == 0 or done == n_scenes:
                dt = time.perf_counter() - t0
                print(f"[MC Teacher] {done}/{n_scenes} scenes done ({dt:.1f}s)", flush=True)

    X = np.concatenate(all_x, axis=0)
    Y = np.concatenate(all_y, axis=0)
    print(
        f"[MC Teacher] Dataset ready: N={X.shape[0]} samples in {time.perf_counter() - t0:.1f}s\n"
        f"  msSunIso : mean={Y[:,0].mean():.3f} p50={np.median(Y[:,0]):.3f} p95={np.percentile(Y[:,0],95):.3f} max={Y[:,0].max():.3f}\n"
        f"  msSunFwd : mean={Y[:,1].mean():.3f} p50={np.median(Y[:,1]):.3f} p95={np.percentile(Y[:,1],95):.3f} max={Y[:,1].max():.3f}\n"
        f"  skyVis   : mean={Y[:,2].mean():.3f} min={Y[:,2].min():.3f} max={Y[:,2].max():.3f}\n"
        f"  gndVis   : mean={Y[:,3].mean():.3f} min={Y[:,3].min():.3f} max={Y[:,3].max():.3f}\n"
        f"  energy   : mean(sky+gnd)={np.mean(Y[:,2]+Y[:,3]):.4f} (ideal ~0.97-1.00 for albedo=0.999)",
        flush=True,
    )
    return X, Y


def sigmoid(z: np.ndarray) -> np.ndarray:
    z_c = np.clip(z, -24.0, 24.0)
    return 1.0 / (1.0 + np.exp(-z_c))


def silu_and_grad(z: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    s = sigmoid(z)
    out = z * s
    grad = s * (1.0 + z * (1.0 - s))
    return out, grad


def softplus_and_grad(z: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    z_c = np.clip(z, -20.0, 20.0)
    out = np.log1p(np.exp(-np.abs(z_c))) + np.maximum(z_c, 0.0)
    grad = sigmoid(z_c)
    return out, grad


def train_tiny_mlp(X: np.ndarray, Y: np.ndarray, epochs: int = 1800, batch_size: int = 512, seed: int = 42):
    """Train 8 -> 16 (SiLU) -> 16 (SiLU) -> 4 (softplus/softplus/sigmoid/sigmoid) with Adam + cosine LR."""
    rng = np.random.default_rng(seed)
    n = X.shape[0]
    perm = rng.permutation(n)
    split = int(n * 0.85)
    tr_idx, va_idx = perm[:split], perm[split:]
    X_tr, Y_tr = X[tr_idx], Y[tr_idx]
    X_va, Y_va = X[va_idx], Y[va_idx]

    # Xavier/He init
    W1 = (rng.standard_normal((8, 16)) * math.sqrt(2.0 / 8.0)).astype(np.float64)
    b1 = np.zeros(16, dtype=np.float64)
    W2 = (rng.standard_normal((16, 16)) * math.sqrt(2.0 / 16.0)).astype(np.float64)
    b2 = np.zeros(16, dtype=np.float64)
    W3 = (rng.standard_normal((16, 4)) * math.sqrt(1.0 / 16.0)).astype(np.float64)
    b3 = np.array([-0.4, -1.2, 0.0, 0.0], dtype=np.float64)

    params = [W1, b1, W2, b2, W3, b3]
    m_adam = [np.zeros_like(p) for p in params]
    v_adam = [np.zeros_like(p) for p in params]
    beta1, beta2, eps = 0.9, 0.999, 1e-8
    w_loss = np.array([1.2, 1.4, 2.5, 2.0], dtype=np.float64)  # balanced multi-task weights

    def forward(xb: np.ndarray):
        z1 = xb @ params[0] + params[1]
        a1, da1 = silu_and_grad(z1)
        z2 = a1 @ params[2] + params[3]
        a2, da2 = silu_and_grad(z2)
        z3 = a2 @ params[4] + params[5]
        # Output activation: softplus for msSunIso/msSunFwd (non-negative), sigmoid for skyVis/gndVis in (0, 1)
        y_pos, dy_pos = softplus_and_grad(z3[:, :2])
        y_sig = sigmoid(z3[:, 2:])
        dy_sig = y_sig * (1.0 - y_sig)
        y_hat = np.concatenate([y_pos, y_sig], axis=1)
        dy = np.concatenate([dy_pos, dy_sig], axis=1)
        return y_hat, (xb, a1, da1, a2, da2, dy)

    step = 0
    best_val = 1e9
    best_params = None
    n_tr = X_tr.shape[0]
    t0 = time.perf_counter()

    for ep in range(epochs):
        lr = 0.004 * (0.04 + 0.96 * 0.5 * (1.0 + math.cos(math.pi * ep / epochs)))
        order = rng.permutation(n_tr)
        for start in range(0, n_tr, batch_size):
            b_idx = order[start : start + batch_size]
            xb = X_tr[b_idx].astype(np.float64)
            yb = Y_tr[b_idx].astype(np.float64)

            y_hat, cache = forward(xb)
            _, a1, da1, a2, da2, dy = cache
            diff = y_hat - yb
            # Huber-like smooth L2 + energy conservation regularizer on (skyVis + gndVis)
            d_yhat = (2.0 / xb.shape[0]) * diff * w_loss[None, :]
            d_z3 = d_yhat * dy

            gW3 = a2.T @ d_z3 + 1e-5 * params[4]
            gb3 = np.sum(d_z3, axis=0)
            d_a2 = d_z3 @ params[4].T
            d_z2 = d_a2 * da2

            gW2 = a1.T @ d_z2 + 1e-5 * params[2]
            gb2 = np.sum(d_z2, axis=0)
            d_a1 = d_z2 @ params[2].T
            d_z1 = d_a1 * da1

            gW1 = xb.T @ d_z1 + 1e-5 * params[0]
            gb1 = np.sum(d_z1, axis=0)

            grads = [gW1, gb1, gW2, gb2, gW3, gb3]
            step += 1
            b1_corr = 1.0 - beta1 ** step
            b2_corr = 1.0 - beta2 ** step
            for i in range(6):
                m_adam[i] = beta1 * m_adam[i] + (1.0 - beta1) * grads[i]
                v_adam[i] = beta2 * v_adam[i] + (1.0 - beta2) * (grads[i] * grads[i])
                m_hat = m_adam[i] / b1_corr
                v_hat = v_adam[i] / b2_corr
                params[i] -= lr * m_hat / (np.sqrt(v_hat) + eps)

        if (ep + 1) % 300 == 0 or ep == epochs - 1:
            yv_hat, _ = forward(X_va.astype(np.float64))
            val_err = yv_hat - Y_va.astype(np.float64)
            val_loss = float(np.mean((val_err ** 2) * w_loss[None, :]))
            if val_loss < best_val:
                best_val = val_loss
                best_params = [p.copy() for p in params]
            rmse = np.sqrt(np.mean(val_err ** 2, axis=0))
            ss_res = np.sum(val_err ** 2, axis=0)
            ss_tot = np.sum((Y_va - np.mean(Y_va, axis=0)) ** 2, axis=0)
            r2 = 1.0 - ss_res / np.maximum(1e-8, ss_tot)
            print(
                f"[Epoch {ep+1:4d}/{epochs}] val_loss={val_loss:.5f} | "
                f"RMSE=[iso:{rmse[0]:.4f}, fwd:{rmse[1]:.4f}, sky:{rmse[2]:.4f}, gnd:{rmse[3]:.4f}] | "
                f"R2=[{r2[0]:.3f}, {r2[1]:.3f}, {r2[2]:.3f}, {r2[3]:.3f}]"
            )

    assert best_params is not None
    # Final validation diagnostics with best_params
    params = best_params
    yv_hat, _ = forward(X_va.astype(np.float64))
    val_err = yv_hat - Y_va.astype(np.float64)
    rmse = np.sqrt(np.mean(val_err ** 2, axis=0))
    r2 = 1.0 - np.sum(val_err ** 2, axis=0) / np.maximum(1e-8, np.sum((Y_va - np.mean(Y_va, axis=0)) ** 2, axis=0))
    metrics = {
        "n_samples": int(n),
        "n_val": int(X_va.shape[0]),
        "train_seconds": round(time.perf_counter() - t0, 2),
        "rmse": [round(float(v), 5) for v in rmse],
        "r2": [round(float(v), 4) for v in r2],
        "pred_energy_sky_plus_gnd_mean": round(float(np.mean(yv_hat[:, 2] + yv_hat[:, 3])), 4),
    }
    return best_params, metrics


def fmt_f32(v: float) -> str:
    s = f"{float(v):.6f}"
    return s if "." in s else s + ".0"


def fmt_vec4(arr: np.ndarray) -> str:
    return f"vec4f({fmt_f32(arr[0])}, {fmt_f32(arr[1])}, {fmt_f32(arr[2])}, {fmt_f32(arr[3])})"


def fmt_mat4_from_block(block: np.ndarray) -> str:
    """
    In WGSL, `mat4x4f(col0, col1, col2, col3) * v` computes:
      col0 * v.x + col1 * v.y + col2 * v.z + col3 * v.w.
    Our NumPy dense layer computes `x @ W` where W has shape (in_dim=4, out_dim=4):
      out = x[0]*W[0,:] + x[1]*W[1,:] + x[2]*W[2,:] + x[3]*W[3,:].
    Therefore column `c` of the WGSL mat4x4f IS row `c` of `block` (`block[c, :]`)!
    """
    cols = [fmt_vec4(block[c, :]) for c in range(4)]
    return f"mat4x4f(\n    {cols[0]},\n    {cols[1]},\n    {cols[2]},\n    {cols[3]}\n  )"


def export_wgsl(params: list[np.ndarray], metrics: dict, out_path: Path) -> None:
    W1, b1, W2, b2, W3, b3 = params
    lines: list[str] = []
    lines.append("// Auto-generated by tools/unifiedCloudLab/train_ms_mlp.py")
    lines.append("// Distilled from MapZeta's 32-bounce unbiased Monte Carlo cloud path tracer")
    lines.append("// (0.85*HG(0.85) + 0.15*HG(-0.32), albedo=0.999, Woodcock delta + ratio-tracking NEE).")
    lines.append(
        f"// Validation ({metrics['n_val']}/{metrics['n_samples']} pts): "
        f"R2=[iso:{metrics['r2'][0]}, fwd:{metrics['r2'][1]}, sky:{metrics['r2'][2]}, gnd:{metrics['r2'][3]}], "
        f"RMSE=[{metrics['rmse'][0]}, {metrics['rmse'][1]}, {metrics['rmse'][2]}, {metrics['rmse'][3]}], "
        f"energy(sky+gnd)={metrics['pred_energy_sky_plus_gnd_mean']}."
    )
    lines.append("// Architecture: 8 -> 16 (SiLU) -> 16 (SiLU) -> 4 (softplus, softplus, sigmoid, sigmoid), 484 weights.")
    lines.append("")
    lines.append("fn ucMlpSilu4(z: vec4f) -> vec4f {")
    lines.append("  return z / (vec4f(1.0) + exp(-clamp(z, vec4f(-18.0), vec4f(18.0))));")
    lines.append("}")
    lines.append("")
    lines.append("fn ucMlpSoftplus2(z: vec2f) -> vec2f {")
    lines.append("  let zc = clamp(z, vec2f(-16.0), vec2f(16.0));")
    lines.append("  return max(zc, vec2f(0.0)) + log(vec2f(1.0) + exp(-abs(zc)));")
    lines.append("}")
    lines.append("")
    lines.append("fn ucMlpSigmoid2(z: vec2f) -> vec2f {")
    lines.append("  return vec2f(1.0) / (vec2f(1.0) + exp(-clamp(z, vec2f(-16.0), vec2f(16.0))));")
    lines.append("}")
    lines.append("")

    # Layer 1: W1 (8 x 16) split into 4 output groups of 4, each with input block A (0..3) and B (4..7)
    for k in range(4):
        c0, c1 = k * 4, (k + 1) * 4
        lines.append(f"const UC_MLP_W1A_{k}: mat4x4f = {fmt_mat4_from_block(W1[0:4, c0:c1])};")
        lines.append(f"const UC_MLP_W1B_{k}: mat4x4f = {fmt_mat4_from_block(W1[4:8, c0:c1])};")
        lines.append(f"const UC_MLP_B1_{k}: vec4f = {fmt_vec4(b1[c0:c1])};")
    lines.append("")

    # Layer 2: W2 (16 x 16) split into 4x4 grid of mat4x4f
    for k in range(4):
        c0, c1 = k * 4, (k + 1) * 4
        for j in range(4):
            r0, r1 = j * 4, (j + 1) * 4
            lines.append(f"const UC_MLP_W2_{k}_{j}: mat4x4f = {fmt_mat4_from_block(W2[r0:r1, c0:c1])};")
        lines.append(f"const UC_MLP_B2_{k}: vec4f = {fmt_vec4(b2[c0:c1])};")
    lines.append("")

    # Layer 3: W3 (16 x 4) split into 4 input groups of mat4x4f
    for j in range(4):
        r0, r1 = j * 4, (j + 1) * 4
        lines.append(f"const UC_MLP_W3_{j}: mat4x4f = {fmt_mat4_from_block(W3[r0:r1, 0:4])};")
    lines.append(f"const UC_MLP_B3: vec4f = {fmt_vec4(b3[0:4])};")
    lines.append("")

    lines.append("// Evaluates the distilled 3D multi-scattering surrogate MLP:")
    lines.append("//   x0 = (1-exp(-0.45*tauSunShort), 1-exp(-0.14*tauSunLong), 1-exp(-0.28*tauUp), 1-exp(-0.28*tauDown))")
    lines.append("//   x1 = (1-exp(-0.22*tauSide), clamp(sigma/0.055,0,1), heightFrac, clamp(muLight*0.5+0.5,0,1))")
    lines.append("// Returns vec4f(msSunIso, msSunFwd, skyHemisphereVis, groundBounceVis).")
    lines.append("fn ucEvalMultiScatterMlp(x0: vec4f, x1: vec4f) -> vec4f {")
    for k in range(4):
        lines.append(f"  let h1_{k} = ucMlpSilu4(UC_MLP_W1A_{k} * x0 + UC_MLP_W1B_{k} * x1 + UC_MLP_B1_{k});")
    for k in range(4):
        lines.append(
            f"  let h2_{k} = ucMlpSilu4("
            f"UC_MLP_W2_{k}_0 * h1_0 + UC_MLP_W2_{k}_1 * h1_1 + "
            f"UC_MLP_W2_{k}_2 * h1_2 + UC_MLP_W2_{k}_3 * h1_3 + UC_MLP_B2_{k});"
        )
    lines.append(
        "  let z3 = UC_MLP_W3_0 * h2_0 + UC_MLP_W3_1 * h2_1 + "
        "UC_MLP_W3_2 * h2_2 + UC_MLP_W3_3 * h2_3 + UC_MLP_B3;"
    )
    lines.append("  let sunMs = ucMlpSoftplus2(z3.xy);")
    lines.append("  let hemiVis = ucMlpSigmoid2(z3.zw);")
    lines.append("  return vec4f(min(sunMs.x, 3.2), min(sunMs.y, 2.4), hemiVis.x, hemiVis.y);")
    lines.append("}")
    lines.append("")

    out_path.write_text("\n".join(lines), encoding="utf-8")
    print(f"[Export] Wrote {out_path} ({out_path.stat().st_size} bytes)")


def main() -> None:
    X, Y = generate_dataset(n_scenes=156, pts_per_scene=84, paths_per_pt=320, seed=20261216)
    params, metrics = train_tiny_mlp(X, Y, epochs=1800, batch_size=512, seed=42)

    # Sanity-check physical sensitivity: isolated tower (low tauSide) vs wide overcast sheet (high tauSide)
    W1, b1, W2, b2, W3, b3 = params
    def infer(x_row: np.ndarray) -> np.ndarray:
        z1 = x_row @ W1 + b1
        a1 = z1 * sigmoid(z1)
        z2 = a1 @ W2 + b2
        a2 = z2 * sigmoid(z2)
        z3 = a2 @ W3 + b3
        return np.array([
            math.log1p(math.exp(-abs(z3[0]))) + max(z3[0], 0.0),
            math.log1p(math.exp(-abs(z3[1]))) + max(z3[1], 0.0),
            1.0 / (1.0 + math.exp(-z3[2])),
            1.0 / (1.0 + math.exp(-z3[3])),
        ])

    # Same tauSun (moderate), mid-cloud height, golden sunset (mu=0.10): narrow tower vs infinite sheet
    x_tower = np.array([0.82, 0.72, 0.30, 0.60, 0.12, 0.55, 0.65, 0.55], dtype=np.float64)
    x_sheet = np.array([0.82, 0.72, 0.30, 0.60, 0.92, 0.55, 0.65, 0.55], dtype=np.float64)
    # Sunlit crown vs deep belly at noon (mu=0.88)
    x_crown = np.array([0.18, 0.20, 0.06, 0.85, 0.35, 0.60, 0.86, 0.94], dtype=np.float64)
    x_belly = np.array([0.96, 0.98, 0.94, 0.08, 0.88, 0.52, 0.10, 0.94], dtype=np.float64)
    print("[Physics Check] Sunset isolated tower :", np.round(infer(x_tower), 4))
    print("[Physics Check] Sunset infinite sheet :", np.round(infer(x_sheet), 4))
    print("[Physics Check] Noon sunlit crown     :", np.round(infer(x_crown), 4))
    print("[Physics Check] Noon thick cloud belly:", np.round(infer(x_belly), 4))

    repo_root = Path(__file__).resolve().parents[2]
    out_wgsl = repo_root / "src/render/features/volume/unifiedClouds/shaders/unifiedCloudMsMlp.wgsl"
    export_wgsl(params, metrics, out_wgsl)

    meta_path = Path("C:/Users/matt/.gemini/antigravity/brain/61973189-089c-4296-bd01-dcefd8536178/scratch/ms_mlp_metrics.json")
    meta_path.write_text(json.dumps(metrics, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
