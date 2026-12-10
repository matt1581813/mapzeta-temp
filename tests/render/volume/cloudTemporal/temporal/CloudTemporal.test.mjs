import test from 'node:test';
import assert from 'node:assert/strict';
import { Cartesian3, Cartesian4, Matrix4 } from '@cesium/core';
import { Camera } from '../../../../../src/render/scene/Camera.ts';
import { CloudTemporalHistory } from '../../../../../src/render/features/temporalReconstruction/clouds/CloudTemporalHistory.ts';
import {
  CloudTemporalParameters,
  cloudTemporalDefaults,
} from '../../../../../src/render/features/temporalReconstruction/clouds/CloudTemporalParameters.ts';
import { CloudTemporalResolve } from '../../../../../src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts';
import { CloudViewPass } from '../../../../../src/render/features/volume/clouds/CloudViewPass.ts';
import {
  cloudBayerIndices,
  cloudBayerOffsets,
  cloudBayerPixel,
  cloudBayerJitter,
  CLOUD_TEMPORAL_PERIOD,
} from '../../../../../src/render/features/volume/clouds/CloudBayerSampling.ts';
import {
  bayerIndices,
  bayerOffsets,
} from '../../../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/bayer.ts';
import {
  getTemporalJitter,
  applyProjectionJitter,
} from '../../../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/temporalJitter.ts';
import { Vector2, Matrix4 as ThreeMatrix4 } from 'three';
import { varianceOracle } from '../../../../browser/cloudTemporal/temporal/varianceOracle.mjs';
import { RenderAttachmentLayout } from '../../../../../src/render/gpu/RenderAttachmentLayout.ts';
import { UniformPacker } from '../../../../../src/render/gpu/uniforms/UniformPacker.ts';
import { cloudTemporalUniforms } from '../../../../../src/render/features/temporalReconstruction/clouds/CloudTemporalParameters.ts';

globalThis.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
globalThis.GPUShaderStage = { FRAGMENT: 2 };

test('immutable original variance function generates its real WGSL without GPU initialization', () => {
  const code = varianceOracle();
  assert.ok(code.includes('frozenVariance'));
  assert.ok(code.includes('clipAABB'));
});

/** Mock only native owner/cache ports; real history/parameters/CloudView/resolve execute unchanged.
 * @returns {object} Native counters, failure switches and complete Backend boundary.
 */
function _native() {
  const counts = {
      textures: 0,
      views: 0,
      buffers: 0,
      groups: 0,
      modules: 0,
      pipelines: 0,
      pages: 0,
      writes: 0,
      draws: 0,
    },
    state = { counts, failView: 0, failGroup: 0, cancel: undefined },
    groups = new Map();
  let id = 0;
  const b = {
    frameActive: true,
    frameSubmissionSerial: 0,
    deviceGeneration: 1,
    destroyed: false,
    device: {
      limits: { maxTextureDimension2D: 4096 },
      queue: {
        writeBuffer() {
          counts.writes++;
        },
      },
    },
    resources: {
      get(value) {
        return value;
      },
    },
    createTextureResource(descriptor) {
      counts.textures++;
      return { descriptor };
    },
    createTextureView(texture) {
      counts.views++;
      if (state.failView === counts.views) throw new Error('native view failure');
      return { texture };
    },
    releaseTextureResource() {
      counts.textures--;
    },
    createBufferResource() {
      counts.buffers++;
      return {};
    },
    releaseBufferResource() {
      counts.buffers--;
    },
    async createBindGroup() {
      return {};
    },
    shaderCompiler: {
      async acquireModule({ source }) {
        counts.modules++;
        return { source };
      },
      release() {
        counts.modules--;
      },
    },
    pipelineCompiler: {
      async acquireRender(options) {
        counts.pipelines++;
        return { pipeline: {}, options };
      },
      release() {
        counts.pipelines--;
      },
    },
    bindGroupLayouts: {
      async getOrCreate(options) {
        return { layout: {}, options };
      },
    },
    pipelineLayouts: {
      async getOrCreate() {
        return { layout: {} };
      },
    },
    bindGroups: {
      async getOrCreate(options) {
        if (state.failGroup === ++id) throw new Error('native group failure');
        counts.groups++;
        const record = { key: String(id), bindGroup: {}, options };
        groups.set(record.key, record);
        if (state.cancel && (state.cancelGroup === undefined || state.cancelGroup === id))
          state.cancel.abort(new Error('cancel at native group'));
        return record;
      },
      release(record) {
        groups.delete(record.key);
        counts.groups--;
      },
      getReferenceCount() {
        return 0;
      },
      invalidate() {},
    },
    createUniformPageSet() {
      counts.pages++;
      const page = { offset: 0, bindGroup: {} };
      return {
        allocate() {
          return page;
        },
        release() {},
        prepareWriteAndUse() {
          return () => {
            counts.writes++;
            return true;
          };
        },
        isUsedThisFrame() {
          return false;
        },
        markUsed() {},
      };
    },
    releaseUniformPageSet() {
      counts.pages--;
    },
  };
  state.b = b;
  state.groups = groups;
  return state;
}
/** @returns {object} Production Cloud Scene resource loan plus native counts. */
function _scene() {
  const state = _native(),
    b = state.b,
    source = { width: 17, height: 13, format: 'rgba32float', deviceGeneration: 1, view: {} },
    inputs = { source, coverage: { ...source }, depth: { ...source, format: 'depth32float' } };
  const resources = {
    backend: b,
    textures: { samplers: [{}, {}], views: [{}, {}, {}, {}, {}] },
    atmosphere: { transmittance: {}, multipleScattering: {}, skyIrradiance: {} },
    numbersLayout: {},
    normalNumbers: { bindGroup: {} },
    coordinates: {},
    shadow: {},
    check(signal) {
      if (signal?.aborted) throw signal.reason;
    },
  };
  const views = new Set(),
    scene = {
      options: { backend: b },
      currentParameters: { packed: new Float64Array(96) },
      coordinates: { packed: new Float32Array(36) },
      async prepareView(options) {
        const view = await CloudViewPass.create(resources, options, {}, () => b.frameActive);
        views.add(view);
        return view;
      },
      releaseView(view) {
        views.delete(view);
        view.destroy();
      },
      encode(encoder, view, color, front, guide) {
        view.encode(encoder, color, state.camera.frameView, front, guide);
      },
    };
  scene.coordinates.packed.set([1, 1, 1]);
  state.camera = new Camera(17, 13);
  Object.assign(state, { scene, inputs, views });
  return state;
}
/** @returns {object} Native encoder; never implements candidate shader math. */
function _encoder(state, fail = false) {
  let pass = 0;
  return {
    beginRenderPass(descriptor) {
      pass++;
      (state.encodings ??= []).push({
        label: descriptor.label,
        attachments: descriptor.colorAttachments.map((attachment) => ({ ...attachment })),
      });
      return {
        setPipeline() {},
        setBindGroup() {},
        draw() {
          if (fail === true || fail === pass) throw new Error('native draw failure');
          state.counts.draws++;
        },
        end() {},
      };
    },
  };
}

test('Bayer and jitter call the immutable original fork functions for all phases/extents', () => {
  assert.deepEqual([...cloudBayerIndices], [...bayerIndices]);
  for (const [width, height] of [
    [16, 16],
    [17, 13],
    [1, 3],
    [3, 1],
  ])
    for (let phase = 0; phase < 64; phase++) {
      const offset = cloudBayerOffsets[phase % 16],
        fork = bayerOffsets[phase % 16];
      assert.equal((offset[0] + 0.5) / 4, fork.x);
      assert.equal((offset[1] + 0.5) / 4, fork.y);
      const actual = cloudBayerJitter(phase, width, height, new Float64Array(2)),
        expected = getTemporalJitter(phase, new Vector2(width, height));
      assert.deepEqual([...actual], [expected.x, expected.y]);
      for (const flip of [false, true]) {
        const matrix = new ThreeMatrix4();
        applyProjectionJitter(matrix, expected, flip);
        assert.equal(matrix.elements[8], actual[0] * 2);
        assert.equal(matrix.elements[9], actual[1] * 2 * (flip ? -1 : 1));
      }
    }
});
test('clamped edge mapping and fresh predicate cover every legal full pixel without out-of-bounds', () => {
  for (const [width, height] of [
    [16, 16],
    [17, 13],
    [1, 1],
    [1, 3],
    [3, 2],
    [5, 7],
  ]) {
    const visits = new Uint8Array(width * height);
    for (const offset of cloudBayerOffsets)
      for (let y = 0; y < Math.ceil(height / 4); y++)
        for (let x = 0; x < Math.ceil(width / 4); x++) {
          const fx = cloudBayerPixel(x, offset[0], width),
            fy = cloudBayerPixel(y, offset[1], height);
          assert.ok(fx >= 0 && fx < width && fy >= 0 && fy < height);
          assert.equal(Math.floor(fx / 4), x);
          assert.equal(Math.floor(fy / 4), y);
          visits[fy * width + fx]++;
        }
    assert.ok([...visits].every((count) => count >= 1));
    if (width % 4 === 0 && height % 4 === 0) assert.ok([...visits].every((count) => count === 1));
    else assert.ok([...visits].some((count) => count > 1));
  }
});
test('actual history advances the complete sampling period only for encoded accepted serials', () => {
  const n = _native(),
    h = new CloudTemporalHistory(n.b, { width: 17, height: 13 }),
    camera = new Camera(17, 13);
  assert.equal(h.byteLength, 17 * 13 * 60 + 5 * 4 * 24);
  assert.equal(n.counts.textures, 11);
  for (let i = 0; i < CLOUD_TEMPORAL_PERIOD; i++) {
    const previous = [...h.previousCamera.high],
      role = h.readIndex;
    h.beginFrame(camera.frameView);
    h.assertCanEncode();
    h.markEncoded();
    assert.equal(h.settle(), false);
    assert.equal(h.phase, i % CLOUD_TEMPORAL_PERIOD);
    assert.deepEqual([...h.previousCamera.high], previous);
    h.beginFrame(camera.frameView);
    n.b.frameSubmissionSerial++;
    assert.equal(h.settle(), false);
    assert.equal(h.readIndex, role);
    h.beginFrame(camera.frameView);
    h.assertCanEncode();
    h.markEncoded();
    n.b.frameSubmissionSerial++;
    assert.equal(h.settle(), true);
    assert.equal(h.settle(), false);
    assert.equal(h.phase, (i + 1) % CLOUD_TEMPORAL_PERIOD);
    assert.notEqual(h.readIndex, role);
  }
  h.destroy();
  h.destroy();
  assert.equal(n.counts.textures, 0);
});
test('camera snapshots survive subsequent Camera mutations; high/low delta and orthographic origin project in Float64', () => {
  const n = _native(),
    h = new CloudTemporalHistory(n.b, { width: 17, height: 13 }),
    camera = new Camera(17, 13),
    p = new CloudTemporalParameters(h, cloudTemporalDefaults),
    coordinates = { packed: new Float32Array(36) };
  coordinates.packed.set([1, 0.999, 1.001]);
  for (const ortho of [false, true]) {
    camera.setProjection(
      ortho
        ? { kind: 'orthographic', width: 400, near: 1, far: 2000 }
        : { kind: 'perspective', fov: 0.8, near: 1, far: 1e8 }
    );
    camera.setView({
      destination: new Cartesian3(42146000.123, 17.456, 29.789),
      orientation: { direction: new Cartesian3(-1, 0, 0), up: new Cartesian3(0, 0, 1) },
    });
    h.beginFrame(camera.frameView);
    h.assertCanEncode();
    h.markEncoded();
    n.b.frameSubmissionSerial++;
    h.settle();
    const previous = [...h.previousCamera.high, ...h.previousCamera.low, ...h.previousCamera.projection];
    camera.setView({
      destination: new Cartesian3(42146000.125, 17.459, 29.785),
      orientation: { direction: new Cartesian3(-1, 0.001, 0), up: new Cartesian3(0, 0, 1) },
    });
    h.beginFrame(camera.frameView);
    p.update(coordinates, { packed: new Float64Array(96) });
    assert.deepEqual([...p.values.currentProjection], [...h.currentCamera.projection]);
    assert.deepEqual(
      [...h.previousCamera.high, ...h.previousCamera.low, ...h.previousCamera.projection],
      previous
    );
    for (let i = 0; i < 3; i++) {
      assert.equal(p.values.cameraHighDelta[i], h.currentCamera.high[i] - h.previousCamera.high[i]);
      assert.equal(p.values.cameraLowDelta[i], h.currentCamera.low[i] - h.previousCamera.low[i]);
    }
    // Independent world-space reference uses double Cartesian positions, not a copy of the shader's split formula.
    const ray = camera.getPickRay({ x: 14.5, y: 3.5 }),
      distance = 1200,
      k = Math.hypot(ray.direction.x, ray.direction.y * 0.999, ray.direction.z * 1.001),
      world = Cartesian3.add(
        ray.origin,
        Cartesian3.multiplyByScalar(ray.direction, distance / k, new Cartesian3()),
        new Cartesian3()
      );
    const reference = Matrix4.multiplyByVector(
      h.previousCamera.projection,
      Matrix4.multiplyByVector(
        Matrix4.fromArray(h.previousCamera.rotation),
        new Cartesian4(
          world.x - (previous[0] + previous[3]),
          world.y - (previous[1] + previous[4]),
          world.z - (previous[2] + previous[5]),
          1
        ),
        new Cartesian4()
      ),
      new Cartesian4()
    );
    const uv = [(14.5 / 17) * 2 - 1, 1 - (3.5 / 13) * 2],
      near = Matrix4.multiplyByVector(
        Matrix4.fromArray(p.values.inverseProjection),
        new Cartesian4(...uv, 1, 1),
        new Cartesian4()
      );
    near.x /= near.w;
    near.y /= near.w;
    near.z /= near.w;
    const originEC = new Cartesian3(ortho ? near.x : 0, ortho ? near.y : 0, 0),
      directionEC = ortho
        ? new Cartesian3(0, 0, -1)
        : Cartesian3.normalize(new Cartesian3(near.x, near.y, near.z), new Cartesian3()),
      rotation = Matrix4.fromArray(p.values.inverseRotation),
      direction = Matrix4.multiplyByPointAsVector(rotation, directionEC, new Cartesian3()),
      origin = Matrix4.multiplyByPointAsVector(rotation, originEC, new Cartesian3());
    const derived = Cartesian3.add(
      origin,
      Cartesian3.multiplyByScalar(direction, distance / k, new Cartesian3()),
      new Cartesian3()
    );
    derived.x += p.values.cameraHighDelta[0] + p.values.cameraLowDelta[0];
    derived.y += p.values.cameraHighDelta[1] + p.values.cameraLowDelta[1];
    derived.z += p.values.cameraHighDelta[2] + p.values.cameraLowDelta[2];
    const clip = Matrix4.multiplyByVector(
      Matrix4.fromArray(p.values.previousProjection),
      Matrix4.multiplyByVector(
        Matrix4.fromArray(p.values.previousRotation),
        new Cartesian4(derived.x, derived.y, derived.z, 1),
        new Cartesian4()
      ),
      new Cartesian4()
    );
    assert.ok(Math.abs(clip.x / clip.w - reference.x / reference.w) < 1e-7);
    assert.ok(Math.abs(clip.y / clip.w - reference.y / reference.w) < 1e-7);
    h.settle();
  }
  h.destroy();
});
test('partial allocation/view failure and replacement retain bounded ownership', () => {
  const n = _native(),
    old = new CloudTemporalHistory(n.b, { width: 16, height: 16 });
  n.failView = n.counts.views + 3;
  assert.throws(() => new CloudTemporalHistory(n.b, { width: 24, height: 12 }), /native view/);
  assert.equal(n.counts.textures, 11);
  n.failView = 0;
  const replacement = new CloudTemporalHistory(n.b, { width: 24, height: 12 });
  assert.equal(n.counts.textures, 22);
  old.destroy();
  assert.equal(n.counts.textures, 11);
  replacement.destroy();
  assert.equal(n.counts.textures, 0);
});
test('actual low march,resolve and repair share one encoder with stable prepared resources', async () => {
  const n = _scene(),
    owner = await CloudTemporalResolve.create(n.b, n.scene, n.inputs);
  assert.equal(owner._view.outputWidth, 5);
  assert.equal(owner._view.outputHeight, 4);
  assert.equal(owner._view._data[32], 17);
  assert.equal(owner._view._data[33], 13);
  assert.equal(owner._view._pass.colorAttachments.length, 3);
  assert.equal(owner._roles[0]._options.tertiaryColorFormat, 'rg8unorm');
  assert.equal(owner._roles[0]._options.fourthColorFormat, 'rg32float');
  assert.equal(owner._roles[0]._pass.colorAttachments.length, 4);
  assert.deepEqual(
    owner._roles[0]._pipeline.options.fragment.targets.map((target) => target.format),
    ['rgba32float', 'r32float', 'rg8unorm', 'rg32float']
  );
  assert.equal(
    new RenderAttachmentLayout(['rgba32float', 'r32float', 'rg8unorm', 'rg32float'], {
      maxColorAttachments: 4,
      maxColorAttachmentBytesPerSample: 32,
    }).bytesPerSample,
    32
  );
  const reads = owner._roles.map((role) => role._options.sourceViews[2]);
  for (let i = 0; i < 2; i++)
    assert.equal(owner._roles[i]._options.sourceViews[7], owner.history.frames[i].moments.view);
  assert.notEqual(reads[0], reads[1]);
  for (let i = 0; i < 2; i++) assert.notEqual(reads[i], owner.history.frames[1 - i].color.view);
  const before = { ...n.counts };
  for (let i = 0; i < 64; i++) {
    owner.beginFrame(n.camera.frameView);
    const out = owner.output;
    assert.notEqual(out.color.view, reads[owner.history.readIndex]);
    owner.encode(_encoder(n));
    assert.throws(() => owner.encode(_encoder(n)), /unencoded/);
    n.b.frameSubmissionSerial++;
    assert.equal(owner.settle(), true);
  }
  for (const name of ['textures', 'views', 'groups', 'buffers', 'pages', 'pipelines', 'modules'])
    assert.equal(n.counts[name], before[name]);
  assert.equal(n.counts.draws - before.draws, 192);
  assert.equal(owner.history.phase, 64);
  assert.equal(owner._repair.outputWidth, 17);
  assert.equal(owner._repair.outputHeight, 13);
  assert.equal(n.views.size, 2);
  assert.deepEqual(
    n.encodings.slice(0, 3).map((pass) => pass.label),
    ['Cloud hdr-before-temporal', 'Cloud temporal resolve', 'Cloud temporal target-ray repair']
  );
  const resolved = n.encodings[1].attachments,
    repaired = n.encodings[2].attachments;
  for (let i = 0; i < 3; i++) {
    assert.equal(repaired[i].view, resolved[i].view);
    assert.equal(repaired[i].loadOp, 'load');
    assert.equal(repaired[i].storeOp, 'store');
  }
  const sampled = owner._repair._groups[0].options.bindings.map((binding) => binding.resource);
  for (const frame of owner.history.frames)
    for (const attachment of [frame.color, frame.front, frame.complete])
      assert.ok(!sampled.includes(attachment.view));
  owner.destroy();
  assert.equal(n.views.size, 0);
  for (const name of ['textures', 'groups', 'buffers', 'pages', 'pipelines', 'modules'])
    assert.equal(n.counts[name], 0);
});
test('real 496-byte parameter ABI retains split geometry, raster projection and history-grid jitter', () => {
  const n = _native(),
    h = new CloudTemporalHistory(n.b, { width: 2560, height: 1440 }),
    camera = new Camera(2560, 1440),
    p = new CloudTemporalParameters(h, cloudTemporalDefaults),
    packed = new Float32Array(36),
    density = { packed: new Float64Array(96) };
  packed.set([0.997, 1.001, 1.002, 6360000]);
  packed.set([42139648, 65536, -65536], 4);
  packed.set([6352.125, 0.00032, -0.00016], 8);
  packed.set([1e-8, -2e-8, 3e-8, 0.125], 32);
  density.packed[72] = 750;
  density.packed[73] = 8000;
  h.beginFrame(camera.frameView);
  p.update({ packed }, density);
  const packer = new UniformPacker(cloudTemporalUniforms);
  assert.equal(packer.getLayout().blockSize, 496);
  assert.equal(packer.getLayout().members.at(-2).name, 'currentProjection');
  assert.equal(packer.getLayout().members.at(-2).offset, 416);
  assert.equal(packer.getLayout().members.at(-1).name, 'jitter');
  assert.equal(packer.getLayout().members.at(-1).offset, 480);
  assert.equal(packer.getDynamicStride(256), 512);
  const bytes = packer.pack(p.values);
  assert.deepEqual(
    [...new Float32Array(bytes.buffer, bytes.byteOffset + 416, 16)],
    [...h.currentCamera.projection].map(Math.fround)
  );
  assert.deepEqual([...p.values.currentProjection], [...h.currentCamera.projection]);
  assert.deepEqual([...p.values.rejection], [1, 0, 2, 8]);
  assert.equal(p.values.rejection[3], 8);
  assert.deepEqual([...p.values.mappingHigh.slice(0, 3)], [...packed.slice(0, 3)]);
  assert.deepEqual([...p.values.mappingLow.slice(0, 3)], [...packed.slice(32, 35)]);
  assert.deepEqual([...p.values.observerHigh], [...packed.slice(4, 7), packed[3]]);
  assert.deepEqual([...p.values.observerLow], [...packed.slice(8, 11), packed[35]]);
  assert.deepEqual([...p.values.shell], [750, 8000, 200000, 0]);
  assert.equal(h.byteLength, 226713600);
  h.settle();
  h.destroy();
  assert.equal(n.counts.textures, 0);
});
test('complete -> truncated -> disoccluded roles keep each provenance texture paired with its accepted color/front', async () => {
  const n = _scene(),
    owner = await CloudTemporalResolve.create(n.b, n.scene, n.inputs),
    complete = owner.history.frames.map((frame) => frame.complete.view),
    sequence = [];
  // Values live on external native texture storage only; no candidate selection algorithm is duplicated here.
  for (const state of [1, 0, 1]) {
    owner.beginFrame(n.camera.frameView);
    const index = owner.history.writeIndex,
      out = owner.output;
    out.complete.texture.externalByte = state;
    sequence.push(index);
    owner.encode(_encoder(n));
    n.b.frameSubmissionSerial++;
    owner.settle();
    assert.equal(owner.history.frames[owner.history.readIndex].complete.texture.externalByte, state);
    assert.equal(owner._roles[owner.history.readIndex]._options.sourceViews[6], complete[index]);
  }
  assert.deepEqual(sequence, [1, 0, 1]);
  owner.beginFrame(n.camera.frameView);
  const read = owner.history.readIndex;
  owner.encode(_encoder(n));
  owner.settle();
  assert.equal(owner.history.readIndex, read);
  assert.equal(owner.history.frames[read].complete.texture.externalByte, 1);
  owner.destroy();
});
test('real factories and encoding retire native failure/cancellation without publishing or advancing history', async () => {
  for (const failure of ['group', 'cancel', 'repair-cancel', 'config', 'pixel-config']) {
    const n = _scene(),
      controller = new AbortController();
    if (failure === 'group') n.failGroup = 4;
    if (failure === 'cancel' || failure === 'repair-cancel') n.cancel = controller;
    if (failure === 'repair-cancel') n.cancelGroup = 4;
    await assert.rejects(
      CloudTemporalResolve.create(
        n.b,
        n.scene,
        { ...n.inputs, signal: controller.signal },
        failure === 'config'
          ? { ...cloudTemporalDefaults, varianceGamma: NaN }
          : failure === 'pixel-config'
            ? { ...cloudTemporalDefaults, maxReprojectionErrorPixels: -1 }
            : undefined
      ),
      /native group|cancel|finite/
    );
    for (const name of ['textures', 'groups', 'buffers', 'pages', 'pipelines', 'modules'])
      assert.equal(n.counts[name], 0, name);
  }
  const n = _scene(),
    owner = await CloudTemporalResolve.create(n.b, n.scene, n.inputs);
  owner.beginFrame(n.camera.frameView);
  assert.throws(() => owner.encode(_encoder(n, true)), /native draw/);
  assert.equal(owner.settle(), false);
  assert.equal(owner.history.phase, 0);
  owner.invalidate('camera-cut');
  owner.beginFrame(n.camera.frameView);
  owner.encode(_encoder(n));
  n.b.frameSubmissionSerial++;
  owner.settle();
  assert.equal(owner.history.phase, 1);
  owner.destroy();
});
test('a real third-pass native failure leaves the frame unencoded and the next accepted repair advances once', async () => {
  const n = _scene(),
    owner = await CloudTemporalResolve.create(n.b, n.scene, n.inputs),
    before = n.counts.draws;
  owner.beginFrame(n.camera.frameView);
  assert.throws(() => owner.encode(_encoder(n, 3)), /native draw/);
  assert.equal(n.counts.draws - before, 2);
  assert.equal(owner.settle(), false);
  assert.equal(owner.history.phase, 0);
  for (const attachment of owner._repair._pass.colorAttachments) assert.equal(attachment.view, undefined);
  owner.beginFrame(n.camera.frameView);
  owner.encode(_encoder(n));
  n.b.frameSubmissionSerial++;
  assert.equal(owner.settle(), true);
  assert.equal(owner.settle(), false);
  assert.equal(owner.history.phase, 1);
  owner.destroy();
  for (const name of ['textures', 'groups', 'buffers', 'pages', 'pipelines', 'modules'])
    assert.equal(n.counts[name], 0, name);
});
test('an observer exception after the accepted native serial still settles the repaired frame once', async () => {
  const n = _scene(),
    owner = await CloudTemporalResolve.create(n.b, n.scene, n.inputs);
  owner.beginFrame(n.camera.frameView);
  owner.encode(_encoder(n));
  assert.throws(() => {
    n.b.frameSubmissionSerial++;
    throw new Error('accepted observer');
  }, /accepted observer/);
  assert.equal(owner.settle(), true);
  assert.equal(owner.settle(), false);
  assert.equal(owner.history.phase, 1);
  owner.destroy();
  for (const name of ['textures', 'groups', 'buffers', 'pages', 'pipelines', 'modules'])
    assert.equal(n.counts[name], 0, name);
});

test('a failed real four-attachment resolve clears all loans and cannot commit its statistics role', async () => {
  const n = _scene(),
    owner = await CloudTemporalResolve.create(n.b, n.scene, n.inputs);
  const role = owner._roles[owner.history.readIndex],
    read = owner.history.readIndex;
  owner.beginFrame(n.camera.frameView);
  assert.throws(() => owner.encode(_encoder(n, 2)), /native draw/);
  assert.equal(role._pass.colorAttachments.length, 4);
  for (const attachment of role._pass.colorAttachments) assert.equal(attachment.view, undefined);
  assert.equal(owner.settle(), false);
  assert.equal(owner.history.readIndex, read);
  assert.equal(owner.history.phase, 0);
  owner.beginFrame(n.camera.frameView);
  owner.encode(_encoder(n));
  n.b.frameSubmissionSerial++;
  assert.equal(owner.settle(), true);
  assert.equal(owner.history.frames[owner.history.readIndex].moments.format, 'rg32float');
  assert.equal(owner.history.frames[owner.history.readIndex].complete.format, 'rg8unorm');
  owner.destroy();
  for (const name of ['textures', 'groups', 'buffers', 'pages', 'pipelines', 'modules'])
    assert.equal(n.counts[name], 0, name);
});
