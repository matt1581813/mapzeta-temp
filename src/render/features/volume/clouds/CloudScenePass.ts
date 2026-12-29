/**
 * Main-scene volumetric cloud pass (CloudFieldCache + M3 Compute Tile-VRR CloudSceneMarch).
 *
 * Reuses MapZeta's native AtmosphereMedium transmittance, AtmosphereViewRenderer aerial/horizon
 * 3D LUTs & samplingUniformSlot (ZERO duplicate atmosphere passes), and Reverse-Z sceneDepth
 * occlusion. Managed strictly through WebGPUBackend + ShaderSystem with zero independent submit.
 *
 * Execution paths:
 * - `reference` tier: exact 1x1 fragment integrator (`v0.7.0` ground truth).
 * - `high` / `medium` / `low` tiers: Compute 16x16 Tile VRR (`lcClassifyTilesMain` ->
 *   `lcMarchQueue1Main` 2x2 Bayer indirect -> `lcMarchQueue2Main` 1x1 indirect) inside one
 *   compute pass with explicit 4-group layouts and zero per-frame allocations.
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../../gpu/SceneColorTarget.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';
import {
  resolveCloudShaderTier,
  type CloudConfiguration,
  type CloudQualityProfile,
} from '../../../../shared/volume/Clouds.js';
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
import volumetricFroxelSampleCode from '../../../gpu/shaderLibrary/volumetricFroxelSample.wgsl';
import type { VolumetricFroxelConsumerBindings } from '../froxel/VolumetricFroxelPass.js';
import { VOLUMETRIC_FROXEL_SAMPLE_BYTES } from '../froxel/VolumetricFroxelUniforms.js';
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
import cloudRpnnInferenceCode from './shaders/cloudRpnnInference.wgsl';
import cloudMarchCommonCode from './shaders/cloudMarchCommon.wgsl';
import cloudMarchCoreCode from './shaders/cloudMarchCore.wgsl';
import cloudMarchReferenceCode from './shaders/cloudMarchReference.wgsl';
import cloudSceneMarchTemplate from './shaders/cloudSceneMarch.wgsl';
import cloudSceneMarchRuntimeCode from './shaders/cloudSceneMarchRuntime.wgsl';
import cloudSceneMarchReferenceCode from './shaders/cloudSceneMarchReference.wgsl';
import cloudSceneMarchDensityPassCode from './shaders/cloudSceneMarchDensityPass.wgsl';
import cloudSceneMarchLightPassCode from './shaders/cloudSceneMarchLightPass.wgsl';
import cloudTileClassifyTemplate from './shaders/cloudTileClassify.wgsl';
import cloudSilhouetteOverrideTemplate from './shaders/cloudSilhouetteOverride.wgsl';
import cloudDeckAtmoPrepassCode from './shaders/cloudDeckAtmoPrepass.wgsl';

export interface CloudMarchTargets {
  readonly colorView: GPUTextureView;
  readonly distView: GPUTextureView;
  readonly completeView: GPUTextureView;
}

export interface CloudHistoryReadViews {
  readonly distView: GPUTextureView;
  readonly completeView: GPUTextureView;
}

export interface CloudScenePassOptions {
  readonly backend: WebGPUBackend;
  readonly generation: CloudEnvironmentGeneration;
  readonly atmosphereView: AtmosphereViewRenderer;
  readonly resolved: ResolvedAtmosphere;
  readonly coverage: SceneColorSnapshot;
  readonly depth: SceneDepthSnapshot;
  readonly profile: CloudQualityProfile;
  readonly marchTargets?: CloudMarchTargets | undefined;
  readonly historyFrames?: readonly [CloudHistoryReadViews, CloudHistoryReadViews] | undefined;
  readonly marchCompleteView?: GPUTextureView | undefined;
  readonly signal: AbortSignal;
}

const INDIRECT_ARGS_BYTES = 60;
const LIGHT_CTRL_BYTES = 24;
const DECK_ATMO_LUT_BYTES = 15 * 16;
const INDIRECT_RESET_DATA = new Uint32Array([0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1]);

const LIGHT_CTRL_DISPATCH_CODE = `
struct LcLightCtrl {
  wgX: u32,
  wgY: u32,
  wgZ: u32,
  rayCount: atomic<u32>,
  slotCount: atomic<u32>,
  pad: u32,
};
@group(0) @binding(0) var<storage, read_write> lcLightCtrlMut: LcLightCtrl;

@compute @workgroup_size(1)
fn lcResetLightCtrlMain() {
  lcLightCtrlMut.wgX = 0u;
  lcLightCtrlMut.wgY = 1u;
  lcLightCtrlMut.wgZ = 1u;
  atomicStore(&lcLightCtrlMut.rayCount, 0u);
  atomicStore(&lcLightCtrlMut.slotCount, 0u);
}

@compute @workgroup_size(1)
fn lcFinalizeLightDispatchMain() {
  let n = atomicLoad(&lcLightCtrlMut.rayCount);
  lcLightCtrlMut.wgX = (n + 63u) >> 6u;
  lcLightCtrlMut.wgY = 1u;
  lcLightCtrlMut.wgZ = 1u;
}
`;

const FRAGMENT_MARCH_ENTRYPOINT = `
struct LcSceneMarchOut {
  @location(0) color: vec4f,
  @location(1) distM: f32,
  @location(2) complete: vec4f,
};

@fragment
fn lcSceneMarchFragmentMain(@builtin(position) pos: vec4f) -> LcSceneMarchOut {
  let ev = lcEvaluateScenePixel(vec2i(pos.xy), 1.0, true);
  return LcSceneMarchOut(ev.color, ev.distM, ev.complete);
}
`;

const COMPUTE_MARCH_ENTRYPOINTS = `
@group(3) @binding(0) var lcColorOut: texture_storage_2d<rgba16float, write>;
@group(3) @binding(1) var lcDistOut: texture_storage_2d<r32float, write>;
@group(3) @binding(2) var lcCompleteOut: texture_storage_2d<rgba8unorm, write>;
@group(3) @binding(3) var<storage, read> lcTileList: array<u32>;
override lcTileOffset: u32 = 0u;

@compute @workgroup_size(8, 8)
fn lcMarchQueue1Main(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  let packed = lcTileList[lcTileOffset + wgId.x];
  let tileOrigin = vec2u(packed & 0xFFFFu, packed >> 16u) * 16u;
  let bayer = lcBayerOffset(u32(lc.localUp.w));
  let px = tileOrigin + lid.xy * 2u + bayer;
  let inSize = vec2u(u32(lc.viewport.x + 0.5), u32(lc.viewport.y + 0.5));
  if (px.x >= inSize.x || px.y >= inSize.y) {
    return;
  }
  let ev = lcEvaluateScenePixel(vec2i(px), 0.5, false);
  textureStore(lcColorOut, vec2i(px), ev.color);
  textureStore(lcDistOut, vec2i(px), vec4f(ev.distM, 0.0, 0.0, 0.0));
  textureStore(lcCompleteOut, vec2i(px), ev.complete);
}

@compute @workgroup_size(8, 8)
fn lcMarchQueue2Main(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  let packed = lcTileList[wgId.x >> 2u];
  let quad = wgId.x & 3u;
  let tileOrigin = vec2u(packed & 0xFFFFu, packed >> 16u) * 16u;
  let subOff = vec2u((quad & 1u) * 8u, (quad >> 1u) * 8u);
  let px = tileOrigin + subOff + lid.xy;
  let inSize = vec2u(u32(lc.viewport.x + 0.5), u32(lc.viewport.y + 0.5));
  if (px.x >= inSize.x || px.y >= inSize.y) {
    return;
  }
  let ev = lcEvaluateScenePixel(vec2i(px), 1.0, true);
  textureStore(lcColorOut, vec2i(px), ev.color);
  textureStore(lcDistOut, vec2i(px), vec4f(ev.distM, 0.0, 0.0, 0.0));
  textureStore(lcCompleteOut, vec2i(px), ev.complete);
}
`;

export class CloudScenePass {
  readonly coordinates = new CloudFrameCoordinates();

  private readonly _backend: WebGPUBackend;
  private readonly _generation: CloudEnvironmentGeneration;
  private readonly _atmosphereView: AtmosphereViewRenderer;
  private readonly _resolved: ResolvedAtmosphere;
  private readonly _coverage: SceneColorSnapshot;
  private readonly _depth: SceneDepthSnapshot;
  private readonly _profile: CloudQualityProfile;
  private readonly _marchTargets: CloudMarchTargets | undefined;
  private readonly _historyFrames: readonly [CloudHistoryReadViews, CloudHistoryReadViews] | undefined;
  private readonly _marchCompleteView: GPUTextureView | undefined;
  private readonly _hasHorizon: boolean;
  private readonly _useComputeMarch: boolean;
  private readonly _shaderTier: 0 | 1 | 2 | 3;
  private readonly _tilesX: number;
  private readonly _tilesY: number;
  private readonly _halfTilesY: number;
  private readonly _halfTileCap: number;
  private readonly _tileCount: number;

  private _cloudUniformBuf: GPUBuffer | undefined;
  private _sceneUniformBuf: GPUBuffer | undefined;
  private _deckAtmoBuf: GPUBuffer | undefined;
  private _deckAtmoModule: ShaderModuleHandle | undefined;
  private _deckAtmoPipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _deckAtmoUniformGroup: BindGroupRecord | undefined;
  private _deckAtmoTexGroup: BindGroupRecord | undefined;
  private _deckAtmoOutGroup: BindGroupRecord | undefined;
  private _fieldCache: ManagedCloudFieldCache | undefined;

  private _sharedLayout: BindGroupLayoutRecord | undefined;
  private _sharedGroup: BindGroupRecord | undefined;
  private _materialGroups: readonly [BindGroupRecord, BindGroupRecord] | undefined;
  private _atmoSceneGroups: readonly [BindGroupRecord, BindGroupRecord] | undefined;
  private _aerialIdentities: readonly [GPUTexture, GPUTexture] | undefined;

  // Fragment reference path + shared fullscreen vertex module (for SilhouetteOverride)
  private _vertModule: ShaderModuleHandle | undefined;
  private _fragModule: ShaderModuleHandle | undefined;
  private _marchPipe: PipelineHandle<GPURenderPipeline> | undefined;

  // M3 Compute VRR tile classification & indirect march resources
  private _indirectInitBuf: GPUBuffer | undefined;
  private _indirectBuf: GPUBuffer | undefined;
  private _queue1TilesBuf: GPUBuffer | undefined;
  private _queue2TilesBuf: GPUBuffer | undefined;
  private _tileStateBuf: GPUBuffer | undefined;
  private _lightCtrlBuf: GPUBuffer | undefined;
  private _hitRaysBuf: GPUBuffer | undefined;
  private _lightSlotsBuf: GPUBuffer | undefined;
  private _classifyModule: ShaderModuleHandle | undefined;
  private _classifyPipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _computeMarchModule: ShaderModuleHandle | undefined;
  private _densityQ1Module: ShaderModuleHandle | undefined;
  private _lightQ1Module: ShaderModuleHandle | undefined;
  private _lightCtrlModule: ShaderModuleHandle | undefined;
  private _marchQ1Pipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _densityQ1APipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _densityQ1BPipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _densityQ1ANearPipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _densityQ1BNearPipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _lightResetPipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _lightFinalizePipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _lightQ1Pipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _marchQ2Pipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _classifyReadLayout: BindGroupLayoutRecord | undefined;
  private _classifyOutLayout: BindGroupLayoutRecord | undefined;
  private _classifyReadGroups: readonly [BindGroupRecord, BindGroupRecord] | undefined;
  private _classifyOutGroup: BindGroupRecord | undefined;
  private _classifyQueueGroup: BindGroupRecord | undefined;
  private _marchQ1OutGroup: BindGroupRecord | undefined;
  private _densityQ1OutGroup: BindGroupRecord | undefined;
  private _lightCtrlGroup: BindGroupRecord | undefined;
  private _lightQ1OutGroup: BindGroupRecord | undefined;
  private _marchQ2OutGroup: BindGroupRecord | undefined;
  private _tileStateClearPending = true;

  // Decoupled full-res 3-state silhouette override
  private _overrideFragModule: ShaderModuleHandle | undefined;
  private _overridePipe: PipelineHandle<GPURenderPipeline> | undefined;
  private _overrideGroup: BindGroupRecord | undefined;

  // Opt-in lazy diagnostic counter variants (zero overhead on normal frames)
  private _sharedLayoutRef: BindGroupLayoutRecord | undefined;
  private _materialLayoutRef: BindGroupLayoutRecord | undefined;
  private _atmoSceneLayoutRef: BindGroupLayoutRecord | undefined;
  private _diagFragModule: ShaderModuleHandle | undefined;
  private _diagMarchPipe: PipelineHandle<GPURenderPipeline> | undefined;
  private _diagGroup: BindGroupRecord | undefined;
  private _diagClassifyModule: ShaderModuleHandle | undefined;
  private _diagClassifyPipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _diagComputeMarchModule: ShaderModuleHandle | undefined;
  private _diagMarchQ1Pipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _diagMarchQ1BPipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _diagMarchQ2Pipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _diagClassifyQueueGroup: BindGroupRecord | undefined;
  private _diagMarchQ1OutGroup: BindGroupRecord | undefined;
  private _diagMarchQ2OutGroup: BindGroupRecord | undefined;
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
    this._marchTargets = options.marchTargets;
    this._historyFrames = options.historyFrames;
    this._marchCompleteView = options.marchCompleteView ?? options.marchTargets?.completeView;
    this._hasHorizon = options.atmosphereView.outputs[0]?.horizon !== undefined;
    this._shaderTier = resolveCloudShaderTier(options.profile.quality);
    this._useComputeMarch =
      options.profile.quality !== 'reference' &&
      options.marchTargets !== undefined &&
      options.historyFrames !== undefined;
    this._tilesX = Math.max(1, Math.ceil(options.profile.internalWidth / 16));
    this._tilesY = Math.max(1, Math.ceil(options.profile.internalHeight / 16));
    this._halfTilesY = Math.max(1, Math.ceil(this._tilesY / 2));
    this._halfTileCap = this._tilesX * this._halfTilesY;
    this._tileCount = this._tilesX * this._tilesY;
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

  get materialLayout(): BindGroupLayoutRecord {
    return this._materialLayoutRef!;
  }

  get activeMaterialGroup(): GPUBindGroup {
    return this._materialGroups![this._fieldCache!.activeFrontIndex]!.bindGroup!;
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

  get hasFieldWork(): boolean {
    return this._fieldCache?.hasWork ?? false;
  }

  get fieldEncodedThisFrame(): boolean {
    return this._fieldEncodedThisFrame;
  }

  get fieldGenerationSerial(): number {
    return this._fieldCache?.frontMeta.generationSerial ?? -1;
  }

  /**
   * Attach prepared 3D Froxel LUT bindings to the full-res silhouette override pass (decoupled tiers only)
   * so terrain-clipped Partial cloud edges receive seamless front-of-cloud volumetric fog & shafts.
   */
  async attachVolumetricFroxel(froxel: VolumetricFroxelConsumerBindings, signal: AbortSignal): Promise<void> {
    if (
      this._destroyed ||
      !this._profile.decoupledResolution ||
      this._hasHorizon ||
      this._marchCompleteView === undefined ||
      this._sharedLayoutRef === undefined ||
      this._materialLayoutRef === undefined ||
      this._atmoSceneLayoutRef === undefined ||
      this._vertModule === undefined
    ) {
      return;
    }
    signal.throwIfAborted();
    const b = this._backend;
    const FS = GPUShaderStage.FRAGMENT;
    const [overrideLayout, overrideSource] = await Promise.all([
      b.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: FS, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          {
            binding: 1,
            visibility: FS,
            buffer: { type: 'uniform', minBindingSize: VOLUMETRIC_FROXEL_SAMPLE_BYTES },
          },
          { binding: 2, visibility: FS, texture: { sampleType: 'float', viewDimension: '3d' } },
          { binding: 3, visibility: FS, sampler: { type: 'filtering' } },
        ],
      }),
      createShaderSource({
        id: `mapzeta/clouds/silhouetteOverride/${this._hasHorizon ? 'horizon' : 'standard'}/froxel`,
        stage: 'fragment',
        code: this._buildOverrideCode(true),
        entryPoints: ['lcSilhouetteOverrideFragmentMain'],
      }),
    ]);
    signal.throwIfAborted();

    const [fragMod, pipeLayout] = await Promise.all([
      b.shaderCompiler.acquireModule({ source: overrideSource }),
      b.pipelineLayouts.getOrCreate([
        this._sharedLayoutRef,
        this._materialLayoutRef,
        this._atmoSceneLayoutRef,
        overrideLayout,
      ]),
    ]);
    signal.throwIfAborted();

    let nextPipe: PipelineHandle<GPURenderPipeline> | undefined;
    let nextGroup: BindGroupRecord | undefined;
    try {
      [nextPipe, nextGroup] = await Promise.all([
        b.pipelineCompiler.acquireRender({
          layout: pipeLayout,
          vertex: { module: this._vertModule, entryPoint: 'mzFullscreenUvVertexMain' },
          fragment: {
            module: fragMod,
            entryPoint: 'lcSilhouetteOverrideFragmentMain',
            constants: this._fieldConstants(),
            targets: [{ format: 'rgba16float' }],
          },
          primitive: { topology: 'triangle-list' },
        }),
        b.bindGroups.getOrCreate({
          layout: overrideLayout,
          bindings: [
            { binding: 0, resource: b.resources.get(this._marchCompleteView) },
            { binding: 1, resource: b.resources.get(froxel.sampleUniformBuffer) },
            { binding: 2, resource: b.resources.get(froxel.integratedView) },
            { binding: 3, resource: b.resources.get(froxel.sampler) },
          ],
        }),
      ]);
      if (this._destroyed || signal.aborted) {
        throw new DOMException('Cloud silhouette override Froxel attachment cancelled.', 'AbortError');
      }
    } catch (error) {
      if (nextGroup !== undefined) {
        b.bindGroups.release(nextGroup);
        if (b.bindGroups.getReferenceCount(nextGroup.key) === 0) {
          b.bindGroups.invalidate(nextGroup.key);
        }
      }
      if (nextPipe !== undefined) {
        b.pipelineCompiler.release(nextPipe);
      }
      b.shaderCompiler.release(fragMod);
      throw error;
    }

    const prevGroup = this._overrideGroup;
    const prevPipe = this._overridePipe;
    const prevMod = this._overrideFragModule;
    this._overrideGroup = nextGroup;
    this._overridePipe = nextPipe;
    this._overrideFragModule = fragMod;
    if (prevGroup !== undefined) {
      b.bindGroups.release(prevGroup);
      if (b.bindGroups.getReferenceCount(prevGroup.key) === 0) {
        b.bindGroups.invalidate(prevGroup.key);
      }
    }
    if (prevPipe !== undefined) {
      b.pipelineCompiler.release(prevPipe);
    }
    if (prevMod !== undefined) {
      b.shaderCompiler.release(prevMod);
    }
  }

  getDiagnosticCounters(): CloudDiagnosticCounterSample | undefined {
    return this._diagRecorder.latest;
  }

  /** Lazily compile the opt-in diagnostic counter variant and sample the next accepted frame. */
  async requestDiagnosticSample(): Promise<CloudDiagnosticCounterSample | undefined> {
    if (this._destroyed) {
      return undefined;
    }
    await this._ensureDiagnosticPipeline();
    if (this._destroyed) {
      return undefined;
    }
    if (this._useComputeMarch) {
      if (
        this._diagClassifyPipe === undefined ||
        this._diagMarchQ1Pipe === undefined ||
        this._diagMarchQ2Pipe === undefined ||
        this._diagClassifyQueueGroup === undefined
      ) {
        return undefined;
      }
    } else if (this._diagMarchPipe === undefined || this._diagGroup === undefined) {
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
    if (this.coordinates.cloudUniforms[43]! > 0.5) {
      this._tileStateClearPending = true;
    }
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

  /** Update the final 16 bytes of CloudSceneUniforms with active mid/high shell occlusion bounds. */
  updateHighShellBounds(
    minShellBotM: number,
    maxShellTopM: number,
    active: boolean,
    lowLayerEnabled: boolean
  ): void {
    this.coordinates.packHighShellBounds(minShellBotM, maxShellTopM, active, lowLayerEnabled);
    if (this._sceneUniformBuf !== undefined) {
      this._backend.device.queue.writeBuffer(
        this._sceneUniformBuf,
        52 * 4,
        this.coordinates.sceneUniforms.subarray(52, 56)
      );
    }
  }

  /** Encode CloudFieldCache update pass once per frame (callable early before opaque passes for future cloud shadows). */
  encodeFieldUpdate(encoder: GPUCommandEncoder, timestampWrites?: GPUComputePassTimestampWrites): void {
    if (this._destroyed || this._fieldEncodedThisFrame) {
      return;
    }
    this._fieldEncodedThisFrame = true;
    if (!this._fieldCache!.hasWork) {
      return;
    }
    const fieldPass = encoder.beginComputePass({
      label: 'MapZeta cloud field cache',
      ...(timestampWrites !== undefined ? { timestampWrites } : {}),
    });
    try {
      this._fieldCache!.encode(fieldPass);
    } finally {
      fieldPass.end();
    }
    if (this._fieldCache!.hasPyramidWork) {
      const pyramidPass = encoder.beginComputePass({
        label: 'MapZeta cloud macro 3D pyramid',
      });
      try {
        this._fieldCache!.encodePyramid(pyramidPass);
      } finally {
        pyramidPass.end();
      }
    }
  }

  /** Encode CloudFieldCache (if not already run this frame) + CloudSceneMarch into Scene Worker's sole GPUCommandEncoder. */
  encodeMarch(
    encoder: GPUCommandEncoder,
    targets: CloudMarchTargets,
    historyReadIndex: 0 | 1 = 0,
    timestamps?: CloudPassTimestampWrites
  ): void {
    const atmoFrame = this._currentAtmoFrame;
    if (atmoFrame === undefined || this._destroyed) {
      return;
    }
    // 1. Two-cascade volumetric cloud field & multiple-scattering cache (±6.5 km & ±42 km)
    this.encodeFieldUpdate(encoder, timestamps?.field);

    // 1b. Per-frame 1-thread deck atmosphere biquadratic LUT prepass (runtime tiers only; <0.002 ms)
    if (
      this._shaderTier !== 0 &&
      this._deckAtmoPipe !== undefined &&
      this._deckAtmoUniformGroup !== undefined &&
      this._deckAtmoTexGroup !== undefined &&
      this._deckAtmoOutGroup !== undefined
    ) {
      const atmoPrePass = encoder.beginComputePass({ label: 'MapZeta cloud deck atmo LUT' });
      try {
        atmoPrePass.setPipeline(this._deckAtmoPipe.pipeline!);
        atmoPrePass.setBindGroup(0, this._deckAtmoUniformGroup.bindGroup!);
        atmoPrePass.setBindGroup(1, this._deckAtmoTexGroup.bindGroup!);
        atmoPrePass.setBindGroup(2, this._deckAtmoOutGroup.bindGroup!);
        atmoPrePass.dispatchWorkgroups(1, 1, 1);
      } finally {
        atmoPrePass.end();
      }
    }

    const aerialIdx = atmoFrame.output.aerial.texture === this._aerialIdentities![0] ? 0 : 1;
    const atmoGroup = this._atmoSceneGroups![aerialIdx]!;
    const materialGroup = this._materialGroups![this._fieldCache!.activeFrontIndex]!;

    // 2A. M3 Compute 16x16 Tile VRR path (High / Medium / Low)
    if (this._useComputeMarch) {
      const captureDiag =
        this._diagRecorder.shouldCapture &&
        this._diagClassifyPipe !== undefined &&
        this._diagMarchQ1Pipe !== undefined &&
        this._diagMarchQ1BPipe !== undefined &&
        this._diagMarchQ2Pipe !== undefined &&
        this._diagClassifyQueueGroup !== undefined &&
        this._diagMarchQ1OutGroup !== undefined &&
        this._diagMarchQ2OutGroup !== undefined;

      encoder.copyBufferToBuffer(this._indirectInitBuf!, 0, this._indirectBuf!, 0, INDIRECT_ARGS_BYTES);
      if (this._tileStateClearPending) {
        encoder.clearBuffer(this._tileStateBuf!, 0, this._tileCount * 4);
        this._tileStateClearPending = false;
      }
      if (captureDiag) {
        this._diagRecorder.encodeClear(encoder);
      }

      const marchPass = encoder.beginComputePass({
        label: captureDiag ? 'MapZeta cloud scene march VRR (diag)' : 'MapZeta cloud scene march VRR',
        ...(timestamps?.march !== undefined
          ? { timestampWrites: timestamps.march as GPUComputePassTimestampWrites }
          : {}),
      });
      try {
        // Stage 1: 16x16 Tile Classification + Queue 0/1 pre-initialization
        marchPass.setPipeline(
          captureDiag ? this._diagClassifyPipe!.pipeline! : this._classifyPipe!.pipeline!
        );
        marchPass.setBindGroup(0, this._sharedGroup!.bindGroup!);
        marchPass.setBindGroup(1, this._classifyReadGroups![historyReadIndex]!.bindGroup!);
        marchPass.setBindGroup(2, this._classifyOutGroup!.bindGroup!);
        marchPass.setBindGroup(
          3,
          captureDiag ? this._diagClassifyQueueGroup!.bindGroup! : this._classifyQueueGroup!.bindGroup!
        );
        marchPass.dispatchWorkgroups(this._tilesX, this._tilesY, 1);

        // Stage 2: Queue 1 (2x2 Bayer quarter-rate) Two-Pass Decoupled Density -> Compacted Lighting
        // Splits top/bottom screen halves (`q1a` / `q1b`) to reuse a fixed bounded slot buffer with zero overflow.
        if (this._shaderTier !== 0 && !captureDiag && this._densityQ1APipe !== undefined) {
          // Half A (top half)
          marchPass.setPipeline(this._lightResetPipe!.pipeline!);
          marchPass.setBindGroup(0, this._lightCtrlGroup!.bindGroup!);
          marchPass.dispatchWorkgroups(1, 1, 1);

          marchPass.setPipeline(this._densityQ1APipe.pipeline!);
          marchPass.setBindGroup(0, this._sharedGroup!.bindGroup!);
          marchPass.setBindGroup(1, materialGroup.bindGroup!);
          marchPass.setBindGroup(2, atmoGroup.bindGroup!, [atmoFrame.uniform.offset]);
          marchPass.setBindGroup(3, this._densityQ1OutGroup!.bindGroup!);
          marchPass.dispatchWorkgroupsIndirect(this._indirectBuf!, 0);
          if (this._densityQ1ANearPipe !== undefined) {
            marchPass.setPipeline(this._densityQ1ANearPipe.pipeline!);
            marchPass.dispatchWorkgroupsIndirect(this._indirectBuf!, 36);
          }

          marchPass.setPipeline(this._lightFinalizePipe!.pipeline!);
          marchPass.setBindGroup(0, this._lightCtrlGroup!.bindGroup!);
          marchPass.dispatchWorkgroups(1, 1, 1);

          marchPass.setPipeline(this._lightQ1Pipe!.pipeline!);
          marchPass.setBindGroup(0, this._sharedGroup!.bindGroup!);
          marchPass.setBindGroup(1, materialGroup.bindGroup!);
          marchPass.setBindGroup(2, atmoGroup.bindGroup!, [atmoFrame.uniform.offset]);
          marchPass.setBindGroup(3, this._lightQ1OutGroup!.bindGroup!);
          marchPass.dispatchWorkgroupsIndirect(this._lightCtrlBuf!, 0);

          // Half B (bottom half)
          marchPass.setPipeline(this._lightResetPipe!.pipeline!);
          marchPass.setBindGroup(0, this._lightCtrlGroup!.bindGroup!);
          marchPass.dispatchWorkgroups(1, 1, 1);

          marchPass.setPipeline(this._densityQ1BPipe!.pipeline!);
          marchPass.setBindGroup(0, this._sharedGroup!.bindGroup!);
          marchPass.setBindGroup(1, materialGroup.bindGroup!);
          marchPass.setBindGroup(2, atmoGroup.bindGroup!, [atmoFrame.uniform.offset]);
          marchPass.setBindGroup(3, this._densityQ1OutGroup!.bindGroup!);
          marchPass.dispatchWorkgroupsIndirect(this._indirectBuf!, 12);
          if (this._densityQ1BNearPipe !== undefined) {
            marchPass.setPipeline(this._densityQ1BNearPipe.pipeline!);
            marchPass.dispatchWorkgroupsIndirect(this._indirectBuf!, 48);
          }

          marchPass.setPipeline(this._lightFinalizePipe!.pipeline!);
          marchPass.setBindGroup(0, this._lightCtrlGroup!.bindGroup!);
          marchPass.dispatchWorkgroups(1, 1, 1);

          marchPass.setPipeline(this._lightQ1Pipe!.pipeline!);
          marchPass.setBindGroup(0, this._sharedGroup!.bindGroup!);
          marchPass.setBindGroup(1, materialGroup.bindGroup!);
          marchPass.setBindGroup(2, atmoGroup.bindGroup!, [atmoFrame.uniform.offset]);
          marchPass.setBindGroup(3, this._lightQ1OutGroup!.bindGroup!);
          marchPass.dispatchWorkgroupsIndirect(this._lightCtrlBuf!, 0);
        } else if (this._shaderTier !== 0) {
          // Diagnostic single-pass Q1A + Q1B
          marchPass.setPipeline(this._diagMarchQ1Pipe!.pipeline!);
          marchPass.setBindGroup(0, this._sharedGroup!.bindGroup!);
          marchPass.setBindGroup(1, materialGroup.bindGroup!);
          marchPass.setBindGroup(2, atmoGroup.bindGroup!, [atmoFrame.uniform.offset]);
          marchPass.setBindGroup(3, this._diagMarchQ1OutGroup!.bindGroup!);
          marchPass.dispatchWorkgroupsIndirect(this._indirectBuf!, 0);
          marchPass.setPipeline(this._diagMarchQ1BPipe!.pipeline!);
          marchPass.dispatchWorkgroupsIndirect(this._indirectBuf!, 12);
        } else {
          marchPass.setBindGroup(0, this._sharedGroup!.bindGroup!);
          marchPass.setBindGroup(1, materialGroup.bindGroup!);
          marchPass.setBindGroup(2, atmoGroup.bindGroup!, [atmoFrame.uniform.offset]);
        }

        // Stage 3: Queue 2 (Full 1x1) DispatchIndirect
        marchPass.setPipeline(captureDiag ? this._diagMarchQ2Pipe!.pipeline! : this._marchQ2Pipe!.pipeline!);
        marchPass.setBindGroup(
          3,
          captureDiag ? this._diagMarchQ2OutGroup!.bindGroup! : this._marchQ2OutGroup!.bindGroup!
        );
        marchPass.dispatchWorkgroupsIndirect(this._indirectBuf!, 24);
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
      return;
    }

    // 2B. Reference 1x1 bit-exact fragment path (v0.7.0 ground truth)
    const captureDiag =
      this._diagRecorder.shouldCapture && this._diagMarchPipe !== undefined && this._diagGroup !== undefined;
    if (captureDiag) {
      this._diagRecorder.encodeClear(encoder);
    }
    const marchPass = encoder.beginRenderPass({
      label: captureDiag ? 'MapZeta cloud scene march (diag)' : 'MapZeta cloud scene march',
      colorAttachments: [
        { view: targets.colorView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        { view: targets.distView, loadOp: 'clear', storeOp: 'store', clearValue: [-1, 0, 0, 0] },
        { view: targets.completeView, loadOp: 'clear', storeOp: 'store', clearValue: [1, 0, 0, 1] },
      ],
      ...(timestamps?.march !== undefined
        ? { timestampWrites: timestamps.march as GPURenderPassTimestampWrites }
        : {}),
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
    // World-space 3D `CloudFieldCache` is rotation-invariant and self-bursts when `driftM > 4500 m`;
    // never wipe it on `'camera-cut'` (`camera.setView` rotations or smooth scripted glides).
    if (reason !== 'camera-cut') {
      this._tileStateClearPending = true;
      if (reason !== 'history-invalid') {
        this._fieldCache?.invalidate();
      }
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
    releaseGroup(this._deckAtmoUniformGroup);
    releaseGroup(this._deckAtmoTexGroup);
    releaseGroup(this._deckAtmoOutGroup);
    if (this._materialGroups !== undefined) {
      releaseGroup(this._materialGroups[0]);
      if (this._materialGroups[1] !== this._materialGroups[0]) {
        releaseGroup(this._materialGroups[1]);
      }
    }
    releaseGroup(this._atmoSceneGroups?.[0]);
    releaseGroup(this._atmoSceneGroups?.[1]);
    releaseGroup(this._classifyReadGroups?.[0]);
    releaseGroup(this._classifyReadGroups?.[1]);
    releaseGroup(this._classifyOutGroup);
    releaseGroup(this._classifyQueueGroup);
    releaseGroup(this._marchQ1OutGroup);
    releaseGroup(this._densityQ1OutGroup);
    releaseGroup(this._lightCtrlGroup);
    releaseGroup(this._lightQ1OutGroup);
    releaseGroup(this._marchQ2OutGroup);
    releaseGroup(this._overrideGroup);
    releaseGroup(this._diagGroup);
    releaseGroup(this._diagClassifyQueueGroup);
    releaseGroup(this._diagMarchQ1OutGroup);
    releaseGroup(this._diagMarchQ2OutGroup);
    this._sharedGroup = undefined;
    this._deckAtmoUniformGroup = undefined;
    this._deckAtmoTexGroup = undefined;
    this._deckAtmoOutGroup = undefined;
    this._materialGroups = undefined;
    this._atmoSceneGroups = undefined;
    this._classifyReadGroups = undefined;
    this._classifyOutGroup = undefined;
    this._classifyQueueGroup = undefined;
    this._marchQ1OutGroup = undefined;
    this._densityQ1OutGroup = undefined;
    this._lightCtrlGroup = undefined;
    this._lightQ1OutGroup = undefined;
    this._marchQ2OutGroup = undefined;
    this._overrideGroup = undefined;
    this._diagGroup = undefined;
    this._diagClassifyQueueGroup = undefined;
    this._diagMarchQ1OutGroup = undefined;
    this._diagMarchQ2OutGroup = undefined;

    const releasePipe = <T extends GPURenderPipeline | GPUComputePipeline>(
      p: PipelineHandle<T> | undefined
    ): undefined => {
      if (p !== undefined) {
        b.pipelineCompiler.release(p);
      }
      return undefined;
    };
    const releaseMod = (m: ShaderModuleHandle | undefined): undefined => {
      if (m !== undefined) {
        b.shaderCompiler.release(m);
      }
      return undefined;
    };

    this._overridePipe = releasePipe(this._overridePipe);
    this._overrideFragModule = releaseMod(this._overrideFragModule);
    this._deckAtmoPipe = releasePipe(this._deckAtmoPipe);
    this._deckAtmoModule = releaseMod(this._deckAtmoModule);
    this._diagMarchPipe = releasePipe(this._diagMarchPipe);
    this._diagFragModule = releaseMod(this._diagFragModule);
    this._diagClassifyPipe = releasePipe(this._diagClassifyPipe);
    this._diagClassifyModule = releaseMod(this._diagClassifyModule);
    this._diagMarchQ1Pipe = releasePipe(this._diagMarchQ1Pipe);
    this._diagMarchQ1BPipe = releasePipe(this._diagMarchQ1BPipe);
    this._diagMarchQ2Pipe = releasePipe(this._diagMarchQ2Pipe);
    this._diagComputeMarchModule = releaseMod(this._diagComputeMarchModule);
    this._classifyPipe = releasePipe(this._classifyPipe);
    this._classifyModule = releaseMod(this._classifyModule);
    this._marchQ1Pipe = releasePipe(this._marchQ1Pipe);
    this._densityQ1APipe = releasePipe(this._densityQ1APipe);
    this._densityQ1BPipe = releasePipe(this._densityQ1BPipe);
    this._densityQ1ANearPipe = releasePipe(this._densityQ1ANearPipe);
    this._densityQ1BNearPipe = releasePipe(this._densityQ1BNearPipe);
    this._lightResetPipe = releasePipe(this._lightResetPipe);
    this._lightFinalizePipe = releasePipe(this._lightFinalizePipe);
    this._lightQ1Pipe = releasePipe(this._lightQ1Pipe);
    this._marchQ2Pipe = releasePipe(this._marchQ2Pipe);
    this._computeMarchModule = releaseMod(this._computeMarchModule);
    this._densityQ1Module = releaseMod(this._densityQ1Module);
    this._lightQ1Module = releaseMod(this._lightQ1Module);
    this._lightCtrlModule = releaseMod(this._lightCtrlModule);
    this._marchPipe = releasePipe(this._marchPipe);
    this._vertModule = releaseMod(this._vertModule);
    this._fragModule = releaseMod(this._fragModule);

    this._diagRecorder.destroy();
    this._fieldCache?.destroy();
    this._fieldCache = undefined;

    if (!b.destroyed) {
      for (const buf of [
        this._cloudUniformBuf,
        this._sceneUniformBuf,
        this._deckAtmoBuf,
        this._indirectInitBuf,
        this._indirectBuf,
        this._queue1TilesBuf,
        this._queue2TilesBuf,
        this._tileStateBuf,
        this._lightCtrlBuf,
        this._hitRaysBuf,
        this._lightSlotsBuf,
      ]) {
        if (buf !== undefined) {
          b.releaseBufferResource(buf);
        }
      }
    }
    this._cloudUniformBuf = undefined;
    this._sceneUniformBuf = undefined;
    this._deckAtmoBuf = undefined;
    this._indirectInitBuf = undefined;
    this._indirectBuf = undefined;
    this._queue1TilesBuf = undefined;
    this._queue2TilesBuf = undefined;
    this._tileStateBuf = undefined;
    this._lightCtrlBuf = undefined;
    this._hitRaysBuf = undefined;
    this._lightSlotsBuf = undefined;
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
    this._deckAtmoBuf = b.createBufferResource({
      label: 'MapZeta cloud deck atmosphere LUT',
      size: DECK_ATMO_LUT_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.STORAGE,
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

    const needOverride = this._profile.decoupledResolution && this._marchCompleteView !== undefined;
    const needVert = !this._useComputeMarch || needOverride;
    const CF = GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT;
    const FS = GPUShaderStage.FRAGMENT;
    const CS = GPUShaderStage.COMPUTE;

    const tex2d = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: CF,
      texture: { sampleType: 'float', viewDimension: '2d' },
    });
    const tex2dArray = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: CF,
      texture: { sampleType: 'float', viewDimension: '2d-array' },
    });
    const tex3d = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: CF,
      texture: { sampleType: 'float', viewDimension: '3d' },
    });

    const atmoEntries: GPUBindGroupLayoutEntry[] = [
      {
        binding: 0,
        visibility: CF,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 512 },
      },
      { binding: 1, visibility: CF, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 2, visibility: CF, sampler: { type: 'filtering' } },
      { binding: 3, visibility: CF, texture: { sampleType: 'depth', viewDimension: '2d' } },
    ];
    if (this._hasHorizon) {
      atmoEntries.push({ binding: 4, visibility: CF, texture: { sampleType: 'float', viewDimension: '3d' } });
    }

    const [sharedLayout, materialLayout, atmoSceneLayout, emptyLayout, overrideLayout] = await Promise.all([
      b.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: CF, buffer: { type: 'uniform', minBindingSize: CLOUD_UNIFORM_BYTES } },
          { binding: 1, visibility: CF, sampler: { type: 'filtering' } },
          { binding: 2, visibility: CF, sampler: { type: 'filtering' } },
          {
            binding: 3,
            visibility: CF,
            buffer: { type: 'uniform', minBindingSize: CLOUD_SCENE_UNIFORM_BYTES },
          },
          {
            binding: 4,
            visibility: CF,
            buffer: { type: 'uniform', minBindingSize: DECK_ATMO_LUT_BYTES },
          },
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
          tex3d(12),
          ...(this._shaderTier === 0 ? [tex3d(14)] : []),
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

    const [vertSource, overrideSource] = await Promise.all([
      needVert
        ? createShaderSource({
            id: 'mapzeta/clouds/fullscreenUvVertex',
            stage: 'vertex',
            code: fullscreenUvVertexCode,
            entryPoints: ['mzFullscreenUvVertexMain'],
          })
        : Promise.resolve(undefined),
      needOverride
        ? createShaderSource({
            id: `mapzeta/clouds/silhouetteOverride/${this._hasHorizon ? 'horizon' : 'standard'}`,
            stage: 'fragment',
            code: this._buildOverrideCode(false),
            entryPoints: ['lcSilhouetteOverrideFragmentMain'],
          })
        : Promise.resolve(undefined),
    ]);
    [this._vertModule, this._overrideFragModule] = await Promise.all([
      vertSource !== undefined
        ? b.shaderCompiler.acquireModule({ source: vertSource })
        : Promise.resolve(undefined),
      overrideSource !== undefined
        ? b.shaderCompiler.acquireModule({ source: overrideSource })
        : Promise.resolve(undefined),
    ]);
    signal.throwIfAborted();

    const fieldConstants = this._fieldConstants();

    if (this._useComputeMarch) {
      const tileListBytes = Math.max(4, this._tileCount * 4);
      const q1TileListBytes = Math.max(4, this._halfTileCap * 4 * 4);
      const maxHalfRays = Math.max(1, this._halfTileCap * 64);
      this._indirectInitBuf = b.createBufferResource({
        label: 'MapZeta cloud VRR indirect init',
        size: INDIRECT_ARGS_BYTES,
        usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      b.device.queue.writeBuffer(this._indirectInitBuf, 0, INDIRECT_RESET_DATA);
      this._indirectBuf = b.createBufferResource({
        label: 'MapZeta cloud VRR indirect args',
        size: INDIRECT_ARGS_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
      });
      this._queue1TilesBuf = b.createBufferResource({
        label: 'MapZeta cloud VRR queue1 tiles',
        size: q1TileListBytes,
        usage: GPUBufferUsage.STORAGE,
      });
      this._queue2TilesBuf = b.createBufferResource({
        label: 'MapZeta cloud VRR queue2 tiles',
        size: tileListBytes,
        usage: GPUBufferUsage.STORAGE,
      });
      this._tileStateBuf = b.createBufferResource({
        label: 'MapZeta cloud VRR tile state',
        size: tileListBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      if (this._shaderTier !== 0) {
        this._lightCtrlBuf = b.createBufferResource({
          label: 'MapZeta cloud Q1 light dispatch ctrl',
          size: LIGHT_CTRL_BYTES,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT,
        });
        this._hitRaysBuf = b.createBufferResource({
          label: 'MapZeta cloud Q1 compacted hit rays',
          size: maxHalfRays * 16,
          usage: GPUBufferUsage.STORAGE,
        });
        this._lightSlotsBuf = b.createBufferResource({
          label: 'MapZeta cloud Q1 compacted light slots',
          size: maxHalfRays * 6 * 16,
          usage: GPUBufferUsage.STORAGE,
        });
      }

      const [classifySource, computeMarchSource, densityQ1Source, lightQ1Source, lightCtrlSource] =
        await Promise.all([
          createShaderSource({
            id: 'mapzeta/clouds/tileClassify',
            stage: 'compute',
            code: this._buildClassifyCode(false),
            entryPoints: ['lcClassifyTilesMain'],
          }),
          createShaderSource({
            id: `mapzeta/clouds/sceneMarchCompute/${this._hasHorizon ? 'horizon' : 'standard'}`,
            stage: 'compute',
            code: this._buildMarchCode('compute', false),
            entryPoints: ['lcMarchQueue1Main', 'lcMarchQueue2Main'],
          }),
          this._shaderTier !== 0
            ? createShaderSource({
                id: `mapzeta/clouds/sceneMarchDensityQ1/${this._hasHorizon ? 'horizon' : 'standard'}`,
                stage: 'compute',
                code: this._buildMarchCode('densityQ1', false),
                entryPoints: ['lcDensityQueue1Main'],
              })
            : Promise.resolve(undefined),
          this._shaderTier !== 0
            ? createShaderSource({
                id: `mapzeta/clouds/sceneMarchLightQ1/${this._hasHorizon ? 'horizon' : 'standard'}`,
                stage: 'compute',
                code: this._buildMarchCode('lightQ1', false),
                entryPoints: ['lcLightCompactedMain'],
              })
            : Promise.resolve(undefined),
          this._shaderTier !== 0
            ? createShaderSource({
                id: 'mapzeta/clouds/lightCtrlDispatch',
                stage: 'compute',
                code: LIGHT_CTRL_DISPATCH_CODE,
                entryPoints: ['lcResetLightCtrlMain', 'lcFinalizeLightDispatchMain'],
              })
            : Promise.resolve(undefined),
        ]);
      [
        this._classifyModule,
        this._computeMarchModule,
        this._densityQ1Module,
        this._lightQ1Module,
        this._lightCtrlModule,
      ] = await Promise.all([
        b.shaderCompiler.acquireModule({ source: classifySource }),
        b.shaderCompiler.acquireModule({ source: computeMarchSource }),
        densityQ1Source !== undefined
          ? b.shaderCompiler.acquireModule({ source: densityQ1Source })
          : Promise.resolve(undefined),
        lightQ1Source !== undefined
          ? b.shaderCompiler.acquireModule({ source: lightQ1Source })
          : Promise.resolve(undefined),
        lightCtrlSource !== undefined
          ? b.shaderCompiler.acquireModule({ source: lightCtrlSource })
          : Promise.resolve(undefined),
      ]);
      signal.throwIfAborted();

      const storageColorEntry = (binding: number): GPUBindGroupLayoutEntry => ({
        binding,
        visibility: CS,
        storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
      });
      const storageDistEntry = (binding: number): GPUBindGroupLayoutEntry => ({
        binding,
        visibility: CS,
        storageTexture: { access: 'write-only', format: 'r32float', viewDimension: '2d' },
      });
      const storageCompleteEntry = (binding: number): GPUBindGroupLayoutEntry => ({
        binding,
        visibility: CS,
        storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
      });

      const [
        classifyReadLayout,
        classifyOutLayout,
        classifyQueueLayout,
        computeMarchOutLayout,
        densityQ1OutLayout,
        lightCtrlMutLayout,
        lightQ1OutLayout,
      ] = await Promise.all([
        b.bindGroupLayouts.getOrCreate({
          entries: [
            { binding: 0, visibility: CS, texture: { sampleType: 'depth', viewDimension: '2d' } },
            {
              binding: 1,
              visibility: CS,
              texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
            },
            {
              binding: 2,
              visibility: CS,
              texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
            },
          ],
        }),
        b.bindGroupLayouts.getOrCreate({
          entries: [storageColorEntry(0), storageDistEntry(1), storageCompleteEntry(2)],
        }),
        b.bindGroupLayouts.getOrCreate({
          entries: [
            { binding: 0, visibility: CS, buffer: { type: 'storage' } },
            { binding: 1, visibility: CS, buffer: { type: 'storage' } },
            { binding: 2, visibility: CS, buffer: { type: 'storage' } },
            { binding: 3, visibility: CS, buffer: { type: 'storage' } },
          ],
        }),
        b.bindGroupLayouts.getOrCreate({
          entries: [
            storageColorEntry(0),
            storageDistEntry(1),
            storageCompleteEntry(2),
            { binding: 3, visibility: CS, buffer: { type: 'read-only-storage' } },
          ],
        }),
        this._shaderTier !== 0
          ? b.bindGroupLayouts.getOrCreate({
              entries: [
                storageColorEntry(0),
                storageDistEntry(1),
                storageCompleteEntry(2),
                { binding: 3, visibility: CS, buffer: { type: 'read-only-storage' } },
                { binding: 4, visibility: CS, buffer: { type: 'storage' } },
                { binding: 5, visibility: CS, buffer: { type: 'storage' } },
                { binding: 6, visibility: CS, buffer: { type: 'storage' } },
              ],
            })
          : Promise.resolve(undefined),
        this._shaderTier !== 0
          ? b.bindGroupLayouts.getOrCreate({
              entries: [{ binding: 0, visibility: CS, buffer: { type: 'storage' } }],
            })
          : Promise.resolve(undefined),
        this._shaderTier !== 0
          ? b.bindGroupLayouts.getOrCreate({
              entries: [
                storageColorEntry(0),
                { binding: 1, visibility: CS, buffer: { type: 'read-only-storage' } },
                { binding: 2, visibility: CS, buffer: { type: 'read-only-storage' } },
                { binding: 3, visibility: CS, buffer: { type: 'read-only-storage' } },
              ],
            })
          : Promise.resolve(undefined),
      ]);
      this._classifyReadLayout = classifyReadLayout;
      this._classifyOutLayout = classifyOutLayout;

      const [classifyPL, computeMarchPL, densityQ1PL, lightCtrlPL, lightQ1PL] = await Promise.all([
        b.pipelineLayouts.getOrCreate([
          sharedLayout,
          classifyReadLayout,
          classifyOutLayout,
          classifyQueueLayout,
        ]),
        b.pipelineLayouts.getOrCreate([sharedLayout, materialLayout, atmoSceneLayout, computeMarchOutLayout]),
        densityQ1OutLayout !== undefined
          ? b.pipelineLayouts.getOrCreate([sharedLayout, materialLayout, atmoSceneLayout, densityQ1OutLayout])
          : Promise.resolve(undefined),
        lightCtrlMutLayout !== undefined
          ? b.pipelineLayouts.getOrCreate([lightCtrlMutLayout, emptyLayout, emptyLayout, emptyLayout])
          : Promise.resolve(undefined),
        lightQ1OutLayout !== undefined
          ? b.pipelineLayouts.getOrCreate([sharedLayout, materialLayout, atmoSceneLayout, lightQ1OutLayout])
          : Promise.resolve(undefined),
      ]);
      const shortNear = this._shaderTier === 1 ? 1 : 0;
      const classifyConsts = {
        lcRequireShortNear: shortNear,
        lcTier: fieldConstants.lcTier!,
        lcHalfTilesY: this._halfTilesY,
        lcHalfTileCap: this._halfTileCap,
        lcSplitNearQ1: this._shaderTier !== 0 ? 1 : 0,
      };
      const densityConstsA = {
        lcPhaseBQ1: this._shaderTier === 1 ? 1 : 0,
        lcGridSize: fieldConstants.lcGridSize!,
        lcTier: fieldConstants.lcTier!,
        lcTileOffset: 0,
        lcNearOnly: 0,
      };
      const densityConstsB = {
        lcPhaseBQ1: this._shaderTier === 1 ? 1 : 0,
        lcGridSize: fieldConstants.lcGridSize!,
        lcTier: fieldConstants.lcTier!,
        lcTileOffset: this._halfTileCap,
        lcNearOnly: 0,
      };
      const densityConstsANear = {
        lcPhaseBQ1: this._shaderTier === 1 ? 1 : 0,
        lcShortNear: shortNear,
        lcGridSize: fieldConstants.lcGridSize!,
        lcTier: fieldConstants.lcTier!,
        lcTileOffset: this._halfTileCap * 2,
        lcNearOnly: 1,
      };
      const densityConstsBNear = {
        lcPhaseBQ1: this._shaderTier === 1 ? 1 : 0,
        lcShortNear: shortNear,
        lcGridSize: fieldConstants.lcGridSize!,
        lcTier: fieldConstants.lcTier!,
        lcTileOffset: this._halfTileCap * 3,
        lcNearOnly: 1,
      };
      [
        this._classifyPipe,
        this._marchQ2Pipe,
        this._densityQ1APipe,
        this._densityQ1BPipe,
        this._densityQ1ANearPipe,
        this._densityQ1BNearPipe,
        this._lightResetPipe,
        this._lightFinalizePipe,
        this._lightQ1Pipe,
      ] = await Promise.all([
        b.pipelineCompiler.acquireCompute({
          layout: classifyPL,
          compute: { module: this._classifyModule, entryPoint: 'lcClassifyTilesMain', constants: classifyConsts },
        }),
        b.pipelineCompiler.acquireCompute({
          layout: computeMarchPL,
          compute: {
            module: this._computeMarchModule,
            entryPoint: 'lcMarchQueue2Main',
            constants: fieldConstants,
          },
        }),
        densityQ1PL !== undefined && this._densityQ1Module !== undefined
          ? b.pipelineCompiler.acquireCompute({
              layout: densityQ1PL,
              compute: {
                module: this._densityQ1Module,
                entryPoint: 'lcDensityQueue1Main',
                constants: densityConstsA,
              },
            })
          : Promise.resolve(undefined),
        densityQ1PL !== undefined && this._densityQ1Module !== undefined
          ? b.pipelineCompiler.acquireCompute({
              layout: densityQ1PL,
              compute: {
                module: this._densityQ1Module,
                entryPoint: 'lcDensityQueue1Main',
                constants: densityConstsB,
              },
            })
          : Promise.resolve(undefined),
        densityQ1PL !== undefined && this._densityQ1Module !== undefined
          ? b.pipelineCompiler.acquireCompute({
              layout: densityQ1PL,
              compute: {
                module: this._densityQ1Module,
                entryPoint: 'lcDensityQueue1Main',
                constants: densityConstsANear,
              },
            })
          : Promise.resolve(undefined),
        densityQ1PL !== undefined && this._densityQ1Module !== undefined
          ? b.pipelineCompiler.acquireCompute({
              layout: densityQ1PL,
              compute: {
                module: this._densityQ1Module,
                entryPoint: 'lcDensityQueue1Main',
                constants: densityConstsBNear,
              },
            })
          : Promise.resolve(undefined),
        lightCtrlPL !== undefined && this._lightCtrlModule !== undefined
          ? b.pipelineCompiler.acquireCompute({
              layout: lightCtrlPL,
              compute: { module: this._lightCtrlModule, entryPoint: 'lcResetLightCtrlMain' },
            })
          : Promise.resolve(undefined),
        lightCtrlPL !== undefined && this._lightCtrlModule !== undefined
          ? b.pipelineCompiler.acquireCompute({
              layout: lightCtrlPL,
              compute: { module: this._lightCtrlModule, entryPoint: 'lcFinalizeLightDispatchMain' },
            })
          : Promise.resolve(undefined),
        lightQ1PL !== undefined && this._lightQ1Module !== undefined
          ? b.pipelineCompiler.acquireCompute({
              layout: lightQ1PL,
              compute: {
                module: this._lightQ1Module,
                entryPoint: 'lcLightCompactedMain',
                constants: fieldConstants,
              },
            })
          : Promise.resolve(undefined),
      ]);
      signal.throwIfAborted();

      const targets = this._marchTargets!;
      const hist = this._historyFrames!;
      const makeClassifyRead = (h: CloudHistoryReadViews): Promise<BindGroupRecord> =>
        b.bindGroups.getOrCreate({
          layout: classifyReadLayout,
          bindings: [
            { binding: 0, resource: b.resources.get(this._depth.view) },
            { binding: 1, resource: b.resources.get(h.distView) },
            { binding: 2, resource: b.resources.get(h.completeView) },
          ],
        });
      const makeMarchOut = (tileBuf: GPUBuffer): Promise<BindGroupRecord> =>
        b.bindGroups.getOrCreate({
          layout: computeMarchOutLayout,
          bindings: [
            { binding: 0, resource: b.resources.get(targets.colorView) },
            { binding: 1, resource: b.resources.get(targets.distView) },
            { binding: 2, resource: b.resources.get(targets.completeView) },
            { binding: 3, resource: b.resources.get(tileBuf) },
          ],
        });

      const [cr0, cr1, cOut, cQueue, q2Out, dQ1Out, lCtrlG, lQ1Out] = await Promise.all([
        makeClassifyRead(hist[0]),
        makeClassifyRead(hist[1]),
        b.bindGroups.getOrCreate({
          layout: classifyOutLayout,
          bindings: [
            { binding: 0, resource: b.resources.get(targets.colorView) },
            { binding: 1, resource: b.resources.get(targets.distView) },
            { binding: 2, resource: b.resources.get(targets.completeView) },
          ],
        }),
        b.bindGroups.getOrCreate({
          layout: classifyQueueLayout,
          bindings: [
            { binding: 0, resource: b.resources.get(this._indirectBuf) },
            { binding: 1, resource: b.resources.get(this._queue1TilesBuf) },
            { binding: 2, resource: b.resources.get(this._queue2TilesBuf) },
            { binding: 3, resource: b.resources.get(this._tileStateBuf) },
          ],
        }),
        makeMarchOut(this._queue2TilesBuf),
        densityQ1OutLayout !== undefined
          ? b.bindGroups.getOrCreate({
              layout: densityQ1OutLayout,
              bindings: [
                { binding: 0, resource: b.resources.get(targets.colorView) },
                { binding: 1, resource: b.resources.get(targets.distView) },
                { binding: 2, resource: b.resources.get(targets.completeView) },
                { binding: 3, resource: b.resources.get(this._queue1TilesBuf) },
                { binding: 4, resource: b.resources.get(this._lightCtrlBuf!) },
                { binding: 5, resource: b.resources.get(this._hitRaysBuf!) },
                { binding: 6, resource: b.resources.get(this._lightSlotsBuf!) },
              ],
            })
          : Promise.resolve(undefined),
        lightCtrlMutLayout !== undefined
          ? b.bindGroups.getOrCreate({
              layout: lightCtrlMutLayout,
              bindings: [{ binding: 0, resource: b.resources.get(this._lightCtrlBuf!) }],
            })
          : Promise.resolve(undefined),
        lightQ1OutLayout !== undefined
          ? b.bindGroups.getOrCreate({
              layout: lightQ1OutLayout,
              bindings: [
                { binding: 0, resource: b.resources.get(targets.colorView) },
                { binding: 1, resource: b.resources.get(this._lightCtrlBuf!) },
                { binding: 2, resource: b.resources.get(this._hitRaysBuf!) },
                { binding: 3, resource: b.resources.get(this._lightSlotsBuf!) },
              ],
            })
          : Promise.resolve(undefined),
      ]);
      this._classifyReadGroups = [cr0, cr1];
      this._classifyOutGroup = cOut;
      this._classifyQueueGroup = cQueue;
      this._marchQ2OutGroup = q2Out;
      this._densityQ1OutGroup = dQ1Out;
      this._lightCtrlGroup = lCtrlG;
      this._lightQ1OutGroup = lQ1Out;
    } else {
      const fragSource = await createShaderSource({
        id: `mapzeta/clouds/sceneMarch/${this._hasHorizon ? 'horizon' : 'standard'}`,
        stage: 'fragment',
        code: this._buildMarchCode('fragment', false),
        entryPoints: ['lcSceneMarchFragmentMain'],
      });
      this._fragModule = await b.shaderCompiler.acquireModule({ source: fragSource });
      signal.throwIfAborted();

      const pipelineLayout = await b.pipelineLayouts.getOrCreate([
        sharedLayout,
        materialLayout,
        atmoSceneLayout,
        emptyLayout,
      ]);
      this._marchPipe = await b.pipelineCompiler.acquireRender({
        layout: pipelineLayout,
        vertex: { module: this._vertModule!, entryPoint: 'mzFullscreenUvVertexMain' },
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
    }

    if (needOverride && overrideLayout !== undefined && this._overrideFragModule !== undefined) {
      const overridePipelineLayout = await b.pipelineLayouts.getOrCreate([
        sharedLayout,
        materialLayout,
        atmoSceneLayout,
        overrideLayout,
      ]);
      this._overridePipe = await b.pipelineCompiler.acquireRender({
        layout: overridePipelineLayout,
        vertex: { module: this._vertModule!, entryPoint: 'mzFullscreenUvVertexMain' },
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
          { binding: 12, resource: b.resources.get(gen.macroField) },
          ...(this._shaderTier === 0 ? [{ binding: 14, resource: b.resources.get(gen.source) }] : []),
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
          { binding: 4, resource: b.resources.get(this._deckAtmoBuf) },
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

    if (this._shaderTier !== 0) {
      const [daU0Layout, daTexLayout, daOutLayout, daSrc] = await Promise.all([
        b.bindGroupLayouts.getOrCreate({
          entries: [
            { binding: 0, visibility: CS, buffer: { type: 'uniform', minBindingSize: CLOUD_UNIFORM_BYTES } },
            { binding: 2, visibility: CS, sampler: { type: 'filtering' } },
          ],
        }),
        b.bindGroupLayouts.getOrCreate({
          entries: [
            { binding: 0, visibility: CS, texture: { sampleType: 'float', viewDimension: '2d' } },
            { binding: 1, visibility: CS, texture: { sampleType: 'float', viewDimension: '2d' } },
          ],
        }),
        b.bindGroupLayouts.getOrCreate({
          entries: [{ binding: 0, visibility: CS, buffer: { type: 'storage', minBindingSize: DECK_ATMO_LUT_BYTES } }],
        }),
        createShaderSource({
          id: 'mapzeta/clouds/deckAtmoPrepass',
          stage: 'compute',
          code: scatteringUtilsCode + '\n' + cloudSceneCommonCode + '\n' + cloudDeckAtmoPrepassCode,
          entryPoints: ['lcBuildDeckAtmoLutMain'],
        }),
      ]);
      const daMod = await b.shaderCompiler.acquireModule({ source: daSrc });
      this._deckAtmoModule = daMod;
      signal.throwIfAborted();
      const daPL = await b.pipelineLayouts.getOrCreate([daU0Layout, daTexLayout, daOutLayout, emptyLayout]);
      const [daPipe, daU0, daTex, daOut] = await Promise.all([
        b.pipelineCompiler.acquireCompute({
          layout: daPL,
          compute: { module: daMod, entryPoint: 'lcBuildDeckAtmoLutMain' },
        }),
        b.bindGroups.getOrCreate({
          layout: daU0Layout,
          bindings: [
            { binding: 0, resource: b.resources.get(this._cloudUniformBuf) },
            { binding: 2, resource: b.resources.get(res.clampSampler) },
          ],
        }),
        b.bindGroups.getOrCreate({
          layout: daTexLayout,
          bindings: [
            { binding: 0, resource: b.resources.get(this._generation.transmittanceView) },
            { binding: 1, resource: b.resources.get(this._generation.skyIrradianceView) },
          ],
        }),
        b.bindGroups.getOrCreate({
          layout: daOutLayout,
          bindings: [{ binding: 0, resource: b.resources.get(this._deckAtmoBuf) }],
        }),
      ]);
      this._deckAtmoPipe = daPipe;
      this._deckAtmoUniformGroup = daU0;
      this._deckAtmoTexGroup = daTex;
      this._deckAtmoOutGroup = daOut;
    }
  }

  private _fieldConstants(): Record<string, number> {
    return {
      lcGridSize: this._profile.fieldGridSize,
      lcNearCount: this._profile.fieldNearSlices,
      lcFarCount: this._profile.fieldFarSlices,
      lcTier: resolveCloudShaderTier(this._profile.quality),
    };
  }

  private _buildOverrideCode(hasFroxel: boolean): string {
    const bindings = hasFroxel
      ? [
          '@group(3) @binding(1) var<uniform> vfSampleParams: VolumetricFroxelSampleParams;',
          '@group(3) @binding(2) var vfIntegratedTex: texture_3d<f32>;',
          '@group(3) @binding(3) var vfLinearSampler: sampler;',
        ].join('\n')
      : '';
    const fn = hasFroxel
      ? `fn lcApplyOverrideFroxel(c: vec4f, distM: f32, uv: vec2f) -> vec4f {
  if (c.a <= 0.00001 || distM <= 0.1) {
    return c;
  }
  let vf = mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, uv, distM);
  let froxToCloud = vfSampleParams.scaleCtrl.y / max(1e-6, lc.mieExtinction.w);
  let rad = max(vec3f(0.0), c.rgb * vf.a + c.a * (vf.rgb * froxToCloud));
  return vec4f(clamp(rad, vec3f(0.0), vec3f(60000.0)), c.a);
}`
      : `fn lcApplyOverrideFroxel(c: vec4f, distM: f32, uv: vec2f) -> vec4f {
  return c;
}`;
    const overrideBody = cloudSilhouetteOverrideTemplate
      .replace('/* CLOUD_OVERRIDE_FROXEL_BINDINGS */', bindings)
      .replace('/* CLOUD_OVERRIDE_FROXEL_FN */', fn);
    return (
      this._buildMarchCode('override', false) +
      '\n' +
      (hasFroxel ? volumetricFroxelSampleCode + '\n' : '') +
      overrideBody
    );
  }

  private _buildClassifyCode(diagnostic: boolean): string {
    let tpl = cloudTileClassifyTemplate;
    if (diagnostic) {
      tpl = tpl
        .replace(
          '/* CLOUD_CLASSIFY_DIAG_BINDING */',
          `struct LcDiagCounters { c: array<atomic<u32>, 20> };
@group(3) @binding(4) var<storage, read_write> lcDiag: LcDiagCounters;`
        )
        .replace('/* CLOUD_CLASSIFY_DIAG_QUEUE */', 'atomicAdd(&lcDiag.c[16u + q], 1u);')
        .replaceAll(
          '/* CLOUD_CLASSIFY_DIAG_PIXELS */',
          'if (written > 0u) { atomicAdd(&lcDiag.c[0], written); }'
        );
    }
    return depthCode + '\n' + scatteringUtilsCode + '\n' + cloudSceneCommonCode + '\n' + tpl;
  }

  private _buildMarchCode(
    mode: 'fragment' | 'compute' | 'override' | 'densityQ1' | 'lightQ1',
    diagnostic: boolean
  ): string {
    const isReference = this._shaderTier === 0;
    const marchCoreSection =
      cloudMarchCommonCode + '\n' + (isReference ? cloudMarchReferenceCode : cloudMarchCoreCode);
    const traceRaySection = isReference ? cloudSceneMarchReferenceCode : cloudSceneMarchRuntimeCode;
    const computeSection =
      mode === 'compute'
        ? COMPUTE_MARCH_ENTRYPOINTS
        : mode === 'densityQ1'
          ? cloudSceneMarchDensityPassCode
          : mode === 'lightQ1'
            ? cloudSceneMarchLightPassCode
            : '';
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
      .replace('/* CLOUD_MARCH_CORE */', marchCoreSection)
      .replace('/* CLOUD_TRACE_CLOUD_RAY */', traceRaySection)
      .replace('/* CLOUD_FRAGMENT_ENTRYPOINT */', mode === 'fragment' ? FRAGMENT_MARCH_ENTRYPOINT : '')
      .replace('/* CLOUD_COMPUTE_ENTRYPOINTS */', computeSection);

    if (diagnostic) {
      const diagBindingIdx = mode === 'compute' ? 4 : 0;
      marchTemplate = marchTemplate
        .replace(
          '/* CLOUD_DIAG_BINDING */',
          `struct LcDiagCounters { c: array<atomic<u32>, 20> };
@group(3) @binding(${diagBindingIdx}) var<storage, read_write> lcDiag: LcDiagCounters;
var<private> diagSteps: u32 = 0u;
var<private> diagRad: u32 = 0u;
var<private> diagNonZero: u32 = 0u;
var<private> diagSkipM: f32 = 0.0;
fn lcDiagAdd64(loIdx: u32, hiIdx: u32, val: u32) {
  if (val == 0u) { return; }
  let prev = atomicAdd(&lcDiag.c[loIdx], val);
  if (prev + val < prev) { atomicAdd(&lcDiag.c[hiIdx], 1u); }
}`
        )
        .replaceAll('/* CLOUD_DIAG_INIT */', 'atomicAdd(&lcDiag.c[0], 1u);')
        .replace(
          '/* CLOUD_DIAG_TRACE_INIT */',
          'diagSteps = 0u; diagRad = 0u; diagNonZero = 0u; diagSkipM = 0.0;'
        )
        .replace('/* CLOUD_DIAG_CLIP */', 'if (clippedByScene) { atomicAdd(&lcDiag.c[2], 1u); }')
        .replaceAll('/* CLOUD_DIAG_SHELL_HIT */', 'atomicAdd(&lcDiag.c[1], 1u);')
        .replaceAll('/* CLOUD_DIAG_SKIP */', 'diagSkipM += max(0.0, end - t);')
        .replaceAll('/* CLOUD_DIAG_STEP */', 'diagSteps += 1u;')
        .replaceAll('/* CLOUD_DIAG_NONZERO */', 'diagNonZero += 1u;')
        .replaceAll('/* CLOUD_DIAG_RADIANCE */', 'diagRad += 1u;')
        .replaceAll(
          '/* CLOUD_DIAG_FLUSH */',
          `if (raw > 0.0001) { atomicAdd(&lcDiag.c[3], 1u); }
  let diagAboveTop = max(0.0, lc.camForward.w - (lc.cloudGeom.x + lc.cloudGeom.y));
  let diagTopSkimW = select(0.0, smoothstep(10.0, 75.0, diagAboveTop) * (1.0 - smoothstep(800.0, 2200.0, diagAboveTop)), lcTier >= 2u);
  let diagTierBase = mix(select(0.029, select(0.038, 0.042, lcTier == 3u), lcTier >= 2u), 0.084, diagTopSkimW);
  let diagCamInCloud = ray.s0.x < 1.0 && lcTier >= 1u;
  let diagInCloud = select(0.036, 0.052, lcTier >= 2u);
  let diagClip = select(0.042, 0.080, lcTier >= 2u);
  let diagTierExit = select(select(diagTierBase, diagClip, clippedByScene && lcTier >= 1u), diagInCloud, diagCamInCloud);
  let diagExit = select(0.0015, diagTierExit, lcTier > 0u);
  if (trans <= diagExit + 1e-5) { atomicAdd(&lcDiag.c[4], 1u); }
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
      (isReference ? '' : cloudRpnnInferenceCode + '\n') +
      withAtmosphereViewGeometry(marchTemplate)
    );
  }

  private _ensureDiagnosticPipeline(): Promise<void> {
    if (this._useComputeMarch) {
      if (this._diagClassifyPipe !== undefined && this._diagMarchQ1Pipe !== undefined) {
        return Promise.resolve();
      }
      this._diagPreparePromise ??= (async () => {
        const b = this._backend;
        const CS = GPUShaderStage.COMPUTE;
        const diagBuf = this._diagRecorder.ensureStorageBuffer();
        const fieldConstants = this._fieldConstants();
        const tierOnly = { lcTier: fieldConstants.lcTier! };

        const [diagClassifyLayout, diagMarchOutLayout, diagClassifySrc, diagMarchSrc] = await Promise.all([
          b.bindGroupLayouts.getOrCreate({
            entries: [
              { binding: 0, visibility: CS, buffer: { type: 'storage' } },
              { binding: 1, visibility: CS, buffer: { type: 'storage' } },
              { binding: 2, visibility: CS, buffer: { type: 'storage' } },
              { binding: 3, visibility: CS, buffer: { type: 'storage' } },
              { binding: 4, visibility: CS, buffer: { type: 'storage' } },
            ],
          }),
          b.bindGroupLayouts.getOrCreate({
            entries: [
              {
                binding: 0,
                visibility: CS,
                storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
              },
              {
                binding: 1,
                visibility: CS,
                storageTexture: { access: 'write-only', format: 'r32float', viewDimension: '2d' },
              },
              {
                binding: 2,
                visibility: CS,
                storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
              },
              { binding: 3, visibility: CS, buffer: { type: 'read-only-storage' } },
              { binding: 4, visibility: CS, buffer: { type: 'storage' } },
            ],
          }),
          createShaderSource({
            id: 'mapzeta/clouds/tileClassify/diag',
            stage: 'compute',
            code: this._buildClassifyCode(true),
            entryPoints: ['lcClassifyTilesMain'],
          }),
          createShaderSource({
            id: `mapzeta/clouds/sceneMarchCompute/${this._hasHorizon ? 'horizon' : 'standard'}/diag`,
            stage: 'compute',
            code: this._buildMarchCode('compute', true),
            entryPoints: ['lcMarchQueue1Main', 'lcMarchQueue2Main'],
          }),
        ]);
        const [classifyMod, marchMod] = await Promise.all([
          b.shaderCompiler.acquireModule({ source: diagClassifySrc }),
          b.shaderCompiler.acquireModule({ source: diagMarchSrc }),
        ]);
        if (this._destroyed) {
          b.shaderCompiler.release(classifyMod);
          b.shaderCompiler.release(marchMod);
          return;
        }
        const [classifyPL, marchPL] = await Promise.all([
          b.pipelineLayouts.getOrCreate([
            this._sharedLayoutRef!,
            this._classifyReadLayout!,
            this._classifyOutLayout!,
            diagClassifyLayout,
          ]),
          b.pipelineLayouts.getOrCreate([
            this._sharedLayoutRef!,
            this._materialLayoutRef!,
            this._atmoSceneLayoutRef!,
            diagMarchOutLayout,
          ]),
        ]);
        const diagClassifyConsts = {
          lcTier: fieldConstants.lcTier!,
          lcHalfTilesY: this._halfTilesY,
          lcHalfTileCap: this._halfTileCap,
        };
        const [classifyPipe, q1Pipe, q1BPipe, q2Pipe] = await Promise.all([
          b.pipelineCompiler.acquireCompute({
            layout: classifyPL,
            compute: { module: classifyMod, entryPoint: 'lcClassifyTilesMain', constants: diagClassifyConsts },
          }),
          b.pipelineCompiler.acquireCompute({
            layout: marchPL,
            compute: {
              module: marchMod,
              entryPoint: 'lcMarchQueue1Main',
              constants: { ...fieldConstants, lcTileOffset: 0 },
            },
          }),
          b.pipelineCompiler.acquireCompute({
            layout: marchPL,
            compute: {
              module: marchMod,
              entryPoint: 'lcMarchQueue1Main',
              constants: { ...fieldConstants, lcTileOffset: this._halfTileCap },
            },
          }),
          b.pipelineCompiler.acquireCompute({
            layout: marchPL,
            compute: { module: marchMod, entryPoint: 'lcMarchQueue2Main', constants: fieldConstants },
          }),
        ]);
        if (this._destroyed) {
          b.pipelineCompiler.release(classifyPipe);
          b.pipelineCompiler.release(q1Pipe);
          b.pipelineCompiler.release(q1BPipe);
          b.pipelineCompiler.release(q2Pipe);
          b.shaderCompiler.release(classifyMod);
          b.shaderCompiler.release(marchMod);
          return;
        }
        const targets = this._marchTargets!;
        const [cQueueGroup, q1Group, q2Group] = await Promise.all([
          b.bindGroups.getOrCreate({
            layout: diagClassifyLayout,
            bindings: [
              { binding: 0, resource: b.resources.get(this._indirectBuf!) },
              { binding: 1, resource: b.resources.get(this._queue1TilesBuf!) },
              { binding: 2, resource: b.resources.get(this._queue2TilesBuf!) },
              { binding: 3, resource: b.resources.get(this._tileStateBuf!) },
              { binding: 4, resource: b.resources.get(diagBuf) },
            ],
          }),
          b.bindGroups.getOrCreate({
            layout: diagMarchOutLayout,
            bindings: [
              { binding: 0, resource: b.resources.get(targets.colorView) },
              { binding: 1, resource: b.resources.get(targets.distView) },
              { binding: 2, resource: b.resources.get(targets.completeView) },
              { binding: 3, resource: b.resources.get(this._queue1TilesBuf!) },
              { binding: 4, resource: b.resources.get(diagBuf) },
            ],
          }),
          b.bindGroups.getOrCreate({
            layout: diagMarchOutLayout,
            bindings: [
              { binding: 0, resource: b.resources.get(targets.colorView) },
              { binding: 1, resource: b.resources.get(targets.distView) },
              { binding: 2, resource: b.resources.get(targets.completeView) },
              { binding: 3, resource: b.resources.get(this._queue2TilesBuf!) },
              { binding: 4, resource: b.resources.get(diagBuf) },
            ],
          }),
        ]);
        if (this._destroyed) {
          for (const g of [cQueueGroup, q1Group, q2Group]) {
            b.bindGroups.release(g);
            if (b.bindGroups.getReferenceCount(g.key) === 0) {
              b.bindGroups.invalidate(g.key);
            }
          }
          b.pipelineCompiler.release(classifyPipe);
          b.pipelineCompiler.release(q1Pipe);
          b.pipelineCompiler.release(q1BPipe);
          b.pipelineCompiler.release(q2Pipe);
          b.shaderCompiler.release(classifyMod);
          b.shaderCompiler.release(marchMod);
          return;
        }
        this._diagClassifyModule = classifyMod;
        this._diagComputeMarchModule = marchMod;
        this._diagClassifyPipe = classifyPipe;
        this._diagMarchQ1Pipe = q1Pipe;
        this._diagMarchQ1BPipe = q1BPipe;
        this._diagMarchQ2Pipe = q2Pipe;
        this._diagClassifyQueueGroup = cQueueGroup;
        this._diagMarchQ1OutGroup = q1Group;
        this._diagMarchQ2OutGroup = q2Group;
      })();
      return this._diagPreparePromise;
    }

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
        code: this._buildMarchCode('fragment', true),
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
        if (b.bindGroups.getReferenceCount(diagGroup.key) === 0) {
          b.bindGroups.invalidate(diagGroup.key);
        }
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
