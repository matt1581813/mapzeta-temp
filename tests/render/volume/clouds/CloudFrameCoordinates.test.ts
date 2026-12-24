import test from 'node:test';
import assert from 'node:assert/strict';
import { Ellipsoid, Matrix4 } from '@cesium/core';
import {
  CLOUD_SCENE_UNIFORM_FLOATS,
  CLOUD_UNIFORM_FLOATS,
  CloudFrameCoordinates,
  computeLocalEnuBasis,
} from '../../../../src/render/features/volume/clouds/CloudFrameCoordinates.js';
import {
  CLOUD_HIGH_SHELL_HEADER_FLOATS,
  CLOUD_HIGH_SHELL_UNIFORM_FLOATS,
  CloudHighShellUniforms,
} from '../../../../src/render/features/volume/clouds/CloudShellUniforms.js';
import { CLOUD_SHELL_KERNEL_ID, CLOUD_SHELL_UNIFORM_FLOATS } from '../../../../src/shared/volume/CloudShellCatalog.js';
import { readCloudConfiguration } from '../../../../src/shared/volume/Clouds.js';
import AtmosphereConfiguration from '../../../../src/shared/environment/AtmosphereConfiguration.js';
import type { FrameView } from '../../../../src/render/pipeline/contracts/FrameView.js';
import type { CapturedAtmosphereView } from '../../../../src/render/features/environment/atmosphere/AtmosphereView.js';
import type { NaturalLightSnapshot } from '../../../../src/render/features/environment/lighting/NaturalLightingState.js';

function makeFrameView(pos: [number, number, number]): FrameView {
  const invView = Matrix4.clone(Matrix4.IDENTITY);
  const invProj = Matrix4.fromScale({ x: 0.8, y: 0.45, z: 1 } as never);
  return {
    positionWC: { x: pos[0], y: pos[1], z: pos[2] } as FrameView['positionWC'],
    viewMatrix: Matrix4.IDENTITY,
    inverseViewMatrix: invView,
    projectionMatrix: Matrix4.IDENTITY,
    inverseProjection: invProj,
    viewProjectionMatrix: Matrix4.IDENTITY,
    relativeViewProjection: Matrix4.IDENTITY,
    depthConvention: 'reverse-z-infinite-perspective',
    viewRevision: 1,
    projectionRevision: 1,
  } as unknown as FrameView;
}

function makeAtmoView(pos: [number, number, number], heightKm: number): CapturedAtmosphereView {
  const r = Ellipsoid.WGS84.radii;
  const len = Math.hypot(pos[0], pos[1], pos[2]) || 1;
  return {
    observer: [pos[0] * 0.001, pos[1] * 0.001, pos[2] * 0.001],
    height: heightKm,
    mapScale: [6360 / r.x, 6360 / r.y, 6360 / r.z],
    up: [pos[0] / len, pos[1] / len, pos[2] / len],
    tangentX: [0, 1, 0],
    tangentY: [0, 0, 1],
    viewport: [0, 0, 1280, 720],
    orthographic: false,
    inverseProjection: Array.from(Matrix4.IDENTITY),
    inverseViewRotation: Array.from(Matrix4.IDENTITY),
    radii: [r.x, r.y, r.z],
    bottomRadius: 6360,
    ecef: pos,
    sourceViewRevision: 1,
    sourceProjectionRevision: 1,
  } as unknown as CapturedAtmosphereView;
}

const sampleLight: NaturalLightSnapshot = {
  revision: 1,
  solar: true,
  direction: [0.5, 0.5, 0.70710678],
  color: [1, 0.98, 0.95],
  illuminanceLux: 110000,
  moonDirection: [-0.5, -0.5, -0.70710678],
  moonPosition: [-2e8, -2e8, -2.8e8],
  moonColor: [0.8, 0.85, 1],
  moonIlluminanceLux: 0.2,
};

test('computeLocalEnuBasis yields orthonormal right-handed ENU at equator, mid-lat, and poles', () => {
  const cases: readonly (readonly [number, number, number])[] = [
    [1, 0, 0],
    [0, 1, 0],
    [0.5, 0.5, Math.SQRT1_2],
    [0, 0, 1],
    [0, 0, -1],
  ];
  const east = new Float64Array(3);
  const north = new Float64Array(3);
  for (const up of cases) {
    computeLocalEnuBasis(up, east, north);
    const eLen = Math.hypot(east[0]!, east[1]!, east[2]!);
    const nLen = Math.hypot(north[0]!, north[1]!, north[2]!);
    assert.ok(Math.abs(eLen - 1) < 1e-12);
    assert.ok(Math.abs(nLen - 1) < 1e-12);
    assert.ok(Math.abs(east[0]! * up[0] + east[1]! * up[1] + east[2]! * up[2]) < 1e-12);
    assert.ok(Math.abs(north[0]! * up[0] + north[1]! * up[1] + north[2]! * up[2]) < 1e-12);
    assert.ok(Math.abs(east[0]! * north[0]! + east[1]! * north[1]! + east[2]! * north[2]!) < 1e-12);
    // Right-handed check: cross(east, north) === up
    const cx = east[1]! * north[2]! - east[2]! * north[1]!;
    const cy = east[2]! * north[0]! - east[0]! * north[2]!;
    const cz = east[0]! * north[1]! - east[1]! * north[0]!;
    assert.ok(Math.hypot(cx - up[0], cy - up[1], cz - up[2]) < 1e-12);
  }
});

test('CloudFrameCoordinates enforces transaction settlement, continuous Float64 anchor drift, and teleport cut', () => {
  const coords = new CloudFrameCoordinates();
  const resolved = AtmosphereConfiguration.resolve(AtmosphereConfiguration.normalize({ enabled: true }));
  const cfg = readCloudConfiguration({ enabled: true, horizontalScale: 1.0, goldenRimStrength: 1.4, goldenRimWidth: 0.75 });
  const rEq = Ellipsoid.WGS84.radii.x;

  // Frame 0: initial cold frame sets temporalResetFlag = 1 and constant historyScale = 1.0
  const p0: [number, number, number] = [rEq + 500, 0, 0];
  coords.capture({
    displayView: makeFrameView(p0),
    rasterView: makeFrameView(p0),
    atmosphereView: makeAtmoView(p0, 0.5),
    light: sampleLight,
    resolved,
    configuration: cfg,
    width: 1280,
    height: 720,
    simTimeSec: 1.0,
    hasHorizon: false,
  });
  assert.equal(coords.cloudUniforms.length, CLOUD_UNIFORM_FLOATS);
  assert.equal(coords.sceneUniforms.length, CLOUD_SCENE_UNIFORM_FLOATS);
  assert.equal(coords.cloudUniforms[31], 1.0); // constant historyScale
  assert.equal(coords.cloudUniforms[43], 1); // cut on cold frame 0
  assert.equal(coords.cloudUniforms[59], 65536.0); // SCENE_RADIANCE_DIVISOR
  assert.ok(Math.abs(coords.cloudUniforms[23]! - 1.4) < 1e-5);
  assert.ok(Math.abs(coords.cloudUniforms[107]! - 0.75) < 1e-5);

  // Discarded frame 0 must NOT advance committed predecessor
  coords.settleFrame(false);
  assert.equal(coords.cutPending, true);

  // Accepted frame 0 commits state
  coords.settleFrame(true);
  assert.equal(coords.cutPending, false);

  // Frame 1: move +200 m East (+Y at [rEq, 0, 0]) and +100 m North (+Z) -> smooth drift, cut === 0
  const p1: [number, number, number] = [rEq + 500, 200, 100];
  coords.capture({
    displayView: makeFrameView(p1),
    rasterView: makeFrameView(p1),
    atmosphereView: makeAtmoView(p1, 0.5),
    light: sampleLight,
    resolved,
    configuration: cfg,
    width: 1280,
    height: 720,
    simTimeSec: 1.016,
    hasHorizon: false,
  });
  assert.equal(coords.cloudUniforms[43], 0);
  assert.ok(Math.abs(coords.anchorEastMetres - 200) < 1e-2);
  assert.ok(Math.abs(coords.anchorNorthMetres - 100) < 1e-2);
  coords.settleFrame(true);

  // Frame 2: teleport > 50 km -> triggers cut and resets local anchor cleanly
  const p2: [number, number, number] = [rEq + 500, 80000, 0];
  coords.capture({
    displayView: makeFrameView(p2),
    rasterView: makeFrameView(p2),
    atmosphereView: makeAtmoView(p2, 0.5),
    light: sampleLight,
    resolved,
    configuration: cfg,
    width: 1280,
    height: 720,
    simTimeSec: 1.032,
    hasHorizon: false,
  });
  assert.equal(coords.cloudUniforms[43], 1);
  assert.equal(coords.cutReason, 'teleport');
  assert.equal(coords.anchorEastMetres, 0);
  assert.equal(coords.anchorNorthMetres, 0);
});

test('CloudFrameCoordinates decays historyTrustCap and bursts field cache on config or sun-angle jumps with rollback safety', () => {
  const coords = new CloudFrameCoordinates();
  const resolved = AtmosphereConfiguration.resolve(AtmosphereConfiguration.normalize({ enabled: true }));
  const cfg1 = readCloudConfiguration({ enabled: true, coverage: 0.45 });
  const cfg2 = readCloudConfiguration({ enabled: true, coverage: 0.75, frontStrength: 0.8 });
  const p0: [number, number, number] = [Ellipsoid.WGS84.radii.x + 350, 0, 0];

  // Cold frame 0
  coords.capture({
    displayView: makeFrameView(p0),
    rasterView: makeFrameView(p0),
    atmosphereView: makeAtmoView(p0, 0.35),
    light: sampleLight,
    resolved,
    configuration: cfg1,
    width: 1024,
    height: 576,
    simTimeSec: 0,
    hasHorizon: false,
  });
  assert.equal(coords.fieldBurstNeeded, true);
  assert.equal(coords.cloudUniforms[67], 1.0);
  coords.settleFrame(true);

  // Steady frame 1: no burst, full historyTrustCap = 1.0
  coords.capture({
    displayView: makeFrameView(p0),
    rasterView: makeFrameView(p0),
    atmosphereView: makeAtmoView(p0, 0.35),
    light: sampleLight,
    resolved,
    configuration: cfg1,
    width: 1024,
    height: 576,
    simTimeSec: 0.016,
    hasHorizon: false,
  });
  assert.equal(coords.cloudUniforms[43], 0);
  assert.equal(coords.fieldBurstNeeded, false);
  assert.equal(coords.cloudUniforms[67], 1.0);
  coords.settleFrame(true);

  // Config change on frame 2: soft decay (0.35) + field burst, rolled back first
  coords.capture({
    displayView: makeFrameView(p0),
    rasterView: makeFrameView(p0),
    atmosphereView: makeAtmoView(p0, 0.35),
    light: sampleLight,
    resolved,
    configuration: cfg2,
    width: 1024,
    height: 576,
    simTimeSec: 0.032,
    hasHorizon: false,
  });
  assert.equal(coords.cloudUniforms[43], 0);
  assert.equal(coords.fieldBurstNeeded, true);
  assert.ok(Math.abs(coords.cloudUniforms[67]! - 0.35) < 1e-5);
  assert.ok(Math.abs(coords.cloudUniforms[108]! - 0.8) < 1e-5);

  // Rollback must not commit cfg2 prematurely
  coords.settleFrame(false);
  coords.capture({
    displayView: makeFrameView(p0),
    rasterView: makeFrameView(p0),
    atmosphereView: makeAtmoView(p0, 0.35),
    light: sampleLight,
    resolved,
    configuration: cfg2,
    width: 1024,
    height: 576,
    simTimeSec: 0.048,
    hasHorizon: false,
  });
  assert.equal(coords.fieldBurstNeeded, true);
  assert.ok(Math.abs(coords.cloudUniforms[67]! - 0.35) < 1e-5);
  coords.settleFrame(true);

  // Rapid solar angle jump (> 1.8 deg) on frame 3 also triggers soft decay + field burst
  const jumpedLight: NaturalLightSnapshot = {
    ...sampleLight,
    direction: [0.0, 0.70710678, 0.70710678],
  };
  coords.capture({
    displayView: makeFrameView(p0),
    rasterView: makeFrameView(p0),
    atmosphereView: makeAtmoView(p0, 0.35),
    light: jumpedLight,
    resolved,
    configuration: cfg2,
    width: 1024,
    height: 576,
    simTimeSec: 0.064,
    hasHorizon: false,
  });
  assert.equal(coords.cloudUniforms[43], 0);
  assert.equal(coords.fieldBurstNeeded, true);
  assert.ok(Math.abs(coords.cloudUniforms[67]! - 0.35) < 1e-5);
  coords.settleFrame(true);

  // Subsequent steady frame returns to 1.0 trust and sliced cache cadence
  coords.capture({
    displayView: makeFrameView(p0),
    rasterView: makeFrameView(p0),
    atmosphereView: makeAtmoView(p0, 0.35),
    light: jumpedLight,
    resolved,
    configuration: cfg2,
    width: 1024,
    height: 576,
    simTimeSec: 0.08,
    hasHorizon: false,
  });
  assert.equal(coords.fieldBurstNeeded, false);
  assert.equal(coords.cloudUniforms[67], 1.0);
});

test('CloudHighShellUniforms packs Float64 Mercator/polar phases and active bounds cleanly', () => {
  const uniforms = new CloudHighShellUniforms();
  const resolved = AtmosphereConfiguration.resolve(AtmosphereConfiguration.normalize({ enabled: true }));
  const cfg = readCloudConfiguration({
    enabled: true,
    midLayer: { enabled: true, type: 'synopticMid', altitudeMetres: 5400, coverage: 0.56 },
    highLayer: { enabled: true, type: 'cirrusJet', altitudeMetres: 9400, coverage: 0.62 },
  });
  const rEq = Ellipsoid.WGS84.radii.x;
  const p0: [number, number, number] = [rEq * Math.SQRT1_2, 0, rEq * Math.SQRT1_2];

  // Streaming state (neither slot ready yet) -> inactive
  const pending = uniforms.capture({
    displayView: makeFrameView(p0),
    resolved,
    configuration: cfg,
    up: [Math.SQRT1_2, 0, Math.SQRT1_2],
    east: [0, 1, 0],
    north: [-Math.SQRT1_2, 0, Math.SQRT1_2],
    altitudeMetres: 350,
    simTimeSec: 12,
    shaderTier: 2,
    outputWidth: 2560,
    internalWidth: 768,
    shellWidth: 1280,
    shellHeight: 720,
    midReadySlot: undefined,
    highReadySlot: undefined,
  });
  assert.equal(uniforms.data.length, CLOUD_HIGH_SHELL_UNIFORM_FLOATS);
  assert.equal(pending.anyActive, false);
  assert.equal(pending.activeCount, 0);

  // Both slots ready (sharing deduplicated synoptic slot 0)
  const ready = uniforms.capture({
    displayView: makeFrameView(p0),
    resolved,
    configuration: cfg,
    up: [Math.SQRT1_2, 0, Math.SQRT1_2],
    east: [0, 1, 0],
    north: [-Math.SQRT1_2, 0, Math.SQRT1_2],
    altitudeMetres: 350,
    simTimeSec: 12,
    shaderTier: 2,
    outputWidth: 2560,
    internalWidth: 768,
    shellWidth: 1280,
    shellHeight: 720,
    midReadySlot: 0,
    highReadySlot: 0,
  });
  assert.equal(ready.anyActive, true);
  assert.equal(ready.activeCount, 2);
  assert.ok(ready.minShellBotMetres > 4000 && ready.minShellBotMetres < 5000);
  assert.ok(ready.maxShellTopMetres > 10000);
  const slot0Off = CLOUD_HIGH_SHELL_HEADER_FLOATS;
  const slot1Off = slot0Off + CLOUD_SHELL_UNIFORM_FLOATS;
  assert.equal(uniforms.data[slot0Off + 0], 5400);
  assert.equal(uniforms.data[slot0Off + 3], CLOUD_SHELL_KERNEL_ID.synopticMixed);
  assert.equal(uniforms.data[slot1Off + 0], 9400);
  assert.equal(uniforms.data[slot1Off + 3], CLOUD_SHELL_KERNEL_ID.iceVeil);
  // Phases stay strictly normalized in [0, 1)
  assert.ok(uniforms.data[slot0Off + 8]! >= 0 && uniforms.data[slot0Off + 8]! < 1);
  assert.ok(uniforms.data[slot1Off + 8]! >= 0 && uniforms.data[slot1Off + 8]! < 1);
});

test('CloudFrameCoordinates modulates dynamic storageDivisor near twilight to prevent FP16 underflow', () => {
  const coords = new CloudFrameCoordinates();
  const resolved = AtmosphereConfiguration.resolve(AtmosphereConfiguration.normalize({ enabled: true }));
  const cfg = readCloudConfiguration({ enabled: true });
  const rEq = Ellipsoid.WGS84.radii.x;
  const p0: [number, number, number] = [rEq + 350, 0, 0]; // local up = [1, 0, 0]

  // Noon (sunMu = 0.5): full activeLux * 0.25 = 27500
  coords.capture({
    displayView: makeFrameView(p0),
    rasterView: makeFrameView(p0),
    atmosphereView: makeAtmoView(p0, 0.35),
    light: { ...sampleLight, direction: [0.5, 0.8660254, 0] },
    resolved,
    configuration: cfg,
    width: 768,
    height: 432,
    simTimeSec: 0,
    hasHorizon: false,
    useDynamicStorageScale: true,
  });
  const noonDivisor = coords.cloudUniforms[59]!;
  assert.ok(Math.abs(noonDivisor - 27500) < 1e-2);
  coords.settleFrame(true);

  // Civil twilight (sunMu = -0.026): scales down >50x out of FP16 subnormals with continuous historyScale
  coords.capture({
    displayView: makeFrameView(p0),
    rasterView: makeFrameView(p0),
    atmosphereView: makeAtmoView(p0, 0.35),
    light: { ...sampleLight, direction: [-0.026, 0.9996619, 0] },
    resolved,
    configuration: cfg,
    width: 768,
    height: 432,
    simTimeSec: 0.016,
    hasHorizon: false,
    useDynamicStorageScale: true,
  });
  const duskDivisor = coords.cloudUniforms[59]!;
  assert.ok(duskDivisor > 50 && duskDivisor < 500, `expected twilight divisor in (50, 500), got ${duskDivisor}`);
  assert.equal(coords.cloudUniforms[43], 0); // continuous, no hard temporal cut
  assert.ok(Math.abs(coords.cloudUniforms[31]! - noonDivisor / duskDivisor) < 1e-2);
});
