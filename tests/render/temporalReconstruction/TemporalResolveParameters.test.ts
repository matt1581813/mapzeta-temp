import test from 'node:test';
import assert from 'node:assert/strict';
import { Matrix4 } from '@cesium/core';
import { Camera } from '../../../src/render/scene/Camera.js';
import { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
import type { TemporalHistoryOwner } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
import {
  TemporalResolveParameters,
  temporalResolveUniforms,
} from '../../../src/render/features/temporalReconstruction/TemporalResolveParameters.js';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import { TemporalJitter } from '../../../src/render/features/temporalReconstruction/TemporalJitter.js';
import {
  temporalCurrentTranslucency,
  temporalPreviousTranslucency,
} from '../../../src/render/features/temporalReconstruction/shaders/temporalSurfaceEncoding.js';

/**
 * @private Mock only native texture ownership; use actual Camera,history and parameter packing.
 */
function _history(): TemporalHistory {
  const owner: TemporalHistoryOwner = {
    deviceGeneration: 1,
    destroyed: false,
    device: { limits: { maxTextureDimension2D: 8192 } },
    createTextureResource() {
      return {} as GPUTexture;
    },
    createTextureView() {
      return {} as GPUTextureView;
    },
    releaseTextureResource() {},
  };
  return new TemporalHistory(owner, { width: 640, height: 360 });
}

/** Original ResolveStage spec: retained192byte ABI,current/prior jitter and previous near/far survive repeated encoding. */
test('original TemporalResolve retains ABI storage and writes accepted previous jitter/depth', () => {
  const h = _history();
  const camera = new Camera(640, 360);
  const p = new TemporalResolveParameters(h, {
    depthRelativeTolerance: 0.01,
    depthAbsoluteTolerance: 0.05,
    historyClampGamma: 1.25,
  });
  const packer = new UniformPacker(temporalResolveUniforms);
  const writer = packer.createPreparedWriter(p.values);
  const values = p.values;
  h.beginFrame(camera.frameView, new Float64Array([0.1, 0.2]), 0, 15, 2, undefined);
  h.settleFrame(true);
  h.beginFrame(camera.frameView, new Float64Array([0.3, 0.4]), 16, 15, 3, undefined);
  p.update(camera.frameView, 0.04, 1, 2, 0);
  writer.write();
  const floats = new Float32Array(writer.bytes.buffer, writer.bytes.byteOffset, 48);
  assert.equal(packer.getLayout().blockSize, 192);
  assert.equal(writer.bytes.byteLength, 192);
  for (let index = 0; index < 4; index++) {
    assert.ok(Math.abs(floats[32 + index]! - [0.3, 0.4, 0.1, 0.2][index]!) < 1e-6);
  }
  assert.deepEqual(Array.from(floats.slice(42, 44)), [2, 0]);
  // Same accepted unjittered pose sets the stationary bit independently of the raster jitter.
  assert.deepEqual(Array.from(floats.slice(44, 48)), [1.25, 1, 2, 16]);
  const matrices = [values.inverseProjection, values.reprojection];
  const jitter = values.jitter;
  p.update(camera.frameView, 0.04, 1, 2, 0);
  assert.equal(p.values, values);
  assert.equal(values.inverseProjection, matrices[0]);
  assert.equal(values.reprojection, matrices[1]);
  assert.equal(values.jitter, jitter);
  h.settleFrame(false);
  h.destroy();
});

/** Raster inverse must be actual jittered input;previous projection remains the accepted unjittered Camera matrix. */
test('TemporalResolve uses actual raster inverse and Float64 view-space reprojection', () => {
  const h = _history();
  const camera = new Camera(640, 360, {
    view: {
      destination: { x: 42164137, y: 0, z: 0 },
      orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    },
  });
  const p = new TemporalResolveParameters(h, {
    depthRelativeTolerance: 0.01,
    depthAbsoluteTolerance: 0.05,
    historyClampGamma: 1.25,
  });
  const jitter = new TemporalJitter(h);
  h.beginFrame(camera.frameView, new Float64Array(2), 0, 15, 1, undefined);
  h.settleFrame(true);
  camera.moveRight(0.01);
  const base = camera.frameView;
  const raster = jitter.prepare(base);
  h.beginFrame(base, jitter.uv, 16, 15, 1, undefined);
  p.update(raster, 0.25, 1, 1, 0);
  assert.notDeepEqual(Array.from(p.values.inverseProjection), Array.from(base.inverseProjection));
  for (let index = 0; index < 16; index++) {
    assert.equal(p.values.inverseProjection[index], raster.inverseProjection[index]);
  }
  const relative = Matrix4.multiplyTransformation(h.previousView, raster.inverseViewMatrix, new Matrix4());
  const expected = Matrix4.multiply(h.previousProjection, relative, new Matrix4());
  for (let index = 0; index < 16; index++) {
    assert.equal(p.values.reprojection[index], expected[index]);
  }
  h.settleFrame(false);
  h.destroy();
});

test('only accepted frames carry translucent history to an uncovered frame', () => {
  const history = _history();
  const camera = new Camera(640, 360);
  const frameView = camera.frameView;
  const jitter = new Float64Array(2);
  const parameters = new TemporalResolveParameters(history, {
    depthRelativeTolerance: 0.01,
    depthAbsoluteTolerance: 0.05,
    historyClampGamma: 1.25,
  });
  const translucency = temporalCurrentTranslucency | temporalPreviousTranslucency;

  history.beginFrame(frameView, jitter, 0, 15, 1, undefined);
  history.currentHasTranslucency = true;
  parameters.update(frameView, 0.1, 1, 1, 0);
  assert.equal(parameters.values.options[3]! & translucency, temporalCurrentTranslucency);
  history.settleFrame(false);

  history.beginFrame(frameView, jitter, 16, 15, 1, undefined);
  parameters.update(frameView, 0.1, 1, 1, 0);
  assert.equal(parameters.values.options[3]! & translucency, 0);
  history.currentHasTranslucency = true;
  history.settleFrame(true);

  history.beginFrame(frameView, jitter, 32, 15, 1, undefined);
  parameters.update(frameView, 0.1, 1, 1, 0);
  assert.equal(parameters.values.options[3]! & translucency, temporalPreviousTranslucency);
  history.settleFrame(true);

  history.beginFrame(frameView, jitter, 48, 15, 1, undefined);
  parameters.update(frameView, 0.1, 1, 1, 0);
  assert.equal(parameters.values.options[3]! & translucency, 0);
  history.settleFrame(false);
  history.destroy();
});
