import test from 'node:test';
import assert from 'node:assert/strict';
import { Cartesian3 } from '@cesium/core';
import { Camera } from '../../../src/render/scene/Camera.js';
import { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
import type { TemporalHistoryOwner } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
import { TemporalFrameState } from '../../../src/render/features/temporalReconstruction/TemporalFrameState.js';
import type { TemporalFrameInput } from '../../../src/render/features/temporalReconstruction/TemporalFrameState.js';
import { AntiAliasingConfiguration } from '../../../src/shared/postProcess/AntiAliasingConfiguration.js';

/**
 * @private Only native texture allocation is mocked;all Camera/history/rejection policy code is production.
 */
function _fixture(orthographic = false) {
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
  const history = new TemporalHistory(owner, { width: 640, height: 360 });
  const camera = new Camera(640, 360, {
    view: {
      destination: { x: 7378137, y: 0, z: 0 },
      orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    },
    projection: orthographic
      ? { kind: 'orthographic', width: 20, near: 1, far: 1000 }
      : { kind: 'perspective', fov: Math.PI / 3, near: 1, far: 1000 },
  });
  const state = new TemporalFrameState(history);
  const input: TemporalFrameInput = {
    timestamp: 0,
    configuration: new AntiAliasingConfiguration({ mode: 'taa' }).getSnapshot(),
    exposureEV100: 15,
    inputProfile: 'cesium',
    inputGamma: 2.2,
    naturalLighting: true,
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
  return { history, camera, state, input };
}
/**
 * @private Match native ordering:policy captures before geometry begins,then both settle from the one original submit acceptance.
 */
function _begin(f: ReturnType<typeof _fixture>, timestamp: number): void {
  f.input.timestamp = timestamp;
  const view = f.camera.frameView;
  f.state.capture(f.input, view);
  f.history.beginFrame(
    f.camera.frameView,
    new Float64Array(2),
    timestamp,
    f.input.exposureEV100,
    1,
    view.depthConvention === 'reverse-z-finite-orthographic' ? 1000 : undefined
  );
}
/**
 * @private Geometry remains the only history-role owner;photometric policy settles first as in NaturalEnvironment.
 */
function _settle(f: ReturnType<typeof _fixture>, accepted: boolean): void {
  f.state.settleFrame(accepted);
  f.history.settleFrame(accepted);
}

/** Original Stage spec:cross-profile reset and UE radiance scaling survive a rejected frame without new history storage. */
test('original temporal policy resets cross-profile and keeps accepted UE exposure units', () => {
  const f = _fixture();
  const frames = f.history.frames;
  _begin(f, 0);
  _settle(f, true);
  f.input.inputProfile = 'unreal';
  _begin(f, 1000 / 60);
  assert.equal(f.history.valid, false);
  assert.equal(f.history.resetReason, 'hdr-input-profile');
  _settle(f, true);
  f.input.exposureEV100 = 16;
  _begin(f, 2000 / 60);
  assert.equal(f.state.groundScale, 0.5);
  assert.equal(f.state.skyScale, 0.5);
  assert.equal(f.state.flags & 1, 0);
  _settle(f, false);
  assert.equal(f.history.previousExposureEV100, 15);
  _begin(f, 3000 / 60);
  assert.equal(f.state.groundScale, 0.5);
  _settle(f, true);
  f.input.inputProfile = 'cesium';
  _begin(f, 4000 / 60);
  assert.equal(f.history.valid, false);
  _settle(f, true);
  assert.equal(f.history.frames, frames);
  f.history.destroy();
});
test('SDR discards HDR history and keeps display-referred samples at unit exposure', () => {
  const f = _fixture();
  _begin(f, 0);
  _settle(f, true);
  f.input.inputProfile = 'sdr';
  _begin(f, 16);
  assert.equal(f.history.valid, false);
  _settle(f, true);
  f.input.exposureEV100++;
  _begin(f, 32);
  assert.equal(f.state.groundScale, 1);
  assert.equal(f.state.skyScale, 1);
  _settle(f, true);
  f.input.inputProfile = 'cesium';
  _begin(f, 48);
  assert.equal(f.history.valid, false);
  _settle(f, true);
  f.history.destroy();
});
/** Original Stage spec:smooth ephemeris is clipped,large sky motion and explicit source edits reject only their affected inputs. */
test('original temporal policy accumulates smooth light but rejects actual discontinuities', () => {
  const f = _fixture();
  const initial = f.input.lightSnapshot;
  _begin(f, 0);
  _settle(f, true);
  f.input.celestialRevision++;
  f.input.sunDirectionWC = new Cartesian3(1, 1e-7, 0);
  f.input.lightSnapshot = { ...initial, direction: [1, 1e-7, 0] };
  _begin(f, 1000 / 60);
  assert.equal(f.state.flags & 6, 0);
  _settle(f, true);
  f.input.celestialRevision++;
  f.input.sunDirectionWC = new Cartesian3(1, 0.1, 0);
  _begin(f, 2000 / 60);
  assert.equal(f.state.flags & 2, 2);
  _settle(f, true);
  f.input.lightSnapshot = { ...initial, illuminanceLux: 0 };
  _begin(f, 3000 / 60);
  assert.equal(f.state.flags & 4, 4);
  _settle(f, false);
  _begin(f, 4000 / 60);
  assert.equal(f.state.flags & 4, 4);
  _settle(f, true);
  f.history.destroy();
});
/** Original Stage spec:parallel orthographic lateral movement and roll keep usable sky predecessors. */
test('original temporal policy retains parallel orthographic sky under pan and roll', () => {
  const f = _fixture(true);
  _begin(f, 0);
  _settle(f, true);
  f.camera.moveRight(2);
  _begin(f, 1000 / 60);
  assert.equal(f.state.flags & 2, 0);
  _settle(f, true);
  f.camera.setView({
    destination: { x: 7378137, y: 2, z: 3 },
    orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: Math.sin(0.2), z: Math.cos(0.2) } },
  });
  _begin(f, 2000 / 60);
  assert.equal(f.state.flags & 2, 0);
  _settle(f, true);
  f.history.destroy();
});
/** Original Stage spec:rotated parallel rays reject once and accepted subsequent stable direction recovers. */
test('original temporal policy rejects orthographic direction changes without poisoning stable history', () => {
  const f = _fixture(true);
  _begin(f, 0);
  _settle(f, true);
  f.camera.setView({
    destination: { x: 7378137, y: 0, z: 0 },
    orientation: { direction: { x: -Math.cos(0.2), y: Math.sin(0.2), z: 0 }, up: { x: 0, y: 0, z: 1 } },
  });
  _begin(f, 1000 / 60);
  assert.equal(f.state.flags & 2, 2);
  _settle(f, true);
  _begin(f, 2000 / 60);
  assert.equal(f.state.flags & 2, 0);
  _settle(f, true);
  f.history.destroy();
});
/** Original60Hz reference weight integrates consistently at240Hz;raw-frame cadence does not change accumulated exposure. */
test('temporal policy uses time between accepted submits and rejects only actual atmosphere/gamma edits', () => {
  const f = _fixture();
  _begin(f, 0);
  assert.ok(Math.abs(f.state.weight - 0.04) < 1e-14);
  _settle(f, true);
  _begin(f, 1000 / 240);
  assert.ok(Math.abs((1 - f.state.weight) ** 4 - (1 - 0.04)) < 1e-14);
  _settle(f, false);
  _begin(f, 1000 / 60);
  assert.ok(Math.abs(f.state.weight - 0.04) < 1e-14);
  f.input.atmosphereConfiguration = {};
  _settle(f, false);
  _begin(f, 2000 / 60);
  assert.equal(f.state.flags & 6, 6);
  _settle(f, true);
  f.input.inputGamma = 2.4;
  _begin(f, 3000 / 60);
  assert.equal(f.state.flags & 8, 8);
  _settle(f, true);
  f.history.destroy();
});

test('disk and halo edits reject only sky until a frame with the new appearance is submitted', () => {
  const f = _fixture();
  f.input.celestialAppearanceRevision = 2;
  _begin(f, 0);
  _settle(f, true);
  f.input.celestialAppearanceRevision = 3;
  _begin(f, 1000 / 60);
  assert.equal(f.state.flags, 2);
  _settle(f, false);
  _begin(f, 2000 / 60);
  assert.equal(f.state.flags, 2);
  _settle(f, true);
  _begin(f, 3000 / 60);
  assert.equal(f.state.flags, 0);
  assert.equal(f.history.valid, true);
  _settle(f, true);
  f.history.destroy();
});
