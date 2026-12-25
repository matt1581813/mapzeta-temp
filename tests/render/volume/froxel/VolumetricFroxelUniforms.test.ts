import test from 'node:test';
import assert from 'node:assert/strict';
import { Ellipsoid, Matrix4 } from '@cesium/core';
import AtmosphereConfiguration from '../../../../src/shared/environment/AtmosphereConfiguration.js';
import {
  readVolumetricFogConfiguration,
  resolveVolumetricFroxelProfile,
} from '../../../../src/shared/volume/VolumetricFog.js';
import {
  VOLUMETRIC_FROXEL_HEADER_FLOATS,
  VOLUMETRIC_FROXEL_SAMPLE_FLOATS,
  VOLUMETRIC_FROXEL_UNIFORM_FLOATS,
  VolumetricFroxelUniforms,
} from '../../../../src/render/features/volume/froxel/VolumetricFroxelUniforms.js';
import type { FrameView } from '../../../../src/render/pipeline/contracts/FrameView.js';
import type { CapturedAtmosphereView } from '../../../../src/render/features/environment/atmosphere/AtmosphereView.js';
import type { NaturalLightSnapshot } from '../../../../src/render/features/environment/lighting/NaturalLightingState.js';

function makeView(pos: [number, number, number]): FrameView {
  return {
    positionWC: { x: pos[0], y: pos[1], z: pos[2] },
    viewMatrix: Matrix4.IDENTITY,
    inverseViewMatrix: Matrix4.clone(Matrix4.IDENTITY),
    projectionMatrix: Matrix4.IDENTITY,
    inverseProjection: Matrix4.fromScale({ x: 0.8, y: 0.45, z: 1 } as never),
    viewProjectionMatrix: Matrix4.IDENTITY,
    relativeViewProjection: Matrix4.IDENTITY,
    depthConvention: 'reverse-z-infinite-perspective',
    viewRevision: 1,
    projectionRevision: 1,
  } as unknown as FrameView;
}

function makeAtmo(pos: [number, number, number], heightKm: number): CapturedAtmosphereView {
  const r = Ellipsoid.WGS84.radii;
  const len = Math.hypot(pos[0], pos[1], pos[2]) || 1;
  return {
    observer: [pos[0] * 0.001, pos[1] * 0.001, pos[2] * 0.001],
    height: heightKm,
    mapScale: [6360 / r.x, 6360 / r.y, 6360 / r.z],
    up: [pos[0] / len, pos[1] / len, pos[2] / len],
    tangentX: [0, 1, 0],
    tangentY: [0, 0, 1],
    viewport: [0, 0, 2560, 1440],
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
  direction: [0.3, 0.9539392, 0],
  color: [1, 0.96, 0.9],
  illuminanceLux: 100000,
  moonDirection: [-0.3, -0.9539392, 0],
  moonPosition: [-2e8, -2e8, 0],
  moonColor: [0.85, 0.9, 1],
  moonIlluminanceLux: 0.35,
};

test('VolumetricFroxelUniforms packs Float64 camera deltas, local ENU fog volumes, and twilight storage scale', () => {
  const uniforms = new VolumetricFroxelUniforms();
  const resolved = AtmosphereConfiguration.resolve(AtmosphereConfiguration.normalize({ enabled: true }));
  const profile = resolveVolumetricFroxelProfile('high');
  const rEq = Ellipsoid.WGS84.radii.x;
  const p0: [number, number, number] = [rEq + 350, 0, 0];
  const cfg = readVolumetricFogConfiguration({
    enabled: true,
    tyndallStrength: 1.4,
    localVolumes: [
      {
        centerWC: [rEq + 450, 1200, 600],
        halfExtentsMetres: [900, 700, 180],
        density: 0.003,
      },
    ],
  });

  // Cold frame 0: cutFlag === 1, localVolume projected to local ENU (East=+Y, North=+Z, Up=+X)
  uniforms.capture({
    displayView: makeView(p0),
    atmosphereView: makeAtmo(p0, 0.35),
    light: sampleLight,
    resolved,
    configuration: cfg,
    profile,
    historyValid: false,
    simTimeSec: 0,
    outputWidth: 2560,
    outputHeight: 1440,
  });
  assert.equal(uniforms.data.length, VOLUMETRIC_FROXEL_UNIFORM_FLOATS);
  assert.equal(uniforms.sampleData.length, VOLUMETRIC_FROXEL_SAMPLE_FLOATS);
  assert.equal(uniforms.data[35], 1.0); // cutFlag
  assert.equal(uniforms.data[55], 1.0); // 1 active local volume
  assert.ok(Math.abs(uniforms.data[VOLUMETRIC_FROXEL_HEADER_FLOATS + 0]! - 1200) < 1e-2);
  assert.ok(Math.abs(uniforms.data[VOLUMETRIC_FROXEL_HEADER_FLOATS + 1]! - 600) < 1e-2);
  assert.ok(Math.abs(uniforms.data[VOLUMETRIC_FROXEL_HEADER_FLOATS + 2]! - 100) < 1e-2);
  assert.equal(uniforms.sampleData[6], 1.0); // activeFlag
  uniforms.settleFrame(true);

  // Frame 1 (stationary): blendAlpha stays at base profile.temporalBlend.
  uniforms.capture({
    displayView: makeView(p0),
    atmosphereView: makeAtmo(p0, 0.35),
    light: sampleLight,
    resolved,
    configuration: cfg,
    profile,
    historyValid: true,
    simTimeSec: 0.016,
    outputWidth: 2560,
    outputHeight: 1440,
  });
  assert.equal(uniforms.data[35], 0.0);
  assert.ok(Math.abs(uniforms.data[39]! - profile.temporalBlend) < 1e-5);
  uniforms.settleFrame(true);

  // Frame 2: move +12.5m East (+Y), -4.25m North (-Z) -> exact Float64 camera delta + adaptive blend boost.
  const p1: [number, number, number] = [rEq + 350, 12.5, -4.25];
  uniforms.capture({
    displayView: makeView(p1),
    atmosphereView: makeAtmo(p1, 0.35),
    light: sampleLight,
    resolved,
    configuration: cfg,
    profile,
    historyValid: true,
    simTimeSec: 0.032,
    outputWidth: 2560,
    outputHeight: 1440,
  });
  assert.equal(uniforms.data[35], 0.0);
  assert.ok(Math.abs(uniforms.data[36]! - 0) < 1e-4);
  assert.ok(Math.abs(uniforms.data[37]! - 12.5) < 1e-4);
  assert.ok(Math.abs(uniforms.data[38]! - -4.25) < 1e-4);
  assert.ok(uniforms.data[39]! > profile.temporalBlend && uniforms.data[39]! <= 0.45);
});
