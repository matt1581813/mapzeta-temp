"""Pack 4 cinema-grade OpenVDB hero cumulus clouds into a compact 256x256x96 RG8 3D atlas (12.0 MB).

Presets (`--pack=cinema|bnine|anvil`):
  - cinema (default):
      T0: Disney WDAS Cloud (`wdas_cloud_quarter.vdb`, 498x338x613, Y-up, CC BY-SA 3.0)
      T1: Chaos-Phoenix `Cumulus_A.vdb` (637x540x403 `Smoke_phx`, Z-up)
      T2: Chaos-Phoenix `Cumulus_B.vdb` (571x510x268 `Smoke_phx`, Z-up)
      T3: Chaos-Phoenix `Cumulus_C.vdb` (645x566x419 `Smoke_phx`, Z-up)
  - anvil: Disney + Phoenix Cumulus_A + Cumulus_C + Anvil_Cloud
  - bnine: bnine-VDB-Clouds #05, #12, #13, #14 (natural broad flat-base cumuli)

Output layout (WebGPU `rg8unorm` 3D texture, depth-major `(z, y, x, 2)`, isolated preview asset):
  - 2 x 2 tiles in (X, Y), each tile 128 x 128 x 96 -> 256 x 256 x 96 (12,582,912 bytes)
  - R: crisp normalized linear fluid density [0, 1] with smooth radial apron feathering & strict zero borders
  - G: pre-baked 18-direction internal hemispherical Beer-Lambert AO [0, 1] (strictly 1.0 in empty air)
"""

from __future__ import annotations

import argparse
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
ASSETS_ROOT = Path(r"D:\embergen\UE云资源")
OUT_DIR = REPO_ROOT / ".tmp" / ".assets" / "unifiedCloudLab"
VERIFY_DIR = REPO_ROOT / "artifacts" / "clouds" / "unified-m2-20261207"

ATLAS_COLS = 2
ATLAS_ROWS = 2
TILE_X = 128
TILE_Y = 128
TILE_Z = 96
PAD_XY = 3
PAD_Z_BOT = 2
PAD_Z_TOP = 3


@dataclass(frozen=True)
class CloudSpec:
    name: str
    path: Path
    up_axis: str  # "y" or "z"
    stride: int   # power-of-two leaf downsample before zoom (keeps >= 2x supersampling for huge grids)
    feather_skirt: bool
    source_pack: str
    license_note: str
    p_norm: float = 98.2


PRESETS: dict[str, list[CloudSpec]] = {
    "cinema": [
        CloudSpec(
            name="Disney_WDAS_Cloud",
            path=ASSETS_ROOT / "Disney-Cloud" / "preview" / "wdas_cloud_quarter.vdb",
            up_axis="y",
            stride=2,
            feather_skirt=False,
            source_pack="Walt Disney Animation Studios Cloud Data Set",
            license_note="CC BY-SA 3.0 (Disney Enterprises, Inc.; ref photo Kevin Udy)",
            p_norm=97.5,
        ),
        CloudSpec(
            name="Phoenix_Cumulus_A",
            path=ASSETS_ROOT / "Chaos-Phoenix" / "Cumulus_A.vdb",
            up_axis="z",
            stride=2,
            feather_skirt=True,
            source_pack="Chaos Phoenix Sample Cloud VDBs (local preview evaluation)",
            license_note="Verify vendor redistribution license before production shipping",
            p_norm=97.5,
        ),
        CloudSpec(
            name="Phoenix_Cumulus_B",
            path=ASSETS_ROOT / "Chaos-Phoenix" / "Cumulus_B.vdb",
            up_axis="z",
            stride=2,
            feather_skirt=True,
            source_pack="Chaos Phoenix Sample Cloud VDBs (local preview evaluation)",
            license_note="Verify vendor redistribution license before production shipping",
            p_norm=97.5,
        ),
        CloudSpec(
            name="Phoenix_Cumulus_C",
            path=ASSETS_ROOT / "Chaos-Phoenix" / "Cumulus_C.vdb",
            up_axis="z",
            stride=2,
            feather_skirt=True,
            source_pack="Chaos Phoenix Sample Cloud VDBs (local preview evaluation)",
            license_note="Verify vendor redistribution license before production shipping",
            p_norm=97.5,
        ),
    ],
    "anvil": [
        CloudSpec(
            name="Disney_WDAS_Cloud",
            path=ASSETS_ROOT / "Disney-Cloud" / "preview" / "wdas_cloud_quarter.vdb",
            up_axis="y",
            stride=2,
            feather_skirt=False,
            source_pack="Walt Disney Animation Studios Cloud Data Set",
            license_note="CC BY-SA 3.0 (Disney Enterprises, Inc.; ref photo Kevin Udy)",
            p_norm=97.5,
        ),
        CloudSpec(
            name="Phoenix_Cumulus_A",
            path=ASSETS_ROOT / "Chaos-Phoenix" / "Cumulus_A.vdb",
            up_axis="z",
            stride=2,
            feather_skirt=True,
            source_pack="Chaos Phoenix Sample Cloud VDBs (local preview evaluation)",
            license_note="Verify vendor redistribution license before production shipping",
            p_norm=97.5,
        ),
        CloudSpec(
            name="Phoenix_Cumulus_C",
            path=ASSETS_ROOT / "Chaos-Phoenix" / "Cumulus_C.vdb",
            up_axis="z",
            stride=2,
            feather_skirt=True,
            source_pack="Chaos Phoenix Sample Cloud VDBs (local preview evaluation)",
            license_note="Verify vendor redistribution license before production shipping",
            p_norm=97.5,
        ),
        CloudSpec(
            name="Phoenix_Anvil_Cloud",
            path=ASSETS_ROOT / "Chaos-Phoenix" / "Anvil_Cloud.vdb",
            up_axis="z",
            stride=2,
            feather_skirt=True,
            source_pack="Chaos Phoenix Sample Cloud VDBs (local preview evaluation)",
            license_note="Verify vendor redistribution license before production shipping",
            p_norm=97.0,
        ),
    ],
    "bnine": [
        CloudSpec(
            name=f"bnine_cloud_{cid:04d}",
            path=ASSETS_ROOT / "bnine-VDB-Clouds" / "volumes" / f"cloud_{cid:04d}.vdb",
            up_axis="y",
            stride=1,
            feather_skirt=False,
            source_pack="bnine.eth Free VDB Clouds Pack",
            license_note="Free pack downloaded locally; verify license before production shipping",
            p_norm=98.0,
        )
        for cid in (5, 12, 13, 14)
    ],
}


def resample_to_tile(vol_xyz: np.ndarray, spec: CloudSpec) -> tuple[np.ndarray, dict[str, Any]]:
    """Resample Z-up float32 (X, Y, Z) density into sharp padded (128, 128, 96) tile."""
    # Trim ultra-sparse floating dust outside tight active body (> 1% of p95) so hero fills the tile cleanly.
    nz_all = vol_xyz[vol_xyz > 1e-4]
    p50, p90, p95, p_hi, vmax = np.percentile(nz_all, [50, 90, 95, spec.p_norm, 100]).tolist()
    norm_ref = max(1e-5, float(p_hi))
    vol_norm = np.clip(vol_xyz / norm_ref, 0.0, 1.0)

    # For Chaos-Phoenix simulations whose thin 2-voxel floor haze stretches to full sim box walls,
    # crop horizontal box slightly to the core cloud + natural flaring apron, then radially feather low slices.
    active_mask = vol_norm > (0.035 if spec.feather_skirt else 0.008)
    ax, ay, az = np.nonzero(active_mask)
    if ax.size > 0:
        pad = 3
        x0, x1 = max(0, int(ax.min()) - pad), min(vol_norm.shape[0], int(ax.max()) + pad + 1)
        y0, y1 = max(0, int(ay.min()) - pad), min(vol_norm.shape[1], int(ay.max()) + pad + 1)
        z0, z1 = max(0, int(az.min())), min(vol_norm.shape[2], int(az.max()) + pad + 1)
        vol_norm = vol_norm[x0:x1, y0:y1, z0:z1]

    sx, sy, sz = vol_norm.shape
    inner_xy = TILE_X - 2 * PAD_XY  # 122
    inner_z = TILE_Z - PAD_Z_BOT - PAD_Z_TOP  # 91

    # Preserve exact organic horizontal silhouette while letting Z fill full crisp 89 vertical slices.
    scale_xy = inner_xy / max(sx, sy)
    dst_x = max(16, min(inner_xy, int(round(sx * scale_xy))))
    dst_y = max(16, min(inner_xy, int(round(sy * scale_xy))))
    dst_z = max(24, min(inner_z, int(round(inner_z * 0.98))))

    sig = (max(0.0, sx / dst_x * 0.24), max(0.0, sy / dst_y * 0.24), max(0.0, sz / dst_z * 0.24))
    filtered = ndimage.gaussian_filter(vol_norm, sigma=sig, mode="constant", cval=0.0)
    zoomed = ndimage.zoom(
        filtered,
        (dst_x / sx, dst_y / sy, dst_z / sz),
        order=1,
        mode="constant",
        cval=0.0,
        prefilter=False,
    )
    zoomed = np.clip(zoomed, 0.0, 1.0).astype(np.float32)

    tile = np.zeros((TILE_X, TILE_Y, TILE_Z), dtype=np.float32)
    off_x = (TILE_X - dst_x) // 2
    off_y = (TILE_Y - dst_y) // 2
    tile[off_x : off_x + dst_x, off_y : off_y + dst_y, PAD_Z_BOT : PAD_Z_BOT + dst_z] = zoomed

    # Smooth radial edge feather so wide flaring Phoenix skirts never show any square bounding box wall.
    uu = (np.arange(TILE_X, dtype=np.float32) + 0.5) / TILE_X - 0.5
    vv = (np.arange(TILE_Y, dtype=np.float32) + 0.5) / TILE_Y - 0.5
    rr = np.sqrt(uu[:, None] ** 2 + vv[None, :] ** 2)
    rad_fade = np.clip((0.48 - rr) / 0.11, 0.0, 1.0)
    rad_fade = rad_fade * rad_fade * (3.0 - 2.0 * rad_fade)
    if spec.feather_skirt:
        # Gently soften lowest sim-floor apron while keeping full tall tower body razor sharp.
        zz = np.arange(TILE_Z, dtype=np.float32)
        low_w = np.clip((18.0 - zz) / 14.0, 0.0, 1.0)
        apron_fade = np.clip((0.46 - rr) / 0.18, 0.0, 1.0)
        apron_fade = apron_fade * apron_fade * (3.0 - 2.0 * apron_fade)
        mask3 = rad_fade[:, :, None] * (1.0 - low_w[None, None, :]) + apron_fade[:, :, None] * low_w[None, None, :]
        # Soft fade in bottom 3 active slices so hero base knits seamlessly into the shallow cumulus sea.
        bot_ramp = np.clip((zz - (PAD_Z_BOT - 0.5)) / 4.5, 0.0, 1.0)
        tile *= mask3 * bot_ramp[None, None, :]
    else:
        tile *= rad_fade[:, :, None]

    # Strict zero padding on outer 2 voxels against cross-tile hardware trilinear bleed.
    tile[:2, :, :] = 0.0
    tile[-2:, :, :] = 0.0
    tile[:, :2, :] = 0.0
    tile[:, -2:, :] = 0.0
    tile[:, :, :1] = 0.0
    tile[:, :, -2:] = 0.0
    tile = np.where(tile > 0.004, tile, 0.0).astype(np.float32)

    return tile, {
        "croppedShape": [int(sx), int(sy), int(sz)],
        "tileFit": [int(dst_x), int(dst_y), int(dst_z)],
        "naturalAspectRatio": round(float(max(sx, sy) / max(1, sz)), 3),
        "normRef": round(norm_ref, 5),
        "percentiles": {
            "p50": round(p50, 5),
            "p90": round(p90, 5),
            "p95": round(p95, 5),
            f"p{spec.p_norm}": round(p_hi, 5),
            "max": round(vmax, 5),
        },
        "fillFraction": round(float((tile > 0.01).mean()), 4),
    }


def compute_internal_ao(tile_xyz: np.ndarray) -> np.ndarray:
    """Compute 18-direction hemispherical Beer-Lambert internal AO (strictly 1.0 on tips & empty air)."""
    dirs: list[tuple[float, float, float, float]] = []
    golden = math.pi * (3.0 - math.sqrt(5.0))
    for i in range(12):
        z = 0.16 + 0.82 * (i + 0.5) / 12.0
        r = math.sqrt(max(0.0, 1.0 - z * z))
        phi = i * golden
        dirs.append((r * math.cos(phi), r * math.sin(phi), z, 0.70 + 0.60 * z))
    for i in range(6):
        phi = i * (2.0 * math.pi / 6.0) + 0.35
        z = 0.04
        r = math.sqrt(1.0 - z * z)
        dirs.append((r * math.cos(phi), r * math.sin(phi), z, 0.45))

    step_dists = [1.4, 2.8, 4.8, 7.6, 11.4, 16.0, 22.0, 29.0]
    step_weights = [1.4, 1.8, 2.4, 3.0, 3.8, 4.6, 5.4, 6.2]
    sigma_scale = 0.22

    nx, ny, nz = tile_xyz.shape
    active = ndimage.binary_dilation(tile_xyz > 0.004, iterations=2)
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
            sz = np.rint(pz + dz * dist).astype(np.int32)
            inside = (sx >= 0) & (sx < nx) & (sy >= 0) & (sy < ny) & (sz >= 0) & (sz < nz)
            if np.any(inside):
                tau[inside] += tile_xyz[sx[inside], sy[inside], sz[inside]] * (sw * sigma_scale)
        ao_sum += np.exp(-tau) * weight
        w_sum += weight

    ao = np.ones_like(tile_xyz, dtype=np.float32)
    ao[ax, ay, az] = np.clip(ao_sum / w_sum, 0.08, 1.0)
    ao_smooth = ndimage.gaussian_filter(ao, sigma=0.7, mode="nearest")
    edge_keep = np.clip(tile_xyz * 10.0, 0.0, 1.0)
    return np.clip(1.0 - edge_keep + ao_smooth * edge_keep, 0.08, 1.0).astype(np.float32)


def render_thumb(density_xyz: np.ndarray, ao_xyz: np.ndarray, view: str, size: tuple[int, int]) -> Image.Image:
    if view == "front":
        vol = np.transpose(density_xyz, (2, 1, 0))[::-1, :, :]
        ao = np.transpose(ao_xyz, (2, 1, 0))[::-1, :, :]
        sun_tau = np.cumsum(vol, axis=0) * 0.14 + np.cumsum(vol[:, ::-1, :], axis=1)[:, ::-1, :] * 0.045
    elif view == "side":
        vol = np.transpose(density_xyz, (2, 0, 1))[::-1, :, :]
        ao = np.transpose(ao_xyz, (2, 0, 1))[::-1, :, :]
        sun_tau = np.cumsum(vol, axis=0) * 0.14 + np.cumsum(vol, axis=1) * 0.045
    else:
        vol = np.transpose(density_xyz, (1, 0, 2))[::-1, :, ::-1]
        ao = np.transpose(ao_xyz, (1, 0, 2))[::-1, :, ::-1]
        sun_tau = np.cumsum(vol, axis=2) * 0.16

    hh, ww, dd = vol.shape
    dt = 0.24 * (128.0 / max(1, dd))
    light = (0.28 + 0.80 * np.exp(-sun_tau * 1.15)) * (0.36 + 0.64 * ao)
    tr = np.ones((hh, ww), dtype=np.float32)
    acc = np.zeros((hh, ww, 3), dtype=np.float32)
    t_sky = np.linspace(0.0, 1.0, hh, dtype=np.float32)[:, None, None]
    bg = np.array([0.13, 0.30, 0.58], np.float32) * (1.0 - t_sky) + np.array([0.48, 0.66, 0.84], np.float32) * t_sky

    for k in range(dd):
        d = vol[:, :, k]
        if not np.any(d > 0.002):
            continue
        alpha = 1.0 - np.exp(-d * dt * 2.6)
        lv = light[:, :, k]
        w = tr * alpha
        acc[:, :, 0] += w * (lv * 1.04 + (1.0 - lv) * 0.24)
        acc[:, :, 1] += w * (lv * 1.01 + (1.0 - lv) * 0.33)
        acc[:, :, 2] += w * (lv * 0.97 + (1.0 - lv) * 0.50)
        tr *= 1.0 - alpha

    rgb = np.clip(np.power(np.clip(acc + tr[:, :, None] * bg, 0.0, 1.0), 0.52), 0.0, 1.0)
    img = Image.fromarray((rgb * 255.0 + 0.5).astype(np.uint8), mode="RGB")
    img.thumbnail(size, Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", size, (22, 34, 54))
    canvas.paste(img, ((size[0] - img.width) // 2, (size[1] - img.height) // 2))
    return canvas


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pack", choices=sorted(PRESETS.keys()), default="cinema")
    args = ap.parse_args()
    specs = PRESETS[args.pack]

    t_start = time.perf_counter()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    VERIFY_DIR.mkdir(parents=True, exist_ok=True)

    atlas_w, atlas_h, atlas_d = ATLAS_COLS * TILE_X, ATLAS_ROWS * TILE_Y, TILE_Z
    atlas = np.zeros((atlas_d, atlas_h, atlas_w, 2), dtype=np.uint8)
    tiles_meta: list[dict[str, Any]] = []

    cw, ch = 280, 200
    sheet = Image.new("RGB", (cw * 3 + 20, ch * len(specs) + 34), (16, 20, 28))
    draw = ImageDraw.Draw(sheet)
    for ci, lbl in enumerate(("Front 128x128x96 (R+AO)", "Side 128x128x96 (R+AO)", "Top 128x128x96 (R+AO)")):
        draw.text((12 + ci * cw, 8), lbl, fill=(224, 236, 250))

    for tile_idx, spec in enumerate(specs):
        t0 = time.perf_counter()
        vol, meta = load_vdb_grid(spec.path, downsample_stride=spec.stride)
        if spec.up_axis == "y":
            vol = np.transpose(vol, (0, 2, 1))
        tile_r, tinfo = resample_to_tile(vol, spec)
        tile_g = compute_internal_ao(tile_r)

        col, row = tile_idx % ATLAS_COLS, tile_idx // ATLAS_COLS
        x0, y0 = col * TILE_X, row * TILE_Y
        atlas[:, y0 : y0 + TILE_Y, x0 : x0 + TILE_X, 0] = np.clip(
            np.transpose(tile_r, (2, 1, 0)) * 255.0 + 0.5, 0, 255
        ).astype(np.uint8)
        atlas[:, y0 : y0 + TILE_Y, x0 : x0 + TILE_X, 1] = np.clip(
            np.transpose(tile_g, (2, 1, 0)) * 255.0 + 0.5, 0, 255
        ).astype(np.uint8)

        ao_in = tile_g[tile_r > 0.05]
        bmin, bmax = meta["file_bbox_min"], meta["file_bbox_max"]
        tinfo.update(
            {
                "tileIndex": tile_idx,
                "name": spec.name,
                "sourceFile": str(spec.path),
                "sourcePack": spec.source_pack,
                "licenseNote": spec.license_note,
                "gridName": meta["gridName"],
                "nativeExtent": [int(bmax[i] - bmin[i] + 1) for i in range(3)],
                "upAxis": spec.up_axis,
                "aoMin": round(float(ao_in.min()), 4),
                "aoP50": round(float(np.percentile(ao_in, 50)), 4),
                "aoP90": round(float(np.percentile(ao_in, 90)), 4),
                "elapsedSec": round(time.perf_counter() - t0, 2),
            }
        )
        tiles_meta.append(tinfo)

        ry = 30 + tile_idx * ch
        for ci, vw in enumerate(("front", "side", "top")):
            sheet.paste(render_thumb(tile_r, tile_g, vw, (cw - 6, ch - 6)), (10 + ci * cw + 3, ry + 3))
        draw.rectangle([14, ry + 5, 272, ry + 22], fill=(10, 14, 22))
        draw.text((18, ry + 7), f"T{tile_idx} {spec.name} -> {tinfo['tileFit']}", fill=(255, 240, 160))
        print(
            f"[T{tile_idx}] {spec.name} native={tinfo['nativeExtent']} -> {tinfo['tileFit']} "
            f"aspect={tinfo['naturalAspectRatio']} ao=[{tinfo['aoMin']:.2f}, p50={tinfo['aoP50']:.2f}, p90={tinfo['aoP90']:.2f}] "
            f"fill={tinfo['fillFraction']:.3f} ({tinfo['elapsedSec']:.2f}s)",
            flush=True,
        )

    raw_path = OUT_DIR / f"hero4_{atlas_w}x{atlas_h}x{atlas_d}.rg8"
    raw_path.write_bytes(atlas.tobytes())

    manifest = {
        "schema": "mapzeta.unifiedCloud.vdbAtlas.v3",
        "preset": args.pack,
        "format": "rg8unorm",
        "width": atlas_w,
        "height": atlas_h,
        "depth": atlas_d,
        "byteLength": int(atlas.nbytes),
        "cols": ATLAS_COLS,
        "rows": ATLAS_ROWS,
        "tileSize": [TILE_X, TILE_Y, TILE_Z],
        "channels": {
            "r": "crisp normalized linear fluid density [0, 1] (zero-padded, feathered skirt)",
            "g": "pre-baked 18-direction internal hemispherical AO [0, 1] (1.0 in empty air)",
        },
        "tiles": tiles_meta,
    }
    (OUT_DIR / "hero4_manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    sheet_path = VERIFY_DIR / f"vdb-hero4-{args.pack}-sheet.png"
    sheet.save(sheet_path)
    print(f"Done [{args.pack}] in {time.perf_counter() - t_start:.2f}s -> {raw_path} ({atlas.nbytes:,} bytes)", flush=True)


if __name__ == "__main__":
    main()
