import test from 'node:test';
import assert from 'node:assert/strict';
import { CloudViewPass } from '../../../../src/render/features/volume/clouds/CloudViewPass.ts';
import { Camera } from '../../../../src/render/scene/Camera.ts';
globalThis.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };

/** Mock only the external GPU preparation boundary;all factory/encode/retirement logic is production CloudViewPass.
 * @param {'composite'|'layer'|undefined} output Prepared output choice.
 * @returns {{resources:object,inputs:object,counts:object,pipelines:object[],groups:object[],controller:AbortController,failMaterial:boolean,cancelFrame:boolean}} Finite native boundary fixture.
 */
function _fixture(output) {
  const controller = new AbortController(),
    counts = { buffers: 0, modules: 0, pipelines: 0, groups: 0, writes: 0, draws: 0, ends: 0 },
    pipelines = [],
    groups = [],
    fixture = { controller, counts, pipelines, groups, failMaterial: false, cancelFrame: false };
  let identity = 0;
  const b = {
    deviceGeneration: 1,
    destroyed: false,
    device: {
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
        pipelines.push(options);
        return { pipeline: {} };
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
        if (fixture.failMaterial) throw new Error('native material boundary');
        const group = { key: String(++identity), bindGroup: {}, bindings: options.bindings };
        groups.push(group);
        counts.groups++;
        if (fixture.cancelFrame && groups.length === 2)
          controller.abort(new Error('native late cancellation'));
        return group;
      },
      release() {
        counts.groups--;
      },
      getReferenceCount() {
        return 0;
      },
      invalidate() {},
    },
    async createBindGroup() {
      return {};
    },
    createBufferResource() {
      counts.buffers++;
      return {};
    },
    releaseBufferResource() {
      counts.buffers--;
    },
  };
  fixture.resources = {
    backend: b,
    textures: { samplers: [{}, {}], views: [{}, {}, {}, {}, {}] },
    atmosphere: { uniform: {}, transmittance: {}, multipleScattering: {}, skyIrradiance: {} },
    normalNumbers: { bindGroup: {} },
    numbersLayout: {},
    coordinates: {},
    shadow: {},
    check(signal) {
      if (signal?.aborted) throw signal.reason;
    },
  };
  const source = { format: 'rgba32float', width: 16, height: 16, deviceGeneration: 1, view: {} };
  fixture.inputs = {
    source,
    coverage: { ...source },
    depth: { ...source, format: 'depth32float' },
    output,
    signal: controller.signal,
  };
  return fixture;
}
/** Prepare the real production token through its actual async factory.
 * @param {ReturnType<typeof _fixture>} fixture External native boundary fixture.
 * @returns {Promise<CloudViewPass>} Actual prepared production owner.
 */
async function _create(fixture) {
  return await CloudViewPass.create(fixture.resources, fixture.inputs, {}, () => false);
}
/** Provide only the external native encoder interface and its observable calls.
 * @param {ReturnType<typeof _fixture>} fixture Native counters.
 * @param {'begin'|'draw'|undefined} fault Real native-call fault boundary.
 * @returns {{beginRenderPass:Function}} External encoder stand-in;no cloud math is implemented here.
 */
function _encoder(fixture, fault) {
  return {
    beginRenderPass(descriptor) {
      if (fault === 'begin') throw new Error('native begin boundary');
      return {
        setPipeline() {},
        setBindGroup() {},
        draw() {
          fixture.counts.draws++;
          if (fault === 'draw') throw new Error('native draw boundary');
        },
        end() {
          fixture.counts.ends++;
        },
      };
    },
  };
}
test('default keeps one rgba32float target;layer prepares the actual alternate fragment and r32float MRT', async () => {
  for (const output of [undefined, 'layer']) {
    const fixture = _fixture(output),
      owner = await _create(fixture),
      pipeline = fixture.pipelines[0];
    assert.equal(owner.output, output ?? 'composite');
    assert.equal(
      pipeline.fragment.entryPoint,
      output === 'layer' ? 'cloudLayerFragmentMain' : 'cloudFragmentMain'
    );
    assert.deepEqual(
      pipeline.fragment.targets.map((target) => target.format),
      output === 'layer' ? ['rgba32float', 'r32float'] : ['rgba32float']
    );
    assert.equal(owner._pass.colorAttachments.length, output === 'layer' ? 2 : 1);
    assert.equal(owner.width, 16);
    assert.equal(owner.height, 16);
    owner.destroy();
    assert.deepEqual(fixture.counts, {
      buffers: 0,
      modules: 0,
      pipelines: 0,
      groups: 0,
      writes: 0,
      draws: 0,
      ends: 0,
    });
  }
});
test('32 stable real encode calls reuse prepared owners and both output loans clear', async () => {
  const fixture = _fixture('layer'),
    owner = await _create(fixture),
    view = new Camera(16, 16).frameView;
  owner.setPreparedColorScale(1 / 65536);
  const encoder = _encoder(fixture);
  owner.encode(encoder, {}, view, {});
  const before = { ...fixture.counts };
  for (let i = 0; i < 32; i++) owner.encode(encoder, {}, view, {});
  assert.equal(fixture.counts.writes, before.writes);
  assert.equal(fixture.counts.groups, before.groups);
  assert.equal(fixture.counts.buffers, before.buffers);
  assert.equal(fixture.counts.modules, before.modules);
  assert.equal(fixture.counts.draws - before.draws, 32);
  assert.equal(owner._attachment.view, undefined);
  assert.equal(owner._frontAttachment.view, undefined);
  owner.destroy();
  assert.equal(fixture.counts.buffers, 0);
  assert.equal(fixture.counts.groups, 0);
});
test('actual begin/draw exceptions clear both output borrows and close an established pass', async () => {
  const fixture = _fixture('layer'),
    owner = await _create(fixture),
    view = new Camera(16, 16).frameView;
  owner.setPreparedColorScale(1);
  for (const fault of ['begin', 'draw']) {
    assert.throws(() => owner.encode(_encoder(fixture, fault), {}, view, {}), /native/);
    assert.equal(owner._attachment.view, undefined);
    assert.equal(owner._frontAttachment.view, undefined);
  }
  assert.equal(fixture.counts.ends, 1);
  owner.encode(_encoder(fixture), {}, view, {});
  assert.equal(fixture.counts.ends, 2);
  owner.destroy();
  assert.throws(() => owner.encode(_encoder(fixture), {}, view, {}), /retired/);
});
test('real async factory releases modules,pipeline,uniform and acquired groups on native failure or late cancellation', async () => {
  for (const failure of ['material', 'cancel']) {
    const fixture = _fixture('layer');
    fixture.failMaterial = failure === 'material';
    fixture.cancelFrame = failure === 'cancel';
    await assert.rejects(_create(fixture), failure === 'material' ? /native material/ : /native late/);
    assert.equal(fixture.counts.buffers, 0);
    assert.equal(fixture.counts.modules, 0);
    assert.equal(fixture.counts.pipelines, 0);
    assert.equal(fixture.counts.groups, 0);
  }
});
test('output replacement creates an independent uniform owner and retiring the old token preserves the current one', async () => {
  const fixture = _fixture('layer'),
    old = await _create(fixture),
    current = await _create(fixture),
    view = new Camera(16, 16).frameView;
  assert.notEqual(old._uniform, current._uniform);
  old.setPreparedColorScale(1);
  current.setPreparedColorScale(2);
  old.destroy();
  current.encode(_encoder(fixture), {}, view, {});
  assert.equal(current._scale, 2);
  assert.equal(current._attachment.view, undefined);
  current.destroy();
  assert.equal(fixture.counts.buffers, 0);
  assert.equal(fixture.counts.groups, 0);
});
test('repair prepares a full-extent load/store MRT and reuses the accepted sampling phase', async () => {
  const fixture = _fixture('layer');
  fixture.inputs.sampling = 'repair';
  const owner = await _create(fixture),
    view = new Camera(16, 16).frameView;
  assert.equal(owner.outputWidth, 16);
  assert.equal(owner.outputHeight, 16);
  assert.equal(fixture.counts.buffers, 2);
  assert.equal(fixture.pipelines[0].fragment.entryPoint, 'cloudTemporalRepairFragmentMain');
  assert.deepEqual(
    fixture.pipelines[0].fragment.targets.map((target) => target.format),
    ['rgba32float', 'r32float', 'rg8unorm']
  );
  assert.deepEqual(
    owner._pass.colorAttachments.map((attachment) => [attachment.loadOp, attachment.storeOp]),
    [
      ['load', 'store'],
      ['load', 'store'],
      ['load', 'store'],
    ]
  );
  assert.equal(fixture.groups[1].bindings.length, 4);
  owner.setTemporalPhase(17);
  assert.deepEqual(Array.from(owner._samplingData.slice(0,3)), [2,0,1]);
  owner.encode(_encoder(fixture), {}, view, {}, {});
  assert.equal(owner._guideAttachment.view, undefined);
  assert.throws(() => owner.setPreparedColorScale(2), /fixed SCENE_COLOR_SCALE/);
  owner.destroy();
  for (const key of ['buffers', 'modules', 'groups', 'pipelines']) assert.equal(fixture.counts[key], 0, key);
});
