"""Pack 16 diverse Nubis^3 NVDF voxel cloud formations (4x4 x 96x96x64 RGBA8 = 37.7 MB)
and Guerrilla's 128^3 RGBA8 Alligator / Curly-Alligator up-rez noise (8.4 MB).

Atlas Layout (`nubis16_384x384x64.rgba8`, WebGPU `rgba8unorm` 3D texture, depth-major `(z, y, x, 4)`):
  - 4 x 4 tiles in (X, Y), each tile 96 x 96 x 64 -> 384 x 384 x 64 (37,748,736 bytes)
  - R: Dimensional Profile P [0, 1] (smooth SDF-blended edge->core profile, strict 2-voxel zero border)
  - G: Pre-baked 18-direction hemispherical Beer-Lambert internal AO [0.06, 1.0] (1.0 in empty air)
  - B: Density Scale S [0, 1] (optical weight: dense billowing cores 0.85..1.0, trailing wisps 0.25..0.55)
  - A: Detail Type T [0, 1] (0.0 = wispy Curly-Alligator undersides/tails, 1.0 = billowy Alligator domes)

Row Archetypes (4 variants per row, 16 distinct fluid-simulated formations):
  - Row 0 (T0..T3):  Colossal Overhanging Cumulus Congestus Hero Citadels
  - Row 1 (T4..T7):  Giant Pillowy Baroque Cumulus Boulders & Multi-Dome Massifs
  - Row 2 (T8..T11): Broad Flat-Bottomed Cumulus Ridges & Twin-Turret Archipelagos
  - Row 3 (T12..T15): Dramatic Floating Bridges, Towers & Anvil Cumulonimbus
"""

from __future__ import annotations

import json
import math
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage

from vdbReader import load_vdb_grid

REPO_ROOT = Path(__file__).resolve().parents[2]
VDB_ROOT = Path(r"D:\embergen\UE云资源")
NUBIS_PACK_ROOT = Path(
    r"C:\Users\matt\.gemini\antigravity\brain\df2d0bbd-ebaf-4005-ae9c-70990d8bc1b7\scratch\nubis_pack"
)
OUT_DIR = REPO_ROOT / ".tmp" / ".assets" / "unifiedCloudLab"
SHEET_PATH = NUBIS_PACK_ROOT / "nubis16_contact_sheet.png"

ATLAS_COLS = 4
ATLAS_ROWS = 4
TILE_X = 96
TILE_Y = 96
TILE_Z = 64
PAD_XY = 3
PAD_Z_BOT = 2
PAD_Z_TOP = 3


@dataclass(frozen=True)
class TileSpec:
    name: str
    archetype: str
    kind: str  # "vdb" | "nvdf_tga"
    path: Path
    up_axis: str = "y"
    stride: int = 1
    feather_skirt: bool = False
    p_norm: float = 97.5
    source_pack: str = ""
    license_note: str = ""


def _jangafx(idx: int, name: str, archetype: str) -> TileSpec:
    tag = f"cloud_{idx:02d}_variant_0000"
    return TileSpec(
        name=name,
        archetype=archetype,
        kind="vdb",
        path=VDB_ROOT / "JangaFX-CloudPack" / "volumes" / tag / f"{tag}.vdb",
        up_axis="z",
        stride=1,
        feather_skirt=False,
        p_norm=97.8,
        source_pack="JangaFX EmberGen CloudPack",
        license_note="CC0 1.0 Universal (Public Domain)",
    )


TILE_SPECS: list[TileSpec] = [
    # Row 0 (T0..T3): Colossal Overhanging Cumulus Congestus Hero Citadels
    _jangafx(2, "JangaFX_02_OverhangCitadel", "citadel"),
    _jangafx(3, "JangaFX_03_SweepingTower", "citadel"),
    TileSpec(
        name="Disney_WDAS_Massif",
        archetype="citadel",
        kind="vdb",
        path=VDB_ROOT / "Disney-Cloud" / "preview" / "wdas_cloud_quarter.vdb",
        up_axis="y",
        stride=2,
        feather_skirt=False,
        p_norm=97.5,
        source_pack="Walt Disney Animation Studios Cloud Data Set",
        license_note="CC BY-SA 3.0",
    ),
    TileSpec(
        name="Guerrilla_StormbirdCloud",
        archetype="citadel",
        kind="nvdf_tga",
        path=NUBIS_PACK_ROOT / "StormbirdCloud",
        source_pack="Guerrilla Games Nubis Voxel Cloud Pack (SIGGRAPH 2023)",
        license_note="SIGGRAPH 2023 educational/sample asset (Andrew Schneider / Guerrilla Games)",
    ),
    # Row 1 (T4..T7): Giant Pillowy Baroque Cumulus Boulders & Multi-Dome Massifs
    _jangafx(5, "JangaFX_05_GiantBillowDome", "boulder"),
    _jangafx(8, "JangaFX_08_CanyonBastion", "boulder"),
    _jangafx(9, "JangaFX_09_TwinCrownSpire", "boulder"),
    TileSpec(
        name="Guerrilla_ParkouringCloud",
        archetype="boulder",
        kind="nvdf_tga",
        path=NUBIS_PACK_ROOT / "ParkouringCloud",
        source_pack="Guerrilla Games Nubis Voxel Cloud Pack (SIGGRAPH 2023)",
        license_note="SIGGRAPH 2023 educational/sample asset (Andrew Schneider / Guerrilla Games)",
    ),
    # Row 2 (T8..T11): Broad Flat-Bottomed Cumulus Ridges & Twin-Turret Archipelagos
    _jangafx(1, "JangaFX_01_SteppedRidge", "ridge"),
    _jangafx(6, "JangaFX_06_TwinTurretArch", "ridge"),
    _jangafx(7, "JangaFX_07_FlatBaseFleet", "ridge"),
    _jangafx(4, "JangaFX_04_WindShearedBank", "ridge"),
    # Row 3 (T12..T15): Dramatic Floating Bridges, Towers & Anvil Cumulonimbus
    _jangafx(10, "JangaFX_10_FloatingBridge", "plume"),
    TileSpec(
        name="Phoenix_Cumulus_A",
        archetype="plume",
        kind="vdb",
        path=VDB_ROOT / "Chaos-Phoenix" / "Cumulus_A.vdb",
        up_axis="z",
        stride=2,
        feather_skirt=True,
        p_norm=97.5,
        source_pack="Chaos Phoenix Sample Cloud VDBs (local preview)",
        license_note="Local preview asset",
    ),
    TileSpec(
        name="Phoenix_Anvil_Cloud",
        archetype="plume",
        kind="vdb",
        path=VDB_ROOT / "Chaos-Phoenix" / "Anvil_Cloud.vdb",
        up_axis="z",
        stride=1,
        feather_skirt=True,
        p_norm=97.0,
        source_pack="Chaos Phoenix Sample Cloud VDBs (local preview)",
        license_note="Local preview asset",
    ),
    TileSpec(
        name="CGHEVEN_Hero_Congestus",
        archetype="plume",
        kind="vdb",
        path=VDB_ROOT / "CGHEVEN-Congestus-50" / "Hero_Cloud_02_v50.vdb",
        up_axis="y",
        stride=1,
        feather_skirt=False,
        p_norm=97.5,
        source_pack="CGHEVEN Congestus VDB (local preview)",
        license_note="Local preview asset",
    ),
]


def _fit_volume_to_tile(
    vols: list[np.ndarray],
    feather_skirt: bool,
) -> tuple[list[np.ndarray], dict[str, Any]]:
    """Resample a list of aligned Z-up (X, Y, Z) volumes into padded (TILE_X, TILE_Y, TILE_Z)."""
    ref = vols[0]
    sx, sy, sz = ref.shape
    inner_xy = TILE_X - 2 * PAD_XY
    inner_z = TILE_Z - PAD_Z_BOT - PAD_Z_TOP

    scale_xy = inner_xy / max(sx, sy)
    dst_x = max(16, min(inner_xy, int(round(sx * scale_xy))))
    dst_y = max(16, min(inner_xy, int(round(sy * scale_xy))))
    dst_z = max(20, min(inner_z, int(round(inner_z * 0.96))))

    sig = (max(0.0, sx / dst_x * 0.22), max(0.0, sy / dst_y * 0.22), max(0.0, sz / dst_z * 0.22))
    off_x = (TILE_X - dst_x) // 2
    off_y = (TILE_Y - dst_y) // 2

    uu = (np.arange(TILE_X, dtype=np.float32) + 0.5) / TILE_X - 0.5
    vv = (np.arange(TILE_Y, dtype=np.float32) + 0.5) / TILE_Y - 0.5
    rr = np.sqrt(uu[:, None] ** 2 + vv[None, :] ** 2)
    rad_fade = np.clip((0.48 - rr) / 0.10, 0.0, 1.0)
    rad_fade = rad_fade * rad_fade * (3.0 - 2.0 * rad_fade)

    if feather_skirt:
        zz = np.arange(TILE_Z, dtype=np.float32)
        low_w = np.clip((12.0 - zz) / 9.0, 0.0, 1.0)
        apron_fade = np.clip((0.46 - rr) / 0.17, 0.0, 1.0)
        apron_fade = apron_fade * apron_fade * (3.0 - 2.0 * apron_fade)
        mask3 = rad_fade[:, :, None] * (1.0 - low_w[None, None, :]) + apron_fade[:, :, None] * low_w[None, None, :]
        bot_ramp = np.clip((zz - (PAD_Z_BOT - 0.5)) / 3.2, 0.0, 1.0)
        spatial_mask = mask3 * bot_ramp[None, None, :]
    else:
        spatial_mask = rad_fade[:, :, None]

    out_tiles: list[np.ndarray] = []
    for idx, v in enumerate(vols):
        filt = ndimage.gaussian_filter(v, sigma=sig, mode="constant", cval=0.0) if max(sig) > 0.15 else v
        zvol = ndimage.zoom(
            filt,
            (dst_x / sx, dst_y / sy, dst_z / sz),
            order=1,
            mode="constant",
            cval=0.0,
            prefilter=False,
        )
        zvol = np.clip(zvol, 0.0, 1.0).astype(np.float32)
        tile = np.zeros((TILE_X, TILE_Y, TILE_Z), dtype=np.float32)
        tile[off_x : off_x + dst_x, off_y : off_y + dst_y, PAD_Z_BOT : PAD_Z_BOT + dst_z] = zvol
        if idx == 0:
            tile *= spatial_mask
            tile[:2, :, :] = 0.0
            tile[-2:, :, :] = 0.0
            tile[:, :2, :] = 0.0
            tile[:, -2:, :] = 0.0
            tile[:, :, :1] = 0.0
            tile[:, :, -2:] = 0.0
            tile = np.where(tile > 0.004, tile, 0.0).astype(np.float32)
        out_tiles.append(tile)

    meta = {
        "croppedShape": [int(sx), int(sy), int(sz)],
        "tileFit": [int(dst_x), int(dst_y), int(dst_z)],
        "naturalAspectRatio": round(float(max(sx, sy) / max(1, sz)), 3),
    }
    return out_tiles, meta


def load_tile_nvdf(spec: TileSpec) -> tuple[np.ndarray, np.ndarray, np.ndarray, dict[str, Any]]:
    """Return Z-up (TILE_X, TILE_Y, TILE_Z) float32 triples: (dimProfile P, densityScale S, detailType T)."""
    if spec.kind == "nvdf_tga":
        slices = [
            np.asarray(Image.open(spec.path / f"modeling_data.{i:03d}.tga").convert("RGBA"), dtype=np.float32) / 255.0
            for i in range(1, 65)
        ]
        # Stack as (Z, Y, X, 4) -> transpose to (X, Y, Z, 4)
        vol = np.transpose(np.stack(slices, axis=0), (2, 1, 0, 3))
        p_raw = vol[..., 0]
        t_raw = vol[..., 1]
        s_raw = vol[..., 2]

        active = p_raw > 0.008
        ax, ay, az = np.nonzero(active)
        pad = 2
        x0, x1 = max(0, int(ax.min()) - pad), min(p_raw.shape[0], int(ax.max()) + pad + 1)
        y0, y1 = max(0, int(ay.min()) - pad), min(p_raw.shape[1], int(ay.max()) + pad + 1)
        z0, z1 = max(0, int(az.min()) - pad), min(p_raw.shape[2], int(az.max()) + pad + 1)
        p_c = p_raw[x0:x1, y0:y1, z0:z1]
        t_c = t_raw[x0:x1, y0:y1, z0:z1]
        s_c = s_raw[x0:x1, y0:y1, z0:z1]

        # Normalize S to consistent optical range [0.32..1.0] inside active volume so Guerrilla clouds match VDBs seamlessly.
        s_nz = s_c[p_c > 0.04]
        s_p95 = max(0.25, float(np.percentile(s_nz, 95))) if s_nz.size > 0 else 1.0
        s_norm = np.clip(0.28 + 0.72 * np.power(np.clip(s_c / s_p95, 0.0, 1.0), 0.72), 0.0, 1.0)
        s_norm = np.where(p_c > 0.004, s_norm, 0.0).astype(np.float32)
        t_clean = np.where(p_c > 0.004, np.clip(t_c, 0.0, 1.0), 0.65).astype(np.float32)

        tiles, meta = _fit_volume_to_tile([p_c, s_norm, t_clean], feather_skirt=False)
        tile_p, tile_s, tile_t = tiles[0], tiles[1], tiles[2]
        # Gently lift outer profile & keep smooth core gradient for rich velvety silhouettes
        tile_p = np.clip(np.power(tile_p, 0.82), 0.0, 1.0).astype(np.float32)
        tile_p = np.where(tile_p > 0.004, tile_p, 0.0).astype(np.float32)
        tile_s = np.where(tile_p > 0.004, np.clip(tile_s, 0.25, 1.0), 0.0).astype(np.float32)
        tile_t = np.where(tile_p > 0.004, np.clip(tile_t, 0.05, 1.0), 0.65).astype(np.float32)
        meta["nativeExtent"] = list(p_raw.shape)
        meta["gridName"] = "guerrilla_nvdf"
        return tile_p, tile_s, tile_t, meta

    # OpenVDB fluid cloud -> true Nubis^3 NVDF conversion (Dimensional Profile P + Density Scale S + Detail Type T)
    vol, vmeta = load_vdb_grid(spec.path, downsample_stride=spec.stride)
    if spec.up_axis == "y":
        vol = np.transpose(vol, (0, 2, 1))
    nz_all = vol[vol > 1e-4]
    p_hi = float(np.percentile(nz_all, spec.p_norm))
    norm_ref = max(1e-5, p_hi)
    vol_norm = np.clip(vol / norm_ref, 0.0, 1.0).astype(np.float32)

    active_mask = vol_norm > (0.032 if spec.feather_skirt else 0.008)
    ax, ay, az = np.nonzero(active_mask)
    if ax.size > 0:
        pad = 3
        x0, x1 = max(0, int(ax.min()) - pad), min(vol_norm.shape[0], int(ax.max()) + pad + 1)
        y0, y1 = max(0, int(ay.min()) - pad), min(vol_norm.shape[1], int(ay.max()) + pad + 1)
        z0, z1 = max(0, int(az.min())), min(vol_norm.shape[2], int(az.max()) + pad + 1)
        vol_norm = vol_norm[x0:x1, y0:y1, z0:z1]

    tiles, meta = _fit_volume_to_tile([vol_norm], feather_skirt=spec.feather_skirt)
    dens = tiles[0]

    # 1) Dimensional Profile P: smooth SDF-derived edge->core gradient blended with velvety fluid envelope.
    #    Guarantees silky baroque spherical edges (0 at shell boundary, rising monotonically to 1.0 in deep core).
    body_mask = dens > 0.045
    # Measure true isotropic physical aspect so EDT and AO never distort Z on broad flat-bottomed cumuli!
    sx_c, sy_c, sz_c = meta["croppedShape"]
    dx_t, dy_t, dz_t = meta["tileFit"]
    voxel_sampling = (
        1.0,
        1.0,
        float((sx_c / max(1, dx_t)) / max(1e-5, (sz_c / max(1, dz_t)))) if dx_t >= dy_t else float((sy_c / max(1, dy_t)) / max(1e-5, (sz_c / max(1, dz_t)))),
    )
    # voxel_sampling[2] = physical_z_per_voxel / physical_xy_per_voxel (typically 0.45..0.95)
    z_phys_scale = float(np.clip(1.0 / max(0.25, voxel_sampling[2]), 0.30, 1.50))
    meta["zPhysScale"] = round(z_phys_scale, 4)
    edt_in = ndimage.distance_transform_edt(body_mask, sampling=(1.0, 1.0, z_phys_scale)).astype(np.float32)
    edt_scale = max(3.5, float(np.percentile(edt_in[body_mask], 95))) if np.any(body_mask) else 6.0
    sdf_prof = np.clip(edt_in / edt_scale, 0.0, 1.0)
    sdf_prof = ndimage.gaussian_filter(sdf_prof, sigma=0.85, mode="constant", cval=0.0)
    env_smooth = ndimage.gaussian_filter(np.power(np.clip(dens, 0.0, 1.0), 0.76), sigma=0.75, mode="constant", cval=0.0)
    tile_p = np.clip(env_smooth * 0.50 + sdf_prof * 0.62, 0.0, 1.0)
    # Keep strict outer feather zero where original density is zero
    outer_gate = np.clip(dens / 0.055, 0.0, 1.0)
    outer_gate = outer_gate * outer_gate * (3.0 - 2.0 * outer_gate)
    tile_p = np.where(dens > 0.004, tile_p * (0.24 + 0.76 * outer_gate), 0.0).astype(np.float32)

    # 2) Density Scale S: heavy thick cumulus cores = 0.85..1.0, airy wispy edges/skirts = 0.30..0.60
    tile_s = np.clip(0.32 + 0.68 * np.power(np.clip(dens, 0.0, 1.0), 0.55), 0.0, 1.0)
    tile_s = np.where(tile_p > 0.004, tile_s, 0.0).astype(np.float32)

    # 3) Detail Type T (0.0 = wispy Curly-Alligator undersides/tails, 1.0 = billowy Alligator convex crowns):
    #    Matches Guerrilla's physical rule [SY s24-28]: bottoms & thin skirts wispy (~0.18..0.38),
    #    mid/upper growing domes richly billowy (~0.78..0.98)!
    zz = np.linspace(0.0, 1.0, TILE_Z, dtype=np.float32)[None, None, :]
    z_billow = np.clip((zz - 0.14) / 0.36, 0.0, 1.0)
    z_billow = z_billow * z_billow * (3.0 - 2.0 * z_billow)
    core_billow = np.clip((tile_p - 0.10) / 0.45, 0.0, 1.0)
    # Positive vertical density gradient marks buoyant growth fronts; underside edges remain wispy.
    dz = np.gradient(env_smooth, axis=2)
    up_front = np.clip(0.5 + (-dz) * 3.0, 0.0, 1.0)
    tile_t = np.clip(0.14 + 0.62 * z_billow + 0.18 * core_billow + 0.10 * up_front, 0.08, 0.98)
    if spec.archetype == "plume":
        # Anvil skirts / upper bridges have slightly more wispy trailing fringes
        anvil_wisp = np.clip((zz - 0.78) / 0.20, 0.0, 1.0) * (1.0 - core_billow)
        tile_t = np.clip(tile_t - anvil_wisp * 0.42, 0.08, 0.98)
    tile_t = np.where(tile_p > 0.004, tile_t, 0.70).astype(np.float32)

    bmin, bmax = vmeta["file_bbox_min"], vmeta["file_bbox_max"]
    meta["nativeExtent"] = [int(bmax[i] - bmin[i] + 1) for i in range(3)]
    meta["gridName"] = vmeta["gridName"]
    return tile_p, tile_s, tile_t, meta


def compute_internal_ao(tile_p: np.ndarray, tile_s: np.ndarray, z_phys_scale: float = 1.0) -> np.ndarray:
    """Compute deep sculptural 18-direction hemispherical Beer-Lambert internal AO [0.06, 1.0] in true physical aspect."""
    eff_d = tile_p * (0.45 + 0.55 * tile_s)
    dirs: list[tuple[float, float, float, float]] = []
    golden = math.pi * (3.0 - math.sqrt(5.0))
    for i in range(12):
        z = 0.14 + 0.84 * (i + 0.5) / 12.0
        r = math.sqrt(max(0.0, 1.0 - z * z))
        phi = i * golden
        dirs.append((r * math.cos(phi), r * math.sin(phi), z, 0.68 + 0.62 * z))
    for i in range(6):
        phi = i * (2.0 * math.pi / 6.0) + 0.35
        z = 0.03
        r = math.sqrt(1.0 - z * z)
        dirs.append((r * math.cos(phi), r * math.sin(phi), z, 0.42))

    step_dists = [1.2, 2.5, 4.2, 6.8, 10.2, 14.5, 20.0, 26.5]
    step_weights = [1.3, 1.7, 2.3, 3.0, 3.8, 4.6, 5.4, 6.2]
    sigma_scale = 0.28  # Richer internal weight for Burning Shores heavy shadow cores!
    inv_z_scale = 1.0 / max(0.30, z_phys_scale)

    nx, ny, nz = eff_d.shape
    active = ndimage.binary_dilation(tile_p > 0.004, iterations=2)
    ax, ay, az = np.nonzero(active)
    px = ax.astype(np.float32)
    py = ay.astype(np.float32)
    pz = az.astype(np.float32)

    ao_sum = np.zeros(px.shape[0], dtype=np.float32)
    w_sum = 0.0
    for dx, dy, dz, weight in dirs:
        tau = np.zeros(px.shape[0], dtype=np.float32)
        for dist, sw in zip(step_dists, step_weights):
            sx = np.rint(px + dx * dist).astype(np.int32)
            sy = np.rint(py + dy * dist).astype(np.int32)
            sz = np.rint(pz + dz * dist * inv_z_scale).astype(np.int32)
            inside = (sx >= 0) & (sx < nx) & (sy >= 0) & (sy < ny) & (sz >= 0) & (sz < nz)
            if np.any(inside):
                tau[inside] += eff_d[sx[inside], sy[inside], sz[inside]] * (sw * sigma_scale)
        ao_sum += np.exp(-tau) * weight
        w_sum += weight

    ao = np.ones_like(tile_p, dtype=np.float32)
    ao[ax, ay, az] = np.clip(ao_sum / w_sum, 0.06, 1.0)
    ao_smooth = ndimage.gaussian_filter(ao, sigma=0.65, mode="nearest")
    edge_keep = np.clip(tile_p * 8.0, 0.0, 1.0)
    return np.clip(1.0 - edge_keep + ao_smooth * edge_keep, 0.06, 1.0).astype(np.float32)


def render_nvdf_thumb(
    tile_p: np.ndarray, tile_ao: np.ndarray, tile_s: np.ndarray, size: tuple[int, int], natural_aspect: float
) -> Image.Image:
    """Render golden-hour Burning Shores style front preview at TRUE physical aspect ratio."""
    vol = np.transpose(np.power(np.clip(tile_p * (0.45 + 0.55 * tile_s), 0.0, 1.0), 0.55), (2, 1, 0))[::-1, :, :]
    ao = np.transpose(tile_ao, (2, 1, 0))[::-1, :, :]
    # Side-lit golden sun from upper-right -> dramatic peach-lit spheres vs slate-violet shadow cores!
    sun_tau = np.cumsum(vol, axis=0) * 0.14 + np.cumsum(vol[:, ::-1, :], axis=1)[:, ::-1, :] * 0.11
    hh, ww, dd = vol.shape
    dt = 0.28 * (96.0 / max(1, dd))
    direct = np.exp(-sun_tau * 1.35) * (0.35 + 0.65 * ao)
    amb = np.power(np.clip(1.0 - vol * 0.72, 0.08, 1.0), 0.55) * (0.28 + 0.72 * ao)
    tr = np.ones((hh, ww), dtype=np.float32)
    acc = np.zeros((hh, ww, 3), dtype=np.float32)
    t_sky = np.linspace(0.0, 1.0, hh, dtype=np.float32)[:, None, None]
    bg = np.array([0.15, 0.24, 0.44], np.float32) * (1.0 - t_sky) + np.array([0.62, 0.54, 0.52], np.float32) * t_sky

    for k in range(dd):
        d = vol[:, :, k]
        if not np.any(d > 0.004):
            continue
        alpha = 1.0 - np.exp(-d * dt * 3.1)
        w = tr * alpha
        dl = direct[:, :, k]
        al = amb[:, :, k]
        acc[:, :, 0] += w * (dl * 1.18 + al * 0.24)
        acc[:, :, 1] += w * (dl * 0.92 + al * 0.25)
        acc[:, :, 2] += w * (dl * 0.72 + al * 0.36)
        tr *= 1.0 - alpha

    rgb = np.clip(np.power(np.clip(acc + tr[:, :, None] * bg, 0.0, 1.0), 0.52), 0.0, 1.0)
    img = Image.fromarray((rgb * 255.0 + 0.5).astype(np.uint8), mode="RGB")
    # Display at exact physical width:height aspect ratio!
    disp_w = size[0] - 8
    disp_h = max(32, min(size[1] - 28, int(round(disp_w / max(1.0, natural_aspect)))))
    img = img.resize((disp_w, disp_h), Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", size, (18, 22, 34))
    canvas.paste(img, ((size[0] - img.width) // 2, (size[1] - img.height) // 2 + 8))
    return canvas


def pack_nubis_noise_128() -> Path:
    """Pack Guerrilla's official 128^3 RGBA8 Alligator + Curly-Alligator noise slices into raw binary."""
    nd = NUBIS_PACK_ROOT / "Noise"
    slices = [
        np.asarray(Image.open(nd / f"NubisVoxelCloudNoise.{i:03d}.tga").convert("RGBA"), dtype=np.uint8)
        for i in range(1, 129)
    ]
    vol = np.stack(slices, axis=0)  # (Z=128, Y=128, X=128, 4)
    assert vol.shape == (128, 128, 128, 4), f"Unexpected noise shape: {vol.shape}"
    out_path = OUT_DIR / "nubis_noise_128.rgba8"
    out_path.write_bytes(vol.tobytes())
    print(f"Packed Guerrilla Nubis 128^3 RGBA8 noise -> {out_path} ({vol.nbytes:,} bytes)", flush=True)
    return out_path


def main() -> None:
    t_start = time.perf_counter()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    pack_nubis_noise_128()

    atlas_w = ATLAS_COLS * TILE_X
    atlas_h = ATLAS_ROWS * TILE_Y
    atlas_d = TILE_Z
    atlas = np.zeros((atlas_d, atlas_h, atlas_w, 4), dtype=np.uint8)
    tiles_meta: list[dict[str, Any]] = []

    cw, ch = 260, 185
    sheet = Image.new("RGB", (cw * ATLAS_COLS + 20, ch * ATLAS_ROWS + 36), (14, 17, 26))
    draw = ImageDraw.Draw(sheet)
    draw.text(
        (12, 10),
        "MapZeta Nubis^3 16-Tile 4x4 RGBA8 NVDF Atlas (R=DimProfile G=AO18 B=DensScale A=DetailType)",
        fill=(242, 232, 210),
    )

    for tile_idx, spec in enumerate(TILE_SPECS):
        t0 = time.perf_counter()
        tile_p, tile_s, tile_t, tinfo = load_tile_nvdf(spec)
        z_phys_scale = float(tinfo.get("zPhysScale", (tinfo["croppedShape"][2] / max(1, tinfo["tileFit"][2])) / max(1e-5, max(tinfo["croppedShape"][0], tinfo["croppedShape"][1]) / max(1, max(tinfo["tileFit"][0], tinfo["tileFit"][1])))))
        tile_ao = compute_internal_ao(tile_p, tile_s, z_phys_scale)

        col, row = tile_idx % ATLAS_COLS, tile_idx // ATLAS_COLS
        x0, y0 = col * TILE_X, row * TILE_Y
        atlas[:, y0 : y0 + TILE_Y, x0 : x0 + TILE_X, 0] = np.clip(
            np.transpose(tile_p, (2, 1, 0)) * 255.0 + 0.5, 0, 255
        ).astype(np.uint8)
        atlas[:, y0 : y0 + TILE_Y, x0 : x0 + TILE_X, 1] = np.clip(
            np.transpose(tile_ao, (2, 1, 0)) * 255.0 + 0.5, 0, 255
        ).astype(np.uint8)
        atlas[:, y0 : y0 + TILE_Y, x0 : x0 + TILE_X, 2] = np.clip(
            np.transpose(tile_s, (2, 1, 0)) * 255.0 + 0.5, 0, 255
        ).astype(np.uint8)
        atlas[:, y0 : y0 + TILE_Y, x0 : x0 + TILE_X, 3] = np.clip(
            np.transpose(tile_t, (2, 1, 0)) * 255.0 + 0.5, 0, 255
        ).astype(np.uint8)

        active = tile_p > 0.04
        ao_in = tile_ao[active]
        t_in = tile_t[active]
        tinfo.update(
            {
                "tileIndex": tile_idx,
                "name": spec.name,
                "archetype": spec.archetype,
                "kind": spec.kind,
                "sourcePack": spec.source_pack,
                "licenseNote": spec.license_note,
                "fillFraction": round(float(active.mean()), 4),
                "aoMin": round(float(ao_in.min()), 4) if ao_in.size else 1.0,
                "aoP50": round(float(np.percentile(ao_in, 50)), 4) if ao_in.size else 1.0,
                "detailTypeMean": round(float(t_in.mean()), 4) if t_in.size else 0.7,
                "elapsedSec": round(time.perf_counter() - t0, 2),
            }
        )
        tiles_meta.append(tinfo)

        px_x = 10 + col * cw
        px_y = 32 + row * ch
        sheet.paste(
            render_nvdf_thumb(tile_p, tile_ao, tile_s, (cw - 8, ch - 8), float(tinfo["naturalAspectRatio"])),
            (px_x + 4, px_y + 4),
        )
        draw.rectangle([px_x + 6, px_y + 6, px_x + cw - 10, px_y + 23], fill=(10, 13, 20))
        draw.text(
            (px_x + 10, px_y + 8),
            f"T{tile_idx:02d} [{spec.archetype}] {spec.name[:22]}",
            fill=(255, 224, 168),
        )
        print(
            f"[T{tile_idx:02d}] {spec.name:<28} ({spec.archetype:<7}) fit={tinfo['tileFit']} "
            f"aspect={tinfo['naturalAspectRatio']:.2f} ao=[{tinfo['aoMin']:.2f},p50={tinfo['aoP50']:.2f}] "
            f"Tmean={tinfo['detailTypeMean']:.2f} fill={tinfo['fillFraction']:.3f} ({tinfo['elapsedSec']:.2f}s)",
            flush=True,
        )

    raw_path = OUT_DIR / f"nubis16_{atlas_w}x{atlas_h}x{atlas_d}.rgba8"
    raw_path.write_bytes(atlas.tobytes())

    manifest = {
        "schema": "mapzeta.unifiedCloud.nubisNvdfAtlas.v1",
        "format": "rgba8unorm",
        "width": atlas_w,
        "height": atlas_h,
        "depth": atlas_d,
        "byteLength": int(atlas.nbytes),
        "cols": ATLAS_COLS,
        "rows": ATLAS_ROWS,
        "tileSize": [TILE_X, TILE_Y, TILE_Z],
        "channels": {
            "r": "Nubis^3 Dimensional Profile P [0, 1] (SDF-derived edge->core gradient)",
            "g": "Pre-baked 18-direction hemispherical internal AO [0.06, 1.0]",
            "b": "Optical Density Scale S [0, 1]",
            "a": "Detail Type T [0, 1] (0=wispy Curly-Alligator, 1=billowy Alligator)",
        },
        "tiles": tiles_meta,
    }
    (OUT_DIR / "nubis16_manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    sheet.save(SHEET_PATH)
    print(f"Done in {time.perf_counter() - t_start:.2f}s -> {raw_path} ({atlas.nbytes:,} bytes) | sheet: {SHEET_PATH}", flush=True)


if __name__ == "__main__":
    main()
