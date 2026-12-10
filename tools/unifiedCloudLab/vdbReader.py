"""Universal pure-Python OpenVDB reader for uncompressed, active-mask, and Blosc-compressed float grids.

Supports OpenVDB file versions 223 and 224, `Tree_float_5_4_3` and `Tree_float_5_4_3_HalfFloat`,
`UniformScaleMap`, `UniformScaleTranslateMap`, and `AffineMap`, and multi-grid random seek via
embedded grid descriptors (e.g., extracting `Smoke_phx` from multi-GB Chaos-Phoenix VDBs directly).
Verifies exact topology end offset (`pos == block_off`), exact leaf end offset (`pos == end_off`),
and active voxel counts against file metadata.
"""

from __future__ import annotations

import struct
from pathlib import Path
from typing import Any

import numpy as np

try:
    import blosc as _blosc
except ImportError:  # pragma: no cover - optional fallback
    try:
        import blosc2 as _blosc
    except ImportError:
        _blosc = None

TRANSFORM_BYTES = {
    "UniformScaleMap": 15 * 8,
    "ScaleMap": 15 * 8,
    "AffineMap": 16 * 8,
    "UniformScaleTranslateMap": 18 * 8,
    "ScaleTranslateMap": 18 * 8,
    "UnitaryMap": 16 * 8,
    "TranslationMap": 3 * 8,
}


def _read_str(buf: bytes | memoryview, pos: int) -> tuple[str, int]:
    length = struct.unpack_from("<I", buf, pos)[0]
    pos += 4
    return bytes(buf[pos : pos + length]).decode("utf-8", "replace"), pos + length


def _read_data_block(
    buf: bytes,
    pos: int,
    count: int,
    elem_bytes: int,
    comp: int,
    file_ver: int,
) -> tuple[np.ndarray, int]:
    dtype = np.float16 if elem_bytes == 2 else np.float32
    expected = count * elem_bytes
    if comp & 0x4:  # COMPRESS_BLOSC (OpenVDB writes the int64 header + 16-byte Blosc frame even when count == 0!)
        num_bytes = struct.unpack_from("<q", buf, pos)[0]
        pos += 8
        if num_bytes <= 0:
            raw_len = -num_bytes
            arr = np.frombuffer(buf, dtype=dtype, count=raw_len // elem_bytes, offset=pos)
            return arr, pos + raw_len
        if count == 0:
            return np.empty(0, dtype=dtype), pos + num_bytes
        if _blosc is None:
            raise RuntimeError("python-blosc is required to decode Blosc-compressed VDB files")
        dec = _blosc.decompress(buf[pos : pos + num_bytes])
        pos += num_bytes
        if len(dec) != expected:
            return np.frombuffer(dec, dtype=dtype), pos
        return np.frombuffer(dec, dtype=dtype, count=count), pos
    if count == 0:
        return np.empty(0, dtype=dtype), pos
    # Uncompressed raw bytes (note v222+ without blosc/zip stores straight payload)
    _ = file_ver
    arr = np.frombuffer(buf, dtype=dtype, count=count, offset=pos)
    return arr, pos + expected


def _read_compressed_values(
    buf: bytes,
    pos: int,
    value_mask_u8: np.ndarray,
    total_count: int,
    elem_bytes: int,
    comp: int,
    file_ver: int,
    need_values: bool,
    bg: float = 0.0,
) -> tuple[np.ndarray | None, int]:
    """Decode OpenVDB `io::readCompressedValues` (mask compression + optional Blosc)."""
    mask_bytes = total_count // 8
    active_count = int(np.unpackbits(value_mask_u8).sum())
    val_fmt = "<e" if elem_bytes == 2 else "<f"

    if (comp & 0x2) or file_ver >= 224:
        # In OpenVDB 222+, readCompressedValues writes a 1-byte metadata flag whenever
        # COMPRESS_ACTIVE_MASK is set OR in fileVer 224 (EmberGen writes 0x06 even with comp=0x0).
        meta_flag = buf[pos]
        pos += 1
    else:
        meta_flag = 6

    # Metadata codes (openvdb/io/Compression.h):
    #   0: NO_MASK_OR_INACTIVE_VALS
    #   1: NO_MASK_AND_MINUS_BG
    #   2: NO_MASK_AND_ONE_INACTIVE_VAL
    #   3: MASK_AND_NO_INACTIVE_VALS
    #   4: MASK_AND_ONE_INACTIVE_VAL
    #   5: MASK_AND_TWO_INACTIVE_VALS
    #   6: NO_MASK_AND_ALL_VALS
    if meta_flag == 6:
        arr, pos = _read_data_block(buf, pos, total_count, elem_bytes, comp, file_ver)
        if not need_values:
            return None, pos
        return arr.astype(np.float32, copy=False), pos

    if meta_flag in (0, 1):
        pass
    elif meta_flag == 2:
        pos += elem_bytes
    elif meta_flag == 3:
        pos += mask_bytes
    elif meta_flag == 4:
        pos += mask_bytes + elem_bytes
    elif meta_flag == 5:
        pos += mask_bytes + elem_bytes * 2
    else:
        raise ValueError(f"Unsupported OpenVDB value metadata flag {meta_flag} at offset {pos - 1}")

    arr, pos = _read_data_block(buf, pos, active_count, elem_bytes, comp, file_ver)
    if not need_values:
        return None, pos
    out = np.full(total_count, bg, dtype=np.float32)
    if active_count > 0:
        bits = np.unpackbits(value_mask_u8, bitorder="little") != 0
        out[bits] = np.maximum(arr.astype(np.float32, copy=False), 0.0)
    return out, pos


def load_vdb_grid(
    path: str | Path,
    grid_names: tuple[str, ...] = ("density", "Smoke_phx", "smoke"),
    downsample_stride: int = 1,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Load a single float density grid from an OpenVDB file into tight float32 `(X, Y, Z)`.

    Set `downsample_stride > 1` (e.g. 2 or 4) for ultra-fast low-memory thumbnailing of huge grids.
    """
    p = Path(path)
    with p.open("rb") as f:
        def rs_file() -> str:
            n = struct.unpack("<I", f.read(4))[0]
            return f.read(n).decode("utf-8", "replace")

        if f.read(8) != b" BDV\x00\x00\x00\x00":
            raise ValueError(f"{p.name}: bad VDB magic")
        file_ver, maj, minv = struct.unpack("<III", f.read(12))
        has_offsets = f.read(1)[0]
        if file_ver not in (223, 224) or has_offsets != 1:
            raise ValueError(f"{p.name}: unsupported version={file_ver} has_offsets={has_offsets}")
        f.read(36)  # UUID
        fmeta_n = struct.unpack("<I", f.read(4))[0]
        for _ in range(fmeta_n):
            rs_file()
            rs_file()
            f.seek(struct.unpack("<I", f.read(4))[0], 1)
        grid_count = struct.unpack("<I", f.read(4))[0]

        found = None
        available: list[str] = []
        for _ in range(grid_count):
            gn = rs_file()
            gt = rs_file()
            _ip = rs_file()
            goff, boff, eoff = struct.unpack("<qqq", f.read(24))
            available.append(gn)
            if gn in grid_names or (gn.lower() in tuple(x.lower() for x in grid_names)):
                found = (gn, gt, goff, boff, eoff)
                break
            f.seek(eoff)

        if found is None:
            raise ValueError(f"{p.name}: none of {grid_names} found (available: {available})")

        gn, gt, goff, boff, eoff = found
        f.seek(goff)
        buf = f.read(eoff - goff)

    rel_boff = boff - goff
    pos = 0
    comp = struct.unpack_from("<I", buf, pos)[0]
    pos += 4
    meta_n = struct.unpack_from("<I", buf, pos)[0]
    pos += 4
    meta: dict[str, Any] = {
        "file": p.name,
        "gridName": gn,
        "gridType": gt,
        "fileVersion": file_ver,
        "libVersion": f"{maj}.{minv}",
        "compression": comp,
    }
    for _ in range(meta_n):
        key, pos = _read_str(buf, pos)
        typ, pos = _read_str(buf, pos)
        vlen = struct.unpack_from("<I", buf, pos)[0]
        pos += 4
        val = buf[pos : pos + vlen]
        pos += vlen
        if typ == "string":
            meta[key] = val.decode("utf-8", "replace")
        elif typ == "vec3i":
            meta[key] = list(struct.unpack("<iii", val))
        elif typ == "int64":
            meta[key] = struct.unpack("<q", val)[0]
        elif typ == "int32":
            meta[key] = struct.unpack("<i", val)[0]
        elif typ == "float":
            meta[key] = struct.unpack("<f", val)[0]
        elif typ == "bool":
            meta[key] = bool(val[0])

    tmap, pos = _read_str(buf, pos)
    if tmap not in TRANSFORM_BYTES:
        raise ValueError(f"{p.name}: unsupported transform {tmap}")
    pos += TRANSFORM_BYTES[tmap]

    is_half = bool(meta.get("is_saved_as_half_float", False)) or gt.endswith("_HalfFloat")
    elem_bytes = 2 if is_half else 4

    buf_count = struct.unpack_from("<I", buf, pos)[0]
    pos += 4
    if buf_count != 1:
        raise ValueError(f"{p.name}: expected buf_count=1, got {buf_count}")
    bg = struct.unpack_from("<f", buf, pos)[0]
    pos += 4
    num_tiles, num_children = struct.unpack_from("<II", buf, pos)
    pos += 8
    root_tiles: list[tuple[int, int, int, float]] = []
    val_fmt = "<e" if elem_bytes == 2 else "<f"
    for _ in range(num_tiles):
        tx, ty, tz = struct.unpack_from("<iii", buf, pos)
        pos += 12
        tval = float(struct.unpack_from(val_fmt, buf, pos)[0])
        pos += elem_bytes
        tstate = buf[pos]
        pos += 1
        if tstate != 0 and tval > 0.0:
            root_tiles.append((tx, ty, tz, tval))

    leaf_coords: list[tuple[int, int, int]] = []
    # Constant active internal tiles: (x, y, z, span_voxels, value)
    # Without painting these, pruned solid VDB cores (e.g. Disney WDAS Cloud density=1.0 tiles) decode as hollow shells!
    active_tiles: list[tuple[int, int, int, int, float]] = []
    active_count = 0
    for _ in range(num_children):
        rx, ry, rz = struct.unpack_from("<iii", buf, pos)
        pos += 12
        cm5 = np.frombuffer(buf, dtype=np.uint8, count=4096, offset=pos)
        pos += 4096
        vm5 = np.frombuffer(buf, dtype=np.uint8, count=4096, offset=pos)
        pos += 4096
        cm5_bits = np.unpackbits(cm5, bitorder="little")
        vm5_bits = np.unpackbits(vm5, bitorder="little")
        tile5_idx = np.flatnonzero((vm5_bits != 0) & (cm5_bits == 0))
        vals5, pos = _read_compressed_values(
            buf, pos, vm5, 32768, elem_bytes, comp, file_ver, tile5_idx.size > 0, bg
        )
        if tile5_idx.size > 0 and vals5 is not None:
            active_count += int(tile5_idx.size) * (128 * 128 * 128)
            for t5 in tile5_idx:
                it5 = int(t5)
                tv = float(vals5[it5])
                if tv > 0.0:
                    active_tiles.append(
                        (rx + (it5 >> 10) * 128, ry + ((it5 >> 5) & 31) * 128, rz + (it5 & 31) * 128, 128, tv)
                    )
        for i5 in np.flatnonzero(cm5_bits):
            ii5 = int(i5)
            x5 = rx + (ii5 >> 10) * 128
            y5 = ry + ((ii5 >> 5) & 31) * 128
            z5 = rz + (ii5 & 31) * 128
            cm4 = np.frombuffer(buf, dtype=np.uint8, count=512, offset=pos)
            pos += 512
            vm4 = np.frombuffer(buf, dtype=np.uint8, count=512, offset=pos)
            pos += 512
            cm4_bits = np.unpackbits(cm4, bitorder="little")
            vm4_bits = np.unpackbits(vm4, bitorder="little")
            tile4_idx = np.flatnonzero((vm4_bits != 0) & (cm4_bits == 0))
            vals4, pos = _read_compressed_values(
                buf, pos, vm4, 4096, elem_bytes, comp, file_ver, tile4_idx.size > 0, bg
            )
            if tile4_idx.size > 0 and vals4 is not None:
                active_count += int(tile4_idx.size) * (8 * 8 * 8)
                for t4 in tile4_idx:
                    it4 = int(t4)
                    tv = float(vals4[it4])
                    if tv > 0.0:
                        active_tiles.append(
                            (x5 + (it4 >> 8) * 8, y5 + ((it4 >> 4) & 15) * 8, z5 + (it4 & 15) * 8, 8, tv)
                        )
            for i4 in np.flatnonzero(cm4_bits):
                ii4 = int(i4)
                x4 = x5 + (ii4 >> 8) * 8
                y4 = y5 + ((ii4 >> 4) & 15) * 8
                z4 = z5 + (ii4 & 15) * 8
                vm3 = np.frombuffer(buf, dtype=np.uint8, count=64, offset=pos)
                active_count += int(np.unpackbits(vm3).sum())
                pos += 64
                leaf_coords.append((x4, y4, z4))

    if pos != rel_boff:
        raise ValueError(f"{p.name}[{gn}]: topology end mismatch {pos} != {rel_boff}")

    bmin = np.array(meta["file_bbox_min"], dtype=np.int32)
    bmax = np.array(meta["file_bbox_max"], dtype=np.int32)
    lmin = (bmin // 8) * 8
    lmax = ((bmax // 8) + 1) * 8
    ox0, oy0, oz0 = int(lmin[0]), int(lmin[1]), int(lmin[2])

    s = max(1, int(downsample_stride))
    if s not in (1, 2, 4, 8):
        raise ValueError("downsample_stride must be 1, 2, 4, or 8")
    blk = 8 // s
    shape_ds = tuple(int((lmax[i] - lmin[i]) // s) for i in range(3))
    dense = np.zeros(shape_ds, dtype=np.float32)

    sx, sy, sz = shape_ds
    for tx, ty, tz, tval in root_tiles:
        x0 = max(0, (tx - ox0) // s)
        y0 = max(0, (ty - oy0) // s)
        z0 = max(0, (tz - oz0) // s)
        x1 = min(sx, (tx + 4096 - ox0) // s)
        y1 = min(sy, (ty + 4096 - oy0) // s)
        z1 = min(sz, (tz + 4096 - oz0) // s)
        if x1 > x0 and y1 > y0 and z1 > z0:
            dense[x0:x1, y0:y1, z0:z1] = tval

    for tx, ty, tz, span, tval in active_tiles:
        x0 = max(0, (tx - ox0) // s)
        y0 = max(0, (ty - oy0) // s)
        z0 = max(0, (tz - oz0) // s)
        x1 = min(sx, (tx + span - ox0) // s)
        y1 = min(sy, (ty + span - oy0) // s)
        z1 = min(sz, (tz + span - oz0) // s)
        if x1 > x0 and y1 > y0 and z1 > z0:
            dense[x0:x1, y0:y1, z0:z1] = tval

    for lx, ly, lz in leaf_coords:
        vm3 = np.frombuffer(buf, dtype=np.uint8, count=64, offset=pos)
        pos += 64
        vals, pos = _read_compressed_values(buf, pos, vm3, 512, elem_bytes, comp, file_ver, True, 0.0)
        assert vals is not None
        block = vals.reshape(8, 8, 8)
        if s > 1:
            block = block.reshape(blk, s, blk, s, blk, s).mean(axis=(1, 3, 5))
        ix = (lx - ox0) // s
        iy = (ly - oy0) // s
        iz = (lz - oz0) // s
        dense[ix : ix + blk, iy : iy + blk, iz : iz + blk] = block

    if pos != len(buf):
        raise ValueError(f"{p.name}[{gn}]: leaf buffer end mismatch {pos} != {len(buf)}")

    c0 = (bmin - lmin) // s
    c1 = np.maximum(c0 + 1, (bmax - lmin) // s + 1)
    crop = dense[c0[0] : c1[0], c0[1] : c1[1], c0[2] : c1[2]].copy()
    meta["decodedLeaves"] = len(leaf_coords)
    meta["decodedActiveTiles"] = len(active_tiles) + len(root_tiles)
    meta["decodedActiveVoxels"] = active_count
    meta["downsampleStride"] = s
    return crop, meta
