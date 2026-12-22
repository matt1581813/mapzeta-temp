// GPU Compute On-Demand JPEG MCU Block Decoder (4:2:0 / 4:2:2 / 4:4:4 baseline).
// Ported from `jpeg_textures` (Loeffler 8x8 IDCT + 8-bit fast Huffman LUT + workgroup stream cache).
// WebGPU 1.0 Core compliant: 3 storage buffers + 1 storage texture + 2 uniforms.

const JPEG_MIP_INFO_STRIDE: u32 = 20u;
const JPEG_HUFF_VALUES_OFFSET: u32 = 16u;
const JPEG_HUFF_KEYS_OFFSET: u32 = 272u;
const JPEG_HUFF_CODE_LENGTHS_OFFSET: u32 = 528u;
const JPEG_HUFF_FAST_LUT_OFFSET: u32 = 788u;
const JPEG_HUFF_TABLE_STRIDE: u32 = 1044u;
const JPEG_QUANT_TABLE_STRIDE: u32 = 64u;
const JPEG_INVALID_SLOT: u32 = 0xffffffffu;
const JPEG_MCU_CACHE_WORDS: u32 = 128u;
const JPEG_MCU_CACHE_BYTES: u32 = JPEG_MCU_CACHE_WORDS * 4u;

const JPEG_DEZIGZAG: array<u32, 64> = array<u32, 64>(
  0u, 1u, 8u, 16u, 9u, 2u, 3u, 10u,
  17u, 24u, 32u, 25u, 18u, 11u, 4u, 5u,
  12u, 19u, 26u, 33u, 40u, 48u, 41u, 34u,
  27u, 20u, 13u, 6u, 7u, 14u, 21u, 28u,
  35u, 42u, 49u, 56u, 57u, 50u, 43u, 36u,
  29u, 22u, 15u, 23u, 30u, 37u, 44u, 51u,
  58u, 59u, 52u, 45u, 38u, 31u, 39u, 46u,
  53u, 60u, 61u, 54u, 47u, 55u, 62u, 63u
);

const JPEG_IDCT_S: f32 = 0.3535533905932738;
const JPEG_IDCT_C2_0: f32 = 0.19134171618254492;
const JPEG_IDCT_C2_1: f32 = 0.2705980500730985;
const JPEG_IDCT_C2_2: f32 = 0.6532814824381883;
const JPEG_IDCT_O_Z5: f32 = 0.4157348061512726;
const JPEG_IDCT_O_P0: f32 = 0.10558212137415666;
const JPEG_IDCT_O_P1: f32 = 0.7258874909191394;
const JPEG_IDCT_O_P2: f32 = 1.086367401641417;
const JPEG_IDCT_O_P3: f32 = 0.5307971687970349;
const JPEG_IDCT_O_M1: f32 = -0.3181896451432085;
const JPEG_IDCT_O_M2: f32 = -0.9061274463528878;
const JPEG_IDCT_O_M3: f32 = -0.6935199226610738;
const JPEG_IDCT_O_M4: f32 = -0.13794968964147153;

struct JpegDecodeAtlasParams {
  pageSize: u32,
  slotPitch: u32,
  innerSize: u32,
  guardBand: u32,
  slotsPerRow: u32,
  slotsPerPage: u32,
  pageCount: u32,
  totalSlots: u32,
  totalKeys: u32,
  maxQueueLen: u32,
  mipInfoWordOffset: u32,
  mcuIndexWordOffset: u32,
  onlyAcWordOffset: u32,
  onlyAcWordCount: u32,
  huffmanWordOffset: u32,
  quantWordOffset: u32,
}

struct JpegBitReaderState {
  byteCursor: u32,
  byteLimit: u32,
  bitBuf: u32,
  bitCount: u32,
  useCached: bool,
}

// Binding 0: read-only packed source arena (mipInfo + mcuIndex + onlyAc + huffman + quant)
// Binding 1: decode queue [count, slotCursor, (key, mipInfoIndex)...] & keyToSlot table
// Binding 2: atomic request/decoded flags + allocator cursor
// Binding 3: output RGBA8 block-cache atlas (2d-array)
// Binding 4: atlas & arena layout uniform
@group(0) @binding(0) var<storage, read> srcArena: array<u32>;
@group(0) @binding(1) var<storage, read_write> stateBuf: array<u32>;
@group(0) @binding(2) var<storage, read_write> atomicBuf: array<atomic<u32>>;
@group(0) @binding(3) var decodedAtlas: texture_storage_2d_array<rgba8unorm, write>;
@group(0) @binding(4) var<uniform> cfg: JpegDecodeAtlasParams;

// stateBuf layout:
//   [0 .. totalKeys - 1]               : keyToSlot[key]
//   [totalKeys .. totalKeys + totalSlots - 1] : slotOwnerKey[slot]
//   [totalKeys + totalSlots .. +maxQueue*2]   : decodeQueue pairs (key, mipInfoIndex)
// atomicBuf layout:
//   [0] : queueCount
//   [1] : nextAllocSlot (ring cursor mod totalSlots)
//   [2] : totalDecodedBlocks
//   [3] : unused
//   [4 .. 4 + flagWords - 1]            : requestFlags (1 bit/key)
//   [4 + flagWords .. 4 + flagWords*2]  : decodedFlags (1 bit/key)

var<workgroup> coeffCache: array<f32, 384>;
var<workgroup> dequantCache: array<f32, 384>;
var<workgroup> spatialCache: array<f32, 384>;
var<workgroup> rgbaCache: array<vec4f, 256>;
var<workgroup> compressedCache: array<u32, JPEG_MCU_CACHE_WORDS>;
var<workgroup> wgQueueCount: u32;
var<workgroup> wgSlotIndex: u32;
var<workgroup> wgWindowBytes: u32;
var<workgroup> wgBitOffset: u32;
var<workgroup> wgSourceStartByte: u32;
var<workgroup> wgSpanX: u32;
var<workgroup> wgSpanY: u32;

fn mipField(mipIdx: u32, field: u32) -> u32 {
  return srcArena[cfg.mipInfoWordOffset + mipIdx * JPEG_MIP_INFO_STRIDE + field];
}

fn fetchAcByte(byteIndex: u32) -> u32 {
  let word = srcArena[cfg.onlyAcWordOffset + (byteIndex >> 2u)];
  return (word >> ((byteIndex & 3u) * 8u)) & 255u;
}

fn refillReader(r: ptr<function, JpegBitReaderState>) {
  while ((*r).bitCount <= 24u) {
    var bVal = 0u;
    let idx = (*r).byteCursor;
    if ((*r).useCached) {
      if (idx < (*r).byteLimit) {
        let w = compressedCache[idx >> 2u];
        bVal = (w >> ((idx & 3u) * 8u)) & 255u;
      }
    } else if (idx < (*r).byteLimit) {
      bVal = fetchAcByte(idx);
    }
    (*r).byteCursor = idx + 1u;
    (*r).bitBuf = (*r).bitBuf | (bVal << (24u - (*r).bitCount));
    (*r).bitCount = (*r).bitCount + 8u;
  }
}

fn initReader(startByte: u32, byteLimit: u32, initBitOff: u32, useCached: bool) -> JpegBitReaderState {
  var r = JpegBitReaderState(startByte, byteLimit, 0u, 0u, useCached);
  refillReader(&r);
  if (initBitOff > 0u) {
    r.bitBuf = r.bitBuf << initBitOff;
    r.bitCount = r.bitCount - initBitOff;
  }
  return r;
}

fn readBits(r: ptr<function, JpegBitReaderState>, count: u32) -> u32 {
  if (count == 0u) {
    return 0u;
  }
  if ((*r).bitCount < count) {
    refillReader(r);
  }
  let v = (*r).bitBuf >> (32u - count);
  (*r).bitBuf = (*r).bitBuf << count;
  (*r).bitCount = (*r).bitCount - count;
  if ((*r).bitCount < 16u) {
    refillReader(r);
  }
  return v;
}

fn decodeNum(sz: u32, bits: u32) -> i32 {
  if (sz == 0u) {
    return 0;
  }
  let thresh = 1u << (sz - 1u);
  if (bits >= thresh) {
    return i32(bits);
  }
  return i32(bits) - i32((1u << sz) - 1u);
}

fn decodeHuff(r: ptr<function, JpegBitReaderState>, tableBase: u32) -> u32 {
  if ((*r).bitCount < 16u) {
    refillReader(r);
  }
  let fastIdx = (*r).bitBuf >> 24u;
  let fastEntry = srcArena[tableBase + JPEG_HUFF_FAST_LUT_OFFSET + fastIdx];
  if ((fastEntry & 0x80000000u) != 0u) {
    let codeLen = (fastEntry >> 8u) & 31u;
    (*r).bitBuf = (*r).bitBuf << codeLen;
    (*r).bitCount = (*r).bitCount - codeLen;
    if ((*r).bitCount < 16u) {
      refillReader(r);
    }
    return fastEntry & 255u;
  }
  let bits16 = (*r).bitBuf;
  var off = 0u;
  for (var bLen = 1u; bLen <= 16u; bLen = bLen + 1u) {
    let code = bits16 >> (32u - bLen);
    let cnt = srcArena[tableBase + bLen - 1u];
    for (var j = 0u; j < cnt; j = j + 1u) {
      let key = srcArena[tableBase + JPEG_HUFF_KEYS_OFFSET + off + j];
      let kLen = srcArena[tableBase + JPEG_HUFF_CODE_LENGTHS_OFFSET + off + j];
      if (key == code && kLen == bLen) {
        (*r).bitBuf = (*r).bitBuf << bLen;
        (*r).bitCount = (*r).bitCount - bLen;
        if ((*r).bitCount < 16u) {
          refillReader(r);
        }
        return srcArena[tableBase + JPEG_HUFF_VALUES_OFFSET + off + j];
      }
    }
    off = off + cnt;
  }
  (*r).bitBuf = (*r).bitBuf << 16u;
  (*r).bitCount = (*r).bitCount - 16u;
  refillReader(r);
  return 0u;
}

fn decodeAcBlock(r: ptr<function, JpegBitReaderState>, tableBase: u32, coeffBase: u32) {
  var cIdx = 1u;
  loop {
    if (cIdx >= 64u) {
      break;
    }
    let acCode = decodeHuff(r, tableBase);
    if (acCode == 0u) {
      break;
    }
    if (acCode == 240u) {
      cIdx = cIdx + 16u;
      continue;
    }
    cIdx = cIdx + (acCode >> 4u);
    if (cIdx >= 64u) {
      break;
    }
    let sz = acCode & 15u;
    coeffCache[coeffBase + cIdx] = f32(decodeNum(sz, readBits(r, sz)));
    cIdx = cIdx + 1u;
  }
}

fn calcMcuBitStart(mipIdx: u32, mcuIndex: u32) -> u32 {
  let packedBase = cfg.mcuIndexWordOffset + mipField(mipIdx, 4u);
  let packedIdx = packedBase + (mcuIndex / 9u) * 5u;
  let within = mcuIndex % 9u;
  let absOff = srcArena[packedIdx];
  if (within == 0u) {
    return absOff;
  }
  let relIdx = within - 1u;
  let w = srcArena[packedIdx + 1u + (relIdx >> 1u)];
  let shift = select(0u, 16u, (relIdx & 1u) == 0u);
  return absOff + ((w >> shift) & 65535u);
}

fn sampleChroma(baseOff: u32, cw: u32, ch: u32, sx: f32, sy: f32) -> f32 {
  let cx = clamp(sx, 0.0, f32(cw - 1u));
  let cy = clamp(sy, 0.0, f32(ch - 1u));
  let x0 = u32(floor(cx));
  let y0 = u32(floor(cy));
  let x1 = min(x0 + 1u, cw - 1u);
  let y1 = min(y0 + 1u, ch - 1u);
  let wx = fract(cx);
  let wy = fract(cy);
  let c00 = spatialCache[baseOff + y0 * 8u + x0];
  let c10 = spatialCache[baseOff + y0 * 8u + x1];
  let c01 = spatialCache[baseOff + y1 * 8u + x0];
  let c11 = spatialCache[baseOff + y1 * 8u + x1];
  let top = c00 + (c10 - c00) * wx;
  let bot = c01 + (c11 - c01) * wx;
  return top + (bot - top) * wy;
}

fn idctRow(base: u32) {
  let x0 = dequantCache[base];
  let x1 = dequantCache[base + 1u];
  let x2 = dequantCache[base + 2u];
  let x3 = dequantCache[base + 3u];
  let x4 = dequantCache[base + 4u];
  let x5 = dequantCache[base + 5u];
  let x6 = dequantCache[base + 6u];
  let x7 = dequantCache[base + 7u];
  if (x1 == 0.0 && x2 == 0.0 && x3 == 0.0 && x4 == 0.0 && x5 == 0.0 && x6 == 0.0 && x7 == 0.0) {
    let dc = x0 * JPEG_IDCT_S;
    for (var k = 0u; k < 8u; k = k + 1u) {
      dequantCache[base + k] = dc;
    }
    return;
  }
  let t0 = (x0 + x4) * JPEG_IDCT_S;
  let t1 = (x0 - x4) * JPEG_IDCT_S;
  let ze = (x2 + x6) * JPEG_IDCT_C2_0;
  let t2 = ze + x2 * JPEG_IDCT_C2_1;
  let t3 = ze - x6 * JPEG_IDCT_C2_2;
  let e0 = t0 + t2;
  let e3 = t0 - t2;
  let e1 = t1 + t3;
  let e2 = t1 - t3;
  let z1 = x7 + x1;
  let z2 = x5 + x3;
  let z3 = x7 + x3;
  let z4 = x5 + x1;
  let z5 = (z3 + z4) * JPEG_IDCT_O_Z5;
  let m1 = z1 * JPEG_IDCT_O_M1;
  let m2 = z2 * JPEG_IDCT_O_M2;
  let m3 = z3 * JPEG_IDCT_O_M3 + z5;
  let m4 = z4 * JPEG_IDCT_O_M4 + z5;
  let o3 = x7 * JPEG_IDCT_O_P0 + m1 + m3;
  let o2 = x5 * JPEG_IDCT_O_P1 + m2 + m4;
  let o1 = x3 * JPEG_IDCT_O_P2 + m2 + m3;
  let o0 = x1 * JPEG_IDCT_O_P3 + m1 + m4;
  dequantCache[base] = e0 + o0;
  dequantCache[base + 1u] = e1 + o1;
  dequantCache[base + 2u] = e2 + o2;
  dequantCache[base + 3u] = e3 + o3;
  dequantCache[base + 4u] = e3 - o3;
  dequantCache[base + 5u] = e2 - o2;
  dequantCache[base + 6u] = e1 - o1;
  dequantCache[base + 7u] = e0 - o0;
}

fn idctCol(blockOff: u32, col: u32) {
  let x0 = dequantCache[blockOff + col];
  let x1 = dequantCache[blockOff + 8u + col];
  let x2 = dequantCache[blockOff + 16u + col];
  let x3 = dequantCache[blockOff + 24u + col];
  let x4 = dequantCache[blockOff + 32u + col];
  let x5 = dequantCache[blockOff + 40u + col];
  let x6 = dequantCache[blockOff + 48u + col];
  let x7 = dequantCache[blockOff + 56u + col];
  if (x1 == 0.0 && x2 == 0.0 && x3 == 0.0 && x4 == 0.0 && x5 == 0.0 && x6 == 0.0 && x7 == 0.0) {
    let dc = x0 * JPEG_IDCT_S;
    for (var k = 0u; k < 8u; k = k + 1u) {
      spatialCache[blockOff + k * 8u + col] = dc;
    }
    return;
  }
  let t0 = (x0 + x4) * JPEG_IDCT_S;
  let t1 = (x0 - x4) * JPEG_IDCT_S;
  let ze = (x2 + x6) * JPEG_IDCT_C2_0;
  let t2 = ze + x2 * JPEG_IDCT_C2_1;
  let t3 = ze - x6 * JPEG_IDCT_C2_2;
  let e0 = t0 + t2;
  let e3 = t0 - t2;
  let e1 = t1 + t3;
  let e2 = t1 - t3;
  let z1 = x7 + x1;
  let z2 = x5 + x3;
  let z3 = x7 + x3;
  let z4 = x5 + x1;
  let z5 = (z3 + z4) * JPEG_IDCT_O_Z5;
  let m1 = z1 * JPEG_IDCT_O_M1;
  let m2 = z2 * JPEG_IDCT_O_M2;
  let m3 = z3 * JPEG_IDCT_O_M3 + z5;
  let m4 = z4 * JPEG_IDCT_O_M4 + z5;
  let o3 = x7 * JPEG_IDCT_O_P0 + m1 + m3;
  let o2 = x5 * JPEG_IDCT_O_P1 + m2 + m4;
  let o1 = x3 * JPEG_IDCT_O_P2 + m2 + m3;
  let o0 = x1 * JPEG_IDCT_O_P3 + m1 + m4;
  spatialCache[blockOff + col] = e0 + o0;
  spatialCache[blockOff + 8u + col] = e1 + o1;
  spatialCache[blockOff + 16u + col] = e2 + o2;
  spatialCache[blockOff + 24u + col] = e3 + o3;
  spatialCache[blockOff + 32u + col] = e3 - o3;
  spatialCache[blockOff + 40u + col] = e2 - o2;
  spatialCache[blockOff + 48u + col] = e1 - o1;
  spatialCache[blockOff + 56u + col] = e0 - o0;
}

@compute @workgroup_size(64, 1, 1)
fn decodeJpegBlocks(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  if (lid.x == 0u) {
    wgQueueCount = atomicLoad(&atomicBuf[0]);
  }
  workgroupBarrier();
  let queueCount = workgroupUniformLoad(&wgQueueCount);
  if (wgId.x >= queueCount) {
    return;
  }
  let queueWordBase = cfg.totalKeys + cfg.totalSlots + wgId.x * 2u;
  let key = stateBuf[queueWordBase];
  let mipIdx = stateBuf[queueWordBase + 1u];

  // mipField layout (20 u32):
  //  0: width, 1: height, 2: keyGridW, 3: keyGridH
  //  4: mcuIndexWordOffset, 5: onlyAcByteOffset, 6: onlyAcByteLen
  //  7: huffmanBaseWord, 8: quantBaseWord, 9: keyBase
  // 10: realMcuGridW, 11: realMcuGridH
  // 12: spanX, 13: spanY, 14: mcuPixelW, 15: mcuPixelH
  // 16: lumaBlocksW, 17: lumaBlocksH, 18: blocksPerMcu, 19: flags
  let keyBase = mipField(mipIdx, 9u);
  let keyGridW = max(mipField(mipIdx, 2u), 1u);
  let macroIdx = key - keyBase;
  let macroX = macroIdx % keyGridW;
  let macroY = macroIdx / keyGridW;
  let realMcuGridW = max(mipField(mipIdx, 10u), 1u);
  let realMcuGridH = max(mipField(mipIdx, 11u), 1u);
  let realMcuCount = realMcuGridW * realMcuGridH;
  let onlyAcByteBase = mipField(mipIdx, 5u);
  let onlyAcByteLen = mipField(mipIdx, 6u);
  let flagWords = (cfg.totalKeys + 31u) >> 5u;

  if (lid.x == 0u) {
    let existing = stateBuf[key];
    if (existing != JPEG_INVALID_SLOT) {
      wgSlotIndex = JPEG_INVALID_SLOT;
    } else {
      let rawCursor = atomicAdd(&atomicBuf[1], 1u);
      let slotIdx = rawCursor % cfg.totalSlots;
      let prevOwner = stateBuf[cfg.totalKeys + slotIdx];
      if (prevOwner != JPEG_INVALID_SLOT && prevOwner < cfg.totalKeys) {
        stateBuf[prevOwner] = JPEG_INVALID_SLOT;
        let prevWord = prevOwner >> 5u;
        let prevMask = 1u << (prevOwner & 31u);
        atomicAnd(&atomicBuf[4u + flagWords + prevWord], ~prevMask);
      }
      wgSlotIndex = slotIdx;
    }
    wgSpanX = min(max(mipField(mipIdx, 12u), 1u), 2u);
    wgSpanY = min(max(mipField(mipIdx, 13u), 1u), 2u);
  }
  workgroupBarrier();
  let slotIdx = workgroupUniformLoad(&wgSlotIndex);
  let spanX = workgroupUniformLoad(&wgSpanX);
  let spanY = workgroupUniformLoad(&wgSpanY);
  if (slotIdx == JPEG_INVALID_SLOT) {
    return;
  }

  let mcuPixelW = max(mipField(mipIdx, 14u), 1u);
  let mcuPixelH = max(mipField(mipIdx, 15u), 1u);
  let yBlocksW = max(mipField(mipIdx, 16u), 1u);
  let yBlocksH = max(mipField(mipIdx, 17u), 1u);
  let yBlockCount = yBlocksW * yBlocksH;
  let blocksPerMcu = max(mipField(mipIdx, 18u), 3u);
  let activeCoeffs = blocksPerMcu * 64u;
  let activeLines = blocksPerMcu * 8u;
  let pixelsPerMcu = mcuPixelW * mcuPixelH;
  let chromaW = max(mcuPixelW / yBlocksW, 1u);
  let chromaH = max(mcuPixelH / yBlocksH, 1u);
  let huffMipBase = cfg.huffmanWordOffset + mipField(mipIdx, 7u);
  let quantMipBase = cfg.quantWordOffset + mipField(mipIdx, 8u);

  for (var subY = 0u; subY < spanY; subY = subY + 1u) {
    for (var subX = 0u; subX < spanX; subX = subX + 1u) {
      let realMcuX = macroX * spanX + subX;
      let realMcuY = macroY * spanY + subY;
      let mcuInBounds = realMcuX < realMcuGridW && realMcuY < realMcuGridH;
      let safeMcuX = min(realMcuX, realMcuGridW - 1u);
      let safeMcuY = min(realMcuY, realMcuGridH - 1u);
      let mcuIndex = safeMcuX + safeMcuY * realMcuGridW;

      for (var ci = lid.x; ci < activeCoeffs; ci = ci + 64u) {
        coeffCache[ci] = 0.0;
      }

      if (lid.x == 0u) {
        wgWindowBytes = 0u;
        let dataStart = calcMcuBitStart(mipIdx, mcuIndex);
        var nextBit = onlyAcByteLen * 8u;
        if ((mcuIndex + 1u) < realMcuCount) {
          nextBit = calcMcuBitStart(mipIdx, mcuIndex + 1u);
        }
        let startByte = dataStart >> 3u;
        let endByte = min((nextBit + 7u) >> 3u, onlyAcByteLen);
        let byteCnt = select(0u, endByte - startByte, endByte >= startByte);
        wgBitOffset = dataStart & 7u;
        wgSourceStartByte = startByte;
        if (byteCnt > 0u && byteCnt <= JPEG_MCU_CACHE_BYTES) {
          wgWindowBytes = byteCnt;
        }
      }
      workgroupBarrier();
      let winBytes = workgroupUniformLoad(&wgWindowBytes);
      let bitOff = workgroupUniformLoad(&wgBitOffset);
      let srcStartByte = workgroupUniformLoad(&wgSourceStartByte);
      let useCached = winBytes != 0u;

      if (useCached) {
        let wordCnt = (winBytes + 3u) >> 2u;
        let globalStart = onlyAcByteBase + srcStartByte;
        for (var wi = lid.x; wi < wordCnt; wi = wi + 64u) {
          let absB = globalStart + wi * 4u;
          let alignedW = absB >> 2u;
          let mis = absB & 3u;
          var packed = 0u;
          if (alignedW < cfg.onlyAcWordCount) {
            let lo = srcArena[cfg.onlyAcWordOffset + alignedW];
            if (mis == 0u) {
              packed = lo;
            } else {
              let hi = select(0u, srcArena[cfg.onlyAcWordOffset + alignedW + 1u], alignedW + 1u < cfg.onlyAcWordCount);
              packed = (lo >> (mis * 8u)) | (hi << ((4u - mis) * 8u));
            }
          }
          compressedCache[wi] = packed;
        }
      }
      workgroupBarrier();

      if (lid.x == 0u) {
        var reader = initReader(
          select(onlyAcByteBase + srcStartByte, 0u, useCached),
          select(onlyAcByteBase + onlyAcByteLen, winBytes, useCached),
          bitOff,
          useCached
        );
        for (var blk = 0u; blk < blocksPerMcu; blk = blk + 1u) {
          let cBase = blk * 64u;
          let compIdx = select(0u, select(1u, 2u, blk == yBlockCount + 1u), blk >= yBlockCount);
          let acTableBase = huffMipBase + (3u + compIdx) * JPEG_HUFF_TABLE_STRIDE;
          coeffCache[cBase] = f32(i32(readBits(&reader, 12u) & 0x0fffu) - 2048);
          decodeAcBlock(&reader, acTableBase, cBase);
        }
      }
      workgroupBarrier();

      for (var ci = lid.x; ci < activeCoeffs; ci = ci + 64u) {
        let blk = ci >> 6u;
        let inBlk = ci & 63u;
        let zig = JPEG_DEZIGZAG[inBlk];
        let qIdx = select(1u, 0u, blk < yBlockCount);
        let qVal = bitcast<f32>(srcArena[quantMipBase + qIdx * JPEG_QUANT_TABLE_STRIDE + inBlk]);
        dequantCache[(blk << 6u) + zig] = coeffCache[ci] * qVal;
      }
      workgroupBarrier();

      if (lid.x < activeLines) {
        idctRow(lid.x * 8u);
      }
      workgroupBarrier();

      if (lid.x < activeLines) {
        idctCol((lid.x >> 3u) << 6u, lid.x & 7u);
      }
      workgroupBarrier();

      for (var pi = lid.x; pi < pixelsPerMcu; pi = pi + 64u) {
        let px = pi % mcuPixelW;
        let py = pi / mcuPixelW;
        let yBlk = (py >> 3u) * yBlocksW + (px >> 3u);
        let yIdx = (py & 7u) * 8u + (px & 7u);
        let csx = (f32(px) + 0.5) / f32(yBlocksW) - 0.5;
        let csy = (f32(py) + 0.5) / f32(yBlocksH) - 0.5;
        let yy = round(spatialCache[(yBlk << 6u) + yIdx] + 128.0);
        let cb = round(sampleChroma(yBlockCount << 6u, chromaW, chromaH, csx, csy));
        let cr = round(sampleChroma((yBlockCount + 1u) << 6u, chromaW, chromaH, csx, csy));
        let dstX = subX * mcuPixelW + px;
        let dstY = subY * mcuPixelH + py;
        if (mcuInBounds && dstX < cfg.innerSize && dstY < cfg.innerSize) {
          rgbaCache[dstY * cfg.innerSize + dstX] = vec4f(
            clamp(yy + 1.402 * cr, 0.0, 255.0) / 255.0,
            clamp(yy - 0.344136 * cb - 0.714136 * cr, 0.0, 255.0) / 255.0,
            clamp(yy + 1.772 * cb, 0.0, 255.0) / 255.0,
            1.0
          );
        }
      }
      workgroupBarrier();
    }
  }

  let page = slotIdx / cfg.slotsPerPage;
  let pageLocal = slotIdx - page * cfg.slotsPerPage;
  let slotY = pageLocal / cfg.slotsPerRow;
  let slotX = pageLocal - slotY * cfg.slotsPerRow;
  let originX = slotX * cfg.slotPitch;
  let originY = slotY * cfg.slotPitch;
  let totalPitch = cfg.slotPitch * cfg.slotPitch;

  for (var ti = lid.x; ti < totalPitch; ti = ti + 64u) {
    let dy = ti / cfg.slotPitch;
    let dx = ti - dy * cfg.slotPitch;
    let sx = clamp(i32(dx) - i32(cfg.guardBand), 0, i32(cfg.innerSize) - 1);
    let sy = clamp(i32(dy) - i32(cfg.guardBand), 0, i32(cfg.innerSize) - 1);
    let c = rgbaCache[u32(sy) * cfg.innerSize + u32(sx)];
    textureStore(decodedAtlas, vec2i(i32(originX + dx), i32(originY + dy)), i32(page), c);
  }
  workgroupBarrier();

  if (lid.x == 0u) {
    stateBuf[cfg.totalKeys + slotIdx] = key;
    stateBuf[key] = slotIdx;
    let flagWord = key >> 5u;
    let flagMask = 1u << (key & 31u);
    atomicOr(&atomicBuf[4u + flagWords + flagWord], flagMask);
    atomicAdd(&atomicBuf[2], 1u);
  }
}
