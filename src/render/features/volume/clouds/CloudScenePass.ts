/**
 * Main-scene volumetric cloud pass (CloudFieldCache + CloudSceneMarch).
 *
 * Reuses MapZeta's native AtmosphereMedium transmittance, AtmosphereViewRenderer aerial/horizon
 * 3D LUTs & samplingUniformSlot (ZERO duplicate atmosphere passes), and Reverse-Z sceneDepth
 * occlusion. Managed strictly through WebGPUBackend + ShaderSystem with zero independent submit.
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../../gpu/SceneColorTarget.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';
import type { CloudConfiguration } from '../../../../shared/volume/Clouds.js';
import type {
  AtmosphereViewFrame,
  AtmosphereViewRenderer,
} from '../../environment/atmosphere/AtmosphereViewRenderer.js';
import { withAtmosphereViewGeometry } from '../../environment/atmosphere/AtmosphereShaderSource.js';
import type { NaturalLightSnapshot } from '../../environment/lighting/NaturalLightingState.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import scatteringUtilsCode from '../../../gpu/shaderLibrary/scatteringUtils.wgsl';
import fullscreenUvVertexCode from '../../../gpu/shaderLibrary/fullscreenTriangleUvVertex.wgsl';
import depthCode from '../../../gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import { createManagedCloudFieldCache, type CloudFieldCache } from './CloudFieldCache.js';
import type { CloudEnvironmentGeneration } from './CloudEnvironment.js';
import {
  CLOUD_SCENE_UNIFORM_BYTES,
  CLOUD_UNIFORM_BYTES,
  CloudFrameCoordinates,
} from './CloudFrameCoordinates.js';
import cloudSceneCommonCode from './shaders/cloudSceneCommon.wgsl';
import cloudFieldCoreCode from './shaders/cloudFieldCore.wgsl';
import cloudMarchCoreCode from './shaders/cloudMarchCore.wgsl';
import cloudSceneMarchTemplate from './shaders/cloudSceneMarch.wgsl';

export interface CloudScenePassOptions {
  readonly backend: WebGPUBackend;
  readonly generation: CloudEnvironmentGeneration;
  readonly atmosphereView: AtmosphereViewRenderer;
  readonly resolved: ResolvedAtmosphere;
  readonly coverage: SceneColorSnapshot;
  readonly depth: SceneDepthSnapshot;
  readonly signal: AbortSignal;
}

export interface CloudMarchTargets {
  readonly colorView: GPUTextureView;
  readonly distView: GPUTextureView;
  readonly completeView: GPUTextureView;
}

export class CloudScenePass {
  readonly coordinates = new CloudFrameCoordinates();

  private readonly _backend: WebGPUBackend;
  private readonly _generation: CloudEnvironmentGeneration;
  private readonly _atmosphereView: AtmosphereViewRenderer;
  private readonly _resolved: ResolvedAtmosphere;
  private readonly _coverage: SceneColorSnapshot;
  private readonly _depth: SceneDepthSnapshot;
  private readonly _hasHorizon: boolean;

  private _cloudUniformBuf: GPUBuffer | undefined;
  private _sceneUniformBuf: GPUBuffer | undefined;
  private _fieldCache: CloudFieldCache | undefined;

  private _sharedLayout: BindGroupLayoutRecord | undefined;
  private _sharedGroup: BindGroupRecord | undefined;
  private _materialGroup: BindGroupRecord | undefined;
  private _atmoSceneGroups: readonly [BindGroupRecord, BindGroupRecord] | undefined;
  private _aerialIdentities: readonly [GPUTexture, GPUTexture] | undefined;

  private _vertModule: ShaderModuleHandle | undefined;
  private _fragModule: ShaderModuleHandle | undefined;
  private _marchPipe: PipelineHandle<GPURenderPipeline> | undefined;

  private _currentAtmoFrame: AtmosphereViewFrame | undefined;
  private _destroyed = false;

  private constructor(options: CloudScenePassOptions) {
    this._backend = options.backend;
    this._generation = options.generation;
    this._atmosphereView = options.atmosphereView;
    this._resolved = options.resolved;
    this._coverage = options.coverage;
    this._depth = options.depth;
    this._hasHorizon = options.atmosphereView.outputs[0]?.horizon !== undefined;
  }

  static async create(options: CloudScenePassOptions): Promise<CloudScenePass> {
    const pass = new CloudScenePass(options);
    try {
      await pass._prepare(options.signal);
      return pass;
    } catch (error) {
      pass.destroy();
      throw error;
    }
  }

  get sharedLayout(): BindGroupLayoutRecord {
    return this._sharedLayout!;
  }

  get sharedGroup(): GPUBindGroup {
    return this._sharedGroup!.bindGroup!;
  }

  get cloudUniformBuffer(): GPUBuffer {
    return this._cloudUniformBuf!;
  }

  get staticResources(): CloudEnvironmentGeneration['resources'] {
    return this._generation.resources;
  }

  /** Capture current camera, atmosphere, light, and cloud settings into retained uniform buffers. */
  captureFrame(
    displayView: FrameView,
    rasterView: FrameView,
    atmoFrame: AtmosphereViewFrame,
    light: NaturalLightSnapshot,
    configuration: CloudConfiguration,
    width: number,
    height: number,
    simTimeSec: number,
    jitterUv?: readonly [number, number]
  ): void {
    this._currentAtmoFrame = atmoFrame;
    this.coordinates.capture({
      displayView,
      rasterView,
      atmosphereView: atmoFrame.view,
      light,
      resolved: this._resolved,
      configuration,
      width,
      height,
      simTimeSec,
      hasHorizon: this._hasHorizon,
      jitterUv,
    });
    const queue = this._backend.device.queue;
    queue.writeBuffer(this._cloudUniformBuf!, 0, this.coordinates.cloudUniforms);
    queue.writeBuffer(this._sceneUniformBuf!, 0, this.coordinates.sceneUniforms);
  }

  /** Encode CloudFieldCache + CloudSceneMarch directly into Scene Worker's sole GPUCommandEncoder. */
  encodeMarch(encoder: GPUCommandEncoder, targets: CloudMarchTargets): void {
    const atmoFrame = this._currentAtmoFrame;
    if (atmoFrame === undefined || this._destroyed) {
      return;
    }
    // 1. Two-cascade volumetric cloud field & multiple-scattering cache (±6.5 km & ±42 km)
    const fieldPass = encoder.beginComputePass({ label: 'MapZeta cloud field cache' });
    try {
      this._fieldCache!.encode(fieldPass);
    } finally {
      fieldPass.end();
    }

    // 2. Full-resolution 1x1 cloud march consuming MapZeta native AtmosphereViewRenderer AP/Horizon + Reverse-Z depth
    const aerialIdx = atmoFrame.output.aerial.texture === this._aerialIdentities![0] ? 0 : 1;
    const atmoGroup = this._atmoSceneGroups![aerialIdx]!;
    const marchPass = encoder.beginRenderPass({
      label: 'MapZeta cloud scene march',
      colorAttachments: [
        { view: targets.colorView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        { view: targets.distView, loadOp: 'clear', storeOp: 'store', clearValue: [-1, 0, 0, 0] },
        { view: targets.completeView, loadOp: 'clear', storeOp: 'store', clearValue: [1, 0, 0, 0] },
      ],
    });
    try {
      marchPass.setPipeline(this._marchPipe!.pipeline!);
      marchPass.setBindGroup(0, this._sharedGroup!.bindGroup!);
      marchPass.setBindGroup(1, this._materialGroup!.bindGroup!);
      marchPass.setBindGroup(2, atmoGroup.bindGroup!, [atmoFrame.uniform.offset]);
      marchPass.draw(3);
    } finally {
      marchPass.end();
    }
  }

  invalidate(reason: string): void {
    this.coordinates.invalidate(reason);
  }

  settleFrame(accepted: boolean): void {
    this._currentAtmoFrame = undefined;
    this.coordinates.settleFrame(accepted);
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    const b = this._backend;
    const releaseGroup = (g: BindGroupRecord | undefined): void => {
      if (g !== undefined) {
        b.bindGroups.release(g);
        if (b.bindGroups.getReferenceCount(g.key) === 0) {
          b.bindGroups.invalidate(g.key);
        }
      }
    };
    releaseGroup(this._sharedGroup);
    releaseGroup(this._materialGroup);
    releaseGroup(this._atmoSceneGroups?.[0]);
    releaseGroup(this._atmoSceneGroups?.[1]);
    this._sharedGroup = undefined;
    this._materialGroup = undefined;
    this._atmoSceneGroups = undefined;
    if (this._marchPipe !== undefined) {
      b.pipelineCompiler.release(this._marchPipe);
      this._marchPipe = undefined;
    }
    if (this._vertModule !== undefined) {
      b.shaderCompiler.release(this._vertModule);
      this._vertModule = undefined;
    }
    if (this._fragModule !== undefined) {
      b.shaderCompiler.release(this._fragModule);
      this._fragModule = undefined;
    }
    this._fieldCache?.destroy();
    this._fieldCache = undefined;
    if (!b.destroyed) {
      if (this._cloudUniformBuf !== undefined) {
        b.releaseBufferResource(this._cloudUniformBuf);
      }
      if (this._sceneUniformBuf !== undefined) {
        b.releaseBufferResource(this._sceneUniformBuf);
      }
    }
    this._cloudUniformBuf = undefined;
    this._sceneUniformBuf = undefined;
  }

  private async _prepare(signal: AbortSignal): Promise<void> {
    const b = this._backend;
    const res = this._generation.resources;
    signal.throwIfAborted();

    this._cloudUniformBuf = b.createBufferResource({
      label: 'MapZeta cloud uniforms',
      size: CLOUD_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._sceneUniformBuf = b.createBufferResource({
      label: 'MapZeta cloud scene depth uniforms',
      size: CLOUD_SCENE_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const fieldPrefix = scatteringUtilsCode + '\n' + cloudSceneCommonCode + '\n' + cloudFieldCoreCode;
    this._fieldCache = await createManagedCloudFieldCache(
      b,
      fieldPrefix,
      this._cloudUniformBuf,
      res.repeatSampler,
      res.clampSampler,
      res.noiseView,
      res.weatherMapView,
      res.detailView,
      signal
    );
    signal.throwIfAborted();

    // Expand main-scene march shader with native MapZeta AtmosphereViewGeometry + shared cloudMarchCore.
    const marchTemplate = cloudSceneMarchTemplate
      .replace(
        '/* CLOUD_HORIZON_TEXTURE */',
        this._hasHorizon ? '@group(2) @binding(4) var horizonTexture: texture_3d<f32>;' : ''
      )
      .replace('/* CLOUD_HORIZON_SAMPLING */', this._hasHorizon ? '/* ATM_HORIZON_SAMPLING */' : '')
      .replace(
        '/* CLOUD_AERIAL_RESOLVE */',
        this._hasHorizon ? '/* ATM_AERIAL_RESOLVE_HORIZON */' : '/* ATM_AERIAL_RESOLVE */'
      )
      .replace('/* CLOUD_MARCH_CORE */', cloudMarchCoreCode);

    const fragCode =
      depthCode +
      '\n' +
      scatteringUtilsCode +
      '\n' +
      cloudSceneCommonCode +
      '\n' +
      cloudFieldCoreCode +
      '\n' +
      withAtmosphereViewGeometry(marchTemplate);

    const [vertSource, fragSource] = await Promise.all([
      createShaderSource({
        id: 'mapzeta/clouds/fullscreenUvVertex',
        stage: 'vertex',
        code: fullscreenUvVertexCode,
        entryPoints: ['mzFullscreenUvVertexMain'],
      }),
      createShaderSource({
        id: `mapzeta/clouds/sceneMarch/${this._hasHorizon ? 'horizon' : 'standard'}`,
        stage: 'fragment',
        code: fragCode,
        entryPoints: ['lcSceneMarchFragmentMain'],
      }),
    ]);
    [this._vertModule, this._fragModule] = await Promise.all([
      b.shaderCompiler.acquireModule({ source: vertSource }),
      b.shaderCompiler.acquireModule({ source: fragSource }),
    ]);
    signal.throwIfAborted();

    const FS = GPUShaderStage.FRAGMENT;
    const CF = GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT;
    const tex2d = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: FS,
      texture: { sampleType: 'float', viewDimension: '2d' },
    });
    const tex3d = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: FS,
      texture: { sampleType: 'float', viewDimension: '3d' },
    });

    const atmoEntries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: FS, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 512 } },
      { binding: 1, visibility: FS, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 2, visibility: FS, sampler: { type: 'filtering' } },
      { binding: 3, visibility: FS, texture: { sampleType: 'depth', viewDimension: '2d' } },
    ];
    if (this._hasHorizon) {
      atmoEntries.push({ binding: 4, visibility: FS, texture: { sampleType: 'float', viewDimension: '3d' } });
    }

    const [sharedLayout, materialLayout, atmoSceneLayout, emptyLayout] = await Promise.all([
      b.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: CF, buffer: { type: 'uniform', minBindingSize: CLOUD_UNIFORM_BYTES } },
          { binding: 1, visibility: CF, sampler: { type: 'filtering' } },
          { binding: 2, visibility: CF, sampler: { type: 'filtering' } },
          { binding: 3, visibility: FS, buffer: { type: 'uniform', minBindingSize: CLOUD_SCENE_UNIFORM_BYTES } },
        ],
      }),
      b.bindGroupLayouts.getOrCreate({
        entries: [
          tex2d(0),
          tex2d(1),
          tex3d(4),
          tex2d(5),
          tex3d(6),
          tex2d(7),
          tex2d(8),
          tex2d(9),
          tex3d(10),
          tex2d(11),
          tex3d(12),
          tex3d(14),
          tex3d(15),
        ],
      }),
      b.bindGroupLayouts.getOrCreate({ entries: atmoEntries }),
      b.bindGroupLayouts.getOrCreate({ entries: [] }),
    ]);
    this._sharedLayout = sharedLayout;

    const pipelineLayout = await b.pipelineLayouts.getOrCreate([
      sharedLayout,
      materialLayout,
      atmoSceneLayout,
      emptyLayout,
    ]);
    this._marchPipe = await b.pipelineCompiler.acquireRender({
      layout: pipelineLayout,
      vertex: { module: this._vertModule, entryPoint: 'mzFullscreenUvVertexMain' },
      fragment: {
        module: this._fragModule,
        entryPoint: 'lcSceneMarchFragmentMain',
        targets: [{ format: 'rgba32float' }, { format: 'r32float' }, { format: 'rg8unorm' }],
      },
      primitive: { topology: 'triangle-list' },
    });
    signal.throwIfAborted();

    // Find the 2 distinct aerial outputs owned by AtmosphereViewRenderer.
    const outputs = this._atmosphereView.outputs;
    const out0 = outputs[0]!;
    const out1 = outputs.find((o) => o.aerial.texture !== out0.aerial.texture) ?? out0;
    this._aerialIdentities = [out0.aerial.texture, out1.aerial.texture];
    const atmoSlot = this._atmosphereView.samplingUniformSlot;

    const makeAtmoGroup = (output: typeof out0): Promise<BindGroupRecord> =>
      b.bindGroups.getOrCreate({
        layout: atmoSceneLayout,
        bindings: [
          { binding: 0, resource: b.resources.get(atmoSlot.buffer), staticOffset: 0, staticSize: 512 },
          { binding: 1, resource: b.resources.get(output.aerial.view) },
          { binding: 2, resource: b.resources.get(output.sampler) },
          { binding: 3, resource: b.resources.get(this._depth.view) },
          ...(this._hasHorizon ? [{ binding: 4, resource: b.resources.get(output.horizon!.view) }] : []),
        ],
      });

    const [sharedGroup, materialGroup, atmoGroup0, atmoGroup1] = await Promise.all([
      b.bindGroups.getOrCreate({
        layout: sharedLayout,
        bindings: [
          { binding: 0, resource: b.resources.get(this._cloudUniformBuf) },
          { binding: 1, resource: b.resources.get(res.repeatSampler) },
          { binding: 2, resource: b.resources.get(res.clampSampler) },
          { binding: 3, resource: b.resources.get(this._sceneUniformBuf) },
        ],
      }),
      b.bindGroups.getOrCreate({
        layout: materialLayout,
        bindings: [
          { binding: 0, resource: b.resources.get(this._generation.transmittanceView) },
          { binding: 1, resource: b.resources.get(this._generation.skyIrradianceView) },
          { binding: 4, resource: b.resources.get(res.noiseView) },
          { binding: 5, resource: b.resources.get(res.weatherMapView) },
          { binding: 6, resource: b.resources.get(res.detailView) },
          { binding: 7, resource: b.resources.get(res.curlView) },
          { binding: 8, resource: b.resources.get(res.blueNoiseView) },
          { binding: 9, resource: b.resources.get(this._fieldCache.columns) },
          { binding: 10, resource: b.resources.get(this._fieldCache.lighting) },
          { binding: 11, resource: b.resources.get(this._fieldCache.columnsFar) },
          { binding: 12, resource: b.resources.get(this._fieldCache.lightingFar) },
          { binding: 14, resource: b.resources.get(this._fieldCache.source) },
          { binding: 15, resource: b.resources.get(this._fieldCache.orders) },
        ],
      }),
      makeAtmoGroup(out0),
      makeAtmoGroup(out1),
    ]);
    this._sharedGroup = sharedGroup;
    this._materialGroup = materialGroup;
    this._atmoSceneGroups = [atmoGroup0, atmoGroup1];
  }
}
