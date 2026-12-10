import test from 'node:test';
import assert from 'node:assert/strict';
import { Cartesian3 } from '@cesium/core';
import { CloudEnvironment } from '../../../../src/render/features/volume/clouds/CloudEnvironment.ts';
import { readCloudConfiguration } from '../../../../src/shared/volume/Clouds.ts';
import { CloudScenePass } from '../../../../src/render/features/volume/clouds/CloudScenePass.ts';
import { captureCloudParameters } from '../../../../src/render/features/volume/clouds/CloudParameters.ts';
import { captureCloudRadianceParameters } from '../../../../src/render/features/volume/clouds/CloudRadianceParameters.ts';
import { NaturalEnvironment } from '../../../../src/render/features/environment/NaturalEnvironment.ts';
import { Scene } from '../../../../src/render/scene/Scene.ts';
import { Camera } from '../../../../src/render/scene/Camera.ts';
const radii = new Cartesian3(6378137, 6378137, 6356752.314245);

test('first default-assets enable starts the real Resource path and a second synchronous capacity failure cleans the first bitmap', async () => {
  const capacity = new Error('Resource capacity');
  capacity.name = 'ResourceCapacityError';
  let requests = 0,
    cancelled = 0,
    closed = 0;
  const image = {
    width: 512,
    height: 512,
    close() {
      closed++;
    },
  };
  const resources = {
    image(options) {
      requests++;
      assert.equal(options.flipY, true);
      assert.equal(options.premultiplyAlpha, false);
      assert.equal(options.skipColorSpaceConversion, true);
      if (requests === 1) assert.match(options.url, /\/assets\/clouds\/local_weather.png$/);
      if (requests === 2) throw capacity;
      return {
        promise: Promise.resolve(image),
        cancel() {
          cancelled++;
        },
      };
    },
  };
  const owner = new CloudEnvironment({}, resources, radii, 'http://localhost/assets/clouds/', () => {});
  await assert.rejects(
    owner.prepare(
      readCloudConfiguration({ enabled: true }),
      { scheduler: { active: { generation: 1 } } },
      new AbortController().signal
    ),
    (error) => error === capacity
  );
  assert.equal(requests, 2);
  assert.equal(cancelled, 1);
  assert.equal(closed, 1);
  assert.equal(owner._pending, undefined);
  owner.destroy();
});
test('explicit disable retires an unfinished pending generation even while an existing no-cloud record remains current', () => {
  let inputs = 0,
    textures = 0,
    ready = 0;
  const owner = new CloudEnvironment({}, {}, radii, 'http://localhost/assets/clouds/', () => ready++),
    controller = new AbortController();
  const pending = {
    material: {
      assets: undefined,
      textures: {
        destroy() {
          textures++;
        },
      },
      references: 1,
    },
    inputs: {
      destroy() {
        inputs++;
      },
    },
    controller,
    pass: undefined,
    references: 0,
    held: true,
  };
  owner._pending = pending;
  // NaturalEnvironment's real disable transition calls this before its matching-record early return.
  owner.cancelPending();
  assert.equal(owner._pending, undefined);
  assert.equal(controller.signal.aborted, true);
  assert.equal(inputs, 1);
  assert.equal(textures, 1);
  owner.beginFrame({}, () => true);
  owner.endFrame();
  assert.equal(ready, 0);
  owner.adopt(undefined);
  owner.destroy();
  assert.equal(inputs, 1);
});
test('captured cloud parameters retain identity across unchanged records and exposure, changing only actual cloud values', () => {
  const owner = new CloudEnvironment({}, {}, radii, 'http://localhost/assets/clouds/', () => {}),
    generation = { inputs: { lease: { resolved: { parameters: { bottomRadius: 6360000 } } } } },
    first = readCloudConfiguration({ enabled: true }),
    a = owner.parameters(generation, first);
  assert.equal(owner.parameters(generation, first), a);
  const same = readCloudConfiguration(structuredClone(first), first);
  assert.equal(owner.parameters(generation, same), a);
  const next = readCloudConfiguration({ ...first, coverage: 0.7 }, first);
  assert.notEqual(owner.parameters(generation, next), a);
  assert.equal(owner.parameters(generation, next).packed[63], 0.7);
  const packed = owner.parameters(generation, next),
    metadata = readCloudConfiguration(
      { ...next, assets: { weather: 'w', turbulence: 't', shape: 's', detail: 'd', stbn: 'n' } },
      next
    );
  assert.equal(owner.parameters(generation, metadata), packed);
});
test('real NaturalEnvironment disable cancels pending sky even when the existing no-cloud record already matches', () => {
  const backend = { deviceGeneration: 1, setFrameEffect() {}, releaseIndexedDepth() {} },
    scene = new Scene([0, 0, 0, 1]),
    colors = { setModelScale() {}, release() {} };
  const environment = new NaturalEnvironment({
    backend,
    scene,
    resources: {},
    budget: {},
    colors,
    onState() {},
    cloudAssetBase: 'http://localhost/assets/clouds/',
  });
  environment._resizePreparing = true;
  environment.configureHdr({ enabled: true });
  environment.configure({ atmosphere: { enabled: true } });
  const record = {
    clouds: undefined,
    cloudConfiguration: environment._configuration.getSnapshot().clouds,
    volumes: environment._configuration.getSnapshot().volumes,
    resolved: environment._configuration.getResolved(),
    hdrSettings: environment._hdrSettings.getSnapshot(),
    color: {},
    bodies: { layout: 0, destroy() {} },
    target: { destroy() {} },
  };
  environment._current = record;
  environment.configure({ atmosphere: { enabled: true }, clouds: { enabled: true } });
  let destroyed = 0;
  const controller = new AbortController();
  environment._clouds._pending = {
    held: true,
    references: 0,
    controller,
    inputs: {
      destroy() {
        destroyed++;
      },
    },
    material: {
      references: 1,
      textures: {
        destroy() {
          destroyed++;
        },
      },
    },
  };
  environment.configure({ atmosphere: { enabled: true }, clouds: { enabled: false } });
  assert.equal(environment._clouds._pending, undefined);
  assert.equal(record.cloudConfiguration.enabled, false);
  assert.equal(controller.signal.aborted, true);
  assert.equal(destroyed, 2);
  environment.destroy();
  scene.destroy();
});
test('actual configure dirties BSM integration controls while powder and filter preserve its cached density', () => {
  const writes = [],
    parameters = captureCloudParameters(),
    radiance = captureCloudRadianceParameters(),
    backend = {
      deviceGeneration: 1,
      destroyed: false,
      device: {
        queue: {
          writeBuffer(...args) {
            writes.push(args);
          },
        },
      },
    },
    owner = new CloudScenePass({
      backend,
      parameters,
      radiance,
      ellipsoidRadii: radii,
      atmosphere: { lease: { resolved: { parameters: { bottomRadius: 6360000 } } } },
    });
  owner._resources = { cloud: {}, radiance: {} };
  owner._buffers.push({}, {});
  owner._surfaceParameters = {};
  assert.equal(owner.configure(parameters, radiance), false);
  assert.equal(writes.length, 0);
  const powder = captureCloudRadianceParameters({ powderScale: 0.5, maxShadowFilterRadius: 3 });
  owner.configure(parameters, powder);
  assert.equal(owner._dirtyMask, 0);
  const bsm = captureCloudRadianceParameters({ bsmMinStepSize: 120 });
  owner.configure(parameters, bsm);
  assert.equal(owner._dirtyMask, 3);
  assert.equal(writes.length, 4);
});

test('regional sea material follows the asset URL and preserves blob-worker fallback', () => {
  const base = 'http://localhost/assets/clouds/';
  const bundled = new CloudEnvironment({}, {}, radii, base, () => {});
  const blob = new CloudEnvironment({}, {}, radii, undefined, () => {});
  const clouds = readCloudConfiguration({
    enabled: true,
    assets: { weather: 'w', turbulence: 't', shape: 's', detail: 'd', stbn: 'n' },
  });
  blob.admit(clouds);
  assert.equal(blob.resolveRegionalSeaUrl(clouds), undefined);
  const override = readCloudConfiguration({ ...clouds, regionalSea: { url: 'custom.mzcs' } }, clouds);
  assert.equal(blob.resolveRegionalSeaUrl(override), 'custom.mzcs');
  assert.equal(bundled.resolveRegionalSeaUrl(clouds), base + 'regional_cloud_sea_512.mzcs');

  const generation = {
    planetOnly: false,
    material: { assets: clouds.assets, regionalSeaUrl: bundled.resolveRegionalSeaUrl(clouds),
      textures: { globalMapWidth: 0, hasRegionalSea: true } },
  };
  const pausedMap = readCloudConfiguration({ ...clouds, globalMap: { enabled: false } }, clouds);
  const adjusted = readCloudConfiguration({ ...clouds, regionalSea: { densityScale: 2 } }, clouds);
  const disabled = readCloudConfiguration(
    { ...clouds, regionalSea: { enabled: false, url: 'custom.mzcs' } },
    clouds
  );
  assert.equal(bundled.resolveRegionalSeaUrl(disabled), undefined);
  assert.equal(bundled.matchesMaterial(generation, pausedMap), true);
  assert.equal(bundled.matchesMaterial(generation, adjusted), true);
  assert.equal(bundled.matchesMaterial(generation, disabled), false);
  assert.equal(bundled.matchesMaterial(generation, override), false);
});

test('regional sea fetch follows the three legacy raw volumes and is omitted when disabled', async () => {
  const medium = { scheduler: { active: { generation: 1 } } };
  for (const enabled of [true, false]) {
    const fetches = [];
    let closed = 0;
    const resources = {
      image() {
        return {
          promise: Promise.resolve({
            close() {
              closed++;
            },
          }),
          cancel() {},
        };
      },
      fetch({ url }) {
        fetches.push(new URL(url).pathname.split('/').at(-1));
        return { promise: Promise.resolve(new ArrayBuffer(0)), cancel() {} };
      },
    };
    const owner = new CloudEnvironment({}, resources, radii, 'http://localhost/assets/clouds/', () => {});
    const configuration = readCloudConfiguration({ enabled: true, regionalSea: { enabled } });
    await assert.rejects(owner.prepare(configuration, medium, new AbortController().signal), /raw volume/);
    assert.deepEqual(
      fetches,
      enabled
        ? ['shape.bin', 'shape_detail.bin', 'stbn.bin', 'regional_cloud_sea_512.mzcs']
        : ['shape.bin', 'shape_detail.bin', 'stbn.bin']
    );
    assert.equal(closed, 4);
    owner.destroy();
  }
});

test('regional sea Scene warms both View pipelines and keeps lighting independent of pan and wind', async () => {
  globalThis.GPUBufferUsage ??= { UNIFORM: 64, COPY_DST: 8 };
  globalThis.GPUTextureUsage ??= { COPY_SRC: 1, TEXTURE_BINDING: 4, STORAGE_BINDING: 8 };
  const created = [];
  const live = new Set();
  const writes = [];
  const capture = (resource) => {
    created.push(resource);
    live.add(resource);
    return resource;
  };
  const release = (resource) => assert.ok(live.delete(resource));
  let groupKey = 0;
  const backend = {
    deviceGeneration: 1,
    frameActive: false,
    frameSubmissionSerial: 0,
    device: {
      limits: { maxTextureDimension3D: 2048 },
      queue: {
        writeBuffer(buffer, _offset, values) {
          writes.push([buffer.label, values[0]]);
        },
      },
    },
    resources: { get: (resource) => resource },
    bindGroupLayouts: {
      async getOrCreate({ entries }) {
        return { layout: {}, entries };
      },
    },
    pipelineLayouts: {
      async getOrCreate(layouts) {
        return { layouts };
      },
    },
    bindGroups: {
      async getOrCreate({ layout, bindings }) {
        assert.equal(layout.entries.length, bindings.length);
        return capture({ key: String(groupKey++), bindGroup: {}, layout, bindings });
      },
      release,
      getReferenceCount: () => 0,
      invalidate() {},
    },
    shaderCompiler: {
      async acquireModule({ source }) {
        return capture({ source });
      },
      release,
    },
    pipelineCompiler: {
      async acquireRender({ fragment, layout }) {
        const id = fragment.module.source.id;
        return capture({ pipeline: { id }, layout });
      },
      async acquireCompute({ compute }) {
        return capture({ pipeline: { id: compute.module.source.id } });
      },
      release,
    },
    async createBindGroup() {
      return {};
    },
    createBufferResource: capture,
    releaseBufferResource: release,
    createTextureResource: capture,
    createTextureView: () => ({}),
    releaseTextureResource: release,
  };
  const parameters = captureCloudParameters();
  const radiance = captureCloudRadianceParameters();
  const textures = {
    backend,
    samplers: [{}, {}],
    views: [{}, {}, {}, {}, {}],
    globalMapWidth: 4096,
    hasRegionalSea: true,
    regionalSeaMeta: {
      modelingDims: [512, 512, 64],
      baseAltitudeMetres: 650,
      topAltitudeMetres: 2250,
      sdfMinMetres: -450,
      sdfMaxMetres: 1867,
    },
    regionalSeaModelingView: {},
    regionalSeaDetailView: {},
    regionalSeaCirrusView: {},
    regionalSeaSampler: {},
  };
  const atmosphere = {
    backend,
    current: { uniform: {}, transmittance: {}, multipleScattering: {}, skyIrradiance: {} },
    lease: { resolved: { parameters: { bottomRadius: 6360000 } } },
    capture() {},
  };
  const configuration = readCloudConfiguration({ enabled: true, motion: { enabled: true } });
  const owner = await CloudScenePass.create({
    backend,
    textures,
    atmosphere,
    ellipsoidRadii: radii,
    parameters,
    radiance,
    globalMap: configuration.globalMap,
    motion: configuration.motion,
    defaultLayers: true,
  });
  try {
    const source = { format: 'rgba32float', width: 16, height: 16, deviceGeneration: 1, view: {} };
    const view = await owner.prepareView({
      source,
      coverage: source,
      depth: { ...source, format: 'depth32float' },
    });
    view.setPreparedColorScale(1);
    const camera = new Camera(16, 16);
    camera.setView({ destination: new Cartesian3(6378537, 0, 0) });
    const light = {
      illuminanceLux: 1,
      moonIlluminanceLux: 0,
      direction: [1, 0, 0],
      moonDirection: [0, 0, 0],
    };
    const commands = [];
    const encoder = {
      beginComputePass() {
        return {
          setPipeline: ({ id }) => commands.push(id),
          setBindGroup() {},
          dispatchWorkgroups() {},
          end() {},
        };
      },
      beginRenderPass() {
        return { setPipeline: ({ id }) => commands.push(id), setBindGroup() {}, draw() {}, end() {} };
      },
    };
    const run = (timestamp, accepted = true) => {
      backend.frameActive = true;
      owner.beginFrame(camera.frameView, light, camera.frameView, timestamp);
      owner.encodeShadows(encoder);
      owner.encode(encoder, view, {});
      if (accepted) {
        backend.frameSubmissionSerial++;
      }
      owner.endFrame();
      backend.frameActive = false;
    };
    const resourcesAfterPrepare = created.length;
    run(0, false);
    assert.equal(commands[0], 'mapzeta/cloud/regionalSeaLighting');
    assert.equal(commands.at(-1), 'mapzeta/cloud/view/regionalSea/fragment');
    run(0);
    assert.equal(owner.statistics.seaLightingDispatches, 2);
    const writesAfterAccept = writes.length;
    camera.setView({ orientation: { heading: 0.3, pitch: -0.4 } });
    run(0);
    assert.equal(
      writes.slice(writesAfterAccept).some(([label]) => label === 'Cloud regional sea controls'),
      false
    );
    run(16);
    assert.equal(owner.statistics.seaLightingDispatches, 2);
    owner.configure(parameters, radiance, { ...configuration.globalMap, enabled: false });
    run(16);
    assert.deepEqual(writes.filter(([label]) => label === 'Cloud regional sea controls').at(-1), [
      'Cloud regional sea controls',
      0,
    ]);
    assert.equal(commands.at(-1), 'mapzeta/cloud/view/legacy/fragment');
    owner.configure(parameters, radiance, configuration.globalMap);
    run(16);
    assert.equal(commands.at(-1), 'mapzeta/cloud/view/regionalSea/fragment');
    assert.equal(owner.statistics.seaLightingDispatches, 2);
    assert.equal(created.length, resourcesAfterPrepare);
  } finally {
    owner.destroy();
  }
  assert.equal(live.size, 0);
});
