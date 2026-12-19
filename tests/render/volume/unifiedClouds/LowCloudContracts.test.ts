import assert from 'node:assert/strict';
import test from 'node:test';

import { defaultUnifiedCloudSettings } from '../../../../src/shared/volume/UnifiedClouds.js';
import {
  CLOUD_LOW3D_SLOT_BUDGET,
  LOW3D_ANCHOR_STEP_METRES,
  LOW3D_BAKE_PARAM_SLOTS,
  LOW3D_BRICK_BUFFER_BYTES,
  LOW3D_BRICK_COUNT,
  LOW3D_FIELD_XY,
  LOW3D_FIELD_Z,
  LOW3D_LEVELS,
  LOW3D_LIGHT_NEAR_OFFSET_M,
  LOW3D_LIGHT_Z,
  LOW3D_MAX_ALT_M,
  LOW3D_PARAMS_BYTES,
  LOW3D_PARAMS_SLOT_STRIDE,
  LOW3D_PLUME_BUFFER_BYTES,
  LOW3D_PLUME_BYTES,
  LOW3D_PLUME_COUNTS_BYTES,
  LOW3D_SKY_AMB_BYTES,
  buildLow3DReferencePlume,
  computeLow3DActiveAltitudeWindow,
  computeLow3DLevelPlacement,
  countLow3DVerticalInsideIntervals,
  createLow3DParamsViews,
  decodeLow3DSignedProfile,
  encodeLow3DSignedProfile,
  evaluateLow3DPlumeProfileM,
  lcHash4u,
  lcHashCell4,
  lcHashU32,
  lcPowerLawRadius,
  lcSeed,
  measureLow3DCrossSectionAreaM2,
  packLow3DParams,
  packLow3DPlume,
  resolveLow3DRegimeParams,
  wrapLow3DRingOffset,
  type Low3DLevelPlacement,
  type Low3DParamsInput,
  type Low3DReferencePlume,
  type Low3DRegimeParams,
} from '../../../../src/render/features/volume/unifiedClouds/lowCloud/LowCloudContracts.js';

const MASK32 = 0xffffffffn;

/** Independent BigInt implementation of WGSL `lcHashU32` (validates u32 wrap semantics of the TS mirror). */
function referenceHashU32(v: number): number {
  let x = BigInt(v >>> 0);
  x = ((x ^ (x >> 16n)) * 0x7feb352dn) & MASK32;
  x = ((x ^ (x >> 15n)) * 0x846ca68bn) & MASK32;
  return Number((x ^ (x >> 16n)) & MASK32);
}

function referenceSeed(cx: number, cy: number, salt: number): number {
  const inner = BigInt(referenceHashU32(((cx | 0) ^ salt) >>> 0));
  const mixed = (inner + BigInt(cy >>> 0) * 0x9e3779b9n) & MASK32;
  return referenceHashU32(Number(mixed));
}

function regimeFor(lowCloudRegime: typeof defaultUnifiedCloudSettings.lowCloudRegime): Low3DRegimeParams {
  return resolveLow3DRegimeParams({
    lowCloudRegime,
    coverage: 0.5,
    baseAltitudeMetres: 1150,
    topAltitudeMetres: 2950,
  });
}

function areaRatio(plume: Low3DReferencePlume, hiFrac: number, loFrac: number): number {
  const lo = measureLow3DCrossSectionAreaM2(plume, plume.lclM + loFrac * plume.heightM, 64);
  const hi = measureLow3DCrossSectionAreaM2(plume, plume.lclM + hiFrac * plume.heightM, 64);
  assert.ok(lo > 0, 'lower cross-section must be non-empty (connected plume body)');
  return hi / lo;
}

function hasOverhangColumn(plume: Low3DReferencePlume): boolean {
  const n = 12;
  for (let iy = -n; iy <= n; iy++) {
    for (let ix = -n; ix <= n; ix++) {
      const x = (ix / n) * plume.radiusM * 1.8 + plume.shearX * plume.heightM * 0.5;
      const y = (iy / n) * plume.radiusM * 1.8 + plume.shearY * plume.heightM * 0.5;
      if (countLow3DVerticalInsideIntervals(plume, x, y, 20) >= 2) {
        return true;
      }
    }
  }
  return false;
}

function basePlacements(): Low3DLevelPlacement[] {
  return LOW3D_LEVELS.map((spec) => computeLow3DLevelPlacement(spec, 1000, -2000, 2, -1));
}

function sampleInput(overrides: Partial<Low3DParamsInput> = {}): Low3DParamsInput {
  return {
    anchorEast: [1, 0, 0],
    anchorNorth: [0, 1, 0],
    anchorUp: [0, 0, 1],
    planetRadiusM: 6360000,
    coverage: 0.54,
    camRelAnchor: [12.5, -40.25, 1500.5],
    obsHeightM: 1500.5,
    levels: basePlacements(),
    regime: regimeFor('cumulusMediocris'),
    windDirX: 0.6,
    windDirY: 0.8,
    sigmaMax: 0.028,
    detailStrength: 0.75,
    debugMode: 1,
    primaryIsSun: true,
    activeLevel: 2,
    stripeStartY: 16,
    stripeCountY: 64,
    fullRebuild: true,
    seedSalt: 0x4c4f5733,
    flags: 3,
    airmassShiftX: 76800.5,
    airmassShiftY: -38400.25,
    elapsedSec: 12.5,
    ...overrides,
  };
}

test('Low3D buffer, texture and level constants match the locked Sprint 1 contract', () => {
  assert.equal(LOW3D_PARAMS_BYTES, 384);
  assert.equal(LOW3D_PLUME_BYTES, 48);
  assert.equal(LOW3D_SKY_AMB_BYTES, 64);
  assert.equal(LOW3D_BRICK_COUNT, 32768);
  assert.equal(LOW3D_BRICK_BUFFER_BYTES, 262144);
  assert.equal(LOW3D_PLUME_COUNTS_BYTES, 16384);
  assert.equal(LOW3D_PLUME_BUFFER_BYTES, 3145728);
  assert.equal(LOW3D_MAX_ALT_M, 6000);
  assert.equal(
    LOW3D_PARAMS_SLOT_STRIDE % 256,
    0,
    'bake slots must honour the 256 B dynamic-offset alignment'
  );
  assert.ok(LOW3D_PARAMS_SLOT_STRIDE >= LOW3D_PARAMS_BYTES);
  assert.ok(
    LOW3D_BAKE_PARAM_SLOTS >= 19,
    'ring must cover 4 env + 4 plume + 4 field + brick + sky + 4 light'
  );

  const expected = [
    {
      fieldZOff: 0,
      fieldZCount: 96,
      voxelXY: 48,
      halfSpanM: 6144,
      sdfBandM: 256,
      lightZOff: 0,
      lightZCount: 48,
    },
    {
      fieldZOff: 96,
      fieldZCount: 64,
      voxelXY: 160,
      halfSpanM: 20480,
      sdfBandM: 512,
      lightZOff: 48,
      lightZCount: 32,
    },
    {
      fieldZOff: 160,
      fieldZCount: 48,
      voxelXY: 512,
      halfSpanM: 65536,
      sdfBandM: 1024,
      lightZOff: 80,
      lightZCount: 24,
    },
    {
      fieldZOff: 208,
      fieldZCount: 48,
      voxelXY: 1600,
      halfSpanM: 204800,
      sdfBandM: 2048,
      lightZOff: 104,
      lightZCount: 24,
    },
  ];
  let fieldZ = 0;
  let lightZ = 0;
  LOW3D_LEVELS.forEach((spec, l) => {
    assert.deepEqual({ ...spec, level: undefined }, { ...expected[l]!, level: undefined });
    assert.equal(spec.halfSpanM, 128 * spec.voxelXY);
    assert.equal(spec.fieldZOff, fieldZ);
    assert.equal(spec.lightZOff, lightZ);
    assert.equal(spec.lightZCount * 2, spec.fieldZCount, 'WGSL lcLightZRange derives light Z as field Z / 2');
    assert.equal(
      LOW3D_ANCHOR_STEP_METRES % spec.voxelXY,
      0,
      'anchor step must be an integer number of voxels'
    );
    fieldZ += spec.fieldZCount;
    lightZ += spec.lightZCount;
  });
  assert.equal(fieldZ, LOW3D_FIELD_Z);
  assert.equal(lightZ, LOW3D_LIGHT_Z);
});

test('CLOUD_LOW3D_SLOT_BUDGET locks the low3d march at 7/16 standalone and 8/16 scene sampled textures', () => {
  const s = CLOUD_LOW3D_SLOT_BUDGET.marchLow3dStandalone;
  const c = CLOUD_LOW3D_SLOT_BUDGET.marchLow3dScene;
  assert.deepEqual(s, { group1Textures: 6, group2Textures: 1, totalSampledTextures: 7 });
  assert.deepEqual(c, { group1Textures: 6, group2Textures: 2, totalSampledTextures: 8 });
  assert.equal(s.group1Textures + s.group2Textures, s.totalSampledTextures);
  assert.equal(c.group1Textures + c.group2Textures, c.totalSampledTextures);
  assert.ok(c.totalSampledTextures <= 9 && c.totalSampledTextures <= 16);
});

test('packLow3DParams writes the exact 96-word Low3DParams layout without touching neighbouring slots', () => {
  const views = createLow3DParamsViews(3, LOW3D_PARAMS_SLOT_STRIDE);
  views.u32.fill(0xdeadbeef);
  const input = sampleInput();
  packLow3DParams(views, LOW3D_PARAMS_SLOT_STRIDE, input);
  const o = LOW3D_PARAMS_SLOT_STRIDE / 4;
  const f = (i: number): number => views.f32[o + i]!;
  const fz = (i: number): number => Math.fround(i);

  assert.deepEqual([f(0), f(1), f(2), f(3)], [1, 0, 0, 6360000]);
  assert.deepEqual([f(4), f(5), f(6), f(7)], [0, 1, 0, 6000]);
  assert.deepEqual([f(8), f(9), f(10), f(11)], [0, 0, 1, fz(0.54)]);
  assert.deepEqual([f(12), f(13), f(14), f(15)], [12.5, -40.25, 1500.5, 1500.5]);
  LOW3D_LEVELS.forEach((spec, l) => {
    const place = input.levels[l]!;
    assert.deepEqual(
      [f(16 + l * 4), f(17 + l * 4), f(18 + l * 4), f(19 + l * 4)],
      [spec.halfSpanM, spec.voxelXY, spec.sdfBandM, fz(1 / spec.fieldZCount)]
    );
    assert.deepEqual(
      [f(32 + l * 4), f(33 + l * 4), f(34 + l * 4), f(35 + l * 4)],
      [place.gxCenterM, place.gyCenterM, place.wrapOffX, place.wrapOffY]
    );
    assert.deepEqual(Array.from(views.i32.subarray(o + 48 + l * 4, o + 52 + l * 4)), [
      place.originCellX,
      place.originCellY,
      spec.fieldZOff,
      spec.fieldZCount,
    ]);
  });
  const r = input.regime;
  assert.deepEqual([f(64), f(65), f(66), f(67)], [r.lclBaseM, r.blDepthM, r.spread, r.slabWeight].map(fz));
  assert.deepEqual([f(68), f(69), f(70), f(71)], [r.wSmall, r.wMed, r.wHero, r.streetStrength].map(fz));
  assert.deepEqual([f(72), f(73), f(74), f(75)], [0.6, 0.8, r.shearMPerM, r.dryStrength].map(fz));
  assert.deepEqual([f(76), f(77), f(78), f(79)], [fz(0.028), 0.75, 1, 1]);
  assert.deepEqual(Array.from(views.u32.subarray(o + 80, o + 84)), [2, 16, 64, 80]);
  assert.deepEqual(Array.from(views.u32.subarray(o + 84, o + 88)), [24, 1, 0x4c4f5733, 3]);
  assert.deepEqual(
    [f(88), f(89), f(90), f(91)],
    [fz(76800.5), fz(-38400.25), 12.5, LOW3D_LIGHT_NEAR_OFFSET_M]
  );
  assert.deepEqual([f(92), f(93), f(94), f(95)], [0, 0, 1, 1]);

  // Neighbouring slot bytes (and the 128 B tail of the written slot) stay untouched.
  assert.ok(views.u32.subarray(0, o).every((v) => v === 0xdeadbeef));
  assert.ok(views.u32.subarray(o + 96, o * 3).every((v) => v === 0xdeadbeef));
  assert.throws(() => packLow3DParams(views, 2, input), RangeError);
  assert.throws(
    () => packLow3DParams(views, 0, sampleInput({ levels: input.levels.slice(0, 3) })),
    RangeError
  );
  assert.throws(() => packLow3DParams(views, 0, sampleInput({ activeLevel: 4 })), RangeError);
});

test('Level placement snaps to 8-voxel bricks, wraps the toroidal ring and keeps world cells on fixed texels', () => {
  assert.equal(wrapLow3DRingOffset(0), 0);
  assert.equal(wrapLow3DRingOffset(-24), 232);
  assert.equal(wrapLow3DRingOffset(-256), 0);
  assert.equal(wrapLow3DRingOffset(264), 8);

  for (const spec of LOW3D_LEVELS) {
    const brickM = 8 * spec.voxelXY;
    const p = computeLow3DLevelPlacement(
      spec,
      -1000.3 * (spec.voxelXY / 48),
      5123.7 * (spec.voxelXY / 48),
      3,
      -2
    );
    assert.equal(Math.abs(p.gxCenterM % brickM), 0);
    assert.equal(Math.abs(p.gyCenterM % brickM), 0);
    const cx = p.gxCenterM / spec.voxelXY;
    const cy = p.gyCenterM / spec.voxelXY;
    assert.equal(p.wrapOffX, ((cx % 256) + 256) % 256);
    assert.equal(p.wrapOffY, ((cy % 256) + 256) % 256);
    assert.equal(p.wrapOffX % 8, 0, 'light ring offset wrapOff / 2 must stay integral');
    assert.equal(p.originCellX, cx + (3 * LOW3D_ANCHOR_STEP_METRES) / spec.voxelXY);
    assert.equal(p.originCellY, cy - (2 * LOW3D_ANCHOR_STEP_METRES) / spec.voxelXY);

    // Contract bake mapping: texX = (ix + wrapOff) & 255 with ix = worldCell - centerCell + 128.
    const q = computeLow3DLevelPlacement(spec, p.gxCenterM + 5 * brickM, p.gyCenterM - 3 * brickM);
    const qx = q.gxCenterM / spec.voxelXY;
    for (let worldCell = cx - 100; worldCell <= cx + 100; worldCell += 7) {
      const texP = (worldCell - cx + 128 + p.wrapOffX) & (LOW3D_FIELD_XY - 1);
      if (Math.abs(worldCell - qx) < 128) {
        const texQ = (worldCell - qx + 128 + q.wrapOffX) & (LOW3D_FIELD_XY - 1);
        assert.equal(texP, texQ, 'a world cell must keep its toroidal texel when the level re-centers');
      }
    }
  }
});

test('lcHashU32 / lcSeed / lcHash4u / lcHashCell4 are bit-exact WGSL mirrors and anchor-shift invariant', () => {
  for (const v of [0, 1, 2, 0x7fffffff, 0x80000000, 0xffffffff, 123456789, 0x9e3779b9]) {
    assert.equal(lcHashU32(v), referenceHashU32(v));
  }
  for (const [cx, cy, salt] of [
    [0, 0, 0],
    [-1, -1, 0x4c4f5733],
    [123456, -98765, 0xa361],
    [-2147483648, 2147483647, 0xffffffff],
  ] as const) {
    assert.equal(lcSeed(cx, cy, salt), referenceSeed(cx, cy, salt));
    const seed = referenceSeed(cx, cy, salt);
    const lanes = [0, 1, 2, 3].map((k) => (referenceHashU32((seed + k) >>> 0) >>> 8) / 16777216);
    assert.deepEqual(lcHashCell4(cx, cy, salt), lanes);
    assert.deepEqual(lcHash4u(seed, 0), lanes);
  }
  const h = lcHash4u(0x1234, 7);
  assert.ok(h.every((x) => x >= 0 && x < 1));
  assert.notDeepEqual(lcHash4u(0x1234, 7), lcHash4u(0x1234, 8));

  // Plume identity depends only on airmass cells: amPos = (gx, gy) + airmassShift. Re-anchoring by one
  // LOW3D_ANCHOR_STEP_METRES moves gx by -step while the shift grows by +step, so every cell hash is identical.
  const cellM = 1400;
  for (let i = 0; i < 64; i++) {
    const gx = -20000 + i * 613.37;
    const gy = 15000 - i * 487.11;
    const shiftA = [3 * LOW3D_ANCHOR_STEP_METRES + 17.25, -LOW3D_ANCHOR_STEP_METRES + 4.5];
    const cellA = [Math.floor((gx + shiftA[0]!) / cellM), Math.floor((gy + shiftA[1]!) / cellM)];
    const gxB = gx - LOW3D_ANCHOR_STEP_METRES;
    const gyB = gy + LOW3D_ANCHOR_STEP_METRES;
    const cellB = [
      Math.floor((gxB + shiftA[0]! + LOW3D_ANCHOR_STEP_METRES) / cellM),
      Math.floor((gyB + shiftA[1]! - LOW3D_ANCHOR_STEP_METRES) / cellM),
    ];
    assert.deepEqual(cellA, cellB);
    assert.deepEqual(lcHashCell4(cellA[0]!, cellA[1]!, 0xb531), lcHashCell4(cellB[0]!, cellB[1]!, 0xb531));
  }
});

test('lcPowerLawRadius samples a bounded, monotone, small-cloud-dominated size spectrum', () => {
  assert.ok(Math.abs(lcPowerLawRadius(0, 120, 450, 1.9) - 120) < 1e-9);
  assert.ok(Math.abs(lcPowerLawRadius(1, 120, 450, 1.9) - 450) < 1e-9);
  assert.ok(Math.abs(lcPowerLawRadius(1, 100, 400, 1) - 400) < 1e-9);
  let prev = 0;
  let belowGeoMean = 0;
  const geoMean = Math.sqrt(120 * 450);
  const n = 2000;
  for (let i = 0; i < n; i++) {
    const r = lcPowerLawRadius((i + 0.5) / n, 120, 450, 1.9);
    assert.ok(r >= 120 && r <= 450);
    assert.ok(r >= prev);
    prev = r;
    if (r < geoMean) {
      belowGeoMean++;
    }
  }
  assert.ok(belowGeoMean / n > 0.6, 'power law must favour small plumes');
  assert.throws(() => lcPowerLawRadius(0.5, 0, 10, 2), RangeError);
});

test('Multi-lobe reference plumes are never cones: A(0.75H)/A(0.25H) >= 0.36 with flat LCL bases', () => {
  const cases = [
    { regime: 'cumulusMediocris', typeCls: 0.55, radius: 700 },
    { regime: 'cumulusCongestus', typeCls: 0.9, radius: 1200 },
    { regime: 'cumulusHumilis', typeCls: 0.15, radius: 350 },
  ] as const;
  for (const c of cases) {
    const regime = regimeFor(c.regime);
    const ratios: number[] = [];
    for (let s = 1; s <= 40; s++) {
      const plume = buildLow3DReferencePlume(s * 7919, c.typeCls, regime, c.radius);
      const ratio = areaRatio(plume, 0.75, 0.25);
      assert.ok(
        ratio >= 0.36,
        `${c.regime} seed ${s}: A(0.75H)/A(0.25H) = ${ratio.toFixed(3)} < 0.36 (cone)`
      );
      // Pinched waists between lobes are desired, but the body must never neck down into a snowman.
      assert.ok(areaRatio(plume, 0.5, 0.25) >= 0.33, `${c.regime} seed ${s}: mid body necks down (snowman)`);
      ratios.push(ratio);

      // Exact flat LCL plane: nothing below the base, solid just above it near the plume axis.
      const below = measureLow3DCrossSectionAreaM2(plume, plume.lclM - 1, 32);
      assert.equal(below, 0, `${c.regime} seed ${s}: density leaked below the LCL plane`);
      assert.ok(evaluateLow3DPlumeProfileM(plume, plume.centerX, plume.centerY, plume.lclM + 15) > 0);
    }
    ratios.sort((a, b) => a - b);
    assert.ok(ratios[ratios.length >> 1]! >= 0.5, `${c.regime} median area ratio must stay >= 0.5`);
  }
});

test('Towering reference plumes contain true overhangs (multi-interval vertical columns)', () => {
  for (const [name, typeCls, radius] of [
    ['cumulusMediocris', 0.55, 700],
    ['cumulusCongestus', 0.9, 1200],
  ] as const) {
    const regime = regimeFor(name);
    let overhangs = 0;
    for (let s = 1; s <= 12; s++) {
      if (hasOverhangColumn(buildLow3DReferencePlume(s * 7919, typeCls, regime, radius))) {
        overhangs++;
      }
    }
    assert.equal(overhangs, 12, `${name}: every towering plume must expose an in-out-in vertical column`);
  }
});

test('packLow3DPlume writes the 48-byte Low3DPlume record with exact metaPack bits', () => {
  const views = createLow3DParamsViews(1, LOW3D_PARAMS_BYTES);
  const plume: Low3DReferencePlume = {
    ...buildLow3DReferencePlume(42, 0.9, regimeFor('cumulusCongestus'), 1000),
    centerX: -1234.5,
    centerY: 678.25,
    spread: 0.5,
    ragged: true,
    hero: true,
    extScale: 2,
    billowBias: 0.25,
  };
  packLow3DPlume(views, 1, plume);
  const o = LOW3D_PLUME_BYTES / 4;
  assert.deepEqual(Array.from(views.f32.subarray(o, o + 4)), [-1234.5, 678.25, plume.lclM, 1000]);
  assert.deepEqual(
    Array.from(views.f32.subarray(o + 4, o + 8)),
    [plume.heightM, plume.lidAltM, plume.shearX, plume.shearY].map((v) => Math.fround(v))
  );
  assert.equal(views.u32[o + 8], 42);
  const meta = views.u32[o + 9]!;
  assert.equal(meta & 0xff, Math.round(0.9 * 255));
  assert.equal((meta >>> 8) & 0xff, Math.round(0.5 * 255));
  assert.equal((meta >>> 16) & 1, 1);
  assert.equal((meta >>> 17) & 1, 1);
  assert.equal(views.f32[o + 10], 1.25, 'extScale clamps to [0.35, 1.25]');
  assert.equal(views.f32[o + 11], 0.25);
  assert.ok(
    views.u32.subarray(0, o).every((v) => v === 0),
    'record 0 must stay untouched'
  );
});

test('resolveLow3DRegimeParams maps WMO regimes to continuous physically ordered controls', () => {
  const base = { coverage: 0.54, baseAltitudeMetres: 1150, topAltitudeMetres: 2950 };
  const med = resolveLow3DRegimeParams({ ...base, lowCloudRegime: 'cumulusMediocris' });
  assert.equal(med.lclBaseM, 1150);
  assert.equal(med.blDepthM, 1350);
  const hum = resolveLow3DRegimeParams({ ...base, lowCloudRegime: 'cumulusHumilis' });
  const con = resolveLow3DRegimeParams({ ...base, lowCloudRegime: 'cumulusCongestus' });
  assert.equal(hum.blDepthM, 520);
  assert.equal(con.blDepthM, 1950);
  assert.ok(hum.blDepthM < med.blDepthM && med.blDepthM < con.blDepthM);
  assert.ok(con.wHero > med.wHero && med.wHero > hum.wHero);
  assert.equal(hum.slabWeight, 0, 'physical Humilis has zero fake stratiform carpet');
  const medCine = resolveLow3DRegimeParams({ ...base, lowCloudRegime: 'cumulusMediocris' }, 'cinematic');
  assert.ok(medCine.slabWeight > med.slabWeight, 'cinematic mode adds broader connected cloud-bank foundation');

  const radiatus = resolveLow3DRegimeParams({ ...base, lowCloudRegime: 'cumulusRadiatus' });
  assert.ok(radiatus.streetStrength > 0.5);
  assert.equal(med.streetStrength, 0);

  const scLow = resolveLow3DRegimeParams({ ...base, lowCloudRegime: 'stratocumulus' });
  assert.ok(scLow.spread > 0.5 && scLow.slabWeight > 0.4);
  const ovLow = resolveLow3DRegimeParams({ ...base, coverage: 0.5, lowCloudRegime: 'stratusOvercast' });
  const ovHigh = resolveLow3DRegimeParams({ ...base, coverage: 0.95, lowCloudRegime: 'stratusOvercast' });
  assert.ok(ovHigh.slabWeight > ovLow.slabWeight && ovHigh.slabWeight === 1);
  assert.equal(ovHigh.dryStrength, 0);

  const high = resolveLow3DRegimeParams({
    lowCloudRegime: 'cumulusCongestus',
    coverage: 0.5,
    baseAltitudeMetres: 3500,
    topAltitudeMetres: 9000,
  });
  assert.ok(high.lclBaseM + high.blDepthM <= LOW3D_MAX_ALT_M - 250, 'lid must stay inside the 6 km clipmap');

  const fromDefaults = resolveLow3DRegimeParams(defaultUnifiedCloudSettings);
  for (const v of Object.values(fromDefaults)) {
    assert.ok(Number.isFinite(v));
  }

  // Dynamic active Z-window concentrates all Z slices into the active cloud band (Carbon P0-2).
  const [humLo, humHi] = computeLow3DActiveAltitudeWindow(hum);
  const [scLo, scHi] = computeLow3DActiveAltitudeWindow(scLow);
  const [conLo, conHi] = computeLow3DActiveAltitudeWindow(con);
  assert.ok(humLo >= 0 && humHi - humLo >= 1200 && humHi - humLo <= 1600, 'Humilis window must stay tight');
  assert.ok(scHi - scLo <= 1800 && scLo <= scLow.lclBaseM - 250 && scHi >= scLow.lclBaseM + scLow.blDepthM + 360);
  assert.ok(conHi - conLo > humHi - humLo && conHi <= LOW3D_MAX_ALT_M);
  const winViews = createLow3DParamsViews(1, LOW3D_PARAMS_BYTES);
  packLow3DParams(winViews, 0, { ...sampleInput(), hWinLoM: humLo, hWinHiM: humHi });
  assert.equal(winViews.f32[94], humLo);
  assert.equal(winViews.f32[95], humHi);
});

test('Signed-profile encoding round-trips inside the narrow band and clamps outside it', () => {
  for (const spec of LOW3D_LEVELS) {
    for (const d of [-spec.sdfBandM * 0.9, -10, 0, 33.3, spec.sdfBandM * 0.75]) {
      const enc = encodeLow3DSignedProfile(d, spec.sdfBandM);
      assert.ok(Math.abs(decodeLow3DSignedProfile(enc, spec.sdfBandM) - d) < 1e-9);
    }
    assert.equal(encodeLow3DSignedProfile(-10 * spec.sdfBandM, spec.sdfBandM), 0);
    assert.equal(encodeLow3DSignedProfile(10 * spec.sdfBandM, spec.sdfBandM), 1);
    assert.equal(encodeLow3DSignedProfile(0, spec.sdfBandM), 0.5);
  }
});
