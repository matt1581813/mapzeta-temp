import { Cartesian3, Matrix4 } from '@cesium/core';
import { PickPass, type PickDraws, type PickRequest } from '../features/picking/PickPass.js';
import type { ScenePickResult } from '../../shared/data/ScenePick.js';
import { NaniteVisibilityState } from '../features/virtualGeometry/unified/NaniteVisibilityState.js';
import { NaniteHzbPyramid } from '../features/virtualGeometry/unified/NaniteHzbPyramid.js';
import { OcclusionPass } from '../features/occlusion/OcclusionPass.js';
import type { SurfaceConfiguration } from '../../shared/protocol/SceneProtocol.js';
import { UniformPageSet } from './UniformPageSet.js';
import type { UniformPageOptions, UniformPageOwner } from './UniformPageSet.js';
import { FrameTransaction } from '../pipeline/FrameTransaction.js';
import { BindGroupLayoutCache } from './shaders/BindGroupLayoutCache.js';
import { PipelineLayoutCache } from './shaders/PipelineLayoutCache.js';
import { ShaderModuleCache } from './shaders/ShaderModuleCache.js';
import { ShaderCompiler } from './shaders/ShaderCompiler.js';
import { PipelineCompiler } from './shaders/PipelineCompiler.js';
import { GpuResourceRegistry } from './GpuResourceRegistry.js';
import { GpuBufferManager } from './buffers/GpuBufferManager.js';
import type { GpuBufferManagerOptions } from './buffers/GpuBufferManager.js';
import { selectPresentationAttachment } from './selectPresentationAttachment.js';
import { prewarmExternalImageCopy } from './prewarmExternalImageCopy.js';
import type { ExternalImageCopyWarmup } from './prewarmExternalImageCopy.js';
import { BindGroupCache } from './shaders/BindGroupCache.js';
import type { IndexedDraw } from './IndexedDraw.js';
import { IndexedRenderBundleCache } from './IndexedRenderBundleCache.js';
import { FrameGraph } from '../pipeline/frameGraph/FrameGraph.js';
import { FrameGraphExecutor } from '../pipeline/frameGraph/FrameGraphExecutor.js';
import { scenePassDefinitions } from '../pipeline/scenePassDefinitions.js';
import type { FrameView, SceneFrameInputs } from '../pipeline/contracts/FrameView.js';
import type { SceneDepthSnapshot } from '../pipeline/contracts/SceneDepth.js';
import type { SceneFrameEffect, SceneFrameInspection } from '../pipeline/contracts/SceneFrameEffect.js';
import type { TemporalGeometry } from '../features/temporalReconstruction/TemporalGeometry.js';
import type {
  SceneGeometryWork,
  SharedHzbHistoryContext,
} from '../pipeline/contracts/SceneGeometryWork.js';
import type { SceneDepthObserver } from '../scene/SceneDepthPicker.js';
const noDraws: readonly IndexedDraw[] = [];
/** Optional GPU block-compression families negotiated on the sole Scene Worker device. */
export interface SupportedTextureCompressions {
  readonly bc: boolean;
  readonly astc: boolean;
  readonly etc2: boolean;
}

/** Shared Reverse-Z HZB context supplied to Terrain Nanite Main Pass for Two-Pass GPU occlusion culling. */
export interface TerrainHzbFrameContext {
  readonly historyHzbView: GPUTextureView;
  readonly historyValid: boolean;
  readonly prevRelativeViewProjection: Matrix4;
  readonly prevCameraHigh: readonly [number, number, number];
  readonly prevCameraLow: readonly [number, number, number];
}

export type TerrainSurfacePassPhase = 'all' | 'main' | 'post';

/** Independent GPU-driven terrain compute + indirect surface work borrowing the sole Scene frame encoder. */
export interface TerrainSurfaceWork {
  readonly active: boolean;
  readonly wantsHzb?: boolean;
  readonly wantsPostPass?: boolean;
  encodeCompute(encoder: GPUCommandEncoder, hzb?: TerrainHzbFrameContext): void;
  encodePostCompute?(encoder: GPUCommandEncoder, currentHzbView: GPUTextureView): void;
  encodeSurface(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    temporal: TemporalGeometry | undefined,
    phase?: TerrainSurfacePassPhase
  ): void;
  settle?(submitted: boolean): void;
}

/** One real unpublished surface/depth replacement. Dependent effects may prepare against its exact depth identity. */
export interface PreparedSurfaceResize {
  readonly width: number;
  readonly height: number;
  readonly depth: SceneDepthSnapshot | undefined;
}

/** Owns one Scene Worker's device, presentation context, shared depth and native indexed surface submission. */
export class WebGPUBackend implements UniformPageOwner {
  private _pickPass?: PickPass;
  private readonly _pendingPicks: PickRequest[] = [];
  pick(u: number, v: number, draw: (pick: PickDraws) => void): Promise<ScenePickResult | undefined> {
    return new Promise((resolve, reject) => this._pendingPicks.push({ u, v, draw, resolve, reject }));
  }
  /** Use the last submitted depth and geometry while the user's scene clock and render loop are paused. */
  flushPausedPicks(): void {
    if (!this._pendingPicks.length) return;
    if (!this._frameSubmissionSerial || !this._indexedDepthSnapshot) {
      for (const job of this._pendingPicks.splice(0)) job.resolve(undefined);
      return;
    }
    const encoder = this.device.createCommandEncoder({ label: 'paused scene pick' });
    this._encodePicks(encoder, true);
  }
  private _encodePicks(
    encoder: GPUCommandEncoder,
    standalone = false,
    mznDepthView?: GPUTextureView,
    onRelease?: () => void
  ): void {
    const jobs = this._pendingPicks.splice(0);
    if (!this._indexedDepthSnapshot) {
      onRelease?.();
      for (const job of jobs) job.resolve(undefined);
      return;
    }
    const reject = (error: unknown) => {
      for (const job of jobs) job.reject(error);
    };
    try {
      const collect = (this._pickPass ??= new PickPass(this.device)).encode(
        encoder,
        this._indexedDepthSnapshot,
        jobs,
        standalone,
        mznDepthView
      );
      if (standalone) {
        let submitted = false;
        try {
          this.device.queue.submit([encoder.finish()]);
          submitted = true;
        } finally {
          void collect(submitted)
            .catch(reject)
            .finally(() => {
              onRelease?.();
            });
        }
        return;
      }
      const serial = this._frameSubmissionSerial;
      queueMicrotask(() => {
        void collect(this._frameSubmissionSerial !== serial)
          .catch(reject)
          .finally(() => {
            onRelease?.();
          });
      });
    } catch (error) {
      onRelease?.();
      reject(error);
    }
  }
  private _occlusion: OcclusionPass | undefined;
  private _preparingOcclusion: Promise<OcclusionPass> | undefined;
  private _sharedHistoryHzb: NaniteHzbPyramid | undefined;
  private _sharedCurrentHzb: NaniteHzbPyramid | undefined;
  private _preparingSharedHzb: Promise<void> | undefined;
  private _dummyHzbTexture: GPUTexture | undefined;
  private _dummyHzbView: GPUTextureView | undefined;
  private _sharedHzbHistoryValid = false;
  private _sharedHzbHistoryDepth: SceneDepthSnapshot | undefined;
  private _sharedHzbCapturePending = false;
  private _frameH1Built = false;
  private _framePostWroteDepth = false;
  private _frameGltfPostPending = false;
  private _frameSharedHzbCtx: SharedHzbHistoryContext | undefined;
  private _framePickMznDepth: GPUTexture | undefined;
  private readonly _sharedHzbPrevRelVP = Matrix4.clone(Matrix4.IDENTITY);
  private readonly _sharedHzbPrevViewMatrix = Matrix4.clone(Matrix4.IDENTITY);
  private readonly _sharedHzbPrevEye = new Cartesian3();
  private readonly _sharedHzbPrevCamHigh: [number, number, number] = [0, 0, 0];
  private readonly _sharedHzbPrevCamLow: [number, number, number] = [0, 0, 0];
  readonly device: GPUDevice;
  readonly format: GPUTextureFormat;
  readonly adapterInfo: GPUAdapterInfo;
  readonly supportedTextureCompressions: SupportedTextureCompressions;
  readonly bindGroupLayouts: BindGroupLayoutCache;
  readonly pipelineLayouts: PipelineLayoutCache;
  readonly shaderModules: ShaderModuleCache;
  readonly shaderCompiler: ShaderCompiler;
  readonly pipelineCompiler: PipelineCompiler;
  readonly resources: GpuResourceRegistry;
  readonly bindGroups: BindGroupCache;
  readonly renderBundles: IndexedRenderBundleCache;
  private readonly _canvas: OffscreenCanvas;
  private readonly _context: GPUCanvasContext;
  private _presentationTexture: GPUTexture | undefined;
  private _geometryWork: SceneGeometryWork | undefined;
  private _terrainWork: TerrainSurfaceWork | undefined;
  private readonly _naniteVisibility = new NaniteVisibilityState();
  private _unifiedHistoryValid = false;
  private readonly _getPresentationAttachment: (texture: GPUTexture) => GPURenderPassColorAttachment['view'];
  private readonly _clearValue: GPUColorDict;
  // Carry the prepared graph's semantic name into native diagnostics once;all frames reuse this descriptor.
  private readonly _pass: GPURenderPassDescriptor = {
    label: scenePassDefinitions.forwardOpaque.label,
    colorAttachments: [],
  };
  private readonly _resumeColors: GPURenderPassColorAttachment[] = [];
  private readonly _resumeOpaque: GPURenderPassDescriptor = {
    label: 'Opaque surface after primitive occlusion',
    colorAttachments: this._resumeColors,
  };
  private _visResolveDepth: GPURenderPassDepthStencilAttachment | undefined;
  private readonly _visResolvePass: GPURenderPassDescriptor = {
    label: scenePassDefinitions.forwardOpaque.label,
    colorAttachments: [],
  };
  private readonly _commands: GPUCommandBuffer[] = [];
  private readonly _frameTransaction: FrameTransaction;
  private _commandEncoder: GPUCommandEncoder | undefined;
  private _frameSubmissionSerial = 0;
  private _attachment: GPURenderPassColorAttachment | undefined;
  private readonly _uniformBuffers = new Set<GPUBuffer>();
  private readonly _buffers = new Set<GPUBuffer>();
  private readonly _retiringBuffers = new Set<GPUBuffer>();
  private readonly _uniformPages = new Set<UniformPageSet>();
  private readonly _retiringUniformPages = new Set<UniformPageSet>();
  private readonly _uniformFlush = { calls: 0, bytes: 0 };
  private _uniformFrameActive = false;
  private readonly _textures = new Set<GPUTexture>();
  private readonly _textureMipViews = new Map<GPUTexture, Map<number, GPUTextureView>>();
  private _textureMipViewCount = 0;
  private readonly _textureCommands: GPUCommandBuffer[] = [];
  private readonly _retiringTextures = new Set<GPUTexture>();
  private readonly _samplers = new Set<GPUSampler>();
  private _textureFrameActive = false;
  private _textureFrameSerial = 0;
  private _deviceGeneration = 1;
  private _deviceValid = true;
  private _destroyed = false;
  private _bufferManager: GpuBufferManager | undefined;
  private _indexedDepth: GPUTexture | undefined;
  private _indexedDepthAttachment: GPURenderPassDepthStencilAttachment | undefined;
  private readonly _indexedDepthOwners = new Set<object>();
  private readonly _clearFrame: FrameGraphExecutor<SceneFrameInputs>;
  private readonly _surfaceFrame: FrameGraphExecutor<SceneFrameInputs>;
  private readonly _effectClearFrame: FrameGraphExecutor<SceneFrameInputs>;
  private readonly _effectSurfaceFrame: FrameGraphExecutor<SceneFrameInputs>;
  private _indexedDepthSnapshot: SceneDepthSnapshot | undefined;
  private _depthObserver: SceneDepthObserver | undefined;
  private _depthAttachmentGeneration = 0;
  private _frameInputsActive = false;
  private _effect: SceneFrameEffect | undefined;
  private _preparedResize: PreparedSurfaceResize | undefined;
  private _inspection: SceneFrameInspection | undefined;
  private _temporalGeometry: TemporalGeometry | undefined;
  private _temporalSurfaceFrame: FrameGraphExecutor<SceneFrameInputs> | undefined;
  private _temporalEffectSurfaceFrame: FrameGraphExecutor<SceneFrameInputs> | undefined;
  private readonly _colorAttachments: GPURenderPassColorAttachment[] = [];
  private readonly _surfaceClear: GPUColorDict = { r: 0, g: 0, b: 0, a: 0 };
  private readonly _bundleFormats: GPUTextureFormat[] = [];
  private readonly _bundlePass = {
    colorFormats: this._bundleFormats,
    depthStencilFormat: undefined as GPUTextureFormat | undefined,
    sampleCount: 1,
    depthReadOnly: false,
    stencilReadOnly: false,
  };
  private _bundleHasTemporal = false;
  private readonly _frameInputs = {
    draws: noDraws,
    view: undefined as FrameView | undefined,
    depth: undefined as SceneDepthSnapshot | undefined,
    depthEncoded: false,
  };

  /**
   * @private Retain initialized GPU ownership and stable command descriptors.
   */
  private constructor(
    device: GPUDevice,
    context: GPUCanvasContext,
    canvas: OffscreenCanvas,
    format: GPUTextureFormat,
    clearValue: GPUColorDict,
    adapterInfo: GPUAdapterInfo,
    readonly externalImageCopyWarmup: ExternalImageCopyWarmup
  ) {
    this.device = device;
    this.format = format;
    this.adapterInfo = adapterInfo;
    const deviceFeatures = device.features;
    this.supportedTextureCompressions = Object.freeze({
      bc: deviceFeatures !== undefined && deviceFeatures.has('texture-compression-bc'),
      astc: deviceFeatures !== undefined && deviceFeatures.has('texture-compression-astc'),
      etc2: deviceFeatures !== undefined && deviceFeatures.has('texture-compression-etc2'),
    });
    this._context = context;
    this._canvas = canvas;
    this._clearValue = clearValue;
    // Modification:Codex,2026-11-01;select the standard native attachment once,never check capability or normalize parameters per frame.
    this._getPresentationAttachment = selectPresentationAttachment(device, format);
    this._frameTransaction = new FrameTransaction(this);
    // Resource retirement directly cancels the one Scene-local binding cache; there is no cross-Worker notification.
    this.resources = new GpuResourceRegistry(this._deviceGeneration, (reference) => {
      this.bindGroups.invalidateResource(reference);
      this.renderBundles.invalidateResource(reference);
    });
    this.bindGroupLayouts = new BindGroupLayoutCache({ backend: this });
    this.pipelineLayouts = new PipelineLayoutCache({ backend: this });
    this.shaderModules = new ShaderModuleCache({ deviceGeneration: this._deviceGeneration });
    this.shaderCompiler = new ShaderCompiler({ backend: this });
    this.pipelineCompiler = new PipelineCompiler({ backend: this });
    this.bindGroups = new BindGroupCache({ backend: this });
    this.renderBundles = new IndexedRenderBundleCache(device, this.resources);
    this._clearFrame = this._prepareSurfaceFrame(false);
    this._surfaceFrame = this._prepareSurfaceFrame(true);
    this._effectClearFrame = this._prepareSurfaceFrame(false, true);
    this._effectSurfaceFrame = this._prepareSurfaceFrame(true, true);
  }

  /**
   * Create a real WebGPU context in Scene Worker.
   * @param canvas Transferred canvas owned exclusively by this worker.
   * @param surface Validated initial pixel dimensions and clear color.
   * @param clearValue Stable mutable linear color owned by Scene; no per-frame copy is needed.
   * Modification:Codex,2026-11-01;perform the accepted one-time external-image copy warmup before publishing the Backend or scheduling Scene frames.
   * Modification:Codex,2026-11-15;prefer the high-performance adapter at initialization after an unspecified request selected the integrated GPU on the dual-GPU test host. This is a browser hint;adapterInfo remains the observed result.
   * @returns The initialized backend, without a second GPU owner or WebGL fallback.
   * @throws Error for unsupported WebGPU or GPU initialization failure.
   */
  static async create(
    canvas: OffscreenCanvas,
    surface: SurfaceConfiguration,
    clearValue: GPUColorDict
  ): Promise<WebGPUBackend> {
    if (!navigator.gpu) {
      throw new Error('WebGPU is unavailable in Scene Worker');
    }
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) {
      throw new Error('No WebGPU adapter is available');
    }
    const requiredFeatures: GPUFeatureName[] = [];
    const adapterFeatures = adapter.features;
    if (adapterFeatures !== undefined) {
      for (const feature of [
        'texture-compression-bc',
        'texture-compression-astc',
        'texture-compression-etc2',
        'timestamp-query',
      ] as const) {
        if (adapterFeatures.has(feature)) {
          requiredFeatures.push(feature);
        }
      }
    }
    const requiredLimits: Record<string, number> = {};
    const adapterLimits = adapter.limits;
    if (adapterLimits !== undefined) {
      const targetStorageBinding = 512 * 1024 * 1024;
      const targetMaxBuffer = 1024 * 1024 * 1024;
      if (
        typeof adapterLimits.maxStorageBufferBindingSize === 'number' &&
        adapterLimits.maxStorageBufferBindingSize > 128 * 1024 * 1024
      ) {
        requiredLimits.maxStorageBufferBindingSize = Math.min(
          adapterLimits.maxStorageBufferBindingSize,
          targetStorageBinding
        );
      }
      if (
        typeof adapterLimits.maxBufferSize === 'number' &&
        adapterLimits.maxBufferSize > 256 * 1024 * 1024
      ) {
        requiredLimits.maxBufferSize = Math.min(adapterLimits.maxBufferSize, targetMaxBuffer);
      }
    }
    const hasRequiredLimits = Object.keys(requiredLimits).length > 0;
    const deviceDescriptor: GPUDeviceDescriptor | undefined =
      requiredFeatures.length > 0 || hasRequiredLimits
        ? {
            ...(requiredFeatures.length > 0 ? { requiredFeatures } : {}),
            ...(hasRequiredLimits ? { requiredLimits } : {}),
          }
        : undefined;
    const device =
      deviceDescriptor !== undefined
        ? await adapter.requestDevice(deviceDescriptor)
        : await adapter.requestDevice();
    let context: GPUCanvasContext | null = null;
    try {
      if (
        surface.width > device.limits.maxTextureDimension2D ||
        surface.height > device.limits.maxTextureDimension2D
      ) {
        throw new RangeError('Drawing buffer exceeds GPU texture limits');
      }
      context = canvas.getContext('webgpu');
      if (!context) {
        throw new Error('Cannot create the OffscreenCanvas WebGPU context');
      }
      canvas.width = surface.width;
      canvas.height = surface.height;
      const format = navigator.gpu.getPreferredCanvasFormat();
      context.configure({ device, format, alphaMode: 'opaque' });
      const warmup = await prewarmExternalImageCopy(device);
      return new WebGPUBackend(device, context, canvas, format, clearValue, adapter.info, warmup);
    } catch (error) {
      // A configured context can also outlive a failed asynchronous warmup;startup must not leave that partial ownership published.
      context?.unconfigure();
      device.destroy();
      throw error;
    }
  }

  /** True when the active WebGPU device admitted native `timestamp-query` pass profiling. */
  get timestampsSupported(): boolean {
    return this.device.features.has('timestamp-query');
  }

  /** Drawing-buffer width owned by the transferred canvas. */
  get width(): number {
    return this._canvas.width;
  }

  /** Drawing-buffer height owned by the transferred canvas. */
  get height(): number {
    return this._canvas.height;
  }
  /** Native accepted submissions, advanced before any post-submit observer can fail. Not a monitor scanout counter. */
  get frameSubmissionSerial(): number {
    return this._frameSubmissionSerial;
  }
  /** Whether this Backend's real frame still holds resource borrows. */
  get frameActive(): boolean {
    return this._frameTransaction.active;
  }
  /** Whether an encoder that may reference queue-written buffers is still open; such ranges must not be rewritten until it settles. */
  get textureFrameActive(): boolean {
    return this._textureFrameActive;
  }
  /** Settled texture frames; a range released while frame N was open becomes rewritable once this exceeds N. */
  get textureFrameSerial(): number {
    return this._textureFrameSerial;
  }
  /** Borrow current numeric/attachment inputs only inside the actual draw transaction; no immutable Camera snapshot is captured. */
  get currentFrameInputs(): SceneFrameInputs | undefined {
    return this._frameInputsActive && this._frameTransaction.active ? this._frameInputs : undefined;
  }
  /**
   * @internal
   * @param effect Complete local effect owner or undefined on retirement.
   * @returns No value; installation occurs outside frame encoding.
   */
  setFrameEffect(effect: SceneFrameEffect | undefined): void {
    this._effect = effect;
  }

  /** Prepare the shared programs when the first occlusion consumer is installed. */
  prepareOcclusion(): Promise<OcclusionPass> {
    this._prepareSharedHzb();
    return (this._preparingOcclusion ??= Promise.all([
      OcclusionPass.create(this),
      this.ensureSharedHzbReady(),
    ])
      .then(([stage]) => {
        this._occlusion = stage;
        return stage;
      })
      .catch((error) => {
        this._preparingOcclusion = undefined;
        throw error;
      }));
  }

  /** Ensure the Backend's dual shared Reverse-Z HZB pyramids (`History` + `Current`) are compiled and ready. */
  ensureSharedHzbReady(): Promise<void> {
    if (this._destroyed || this._sharedHistoryHzb !== undefined) {
      return Promise.resolve();
    }
    this._prepareSharedHzb();
    return this._preparingSharedHzb ?? Promise.resolve();
  }

  /** Cold collection publication; this work only borrows the original Scene encoder. */
  setGeometryWork(work: SceneGeometryWork): void {
    this._geometryWork = work;
    this._naniteVisibility.reset();
  }

  /** Register or clear a non-blocking depth observer (e.g. SceneDepthPicker). */
  setDepthObserver(observer: SceneDepthObserver | undefined): void {
    this._depthObserver = observer;
  }

  /** A retiring collection cannot revoke a newer geometry producer. */
  clearGeometryWork(work: SceneGeometryWork): void {
    if (this._geometryWork === work) {
      this._geometryWork = undefined;
      this._naniteVisibility.reset();
    }
  }

  /** Register a GPU-driven terrain surface producer (Terrain Nanite) borrowing the sole frame encoder. */
  setTerrainWork(work: TerrainSurfaceWork | undefined): void {
    this._terrainWork = work;
    this._sharedHzbHistoryValid = false;
  }

  /** A retiring terrain producer cannot revoke a newer installation. */
  clearTerrainWork(work: TerrainSurfaceWork): void {
    if (this._terrainWork === work) {
      this._terrainWork = undefined;
      this._sharedHzbHistoryValid = false;
    }
  }

  private _prepareSharedHzb(): void {
    if (this._destroyed || this._sharedHistoryHzb !== undefined || this._preparingSharedHzb !== undefined) {
      return;
    }
    this._preparingSharedHzb = Promise.all([
      NaniteHzbPyramid.create(this),
      NaniteHzbPyramid.create(this),
    ])
      .then(([history, current]) => {
        if (this._destroyed) {
          history.destroy();
          current.destroy();
          return;
        }
        const dummyTex = this.createTextureResource({
          label: 'scene.sharedHzb.dummy',
          size: [1, 1],
          mipLevelCount: 1,
          format: 'r32float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        this.device.queue.writeTexture(
          { texture: dummyTex },
          new Float32Array([0]),
          { bytesPerRow: 4 },
          { width: 1, height: 1 }
        );
        this._dummyHzbTexture = dummyTex;
        this._dummyHzbView = this.createTextureView(dummyTex);
        this._sharedHistoryHzb = history;
        this._sharedCurrentHzb = current;
        this._sharedHzbHistoryValid = false;
      })
      .catch(() => {
        /* Keep running without shared HZB if compute shader compilation fails. */
      })
      .finally(() => {
        this._preparingSharedHzb = undefined;
      });
  }
  /**
   * @internal
   * @param inspection Prepared local developer consumer,or undefined to restore normal display.
   * @returns No value; installation creates no frame driver or submission.
   */
  setFrameInspection(inspection: SceneFrameInspection | undefined): void {
    this._inspection = inspection;
  }
  /**
   * @internal
   * @param inspection Retiring consumer.
   * @returns No value; a displaced owner must not revoke a newer installation.
   */
  clearFrameInspection(inspection: SceneFrameInspection): void {
    if (this._inspection === inspection) {
      this._inspection = undefined;
    }
  }
  /**
   * @internal
   * @param geometry Complete same-extent geometry owner after all current/future feature programs have adopted its ABI.
   * @returns No value;prepare graph dependencies once at actual installation.
   */
  setTemporalGeometry(geometry: TemporalGeometry | undefined): void {
    this._naniteVisibility.reset();
    this._temporalGeometry = geometry;
    this._bundleFormats.length = 0;
    if (geometry === undefined) {
      this._temporalSurfaceFrame = undefined;
      this._temporalEffectSurfaceFrame = undefined;
      this._pass.colorAttachments = this._colorAttachments;
    } else {
      this._temporalSurfaceFrame = this._prepareSurfaceFrame(true, false, true);
      this._temporalEffectSurfaceFrame = this._prepareSurfaceFrame(true, true, true);
    }
  }
  /**
   * @internal
   * @param geometry Actual retiring reader.
   * @returns No value;a displaced owner cannot revoke its replacement.
   */
  clearTemporalGeometry(geometry: TemporalGeometry): void {
    if (this._temporalGeometry === geometry) {
      this.setTemporalGeometry(undefined);
    }
  }
  /**
   * @internal
   * @param view Actual unjittered Camera.
   * @param timestamp Native frame timestamp.
   * @returns The active private raster view,or unchanged base in default Off.
   */
  prepareFrameView(view: FrameView, timestamp: number): FrameView {
    return this._temporalGeometry?.prepareView(view, timestamp) ?? view;
  }
  /** Explicit live mip-view accounting, tied to registered texture parents; no frame-time scan or snapshot. */
  get textureMipmapViewCount(): number {
    return this._textureMipViewCount;
  }
  /**
   * @internal
   * @param texture Prepared native source.
   * @returns Actual same-Backend texture ownership for asynchronous resource preparation/encoding.
   */
  hasTextureResource(texture: GPUTexture): boolean {
    return this._deviceValid && this._textures.has(texture);
  }
  /**
   * @internal Create one auxiliary texture-work encoder outside a Scene frame.
   * @returns Native encoder on this device.
   * @throws Error for inactive device or an active frame, whose caller must use its existing encoder.
   */
  createTextureWorkEncoder(): GPUCommandEncoder {
    this._requireDevice();
    if (this.frameActive) {
      throw new Error(
        'Auxiliary texture submission cannot overlap an active Scene frame; encode into that frame instead.'
      );
    }
    return this.device.createCommandEncoder();
  }
  /**
   * @internal
   * @param encoder Texture-work encoder created by this Backend.
   * @returns No value; submit once without waiting for GPU-idle or counting this as a presented Scene frame.
   * @throws Native finish/submit or actual frame-ownership failure.
   */
  submitTextureWork(encoder: GPUCommandEncoder): void {
    this._requireDevice();
    if (this.frameActive) {
      throw new Error('Auxiliary texture submission cannot overlap an active Scene frame.');
    }
    try {
      this._textureCommands[0] = encoder.finish();
      this.device.queue.submit(this._textureCommands);
    } finally {
      this._textureCommands.length = 0;
    }
  }

  /**
   * @returns The sole Backend-owned encoder, with resource transactions opened.
   * @throws Error from actual initialization.
   */
  beginFrame(): GPUCommandEncoder {
    return this._frameTransaction.begin();
  }
  /** Submit current work once and settle resource lifetime using its actual acceptance.
   * @returns No value.
   * @throws Error from upload/native/settlement.
   */
  endFrame(): void {
    this._frameTransaction.end();
  }
  /** Discard the current encoder before retiring dependent resources.
   * @returns No value.
   * @throws Error for unmatched/failed discard or cleanup.
   */
  abortFrame(): void {
    this._frameTransaction.abort();
  }

  /**
   * @internal Create native work for the transaction; overlapping encoders would lose live references.
   * @returns Owned one-shot native encoder.
   * @throws Error for overlap or native creation failure.
   */
  beginNativeFrame(): GPUCommandEncoder {
    if (this._commandEncoder !== undefined) {
      throw new Error('A native frame encoder is already active');
    }
    const encoder = this.device.createCommandEncoder();
    this._commandEncoder = encoder;
    return encoder;
  }

  /**
   * @internal Finish/submit existing work; the transaction checks acceptance before resource recycling.
   * @returns No value.
   * @throws Native finish/submit errors.
   */
  endNativeFrame(): void {
    this._commands[0] = this._commandEncoder!.finish();
    this.device.queue.submit(this._commands);
    this._frameSubmissionSerial++;
    this._commandEncoder = undefined;
    this._commands.length = 0;
  }

  /**
   * @internal Drop references to unsubmitted native work before a resource owner settles.
   * @returns No value.
   * @throws Never.
   */
  abortNativeFrame(): void {
    this._commandEncoder = undefined;
    this._commands.length = 0;
  }

  /** Current native device lifetime; invalidation revokes all prepared uniform-page owners. */
  get deviceGeneration(): number {
    return this._deviceGeneration;
  }
  /** True after the native owner has released its resources, not merely after a reported device error. */
  get destroyed(): boolean {
    return this._destroyed;
  }
  /** Explicit retained-resource inspection, not a per-frame native query. */
  get uniformBufferCount(): number {
    return this._uniformBuffers.size;
  }
  /** Registered page-set owners, independent of the number of their live addresses. */
  get uniformPageSetCount(): number {
    return this._uniformPages.size;
  }
  /** Native texture parents, including logically retired parents still referenced by an active encoder. */
  get textureCount(): number {
    return this._textures.size + this._retiringTextures.size;
  }
  /** Actual native buffer parents, including uniform pages and retired parents borrowed by the active encoder. */
  get bufferCount(): number {
    return this._uniformBuffers.size + this._buffers.size + this._retiringBuffers.size;
  }

  /**
   * @returns The explicitly initialized backing manager, or undefined before initialization.
   */
  get buffers(): GpuBufferManager | undefined {
    return this._bufferManager;
  }

  /**
   * Initialize this Backend's sole backing manager without creating native buffers.
   * @param options Explicit byte budget and maximumBackings in 1..4096.
   * @returns The manager tied to this actual device lifetime.
   * @throws Error for repeated initialization or inactive device; TypeError/RangeError for invalid options.
   */
  initializeBufferManager(options: GpuBufferManagerOptions): GpuBufferManager {
    this._requireDevice();
    if (this._bufferManager !== undefined) {
      throw new Error('GPU buffer manager is already initialized.');
    }
    const manager = new GpuBufferManager(this, options);
    this._bufferManager = manager;
    return manager;
  }

  /**
   * @param descriptor Captured WGSL and diagnostic label at preparation.
   * @returns This device's native module; the compiler owns validation and compilation-info acceptance.
   * @throws Error for inactive device or actual native creation failure.
   */
  createShaderModule(descriptor: GPUShaderModuleDescriptor): GPUShaderModule {
    this._requireDevice();
    return this.device.createShaderModule(descriptor);
  }

  /**
   * @param descriptor Privately captured same-device render descriptor.
   * @returns Actual asynchronous native creation; GPUPipelineError rejects this Promise.
   * @throws Error for an inactive device or native argument conversion.
   */
  createRenderPipelineAsync(descriptor: GPURenderPipelineDescriptor): Promise<GPURenderPipeline> {
    this._requireDevice();
    return this.device.createRenderPipelineAsync(descriptor);
  }
  /**
   * @param descriptor Privately captured same-device compute descriptor.
   * @returns Actual asynchronous native creation; no synchronous fallback.
   * @throws Error for an inactive device or native argument conversion.
   */
  createComputePipelineAsync(descriptor: GPUComputePipelineDescriptor): Promise<GPUComputePipeline> {
    this._requireDevice();
    return this.device.createComputePipelineAsync(descriptor);
  }

  /**
   * @param descriptor Privately captured same-device static bindings.
   * @returns Validated native group, created only on a preparation cache miss.
   * @throws Error for inactive device/native/captured validation failure.
   */
  async createBindGroup(descriptor: GPUBindGroupDescriptor): Promise<GPUBindGroup> {
    // Codex,2026-11-03: no per-group error scope. popErrorScope is a GPU-process round trip; under 100-layer loading it measured
    // p95 1.68 s / max 2.85 s over 40k creations (artifacts/migration/imageryConvergence/plan3.md), serializing imagery publication.
    // Descriptors are built from BindGroupCache-captured layout/resource identities; a native rejection still reaches uncapturederror.
    this._requireDevice();
    return this.device.createBindGroup(descriptor);
  }

  /**
   * @param descriptor Prepared model/storage/readback buffer parameters.
   * @returns Registered buffer on the existing device.
   * @throws Error for inactive device/native allocation failure.
   */
  createBufferResource(descriptor: GPUBufferDescriptor): GPUBuffer {
    this._requireDevice();
    const buffer = this._createRegisteredBuffer(descriptor);
    this._buffers.add(buffer);
    return buffer;
  }
  /**
   * @param buffer This Backend's general buffer; uniform pages release through their own owner API.
   * @returns No value; native destruction waits for an active encoder's submit/discard.
   * @throws Error for a foreign/already retired general buffer.
   */
  releaseBufferResource(buffer: GPUBuffer): void {
    if (!this._buffers.delete(buffer)) {
      throw new Error('Buffer is retired or belongs to another backend');
    }
    this._retireBuffer(buffer);
  }

  /**
   * Create a group layout at preparation and await its native validation result before caching.
   * @param descriptor Privately captured native binding layout and defaults.
   * @returns This device's validated native layout.
   * @throws Error for inactive ownership, native creation or captured validation failure.
   */
  async createBindGroupLayout(descriptor: GPUBindGroupLayoutDescriptor): Promise<GPUBindGroupLayout> {
    this._requireDevice();
    this.device.pushErrorScope('validation');
    try {
      return this.device.createBindGroupLayout(descriptor);
    } finally {
      // popErrorScope is invoked before yielding, so concurrent preparations cannot interleave scope stacks.
      const error = await this.device.popErrorScope();
      if (error !== null) {
        throw new Error(`Bind group layout validation failed: ${error.message}`);
      }
    }
  }

  /**
   * @param descriptor Captured native handles in ordered frame/pass/material/draw groups.
   * @returns Validated native pipeline layout.
   * @throws Error for inactive device, native creation or captured validation failure.
   */
  async createPipelineLayout(descriptor: GPUPipelineLayoutDescriptor): Promise<GPUPipelineLayout> {
    this._requireDevice();
    this.device.pushErrorScope('validation');
    try {
      return this.device.createPipelineLayout(descriptor);
    } finally {
      const error = await this.device.popErrorScope();
      if (error !== null) {
        throw new Error(`Pipeline layout validation failed: ${error.message}`);
      }
    }
  }

  /**
   * @param descriptor Prepared dimensions/format/usage at the resource owner boundary.
   * @returns Registered native parent.
   * @throws Error for inactive device ownership or native allocation failure.
   */
  createTextureResource(descriptor: GPUTextureDescriptor): GPUTexture {
    this._requireDevice();
    const texture = this.device.createTexture(descriptor);
    this._textures.add(texture);
    this.resources.registerTexture(texture);
    return texture;
  }

  /**
   * @param texture This device's registered parent.
   * @param descriptor Optional native subresource selection, captured by its preparation owner.
   * @returns One native view for the resource consumer to retain.
   * @throws Error for foreign/retired identity or native creation failure.
   * Modification: Codex, 2026-10-29 — allow the imagery owner to register its actual 2d-array view without a second registry or bypassing parent retirement.
   */
  createTextureView(texture: GPUTexture, descriptor?: GPUTextureViewDescriptor): GPUTextureView {
    this._requireDevice();
    if (!this._textures.has(texture)) {
      throw new Error('Texture is retired or belongs to another backend');
    }
    const view = texture.createView(descriptor);
    this.resources.registerTextureView(texture, view);
    return view;
  }
  /**
   * @internal
   * @param texture Live same-Backend 2D parent.
   * @param level Mip index admitted by its preparation owner.
   * @returns Stable native single-mip view, owned until parent retirement. Native creation checks descriptor semantics; encoding does not repeat lookup/validation.
   */
  getTextureMipView(texture: GPUTexture, level: number): GPUTextureView {
    this._requireDevice();
    if (!this._textures.has(texture)) {
      throw new Error('Texture is retired or foreign to this Backend.');
    }
    let views = this._textureMipViews.get(texture);
    const ready = views?.get(level);
    if (ready !== undefined) {
      return ready;
    }
    const view = texture.createView({
      format: texture.format,
      dimension: '2d',
      baseMipLevel: level,
      mipLevelCount: 1,
      baseArrayLayer: 0,
      arrayLayerCount: 1,
    });
    this.resources.registerTextureView(texture, view);
    if (views === undefined) {
      views = new Map();
      this._textureMipViews.set(texture, views);
    }
    views.set(level, view);
    this._textureMipViewCount++;
    return view;
  }

  /**
   * @param texture Registered parent to retire; physical destruction waits for an active encoder's settlement.
   * @returns No value.
   * @throws Error for a foreign/already retired parent.
   */
  releaseTextureResource(texture: GPUTexture): void {
    if (!this._textures.delete(texture)) {
      throw new Error('Texture is retired or belongs to another backend');
    }
    const views = this._textureMipViews.get(texture);
    if (views !== undefined) {
      this._textureMipViewCount -= views.size;
      this._textureMipViews.delete(texture);
    }
    this.resources.retireTexture(texture);
    if (this._textureFrameActive) {
      this._retiringTextures.add(texture);
    } else {
      texture.destroy();
    }
  }

  /**
   * @param descriptor Prepared native sampler parameters.
   * @returns Registered same-device sampler; the consumer retains its stable identity.
   * @throws Error for inactive device/native creation failure.
   */
  createSamplerResource(descriptor: GPUSamplerDescriptor = {}): GPUSampler {
    this._requireDevice();
    const sampler = this.device.createSampler(descriptor);
    this._samplers.add(sampler);
    this.resources.registerSampler(sampler);
    return sampler;
  }
  /**
   * @param sampler Actual registered sampler no longer needed for new preparations.
   * @returns No value; native samplers have no destroy API and encoded commands own their native references.
   * @throws Error for foreign/already retired identity.
   */
  releaseSamplerResource(sampler: GPUSampler): void {
    if (!this._samplers.delete(sampler)) {
      throw new Error('Sampler is retired or belongs to another backend');
    }
    this.resources.retireResource(sampler);
  }

  /** Open encoder-referenced texture/general-buffer lifetime; the existing frame-transaction participant owns submit/discard.
   * @returns No value.
   * @throws Error for overlapping/inactive ownership.
   */
  beginTextureFrame(): void {
    this._requireDevice();
    if (this._textureFrameActive) {
      throw new Error('Texture frame is already active');
    }
    this._textureFrameActive = true;
  }

  /** Settle only after queue.submit accepts, or after the referencing encoder is discarded.
   * Modification: Codex,2026-11-15;notify backing accounting at actual native buffer destruction.
   * @returns No value; destroys logically retired texture/buffer parents.
   * @throws Error for unmatched settlement.
   */
  endTextureFrame(): void {
    if (!this._textureFrameActive) {
      throw new Error('No texture frame to settle');
    }
    this._textureFrameActive = false;
    this._textureFrameSerial++;
    for (const texture of this._retiringTextures) {
      texture.destroy();
    }
    this._retiringTextures.clear();
    for (const buffer of this._retiringBuffers) {
      this._destroyBuffer(buffer);
    }
    this._retiringBuffers.clear();
  }

  /**
   * @param options Prepared uniform layout/byte size/capacity.
   * @returns A registered layout-specific page set on this exact device.
   * @throws Error for invalid configuration or inactive ownership.
   */
  createUniformPageSet(options: Omit<UniformPageOptions, 'owner'>): UniformPageSet {
    this._requireDevice();
    const pages = new UniformPageSet({ ...options, owner: this });
    if (this._uniformFrameActive) {
      pages.beginFrame();
    }
    this._uniformPages.add(pages);
    return pages;
  }

  /**
   * @param pages This Backend's page-set owner. Release after settlement, or defer its retirement through an active encoder.
   * @throws Error for a foreign owner.
   */
  releaseUniformPageSet(pages: UniformPageSet): void {
    if (!this._uniformPages.has(pages)) {
      throw new Error('Uniform page set belongs to another backend');
    }
    if (this._uniformFrameActive) {
      pages.retire();
      this._retiringUniformPages.add(pages);
    } else {
      pages.destroy();
      this._uniformPages.delete(pages);
    }
  }

  /** Open the existing owners' uniform transaction; the caller retains encoder/submit ownership.
   * @throws Error for inactive/overlapping device use.
   */
  beginUniformFrame(): void {
    this._requireDevice();
    if (this._uniformFrameActive) {
      throw new Error('Uniform backend frame is already active');
    }
    for (const pages of this._uniformPages) {
      pages.beginFrame();
    }
    this._uniformFrameActive = true;
  }

  /**
   * @returns Reused aggregate physical upload counts; pending retiring pages still upload their encoded values.
   * @throws Error for inactive frame/native upload failure.
   */
  flushUniformPages(): { calls: number; bytes: number } {
    if (!this._uniformFrameActive) {
      throw new Error('Uniform upload requires an active backend frame');
    }
    const result = this._uniformFlush;
    result.calls = 0;
    result.bytes = 0;
    for (const pages of this._uniformPages) {
      const uploaded = pages.flush();
      result.calls += uploaded.calls;
      result.bytes += uploaded.bytes;
    }
    return result;
  }

  /**
   * @param submitted The actual queue.submit outcome. Settle all page owners before recycling/retiring them.
   * @throws Error for unmatched settlement.
   */
  endUniformFrame(submitted: boolean): void {
    if (!this._uniformFrameActive) {
      throw new Error('No uniform backend frame to settle');
    }
    for (const pages of this._uniformPages) {
      pages.endFrame(submitted);
    }
    this._uniformFrameActive = false;
    for (const pages of this._retiringUniformPages) {
      pages.destroy();
      this._uniformPages.delete(pages);
    }
    this._retiringUniformPages.clear();
  }

  /**
   * @param size Prepared byte capacity.
   * @param label Debug-only label; native identity, not a string, owns the resource.
   * @returns Registered native buffer.
   * @throws Error for inactive device ownership.
   */
  createUniformBuffer(size: number, label: string): GPUBuffer {
    this._requireDevice();
    const buffer = this._createRegisteredBuffer({
      size,
      label,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._uniformBuffers.add(buffer);
    return buffer;
  }

  /**
   * @param buffer A registered buffer no longer needed by an unsubmitted encoder.
   * @throws Error for a foreign/already released buffer.
   */
  releaseUniformBuffer(buffer: GPUBuffer): void {
    if (!this._uniformBuffers.delete(buffer)) {
      throw new Error('Uniform buffer is retired or belongs to another owner');
    }
    this._retireBuffer(buffer);
  }

  /**
   * @param layout Same-device prepared layout.
   * @param buffer Registered page.
   * @param binding Uniform binding index.
   * @param size Fixed block bytes.
   * @param label Debug label.
   * @returns Stable native binding group.
   * @throws Error for a foreign/retired buffer or inactive device.
   */
  createUniformBindGroup(
    layout: GPUBindGroupLayout,
    buffer: GPUBuffer,
    binding: number,
    size: number,
    label: string
  ): GPUBindGroup {
    this._requireDevice();
    if (!this._uniformBuffers.has(buffer)) {
      throw new Error('Uniform buffer is retired or belongs to another owner');
    }
    return this.device.createBindGroup({
      label,
      layout,
      entries: [{ binding, resource: { buffer, offset: 0, size } }],
    });
  }

  /**
   * Revoke native ownership and every cached page proof at the actual device-fault boundary.
   * Modification: Codex, 2026-10-28; retire before advancing generation so certified reuse cannot bypass invalidation.
   * Modification: Codex,2026-11-15;stop managed creation while retaining charges for backing awaiting actual destruction.
   * @returns No value; pending encoders may still be discarded and owned buffers released.
   * @throws Error if an existing page owner cannot complete its retirement transition.
   */
  invalidateDevice(): void {
    if (!this._deviceValid) {
      return;
    }
    this._depthObserver?.reset();
    for (const job of this._pendingPicks.splice(0)) job.reject(new Error('Scene GPU device invalidated.'));
    this._bufferManager?.invalidateDevice();
    this.renderBundles.clear();
    this._bundleHasTemporal = false;
    this._textureMipViews.clear();
    this._textureMipViewCount = 0;
    for (const pages of this._uniformPages) {
      pages.retire();
    }
    this.bindGroupLayouts.destroy();
    this.pipelineLayouts.destroy();
    this.bindGroups.markDeviceLost({ message: 'WebGPU backend device was invalidated.' });
    this.pipelineCompiler.markDeviceLost({ message: 'WebGPU backend device was invalidated.' });
    this.shaderCompiler.markDeviceLost({ message: 'WebGPU backend device was invalidated.' });
    this.resources.destroy();
    this._deviceValid = false;
    this._deviceGeneration++;
  }

  /** Adopt an actually prepared color/attachment contract before Scene draw collection.
   * @returns No value; source color changes may alter batch count,so adoption must precede collecting packet references.
   * Modification: Codex,2026-10-30 — material profile preparation remains asynchronous; this boundary only adopts complete retained state.
   */
  prepareSceneFrame(): void {
    this._effect?.prepareFrame?.();
  }

  /**
   * Submit a fresh clear through the real canvas/compositor path.
   * Modification: Codex, 2026-10-30; retain normal effect/display,then optional prepared inspection in the same encoder. Settle its history from actual submit acceptance and release all frame loans even on failure.
   * Modification: Codex, 2026-10-31; keep one current canvas texture and explicitly retire only an actually replaced presentation identity.
   * @returns Nothing; the caller advances its serial only after submit returns.
   * @throws A synchronous WebGPU error to the Worker error boundary.
   */
  draw(
    draws: readonly IndexedDraw[] = noDraws,
    frameView?: FrameView,
    baseView = frameView,
    opaqueTerrainRevision = 0
  ): void {
    const encoder = this.beginFrame();
    this._frameInputsActive = true;
    this._frameInputs.draws = draws;
    this._frameInputs.view = frameView;
    this._frameInputs.depth = this._indexedDepthSnapshot;
    const effect = this._effect;
    const inspection = this._inspection;
    const temporal = this._temporalGeometry;
    const geometryWork = this._geometryWork;
    const terrainWork = this._terrainWork;
    const serial = this._frameSubmissionSerial;
    const sceneOpaqueDepthRevision = (geometryWork?.opaqueDepthRevision ?? 0) + opaqueTerrainRevision;
    this._unifiedHistoryValid = false;
    this._frameH1Built = false;
    this._framePostWroteDepth = false;
    this._frameGltfPostPending = false;
    this._frameSharedHzbCtx = undefined;
    this._framePickMznDepth = undefined;
    try {
      this._sharedHzbCapturePending = false;
      try {
        geometryWork?.encode(encoder);
        const depth = this._indexedDepthSnapshot;
        const wantsTerrainHzb = Boolean(terrainWork?.active && terrainWork.wantsHzb);
        const wantsMznHzb = Boolean(geometryWork?.ownsClusterHzb && geometryWork.hasClusterOcclusion);
        const wantsGltfHzb = Boolean(
          this._occlusion !== undefined && geometryWork?.hasStaticPrimitiveOcclusion
        );
        const wantsAnyHzb = wantsTerrainHzb || wantsMznHzb || wantsGltfHzb || Boolean(geometryWork?.hasGlassDraws);

        let sharedHzbReady = false;
        let historyUsable = false;
        if (depth !== undefined && wantsAnyHzb) {
          if (this._sharedHistoryHzb === undefined) {
            this._prepareSharedHzb();
          } else {
            const resizedHist = this._sharedHistoryHzb.ensureForDepth(depth);
            this._sharedCurrentHzb!.ensureForDepth(depth);
            if (resizedHist || this._sharedHzbHistoryDepth !== depth) {
              this._sharedHzbHistoryValid = false;
            }
            sharedHzbReady =
              this._sharedHistoryHzb.pyramidView !== undefined &&
              this._sharedCurrentHzb?.pyramidView !== undefined;
            if (sharedHzbReady && frameView !== undefined) {
              historyUsable = this._isSharedHzbHistoryUsable(frameView, depth);
            }
          }
        }

        const sharedHzbCtx: SharedHzbHistoryContext | undefined =
          sharedHzbReady && frameView !== undefined
            ? {
                historyHzbView: historyUsable
                  ? this._sharedHistoryHzb!.pyramidView!
                  : this._dummyHzbView!,
                historyValid: historyUsable,
                prevRelativeViewProjection: historyUsable
                  ? this._sharedHzbPrevRelVP
                  : frameView.relativeViewProjection,
                prevCameraWC: historyUsable ? this._sharedHzbPrevEye : frameView.positionWC,
              }
            : undefined;
        this._frameSharedHzbCtx = sharedHzbCtx;

        // C1: Terrain History Cull (reads shared History HZB).
        if (terrainWork?.active) {
          const terrainHzb: TerrainHzbFrameContext | undefined =
            wantsTerrainHzb && sharedHzbCtx !== undefined
              ? {
                  historyHzbView: sharedHzbCtx.historyHzbView,
                  historyValid: sharedHzbCtx.historyValid,
                  prevRelativeViewProjection: this._sharedHzbPrevRelVP,
                  prevCameraHigh: this._sharedHzbPrevCamHigh,
                  prevCameraLow: this._sharedHzbPrevCamLow,
                }
              : undefined;
          terrainWork.encodeCompute(encoder, terrainHzb);
        }

        this._naniteVisibility.beginFrame({
          revision: geometryWork?.clusterOcclusionRevision,
          opaqueDepthRevision: sceneOpaqueDepthRevision,
          dynamicOpaqueMotion: geometryWork?.hasDynamicTransformMotion,
          hasTemporal: temporal !== undefined,
          jitterIndex: temporal?.jitter.index,
          depth,
          viewRevision: baseView?.viewRevision,
          projectionRevision: baseView?.projectionRevision,
        });

        const texture = this._context.getCurrentTexture();
        if (texture !== this._presentationTexture) {
          this._retirePresentationTexture();
          this._presentationTexture = texture;
        }
        const view = this._getPresentationAttachment(texture);
        effect?.beginFrame(encoder, this._frameInputs);
        const target = effect?.surface;
        if (this._attachment === undefined) {
          this._attachment = {
            view: target?.view ?? view,
            clearValue:
              target === undefined ? this._clearValue : (effect?.surfaceClear ?? this._surfaceClear),
            loadOp: 'clear',
            storeOp: 'store',
          };
          this._colorAttachments.push(this._attachment);
        } else {
          this._attachment.view = target?.view ?? view;
          this._attachment.clearValue =
            target === undefined ? this._clearValue : (effect?.surfaceClear ?? this._surfaceClear);
        }
        this._pass.colorAttachments = temporal?.attachments(this._attachment) ?? this._colorAttachments;
        if (depth !== undefined) {
          this._pass.depthStencilAttachment = this._indexedDepthAttachment!;
        } else {
          delete this._pass.depthStencilAttachment;
        }
        temporal?.beginFrame(baseView!, draws);
        if (temporal !== undefined && geometryWork?.hasDynamicTransformMotion) {
          temporal.history.stationary = false;
        }

        // Attach Two-Pass Main indirect args to static glTF draws and write uniform updates once per binding set.
        const useGltfTwoPass = Boolean(
          wantsGltfHzb && sharedHzbCtx !== undefined && frameView !== undefined && depth !== undefined
        );
        let previousBindings: IndexedDraw['bindings'] | undefined;
        for (const draw of draws) {
          const primitive = draw.primitiveOcclusion;
          if (primitive) {
            draw.indirect = useGltfTwoPass ? primitive.indirect : undefined;
          }
          if (draw.bindings !== previousBindings) {
            draw.bindings.writeUniforms();
            previousBindings = draw.bindings;
          }
        }

        // C1: Forward Opaque History Cull (Static/Transformed glTF + PBR + Opaque Fracture) before R1 Forward Main.
        if (useGltfTwoPass && geometryWork?.encodePrimitiveOcclusionMain !== undefined) {
          this._frameGltfPostPending = geometryWork.encodePrimitiveOcclusionMain(
            encoder,
            this._occlusion!,
            frameView!,
            depth!,
            sharedHzbCtx!
          );
        }

        (temporal === undefined
          ? target === undefined
            ? depth === undefined
              ? this._clearFrame
              : this._surfaceFrame
            : depth === undefined
              ? this._effectClearFrame
              : this._effectSurfaceFrame
          : target === undefined
            ? this._temporalSurfaceFrame!
            : this._temporalEffectSurfaceFrame!
        ).encode(encoder, this._frameInputs);

        if (depth !== undefined) {
          // H2: Unified Final HZB (O(1) pointer swap when H1 is complete & no Post wrote depth; else 1 build).
          if (sharedHzbReady && frameView !== undefined) {
            const reuse = this._naniteVisibility.reuseVisibility;
            const needFinalHzb =
              this._framePostWroteDepth ||
              !reuse ||
              this._naniteVisibility.captureReferenceDepth ||
              !this._sharedHzbHistoryValid ||
              wantsTerrainHzb ||
              wantsGltfHzb ||
              Boolean(geometryWork?.hasGlassDraws);
            if (this._frameH1Built && !this._framePostWroteDepth) {
              const tmp = this._sharedHistoryHzb!;
              this._sharedHistoryHzb = this._sharedCurrentHzb!;
              this._sharedCurrentHzb = tmp;
              this._sharedHzbCapturePending = true;
            } else if (needFinalHzb) {
              const finalPass = encoder.beginComputePass({ label: 'scene.sharedHzb.final' });
              this._sharedHistoryHzb!.encodeBuild(finalPass);
              finalPass.end();
              this._sharedHzbCapturePending = true;
            }
          }

          // C3: All Glass Culling (reads H2 Final HZB in _sharedHistoryHzb AFTER all R4 Post opaque writes).
          if (sharedHzbReady && geometryWork?.encodeGlassCull !== undefined) {
            const runNaniteGlass = wantsMznHzb && !this._naniteVisibility.reuseVisibility;
            if (runNaniteGlass || Boolean(geometryWork.hasGlassDraws)) {
              geometryWork.encodeGlassCull(
                encoder,
                this._sharedHistoryHzb!.pyramidView!,
                depth,
                frameView,
                runNaniteGlass,
                this._occlusion
              );
            }
          }

          // Glass OIT Collect & Resolve (reads final opaque depth, never writes opaque depth or HZB).
          geometryWork?.encodeGlass?.(
            encoder,
            target?.view ?? view,
            target?.format ?? this.format,
            depth,
            temporal
          );
        }
        if (this._pendingPicks.length) {
          const mznCopy = this._consumePickMznDepth();
          this._encodePicks(
            encoder,
            false,
            mznCopy?.createView(),
            mznCopy === undefined ? undefined : () => mznCopy.destroy()
          );
        } else {
          this._consumePickMznDepth()?.destroy();
        }
        geometryWork?.encodeDrawStatistics?.(encoder);
        effect?.encode(encoder, this._frameInputs, view);
        if (depth !== undefined) {
          geometryWork?.encodeOverlay?.(encoder, view, this.format, depth);
          if (baseView !== undefined) {
            this._depthObserver?.encode(encoder, depth, baseView);
          }
        } else {
          this._depthObserver?.releaseGpu();
        }
        inspection?.encode(encoder, this._frameInputs, view);
      } catch (error) {
        this._consumePickMznDepth()?.destroy();
        this.abortFrame();
        throw error;
      }
      this.endFrame();
    } finally {
      try {
        effect?.endFrame();
      } finally {
        try {
          temporal?.endFrame(this._frameSubmissionSerial !== serial);
        } finally {
          try {
            inspection?.endFrame(this._frameSubmissionSerial !== serial);
          } finally {
            this._frameInputsActive = false;
            this._frameInputs.draws = noDraws;
            this._frameInputs.view = undefined;
            this._frameInputs.depth = undefined;
            this._frameInputs.depthEncoded = false;
            this._frameSharedHzbCtx = undefined;
            const submitted = this._frameSubmissionSerial !== serial;
            const finalHzbCaptured =
              submitted && (this._sharedHzbCapturePending || this._sharedHzbHistoryValid);
            this._naniteVisibility.settle(submitted, {
              hasClusterOcclusion: Boolean(geometryWork?.hasClusterOcclusion),
              historyValid: Boolean(geometryWork?.ownsClusterHzb && this._unifiedHistoryValid),
              finalHzbCaptured,
              interactiveClusterView: Boolean(geometryWork?.interactiveClusterView),
              revision: geometryWork?.clusterOcclusionRevision,
              opaqueDepthRevision: sceneOpaqueDepthRevision,
              dynamicOpaqueMotion: geometryWork?.hasDynamicTransformMotion,
              hasTemporal: temporal !== undefined,
              depth: this._indexedDepthSnapshot,
              viewRevision: baseView?.viewRevision,
              projectionRevision: baseView?.projectionRevision,
              drawsLength: draws.length,
              hasOcclusionCandidates: Boolean(geometryWork?.hasOcclusionCandidates),
            });
            geometryWork?.settle(submitted);
            terrainWork?.settle?.(submitted);
            this._depthObserver?.settle(submitted);
            if (
              submitted &&
              this._sharedHzbCapturePending &&
              frameView !== undefined &&
              this._indexedDepthSnapshot !== undefined
            ) {
              this._sharedHzbHistoryValid = true;
              this._sharedHzbHistoryDepth = this._indexedDepthSnapshot;
              Matrix4.clone(frameView.relativeViewProjection, this._sharedHzbPrevRelVP);
              Matrix4.clone(frameView.viewMatrix, this._sharedHzbPrevViewMatrix);
              Cartesian3.clone(frameView.positionWC, this._sharedHzbPrevEye);
              this._sharedHzbPrevCamHigh[0] = frameView.positionHigh[0]!;
              this._sharedHzbPrevCamHigh[1] = frameView.positionHigh[1]!;
              this._sharedHzbPrevCamHigh[2] = frameView.positionHigh[2]!;
              this._sharedHzbPrevCamLow[0] = frameView.positionLow[0]!;
              this._sharedHzbPrevCamLow[1] = frameView.positionLow[1]!;
              this._sharedHzbPrevCamLow[2] = frameView.positionLow[2]!;
            } else if (!submitted) {
              this._sharedHzbHistoryValid = false;
            }
            this._sharedHzbCapturePending = false;
          }
        }
      }
    }
  }

  private _consumePickMznDepth(): GPUTexture | undefined {
    const tex = this._framePickMznDepth;
    this._framePickMznDepth = undefined;
    return tex;
  }

  /** GIS-scale adaptive History HZB validity check shared identically by MZN, Terrain, and static glTF. */
  private _isSharedHzbHistoryUsable(frameView: FrameView, depth: SceneDepthSnapshot): boolean {
    if (!this._sharedHzbHistoryValid || this._sharedHzbHistoryDepth !== depth) {
      return false;
    }
    for (let axis = 0; axis < 3; axis++) {
      const a = frameView.viewMatrix;
      const b = this._sharedHzbPrevViewMatrix;
      const dot = a[axis]! * b[axis]! + a[axis + 4]! * b[axis + 4]! + a[axis + 8]! * b[axis + 8]!;
      if (dot < 0.25881904510252074) {
        return false;
      }
    }
    const eyeMag = Cartesian3.magnitude(frameView.positionWC);
    const refAltitude = Math.max(50, eyeMag > 6_000_000 ? eyeMag - 6_371_000 : eyeMag);
    const maxStep = Math.max(200, refAltitude * 2.0);
    return Cartesian3.distanceSquared(frameView.positionWC, this._sharedHzbPrevEye) <= maxStep * maxStep;
  }

  private _encodeStaticGltfPostDraws(
    pass: GPURenderPassEncoder,
    draws: readonly IndexedDraw[],
    temporal: boolean
  ): void {
    for (const draw of draws) {
      const postIndirect = draw.primitiveOcclusion?.postIndirect;
      if (postIndirect === undefined || draw.indirect === undefined) {
        continue;
      }
      const pipeline = temporal
        ? (draw.temporal?.pipeline ?? draw.temporalColorOnly ?? draw.pipeline)
        : draw.pipeline;
      const override = temporal ? draw.temporal?.binding.command : undefined;
      pass.setPipeline(pipeline);
      draw.bindings.setBindGroups(pass, override);
      pass.setVertexBuffer(0, draw.positions);
      if (draw.coordinates !== undefined) {
        pass.setVertexBuffer(1, draw.coordinates);
      }
      if (draw.normals !== undefined) {
        pass.setVertexBuffer(2, draw.normals);
      }
      pass.setIndexBuffer(draw.indices, draw.indexFormat);
      pass.drawIndexedIndirect(postIndirect.buffer, postIndirect.offset);
    }
  }

  /**
   * @private Capture actual default Scene color/depth dependencies once during Backend construction.
   * @param depth Whether this prepared physical surface pass uses the actual shared surface depth.
   * @returns Retained one-pass local executor; no native GPU object is allocated here.
   */
  private _prepareSurfaceFrame(
    depth: boolean,
    intermediate = false,
    temporal = false
  ): FrameGraphExecutor<SceneFrameInputs> {
    const graph = new FrameGraph();
    const presentation = graph.addResource({
      id: intermediate ? 'scene.opaqueColor' : 'scene.presentation',
      resourceType: 'texture',
      lifetime: intermediate ? 'persistent' : 'presentation',
    });
    const surfaceDepth = depth
      ? graph.addResource({ id: 'scene.depth', resourceType: 'texture', lifetime: 'persistent' })
      : undefined;
    const colors: { resource: ReturnType<FrameGraph['addResource']>; loadOp: 'clear'; storeOp: 'store' }[] = [
      { resource: presentation, loadOp: 'clear', storeOp: 'store' },
    ];
    if (temporal) {
      for (const id of ['scene.motion', 'scene.trueSurface']) {
        colors.push({
          resource: graph.addResource({ id, resourceType: 'texture', lifetime: 'persistent' }),
          loadOp: 'clear',
          storeOp: 'store',
        });
      }
    }
    const pass = graph.addPass({
      name: scenePassDefinitions.forwardOpaque.label,
      attachments: {
        colors,
        ...(surfaceDepth === undefined
          ? {}
          : {
              depthStencil: {
                resource: surfaceDepth,
                depthLoadOp: 'clear' as const,
                depthStoreOp: 'store' as const,
              },
            }),
      },
    });
    return new FrameGraphExecutor(graph.compile(), [{ pass, encode: this._encodeSurfacePass }]);
  }
  /**
   * @private Encode the existing physical surface pass; prepared methods/attachments and uniform storage are reused.
   * @param encoder Active original frame encoder.
   * @param inputs Current Scene-owned draw/view/depth loan, not cloned or retained after this call.
   * @returns No value; one required native pass encoder is ended before the original FrameTransaction submits.
   */
  private readonly _encodeSurfacePass = (encoder: GPUCommandEncoder, inputs: SceneFrameInputs): void => {
    const work = this._geometryWork;
    const sharedReady =
      this._sharedHistoryHzb?.pyramidView !== undefined &&
      this._sharedCurrentHzb?.pyramidView !== undefined;
    const filter = Boolean(
      work?.ownsClusterHzb && work.hasClusterOcclusion && inputs.depth && sharedReady && this._frameSharedHzbCtx
    );
    const geometry = this._temporalGeometry;
    const temporal = geometry !== undefined;
    const colorFormat = this._effect?.surface?.format ?? this.format;
    const depthFormat = inputs.depth?.format;
    if (
      this._bundleFormats[0] !== colorFormat ||
      this._bundleHasTemporal !== temporal ||
      this._bundlePass.depthStencilFormat !== depthFormat
    ) {
      this._bundleHasTemporal = temporal;
      this._bundleFormats[0] = colorFormat;
      this._bundleFormats.length = temporal ? 3 : 1;
      if (geometry !== undefined) {
        this._bundleFormats[1] = geometry.history.motion.format;
        this._bundleFormats[2] = geometry.history.surface.format;
      }
      this._bundlePass.depthStencilFormat = depthFormat;
    }
    const useVisResolve = Boolean(filter && work!.ownsClusterVisBuffer);
    const reuse = this._naniteVisibility.reuseVisibility;
    const terrainActive = Boolean(this._terrainWork?.active);
    const terrainPost = Boolean(
      terrainActive &&
        this._terrainWork!.wantsPostPass &&
        inputs.depth !== undefined &&
        this._sharedCurrentHzb?.pyramidView !== undefined
    );
    const gltfPostPending = Boolean(
      this._frameGltfPostPending &&
        inputs.depth !== undefined &&
        this._occlusion !== undefined &&
        this._sharedCurrentHzb?.pyramidView !== undefined
    );
    const hasForwardOpaqueMain = Boolean(work?.hasForwardOpaqueMain);
    const hasR1Draws = terrainActive || inputs.draws.length > 0 || hasForwardOpaqueMain;

    // C1: MZN Main Cull (reads shared History HZB).
    if (filter && !reuse) {
      this._unifiedHistoryValid = work!.prepareClusterVisibility!(
        encoder,
        inputs.depth!,
        inputs.view!,
        this._frameSharedHzbCtx!
      );
    }

    const recordForwardDraws = (pass: GPURenderPassEncoder): void => {
      for (let index = 0; index < inputs.draws.length; index++) {
        const draw = inputs.draws[index]!;
        const range = draw.bundleRange;
        if (range === undefined) {
          this.renderBundles.add(draw, temporal);
        } else {
          this.renderBundles.addRange(draw, range, temporal);
          index += range.length - 1;
        }
      }
      this.renderBundles.execute(pass);
    };

    if (useVisResolve) {
      // R1 Forward Main: Terrain Main + Classic/Imagery Globe + Static glTF Main + PBR OPAQUE/MASK + Opaque Fracture.
      // Draws BEFORE R2 MZN VisMain so MZN gets hardware Early-Z and H1 Current HZB sees all non-Nanite foreground occluders.
      if (hasR1Draws) {
        const r1Pass = encoder.beginRenderPass(this._pass);
        this.renderBundles.beginPass(this._bundlePass);
        try {
          if (terrainActive) {
            this._terrainWork!.encodeSurface(r1Pass, colorFormat, geometry, terrainPost ? 'main' : 'all');
          }
          if (hasForwardOpaqueMain) {
            work!.encodeSurface!(r1Pass, colorFormat, geometry, 'main');
          }
          if (inputs.draws.length > 0) {
            recordForwardDraws(r1Pass);
          }
          r1Pass.end();
        } finally {
          this.renderBundles.endPass();
        }
      }

      // R2 MZN VisMain: clears VisID=0, loads depth from R1 (when hasR1Draws) or clears depth=0.
      work!.encodeVisMain!(encoder, inputs.depth!, inputs.view!, geometry, reuse, hasR1Draws);

      // H1 Shared Current HZB (built ONCE for ALL recovery consumers: MZN + Terrain + Static glTF).
      const needH1 = !reuse || terrainPost || gltfPostPending;
      if (needH1 && this._sharedCurrentHzb?.pyramidView !== undefined) {
        const h1Pass = encoder.beginComputePass({ label: 'scene.sharedHzb.current' });
        this._sharedCurrentHzb.encodeBuild(h1Pass);
        h1Pass.end();
        this._frameH1Built = true;
      }

      // C2 All Opaque Recovery Culls (all read H1 Current HZB).
      if (!reuse && this._sharedCurrentHzb?.pyramidView !== undefined) {
        work!.buildClusterRecovery!(
          encoder,
          inputs.depth!,
          inputs.view!,
          this._sharedCurrentHzb.pyramidView,
          this._sharedCurrentHzb.plan?.mipLevelCount ?? 1
        );
      }
      if (terrainPost) {
        this._terrainWork!.encodePostCompute!(encoder, this._sharedCurrentHzb!.pyramidView!);
      }
      if (gltfPostPending) {
        work!.encodePrimitiveOcclusionPost!(
          encoder,
          this._occlusion!,
          inputs.view!,
          inputs.depth!,
          this._sharedCurrentHzb!.pyramidView!
        );
      }

      // R3 MZN VisPost + VisClassify.
      if (!reuse) {
        work!.encodeVisPost!(encoder, inputs.depth!);
      }
      work!.encodeVisClassify!(encoder, inputs.depth!);

      // P1-7 Click-only depth snapshot before R4 non-MZN Post draws so VisPick rejects overwritten MZN pixels.
      if (this._pendingPicks.length > 0 && (terrainPost || gltfPostPending)) {
        const mznCopy = this.device.createTexture({
          label: 'pick mzn pre-post depth snapshot',
          size: { width: inputs.depth!.width, height: inputs.depth!.height },
          format: 'depth32float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        encoder.copyTextureToTexture(
          { texture: inputs.depth!.texture, aspect: 'depth-only' },
          { texture: mznCopy, aspect: 'depth-only' },
          { width: inputs.depth!.width, height: inputs.depth!.height }
        );
        this._framePickMznDepth = mznCopy;
      }

      // R4 Forward Post: MZN VisResolve (always, writes visId != 0) -> Terrain Post -> Static glTF Post.
      const r4Pass = hasR1Draws
        ? this._resumeSurface(encoder, inputs.depth!)
        : encoder.beginRenderPass(this._prepareVisResolvePass(inputs.depth!));
      work!.encodeSurface!(r4Pass, colorFormat, geometry, 'resolve');
      if (terrainPost) {
        this._terrainWork!.encodeSurface(r4Pass, colorFormat, geometry, 'post');
      }
      if (gltfPostPending) {
        work!.encodeSurface!(r4Pass, colorFormat, geometry, 'post');
        this._encodeStaticGltfPostDraws(r4Pass, inputs.draws, temporal);
      }
      r4Pass.end();
      this._framePostWroteDepth = !reuse || terrainPost || gltfPostPending;
      this._frameInputs.depthEncoded = true;
      return;
    }

    // Non-VisResolve surface path (Terrain / Globe / glTF / PBR / Fracture / non-VisResolve MZN).
    const r1Pass = encoder.beginRenderPass(this._pass);
    this.renderBundles.beginPass(this._bundlePass);
    try {
      if (terrainActive) {
        this._terrainWork!.encodeSurface(r1Pass, colorFormat, geometry, terrainPost ? 'main' : 'all');
      }
      work?.encodeSurface?.(r1Pass, colorFormat, geometry, filter ? 'main' : 'all');
      if (inputs.draws.length > 0) {
        recordForwardDraws(r1Pass);
      }
      r1Pass.end();
    } finally {
      this.renderBundles.endPass();
    }

    const needNonVisPost = (filter && !reuse) || terrainPost || gltfPostPending;
    if (needNonVisPost && inputs.depth !== undefined && this._sharedCurrentHzb?.pyramidView !== undefined) {
      const h1Pass = encoder.beginComputePass({ label: 'scene.sharedHzb.current' });
      this._sharedCurrentHzb.encodeBuild(h1Pass);
      h1Pass.end();
      this._frameH1Built = true;

      if (filter && !reuse) {
        work!.buildClusterRecovery!(
          encoder,
          inputs.depth,
          inputs.view!,
          this._sharedCurrentHzb.pyramidView,
          this._sharedCurrentHzb.plan?.mipLevelCount ?? 1
        );
      }
      if (terrainPost) {
        this._terrainWork!.encodePostCompute!(encoder, this._sharedCurrentHzb.pyramidView);
      }
      if (gltfPostPending) {
        work!.encodePrimitiveOcclusionPost!(
          encoder,
          this._occlusion!,
          inputs.view!,
          inputs.depth,
          this._sharedCurrentHzb.pyramidView
        );
      }
    }

    if ((filter || terrainPost || gltfPostPending) && inputs.depth !== undefined) {
      const r4Pass = this._resumeSurface(encoder, inputs.depth);
      if (filter || gltfPostPending) {
        work!.encodeSurface!(r4Pass, colorFormat, geometry, 'post');
      }
      if (terrainPost) {
        this._terrainWork!.encodeSurface(r4Pass, colorFormat, geometry, 'post');
      }
      if (gltfPostPending) {
        work!.encodeSurface!(r4Pass, colorFormat, geometry, 'post');
        this._encodeStaticGltfPostDraws(r4Pass, inputs.draws, temporal);
      }
      r4Pass.end();
      this._framePostWroteDepth = true;
    }
    this._frameInputs.depthEncoded = inputs.depth !== undefined;
  };

  private _prepareVisResolvePass(depth: SceneDepthSnapshot): GPURenderPassDescriptor {
    this._visResolvePass.colorAttachments = this._pass.colorAttachments;
    if (this._visResolveDepth === undefined) {
      this._visResolveDepth = {
        view: depth.view,
        depthLoadOp: 'load',
        depthStoreOp: 'store',
      };
    } else {
      this._visResolveDepth.view = depth.view;
    }
    this._visResolvePass.depthStencilAttachment = this._visResolveDepth;
    return this._visResolvePass;
  }

  private _resumeSurface(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): GPURenderPassEncoder {
    const colors = this._pass.colorAttachments as GPURenderPassColorAttachment[];
    for (let i = 0; i < colors.length; i++) {
      const view = colors[i]!.view;
      if (this._resumeColors[i]) {
        this._resumeColors[i]!.view = view;
      } else {
        this._resumeColors[i] = { view, loadOp: 'load', storeOp: 'store' };
      }
    }
    this._resumeColors.length = colors.length;
    if (this._resumeOpaque.depthStencilAttachment) {
      this._resumeOpaque.depthStencilAttachment.view = depth.view;
    } else {
      this._resumeOpaque.depthStencilAttachment = {
        view: depth.view,
        depthLoadOp: 'load',
        depthStoreOp: 'store',
      };
    }
    return encoder.beginRenderPass(this._resumeOpaque);
  }

  /**
   * @param owner Live Scene surface/depth consumer identity.
   * @returns The same cached borrowed depth until actual replacement or final release.
   * @throws Native allocation/view errors. Modification: Codex, 2026-10-29; add a sampled immutable borrowing identity without changing independent owner retirement.
   */
  prepareIndexedDepth(owner: object): SceneDepthSnapshot {
    this._requireDevice();
    if (this._indexedDepth === undefined) {
      this._createIndexedDepth();
    }
    this._indexedDepthOwners.add(owner);
    return this._indexedDepthSnapshot!;
  }
  /**
   * @param snapshot Candidate at actual asynchronous binding/publication preparation.
   * @returns True only for this live Backend's exact current depth identity; not a frame-loop parameter check.
   */
  isSceneDepthSnapshot(snapshot: unknown): snapshot is SceneDepthSnapshot {
    return (
      this._deviceValid &&
      !this._destroyed &&
      snapshot !== undefined &&
      snapshot === this._indexedDepthSnapshot
    );
  }
  /**
   * @param owner Surface that has actually retired its final draw.
   * @returns No value; only final release retires shared depth.
   */
  releaseIndexedDepth(owner: object): void {
    this._indexedDepthOwners.delete(owner);
    if (this._indexedDepthOwners.size === 0) {
      this._retireIndexedDepth();
    }
  }
  /**
   * @private Creation/resize already owns the resource transition; stable frames read only this retained attachment.
   */
  private _createIndexedDepth(): void {
    const snapshot = this._allocateIndexedDepth(this.width, this.height);
    this._indexedDepth = snapshot.texture;
    this._indexedDepthSnapshot = snapshot;
    this._indexedDepthAttachment = {
      view: snapshot.view,
      depthClearValue: 0,
      depthLoadOp: 'clear',
      depthStoreOp: 'store',
    };
  }
  /**
   * @private Prepare one complete sampled/readable native depth before publishing its attachment identity.
   * @param width Admitted physical extent.
   * @param height Admitted physical extent.
   * @returns One immutable depth generation.
   * @throws Actual allocation/view failure, with any new parent retired.
   */
  private _allocateIndexedDepth(width: number, height: number): SceneDepthSnapshot {
    const texture = this.createTextureResource({
      size: [width, height],
      format: 'depth32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    try {
      const view = this.createTextureView(texture);
      return Object.freeze({
        texture,
        view,
        format: 'depth32float',
        width,
        height,
        sampleCount: 1,
        attachmentGeneration: ++this._depthAttachmentGeneration,
        deviceGeneration: this._deviceGeneration,
      });
    } catch (error) {
      this.releaseTextureResource(texture);
      throw error;
    }
  }
  /**
   * @private Native retirement follows encoder settlement; owner requirements survive a physical resize.
   */
  private _retireIndexedDepth(): void {
    if (this._indexedDepth === undefined) {
      return;
    }
    this._occlusion?.releaseScreen();
    this._sharedHistoryHzb?.releaseScreen();
    this._sharedCurrentHzb?.releaseScreen();
    this._sharedHzbHistoryValid = false;
    this._sharedHzbHistoryDepth = undefined;
    this._depthObserver?.releaseGpu();
    this.releaseTextureResource(this._indexedDepth);
    this._indexedDepth = undefined;
    this._indexedDepthSnapshot = undefined;
    this._indexedDepthAttachment = undefined;
    delete this._pass.depthStencilAttachment;
  }

  /**
   * Validate an external resize before the runtime prepares its coupled Camera state.
   * @param width Drawing-buffer width in physical pixels.
   * @param height Drawing-buffer height in physical pixels.
   * @returns Nothing; an unsupported size leaves the old surface and Camera unchanged.
   * @throws RangeError when the requested surface exceeds the actual device limit.
   */
  validateResize(width: number, height: number): void {
    if (
      width > this.device.limits.maxTextureDimension2D ||
      height > this.device.limits.maxTextureDimension2D
    ) {
      throw new RangeError('Drawing buffer exceeds GPU texture limits');
    }
  }

  /**
   * @internal
   * @param width Admitted/prepared physical width.
   * @param height Admitted/prepared height. Apply synchronously after view preparation; no repeated limit validation.
   */
  applyResize(width: number, height: number): void {
    this.publishResize(this.prepareResize(width, height));
  }
  /** Prepare actual depth without changing current canvas or attachment; effect preparation may await against the returned identity.
   * @param width Already admitted physical width.
   * @param height Already admitted physical height.
   * @returns Sole pending replacement. Prior pending storage is retired; current storage remains intact.
   * @throws Actual native allocation/view error, preserving the previous current surface.
   */
  prepareResize(width: number, height: number): PreparedSurfaceResize {
    this._requireDevice();
    const depth = this._indexedDepth !== undefined ? this._allocateIndexedDepth(width, height) : undefined;
    this.discardResize(this._preparedResize);
    const prepared = Object.freeze({ width, height, depth });
    this._preparedResize = prepared;
    return prepared;
  }
  /** Publish only the actual pending replacement after all dependent resources are ready.
   * @param prepared Current real depth/surface token.
   * @returns No value; no native allocation occurs during publication.
   * @throws Error for an obsolete/retired owner token.
   */
  publishResize(prepared: PreparedSurfaceResize): void {
    this._requireDevice();
    if (prepared !== this._preparedResize) {
      throw new Error('Scene resize preparation was superseded.');
    }
    this._preparedResize = undefined;
    const next = prepared.depth;
    this._retireIndexedDepth();
    this._canvas.width = prepared.width;
    this._canvas.height = prepared.height;
    this._retirePresentationTexture();
    this._attachment = undefined;
    // Resize ends the previous presentation lease. Reuse the array only after dropping its old view;the next frame installs exactly one fresh color attachment.
    this._colorAttachments.length = 0;
    this._pass.colorAttachments = this._colorAttachments;
    if (next !== undefined) {
      this._indexedDepth = next.texture;
      this._occlusion?.releaseScreen();
      this._indexedDepthSnapshot = next;
      this._indexedDepthAttachment = {
        view: next.view,
        depthClearValue: 0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      };
    }
  }
  /**
   * @internal
   * @param prepared Sole pending token, if any.
   * @returns No value; stale cancellation cannot retire a newer replacement.
   */
  discardResize(prepared: PreparedSurfaceResize | undefined): void {
    if (prepared === undefined || prepared !== this._preparedResize) {
      return;
    }
    this._preparedResize = undefined;
    if (prepared.depth !== undefined) {
      this.releaseTextureResource(prepared.depth.texture);
    }
  }

  /** Release the presentation context and this owner's device after the frame loop stops.
   * Modification: Codex,2026-11-15;settle managed backing through the existing native buffer cleanup loops.
   * @returns No value; releases all actual native parents and deactivates the manager. */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this.renderBundles.clear();
    this._bundleHasTemporal = false;
    if (this._frameTransaction.active) {
      this.abortFrame();
    }
    this._effect = undefined;
    this._inspection = undefined;
    this._temporalGeometry = undefined;
    this._occlusion?.destroy();
    this._sharedHistoryHzb?.destroy();
    this._sharedHistoryHzb = undefined;
    this._sharedCurrentHzb?.destroy();
    this._sharedCurrentHzb = undefined;
    if (this._dummyHzbTexture !== undefined) {
      this.releaseTextureResource(this._dummyHzbTexture);
      this._dummyHzbTexture = undefined;
      this._dummyHzbView = undefined;
    }
    this._sharedHzbHistoryValid = false;
    this._sharedHzbHistoryDepth = undefined;
    this.discardResize(this._preparedResize);
    this._textureCommands.length = 0;
    this.abortNativeFrame();
    if (this._uniformFrameActive) {
      this.endUniformFrame(false);
    }
    for (const pages of this._uniformPages) {
      pages.destroy();
    }
    this._uniformPages.clear();
    this._retiringUniformPages.clear();
    for (const buffer of this._uniformBuffers) {
      this._destroyBuffer(buffer);
    }
    this._uniformBuffers.clear();
    for (const buffer of this._buffers) {
      this._destroyBuffer(buffer);
    }
    for (const buffer of this._retiringBuffers) {
      this._destroyBuffer(buffer);
    }
    this._buffers.clear();
    this._retiringBuffers.clear();
    // Backend destruction revokes the native device itself; no discarded encoder can be submitted later.
    for (const texture of this._textures) {
      texture.destroy();
    }
    for (const texture of this._retiringTextures) {
      texture.destroy();
    }
    this._textures.clear();
    this._retiringTextures.clear();
    this._textureFrameActive = false;
    this._samplers.clear();
    this._indexedDepthOwners.clear();
    this._indexedDepth = undefined;
    this._indexedDepthSnapshot = undefined;
    this._indexedDepthAttachment = undefined;
    delete this._pass.depthStencilAttachment;
    this.bindGroups.destroy();
    this.pipelineCompiler.destroy();
    this.shaderCompiler.destroy();
    this.invalidateDevice();
    this._destroyed = true;
    this._attachment = undefined;
    this._pass.colorAttachments = [];
    this._resumeColors.length = 0;
    delete this._resumeOpaque.depthStencilAttachment;
    this._context.unconfigure();
    this._retirePresentationTexture();
    this.device.destroy();
  }

  /**
   * @private A replaced/resized/unconfigured canvas no longer owns this one borrowed presentation texture. Native submitted commands retain their own execution lifetime;no queue-idle wait or unbounded resource history is required.
   */
  private _retirePresentationTexture(): void {
    this._presentationTexture?.destroy();
    this._presentationTexture = undefined;
  }

  /**
   * @private Native resource creation is an ownership boundary; ordinary draw performs no repeated device admission.
   */
  private _requireDevice(): void {
    if (this._destroyed || !this._deviceValid) {
      throw new Error('WebGPU backend device is inactive');
    }
  }

  /**
   * @private Both public buffer factories already proved the active device; record its native identity/capacity once.
   */
  private _createRegisteredBuffer(descriptor: GPUBufferDescriptor): GPUBuffer {
    const buffer = this.device.createBuffer(descriptor);
    this.resources.registerBuffer(buffer, descriptor.size, descriptor.usage);
    return buffer;
  }
  /**
   * @private Resource identity/bindings retire immediately, while the existing encoder transaction protects native buffer destruction.
   * Modification: Codex,2026-11-15;account the managed retiring subset even through the ordinary release API.
   * @param buffer Registered native parent released by its existing Backend owner.
   * @returns No value; physical destruction follows the existing active-encoder boundary.
   */
  private _retireBuffer(buffer: GPUBuffer): void {
    this.resources.retireResource(buffer);
    this._bufferManager?.notifyBackingRetired(buffer);
    if (this._textureFrameActive) {
      this._retiringBuffers.add(buffer);
    } else {
      this._destroyBuffer(buffer);
    }
  }

  /**
   * @private Centralize existing actual buffer destruction and its optional manager accounting.
   * @param buffer Native buffer from one existing Backend live/retiring/uniform cleanup path.
   * @returns No value; notify the manager only after native destroy, with no GPU completion wait.
   */
  private _destroyBuffer(buffer: GPUBuffer): void {
    buffer.destroy();
    this._bufferManager?.notifyBackingDestroyed(buffer);
  }
}
