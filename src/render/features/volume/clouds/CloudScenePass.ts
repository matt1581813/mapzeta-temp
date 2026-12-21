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
import type { CloudConfiguration, CloudQualityProfile } from '../../../../shared/volume/Clouds.js';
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
import {
  createManagedCloudFieldCache,
  type CloudFieldGenerationViews,
  type ManagedCloudFieldCache,
} from './CloudFieldCache.js';
import { CloudDiagnosticCounterRecorder } from './CloudDiagnosticCounterRecorder.js';
import type { CloudPassTimestampWrites } from './CloudGpuTelemetry.js';
import type { CloudDiagnosticCounterSample } from '../../../../shared/volume/CloudDiagnostics.js';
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
import cloudSilhouetteOverrideTemplate from './shaders/cloudSilhouetteOverride.wgsl';

export interface CloudScenePassOptions {
  readonly backend: WebGPUBackend;
  readonly generation: CloudEnvironmentGeneration;
  readonly atmosphereView: AtmosphereViewRenderer;
  readonly resolved: ResolvedAtmosphere;
  readonly coverage: SceneColorSnapshot;
  readonly depth: SceneDepthSnapshot;
  readonly profile: CloudQualityProfile;
  readonly marchCompleteView?: GPUTextureView | undefined;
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
  private readonly _profile: CloudQualityProfile;
  private readonly _marchCompleteView: GPUTextureView | undefined;
  private readonly _hasHorizon: boolean;

  private _cloudUniformBuf: GPUBuffer | undefined;
  private _sceneUniformBuf: GPUBuffer | undefined;
  private _fieldCache: ManagedCloudFieldCache | undefined;

  private _sharedLayout: BindGroupLayoutRecord | undefined;
  private _sharedGroup: BindGroupRecord | undefined;
  private _materialGroups: readonly [BindGroupRecord, BindGroupRecord] | undefined;
  private _atmoSceneGroups: readonly [BindGroupRecord, BindGroupRecord] | undefined;
  private _aerialIdentities: readonly [GPUTexture, GPUTexture] | undefined;

  private _vertModule: ShaderModuleHandle | undefined;
  private _fragModule: ShaderModuleHandle | undefined;
  private _marchPipe: PipelineHandle<GPURenderPipeline> | undefined;

  private _overrideFragModule: ShaderModuleHandle | undefined;
  private _overridePipe: PipelineHandle<GPURenderPipeline> | undefined;
  private _overrideGroup: BindGroupRecord | undefined;

  private _sharedLayoutRef: BindGroupLayoutRecord | undefined;
  private _materialLayoutRef: BindGroupLayoutRecord | undefined;
  private _atmoSceneLayoutRef: BindGroupLayoutRecord | undefined;
  private _diagFragModule: ShaderModuleHandle | undefined;
  private _diagMarchPipe: PipelineHandle<GPURenderPipeline> | undefined;
  private _diagGroup: BindGroupRecord | undefined;
  private _diagPreparePromise: Promise<void> | undefined;
  private readonly _diagRecorder: CloudDiagnosticCounterRecorder;

  private _currentAtmoFrame: AtmosphereViewFrame | undefined;
  private _fieldEncodedThisFrame = false;
  private _lastWidth = 1;
  private _lastHeight = 1;
  private _destroyed = false;

  private constructor(options: CloudScenePassOptions) {
    this._backend = options.backend;
    this._generation = options.generation;
    this._atmosphereView = options.atmosphereView;
    this._resolved = options.resolved;
    this._coverage = options.coverage;
    this._depth = options.depth;
    this._profile = options.profile;
    this._marchCompleteView = options.marchCompleteView;
    this._hasHorizon = options.atmosphereView.outputs[0]?.horizon !== undefined;
    this._diagRecorder = new CloudDiagnosticCounterRecorder(options.backend);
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

  get hasHorizon(): boolean {
    return this._hasHorizon;
  }

  getDiagnosticCounters(): CloudDiagnosticCounterSample | undefined {
    return this._diagRecorder.latest;
  }

  /** Lazily compile the opt-in @group(3) atomic counter shader variant and sample the next accepted frame. */
  async requestDiagnosticSample(): Promise<CloudDiagnosticCounterSample | undefined> {
    if (this._destroyed) {
      return undefined;
    }
    await this._ensureDiagnosticPipeline();
    if (this._destroyed || this._diagMarchPipe === undefined || this._diagGroup === undefined) {
      return undefined;
    }
    return this._diagRecorder.requestSample();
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
    this._fieldEncodedThisFrame = false;
    this._lastWidth = width;
    this._lastHeight = height;
    this.coordinates.capture({
      displayView,
      rasterView,
      atmosphereView: atmoFrame.view,
      light,
      resolved: this._resolved,
      configuration,
      width,
      height,
      outputWidth: this._profile.outputWidth,
      outputHeight: this._profile.outputHeight,
      useDynamicStorageScale: this._profile.useDynamicStorageScale,
      simTimeSec,
      hasHorizon: this._hasHorizon,
      jitterUv,
    });
    this._fieldCache!.captureFrame({
      cloudUniforms: this.coordinates.cloudUniforms,
      anchorWorldEastM: this.coordinates.worldAnchorEastMetres,
      anchorWorldNorthM: this.coordinates.worldAnchorNorthMetres,
      forceBurst: this.coordinates.fieldBurstNeeded,
    });
    this.coordinates.packFieldSnapshot(this._fieldCache!.frontMeta);
    const queue = this._backend.device.queue;
    queue.writeBuffer(this._cloudUniformBuf!, 0, this.coordinates.cloudUniforms);
    queue.writeBuffer(this._sceneUniformBuf!, 0, this.coordinates.sceneUniforms);
  }

  /** Encode CloudFieldCache update pass once per frame (callable early before opaque passes for future cloud shadows). */
  encodeFieldUpdate(
    encoder: GPUCommandEncoder,
    timestampWrites?: GPUComputePassTimestampWrites
  ): void {
    if (this._destroyed || this._fieldEncodedThisFrame) {
      return;
    }
    this._fieldEncodedThisFrame = true;
    const fieldPass = encoder.beginComputePass({
      label: 'MapZeta cloud field cache',
      ...(timestampWrites !== undefined ? { timestampWrites } : {}),
    });
    try {
      this._fieldCache!.encode(fieldPass);
    } finally {
      fieldPass.end();
    }
  }

  /** Encode CloudFieldCache (if not already run this frame) + CloudSceneMarch into Scene Worker's sole GPUCommandEncoder. */
  encodeMarch(
    encoder: GPUCommandEncoder,
    targets: CloudMarchTargets,
    timestamps?: CloudPassTimestampWrites
  ): void {
    const atmoFrame = this._currentAtmoFrame;
    if (atmoFrame === undefined || this._destroyed) {
      return;
    }
    // 1. Two-cascade volumetric cloud field & multiple-scattering cache (±6.5 km & ±42 km)
    this.encodeFieldUpdate(encoder, timestamps?.field);

    // 2. Internal-resolution volumetric cloud march consuming AtmosphereViewRenderer AP/Horizon + Reverse-Z depth
    const captureDiag =
      this._diagRecorder.shouldCapture &&
      this._diagMarchPipe !== undefined &&
      this._diagGroup !== undefined;
    if (captureDiag) {
      this._diagRecorder.encodeClear(encoder);
    }
    const aerialIdx = atmoFrame.output.aerial.texture === this._aerialIdentities![0] ? 0 : 1;
    const atmoGroup = this._atmoSceneGroups![aerialIdx]!;
    const materialGroup = this._materialGroups![this._fieldCache!.activeFrontIndex]!;
    const marchPass = encoder.beginRenderPass({
      label: captureDiag ? 'MapZeta cloud scene march (diag)' : 'MapZeta cloud scene march',
      colorAttachments: [
        { view: targets.colorView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        { view: targets.distView, loadOp: 'clear', storeOp: 'store', clearValue: [-1, 0, 0, 0] },
        { view: targets.completeView, loadOp: 'clear', storeOp: 'store', clearValue: [1, 0, 0, 1] },
      ],
      ...(timestamps?.march !== undefined ? { timestampWrites: timestamps.march } : {}),
    });
    try {
      marchPass.setPipeline(captureDiag ? this._diagMarchPipe!.pipeline! : this._marchPipe!.pipeline!);
      marchPass.setBindGroup(0, this._sharedGroup!.bindGroup!);
      marchPass.setBindGroup(1, materialGroup.bindGroup!);
      marchPass.setBindGroup(2, atmoGroup.bindGroup!, [atmoFrame.uniform.offset]);
      if (captureDiag) {
        marchPass.setBindGroup(3, this._diagGroup!.bindGroup!);
      }
      marchPass.draw(3);
    } finally {
      marchPass.end();
    }
    if (captureDiag) {
      this._diagRecorder.encodeCopy(
        encoder,
        this._backend.frameSubmissionSerial,
        this._lastWidth,
        this._lastHeight
      );
    }
  }

  /** Encode full-resolution 3-state silhouette classifier & sparse Partial repair pass (decoupled resolution only). */
  encodeSilhouetteOverride(
    encoder: GPUCommandEncoder,
    overrideView: GPUTextureView,
    timestampWrites?: GPURenderPassTimestampWrites
  ): void {
    const atmoFrame = this._currentAtmoFrame;
    if (
      atmoFrame === undefined ||
      this._destroyed ||
      this._overridePipe === undefined ||
      this._overrideGroup === undefined
    ) {
      return;
    }
    const aerialIdx = atmoFrame.output.aerial.texture === this._aerialIdentities![0] ? 0 : 1;
    const atmoGroup = this._atmoSceneGroups![aerialIdx]!;
    const materialGroup = this._materialGroups![this._fieldCache!.activeFrontIndex]!;
    const overridePass = encoder.beginRenderPass({
      label: 'MapZeta cloud silhouette override',
      colorAttachments: [
        { view: overrideView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, -2.0] },
      ],
      ...(timestampWrites !== undefined ? { timestampWrites } : {}),
    });
    try {
      overridePass.setPipeline(this._overridePipe.pipeline!);
      overridePass.setBindGroup(0, this._sharedGroup!.bindGroup!);
      overridePass.setBindGroup(1, materialGroup.bindGroup!);
      overridePass.setBindGroup(2, atmoGroup.bindGroup!, [atmoFrame.uniform.offset]);
      overridePass.setBindGroup(3, this._overrideGroup.bindGroup!);
      overridePass.draw(3);
    } finally {
      overridePass.end();
    }
  }

  invalidate(reason: string): void {
    this.coordinates.invalidate(reason);
    if (reason !== 'history-invalid') {
      this._fieldCache?.invalidate();
    }
  }

  settleFrame(accepted: boolean): void {
    this._currentAtmoFrame = undefined;
    this._fieldEncodedThisFrame = false;
    this._fieldCache?.settleFrame(accepted);
    this.coordinates.settleFrame(accepted);
    this._diagRecorder.settleFrame(accepted);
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
    if (this._materialGroups !== undefined) {
      releaseGroup(this._materialGroups[0]);
      if (this._materialGroups[1] !== this._materialGroups[0]) {
        releaseGroup(this._materialGroups[1]);
      }
    }
    releaseGroup(this._atmoSceneGroups?.[0]);
    releaseGroup(this._atmoSceneGroups?.[1]);
    releaseGroup(this._overrideGroup);
    releaseGroup(this._diagGroup);
    this._sharedGroup = undefined;
    this._materialGroups = undefined;
    this._atmoSceneGroups = undefined;
    this._overrideGroup = undefined;
    this._diagGroup = undefined;
    if (this._overridePipe !== undefined) {
      b.pipelineCompiler.release(this._overridePipe);
      this._overridePipe = undefined;
    }
    if (this._overrideFragModule !== undefined) {
      b.shaderCompiler.release(this._overrideFragModule);
      this._overrideFragModule = undefined;
    }
    if (this._diagMarchPipe !== undefined) {
      b.pipelineCompiler.release(this._diagMarchPipe);
      this._diagMarchPipe = undefined;
    }
    if (this._diagFragModule !== undefined) {
      b.shaderCompiler.release(this._diagFragModule);
      this._diagFragModule = undefined;
    }
    this._diagRecorder.destroy();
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
      this._profile,
      this._cloudUniformBuf,
      res.repeatSampler,
      res.clampSampler,
      res.noiseView,
      res.weatherMapView,
      res.detailView,
      res.growthSlicesView,
      signal
    );
    signal.throwIfAborted();

    const fragCode = this._buildMarchFragmentCode(false);
    const needOverride = this._profile.decoupledResolution && this._marchCompleteView !== undefined;

    const [vertSource, fragSource, overrideSource] = await Promise.all([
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
      needOverride
        ? createShaderSource({
            id: `mapzeta/clouds/silhouetteOverride/${this._hasHorizon ? 'horizon' : 'standard'}`,
            stage: 'fragment',
            code: fragCode + '\n' + cloudSilhouetteOverrideTemplate,
            entryPoints: ['lcSilhouetteOverrideFragmentMain'],
          })
        : Promise.resolve(undefined),
    ]);
    [this._vertModule, this._fragModule, this._overrideFragModule] = await Promise.all([
      b.shaderCompiler.acquireModule({ source: vertSource }),
      b.shaderCompiler.acquireModule({ source: fragSource }),
      overrideSource !== undefined ? b.shaderCompiler.acquireModule({ source: overrideSource }) : Promise.resolve(undefined),
    ]);
    signal.throwIfAborted();

    const FS = GPUShaderStage.FRAGMENT;
    const CF = GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT;
    const tex2d = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: FS,
      texture: { sampleType: 'float', viewDimension: '2d' },
    });
    const tex2dArray = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: FS,
      texture: { sampleType: 'float', viewDimension: '2d-array' },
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

    const [sharedLayout, materialLayout, atmoSceneLayout, emptyLayout, overrideLayout] = await Promise.all([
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
          tex2dArray(9),
          tex3d(10),
          tex2dArray(11),
          tex3d(14),
          tex3d(15),
        ],
      }),
      b.bindGroupLayouts.getOrCreate({ entries: atmoEntries }),
      b.bindGroupLayouts.getOrCreate({ entries: [] }),
      needOverride
        ? b.bindGroupLayouts.getOrCreate({
            entries: [
              {
                binding: 0,
                visibility: FS,
                texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
              },
            ],
          })
        : Promise.resolve(undefined),
    ]);
    this._sharedLayout = sharedLayout;
    this._sharedLayoutRef = sharedLayout;
    this._materialLayoutRef = materialLayout;
    this._atmoSceneLayoutRef = atmoSceneLayout;

    const fieldConstants = this._fieldConstants();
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
        constants: fieldConstants,
        targets: [
          { format: this._profile.colorFormat },
          { format: 'r32float' },
          { format: this._profile.completeFormat },
        ],
      },
      primitive: { topology: 'triangle-list' },
    });
    if (needOverride && overrideLayout !== undefined && this._overrideFragModule !== undefined) {
      const overridePipelineLayout = await b.pipelineLayouts.getOrCreate([
        sharedLayout,
        materialLayout,
        atmoSceneLayout,
        overrideLayout,
      ]);
      this._overridePipe = await b.pipelineCompiler.acquireRender({
        layout: overridePipelineLayout,
        vertex: { module: this._vertModule, entryPoint: 'mzFullscreenUvVertexMain' },
        fragment: {
          module: this._overrideFragModule,
          entryPoint: 'lcSilhouetteOverrideFragmentMain',
          constants: fieldConstants,
          targets: [{ format: 'rgba16float' }],
        },
        primitive: { topology: 'triangle-list' },
      });
    }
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

    const makeMaterialGroup = (gen: CloudFieldGenerationViews): Promise<BindGroupRecord> =>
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
          { binding: 9, resource: b.resources.get(gen.columns) },
          { binding: 10, resource: b.resources.get(gen.lighting) },
          { binding: 11, resource: b.resources.get(res.growthSlicesView) },
          { binding: 14, resource: b.resources.get(gen.source) },
          { binding: 15, resource: b.resources.get(gen.orders) },
        ],
      });

    const [gen0, gen1] = this._fieldCache.generations;
    const [sharedGroup, mat0, mat1, atmoGroup0, atmoGroup1, overrideGroup] = await Promise.all([
      b.bindGroups.getOrCreate({
        layout: sharedLayout,
        bindings: [
          { binding: 0, resource: b.resources.get(this._cloudUniformBuf) },
          { binding: 1, resource: b.resources.get(res.repeatSampler) },
          { binding: 2, resource: b.resources.get(res.clampSampler) },
          { binding: 3, resource: b.resources.get(this._sceneUniformBuf) },
        ],
      }),
      makeMaterialGroup(gen0),
      gen1 !== gen0 ? makeMaterialGroup(gen1) : Promise.resolve(undefined),
      makeAtmoGroup(out0),
      makeAtmoGroup(out1),
      needOverride && overrideLayout !== undefined && this._marchCompleteView !== undefined
        ? b.bindGroups.getOrCreate({
            layout: overrideLayout,
            bindings: [{ binding: 0, resource: b.resources.get(this._marchCompleteView) }],
          })
        : Promise.resolve(undefined),
    ]);
    this._sharedGroup = sharedGroup;
    this._materialGroups = [mat0, mat1 ?? mat0];
    this._atmoSceneGroups = [atmoGroup0, atmoGroup1];
    this._overrideGroup = overrideGroup;
  }

  private _fieldConstants(): Record<string, number> {
    const tier =
      this._profile.quality === 'reference'
        ? 0
        : this._profile.quality === 'high'
          ? 1
          : this._profile.quality === 'medium'
            ? 2
            : 3;
    return {
      lcGridSize: this._profile.fieldGridSize,
      lcNearCount: this._profile.fieldNearSlices,
      lcFarCount: this._profile.fieldFarSlices,
      lcTier: tier,
    };
  }

  private _buildMarchFragmentCode(diagnostic: boolean): string {
    let marchTemplate = cloudSceneMarchTemplate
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

    if (diagnostic) {
      marchTemplate = marchTemplate
        .replace(
          '/* CLOUD_DIAG_BINDING */',
          `struct LcDiagCounters { c: array<atomic<u32>, 16> };
@group(3) @binding(0) var<storage, read_write> lcDiag: LcDiagCounters;
fn lcDiagAdd64(loIdx: u32, hiIdx: u32, val: u32) {
  if (val == 0u) { return; }
  let prev = atomicAdd(&lcDiag.c[loIdx], val);
  if (prev + val < prev) { atomicAdd(&lcDiag.c[hiIdx], 1u); }
}`
        )
        .replace('/* CLOUD_DIAG_INIT */', 'atomicAdd(&lcDiag.c[0], 1u);')
        .replace(
          '/* CLOUD_DIAG_TRACE_INIT */',
          'var diagSteps = 0u; var diagRad = 0u; var diagNonZero = 0u; var diagSkipM = 0.0;'
        )
        .replace('/* CLOUD_DIAG_CLIP */', 'if (clippedByScene) { atomicAdd(&lcDiag.c[2], 1u); }')
        .replace('/* CLOUD_DIAG_SHELL_HIT */', 'atomicAdd(&lcDiag.c[1], 1u);')
        .replaceAll('/* CLOUD_DIAG_SKIP */', 'diagSkipM += max(0.0, end - t);')
        .replaceAll('/* CLOUD_DIAG_STEP */', 'diagSteps += 1u;')
        .replaceAll('/* CLOUD_DIAG_NONZERO */', 'diagNonZero += 1u;')
        .replaceAll('/* CLOUD_DIAG_RADIANCE */', 'diagRad += 1u;')
        .replace(
          '/* CLOUD_DIAG_FLUSH */',
          `if (raw > 0.0001) { atomicAdd(&lcDiag.c[3], 1u); }
  let diagExit = select(0.0015, select(0.010, select(0.015, 0.022, lcTier == 3u), lcTier >= 2u), lcTier > 0u);
  if (trans <= diagExit) { atomicAdd(&lcDiag.c[4], 1u); }
  atomicMax(&lcDiag.c[6], diagSteps);
  atomicAdd(&lcDiag.c[7], u32(clamp(trans, 0.0, 1.0) * 1000.0 + 0.5));
  lcDiagAdd64(8u, 9u, diagSteps);
  lcDiagAdd64(10u, 11u, diagRad);
  lcDiagAdd64(12u, 13u, diagNonZero);
  lcDiagAdd64(14u, 15u, u32(max(0.0, diagSkipM) + 0.5));`
        );
    }

    return (
      depthCode +
      '\n' +
      scatteringUtilsCode +
      '\n' +
      cloudSceneCommonCode +
      '\n' +
      cloudFieldCoreCode +
      '\n' +
      withAtmosphereViewGeometry(marchTemplate)
    );
  }

  private _ensureDiagnosticPipeline(): Promise<void> {
    if (this._diagMarchPipe !== undefined && this._diagGroup !== undefined) {
      return Promise.resolve();
    }
    this._diagPreparePromise ??= (async () => {
      const b = this._backend;
      const diagBuf = this._diagRecorder.ensureStorageBuffer();
      const diagLayout = await b.bindGroupLayouts.getOrCreate({
        entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'storage' } }],
      });
      const diagFragSource = await createShaderSource({
        id: `mapzeta/clouds/sceneMarch/${this._hasHorizon ? 'horizon' : 'standard'}/diag`,
        stage: 'fragment',
        code: this._buildMarchFragmentCode(true),
        entryPoints: ['lcSceneMarchFragmentMain'],
      });
      const diagFragModule = await b.shaderCompiler.acquireModule({ source: diagFragSource });
      if (this._destroyed) {
        b.shaderCompiler.release(diagFragModule);
        return;
      }
      const diagPipelineLayout = await b.pipelineLayouts.getOrCreate([
        this._sharedLayoutRef!,
        this._materialLayoutRef!,
        this._atmoSceneLayoutRef!,
        diagLayout,
      ]);
      const diagPipe = await b.pipelineCompiler.acquireRender({
        layout: diagPipelineLayout,
        vertex: { module: this._vertModule!, entryPoint: 'mzFullscreenUvVertexMain' },
        fragment: {
          module: diagFragModule,
          entryPoint: 'lcSceneMarchFragmentMain',
          constants: this._fieldConstants(),
          targets: [
            { format: this._profile.colorFormat },
            { format: 'r32float' },
            { format: this._profile.completeFormat },
          ],
        },
        primitive: { topology: 'triangle-list' },
      });
      if (this._destroyed) {
        b.pipelineCompiler.release(diagPipe);
        b.shaderCompiler.release(diagFragModule);
        return;
      }
      const diagGroup = await b.bindGroups.getOrCreate({
        layout: diagLayout,
        bindings: [{ binding: 0, resource: b.resources.get(diagBuf) }],
      });
      if (this._destroyed) {
        b.bindGroups.release(diagGroup);
        b.pipelineCompiler.release(diagPipe);
        b.shaderCompiler.release(diagFragModule);
        return;
      }
      this._diagFragModule = diagFragModule;
      this._diagMarchPipe = diagPipe;
      this._diagGroup = diagGroup;
    })();
    return this._diagPreparePromise;
  }
}
