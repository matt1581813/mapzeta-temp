import test from 'node:test';
import assert from 'node:assert/strict';
import { Color } from '@cesium/core';
import { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.ts';
import { HdrScenePasses } from '../../../src/render/features/postProcess/hdr/HdrScenePasses.ts';
import { CloudTemporalResolve } from '../../../src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts';
import { cloudTemporalDefaults } from '../../../src/render/features/temporalReconstruction/clouds/CloudTemporalParameters.ts';
import { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.ts';
import { TemporalFrameState } from '../../../src/render/features/temporalReconstruction/TemporalFrameState.ts';
import { Scene } from '../../../src/render/scene/Scene.ts';
import { TemporalJitter } from '../../../src/render/features/temporalReconstruction/TemporalJitter.ts';

/** Real configuration, light, cloud history and HDR invalidation; only native resources and unpublished assets are seams. */
function fixture() {
  let textures = 0;
  const backend = {
    deviceGeneration: 1,
    destroyed: false,
    frameActive: true,
    frameSubmissionSerial: 0,
    device: { limits: { maxTextureDimension2D: 8192 } },
    createTextureResource() {
      textures++;
      return {};
    },
    createTextureView() {
      return {};
    },
    releaseTextureResource() {
      textures--;
    },
    setFrameEffect() {},
    releaseIndexedDepth() {},
    setTemporalGeometry() {},
  };
  const scene = new Scene([0, 0, 0, 1]);
  const colors = { setModelScale() {}, release() {}, adoptTemporal() {} };
  const env = new NaturalEnvironment({
    backend,
    scene,
    resources: {},
    budget: {},
    colors,
    onState() {},
    cloudAssetBase: 'http://localhost/assets/clouds/',
  });
  env._resizePreparing = true;
  env.configureHdr({ enabled: true });
  env.configure({ atmosphere: { enabled: true }, clouds: { enabled: true } });
  const source = { width: 17, height: 13 };
  const cloud = new CloudTemporalResolve(backend, {}, { source }, cloudTemporalDefaults);
  const hdr = new HdrScenePasses({ settings: env._hdrSettings.getSnapshot(), unreal: undefined });
  hdr._cloudTemporal = cloud;
  const generation = {
    references: 0,
    held: false,
    planetOnly: false,
    material: { assets: undefined, textures: { globalMapWidth: 0, hasRegionalSea: false } },
    inputs: { lease: { resolved: { parameters: { bottomRadius: 6360000 } } } },
    pass: { configure() {}, endFrame() {} },
  };
  const snapshot = env._configuration.getSnapshot();
  const record = {
    id: 1,
    hdr,
    clouds: generation,
    cloudConfiguration: snapshot.clouds,
    volumes: snapshot.volumes,
    resolved: env._configuration.getResolved(),
    hdrSettings: env._hdrSettings.getSnapshot(),
    color: {},
    lighting: undefined,
    bodies: { layout: 0, destroy() {}, endFrame() {} },
    target: { destroy() {} },
    aaConfiguration: env._aaConfiguration.getSnapshot(),
    aaRevision: 0,
    bloomRequested: false,
    background: [0, 0, 0, 1, 0],
  };
  env._current = record;
  return {
    env,
    record,
    cloud,
    scene,
    backend,
    valid() {
      cloud.beginFrame(scene.camera.frameView);
      cloud.history.assertCanEncode();
      cloud.history.markEncoded();
      backend.frameSubmissionSerial++;
      cloud.settle();
      assert.equal(cloud.history.valid, true);
    },
    destroy() {
      // This fixture has no published Resource generation; retire only its real history/HDR/Scene owners.
      env._current = undefined;
      hdr.destroy();
      env.destroy();
      scene.destroy();
      assert.equal(textures, 0);
    },
  };
}

test('pure exposure, artistic settings and equivalent physical light preserve actual cloud history', () => {
  const f = fixture();
  f.valid();
  for (const values of [
    { naturalLighting: { exposureEV100: 14 } },
    { sky: false },
    { light: { illuminanceLux: 100000, intensity: 0.7 } },
    { naturalLighting: { moonEnabled: false, moonColor: Color.RED, moonIlluminanceLux: 1 } },
  ]) {
    f.env.configure({ ...f.env._configuration.getSnapshot(), ...values });
    assert.equal(f.cloud.history.valid, true, JSON.stringify(values) + ':' + f.cloud.history.resetReason);
  }
  f.env._celestial.update(f.scene.clock.currentTime);
  f.env._updateLight();
  assert.equal(f.cloud.history.valid, true);
  f.destroy();
});

test('actual cloud content, explicit source/light edits and camera cut invalidate the real cloud history', () => {
  const f = fixture();
  for (const values of [
    { clouds: { enabled: true, coverage: 0.6 } },
    { light: { illuminanceLux: 80000 } },
    { light: { color: [1, 0.8, 1] } },
    { light: { kind: 'directional', direction: [1, 0, 0] } },
    { naturalLighting: { moonEnabled: true } },
  ]) {
    f.valid();
    f.env.configure({ ...f.env._configuration.getSnapshot(), ...values });
    assert.equal(f.cloud.history.valid, false);
  }
  f.valid();
  f.env.resetAntiAliasingHistory();
  assert.equal(f.cloud.history.valid, false);
  assert.equal(f.cloud.history.resetReason, 'camera-cut');
  f.destroy();
});

test('surface shadow continuity is adopted only by an accepted encoded scene frame', () => {
  const f = fixture();
  f.env._ensureTemporal();
  const history = new TemporalHistory(f.backend, { width: 17, height: 13 });
  const state = new TemporalFrameState(history);
  f.record.temporal = { geometry: { history, setExposure() {} }, state };
  f.record.aaConfiguration = { ...f.record.aaConfiguration, mode: 'taa', currentFrameWeight: 0.04 };
  f.record.lighting = { configurePreExposure() {} };
  const capture = () => {
    f.env._captureTemporal(f.record, f.scene.camera.frameView);
    return state.flags & 4;
  };
  assert.equal(capture(), 4);
  const settle = (accepted, encoded) => {
    f.env._frameStart = f.backend.frameSubmissionSerial;
    f.env._frameRecord = f.record;
    f.env._compositeEncoded = encoded;
    f.env._hdrConfigured = false;
    f.env._aaConfigured = false;
    if (accepted) f.backend.frameSubmissionSerial++;
    f.env.endFrame();
  };
  settle(false, true);
  assert.equal(capture(), 4);
  settle(true, false);
  assert.equal(capture(), 4);
  settle(true, true);
  assert.equal(capture(), 0);
  f.env.configure({ ...f.env._configuration.getSnapshot(), clouds: { enabled: true, coverage: 0.7 } });
  assert.equal(capture(), 4);
  settle(false, true);
  assert.equal(capture(), 4);
  settle(true, true);
  assert.equal(capture(), 0);
  f.record.cloudConfiguration = { ...f.record.cloudConfiguration, enabled: false };
  assert.equal(capture(), 4);
  settle(true, true);
  assert.equal(capture(), 0);
  f.record.cloudConfiguration = { ...f.record.cloudConfiguration, enabled: false, coverage: 0.9 };
  assert.equal(capture(), 0);
  settle(true, true);
  f.env._acceptedCloudShadowConfiguration = undefined;
  assert.equal(capture(), 0);
  history.destroy();
  f.record.temporal = undefined;
  f.record.lighting = undefined;
  f.destroy();
});

test('real record adoption configures shadow coverage and beginFrame preserves raster versus base loans', () => {
  const f = fixture();
  const coverage = [];
  const loans = [];
  f.record.source = { width: 17, height: 13 };
  f.record.cloudParameters = {};
  f.record.bodies.beginFrame = () => {};
  f.record.clouds.pass.shadowCoordinates = {
    configureRasterCoverage(...values) {
      coverage.push(values);
    },
  };
  f.record.clouds.pass.beginFrame = (...values) => {
    loans.push(values);
  };
  f.record.clouds.pass.encodeShadows = () => {};
  f.env._adoptCloudRecord(f.record);
  assert.deepEqual(coverage, [[17, 13, false]]);
  const prepared = { ...f.record, source: { width: 9, height: 7 }, temporal: {} };
  // An unpublished candidate can coexist with this same native generation without changing its current coverage.
  assert.deepEqual(coverage, [[17, 13, false]]);
  f.env._adoptCloudRecord(prepared);
  assert.deepEqual(coverage.at(-1), [9, 7, true]);
  f.env._adoptCloudRecord(f.record);
  assert.deepEqual(coverage.at(-1), [17, 13, false]);
  const jitter = new TemporalJitter({ width: 17, height: 13 });
  const raster = jitter.prepare(f.scene.camera.frameView);
  f.env.beginFrame({}, { view: raster, depthEncoded: false, draws: [] });
  assert.equal(loans.length, 1);
  assert.equal(loans[0][0], raster);
  assert.equal(loans[0][2], f.scene.camera.frameView);
  assert.notEqual(loans[0][0], loans[0][2]);
  assert.equal(coverage.length, 3);
  f.env.endFrame();
  // The generation is a wiring seam, with no published native resources to retire.
  f.env._clouds._current = undefined;
  f.destroy();
});
