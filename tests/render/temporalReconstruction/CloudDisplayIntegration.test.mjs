import test from 'node:test';
import assert from 'node:assert/strict';
import { Camera } from '../../../src/render/scene/Camera.ts';
import { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.ts';
import { TemporalFrameState } from '../../../src/render/features/temporalReconstruction/TemporalFrameState.ts';
import { sceneTaaStrategy } from '../../../src/render/features/temporalReconstruction/TemporalDisplayResolve.ts';
import { HdrScenePasses } from '../../../src/render/features/postProcess/hdr/HdrScenePasses.ts';
import { PostProcessPipeline } from '../../../src/render/features/postProcess/PostProcessPipeline.ts';
import { HdrConfiguration } from '../../../src/shared/postProcess/HdrConfiguration.ts';
import { CesiumHdrSettings } from '../../../src/render/features/postProcess/hdr/CesiumHdrSettings.ts';
import { UnrealSdrSettings } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrSettings.ts';
import { AntiAliasingConfiguration } from '../../../src/shared/postProcess/AntiAliasingConfiguration.ts';
import { CloudViewPass } from '../../../src/render/features/volume/clouds/CloudViewPass.ts';
import { CloudTemporalResolve } from '../../../src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts';
import { SCENE_COLOR_SCALE } from '../../../src/shared/color/SceneColorEncoding.ts';

globalThis.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
globalThis.GPUShaderStage = { FRAGMENT: 2 };
globalThis.GPUTextureUsage = { COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 };

/** Only native allocation, shader caches, upload and encoder seams are replaced. */
function nativeFixture() {
  const counts = { textures: 0, buffers: 0, groups: 0, modules: 0, pipelines: 0, pages: 0 };
  let id = 0;
  const fixture = { counts, failGroup: -1, cancelled: undefined, failDraw: undefined, passes: [] };
  const b = {
    format: 'rgba8unorm',
    deviceGeneration: 1,
    frameSubmissionSerial: 0,
    frameActive: true,
    destroyed: false,
    device: { limits: { maxTextureDimension2D: 8192 }, queue: { writeBuffer() {}, writeTexture() {} } },
    resources: {
      get(resource) {
        return resource;
      },
    },
    createTextureResource(descriptor) {
      counts.textures++;
      return { descriptor };
    },
    createTextureView(texture) {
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
      async acquireModule(options) {
        counts.modules++;
        return options;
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
        if (++id === fixture.failGroup) throw new Error('Injected native bind failure');
        if (fixture.cancelled) fixture.cancelled.abort(new Error('Injected preparation cancellation'));
        counts.groups++;
        return { key: String(id), bindGroup: {}, options };
      },
      release() {
        counts.groups--;
      },
      getReferenceCount() {
        return 0;
      },
      invalidate() {},
    },
    createUniformPageSet() {
      counts.pages++;
      return {
        allocate() {
          return { offset: 0, bindGroup: {} };
        },
        release() {},
        prepareWriteAndUse() {
          return () => true;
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
  fixture.backend = b;
  fixture.encoder = {
    beginRenderPass(descriptor) {
      fixture.passes.push({
        label: descriptor.label,
        outputs: descriptor.colorAttachments.map((a) => a.view),
      });
      return {
        setPipeline() {},
        setBindGroup() {},
        end() {},
        draw() {
          if (descriptor.label === fixture.failDraw) throw new Error('Injected native draw failure');
        },
      };
    },
  };
  return fixture;
}

async function prepareFixture({ clouds = true, taa = true, unreal = false, fixture = nativeFixture() } = {}) {
  const b = fixture.backend;
  const camera = new Camera(17, 13);
  const source = {
    width: 17,
    height: 13,
    format: 'rgba16float',
    deviceGeneration: 1,
    sampleCount: 1,
    view: {},
  };
  const depth = { ...source, format: 'depth32float', view: {} };
  const views = new Set();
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
  const scene = {
    options: { backend: b },
    coordinates: { packed: new Float32Array(36) },
    currentParameters: { packed: new Float64Array(96) },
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
      view.encode(encoder, color, camera.frameView, front, guide);
    },
  };
  scene.coordinates.packed.set([1, 1, 1]);
  const history = taa ? new TemporalHistory(b, source) : undefined;
  const state = history && new TemporalFrameState(history);
  const configuration = new AntiAliasingConfiguration({ mode: taa ? 'taa' : 'off' }).getSnapshot();
  const pipeline = new PostProcessPipeline(b);
  const settings = new CesiumHdrSettings();
  const hdr = HdrConfiguration.normalize({ enabled: true, pipeline: unreal ? 'unreal' : 'cesium' });
  settings.update(hdr);
  const ue = unreal ? new UnrealSdrSettings() : undefined;
  if (ue) ue.update(hdr.unreal);
  let owner;
  try {
    owner = await HdrScenePasses.create({
      backend: b,
      pipeline,
      source,
      depth,
      resolved: { enabled: false },
      view: undefined,
      bodies: {},
      bloom: undefined,
      settings: settings.getSnapshot(),
      unreal: ue?.snapshot,
      signal: new AbortController().signal,
      clouds: clouds ? scene : undefined,
      temporal: taa ? { geometry: { history, jitter: { uv: history.currentJitter } }, state, configuration, strategy: sceneTaaStrategy } : undefined,
    });
  } catch (error) {
    pipeline.destroy();
    history?.destroy();
    throw error;
  }
  b.frameActive = false;
  owner.setPreparedExposure(2, 1, 1);
  return {
    ...fixture,
    owner,
    camera,
    history,
    state,
    views,
    scene,
    source,
    frame(accepted = true) {
      b.frameActive = true;
      history?.beginFrame(camera.frameView, new Float64Array(2), 0, 15, 1, undefined);
      let error;
      try {
        owner.encode(fixture.encoder, undefined, { background: [0, 0, 0, 1] }, {}, false, camera.frameView);
      } catch (reason) {
        error = reason;
      }
      if (accepted && !error) b.frameSubmissionSerial++;
      owner.endFrame(accepted && !error);
      history?.settleFrame(accepted && !error);
      b.frameActive = false;
      if (error) throw error;
    },
    destroy() {
      owner.destroy();
      pipeline.destroy();
      history?.destroy();
    },
  };
}

test('HDR and both cloud pipelines can start together and a failed branch waits for its siblings', async () => {
  for (const failing of ['displayFragmentMain', 'cloudBayerLayerFragmentMain']) {
    const fixture = nativeFixture();
    const compiler = fixture.backend.pipelineCompiler;
    const acquire = compiler.acquireRender.bind(compiler);
    const pending = new Map();
    let waiting = true;
    compiler.acquireRender = async (options) => {
      if (waiting) {
        const gate = Promise.withResolvers();
        pending.set(options.fragment.entryPoint, gate);
        await gate.promise;
      }
      return acquire(options);
    };

    const failure = new Error('injected pipeline creation failure');
    const preparing = prepareFixture({ fixture });
    let rejected = false;
    const checked = assert.rejects(preparing, (error) => {
      rejected = true;
      return error === failure;
    });
    await new Promise(setImmediate);
    assert.deepEqual([...pending.keys()].sort(), [
      'cloudBayerLayerFragmentMain', 'cloudTemporalRepairFragmentMain', 'displayFragmentMain',
    ]);
    waiting = false;
    pending.get(failing).reject(failure);
    await new Promise(setImmediate);
    assert.equal(rejected, false);
    assert.ok(fixture.counts.textures > 0);
    for (const [entry, gate] of pending) {
      if (entry !== failing) gate.resolve();
    }
    await checked;
    assert.ok(Object.values(fixture.counts).every((count) => count === 0));
  }
});

test('real HDR owner preserves pure scene MRT, two independent cloud roles and all graph dependencies', async () => {
  const f = await prepareFixture();
  const cloud = f.owner._cloudTemporal;
  assert.ok(cloud instanceof CloudTemporalResolve);
  assert.equal(f.owner._cloudTarget, undefined);
  assert.equal(f.views.size, 2);
  for (const display of [f.owner._display, f.owner._alternateDisplay]) {
    const role = display._temporal;
    assert.deepEqual(
      role.cloud.colors,
      cloud.history.frames.map((frame) => frame.color.view)
    );
    assert.deepEqual(role.cloud.complete, cloud.history.frames.map((frame) => frame.complete.view));
    assert.deepEqual(display._options.sourceViews.slice(-2), role.cloud.complete);
    assert.equal(display._options.sourceViews.length, 9);
    assert.equal(display._options.values.cloudComposition, f.owner._cloudComposition);
    assert.equal(display._options.sourceViews[0], f.owner._target.view);
  }
  assert.equal(f.owner._plan.settlements.length, 2);
  // A pre-existing scene history is one phase ahead of a newly enabled cloud owner.
  f.history.beginFrame(f.camera.frameView, new Float64Array(2), 0, 15, 1, undefined);
  f.history.settleFrame(true);
  assert.notEqual(f.history.readIndex, cloud.history.readIndex);
  const before = { ...f.counts };
  for (let index = 0; index < 3; index++) {
    f.frame();
    assert.notEqual(f.history.readIndex, cloud.history.readIndex);
    assert.equal(f.owner._cloudComposition[1], cloud.history.readIndex);
  }
  assert.deepEqual(f.counts, before);
  assert.equal(f.passes.length, 15);
  assert.equal(f.passes.filter((pass) => pass.outputs.length === 4).length, 3);
  assert.equal(f.passes.filter((pass) => pass.outputs.length === 3).length, 9);
  const h = cloud.history;
  f.owner.setPreparedExposure(7, 1, 1);
  assert.equal(h.valid, true);
  assert.equal(f.owner._cloudComposition[0], 7);
  assert.equal(cloud._view._data[36], SCENE_COLOR_SCALE);
  f.owner.invalidateCloudHistory('camera-cut');
  assert.equal(h.valid, false);
  assert.equal(h.phase, 3);
  f.destroy();
  assert.ok(Object.values(f.counts).every((value) => value === 0));
});

test('real cloud and scene roles reject a failed repair, recover once and settle accepted frames once', async () => {
  const f = await prepareFixture();
  const cloud = f.owner._cloudTemporal;
  f.failDraw = 'Cloud temporal target-ray repair';
  // The encoder fixture closes over its original seam object.
  const encoder = f.owner.options.backend;
  assert.equal(encoder, f.backend);
  const original = f.encoder.beginRenderPass;
  f.encoder.beginRenderPass = (descriptor) => {
    const pass = original(descriptor);
    if (descriptor.label === 'Cloud temporal target-ray repair')
      pass.draw = () => {
        throw new Error('repair fault');
      };
    return pass;
  };
  assert.throws(() => f.frame(), /repair fault/);
  assert.equal(cloud.history.phase, 0);
  assert.equal(f.history.serial, 0);
  f.encoder.beginRenderPass = original;
  f.frame();
  assert.equal(cloud.history.phase, 1);
  assert.equal(f.history.serial, 1);
  f.owner.endFrame(true);
  assert.equal(cloud.history.phase, 1);
  f.destroy();
  assert.ok(Object.values(f.counts).every((value) => value === 0));
});

test('AA off keeps full cloud integration and no-cloud TAA keeps the original display inputs', async () => {
  for (const options of [
    { clouds: true, taa: false },
    { clouds: false, taa: true },
  ]) {
    const f = await prepareFixture(options);
    assert.equal(f.owner._cloudTemporal, undefined);
    assert.equal(f.views.size, options.clouds ? 1 : 0);
    if (options.clouds) assert.equal(f.owner._cloudView._data[36], 2 * SCENE_COLOR_SCALE);
    else assert.equal(f.owner._display._options.sourceViews.length, 5);
    f.frame();
    assert.equal(f.passes.length, options.clouds ? 3 : 2);
    f.destroy();
    assert.ok(Object.values(f.counts).every((value) => value === 0));
  }
});

test('a partial native preparation failure retires the unpublished HDR/cloud record', async () => {
  const fixture = nativeFixture();
  fixture.failGroup = 6;
  await assert.rejects(prepareFixture({ fixture }), /Injected native bind failure/);
  assert.ok(Object.values(fixture.counts).every((value) => value === 0));
});

test('UE keeps one LUT/noise owner with two scene readers and both cloud views prebound', async () => {
  const f = await prepareFixture({ unreal: true });
  const display = f.owner._unrealDisplay;
  assert.equal(display._output._options.sourceViews.length, 11);
  assert.equal(display._alternateOutput._options.sourceViews.length, 11);
  assert.equal(display._output._options.sourceViews[5], display._alternateOutput._options.sourceViews[5]);
  assert.equal(display._output._options.sourceViews[6], display._alternateOutput._options.sourceViews[6]);
  const lut = display._lut;
  f.owner.setPreparedExposure(3, 1, 1);
  assert.equal(display._lut, lut);
  f.destroy();
  assert.ok(Object.values(f.counts).every((value) => value === 0));
});
