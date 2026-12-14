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
import struct
import time
from typing import Any
import zlib
import numpy as np
from PIL import Image, ImageDraw, ImageFont

SCHEMA_VERSION = 'mapzeta.globalWeatherState.v1'
SCHEMA_VERSION_V2 = 'mapzeta.globalWeatherState.v2'

MZWX_MAGIC = 0x58575A4D  # ASCII "MZWX" little-endian
MZWX_VERSION = 1
MZWX_HEADER_BYTES = 40
MZWX_FLAG_HAS_LAYER1 = 1 << 0
MZWX_FLAG_IS_DELTA = 1 << 1
MZWX_FLAG_PLANAR_PREDICTOR = 1 << 2
MZWX_FLAG_DEFLATE_RAW = 1 << 3

MZWX_PREDICTOR_NONE = 0
MZWX_PREDICTOR_SUB = 1
MZWX_PREDICTOR_AVG = 2
MZWX_PREDICTOR_PAETH = 3

MZWX_QUANT_PRESETS: dict[str, tuple[int, ...]] = {
    'lossless': (8, 8, 8, 8, 8, 8, 8, 8),
    # Keep L1 G (sqrt-encoded LWP, index 5) at full 8-bit so thin-cloud ghostGate transitions stay contour-free.
    'balanced': (6, 6, 6, 5, 6, 8, 6, 6),
    'compact': (5, 5, 5, 5, 5, 5, 5, 5),
}


def _round_half_up_u8(val: np.ndarray) -> np.ndarray:
    """Match JS Math.round(x) for non-negative values (half-up rather than IEEE round-to-even)."""
    return np.floor(val + 0.5).astype(np.uint8)


def _apply_planar_predictor(plane: np.ndarray, predictor: int) -> np.ndarray:
    """Apply 2D spatial predictor matching src/shared/volume/WeatherExchangeFormat.ts byte-for-byte."""
    if predictor == MZWX_PREDICTOR_NONE:
        return np.ascontiguousarray(plane, dtype=np.uint8)
    h, w = plane.shape
    p16 = plane.astype(np.int16)
    out = np.empty((h, w), dtype=np.uint8)
    if predictor == MZWX_PREDICTOR_SUB:
        out[:, 0] = plane[:, 0]
        if w > 1:
            out[:, 1:] = ((p16[:, 1:] - p16[:, :-1]) & 0xFF).astype(np.uint8)
        return out
    if predictor == MZWX_PREDICTOR_AVG:
        out[0, 0] = plane[0, 0]
        if w > 1:
            out[0, 1:] = ((p16[0, 1:] - p16[0, :-1]) & 0xFF).astype(np.uint8)
        if h > 1:
            out[1:, 0] = ((p16[1:, 0] - p16[:-1, 0]) & 0xFF).astype(np.uint8)
            if w > 1:
                pred = (p16[1:, :-1] + p16[:-1, 1:]) >> 1
                out[1:, 1:] = ((p16[1:, 1:] - pred) & 0xFF).astype(np.uint8)
        return out
    if predictor == MZWX_PREDICTOR_PAETH:
        out[0, 0] = plane[0, 0]
        if w > 1:
            out[0, 1:] = ((p16[0, 1:] - p16[0, :-1]) & 0xFF).astype(np.uint8)
        if h > 1:
            out[1:, 0] = ((p16[1:, 0] - p16[:-1, 0]) & 0xFF).astype(np.uint8)
            if w > 1:
                a = p16[1:, :-1]
                b = p16[:-1, 1:]
                c = p16[:-1, :-1]
                p = a + b - c
                pa = np.abs(p - a)
                pb = np.abs(p - b)
                pc = np.abs(p - c)
                pred = np.where((pa <= pb) & (pa <= pc), a, np.where(pb <= pc, b, c))
                out[1:, 1:] = ((p16[1:, 1:] - pred) & 0xFF).astype(np.uint8)
        return out
    raise ValueError(f'Unsupported MZWX predictor {predictor}.')


def _unfilter_planar_predictor(plane: np.ndarray, predictor: int) -> np.ndarray:
    """Inverse 2D spatial predictor for reading back MZWX files (e.g. --global-fill)."""
    h, w = plane.shape
    out = plane.astype(np.int16, copy=True)
    if predictor == MZWX_PREDICTOR_NONE:
        return out.astype(np.uint8)
    if predictor == MZWX_PREDICTOR_SUB:
        for x in range(1, w):
            out[:, x] = (out[:, x] + out[:, x - 1]) & 0xFF
        return out.astype(np.uint8)
    if predictor == MZWX_PREDICTOR_AVG:
        for x in range(1, w):
            out[0, x] = (out[0, x] + out[0, x - 1]) & 0xFF
        for y in range(1, h):
            out[y, 0] = (out[y, 0] + out[y - 1, 0]) & 0xFF
            for x in range(1, w):
                out[y, x] = (out[y, x] + ((out[y, x - 1] + out[y - 1, x]) >> 1)) & 0xFF
        return out.astype(np.uint8)
    if predictor == MZWX_PREDICTOR_PAETH:
        for x in range(1, w):
            out[0, x] = (out[0, x] + out[0, x - 1]) & 0xFF
        for y in range(1, h):
            out[y, 0] = (out[y, 0] + out[y - 1, 0]) & 0xFF
            for x in range(1, w):
                a = int(out[y, x - 1])
                b = int(out[y - 1, x])
                c = int(out[y - 1, x - 1])
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pred = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                out[y, x] = (int(out[y, x]) + pred) & 0xFF
        return out.astype(np.uint8)
    raise ValueError(f'Unsupported MZWX predictor {predictor}.')


def _deflate_raw(raw_bytes: bytes, level: int = 9) -> bytes:
    comp = zlib.compressobj(level, zlib.DEFLATED, -15)
    return comp.compress(raw_bytes) + comp.flush()


def encode_mzwx_v1(
    l0_u8: np.ndarray,
    l1_u8: np.ndarray | None = None,
    quant_bits: tuple[int, ...] = MZWX_QUANT_PRESETS['balanced'],
    predictor: str | int = 'auto',
    deflate: bool = True,
    delta_base: dict[str, Any] | None = None,
    compress_level: int = 9,
) -> tuple[bytes, dict[str, Any]]:
    """Encode RGBA8 weather state (L0 + optional L1) into compact MZWX v1 binary container.

    Returns (encoded_bytes, state_dict) where state_dict holds quantized planes for downstream P-frame deltas.
    """
    if l0_u8.ndim != 3 or l0_u8.shape[2] != 4 or l0_u8.dtype != np.uint8:
        raise ValueError(f'l0_u8 must be HxWx4 uint8, got {l0_u8.shape} {l0_u8.dtype}')
    h, w, _ = l0_u8.shape
    has_l1 = l1_u8 is not None
    if has_l1:
        assert l1_u8 is not None
        if l1_u8.shape != (h, w, 4) or l1_u8.dtype != np.uint8:
            raise ValueError(f'l1_u8 must match l0_u8 shape {(h, w, 4)} uint8, got {l1_u8.shape} {l1_u8.dtype}')
    channel_count = 8 if has_l1 else 4
    is_delta = delta_base is not None

    final_bits = [0] * 8
    const_vals = [0] * 8
    quantized_planes: list[np.ndarray | None] = []
    pre_filter_planes: list[np.ndarray] = []

    for c in range(channel_count):
        src = l0_u8[..., c] if c < 4 else l1_u8[..., c - 4]  # type: ignore[index]
        first = int(src.flat[0])
        if bool(np.all(src == first)):
            final_bits[c] = 0
            const_vals[c] = first
            quantized_planes.append(None)
            continue
        bits = int(quant_bits[c]) if c < len(quant_bits) else 8
        if bits < 1 or bits > 8:
            raise ValueError(f'Invalid quant_bits[{c}]={bits}')
        final_bits[c] = bits
        levels = (1 << bits) - 1
        if bits == 8:
            q_plane = np.ascontiguousarray(src, dtype=np.uint8)
        else:
            q_plane = _round_half_up_u8(src.astype(np.float64) * (levels / 255.0))
        quantized_planes.append(q_plane)

        if is_delta:
            assert delta_base is not None
            base_bits = int(delta_base['quant_bits'][c])
            if base_bits == bits:
                base_q = delta_base['quantized_planes'][c]
                work_plane = ((q_plane.astype(np.int16) - base_q.astype(np.int16)) & 0xFF).astype(np.uint8)
            elif base_bits == 0:
                base_const = int(delta_base['const_vals'][c])
                base_q_scalar = int(np.floor((base_const * levels) / 255.0 + 0.5))
                work_plane = ((q_plane.astype(np.int16) - base_q_scalar) & 0xFF).astype(np.uint8)
            else:
                raise ValueError(f'MZWX delta channel {c} quantBits={bits} mismatches base quantBits={base_bits}.')
        else:
            work_plane = q_plane
        pre_filter_planes.append(work_plane)

    pred_name_map = {
        'none': MZWX_PREDICTOR_NONE,
        'sub': MZWX_PREDICTOR_SUB,
        'avg': MZWX_PREDICTOR_AVG,
        'paeth': MZWX_PREDICTOR_PAETH,
    }
    if isinstance(predictor, int):
        cand_preds = [predictor]
    elif predictor == 'auto':
        # P-frame signed residuals wrap mod 256 (-1 -> 255), where Avg averages 255 & 0 into 127;
        # testing None vs Sub on P-frames avoids wrap-midpoint noise while I-frames use fast Avg.
        cand_preds = [MZWX_PREDICTOR_NONE, MZWX_PREDICTOR_SUB] if is_delta else [MZWX_PREDICTOR_AVG]
    else:
        cand_preds = [pred_name_map[predictor.lower()]]

    best_pred = cand_preds[0]
    best_payload: bytes | None = None
    for cand in cand_preds:
        if pre_filter_planes:
            raw_concat = b''.join(_apply_planar_predictor(pl, cand).tobytes() for pl in pre_filter_planes)
            cand_payload = _deflate_raw(raw_concat, compress_level) if deflate else raw_concat
        else:
            cand_payload = b''
        if best_payload is None or len(cand_payload) < len(best_payload):
            best_payload = cand_payload
            best_pred = cand

    assert best_payload is not None
    flags = 0
    if has_l1:
        flags |= MZWX_FLAG_HAS_LAYER1
    if is_delta:
        flags |= MZWX_FLAG_IS_DELTA
    if best_pred != MZWX_PREDICTOR_NONE:
        flags |= MZWX_FLAG_PLANAR_PREDICTOR
    if deflate and len(pre_filter_planes) > 0:
        flags |= MZWX_FLAG_DEFLATE_RAW

    header = struct.pack(
        '<IBBBBII8B8BII',
        MZWX_MAGIC,
        MZWX_VERSION,
        flags,
        best_pred,
        channel_count,
        w,
        h,
        *final_bits,
        *const_vals,
        len(best_payload),
        0,
    )
    assert len(header) == MZWX_HEADER_BYTES
    state = {
        'width': w,
        'height': h,
        'channel_count': channel_count,
        'quant_bits': tuple(final_bits),
        'const_vals': tuple(const_vals),
        'quantized_planes': quantized_planes,
    }
    return header + best_payload, state


def decode_mzwx_v1(raw: bytes) -> tuple[np.ndarray, np.ndarray | None]:
    """Decode a keyframe MZWX v1 binary buffer into (l0_u8, l1_u8) for offline tooling (e.g. --global-fill)."""
    if len(raw) < MZWX_HEADER_BYTES:
        raise ValueError(f'MZWX buffer too small ({len(raw)} bytes).')
    unpacked = struct.unpack('<IBBBBII8B8BII', raw[:MZWX_HEADER_BYTES])
    magic, version, flags, predictor, ch_count, w, h = unpacked[:7]
    quant_bits = unpacked[7:15]
    const_vals = unpacked[15:23]
    payload_bytes, reserved = unpacked[23], unpacked[24]
    if magic != MZWX_MAGIC or version != MZWX_VERSION or reserved != 0:
        raise ValueError('Invalid MZWX v1 header.')
    if (flags & MZWX_FLAG_IS_DELTA) != 0:
        raise ValueError('decode_mzwx_v1 helper only reads keyframe MZWX files.')
    payload = raw[MZWX_HEADER_BYTES : MZWX_HEADER_BYTES + payload_bytes]
    raw_planes = zlib.decompress(payload, -15) if (flags & MZWX_FLAG_DEFLATE_RAW) else payload
    px = w * h
    l0 = np.zeros((h, w, 4), dtype=np.uint8)
    l1 = np.zeros((h, w, 4), dtype=np.uint8) if (flags & MZWX_FLAG_HAS_LAYER1) else None
    offset = 0
    for c in range(ch_count):
        target = l0 if c < 4 else l1
        assert target is not None
        lane = c & 3
        bits = quant_bits[c]
        if bits == 0:
            target[..., lane] = const_vals[c]
            continue
        pl = np.frombuffer(raw_planes, dtype=np.uint8, count=px, offset=offset).reshape((h, w))
        offset += px
        if (flags & MZWX_FLAG_PLANAR_PREDICTOR) and predictor != MZWX_PREDICTOR_NONE:
            pl = _unfilter_planar_predictor(pl, predictor)
        if bits == 8:
            target[..., lane] = pl
        else:
            levels = (1 << bits) - 1
            target[..., lane] = _round_half_up_u8(pl.astype(np.float64) * (255.0 / levels))
    return l0, l1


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


def _sanitize_cf_attrs(attrs: dict[str, Any]) -> dict[str, Any]:
    clean: dict[str, Any] = {}
    for k, v in attrs.items():
        if isinstance(v, bytes):
            clean[k] = v.decode('utf-8', errors='replace').strip()
        elif isinstance(v, np.ndarray):
            if v.size == 1:
                item = v.reshape(-1)[0]
                clean[k] = item.item() if hasattr(item, 'item') else item
            else:
                clean[k] = [x.item() if hasattr(x, 'item') else x for x in v.reshape(-1)]
        elif hasattr(v, 'item'):
            clean[k] = v.item()
        else:
            clean[k] = v
    return clean


def _coord_scale_to_meters(attrs: dict[str, Any]) -> float:
    units = _decode_attr_str(attrs.get('units', '')).lower().strip()
    if units in ('km', 'kilometer', 'kilometers', 'kilometre', 'kilometres'):
        return 1000.0
    return 1.0


def _fill_nan_nearest(arr: np.ndarray) -> tuple[np.ndarray, float]:
    invalid = ~np.isfinite(arr)
    if not np.any(invalid):
        return arr.astype(np.float32, copy=False), 0.0
    frac = float(np.mean(invalid))
    if np.all(invalid):
        return np.zeros_like(arr, dtype=np.float32), 1.0
    from scipy.ndimage import distance_transform_edt  # type: ignore[import-untyped]

    _, indices = distance_transform_edt(invalid, return_indices=True)
    filled = arr[tuple(indices)].astype(np.float32, copy=False)
    return filled, frac


def _max_valid_inscribed_box(
    valid_2d: np.ndarray, lons_1d: np.ndarray, lats_1d: np.ndarray
) -> tuple[float, float, float, float]:
    """Find largest-area 100%-valid axis-aligned lat/lon rectangle inside a projected grid mask."""
    h, w = valid_2d.shape
    heights = np.zeros(w, dtype=np.int32)
    best_area = -1.0
    best_rect = (0, 0, h - 1, w - 1)
    for r in range(h):
        row = valid_2d[r]
        heights = np.where(row, heights + 1, 0)
        stack: list[tuple[int, int]] = []
        for c in range(w + 1):
            cur_h = int(heights[c]) if c < w else 0
            start = c
            while stack and stack[-1][1] > cur_h:
                idx, prev_h = stack.pop()
                r0 = r - prev_h + 1
                c1 = c - 1
                if c1 > idx and r > r0:
                    lon_span = abs(float(lons_1d[c1] - lons_1d[idx]))
                    lat_span = abs(float(lats_1d[r0] - lats_1d[r]))
                    area = lon_span * lat_span
                    if area > best_area:
                        best_area = area
                        best_rect = (r0, idx, r, c1)
                start = idx
            stack.append((start, cur_h))
    r0, c0, r1, c1 = best_rect
    # Snap inward to 0.25-deg grid with small safety margin so 100% of pixels stay inside domain.
    west = float(np.ceil((float(lons_1d[c0]) + 0.15) * 4.0) / 4.0)
    east = float(np.floor((float(lons_1d[c1]) - 0.15) * 4.0) / 4.0)
    north = float(np.floor((float(lats_1d[r0]) - 0.15) * 4.0) / 4.0)
    south = float(np.ceil((float(lats_1d[r1]) + 0.15) * 4.0) / 4.0)
    if not (west < east and south < north):
        west, east = float(lons_1d[c0]), float(lons_1d[c1])
        north, south = float(lats_1d[r0]), float(lats_1d[r1])
    return (west, south, east, north)


class _SpatialReprojector:
    """Reusable spatial sampler mapping 1D rectilinear, CF-projected (e.g. HRRR LCC), or 2D curvilinear grids."""

    def __init__(
        self,
        kind: str,
        y_dim: str,
        x_dim: str,
        out_w: int,
        out_h: int,
        region: tuple[float, float, float, float] | None,
        *,
        lat_1d: np.ndarray | None = None,
        lon_1d: np.ndarray | None = None,
        row_coords: np.ndarray | None = None,
        col_coords: np.ndarray | None = None,
        kdtree_idx: np.ndarray | None = None,
        valid_mask: np.ndarray | None = None,
        wind_rot: tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None = None,
        src_shape: tuple[int, int] = (0, 0),
    ) -> None:
        self.kind = kind
        self.y_dim = y_dim
        self.x_dim = x_dim
        self.out_w = out_w
        self.out_h = out_h
        self.region = region
        self._lat_1d = lat_1d
        self._lon_1d = lon_1d
        self._row_coords = row_coords
        self._col_coords = col_coords
        self._kdtree_idx = kdtree_idx
        self._valid_mask = valid_mask
        self._wind_rot = wind_rot
        self.src_shape = src_shape
        self.last_extrap_frac = 0.0

    def sample(self, field: np.ndarray, fill_field: np.ndarray | None = None) -> np.ndarray:
        if self.kind == 'rectilinear':
            assert self._lat_1d is not None and self._lon_1d is not None
            return _reorient_grid(field, self._lat_1d, self._lon_1d, self.region, (self.out_w, self.out_h))
        if self.kind == 'projected':
            from scipy.ndimage import map_coordinates  # type: ignore[import-untyped]

            assert self._row_coords is not None and self._col_coords is not None and self._valid_mask is not None
            src = field.astype(np.float32, copy=False)
            # Replace isolated internal NaNs before bilinear map_coordinates so valid footprints don't bleed NaN.
            if not np.all(np.isfinite(src)):
                src, _ = _fill_nan_nearest(src)
            sampled = map_coordinates(
                src,
                [self._row_coords, self._col_coords],
                order=1,
                mode='constant',
                cval=np.nan,
                prefilter=False,
            ).astype(np.float32)
            sampled = np.where(self._valid_mask, sampled, np.nan)
        elif self.kind == 'curvilinear':
            assert self._kdtree_idx is not None and self._valid_mask is not None
            flat = field.astype(np.float32, copy=False).reshape(-1)
            sampled = flat[self._kdtree_idx].reshape((self.out_h, self.out_w))
            sampled = np.where(self._valid_mask, sampled, np.nan)
        else:
            raise ValueError(f'Unknown spatial reprojector kind: {self.kind}')

        invalid = ~np.isfinite(sampled)
        if np.any(invalid):
            if fill_field is not None:
                sampled = np.where(invalid, fill_field, sampled).astype(np.float32)
                self.last_extrap_frac = float(np.mean(invalid))
            else:
                sampled, self.last_extrap_frac = _fill_nan_nearest(sampled)
        else:
            self.last_extrap_frac = 0.0
        return sampled

    def rotate_wind_to_earth(self, u_grid: np.ndarray, v_grid: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        if self._wind_rot is None:
            return u_grid, v_grid
        e_ex, e_ey, e_nx, e_ny = self._wind_rot
        u_east = (u_grid * e_ex + v_grid * e_ey).astype(np.float32)
        v_north = (u_grid * e_nx + v_grid * e_ny).astype(np.float32)
        return u_east, v_north


def _build_spatial_reprojector(
    ds: _NetCdfDatasetAdapter,
    available: list[str],
    var_overrides: dict[str, str],
    sample_var: str,
    region: tuple[float, float, float, float] | None,
    auto_inscribed: bool,
    target_size: tuple[int, int] | None,
) -> _SpatialReprojector:
    sample_dims = ds.get_dims(sample_var)
    if len(sample_dims) < 2:
        raise ValueError(f'Sample variable "{sample_var}" must have at least 2 spatial dims, got {sample_dims}.')
    y_dim, x_dim = sample_dims[-2], sample_dims[-1]

    # 1) Check if 1D rectilinear lat/lon axes match the variable's spatial dims.
    lat_1d_name = _pick_var(available, var_overrides.get('lat'), ('lat', 'latitude'))
    lon_1d_name = _pick_var(available, var_overrides.get('lon'), ('lon', 'longitude'))
    if (
        lat_1d_name is not None
        and lon_1d_name is not None
        and len(ds.get_dims(lat_1d_name)) == 1
        and len(ds.get_dims(lon_1d_name)) == 1
    ):
        ld = ds.get_dims(lat_1d_name)[0]
        od = ds.get_dims(lon_1d_name)[0]
        if ld in sample_dims and od in sample_dims:
            lat_arr = ds.read_array(lat_1d_name)
            lon_arr = ds.read_array(lon_1d_name)
            if region is None:
                if target_size is not None:
                    out_w, out_h = target_size
                else:
                    out_h = _even_at_least_two(int(lat_arr.size))
                    out_w = out_h * 2
            else:
                west, south, east, north = region
                lon_v = lon_arr.astype(np.float64)
                if west < 0.0 and float(np.max(lon_v)) > 180.5:
                    lon_v = ((lon_v + 180.0) % 360.0) - 180.0
                lat_n = int(np.sum((lat_arr >= south - 1e-6) & (lat_arr <= north + 1e-6)))
                lon_n = int(np.sum((lon_v >= west - 1e-6) & (lon_v <= east + 1e-6)))
                out_w, out_h = target_size if target_size is not None else (max(2, lon_n), max(2, lat_n))
            return _SpatialReprojector(
                'rectilinear',
                ld,
                od,
                out_w,
                out_h,
                region,
                lat_1d=lat_arr,
                lon_1d=lon_arr,
                src_shape=(int(lat_arr.size), int(lon_arr.size)),
            )

    # 2) Check CF grid_mapping projected coordinate system (e.g. HRRR Lambert Conformal, NAM, RAP).
    gm_name = _decode_attr_str(ds.get_attrs(sample_var).get('grid_mapping', ''))
    if not gm_name or gm_name not in available:
        gm_name = ''
        for cand in available:
            if 'grid_mapping_name' in ds.get_attrs(cand):
                gm_name = cand
                break

    if gm_name and y_dim in available and x_dim in available:
        import pyproj  # type: ignore[import-untyped]

        y_vals = ds.read_array(y_dim).astype(np.float64)
        x_vals = ds.read_array(x_dim).astype(np.float64)
        y_scale = _coord_scale_to_meters(ds.get_attrs(y_dim))
        x_scale = _coord_scale_to_meters(ds.get_attrs(x_dim))
        y_m = y_vals * y_scale
        x_m = x_vals * x_scale
        cf_attrs = _sanitize_cf_attrs(ds.get_attrs(gm_name))
        src_crs = pyproj.CRS.from_cf(cf_attrs)
        wgs84 = pyproj.CRS.from_epsg(4326)
        to_wgs = pyproj.Transformer.from_crs(src_crs, wgs84, always_xy=True)
        to_proj = pyproj.Transformer.from_crs(wgs84, src_crs, always_xy=True)

        # Compute outer geographic bounds from the 4 perimeter edges of the projected domain.
        bx = np.concatenate([x_m, x_m, np.full(y_m.size, x_m[0]), np.full(y_m.size, x_m[-1])])
        by = np.concatenate([np.full(x_m.size, y_m[0]), np.full(x_m.size, y_m[-1]), y_m, y_m])
        blon, blat = to_wgs.transform(bx, by)
        outer_west, outer_east = float(np.nanmin(blon)), float(np.nanmax(blon))
        outer_south, outer_north = float(np.nanmin(blat)), float(np.nanmax(blat))

        x_min, x_max = float(min(x_m[0], x_m[-1])), float(max(x_m[0], x_m[-1]))
        y_min, y_max = float(min(y_m[0], y_m[-1])), float(max(y_m[0], y_m[-1]))

        if region is None:
            if auto_inscribed:
                probe_lons = np.linspace(outer_west, outer_east, 220, dtype=np.float64)
                probe_lats = np.linspace(outer_north, outer_south, 140, dtype=np.float64)
                plon2, plat2 = np.meshgrid(probe_lons, probe_lats)
                px_p, py_p = to_proj.transform(plon2, plat2)
                pvalid = (px_p >= x_min) & (px_p <= x_max) & (py_p >= y_min) & (py_p <= y_max)
                region = _max_valid_inscribed_box(pvalid, probe_lons, probe_lats)
            else:
                region = (
                    round(outer_west, 4),
                    round(outer_south, 4),
                    round(outer_east, 4),
                    round(outer_north, 4),
                )

        west, south, east, north = region
        if target_size is not None:
            out_w, out_h = max(2, target_size[0]), max(2, target_size[1])
        else:
            # Estimate native pixel density across the selected geographic region.
            mid_lat_rad = np.deg2rad(0.5 * (south + north))
            dx_m = abs(float(x_m[-1] - x_m[0])) / max(1, x_m.size - 1)
            dy_m = abs(float(y_m[-1] - y_m[0])) / max(1, y_m.size - 1)
            span_x_m = (east - west) * 111320.0 * max(0.2, float(np.cos(mid_lat_rad)))
            span_y_m = (north - south) * 111320.0
            out_w = _even_at_least_two(min(4096, max(64, int(round(span_x_m / max(100.0, dx_m))))))
            out_h = _even_at_least_two(min(2048, max(64, int(round(span_y_m / max(100.0, dy_m))))))

        # Pixel-center geographic coordinates (north at row 0, matching MapZeta equirectangular convention).
        tgt_lons = west + (np.arange(out_w, dtype=np.float64) + 0.5) * ((east - west) / out_w)
        tgt_lats = north - (np.arange(out_h, dtype=np.float64) + 0.5) * ((north - south) / out_h)
        lon2d, lat2d = np.meshgrid(tgt_lons, tgt_lats)
        px, py = to_proj.transform(lon2d, lat2d)

        # Map projected coordinates (meters) to fractional array indices.
        if x_m[0] < x_m[-1]:
            col_idx = np.interp(px, x_m, np.arange(x_m.size, dtype=np.float64), left=-1.0, right=-1.0)
        else:
            col_idx = np.interp(px, x_m[::-1], np.arange(x_m.size - 1, -1, -1, dtype=np.float64), left=-1.0, right=-1.0)
        if y_m[0] < y_m[-1]:
            row_idx = np.interp(py, y_m, np.arange(y_m.size, dtype=np.float64), left=-1.0, right=-1.0)
        else:
            row_idx = np.interp(py, y_m[::-1], np.arange(y_m.size - 1, -1, -1, dtype=np.float64), left=-1.0, right=-1.0)

        valid_mask = (
            np.isfinite(px)
            & np.isfinite(py)
            & (col_idx >= 0.0)
            & (col_idx <= x_m.size - 1.0)
            & (row_idx >= 0.0)
            & (row_idx <= y_m.size - 1.0)
        )

        # Local orthonormal basis for rotating grid-relative (u_grid, v_grid) to earth-relative (east, north).
        eps = 1e-4
        px_e, py_e = to_proj.transform(lon2d + eps, lat2d)
        px_n, py_n = to_proj.transform(lon2d, np.clip(lat2d + eps, -89.99, 89.99))
        dex, dey = px_e - px, py_e - py
        dnx, dny = px_n - px, py_n - py
        # Sign flip if stored array axis runs opposite to +x / +y coordinate direction.
        x_sign = 1.0 if x_m[-1] >= x_m[0] else -1.0
        y_sign = 1.0 if y_m[-1] >= y_m[0] else -1.0
        dex *= x_sign
        dey *= y_sign
        dnx *= x_sign
        dny *= y_sign
        enorm = np.maximum(1e-9, np.hypot(dex, dey))
        nnorm = np.maximum(1e-9, np.hypot(dnx, dny))
        wind_rot = (
            (dex / enorm).astype(np.float32),
            (dey / enorm).astype(np.float32),
            (dnx / nnorm).astype(np.float32),
            (dny / nnorm).astype(np.float32),
        )
        return _SpatialReprojector(
            'projected',
            y_dim,
            x_dim,
            out_w,
            out_h,
            region,
            row_coords=row_idx.astype(np.float64),
            col_coords=col_idx.astype(np.float64),
            valid_mask=valid_mask,
            wind_rot=wind_rot,
            src_shape=(int(y_m.size), int(x_m.size)),
        )

    # 3) Fallback: 2D curvilinear lat/lon arrays (e.g. WRF XLAT/XLONG).
    lat2_name = _pick_var(available, var_overrides.get('lat'), ('xlat', 'lat', 'latitude', 'nav_lat'))
    lon2_name = _pick_var(available, var_overrides.get('lon'), ('xlong', 'xlat_u', 'lon', 'longitude', 'nav_lon'))
    if lat2_name is not None and lon2_name is not None:
        from scipy.spatial import cKDTree  # type: ignore[import-untyped]

        lat2 = ds.read_array(lat2_name)
        lon2 = ds.read_array(lon2_name)
        if lat2.ndim == 3:
            lat2 = lat2[0]
        if lon2.ndim == 3:
            lon2 = lon2[0]
        if lat2.ndim == 2 and lon2.ndim == 2:
            lon2 = ((lon2 + 180.0) % 360.0) - 180.0
            if region is None:
                region = (
                    float(np.nanmin(lon2)),
                    float(np.nanmin(lat2)),
                    float(np.nanmax(lon2)),
                    float(np.nanmax(lat2)),
                )
            west, south, east, north = region
            out_w, out_h = target_size if target_size is not None else (_even_at_least_two(lat2.shape[1]), _even_at_least_two(lat2.shape[0]))
            tgt_lons = west + (np.arange(out_w, dtype=np.float64) + 0.5) * ((east - west) / out_w)
            tgt_lats = north - (np.arange(out_h, dtype=np.float64) + 0.5) * ((north - south) / out_h)
            lon2d, lat2d = np.meshgrid(tgt_lons, tgt_lats)
            pts = np.column_stack([lon2.ravel(), lat2.ravel()])
            tree = cKDTree(pts)
            dists, idx = tree.query(np.column_stack([lon2d.ravel(), lat2d.ravel()]), workers=-1)
            step = max(
                float(np.nanmedian(np.abs(np.diff(lat2, axis=0)))),
                float(np.nanmedian(np.abs(np.diff(lon2, axis=1)))),
            )
            valid = dists.reshape((out_h, out_w)) <= max(0.05, step * 2.5)
            return _SpatialReprojector(
                'curvilinear',
                y_dim,
                x_dim,
                out_w,
                out_h,
                region,
                kdtree_idx=idx.astype(np.int64),
                valid_mask=valid,
                src_shape=(int(lat2.shape[0]), int(lat2.shape[1])),
            )

    raise KeyError(
        f'Unable to resolve rectilinear, CF-projected, or 2D curvilinear spatial grid for "{sample_var}" '
        f'(dims={sample_dims}); available variables: {available}'
    )


def _load_global_fill_for_region(
    global_fill_path: Path, region: tuple[float, float, float, float], out_w: int, out_h: int
) -> tuple[np.ndarray, np.ndarray | None]:
    """Sample a global 2:1 MZWX or PNG state map onto a regional equirectangular grid as NaN fallback."""
    if global_fill_path.suffix.lower() == '.mzwx':
        g_l0, g_l1 = decode_mzwx_v1(global_fill_path.read_bytes())
    else:
        g_l0 = np.asarray(Image.open(global_fill_path).convert('RGBA'), dtype=np.uint8)
        l1_cand = global_fill_path.with_name(f'{global_fill_path.stem}_l1{global_fill_path.suffix}')
        g_l1 = np.asarray(Image.open(l1_cand).convert('RGBA'), dtype=np.uint8) if l1_cand.is_file() else None

    west, south, east, north = region
    tgt_lons = np.deg2rad(west + (np.arange(out_w, dtype=np.float32) + 0.5) * ((east - west) / out_w))
    tgt_lats = np.deg2rad(north - (np.arange(out_h, dtype=np.float32) + 0.5) * ((north - south) / out_h))
    lon2d, lat2d = np.meshgrid(tgt_lons, tgt_lats)

    def sample_rgba(img_u8: np.ndarray) -> np.ndarray:
        out = np.empty((out_h, out_w, 4), dtype=np.float32)
        for c in range(4):
            plane = img_u8[..., c].astype(np.float32) * (1.0 / 255.0)
            out[..., c] = _bilinear_sample_equirect(plane, lon2d, lat2d)
        return out

    return sample_rgba(g_l0), (sample_rgba(g_l1) if g_l1 is not None else None)


def _parse_cf_time_dt(value: float, units: str) -> datetime | None:
    m = re.match(
        r'^(seconds?|minutes?|hours?|days?)\s+since\s+(\d{4}-\d{1,2}-\d{1,2})(?:[T\s](\d{1,2}:\d{2}(?::\d{2})?))?(?:\s*Z)?',
        units,
        flags=re.IGNORECASE,
    )
    if not m or not np.isfinite(value):
        return None
    unit = m.group(1).lower()
    date_part = m.group(2)
    time_part = m.group(3) or '00:00:00'
    if len(time_part.split(':')) == 2:
        time_part += ':00'
    base = datetime.strptime(f'{date_part} {time_part}', '%Y-%m-%d %H:%M:%S').replace(tzinfo=timezone.utc)
    if unit.startswith('second'):
        return base + timedelta(seconds=float(value))
    if unit.startswith('minute'):
        return base + timedelta(minutes=float(value))
    if unit.startswith('hour'):
        return base + timedelta(hours=float(value))
    return base + timedelta(days=float(value))


def _collect_time_axes(ds: _NetCdfDatasetAdapter, available: list[str]) -> dict[str, list[datetime | None]]:
    axes: dict[str, list[datetime | None]] = {}
    for name in available:
        dims = ds.get_dims(name)
        if len(dims) != 1:
            continue
        units = _decode_attr_str(ds.get_attrs(name).get('units', ''))
        if ' since ' in units.lower():
            vals = ds.read_array(name).ravel()
            axes[dims[0]] = [_parse_cf_time_dt(float(v), units) for v in vals]
    return axes


def _match_time_index(
    dim: str,
    primary_time_dim: str | None,
    primary_index: int,
    target_dt: datetime | None,
    time_axes: dict[str, list[datetime | None]],
) -> int:
    if dim == primary_time_dim:
        return primary_index
    axis = time_axes.get(dim)
    if not axis:
        return 0
    if target_dt is None:
        return min(primary_index, len(axis) - 1)
    best_i = 0
    best_diff = float('inf')
    for i, dt in enumerate(axis):
        if dt is None:
            continue
        diff = abs((dt - target_dt).total_seconds())
        if diff < best_diff:
            best_diff = diff
            best_i = i
    return best_i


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
    *,
    target_dt: datetime | None = None,
    time_axes: dict[str, list[datetime | None]] | None = None,
) -> np.ndarray:
    dims = ds.get_dims(var_name)
    slices: list[slice | int] = []
    kept: list[str] = []
    for d in dims:
        if time_dim is not None and d == time_dim:
            slices.append(time_index)
        elif time_axes is not None and d in time_axes:
            slices.append(_match_time_index(d, time_dim, time_index, target_dt, time_axes))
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
    *,
    auto_inscribed_region: bool = False,
    global_fill_path: Path | None = None,
) -> tuple[
    list[tuple[str, np.ndarray, np.ndarray | None, np.ndarray]],
    dict[str, Any] | None,
    tuple[float, float, float, float] | None,
]:
    """Transcode one or all time steps of a NetCDF-3/4 file (rectilinear, CF-projected, or 2D curvilinear) into RGBA8."""
    with _NetCdfDatasetAdapter(src_path) as ds:
        available = ds.variable_names()
        cl_var = _pick_var(available, var_overrides.get('cl'), ('lcc', 'cll', 'low_cloud_cover', 'low_cloud_cover_low_cloud', 'cl_cov', 'clcov'))
        cm_var = _pick_var(available, var_overrides.get('cm'), ('mcc', 'clm', 'medium_cloud_cover', 'medium_cloud_cover_middle_cloud', 'mid_cloud_cover', 'cm_cov', 'cmcov'))
        ch_var = _pick_var(available, var_overrides.get('ch'), ('hcc', 'clh', 'high_cloud_cover', 'high_cloud_cover_high_cloud', 'ch_cov', 'chcov'))
        cc_var = _pick_var(available, var_overrides.get('cc'), ('cc', 'cl', 'cloud_fraction', 'total_cloud_cover_isobaric', 'tcdc'))
        conv_var = _pick_var(available, var_overrides.get('conv'), ('conv', 'conv_index', 'convindex', 'cape', 'convective_available_potential_energy_surface'))
        refc_var = _pick_var(
            available,
            var_overrides.get('refc'),
            ('composite_reflectivity_entire_atmosphere', 'refc', 'reflectivity', 'max_reflectivity', 'dbz'),
        )
        precip_var = (
            _pick_var(
                available,
                var_overrides.get('precip'),
                (
                    'precip',
                    'precip_rate',
                    'precipitation_rate_surface',
                    'total_precipitation_surface_1_hour_accumulation',
                    'total_precipitation_surface_mixed_intervals_accumulation',
                    'tp',
                    'prate',
                ),
            )
            if include_layer1
            else None
        )
        lwp_var = (
            _pick_var(
                available,
                var_overrides.get('lwp'),
                (
                    'lwp',
                    'tclw',
                    'cwp',
                    'clwvi',
                    'cloud_water_entire_atmosphere_single_layer',
                    'vertically_integrated_liquid_water_vil_entire_atmosphere',
                    'vil',
                    'vertically_integrated_liquid',
                ),
            )
            if include_layer1
            else None
        )
        u_var = _pick_var(available, var_overrides.get('u'), ('u', 'u10', 'u850', 'u_wind', 'wind_u', 'u-component_of_wind_height_above_ground')) if include_layer1 else None
        v_var = _pick_var(available, var_overrides.get('v'), ('v', 'v10', 'v850', 'v_wind', 'wind_v', 'v-component_of_wind_height_above_ground')) if include_layer1 else None

        if cl_var is None and cm_var is None and ch_var is None and cc_var is None:
            raise KeyError(
                f'No cloud cover variables found (expected lcc/mcc/hcc or 3D cc; use --vars to map explicitly). Available: {available}'
            )

        sample_var = cl_var or cm_var or ch_var or cc_var
        assert sample_var is not None
        reproj = _build_spatial_reprojector(
            ds,
            available,
            var_overrides,
            sample_var,
            region,
            auto_inscribed_region,
            target_size,
        )
        lat_dim = reproj.y_dim
        lon_dim = reproj.x_dim
        resolved_region = reproj.region

        time_axes = _collect_time_axes(ds, available)
        sample_dims = ds.get_dims(sample_var)
        time_name = _pick_var(available, var_overrides.get('time'), ('time', 'valid_time', 'time1', 'time2', 't'))
        # Prefer the time coordinate axis actually attached to the primary cloud variable.
        for d in sample_dims:
            if d in time_axes and d in available:
                time_name = d
                break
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

        fill_l0: np.ndarray | None = None
        fill_l1: np.ndarray | None = None
        if global_fill_path is not None and resolved_region is not None:
            fill_l0, fill_l1 = _load_global_fill_for_region(global_fill_path, resolved_region, reproj.out_w, reproj.out_h)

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
        reported_extrap = False
        for idx in indices:
            t_val = float(t_vals.ravel()[idx])
            time_iso = _parse_cf_time_iso(t_val, t_units) if t_units else '1970-01-01T00:00:00Z'
            target_dt = _parse_cf_time_dt(t_val, t_units) if t_units else None
            b_cl = b_cm = b_ch = None
            if (cl_var is None or cm_var is None or ch_var is None) and cc_var is not None:
                cc_dims = ds.get_dims(cc_var)
                extra_dims = [d for d in cc_dims if d not in (lat_dim, lon_dim, time_dim)]
                if extra_dims:
                    b_cl, b_cm, b_ch = _extract_3d_cloud_bands(ds, cc_var, idx, lat_dim, lon_dim, time_dim, available)
            zeros = np.zeros(reproj.src_shape, dtype=np.float32)
            cl = (
                _normalize_fraction(
                    _extract_2d_slice(ds, cl_var, idx, lat_dim, lon_dim, time_dim, target_dt=target_dt, time_axes=time_axes),
                    ds.get_attrs(cl_var),
                )
                if cl_var
                else (b_cl if b_cl is not None else zeros)
            )
            cm = (
                _normalize_fraction(
                    _extract_2d_slice(ds, cm_var, idx, lat_dim, lon_dim, time_dim, target_dt=target_dt, time_axes=time_axes),
                    ds.get_attrs(cm_var),
                )
                if cm_var
                else (b_cm if b_cm is not None else zeros)
            )
            ch = (
                _normalize_fraction(
                    _extract_2d_slice(ds, ch_var, idx, lat_dim, lon_dim, time_dim, target_dt=target_dt, time_axes=time_axes),
                    ds.get_attrs(ch_var),
                )
                if ch_var
                else (b_ch if b_ch is not None else zeros)
            )

            refc_dbz: np.ndarray | None = None
            if refc_var is not None:
                raw_refc = _extract_2d_slice(
                    ds, refc_var, idx, lat_dim, lon_dim, time_dim, target_dt=target_dt, time_axes=time_axes
                )
                refc_dbz = np.where(np.isfinite(raw_refc), raw_refc, -30.0).astype(np.float32)

            if conv_var is not None:
                raw_conv = _extract_2d_slice(
                    ds, conv_var, idx, lat_dim, lon_dim, time_dim, target_dt=target_dt, time_axes=time_axes
                )
                conv_attrs = ds.get_attrs(conv_var)
                conv_units = _decode_attr_str(conv_attrs.get('units', '')).lower()
                if 'cape' in conv_var.lower() or 'j kg' in conv_units or 'j/kg' in conv_units:
                    clean_cape = np.where(np.isfinite(raw_conv), np.maximum(0.0, raw_conv), 0.0)
                    conv = np.clip(np.log1p(clean_cape / 120.0) / np.log1p(3000.0 / 120.0), 0.0, 1.0).astype(np.float32)
                else:
                    conv = _normalize_fraction(raw_conv, conv_attrs, fill_value=0.25)
            else:
                conv = np.clip(0.22 + 0.52 * cl * ch + 0.20 * cm, 0.0, 1.0).astype(np.float32)

            # High-resolution radar reflectivity cores identify active frontal/squall convection even in low-CAPE winter storms.
            if refc_dbz is not None:
                radar_conv = smoothstep(26.0, 50.0, refc_dbz) * 0.92
                conv = np.maximum(conv, radar_conv).astype(np.float32)

            cl_g = np.clip(reproj.sample(cl, fill_l0[..., 0] if fill_l0 is not None else None), 0.0, 1.0)
            if not reported_extrap and reproj.kind != 'rectilinear':
                print(
                    f'Reprojected {reproj.kind} grid {reproj.src_shape[1]}x{reproj.src_shape[0]} -> '
                    f'{reproj.out_w}x{reproj.out_h} region={resolved_region} '
                    f'(out-of-domain fill: {reproj.last_extrap_frac * 100.0:.2f}%)'
                )
                reported_extrap = True
            cm_g = np.clip(reproj.sample(cm, fill_l0[..., 1] if fill_l0 is not None else None), 0.0, 1.0)
            ch_g = np.clip(reproj.sample(ch, fill_l0[..., 2] if fill_l0 is not None else None), 0.0, 1.0)
            cv_g = np.clip(reproj.sample(conv, fill_l0[..., 3] if fill_l0 is not None else None), 0.0, 1.0)
            l0_u8 = np.clip(_round_half_up_u8(np.stack([cl_g, cm_g, ch_g, cv_g], axis=-1) * 255.0), 0, 255)

            l1_u8: np.ndarray | None = None
            if include_layer1:
                pr_fill = (
                    (np.expm1(fill_l1[..., 0] * np.log1p(max(1e-3, precip_max_mm_hr))) if fill_l1 is not None else None)
                )
                pr = np.zeros_like(cl_g)
                if precip_var is not None:
                    raw_pr = np.nan_to_num(
                        _extract_2d_slice(
                            ds, precip_var, idx, lat_dim, lon_dim, time_dim, target_dt=target_dt, time_axes=time_axes
                        ),
                        nan=0.0,
                        posinf=precip_max_mm_hr,
                        neginf=0.0,
                    )
                    pr_units = _decode_attr_str(ds.get_attrs(precip_var).get('units', '')).lower().replace(' ', '')
                    if ('s-1' in pr_units or '/s' in pr_units) and ('kg' in pr_units or 'mm' in pr_units):
                        raw_pr = raw_pr * 3600.0
                    elif pr_units in ('m', 'meter', 'meters', 'metre', 'metres'):
                        raw_pr = raw_pr * 1000.0
                    pr_g = np.maximum(0.0, reproj.sample(raw_pr, pr_fill))
                    pr = np.clip(np.log1p(pr_g) / np.log1p(max(1e-3, precip_max_mm_hr)), 0.0, 1.0)
                elif refc_dbz is not None:
                    # Marshall-Palmer Z-R fallback: Z = 200 * R^1.6 => R = (10^(dBZ/10) / 200)^(1/1.6) [mm/hr].
                    z_lin = np.where(refc_dbz >= 5.0, np.power(10.0, np.clip(refc_dbz, -10.0, 75.0) * 0.1), 0.0)
                    raw_pr = np.where(z_lin > 0.0, np.power(z_lin / 200.0, 1.0 / 1.6), 0.0).astype(np.float32)
                    pr_g = np.clip(reproj.sample(raw_pr, pr_fill), 0.0, precip_max_mm_hr)
                    pr = np.clip(np.log1p(pr_g) / np.log1p(max(1e-3, precip_max_mm_hr)), 0.0, 1.0)

                lw_fill = (
                    ((fill_l1[..., 1] ** 2) * max(1e-4, lwp_max_kg_m2)) if fill_l1 is not None else None
                )
                lw = np.zeros_like(cl_g)
                if lwp_var is not None:
                    raw_lw = np.nan_to_num(
                        _extract_2d_slice(
                            ds, lwp_var, idx, lat_dim, lon_dim, time_dim, target_dt=target_dt, time_axes=time_axes
                        ),
                        nan=0.0,
                        posinf=lwp_max_kg_m2,
                        neginf=0.0,
                    )
                    lw_g = np.maximum(0.0, reproj.sample(raw_lw, lw_fill))
                    lw = np.clip(np.sqrt(lw_g / max(1e-4, lwp_max_kg_m2)), 0.0, 1.0)

                u_fill = (
                    ((fill_l1[..., 2] - 0.5) * (2.0 * max(1e-3, wind_abs_max_mps))) if fill_l1 is not None else None
                )
                v_fill = (
                    ((fill_l1[..., 3] - 0.5) * (2.0 * max(1e-3, wind_abs_max_mps))) if fill_l1 is not None else None
                )
                wu = np.full_like(cl_g, 0.5)
                wv = np.full_like(cl_g, 0.5)
                if u_var is not None or v_var is not None:
                    raw_u = (
                        np.nan_to_num(
                            _extract_2d_slice(
                                ds, u_var, idx, lat_dim, lon_dim, time_dim, target_dt=target_dt, time_axes=time_axes
                            ),
                            nan=0.0,
                            posinf=wind_abs_max_mps,
                            neginf=-wind_abs_max_mps,
                        )
                        if u_var is not None
                        else zeros
                    )
                    raw_v = (
                        np.nan_to_num(
                            _extract_2d_slice(
                                ds, v_var, idx, lat_dim, lon_dim, time_dim, target_dt=target_dt, time_axes=time_axes
                            ),
                            nan=0.0,
                            posinf=wind_abs_max_mps,
                            neginf=-wind_abs_max_mps,
                        )
                        if v_var is not None
                        else zeros
                    )
                    u_g = reproj.sample(raw_u, u_fill)
                    v_g = reproj.sample(raw_v, v_fill)
                    if reproj.kind == 'projected':
                        u_std = _decode_attr_str(ds.get_attrs(u_var).get('standard_name', '')).lower() if u_var else ''
                        if 'eastward' not in u_std:
                            u_g, v_g = reproj.rotate_wind_to_earth(u_g, v_g)
                    wu = np.clip(u_g / (2.0 * max(1e-3, wind_abs_max_mps)) + 0.5, 0.0, 1.0)
                    wv = np.clip(v_g / (2.0 * max(1e-3, wind_abs_max_mps)) + 0.5, 0.0, 1.0)
                l1_u8 = np.clip(_round_half_up_u8(np.stack([pr, lw, wu, wv], axis=-1) * 255.0), 0, 255)

            recon = (1.0 - (1.0 - cl_g) * (1.0 - cm_g * 0.80) * (1.0 - ch_g * 0.66)).astype(np.float32)
            frames.append((time_iso, l0_u8, l1_u8, recon))
        return frames, layer1_scale, resolved_region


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


def _manifest_needs_v2(frames: list[dict[str, Any]]) -> bool:
    for f in frames:
        if 'package' in f or 'deltaBase' in f or 'resolutionKm' in f:
            return True
        for r in f.get('regions', ()):
            if 'package' in r or 'deltaBase' in r or 'resolutionKm' in r:
                return True
    return False


def write_manifest(
    manifest_path: Path,
    source_kind: str,
    source_label: str,
    seed: int | None,
    width: int,
    height: int,
    layer1_scale: dict[str, Any] | None,
    frames: list[dict[str, Any]],
    schema_version: str | None = None,
) -> str:
    resolved_schema = schema_version or (SCHEMA_VERSION_V2 if _manifest_needs_v2(frames) else SCHEMA_VERSION)
    payload = {
        'schema': resolved_schema,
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
    return resolved_schema


def _attach_region_to_manifest(manifest_path: Path, frame_index: int, region_entry: dict[str, Any]) -> None:
    data = json.loads(manifest_path.read_text(encoding='utf-8'))
    if data.get('schema') not in (SCHEMA_VERSION, SCHEMA_VERSION_V2):
        raise ValueError(f'Expected manifest schema {SCHEMA_VERSION} or {SCHEMA_VERSION_V2}, got {data.get("schema")}.')
    frames = data.get('frames', [])
    if frame_index < 0 or frame_index >= len(frames):
        raise IndexError(f'Frame index {frame_index} out of range for manifest with {len(frames)} frame(s).')
    regions = list(frames[frame_index].get('regions', []))
    regions = [r for r in regions if r.get('id') != region_entry['id']]
    regions.append(region_entry)
    regions.sort(key=lambda r: float(r.get('priority', 0)))
    frames[frame_index]['regions'] = regions
    if _manifest_needs_v2(frames):
        data['schema'] = SCHEMA_VERSION_V2
    manifest_path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')


def _save_rgba_image(arr_u8: np.ndarray, out_file: Path, fmt: str) -> None:
    if fmt == 'webp':
        Image.fromarray(arr_u8, mode='RGBA').save(out_file, format='WEBP', lossless=True, quality=100, method=6, exact=True)
    else:
        Image.fromarray(arr_u8, mode='RGBA').save(out_file, format='PNG', compress_level=4)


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
        description='Generate MapZeta stratified weather states (PNG / lossless WebP / compact MZWX v1) + manifest.json.'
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
    parser.add_argument('--no-manifest', action='store_true', help='Skip emitting globalWeatherState manifest.json.')
    parser.add_argument('--format', choices=['png', 'webp', 'mzwx'], default='png', help='Output raster container format.')
    parser.add_argument('--quant', choices=['lossless', 'balanced', 'compact'], default='balanced', help='MZWX per-channel bit-depth preset.')
    parser.add_argument('--predictor', choices=['auto', 'none', 'sub', 'avg', 'paeth'], default='auto', help='MZWX 2D spatial predictor.')
    parser.add_argument('--delta-gop', type=int, default=1, help='MZWX keyframe interval (e.g. 4 encodes frames 1..3 as P-frame deltas).')
    parser.add_argument('--resolution-km', type=float, default=None, help='Optional nominal grid spacing metadata in km.')
    parser.add_argument('--preview', type=Path, default=None, help='Optional 2x2 diagnostic RGB overview PNG.')
    parser.add_argument('--preview-grid', type=str, default=None, help='Optional fast-boot preview size, e.g. 512x256.')
    parser.add_argument('--grid', type=str, default=None, help='Optional explicit output size WxH (procedural default 4096x2048; nc defaults to native).')
    parser.add_argument('--source-label', type=str, default=None)
    parser.add_argument('--time-iso', type=str, default='2026-06-21T12:00:00Z')
    parser.add_argument('--time-index', type=int, default=0)
    parser.add_argument('--all-times', action='store_true')
    parser.add_argument('--vars', type=str, default=None, help='Comma-separated NetCDF variable mapping, e.g. cl=lcc,cm=mcc,ch=hcc,conv=cape.')
    parser.add_argument('--layer1', action='store_true', help='Also emit Layer 1 hydrological/wind channels in --mode nc.')
    parser.add_argument('--precip-max-mm-hr', type=float, default=64.0)
    parser.add_argument('--lwp-max-kg-m2', type=float, default=2.5)
    parser.add_argument('--wind-abs-max-mps', type=float, default=60.0)
    parser.add_argument('--region', type=float, nargs=4, metavar=('WEST', 'SOUTH', 'EAST', 'NORTH'), default=None)
    parser.add_argument('--auto-inscribed-region', action='store_true', help='Auto-compute largest 100%-valid inscribed lat/lon box for projected NetCDF domains.')
    parser.add_argument('--global-fill', type=Path, default=None, help='Optional global 2:1 MZWX/PNG file used to fill out-of-domain corners of projected regions.')
    parser.add_argument('--region-id', type=str, default='regional-nest')
    parser.add_argument('--feather-deg', type=float, default=1.2)
    parser.add_argument('--priority', type=int, default=10)
    parser.add_argument('--attach-manifest', type=Path, default=None, help='Attach --region entry into an existing global manifest.json.')
    parser.add_argument('--attach-frame-index', type=int, default=0)
    args = parser.parse_args()

    ext = '.mzwx' if args.format == 'mzwx' else ('.webp' if args.format == 'webp' else '.png')
    out_path = args.output or (
        Path(f'.tmp/.assets/unifiedCloudLab/global_weather_state_nasa_4k{ext}')
        if args.mode == 'nasa'
        else Path(f'.tmp/.assets/unifiedCloudLab/global_weather_state_proc_4k{ext}')
        if args.mode == 'procedural'
        else Path(f'.tmp/.assets/unifiedCloudLab/global_weather_state_nc{ext}')
    )
    manifest_path = args.manifest or out_path.with_suffix('.manifest.json')
    target_size = _parse_grid(args.grid)
    preview_grid = _parse_grid(args.preview_grid)
    quant_bits = MZWX_QUANT_PRESETS[args.quant]
    delta_gop = max(1, int(args.delta_gop))
    t0 = time.perf_counter()

    def save_preview_rgba(rgba_u8: np.ndarray, base_file: Path, ref_dir: Path) -> str | None:
        if preview_grid is None:
            return None
        pw, ph = preview_grid
        p_path = base_file.with_name(f'{base_file.stem}_preview{ext}')
        resized = np.asarray(
            Image.fromarray(rgba_u8, mode='RGBA').resize((pw, ph), Image.Resampling.BOX),
            dtype=np.uint8,
        )
        if args.format == 'mzwx':
            p_bytes, _ = encode_mzwx_v1(resized, None, quant_bits=quant_bits, predictor=args.predictor, deflate=True)
            p_path.write_bytes(p_bytes)
        else:
            _save_rgba_image(resized, p_path, args.format)
        return _relative_ref(p_path, ref_dir)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    written_files: list[Path] = []
    written_schema = SCHEMA_VERSION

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
        if args.format == 'mzwx':
            pkg_bytes, _ = encode_mzwx_v1(rgba_u8, None, quant_bits=quant_bits, predictor=args.predictor, deflate=True)
            out_path.write_bytes(pkg_bytes)
        else:
            _save_rgba_image(rgba_u8, out_path, args.format)
        written_files.append(out_path)
        if args.preview is not None:
            write_preview(sat, rgba_u8, args.preview, title_src)
        preview_ref = save_preview_rgba(rgba_u8, out_path, manifest_path.parent)
        frame_entry: dict[str, Any] = {'timeIso': args.time_iso}
        if args.format == 'mzwx':
            frame_entry['package'] = _relative_ref(out_path, manifest_path.parent)
        else:
            frame_entry['layer0'] = _relative_ref(out_path, manifest_path.parent)
        if preview_ref is not None:
            frame_entry['preview'] = preview_ref
        if args.resolution_km is not None:
            frame_entry['resolutionKm'] = float(args.resolution_km)
        if not args.no_manifest:
            written_schema = write_manifest(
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
        frames_data, layer1_scale, resolved_region = convert_netcdf_frames(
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
            auto_inscribed_region=args.auto_inscribed_region,
            global_fill_path=args.global_fill,
        )
        manifest_frames: list[dict[str, Any]] = []
        multi = len(frames_data) > 1
        sat = frames_data[0][3]
        last_u8 = frames_data[0][1]
        ref_dir = (args.attach_manifest or manifest_path).parent
        keyframe_state: dict[str, Any] | None = None
        keyframe_idx: int | None = None

        for i, (time_iso, l0_u8, l1_u8, recon) in enumerate(frames_data):
            frame_file = out_path.with_name(f'{out_path.stem}_t{i:04d}{out_path.suffix}') if multi else out_path
            delta_base_idx: int | None = None
            l1_ref: str | None = None
            if args.format == 'mzwx':
                use_delta = delta_gop > 1 and (i % delta_gop) != 0 and keyframe_state is not None
                pkg_bytes, enc_state = encode_mzwx_v1(
                    l0_u8,
                    l1_u8,
                    quant_bits=quant_bits,
                    predictor=args.predictor,
                    deflate=True,
                    delta_base=keyframe_state if use_delta else None,
                )
                frame_file.write_bytes(pkg_bytes)
                written_files.append(frame_file)
                abs_frame_idx = (args.attach_frame_index + i) if args.attach_manifest is not None else i
                if not use_delta:
                    keyframe_state = enc_state
                    keyframe_idx = abs_frame_idx
                else:
                    delta_base_idx = keyframe_idx
            else:
                _save_rgba_image(l0_u8, frame_file, args.format)
                written_files.append(frame_file)
                if l1_u8 is not None:
                    l1_file = frame_file.with_name(f'{frame_file.stem}_l1{frame_file.suffix}')
                    _save_rgba_image(l1_u8, l1_file, args.format)
                    written_files.append(l1_file)
                    l1_ref = _relative_ref(l1_file, ref_dir)

            if resolved_region is not None:
                reg_entry: dict[str, Any] = {
                    'id': args.region_id,
                    'boundsDeg': list(resolved_region),
                    'featherDeg': float(args.feather_deg),
                    'priority': int(args.priority),
                    'width': int(l0_u8.shape[1]),
                    'height': int(l0_u8.shape[0]),
                }
                if args.format == 'mzwx':
                    reg_entry['package'] = _relative_ref(frame_file, ref_dir)
                    if delta_base_idx is not None:
                        reg_entry['deltaBase'] = delta_base_idx
                else:
                    reg_entry['layer0'] = _relative_ref(frame_file, ref_dir)
                    if l1_ref is not None:
                        reg_entry['layer1'] = l1_ref
                if args.resolution_km is not None:
                    reg_entry['resolutionKm'] = float(args.resolution_km)
                if args.attach_manifest is not None:
                    _attach_region_to_manifest(args.attach_manifest, args.attach_frame_index + i, reg_entry)
                else:
                    manifest_frames.append({'timeIso': time_iso, 'regions': [reg_entry]})
            else:
                preview_ref = save_preview_rgba(l0_u8, frame_file, manifest_path.parent)
                f_entry: dict[str, Any] = {'timeIso': time_iso}
                if args.format == 'mzwx':
                    f_entry['package'] = _relative_ref(frame_file, manifest_path.parent)
                    if delta_base_idx is not None:
                        f_entry['deltaBase'] = delta_base_idx
                else:
                    f_entry['layer0'] = _relative_ref(frame_file, manifest_path.parent)
                    if l1_ref is not None:
                        f_entry['layer1'] = l1_ref
                if preview_ref is not None:
                    f_entry['preview'] = preview_ref
                if args.resolution_km is not None:
                    f_entry['resolutionKm'] = float(args.resolution_km)
                manifest_frames.append(f_entry)
            sat = recon
            last_u8 = l0_u8
        if args.preview is not None:
            write_preview(sat, last_u8, args.preview, f'Source: NetCDF {args.input.name}')
        if not args.no_manifest and args.attach_manifest is None:
            written_schema = write_manifest(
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
    total_bytes = sum(p.stat().st_size for p in written_files if p.exists())
    size_mb = total_bytes / (1024.0 * 1024.0)
    print(
        f'Wrote {len(written_files)} file(s) [{args.format}] ({last_u8.shape[1]}x{last_u8.shape[0]} RGBA8, '
        f'{size_mb:.2f} MB total) in {elapsed:.2f}s'
    )
    if not args.no_manifest and args.attach_manifest is None:
        print(f'Wrote manifest {manifest_path} ({written_schema})')
    elif args.attach_manifest is not None:
        print(f'Attached region "{args.region_id}" to {args.attach_manifest}')
    for i, name in enumerate(['CL(R)', 'CM(G)', 'CH(B)', 'CONV(A)']):
        ch = f[..., i]
        print(f'  {name:8s}: mean={ch.mean():.3f} p50={np.percentile(ch,50):.3f} p90={np.percentile(ch,90):.3f} p99={np.percentile(ch,99):.3f}')
    print(f'  SAT orig: mean={sat.mean():.3f} | recon mean={recon.mean():.3f} | mae={np.abs(sat - recon).mean():.3f}')


if __name__ == '__main__':
    main()
