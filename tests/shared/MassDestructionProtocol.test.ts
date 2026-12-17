import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian3 } from '@cesium/core';
import {
  deriveTornadoPhysicsFromWindSpeed,
  getTornadoEfRating,
  readMassDestructionOptions,
  readMassDestructionRuntimePatch,
} from '../../src/shared/destruction/MassDestructionProtocol.js';
import { readFeatureTransformProgramOptions } from '../../src/shared/protocol/FeatureTransformProgramProtocol.js';
import {
  assembleFeatureTransformShader,
  validateUserFeatureWgsl,
} from '../../src/render/features/featureTransform/FeatureTransformShaderCompiler.js';
import {
  buildSharpGlassShardTemplates,
  GPU_SHATTER_MAX_SHARDS,
} from '../../src/render/features/fracture/GpuShatterPass.js';
import {
  MASS_DESTRUCTION_HELPERS_WGSL,
  MASS_DESTRUCTION_INIT_WGSL,
  MASS_DESTRUCTION_STEP_WGSL,
  MASS_DESTRUCTION_UNIFORM_SCHEMA,
  buildMassDestructionUniforms,
  patchMassDestructionUniforms,
} from '../../src/main/destruction/presets/massDestructionShader.js';

test('readMassDestructionOptions applies full-building 100% defaults and validates boundaries', () => {
  const defaults = readMassDestructionOptions();
  assert.equal(defaults.effect, 'tornado');
  assert.equal(defaults.granularity, 'feature');
  assert.equal(defaults.target.materialFilter, 'glass');
  assert.equal(defaults.target.scope, 'building');
  assert.equal(defaults.target.detachRatio, 1.0);
  assert.deepEqual(defaults.target.heightRange, [0, 560]);
  assert.equal(defaults.detachment.mode, 'progressive');
  assert.equal(defaults.physics.windSpeed, 85);
  assert.ok(defaults.detachment.sweepSpeed >= 12 && defaults.detachment.sweepSpeed <= 38);
  assert.equal(defaults.detachment.stripRadius, 36);
  assert.equal(defaults.detachment.stripBandHeight, 80);
  assert.equal(defaults.physics.gravityScale, 2.0);
  assert.deepEqual(defaults.physics.centerOffset, [0, 0]);
  assert.equal(defaults.physics.funnelSpread, 1.5);
  assert.equal(defaults.physics.coreRadius, 44);
  assert.equal(defaults.streamlines.enabled, true);
  assert.equal(defaults.streamlines.count, 280);
  assert.equal(defaults.shatter.maxActiveShards, 480);

  // Verify meteorological EF rating & monotonic dynamic-pressure physics scaling
  assert.equal(getTornadoEfRating(55), 'EF2');
  assert.equal(getTornadoEfRating(68), 'EF3');
  assert.equal(getTornadoEfRating(85), 'EF4');
  assert.equal(getTornadoEfRating(105), 'EF5');
  const ef3 = deriveTornadoPhysicsFromWindSpeed(68, 2.0);
  const ef4 = deriveTornadoPhysicsFromWindSpeed(85, 2.0);
  const ef5 = deriveTornadoPhysicsFromWindSpeed(105, 2.0);
  const extreme = deriveTornadoPhysicsFromWindSpeed(135, 2.0);
  assert.ok(ef3.swirlStrength < ef4.swirlStrength && ef4.swirlStrength < ef5.swirlStrength);
  assert.ok(ef3.upwardLift < ef4.upwardLift && ef4.upwardLift < ef5.upwardLift);
  assert.ok(ef3.windThreshold > ef4.windThreshold && ef4.windThreshold > ef5.windThreshold);
  assert.ok(ef3.sweepSpeed >= 12 && extreme.sweepSpeed <= 38);

  const blastDefaults = readMassDestructionOptions({ effect: 'blast', granularity: 'hybrid' });
  assert.equal(blastDefaults.detachment.mode, 'instant');
  assert.equal(blastDefaults.granularity, 'hybrid');
  assert.equal(blastDefaults.streamlines.enabled, false);

  assert.throws(() => readMassDestructionOptions({ granularity: 'mesh' as never }), TypeError);
  assert.throws(() => readMassDestructionOptions({ target: { detachRatio: 1.5 } }), RangeError);
  assert.throws(() => readMassDestructionOptions({ target: { heightRange: [300, 100] } }), RangeError);
  assert.throws(() => readMassDestructionOptions({ detachment: { sweepSpeed: 0 } }), RangeError);
  assert.throws(() => readMassDestructionOptions({ physics: { centerOffset: [999, 0] } }), RangeError);
  assert.throws(() => readMassDestructionOptions({ physics: { funnelSpread: 4.0 } }), RangeError);
  assert.throws(() => readMassDestructionOptions({ streamlines: { count: 4096 } }), RangeError);
  assert.throws(() => readMassDestructionOptions({ unknownField: 1 } as never), TypeError);
});

test('buildMassDestructionUniforms constructs an orthonormal ENU basis and patches cleanly', () => {
  const origin = Cartesian3.fromDegrees(116.459, 39.912, 0);
  const opts = readMassDestructionOptions({
    effect: 'tornado',
    granularity: 'feature',
    originEcef: [origin.x, origin.y, origin.z],
    target: { detachRatio: 1.0, heightRange: [0, 540] },
    detachment: { mode: 'progressive', sweepSpeed: 28 },
    physics: { gravityScale: 2.0 },
  });
  const uniforms = buildMassDestructionUniforms(opts, true);
  assert.equal(uniforms.basisEast[3], 1);
  const [ex, ey, ez] = uniforms.basisEast;
  const [nx, ny, nz] = uniforms.basisNorth;
  const [ux, uy, uz] = uniforms.basisUp;
  assert.ok(Math.abs(Math.hypot(ex, ey, ez) - 1) < 1e-6);
  assert.ok(Math.abs(Math.hypot(nx, ny, nz) - 1) < 1e-6);
  assert.ok(Math.abs(Math.hypot(ux, uy, uz) - 1) < 1e-6);
  assert.ok(Math.abs(ex * nx + ey * ny + ez * nz) < 1e-6);
  assert.ok(Math.abs(ex * ux + ey * uy + ez * uz) < 1e-6);
  assert.ok(Math.abs(nx * ux + ny * uy + nz * uz) < 1e-6);
  // Right-handed check: east x north == up
  const cx = ey * nz - ez * ny;
  const cy = ez * nx - ex * nz;
  const cz = ex * ny - ey * nx;
  assert.ok(Math.hypot(cx - ux, cy - uy, cz - uz) < 1e-5);
  assert.equal(uniforms.targetSpec[1], 1.0);
  assert.equal(uniforms.simControl[3], 1);

  const patch = readMassDestructionRuntimePatch({
    windEnabled: false,
    gravityScale: 3.0,
    detachRatio: 0.75,
    detachmentMode: 'instant',
    sweepSpeed: 32,
    centerOffset: [80, -45],
    funnelSpread: 2.2,
    coreRadius: 62,
    orbitRadius: 0,
    streamlineEnabled: true,
    streamlineCount: 720,
    streamlineWidth: 2.1,
    streamlineSpeedMin: 35,
    streamlineSwirlTurns: 1.6,
    materialId: 'temperedGlass',
    materialBondFactor: 1.8,
    materialRestitution: 0.38,
    materialFriction: 0.42,
    materialSlot: 1,
    materialDensityTons: 2.5,
    materialDragScale: 1.14,
  });
  const updated = patchMassDestructionUniforms(uniforms, opts.effect, patch);
  assert.equal(updated.simControl[3], 0);
  assert.ok(Math.abs(updated.simControl[0] - 29.43) < 0.01);
  assert.equal(updated.targetSpec[1], 0.75);
  assert.equal(updated.detachSpec[0], 1);
  assert.equal(updated.detachSpec[2], 32);
  assert.deepEqual(updated.vortexShape, [80, -45, 2.2, 62]);
  assert.equal(updated.vortexGeom[0], 0);
  assert.deepEqual(updated.streamlineSpec, [720, 2.1, 0.62, 1.6]);
  assert.equal(updated.streamlineColor[0], 35);
  assert.equal(updated.streamlineColor[3], 1.14);
  assert.equal(updated.shatterSpec[3], 2.5);
  assert.deepEqual(updated.materialPhys, [1.8, 0.38, 0.42, 1]);
});

test('Mass destruction WGSL passes safe-subset validation and stateful shader assembly', () => {
  const helperDiags = validateUserFeatureWgsl(MASS_DESTRUCTION_HELPERS_WGSL, 'helpers');
  const initDiags = validateUserFeatureWgsl(MASS_DESTRUCTION_INIT_WGSL, 'init');
  const stepDiags = validateUserFeatureWgsl(MASS_DESTRUCTION_STEP_WGSL, 'wgsl');
  assert.deepEqual(helperDiags, []);
  assert.deepEqual(initDiags, []);
  assert.deepEqual(stepDiags, []);

  const opts = readMassDestructionOptions({ effect: 'tornado', granularity: 'feature' });
  const initialUniforms = buildMassDestructionUniforms(opts, true);
  const programOpts = readFeatureTransformProgramOptions({
    id: 'test-mass-destruction',
    mode: 'stateful',
    stateVec4s: 4,
    boundsPolicy: 'refit',
    autoSleep: true,
    uniforms: MASS_DESTRUCTION_UNIFORM_SCHEMA,
    initialUniforms: initialUniforms as unknown as Record<string, readonly number[]>,
    helpersWgsl: MASS_DESTRUCTION_HELPERS_WGSL,
    initWgsl: MASS_DESTRUCTION_INIT_WGSL,
    wgsl: MASS_DESTRUCTION_STEP_WGSL,
  });
  assert.equal(programOpts.uniformLayout.byteLength, 240);
  assert.equal(programOpts.stateVec4s, 4);
  assert.equal(GPU_SHATTER_MAX_SHARDS, 262144);
  const templates = buildSharpGlassShardTemplates();
  assert.equal(templates.length, 10 * 60 * 8);
  assert.ok(templates.every((v) => Number.isFinite(v)));

  const assembled = assembleFeatureTransformShader(programOpts);
  assert.equal(assembled.mode, 'stateful');
  assert.match(assembled.code, /fn initStatefulFeatures\(/);
  assert.match(assembled.code, /fn stepStatefulFeatures\(/);
  assert.match(assembled.code, /fn repairStatefulMatrices\(/);
  assert.match(assembled.code, /struct UserUniforms \{/);
  assert.match(assembled.code, /basisEast: vec4f,/);
  assert.match(assembled.code, /materialPhys: vec4f,/);
  // Bug #2 regression guard: verify 0-capacity and queue-overflow rollback + matSlot packing without struct select().
  assert.match(assembled.code, /_mz_spawnQueue\.capacity > 0u/);
  assert.match(assembled.code, /evSlot < _mz_spawnQueue\.capacity/);
  assert.match(assembled.code, /curState = prevState;/);
  assert.match(assembled.code, /\(\(spawnMatSlot & 0xffu\) << 24u\)/);
  assert.doesNotMatch(assembled.code, /select\(defaultFeatureOutput\(\)/);
});
