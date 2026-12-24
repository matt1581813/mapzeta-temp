import test from 'node:test';
import assert from 'node:assert/strict';
import { PostProcessPipeline } from '../../../src/render/features/postProcess/PostProcessPipeline.js';
import { PostProcessStageContract } from '../../../src/render/features/postProcess/PostProcessStageContract.js';
import type { PostProcessResource, PostProcessStage } from '../../../src/render/features/postProcess/PostProcessTypes.js';
import { CloudTemporalPlugin } from '../../../src/render/features/temporalReconstruction/clouds/CloudTemporalPlugin.js';
import {
  createTemporalDisplayOptions,
  sceneTaaStrategy,
} from '../../../src/render/features/temporalReconstruction/TemporalDisplayResolve.js';
import type { TemporalLayerDisplayInput } from '../../../src/render/features/temporalReconstruction/TemporalLayerPlugin.js';
import { defaultCloudConfiguration } from '../../../src/shared/volume/Clouds.js';
import AtmosphereConfiguration from '../../../src/shared/environment/AtmosphereConfiguration.js';
import cesiumDisplayCode from '../../../src/render/features/postProcess/hdr/shaders/hdrDisplay.wgsl';
import unrealDisplayCode from '../../../src/render/features/postProcess/hdr/unreal/shaders/lutOutput.wgsl';
import type { SceneColorOwner } from '../../../src/render/gpu/SceneColorTarget.js';

function createMockColorOwner(): { owner: SceneColorOwner; created: number } {
  const state = { created: 0 };
  const owner = {
    deviceGeneration: 1,
    destroyed: false,
    device: { limits: { maxTextureDimension2D: 8192 } },
    createTextureResource(descriptor: GPUTextureDescriptor): GPUTexture {
      state.created++;
      return { label: descriptor.label } as unknown as GPUTexture;
    },
    createTextureView(): GPUTextureView {
      return {} as GPUTextureView;
    },
    releaseTextureResource(): void {},
  } as unknown as SceneColorOwner;
  return {
    owner,
    get created() {
      return state.created;
    },
  };
}

function makeDummyPlugin(): CloudTemporalPlugin {
  return new CloudTemporalPlugin({
    generation: {} as never,
    atmosphereView: {} as never,
    resolved: AtmosphereConfiguration.resolve(AtmosphereConfiguration.normalize({ enabled: true })),
    getConfiguration: () => defaultCloudConfiguration,
    getSimTimeSec: () => 0,
  });
}

test('CloudTemporalPlugin graph integrates cleanly with PostProcessPipeline in AA-off HDR mode', () => {
  const mock = createMockColorOwner();
  const pipeline = new PostProcessPipeline(mock.owner);
  const plugin = makeDummyPlugin();
  const decl = plugin.declareGraph({ width: 640, height: 360, coverageFormat: 'rgba16float' });

  const desc = (
    domain: 'environment-layers' | 'scene-linear' | 'display-encoded',
    resolution: 'internal' | 'output',
    format: GPUTextureFormat
  ) => ({ domain, resolution, width: 640, height: 360, format });

  const resources: PostProcessResource[] = [
    { id: 'environment', resourceType: 'texture', lifetime: 'imported', descriptor: desc('environment-layers', 'internal', 'rgba16float') },
    { id: 'commonHdr', resourceType: 'texture', lifetime: 'transient', descriptor: desc('scene-linear', 'internal', 'rgba32float') },
    ...decl.resources,
    { id: 'layerHdr', resourceType: 'texture', lifetime: 'transient', descriptor: desc('scene-linear', 'internal', 'rgba32float') },
    { id: 'presentation', resourceType: 'texture', lifetime: 'presentation', descriptor: desc('display-encoded', 'output', 'bgra8unorm') },
  ];

  const settled: boolean[] = [];
  const stages: PostProcessStage[] = [
    {
      contract: new PostProcessStageContract({
        name: 'Common HDR',
        phase: 'scene-composite',
        colorInput: 'environment',
        colorOutput: 'commonHdr',
        inputDomain: 'environment-layers',
        outputDomain: 'scene-linear',
        inputResolution: 'internal',
        outputResolution: 'internal',
      }),
      encode: () => {},
    },
    {
      contract: decl.stageContract,
      encode: () => {},
      settleFrame: (accepted) => settled.push(accepted),
    },
    {
      contract: new PostProcessStageContract({
        name: 'Cloud HDR composite',
        phase: 'hdr-before-temporal',
        colorInput: 'commonHdr',
        colorOutput: 'layerHdr',
        inputDomain: 'scene-linear',
        outputDomain: 'scene-linear',
        inputResolution: 'internal',
        outputResolution: 'internal',
        reads: ['commonHdr', ...decl.displayReads],
        writes: ['layerHdr'],
      }),
      encode: () => {},
    },
    {
      contract: new PostProcessStageContract({
        name: 'Display',
        phase: 'display-output',
        colorInput: 'layerHdr',
        colorOutput: 'presentation',
        inputDomain: 'scene-linear',
        outputDomain: 'display-encoded',
        inputResolution: 'internal',
        outputResolution: 'output',
      }),
      encode: () => {},
    },
  ];

  const plan = pipeline.preparePlan({ resources, stages });
  // Imported & history cloud resources must allocate ZERO scratch targets; only commonHdr + layerHdr allocate.
  assert.equal(plan.targets.get('cloudCurrentColor'), undefined);
  assert.equal(plan.targets.get('cloudPreviousColor'), undefined);
  assert.ok(plan.targets.get('commonHdr') !== undefined);
  assert.ok(plan.targets.get('layerHdr') !== undefined);
  assert.equal(plan.settlements.length, 1);

  pipeline.beginFrame(plan, {} as GPUCommandEncoder);
  pipeline.encode();
  pipeline.endFrame(true);
  assert.deepEqual(settled, [true]);

  pipeline.releasePlan(plan);
  pipeline.destroy();
});

test('CloudTemporalPlugin graph fuses with sceneTaaStrategy MRT display without polluting commonHdr', () => {
  const mock = createMockColorOwner();
  const pipeline = new PostProcessPipeline(mock.owner);
  const plugin = makeDummyPlugin();
  const decl = plugin.declareGraph({ width: 640, height: 360, coverageFormat: 'rgba16float' });

  const fakeFrame = {
    color: { width: 640, height: 360, format: 'rgba32float', view: {} as GPUTextureView },
    depth: { width: 640, height: 360, format: 'r32float', view: {} as GPUTextureView },
  };
  const fakeHistory = {
    width: 640,
    height: 360,
    motion: { width: 640, height: 360, format: 'rgba16float', view: {} as GPUTextureView },
    surface: { width: 640, height: 360, format: 'rgba8unorm', view: {} as GPUTextureView },
    frames: [fakeFrame, fakeFrame],
    readIndex: 0,
  };
  const fakeState = { settleFrame() {} };
  const recon = sceneTaaStrategy.prepare(
    { history: fakeHistory as never },
    fakeState as never,
    { mode: 'taa', blendWeight: 0.9, varianceGamma: 1.25 } as never
  );

  const stage = recon.createStage('cesium', () => {}, decl.displayReads, 'commonHdr');
  assert.ok(stage.contract.reads.includes('cloudCurrentColor'));
  assert.ok(stage.contract.reads.includes('cloudCurrentComplete'));
  assert.equal(stage.contract.colorInput, 'commonHdr');

  const desc = (
    domain: 'environment-layers' | 'scene-linear' | 'display-encoded',
    resolution: 'internal' | 'output',
    format: GPUTextureFormat
  ) => ({ domain, resolution, width: 640, height: 360, format });

  const plan = pipeline.preparePlan({
    resources: [
      { id: 'environment', resourceType: 'texture', lifetime: 'imported', descriptor: desc('environment-layers', 'internal', 'rgba16float') },
      { id: 'commonHdr', resourceType: 'texture', lifetime: 'transient', descriptor: desc('scene-linear', 'internal', 'rgba32float') },
      ...decl.resources,
      ...recon.resources[0],
      { id: 'presentation', resourceType: 'texture', lifetime: 'presentation', descriptor: desc('display-encoded', 'output', 'bgra8unorm') },
    ],
    stages: [
      {
        contract: new PostProcessStageContract({
          name: 'Common HDR',
          phase: 'scene-composite',
          colorInput: 'environment',
          colorOutput: 'commonHdr',
          inputDomain: 'environment-layers',
          outputDomain: 'scene-linear',
          inputResolution: 'internal',
          outputResolution: 'internal',
        }),
        encode: () => {},
      },
      {
        contract: decl.stageContract,
        encode: () => {},
        settleFrame: () => {},
      },
      stage,
    ],
  });
  assert.equal(plan.settlements.length, 2); // cloud history + scene TAA state

  const layerInput: TemporalLayerDisplayInput = {
    colors: [{} as GPUTextureView, {} as GPUTextureView],
    complete: [{} as GPUTextureView, {} as GPUTextureView],
    silhouetteOverride: {} as GPUTextureView,
    composition: new Float64Array([1.5, 1, 0, 0]),
  };
  const bound = recon.bindColor({ view: {} as GPUTextureView }, layerInput);
  const cesiumOpts = createTemporalDisplayOptions(
    {
      shaderId: 'test/cesium',
      label: 'Cesium',
      code: cesiumDisplayCode,
      colorFormat: 'bgra8unorm',
      uniforms: { members: [{ name: 'options', type: 'vec4<f32>' }] },
      values: { options: [0, 0, 0, 0] },
      sourceViews: [{} as GPUTextureView],
    },
    bound[0],
    'cesium'
  );
  assert.ok(cesiumOpts.code.includes('composeTemporalCloud(resolved.color,pixel)'));
  assert.ok(cesiumOpts.code.includes('@group(2) @binding(5) var cloudColor0'));
  assert.ok(cesiumOpts.code.includes('@group(2) @binding(9) var cloudOverride'));
  assert.equal(cesiumOpts.sourceViews.length, 10);

  const unrealOpts = createTemporalDisplayOptions(
    {
      shaderId: 'test/unreal',
      label: 'Unreal',
      code: unrealDisplayCode,
      colorFormat: 'bgra8unorm',
      uniforms: { members: [{ name: 'exposure', type: 'vec4<f32>' }] },
      values: { exposure: [1, 0, 0, 0] },
      sourceViews: [{} as GPUTextureView, {} as GPUTextureView, {} as GPUTextureView],
    },
    bound[0],
    'unreal'
  );
  assert.ok(unrealOpts.code.includes('composeTemporalCloud(resolved.color,pixel)'));
  assert.ok(unrealOpts.code.includes('@group(2) @binding(7) var cloudColor0'));
  assert.ok(unrealOpts.code.includes('@group(2) @binding(11) var cloudOverride'));
  assert.equal(unrealOpts.sourceViews.length, 12);

  pipeline.releasePlan(plan);
  pipeline.destroy();
});

test('CloudTemporalPlugin declares decoupled silhouetteOverride and quality-specific formats at 1440p', () => {
  const ultraPlugin = new CloudTemporalPlugin({
    generation: {} as never,
    atmosphereView: {} as never,
    resolved: AtmosphereConfiguration.resolve(AtmosphereConfiguration.normalize({ enabled: true })),
    getConfiguration: () => ({ ...defaultCloudConfiguration, quality: 'ultra' }),
    getSimTimeSec: () => 0,
  });
  const ultraDecl = ultraPlugin.declareGraph({ width: 2560, height: 1440, coverageFormat: 'rgba16float' });
  const ultraColor = ultraDecl.resources.find((r) => r.id === 'cloudCurrentColor');
  assert.equal(ultraColor?.descriptor.width, 960);
  assert.equal(ultraColor?.descriptor.height, 540);
  assert.equal(ultraColor?.descriptor.format, 'rgba16float');

  const highPlugin = new CloudTemporalPlugin({
    generation: {} as never,
    atmosphereView: {} as never,
    resolved: AtmosphereConfiguration.resolve(AtmosphereConfiguration.normalize({ enabled: true })),
    getConfiguration: () => ({ ...defaultCloudConfiguration, quality: 'high' }),
    getSimTimeSec: () => 0,
  });
  const highDecl = highPlugin.declareGraph({ width: 2560, height: 1440, coverageFormat: 'rgba16float' });
  const colorRes = highDecl.resources.find((r) => r.id === 'cloudCurrentColor');
  const overrideRes = highDecl.resources.find((r) => r.id === 'cloudSilhouetteOverride');
  assert.equal(colorRes?.descriptor.width, 768);
  assert.equal(colorRes?.descriptor.height, 432);
  assert.equal(colorRes?.descriptor.format, 'rgba16float');
  assert.ok(overrideRes !== undefined);
  assert.equal(overrideRes.descriptor.width, 2560);
  assert.equal(overrideRes.descriptor.height, 1440);
  assert.ok(highDecl.displayReads.includes('cloudSilhouetteOverride'));

  const medPlugin = new CloudTemporalPlugin({
    generation: {} as never,
    atmosphereView: {} as never,
    resolved: AtmosphereConfiguration.resolve(AtmosphereConfiguration.normalize({ enabled: true })),
    getConfiguration: () => ({ ...defaultCloudConfiguration, quality: 'medium' }),
    getSimTimeSec: () => 0,
  });
  const medDecl = medPlugin.declareGraph({ width: 2560, height: 1440, coverageFormat: 'rgba16float' });
  const medColor = medDecl.resources.find((r) => r.id === 'cloudCurrentColor');
  assert.equal(medColor?.descriptor.width, 640);
  assert.equal(medColor?.descriptor.height, 360);

  const lowPlugin = new CloudTemporalPlugin({
    generation: {} as never,
    atmosphereView: {} as never,
    resolved: AtmosphereConfiguration.resolve(AtmosphereConfiguration.normalize({ enabled: true })),
    getConfiguration: () => ({ ...defaultCloudConfiguration, quality: 'low' }),
    getSimTimeSec: () => 0,
  });
  const lowDecl = lowPlugin.declareGraph({ width: 2560, height: 1440, coverageFormat: 'rgba16float' });
  const lowColor = lowDecl.resources.find((r) => r.id === 'cloudCurrentColor');
  assert.equal(lowColor?.descriptor.width, 512);
  assert.equal(lowColor?.descriptor.height, 288);

  const refPlugin = new CloudTemporalPlugin({
    generation: {} as never,
    atmosphereView: {} as never,
    resolved: AtmosphereConfiguration.resolve(AtmosphereConfiguration.normalize({ enabled: true })),
    getConfiguration: () => ({ ...defaultCloudConfiguration, quality: 'reference' }),
    getSimTimeSec: () => 0,
  });
  const refDecl = refPlugin.declareGraph({ width: 2560, height: 1440, coverageFormat: 'rgba16float' });
  const refColor = refDecl.resources.find((r) => r.id === 'cloudCurrentColor');
  assert.equal(refColor?.descriptor.width, 2560);
  assert.equal(refColor?.descriptor.height, 1440);
  assert.equal(refColor?.descriptor.format, 'rgba32float');
  assert.equal(refDecl.resources.find((r) => r.id === 'cloudSilhouetteOverride'), undefined);
});
