import test from 'node:test';
import assert from 'node:assert/strict';
import { Cartesian3 } from '@cesium/core';
import { Camera } from '../../../src/render/scene/Camera.js';
import { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
import { TemporalFrameState } from '../../../src/render/features/temporalReconstruction/TemporalFrameState.js';
import type { TemporalFrameInput } from '../../../src/render/features/temporalReconstruction/TemporalFrameState.js';
import {
  createTemporalDisplayOptions,
  sceneTaaStrategy,
} from '../../../src/render/features/temporalReconstruction/TemporalDisplayResolve.js';
import { AntiAliasingConfiguration } from '../../../src/shared/postProcess/AntiAliasingConfiguration.js';
import { PostProcessPipeline } from '../../../src/render/features/postProcess/PostProcessPipeline.js';
import { hdrDisplayUniforms } from '../../../src/render/features/postProcess/hdr/HdrDisplayConsumer.js';
import displayCode from '../../../src/render/features/postProcess/hdr/shaders/hdrDisplay.wgsl';
import { PostProcessOwner, postColor } from '../postProcess/postProcessFixtures.js';

/** Only native allocation/view/retirement is replaced; history, signals, stage, execution and photometric policy are real. */
function _fixture() {
  const owner = new PostProcessOwner();
  const history = new TemporalHistory(owner, { width: 16, height: 8 });
  const camera = new Camera(16, 8);
  const state = new TemporalFrameState(history);
  const configuration = new AntiAliasingConfiguration({ mode: 'taa' }).getSnapshot();
  const prepared = sceneTaaStrategy.prepare({ history }, state, configuration);
  return { owner, history, camera, state, configuration, prepared };
}

test('prepared scene TAA binds opposite fixed history roles and retains numeric storage across accepted rotation', () => {
  const f = _fixture();
  const currentColor = { view: {} as GPUTextureView };
  const roles = f.prepared.bindColor(currentColor);
  const values = f.prepared.parameters.values;
  const display = {
    shaderId: 'fixture/display',
    label: 'actual Cesium display',
    code: displayCode,
    colorFormat: 'rgba8unorm' as const,
    uniforms: hdrDisplayUniforms,
    values: {
      colorBalance: [1, 1, 1, 1],
      options: [1, 0, 0, 0],
      exposureGamma: [1, 1 / 2.2, 0, 0],
      white: [1, 1, 1, 0],
    },
    sourceViews: [currentColor.view],
  };
  for (const role of [0, 1] as const) {
    const read = f.history.frames[role];
    const write = f.history.frames[role === 0 ? 1 : 0];
    assert.equal(roles[role].read, read);
    assert.equal(roles[role].output, write);
    assert.equal(f.prepared.outputs[role], write);
    assert.equal(roles[role].values, values);
    const options = createTemporalDisplayOptions(display, roles[role], 'cesium');
    assert.deepEqual(options.sourceViews, [
      currentColor.view,
      f.history.motion.view,
      f.history.surface.view,
      read.color.view,
      read.depth.view,
    ]);
    assert.equal(options.values.inverseProjection, values.inverseProjection);
  }
  assert.equal(roles[0].signal, roles[1].signal);
  assert.equal(roles[0].signal.history, f.history);
  const resources = f.prepared.resources;
  const jitter = new Float64Array(2);
  for (let index = 0; index < 8; index++) {
    f.history.beginFrame(f.camera.frameView, jitter, (index * 1000) / 60, 15, 1, undefined);
    f.prepared.parameters.update(f.camera.frameView, 0.04, 1, 1, 0);
    assert.equal(roles[f.history.readIndex].read, f.history.frames[f.history.readIndex]);
    f.history.settleFrame(true);
    assert.equal(f.prepared.resources, resources);
    assert.equal(f.prepared.parameters.values, values);
  }
  assert.equal(f.owner.created.length, 6);
  f.history.destroy();
  assert.equal(f.owner.released.length, 6);
});

test('prepared fused stage commits only photometric continuity through the real postprocess accepted boundary', () => {
  const f = _fixture();
  const pipeline = new PostProcessPipeline(f.owner);
  const encoder = {} as GPUCommandEncoder;
  let encodes = 0;
  const stage = f.prepared.createStage('cesium', (actual) => {
    assert.equal(actual, encoder);
    encodes++;
  });
  const plans = ([0, 1] as const).map((role) =>
    pipeline.preparePlan({
      resources: [
        postColor('commonHdr', 'scene-linear', 'imported', 'internal'),
        ...f.prepared.resources[role],
        postColor('presentation', 'display-encoded', 'presentation'),
      ],
      stages: [stage],
    })
  );
  const input: TemporalFrameInput = {
    timestamp: 0,
    configuration: f.configuration,
    exposureEV100: 15,
    inputProfile: 'cesium',
    inputGamma: 2.2,
    naturalLighting: false,
    lightSnapshot: {
      revision: 1,
      solar: true,
      illuminanceLux: 50000,
      direction: [1, 0, 0],
      color: [1, 1, 1],
      moonIlluminanceLux: 0,
      moonDirection: [0, 1, 0],
      moonPosition: [0, 1, 0],
      moonColor: [0, 0, 0],
    },
    atmosphereConfiguration: undefined,
    celestialRevision: 1,
    sunDirectionWC: new Cartesian3(1, 0, 0),
    moonDirectionWC: new Cartesian3(0, 1, 0),
    moonVisible: false,
  };
  const jitter = new Float64Array(2);
  for (const [gamma, accepted, expectedFlags] of [
    [2.2, true, 0],
    [1.8, false, 8],
    [1.8, true, 8],
    [1.8, true, 0],
  ] as const) {
    input.inputGamma = gamma;
    f.state.capture(input, f.camera.frameView);
    assert.equal(f.state.flags & 8, expectedFlags);
    f.history.beginFrame(f.camera.frameView, jitter, input.timestamp, 15, 1, undefined);
    const serial = f.history.serial;
    const role = f.history.readIndex;
    pipeline.beginFrame(plans[role], encoder);
    pipeline.encode();
    pipeline.endFrame(accepted);
    // A second history settlement here would throw or rotate before the geometry owner receives acceptance.
    assert.equal(f.history.serial, serial);
    assert.equal(f.history.readIndex, role);
    f.history.settleFrame(accepted);
    assert.equal(f.history.serial, serial + Number(accepted));
    input.timestamp += 1000 / 60;
  }
  assert.equal(encodes, 4);
  assert.equal(f.owner.created.length, 6);
  pipeline.destroy();
  f.history.destroy();
});
