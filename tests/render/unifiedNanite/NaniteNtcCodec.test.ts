import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  NTC_FILE_SIGNATURE,
  NTC_FILE_VERSION,
  NTC_INITIAL_HEADER_PROBE_BYTES,
  NTC_INT8_MLP_BYTES,
  NTC_LAYER_DIMS,
  NTC_WEIGHT_TEXELS_PER_MATERIAL,
  computeNtcLatentPatchBounds,
  evaluateNtcTexelCpu,
  getNtcHeaderAndWeightsEndByte,
  parseNtcBinary,
  parseNtcHeaderAndWeights,
  parseNtcTilePatchPacket,
  unpackNtcLatentRange,
  type ParsedNtcTextureSet,
} from '../../../src/render/features/virtualGeometry/unified/textures/ntc/ntcReader.js';
import {
  readNanitePbrDescriptor,
  readNanitePbrTextureManifest,
} from '../../../src/shared/nanite/NanitePbrMaterial.js';

function buildSyntheticNtcBinary(opts?: {
  readonly compression?: string;
  readonly badSig?: boolean;
}): ArrayBuffer {
  const views: { offset: number; storedSize: number; compression?: string }[] = [];
  const chunks: Uint8Array[] = [];
  let cursor = 0;

  const pushView = (data: Uint8Array, compression?: string): number => {
    const idx = views.length;
    views.push({
      offset: cursor,
      storedSize: data.byteLength,
      ...(compression === undefined ? {} : { compression }),
    });
    chunks.push(data);
    cursor += data.byteLength;
    return idx;
  };

  const layers = [];
  for (let l = 0; l < NTC_LAYER_DIMS.length; l++) {
    const [inCh, outCh] = NTC_LAYER_DIMS[l]!;
    const w = new Int8Array(inCh * outCh);
    for (let i = 0; i < w.length; i++) {
      w[i] = ((i * 7 + l * 13) % 25) - 12;
    }
    const s = new Float32Array(outCh);
    for (let i = 0; i < outCh; i++) {
      s[i] = 0.002 + i * 0.0001;
    }
    const b = new Int32Array(outCh);
    for (let i = 0; i < outCh; i++) {
      b[i] = (i - 8) * 10;
    }
    layers.push({
      inputChannels: inCh,
      outputChannels: outCh,
      weightView: pushView(new Uint8Array(w.buffer)),
      scaleView: pushView(new Uint8Array(s.buffer)),
      biasView: pushView(new Uint8Array(b.buffer)),
      weightType: 'Int8',
      scaleType: 'Float32',
      biasType: 'Int32',
    });
  }

  // Two latent mips (4x4 and 2x2) with 3 BGRA4 layers (12 features).
  const latents = [4, 2].map((dim, mipIdx) => {
    const layerViews: number[] = [];
    for (let layer = 0; layer < 3; layer++) {
      const px = new Uint16Array(dim * dim);
      for (let i = 0; i < px.length; i++) {
        const b = (i + layer + mipIdx) & 0xf;
        const g = (i * 3 + layer) & 0xf;
        const r = (i * 5 + 2) & 0xf;
        const a = (i * 7 + 1) & 0xf;
        px[i] = b | (g << 4) | (r << 8) | (a << 12);
      }
      layerViews.push(pushView(new Uint8Array(px.buffer), opts?.compression));
    }
    return { width: dim, height: dim, layerViews };
  });

  const doc = {
    schemaVersion: 3,
    width: 16,
    height: 16,
    numChannels: 8,
    numColorMips: 2,
    latentShape: { numFeatures: 12 },
    mlpVersions: [{ layers, activation: 'HGELUClamp', weightLayout: 'RowMajor' }],
    textures: [
      { name: 'Albedo', firstChannel: 0, numChannels: 3, rgbColorSpace: 'sRGB' },
      { name: 'ARM', firstChannel: 3, numChannels: 3 },
      { name: 'Normal', firstChannel: 6, numChannels: 2 },
    ],
    channels: [{ colorSpace: 'sRGB' }, { colorSpace: 'sRGB' }, { colorSpace: 'sRGB' }, {}, {}, {}, {}, {}],
    latents,
    colorMips: [
      { width: 16, height: 16, latentMip: 0, positionLod: -0.75, positionScale: 0.125 },
      { width: 8, height: 8, latentMip: 0, positionLod: -0.5, positionScale: 0.25 },
    ],
    views,
  };

  // Pad JSON with trailing NUL bytes exactly like NVIDIA ntc-cli.exe.
  const jsonRaw = new TextEncoder().encode(JSON.stringify(doc));
  const jsonPaddedLen = Math.ceil((jsonRaw.byteLength + 13) / 16) * 16;
  const binOffset = 40 + jsonPaddedLen;
  const totalBytes = binOffset + cursor;
  const out = new ArrayBuffer(totalBytes);
  const dv = new DataView(out);
  const u8 = new Uint8Array(out);

  dv.setUint32(0, opts?.badSig ? 0x12345678 : NTC_FILE_SIGNATURE, true);
  dv.setUint32(4, NTC_FILE_VERSION, true);
  dv.setUint32(8, 40, true);
  dv.setUint32(12, 0, true);
  dv.setUint32(16, jsonPaddedLen, true);
  dv.setUint32(20, 0, true);
  dv.setUint32(24, binOffset, true);
  dv.setUint32(28, 0, true);
  dv.setUint32(32, cursor, true);
  dv.setUint32(36, 0, true);

  u8.set(jsonRaw, 40);
  let writeOff = binOffset;
  for (const chunk of chunks) {
    u8.set(chunk, writeOff);
    writeOff += chunk.byteLength;
  }
  return out;
}

function dot4I8Packed(a: number, b: number): number {
  let sum = 0;
  for (let k = 0; k < 4; k++) {
    let va = (a >>> (k * 8)) & 0xff;
    let vb = (b >>> (k * 8)) & 0xff;
    if (va >= 128) {
      va -= 256;
    }
    if (vb >= 128) {
      vb -= 256;
    }
    sum += va * vb;
  }
  return sum;
}

function evaluateUsingInterleavedTexels(parsed: ParsedNtcTextureSet, inputs: Uint32Array): Float32Array {
  const tex = parsed.interleavedWeightTexels;
  const f32 = new Float32Array(tex.buffer, tex.byteOffset, tex.length);
  const i32 = new Int32Array(tex.buffer, tex.byteOffset, tex.length);

  const packI8x4 = (a: number, b: number, c: number, d: number): number =>
    ((a & 0xff) | ((b & 0xff) << 8) | ((c & 0xff) << 16) | ((d & 0xff) << 24)) >>> 0;
  const roundEven = (x: number): number => {
    const f = Math.floor(x);
    const diff = x - f;
    if (diff > 0.5) {
      return f + 1;
    }
    if (diff < 0.5) {
      return f;
    }
    return (f & 1) === 0 ? f : f + 1;
  };
  const act = (x: number): number => {
    const y = Math.min(x, 3.0) * Math.min(Math.max(Math.fround(x * 0.333333 + 0.5), 0.0), 1.0);
    return roundEven(y * 80.0) - 113;
  };

  let curIn = inputs;
  let cursorTexel = 0;
  const out = new Float32Array(16);

  for (let l = 0; l < NTC_LAYER_DIMS.length; l++) {
    const [inCh, outCh] = NTC_LAYER_DIMS[l]!;
    const in4 = inCh >>> 2;
    const out4 = outCh >>> 2;
    const biasBase = cursorTexel;
    const scaleBase = biasBase + out4;
    const weightBase = scaleBase + out4;
    cursorTexel = weightBase + out4 * in4;

    const isOut = l === NTC_LAYER_DIMS.length - 1;
    const nextIn = isOut ? undefined : new Uint32Array(out4);

    for (let g = 0; g < out4; g++) {
      const bOff = (biasBase + g) * 4;
      let a0 = i32[bOff]!;
      let a1 = i32[bOff + 1]!;
      let a2 = i32[bOff + 2]!;
      let a3 = i32[bOff + 3]!;
      for (let r = 0; r < in4; r++) {
        const wOff = (weightBase + g * in4 + r) * 4;
        const x = curIn[r]!;
        a0 += dot4I8Packed(x, tex[wOff]!);
        a1 += dot4I8Packed(x, tex[wOff + 1]!);
        a2 += dot4I8Packed(x, tex[wOff + 2]!);
        a3 += dot4I8Packed(x, tex[wOff + 3]!);
      }
      const sOff = (scaleBase + g) * 4;
      const r0 = a0 * f32[sOff]!;
      const r1 = a1 * f32[sOff + 1]!;
      const r2 = a2 * f32[sOff + 2]!;
      const r3 = a3 * f32[sOff + 3]!;
      if (isOut) {
        out[g * 4] = r0;
        out[g * 4 + 1] = r1;
        out[g * 4 + 2] = r2;
        out[g * 4 + 3] = r3;
      } else {
        nextIn![g] = packI8x4(act(r0), act(r1), act(r2), act(r3));
      }
    }
    if (nextIn !== undefined) {
      curIn = nextIn;
    }
  }
  return out;
}

test('parseNtcBinary parses NTEX v0x100 container with NUL-padded JSON and validates interleaved weights', () => {
  const bin = buildSyntheticNtcBinary();
  const parsed = parseNtcBinary(bin);

  assert.equal(parsed.width, 16);
  assert.equal(parsed.height, 16);
  assert.equal(parsed.numChannels, 8);
  assert.equal(parsed.numFeatures, 12);
  assert.equal(parsed.numLatentLayers, 3);
  assert.equal(parsed.latentMips.length, 2);
  assert.equal(parsed.rawInt8WeightWords.byteLength, NTC_INT8_MLP_BYTES);
  assert.equal(parsed.interleavedWeightTexels.length, NTC_WEIGHT_TEXELS_PER_MATERIAL * 4);

  // Verify BGRA4 nibble unpacking preserves exact 17/255 === 1/15 equality on pixel (0,0).
  const layer0 = parsed.latentMips[0]!.layersRgba8[0]!;
  assert.equal(layer0[0], 0);
  assert.equal(layer0[1], 0);
  assert.equal(layer0[2], 2 * 17);
  assert.equal(layer0[3], 1 * 17);

  // Verify row-major raw weights and 4-col interleaved rgba32uint texels produce bit-exact identical output.
  const outRaw = evaluateNtcTexelCpu(parsed, 0, 5, 7);
  // Build the exact same 12 input words by running evaluateNtcTexelCpu's first stage indirectly:
  // check via synthetic deterministic input vector on both layouts directly.
  const testInputs = new Uint32Array(12);
  for (let i = 0; i < 12; i++) {
    testInputs[i] = ((i * 0x11223344) ^ 0x050a0f14) >>> 0;
  }
  const outInterleaved = evaluateUsingInterleavedTexels(parsed, testInputs);
  // Compare against direct evaluation from rawInt8WeightWords on the same testInputs.
  const words = parsed.rawInt8WeightWords;
  const f32 = new Float32Array(words.buffer, words.byteOffset, words.length);
  const i32 = new Int32Array(words.buffer, words.byteOffset, words.length);
  let cur = testInputs;
  const outDirect = new Float32Array(16);
  const packI8x4 = (a: number, b: number, c: number, d: number): number =>
    ((a & 0xff) | ((b & 0xff) << 8) | ((c & 0xff) << 16) | ((d & 0xff) << 24)) >>> 0;
  const roundEven = (x: number): number => {
    const f = Math.floor(x);
    const diff = x - f;
    if (diff > 0.5) {
      return f + 1;
    }
    if (diff < 0.5) {
      return f;
    }
    return (f & 1) === 0 ? f : f + 1;
  };
  const act = (x: number): number => {
    const y = Math.min(x, 3.0) * Math.min(Math.max(Math.fround(x * 0.333333 + 0.5), 0.0), 1.0);
    return roundEven(y * 80.0) - 113;
  };
  for (let l = 0; l < NTC_LAYER_DIMS.length; l++) {
    const [inCh, outCh] = NTC_LAYER_DIMS[l]!;
    const in4 = inCh >>> 2;
    const wBase = parsed.rawLayerWordOffsets.weightWords[l]!;
    const sBase = parsed.rawLayerWordOffsets.scaleWords[l]!;
    const bBase = parsed.rawLayerWordOffsets.biasWords[l]!;
    const isOut = l === NTC_LAYER_DIMS.length - 1;
    const next = isOut ? undefined : new Uint32Array(outCh >>> 2);
    for (let col = 0; col < outCh; col += 4) {
      let a0 = i32[bBase + col]!;
      let a1 = i32[bBase + col + 1]!;
      let a2 = i32[bBase + col + 2]!;
      let a3 = i32[bBase + col + 3]!;
      for (let r = 0; r < in4; r++) {
        const x = cur[r]!;
        a0 += dot4I8Packed(x, words[wBase + (col + 0) * in4 + r]!);
        a1 += dot4I8Packed(x, words[wBase + (col + 1) * in4 + r]!);
        a2 += dot4I8Packed(x, words[wBase + (col + 2) * in4 + r]!);
        a3 += dot4I8Packed(x, words[wBase + (col + 3) * in4 + r]!);
      }
      const r0 = a0 * f32[sBase + col]!;
      const r1 = a1 * f32[sBase + col + 1]!;
      const r2 = a2 * f32[sBase + col + 2]!;
      const r3 = a3 * f32[sBase + col + 3]!;
      if (isOut) {
        outDirect[col] = r0;
        outDirect[col + 1] = r1;
        outDirect[col + 2] = r2;
        outDirect[col + 3] = r3;
      } else {
        next![col >>> 2] = packI8x4(act(r0), act(r1), act(r2), act(r3));
      }
    }
    if (next !== undefined) {
      cur = next;
    }
  }

  for (let ch = 0; ch < 16; ch++) {
    assert.equal(outInterleaved[ch], outDirect[ch], `Channel ${ch} interleaved parity mismatch`);
    assert.ok(Number.isFinite(outRaw[ch]!));
  }
});

test('parseNtcBinary rejects invalid signatures and unsupported GDeflate views', () => {
  assert.throws(() => parseNtcBinary(buildSyntheticNtcBinary({ badSig: true })), /NTEX/);
  assert.throws(() => parseNtcBinary(buildSyntheticNtcBinary({ compression: 'GDeflate' })), /GDeflate/);
});

test('NanitePbrMaterial protocol validates ntcMode and ntcUrl cleanly', () => {
  const desc = readNanitePbrDescriptor({
    textureManifestUrl: '/assets/factory/pbr_manifest.json',
    ntcMode: 'sample',
  });
  assert.equal(desc.ntcMode, 'sample');
  assert.throws(() => readNanitePbrDescriptor({ ntcMode: 'invalid' }), /ntcMode/);

  const manifest = readNanitePbrTextureManifest(
    {
      version: 1,
      materials: [
        {
          materialName: 'brick',
          ntcUrl: 'ntc/brick.ntc',
          ntcByteLength: 8411520,
        },
      ],
    },
    'http://127.0.0.1:8899/assets/factory/pbr_manifest.json'
  );
  assert.equal(manifest.materials[0]!.ntcUrl, 'http://127.0.0.1:8899/assets/factory/ntc/brick.ntc');
  assert.equal(manifest.materials[0]!.ntcByteLength, 8411520);
});

test('real brick.ntc supports progressive HTTP Range split (header+tail ~536 KiB, highRes 7.5 MiB) with bit-exact parity', (t) => {
  const brickPath = 'D:/3rdParty/texture_codec_bench/results/factory_building_4k/ntc/brick.ntc';
  if (!fs.existsSync(brickPath)) {
    t.skip('Local brick.ntc benchmark asset not present');
    return;
  }
  const fullBytes = new Uint8Array(fs.readFileSync(brickPath));
  const full = parseNtcBinary(fullBytes);
  assert.equal(full.width, 4096);
  assert.equal(full.height, 4096);
  assert.equal(full.numChannels, 8);
  assert.equal(full.numColorMips, 13);
  assert.equal(full.numFeatures, 12);
  assert.equal(full.numLatentLayers, 3);

  // Range 1: 24 KiB prefix must hold FileHeader + JSON + all 4 INT8 MLP weight layers.
  const prefixSlice = fullBytes.subarray(0, NTC_INITIAL_HEADER_PROBE_BYTES);
  const neededEnd = getNtcHeaderAndWeightsEndByte(prefixSlice);
  assert.ok(neededEnd <= NTC_INITIAL_HEADER_PROBE_BYTES, `neededEnd ${neededEnd} > probe`);
  const header = parseNtcHeaderAndWeights(prefixSlice);
  assert.equal(header.coarseStartLatentMip, 2);
  assert.equal(header.coarseMaxColorDim, 512);
  assert.equal(header.coarseMinColorMip, 3);
  assert.ok(header.highResRange !== undefined);

  const coarseBytes = header.coarseTailRange.endByteExclusive - header.coarseTailRange.startByte;
  const hiBytes = header.highResRange!.endByteExclusive - header.highResRange!.startByte;
  assert.ok(coarseBytes < 600_000, `Coarse tail should be ~512 KiB, got ${coarseBytes}`);
  assert.ok(hiBytes > 7_000_000 && hiBytes < 8_000_000, `High-res range should be ~7.5 MiB, got ${hiBytes}`);

  // Range 2 & Range 3 unpack must be bit-identical to full-file parseNtcBinary.
  const tailSlice = fullBytes.subarray(
    header.coarseTailRange.startByte,
    header.coarseTailRange.endByteExclusive
  );
  const coarseMips = unpackNtcLatentRange(
    header,
    tailSlice,
    header.coarseTailRange.startByte,
    header.coarseStartLatentMip,
    header.latentMipLayouts.length - 1
  );
  const hiSlice = fullBytes.subarray(header.highResRange!.startByte, header.highResRange!.endByteExclusive);
  const hiMips = unpackNtcLatentRange(
    header,
    hiSlice,
    header.highResRange!.startByte,
    0,
    header.coarseStartLatentMip - 1
  );
  const reassembled = [...hiMips, ...coarseMips];
  assert.equal(reassembled.length, full.latentMips.length);
  for (let m = 0; m < full.latentMips.length; m++) {
    assert.equal(reassembled[m]!.width, full.latentMips[m]!.width);
    for (let l = 0; l < full.numLatentLayers; l++) {
      assert.deepEqual(reassembled[m]!.layersRgba8[l], full.latentMips[m]!.layersRgba8[l]);
    }
  }

  const sample = evaluateNtcTexelCpu(full, 0, 1024, 1024);
  for (let ch = 0; ch < 8; ch++) {
    assert.ok(sample[ch]! >= -0.1 && sample[ch]! <= 1.1, `Channel ${ch} out of range: ${sample[ch]}`);
  }
});

test('computeNtcLatentPatchBounds covers all 136x136 wrapped bilinear neighbors and parseNtcTilePatchPacket unpacks NTCP packets', () => {
  const cases = [
    { mip: 0, wC: 4096, wL0: 1024, wL1: 512, grid: 32 },
    { mip: 1, wC: 2048, wL0: 1024, wL1: 512, grid: 16 },
    { mip: 2, wC: 1024, wL0: 1024, wL1: 512, grid: 8 },
  ];
  for (const c of cases) {
    for (const tx of [0, 1, c.grid - 1]) {
      const b0 = computeNtcLatentPatchBounds(c.wC, c.wC, c.wL0, c.wL0, tx, tx);
      const b1 = computeNtcLatentPatchBounds(c.wC, c.wC, c.wL1, c.wL1, tx, tx);
      assert.ok(b0.pw <= 144 && b0.ph <= 144, `mip ${c.mip} patch0 ${b0.pw}x${b0.ph} exceeds 144`);
      assert.ok(b1.pw <= 72 && b1.ph <= 72, `mip ${c.mip} patch1 ${b1.pw}x${b1.ph} exceeds 72`);
      // Verify every border & interior pixel's bilinear footprint [floor(x-0.5), floor(x-0.5)+1] fits inside [0, pw-1].
      for (const local of [0, 1, 68, 134, 135]) {
        const px = tx * 128 - 4 + local;
        const coord0 = ((px + 0.5) * c.wL0) / c.wC - b0.ox;
        const lo0 = Math.floor(coord0 - 0.5);
        assert.ok(lo0 >= 0 && lo0 + 1 < b0.pw, `mip ${c.mip} tx=${tx} local=${local}: lo0=${lo0}/${b0.pw}`);
        const coord1 = ((px + 0.5) * c.wL1) / c.wC - b1.ox;
        const lo1 = Math.floor(coord1 - 0.5);
        assert.ok(lo1 >= 0 && lo1 + 1 < b1.pw, `mip ${c.mip} tx=${tx} local=${local}: lo1=${lo1}/${b1.pw}`);
      }
    }
  }

  // Verify NTCP packet round-trip & BGRA4 nibble unpacking.
  const pw0 = 4;
  const ph0 = 4;
  const pw1 = 2;
  const ph1 = 2;
  const numLayers = 3;
  const pkt = new ArrayBuffer(32 + numLayers * (pw0 * ph0 + pw1 * ph1) * 2);
  const dv = new DataView(pkt);
  dv.setUint32(0, 0x5043544e, true);
  dv.setUint16(4, numLayers, true);
  dv.setUint16(6, 0, true);
  dv.setInt32(8, -2, true);
  dv.setInt32(12, -2, true);
  dv.setUint16(16, pw0, true);
  dv.setUint16(18, ph0, true);
  dv.setInt32(20, -1, true);
  dv.setInt32(24, -1, true);
  dv.setUint16(28, pw1, true);
  dv.setUint16(30, ph1, true);
  const bytes = new Uint8Array(pkt);
  bytes[32] = 0x52; // nibbles 2, 5
  bytes[33] = 0xa7; // nibbles 7, 10
  const unpacked = parseNtcTilePatchPacket(pkt);
  assert.equal(unpacked.numLayers, 3);
  assert.equal(unpacked.ox0, -2);
  assert.equal(unpacked.pw0, 4);
  assert.equal(unpacked.pw1, 2);
  assert.equal(unpacked.layers0Rgba8[0]![0], 2 * 17);
  assert.equal(unpacked.layers0Rgba8[0]![1], 5 * 17);
  assert.equal(unpacked.layers0Rgba8[0]![2], 7 * 17);
  assert.equal(unpacked.layers0Rgba8[0]![3], 10 * 17);

  // Verify manifest parser preserves svtNtcTileUrlTemplate placeholders.
  const manifest = readNanitePbrTextureManifest(
    {
      version: 1,
      materials: [
        {
          materialName: 'brick',
          ntcUrl: '/assets/factory/ntc/brick.ntc',
          ntcByteLength: 8_406_560,
          svtNtcTileUrlTemplate: '/assets/factory/svt_tile?fmt=ntc&mat=brick&mip={mip}&tx={tx}&ty={ty}',
        },
      ],
    },
    'http://127.0.0.1:8899/assets/factory/pbr_manifest.json'
  );
  assert.equal(
    manifest.materials[0]!.svtNtcTileUrlTemplate,
    'http://127.0.0.1:8899/assets/factory/svt_tile?fmt=ntc&mat=brick&mip={mip}&tx={tx}&ty={ty}'
  );
});
