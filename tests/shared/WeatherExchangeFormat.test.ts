import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WEATHER_EXCHANGE_HEADER_BYTES,
  WEATHER_EXCHANGE_PREDICTOR_AVG,
  WEATHER_EXCHANGE_PREDICTOR_NONE,
  WEATHER_EXCHANGE_PREDICTOR_PAETH,
  WEATHER_EXCHANGE_PREDICTOR_SUB,
  decodeWeatherExchangePackage,
  encodeWeatherExchangePackage,
  parseWeatherExchangeHeader,
  type WeatherExchangePredictor,
} from '../../src/shared/volume/WeatherExchangeFormat.js';

function synthesizeWeatherLayers(
  width: number,
  height: number,
  phase: number
): {
  l0: Uint8Array<ArrayBuffer>;
  l1: Uint8Array<ArrayBuffer>;
} {
  const px = width * height;
  const l0 = new Uint8Array(new ArrayBuffer(px * 4));
  const l1 = new Uint8Array(new ArrayBuffer(px * 4));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const u = (x + phase * 3) / width;
      const v = y / height;
      const wave = 0.5 + 0.5 * Math.sin(u * Math.PI * 4 + v * 2.1);
      const ridge = 0.5 + 0.5 * Math.cos(u * Math.PI * 6 - v * 5.0);
      l0[i] = Math.round(wave * 255);
      l0[i + 1] = Math.round(ridge * 255);
      l0[i + 2] = Math.round(Math.min(1, wave * 0.6 + ridge * 0.4) * 255);
      l0[i + 3] = Math.round((x + y * 2 + phase * 7) % 256);
      l1[i] = Math.round(Math.max(0, wave - 0.55) * 400 > 255 ? 255 : Math.max(0, wave - 0.55) * 400);
      l1[i + 1] = Math.round(ridge * wave * 255);
      l1[i + 2] = Math.round(128 + 80 * Math.sin(u * Math.PI * 2));
      l1[i + 3] = Math.round(128 + 60 * Math.cos(v * Math.PI * 2));
    }
  }
  return { l0, l1 };
}

test('MZWX v1 lossless 8-bit roundtrip is bit-exact across all 4 predictors (L0 only & L0+L1)', async () => {
  const width = 48;
  const height = 24;
  const { l0, l1 } = synthesizeWeatherLayers(width, height, 0);
  const predictors: WeatherExchangePredictor[] = [
    WEATHER_EXCHANGE_PREDICTOR_NONE,
    WEATHER_EXCHANGE_PREDICTOR_SUB,
    WEATHER_EXCHANGE_PREDICTOR_AVG,
    WEATHER_EXCHANGE_PREDICTOR_PAETH,
  ];
  for (const predictor of predictors) {
    const encodedBoth = await encodeWeatherExchangePackage({
      width,
      height,
      layer0: l0,
      layer1: l1,
      quantBits: [8, 8, 8, 8, 8, 8, 8, 8],
      predictor,
      deflate: true,
    });
    const decodedBoth = await decodeWeatherExchangePackage(encodedBoth);
    assert.equal(decodedBoth.header.predictor, predictor);
    assert.equal(decodedBoth.header.hasLayer1, true);
    assert.deepEqual(decodedBoth.layer0.data, l0);
    assert.deepEqual(decodedBoth.layer1?.data, l1);

    const encodedL0 = await encodeWeatherExchangePackage({
      width,
      height,
      layer0: l0,
      quantBits: [8, 8, 8, 8],
      predictor,
      deflate: false,
    });
    const decodedL0 = await decodeWeatherExchangePackage(encodedL0);
    assert.equal(decodedL0.header.hasLayer1, false);
    assert.equal(decodedL0.layer1, undefined);
    assert.deepEqual(decodedL0.layer0.data, l0);
  }
});

test('MZWX v1 balanced quantization respects per-channel error bounds with zero cross-channel bleed', async () => {
  const width = 64;
  const height = 32;
  const { l0, l1 } = synthesizeWeatherLayers(width, height, 1);
  // Zero out L0 R channel completely while keeping L0 G/B/A active to prove zero cross-channel bleed.
  for (let i = 0; i < l0.byteLength; i += 4) {
    l0[i] = 0;
  }
  const encoded = await encodeWeatherExchangePackage({
    width,
    height,
    layer0: l0,
    layer1: l1,
    quantBits: [6, 6, 6, 5, 6, 8, 6, 6],
    predictor: WEATHER_EXCHANGE_PREDICTOR_AVG,
    deflate: true,
  });
  const decoded = await decodeWeatherExchangePackage(encoded);
  // Constant zero channel encodes as quantBits=0 (0 payload bytes).
  assert.equal(decoded.header.quantBits[0], 0);
  assert.equal(decoded.header.constValues[0], 0);
  assert.equal(decoded.quantizedPlanes[0]?.byteLength, 0);

  const maxAllowed = [0, 3, 3, 5, 3, 0, 3, 3];
  for (let c = 0; c < 8; c++) {
    const src = c < 4 ? l0 : l1;
    const dst = c < 4 ? decoded.layer0.data : decoded.layer1!.data;
    const lane = c & 3;
    let maxErr = 0;
    for (let p = lane; p < src.byteLength; p += 4) {
      const err = Math.abs(src[p]! - dst[p]!);
      if (err > maxErr) {
        maxErr = err;
      }
    }
    assert.ok(maxErr <= maxAllowed[c]!, `channel ${c} maxErr=${maxErr} exceeded ${maxAllowed[c]}`);
  }
});

test('MZWX v1 constant-only frame encodes into 40-byte header with 0 payload bytes', async () => {
  const width = 32;
  const height = 16;
  const l0 = new Uint8Array(new ArrayBuffer(width * height * 4));
  for (let i = 0; i < l0.byteLength; i += 4) {
    l0[i] = 12;
    l0[i + 1] = 34;
    l0[i + 2] = 56;
    l0[i + 3] = 78;
  }
  const encoded = await encodeWeatherExchangePackage({ width, height, layer0: l0, deflate: true });
  assert.equal(encoded.byteLength, WEATHER_EXCHANGE_HEADER_BYTES);
  const decoded = await decodeWeatherExchangePackage(encoded);
  assert.equal(decoded.header.payloadBytes, 0);
  assert.deepEqual(decoded.layer0.data, l0);
});

test('MZWX v1 I-frame + P-frame delta matches standalone keyframe exactly (zero drift, including const->active)', async () => {
  const width = 40;
  const height = 20;
  const f0 = synthesizeWeatherLayers(width, height, 0);
  const f1 = synthesizeWeatherLayers(width, height, 2);
  // Force L1 R (precip) to be constant 0 in keyframe f0, then non-zero in P-frame f1.
  for (let i = 0; i < f0.l1.byteLength; i += 4) {
    f0.l1[i] = 0;
  }
  const quantBits = [6, 6, 6, 5, 6, 8, 6, 6];
  const keyBytes = await encodeWeatherExchangePackage({
    width,
    height,
    layer0: f0.l0,
    layer1: f0.l1,
    quantBits,
    predictor: WEATHER_EXCHANGE_PREDICTOR_AVG,
    deflate: true,
  });
  const keyDecoded = await decodeWeatherExchangePackage(keyBytes);

  const standaloneF1Bytes = await encodeWeatherExchangePackage({
    width,
    height,
    layer0: f1.l0,
    layer1: f1.l1,
    quantBits,
    predictor: WEATHER_EXCHANGE_PREDICTOR_AVG,
    deflate: true,
  });
  const standaloneF1 = await decodeWeatherExchangePackage(standaloneF1Bytes);

  for (const pred of [
    WEATHER_EXCHANGE_PREDICTOR_NONE,
    WEATHER_EXCHANGE_PREDICTOR_SUB,
    WEATHER_EXCHANGE_PREDICTOR_AVG,
  ] as const) {
    const deltaBytes = await encodeWeatherExchangePackage({
      width,
      height,
      layer0: f1.l0,
      layer1: f1.l1,
      quantBits,
      predictor: pred,
      deflate: true,
      deltaBase: keyDecoded,
    });
    const deltaDecoded = await decodeWeatherExchangePackage(deltaBytes, keyDecoded);
    assert.equal(deltaDecoded.header.isDelta, true);
    assert.deepEqual(deltaDecoded.layer0.data, standaloneF1.layer0.data);
    assert.deepEqual(deltaDecoded.layer1?.data, standaloneF1.layer1?.data);
  }
});

test('MZWX v1 strictly rejects malformed headers, missing/nested deltaBase, and truncated/overflow payloads', async () => {
  const { l0 } = synthesizeWeatherLayers(8, 4, 0);
  const valid = await encodeWeatherExchangePackage({ width: 8, height: 4, layer0: l0, deflate: true });
  const keyDecoded = await decodeWeatherExchangePackage(valid);

  // Too small.
  assert.throws(() => parseWeatherExchangeHeader(new Uint8Array(12)), TypeError);

  // Bad magic.
  const badMagic = valid.slice();
  badMagic[0] = 0;
  assert.throws(() => parseWeatherExchangeHeader(badMagic), TypeError);

  // Bad version.
  const badVer = valid.slice();
  badVer[4] = 2;
  assert.throws(() => parseWeatherExchangeHeader(badVer), TypeError);

  // Unknown flags bit.
  const badFlags = valid.slice();
  badFlags[5] = 0x80;
  assert.throws(() => parseWeatherExchangeHeader(badFlags), TypeError);

  // channelCount mismatch.
  const badCh = valid.slice();
  badCh[7] = 8;
  assert.throws(() => parseWeatherExchangeHeader(badCh), TypeError);

  // Non-zero reserved field.
  const badRes = valid.slice();
  new DataView(badRes.buffer).setUint32(36, 1, true);
  assert.throws(() => parseWeatherExchangeHeader(badRes), TypeError);

  // Truncated payload.
  assert.throws(() => parseWeatherExchangeHeader(valid.subarray(0, valid.byteLength - 1)), TypeError);

  // Delta frame without deltaBase or with nested deltaBase.
  const deltaBytes = await encodeWeatherExchangePackage({
    width: 8,
    height: 4,
    layer0: l0,
    deltaBase: keyDecoded,
  });
  await assert.rejects(() => decodeWeatherExchangePackage(deltaBytes), TypeError);
  const deltaDecoded = await decodeWeatherExchangePackage(deltaBytes, keyDecoded);
  await assert.rejects(() => decodeWeatherExchangePackage(deltaBytes, deltaDecoded), TypeError);
});
