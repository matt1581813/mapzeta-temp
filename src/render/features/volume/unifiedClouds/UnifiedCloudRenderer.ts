import { atmosphereQualities } from '../../../../shared/environment/AtmosphereParameters.js';
import type {
  CloudShellAtlasId,
  UnifiedCloudHighPack,
  UnifiedCloudSettings,
  UnifiedCloudTimingSnapshot,
} from '../../../../shared/volume/UnifiedClouds.js';
import {
  bakeAtmosphereLuts,
  bakeDetailCurlVolume64,
  bakeDetailVolume64,
  bakeLow3dNoise128,
  bakeProceduralHeroAtlas,
  createBakePipelineTasks,
  createHeroBakePipelineTasks,
  uploadStbnStorageBuffer,
  uploadVolume3D,
} from './core/CloudAssetBaker.js';
import { CloudVolumeCache } from './cache/CloudVolumeCache.js';
import { LowCloudVolumeCache } from './cache/LowCloudVolumeCache.js';
import {
  AP_DEPTH,
  AP_HEIGHT,
  AP_WIDTH,
  CloudFrameStatePacker,
  PHASE_LUT_BYTES,
  SKY_VIEW_HEIGHT,
  SKY_VIEW_WIDTH,
  UNIFORM_BYTES,
  buildCloudPhaseLutData,
  resolveStartupCompositeSpec,
  type PreparedFrameEncode,
  type UnifiedCloudAuditOptions,
  type UnifiedCloudAuditViewMode,
  type UnifiedCloudFrameCamera,
  type UnifiedCloudFrameLight,
} from './core/CloudFrameStatePacker.js';
import {
  COMPOSITE_MAT_BINDINGS,
  CloudPipelineLibrary,
  LIGHT_GRID_MAT_BINDINGS,
  MARCH_MAT_BINDINGS,
  PREPASS_MAT_BINDINGS,
  TEACHER_MAT_BINDINGS,
  type CloudPipelineVersion,
} from './core/CloudPipelineLibrary.js';
import {
  CloudTimestampProfiler,
  type CloudTimestampExtendedMetrics,
  type CloudTimestampSlot,
} from './core/CloudTimestampProfiler.js';
import type { CloudShellAtlasMeta } from './packCloudShellUniforms.js';
import type { Low3DDebugOptions } from './lowCloud/LowCloudContracts.js';
import { CloudRenderTargetPool } from './targets/CloudRenderTargetPool.js';
import {
  CloudWeatherTextureHelper,
  type UnifiedCloudWeatherSource,
} from './weather/CloudWeatherTextureHelper.js';
import {
  GlobalWeatherSystem,
  type GlobalSynopticCycloneConfig,
  type UnifiedCloudRegionOverlay,
} from './weather/GlobalWeatherSystem.js';

export type UnifiedCloudHighPackId = UnifiedCloudHighPack;

export interface UnifiedCloudHighPackAsset {
  readonly bitmap: ImageBitmap;
  readonly midTauMax: number;
  readonly highTauMax: number;
  readonly uvOffsetX: number;
  readonly uvOffsetY: number;
  readonly midSigmaM: number;
  readonly highSigmaM: number;
  readonly midGain: number;
  readonly highGain: number;
  readonly phaseG: number;
  readonly phaseG2: number;
  readonly phaseBlend: number;
  readonly msContrib: number;
  readonly msOcc: number;
  readonly msEcc: number;
  readonly shadowWeight: number;
  readonly albedoMid?: number;
}

export type {
  Low3DDebugOptions,
  UnifiedCloudWeatherSource,
  UnifiedCloudAuditOptions,
  UnifiedCloudAuditViewMode,
  UnifiedCloudFrameCamera,
  UnifiedCloudFrameLight,
  UnifiedCloudRegionOverlay,
  GlobalSynopticCycloneConfig,
};

export interface UnifiedCloudAssetBundle {
  /** Optional legacy 2D weather bitmap (unused on native GPU-baked V1 path). */
  readonly weather?: ImageBitmap;
  /** Optional legacy 2D turbulence bitmap (unused on native GPU-baked V1 path). */
  readonly turbulence?: ImageBitmap;
  /** Optional legacy 128^3 shape volume (unused on native GPU-baked V1 path). */
  readonly shape?: Uint8Array<ArrayBuffer>;
  /** Optional legacy 32^3 detail volume (unused on native GPU-baked V1 path). */
  readonly detail?: Uint8Array<ArrayBuffer>;
  /** Optional Nubis^3 128^3 RGBA8 Alligator/Curly-Alligator 3D up-rez noise (replaces ucDetailTex at 0 extra slots). */
  readonly nubisNoise?: Uint8Array<ArrayBuffer>;
  /** Optional legacy 64^3 curl volume (unused on native GPU-baked V1 path). */
  readonly curl?: Uint8Array<ArrayBuffer>;
  readonly stbn: Uint8Array<ArrayBuffer>;
  /** Optional M2 hero VDB 3D atlas (RG8 or RGBA8); defaults to 1x1x1 zero texture when omitted. */
  readonly vdbAtlas?: {
    readonly data: Uint8Array<ArrayBuffer>;
    readonly width: number;
    readonly height: number;
    readonly depth: number;
    readonly format?: 'rg8unorm' | 'rgba8unorm';
  };
  /** Physical 2048^2 torus-periodic high-altitude cloud packs keyed by WMO cloud system ID. */
  readonly highCloudPacks?: Partial<Record<UnifiedCloudHighPackId, UnifiedCloudHighPackAsset>>;
  /** Optional 2:1 equirectangular non-premultiplied RGBA8 global cloud state map (R=CL, G=CM, B=CH, A=convIndex). */
  readonly globalCloudMap?: UnifiedCloudWeatherSource;
  /** Optional Layer 1 hydrology/wind map matching `globalCloudMap` size (R=precipNorm, G=lwpNorm, B=windUNorm, A=windVNorm). */
  readonly globalWeatherLayer1?: UnifiedCloudWeatherSource;
  /** Optional 2:1 WGS84 equirectangular Earth surface basemap RGBA8 (RGB=Esri World_Imagery sRGB, A=ocean mask). */
  readonly earthBaseMap?: ImageBitmap;
}

/** Optional startup hints used to specialize the initial pipelines while warming generic variants asynchronously. */
export interface UnifiedCloudCreateOptions {
  readonly initialSettings?: Partial<UnifiedCloudSettings>;
  readonly initialCameraHeightMetres?: number;
  /** Compile premultiplied Reverse-Z main-scene composite & FP32 over pipelines during initialization. */
  readonly enableSceneIntegration?: boolean;
  /** Select the rendering backend: `'v2'` 3D metric cache, `'low3d'` procedural plume field, or legacy `'v1'`. */
  readonly pipelineVersion?: CloudPipelineVersion | undefined;
}

/**
 * Isolated unified volumetric cloud & standard atmosphere renderer.
 * Runs exclusively inside a Scene Worker with a single GPUCommandEncoder and queue.submit per frame.
 */
export class UnifiedCloudRenderer {
  readonly timestampsSupported: boolean;
  readonly bottomRadiusMetres: number;
  readonly atmosphereHeightMetres: number;

  private readonly _textures = new Set<GPUTexture>();
  private readonly _buffers = new Set<GPUBuffer>();
  private readonly _querySets = new Set<GPUQuerySet>();
  private readonly _profiler: CloudTimestampProfiler;
  private readonly _targetPool: CloudRenderTargetPool;
  private readonly _frameState = new CloudFrameStatePacker();
  private readonly _globalWeather: GlobalWeatherSystem;
  private _pipelines!: CloudPipelineLibrary;
  private _weatherTextures!: CloudWeatherTextureHelper;
  private _volumeCache: CloudVolumeCache | undefined;
  private _low3dCache: LowCloudVolumeCache | undefined;
  private readonly _onTargetsRecreated = (): void => {
    this._frameState.invalidateHistory();
  };

  private _uniformBuffer!: GPUBuffer;
  private _phaseLutBuffer!: GPUBuffer;
  private _repeatSampler!: GPUSampler;
  private _clampSampler!: GPUSampler;
  private _equirectSampler!: GPUSampler;

  private _transmittanceTex!: GPUTexture;
  private _atmoSmallLutArrayTex!: GPUTexture;
  private _skyViewTex!: GPUTexture;
  private _aerialTex!: GPUTexture;
  private _defaultHighTex!: GPUTexture;
  private _shellCloudArrayTex!: GPUTexture;
  private _shellCloudArrayView!: GPUTextureView;
  private _earthBaseMapTex!: GPUTexture;
  private _earthBaseMapView!: GPUTextureView;
  private _boundShellMidTex: GPUTexture | undefined;
  private _boundShellHighTex: GPUTexture | undefined;

  private _sharedGroup!: GPUBindGroup;
  private _emptyGroup!: GPUBindGroup;
  private _atmoComputeMaterialGroup!: GPUBindGroup;
  private _atmoComputeOutGroup!: GPUBindGroup;
  private _baseMaterialEntries: GPUBindGroupEntry[] = [];
  private readonly _highPackTextures = new Map<CloudShellAtlasId, GPUTexture>();
  private readonly _highPackMeta = new Map<CloudShellAtlasId, CloudShellAtlasMeta>();
  private _marchMaterialGroup: GPUBindGroup | undefined;
  private _lightGridMaterialGroup: GPUBindGroup | undefined;
  private _teacherMaterialGroup: GPUBindGroup | undefined;
  private _compositeMaterialGroup: GPUBindGroup | undefined;
  private _compositePrepassMaterialGroup: GPUBindGroup | undefined;
  private _v2StbnBuffer: GPUBuffer | undefined;
  private _v2DetailCurlView: GPUTextureView | undefined;
  private _v2TransmittanceView: GPUTextureView | undefined;
  private _v2AtmoSmallLutView: GPUTextureView | undefined;
  private _v2AerialView: GPUTextureView | undefined;
  private _v2MarchMaterialGroups: [GPUBindGroup | undefined, GPUBindGroup | undefined] = [
    undefined,
    undefined,
  ];
  private _v2MarchStandalonePassGroup: GPUBindGroup | undefined;
  private _v2MarchSceneDepthView: GPUTextureView | undefined;
  private _v2MarchScenePassGroup: GPUBindGroup | undefined;
  private _low3dCurlView: GPUTextureView | undefined;
  private _low3dMarchMaterialGroup: GPUBindGroup | undefined;
  private _low3dDebug: Low3DDebugOptions = {};

  private _hasVdbAtlas = false;
  private _nubisAssetFlags = 0;
  private _destroyed = false;

  private readonly _hasHighPackCb = (id: CloudShellAtlasId): boolean => this._highPackTextures.has(id);
  private readonly _getHighPackMetaCb = (id: CloudShellAtlasId): CloudShellAtlasMeta | undefined =>
    this._highPackMeta.get(id);
  private readonly _ensureTeacherPipelineCb = (): GPURenderPipeline | undefined =>
    this._pipelines.ensureTeacherPipeline();
  private readonly _resolveCompositePipelineCb = (
    wantAnyShell: boolean,
    cameraHeightMetres: number,
    midAltMetres: number | undefined,
    highAltMetres: number | undefined,
    isTeacher: boolean
  ) =>
    this._pipelines.resolveCompositePipeline(
      wantAnyShell,
      cameraHeightMetres,
      midAltMetres,
      highAltMetres,
      isTeacher
    );
  private readonly _hasLocalPannusNearCb = (rawLonRad: number, obsLatRad: number): boolean =>
    this._globalWeather.hasLocalPannusNear(rawLonRad, obsLatRad);
  private readonly _packSynopticUniformsCb = (
    dst: Float32Array,
    offset: number,
    timestampMs: number,
    lonOffsetRad: number,
    globalEnabled: boolean
  ): void => {
    this._globalWeather.packSynopticUniforms(dst, offset, timestampMs, lonOffsetRad, globalEnabled);
  };

  private constructor(
    readonly device: GPUDevice,
    readonly presentationFormat: GPUTextureFormat
  ) {
    this._profiler = new CloudTimestampProfiler(device, {
      trackBuffer: (desc) => this._trackBuffer(desc),
      releaseBuffer: (buf) => this._releaseBuffer(buf),
      trackQuerySet: (qs) => {
        this._querySets.add(qs);
      },
      releaseQuerySet: (qs) => {
        if (qs && this._querySets.delete(qs)) {
          qs.destroy();
        }
      },
    });
    this._targetPool = new CloudRenderTargetPool(device, {
      trackTexture: (desc) => this._trackTexture(desc),
      releaseTexture: (tex) => this._releaseTexture(tex),
    });
    this.timestampsSupported = this._profiler.timestampsSupported;
    this.bottomRadiusMetres = this._frameState.bottomRadiusMetres;
    this.atmosphereHeightMetres = this._frameState.atmosphereHeightMetres;
    this._globalWeather = new GlobalWeatherSystem(device, this.bottomRadiusMetres, {
      trackTexture: (desc) => this._trackTexture(desc),
      releaseTexture: (tex) => this._releaseTexture(tex),
      clearMaterialPairGroups: () => this._clearMaterialPairGroups(),
      invalidateTemporalHistory: () => this._frameState.invalidateTemporalHistoryOnly(),
      resetRegionFadeProgress: () => this._frameState.resetRegionFadeProgress(),
    });
  }

  static async create(
    device: GPUDevice,
    presentationFormat: GPUTextureFormat,
    assets: UnifiedCloudAssetBundle | Promise<UnifiedCloudAssetBundle>,
    options?: UnifiedCloudCreateOptions
  ): Promise<UnifiedCloudRenderer> {
    const renderer = new UnifiedCloudRenderer(device, presentationFormat);
    try {
      await renderer._initialize(assets, options);
      return renderer;
    } catch (error) {
      renderer.destroy();
      throw error;
    }
  }

  /** Whether the specified stratified curved-shell atlas has already been uploaded to the GPU. */
  hasShellAtlas(id: CloudShellAtlasId): boolean {
    return this._highPackTextures.has(id);
  }

  /** Upload a 2048^2 curved-shell cloud atlas lazily and invalidate cached slot-pair bind groups. */
  registerShellAtlas(id: CloudShellAtlasId, pack: UnifiedCloudHighPackAsset): void {
    this.registerHighCloudPack(id, pack);
  }

  /** Whether the specified high-altitude cloud atlas pack has already been uploaded to the GPU. */
  hasHighCloudPack(id: UnifiedCloudHighPackId): boolean {
    return this._highPackTextures.has(id);
  }

  /** Whether the 2:1 global equirectangular satellite cloud map has already been uploaded to the GPU. */
  hasGlobalCloudMap(): boolean {
    return this._globalWeather.hasGlobalCloudMap;
  }

  /** Whether Layer 1 global hydrology/wind state (precip, LWP, windU, windV) is currently resident. */
  hasGlobalWeatherLayer1(): boolean {
    return this._globalWeather.hasGlobalWeatherLayer1;
  }

  /** Whether a high-resolution nested weather region overlay is currently resident in slices 2/3. */
  hasGlobalWeatherRegion(): boolean {
    return this._globalWeather.hasGlobalWeatherRegion;
  }

  /** Configure or clear a planetary spherical synoptic cyclone/typhoon integrated across all three cloud layers. */
  setGlobalSynopticCyclone(config: GlobalSynopticCycloneConfig | undefined): void {
    this._globalWeather.setSynopticCyclone(config);
    this._frameState.invalidateLightGrid();
    this._volumeCache?.invalidateAll();
  }

  /** Read back the active planetary synoptic cyclone/typhoon configuration, if any. */
  getGlobalSynopticCyclone(): GlobalSynopticCycloneConfig | undefined {
    return this._globalWeather.getSynopticCyclone();
  }

  /**
   * Mount or release a high-resolution nested regional weather overlay in slices 2/3 of `ucGlobalCloudTex`
   * without adding shader texture bindings. Existing global slices (0/1) move GPU-to-GPU across all mip levels.
   * Passing `undefined` compacts the backing array back to 2 layers immediately to free VRAM.
   */
  setGlobalWeatherRegion(region: UnifiedCloudRegionOverlay | undefined): void {
    this._globalWeather.setGlobalWeatherRegion(region);
    this._volumeCache?.invalidateAll();
  }

  /** Upload or hot-swap a 2:1 equirectangular non-premultiplied RGBA8 global weather state pair (Layer 0 + optional Layer 1). */
  registerGlobalCloudMap(layer0: UnifiedCloudWeatherSource, layer1?: UnifiedCloudWeatherSource): void {
    this._globalWeather.registerGlobalCloudMap(layer0, layer1);
    this._volumeCache?.invalidateAll();
  }

  /** Upload or hot-swap a 2:1 WGS84 equirectangular Earth surface basemap (RGB=sRGB imagery, A=ocean mask). */
  registerEarthBaseMap(bitmap: ImageBitmap): void {
    if (this._destroyed || bitmap.width <= 1 || bitmap.height <= 1) {
      return;
    }
    if (this._earthBaseMapTex) {
      this._releaseTexture(this._earthBaseMapTex);
    }
    const tex = this._weatherTextures.uploadBitmap2D(bitmap, 'ucEarthBaseMap');
    this._weatherTextures.generateMipmaps([tex], this._equirectSampler);
    this._earthBaseMapTex = tex;
    this._earthBaseMapView = tex.createView();
    this._targetPool.setEarthBaseMapView(this._earthBaseMapView);
    this._frameState.invalidateHistory();
  }

  /** Upload a 2048^2 high-altitude cloud pack lazily, generate its mip chain, and bind it without stalling startup. */
  registerHighCloudPack(id: UnifiedCloudHighPackId, pack: UnifiedCloudHighPackAsset): void {
    if (this._destroyed || pack.bitmap.width <= 1 || pack.bitmap.height <= 1) {
      return;
    }
    const tex = this._setHighCloudPackTexture(id, pack);
    this._weatherTextures.generateMipmaps([tex]);
    this._ensureShellCloudArrayCapacity(tex.width, tex.height);
    this._boundShellMidTex = undefined;
    this._boundShellHighTex = undefined;
    this._volumeCache?.invalidateLightOnly();
  }

  /** Whether full Stage-2 real-time pipelines (ground shadows + orbital + mid/high sky-shells) are warm. */
  get isFullRealtimeReady(): boolean {
    return this._pipelines.isFullRealtimeReady;
  }

  /** Wait until Stage-2 full real-time pipelines (ground shadows + orbital + primary sky-shell) finish warming. */
  async waitFullRealtimeReady(): Promise<void> {
    if (this._destroyed) {
      return;
    }
    await this._pipelines.waitFullRealtimeReady();
  }

  /** Wait for any in-flight background pipeline variant required by `settings` and `cameraHeightMetres`. */
  async ensureVariantsReady(settings: UnifiedCloudSettings, cameraHeightMetres: number): Promise<void> {
    if (this._destroyed) {
      return;
    }
    await this._pipelines.ensureVariantsReady(settings, cameraHeightMetres, this._hasVdbAtlas);
  }

  get latestTiming(): UnifiedCloudTimingSnapshot {
    return this._profiler.latestTiming;
  }

  /** Extended GPU metrics (`cacheUpdateMs`, `minNonZeroDeltaUs`). */
  get latestExtendedTiming(): CloudTimestampExtendedMetrics {
    return this._profiler.latestExtendedMetrics;
  }

  /** Enable or disable optional GPU pass timestamp queries on main-scene {@link encodeSceneClouds} frames. */
  setSceneTimingEnabled(enabled: boolean): void {
    this._profiler.setSceneTimingEnabled(enabled);
  }

  /** Completed full-resolution Monte Carlo SPP across all 4x4 progressive tiles. */
  get teacherSampleCount(): number {
    return Math.floor(this._frameState.teacherSamples / 16);
  }

  /** Number of currently tracked live GPU allocations (must reach 0 after destroy). */
  liveResourceCount(): number {
    return this._textures.size + this._buffers.size + this._querySets.size;
  }

  addTimingListener(listener: (snap: UnifiedCloudTimingSnapshot) => void): () => void {
    return this._profiler.addTimingListener(listener);
  }

  /** Active cloud pipeline version (`'v2'` 3D authoritative field or `'v1'` rollback path). */
  get pipelineVersion(): CloudPipelineVersion {
    return this._pipelines.pipelineVersion;
  }

  invalidateHistory(): void {
    this._frameState.invalidateHistory();
  }

  /** Configure zero-cost audit visualization mode and ground cloud shadow toggle. */
  setAuditOptions(options?: UnifiedCloudAuditOptions): void {
    this._frameState.setAuditOptions(options);
  }

  /**
   * Configure `low3d` debug visualization (`0` full, `1` silhouette, `2` slice) and runtime detail strength
   * in `[0, 1]`. Takes effect on the next frame without re-baking; ignored by the `v1`/`v2` backends.
   */
  setLow3DDebugOptions(options?: Low3DDebugOptions): void {
    const detail = options?.detailStrength;
    const realismMode = options?.realismMode;
    const macroModel = options?.macroModel;
    this._low3dDebug = {
      ...(options?.debugMode !== undefined ? { debugMode: options.debugMode } : {}),
      ...(detail !== undefined && Number.isFinite(detail)
        ? { detailStrength: Math.min(1, Math.max(0, detail)) }
        : {}),
      ...(realismMode === 'physical' || realismMode === 'cinematic' ? { realismMode } : {}),
      ...(macroModel === 'plume' || macroModel === 'fluid' ? { macroModel } : {}),
    };
  }

  /** Latest exposure scale written into `uc.ozoneExtinction.w` for matching external scene integration passes. */
  get latestExposureScale(): number {
    return this._frameState.latestExposureScale;
  }

  /**
   * Encode unified cloud passes directly into the host scene's sole GPUCommandEncoder without submitting.
   * Callers must pair every invocation with {@link settleSceneFrame} once submission acceptance is known.
   */
  encodeSceneClouds(
    encoder: GPUCommandEncoder,
    targetView: GPUTextureView,
    sourceColorView: GPUTextureView,
    sceneDepthView: GPUTextureView,
    width: number,
    height: number,
    camera: UnifiedCloudFrameCamera,
    light: UnifiedCloudFrameLight,
    settings: UnifiedCloudSettings,
    colorScale: number,
    timestampMs: number
  ): void {
    if (this._destroyed || width < 1 || height < 1) {
      return;
    }
    if (
      (!this._pipelines.hasScenePrepass && this._pipelines.sceneCompositePipeline === undefined) ||
      this._pipelines.sceneOverPipeline === undefined
    ) {
      throw new Error('UnifiedCloudRenderer requires enableSceneIntegration: true for encodeSceneClouds.');
    }
    if (this._frameState.hasPendingCommit) {
      this._frameState.rollbackPendingFrame();
    }
    const cpuStart = performance.now();
    const prepared = this._prepareAndUploadUniforms(
      width,
      height,
      camera,
      light,
      settings,
      timestampMs,
      colorScale
    );
    const tsSlot = this._profiler.acquireSlot(true, prepared.atmoDirty);
    this._encodeCoreCloudPasses(
      encoder,
      prepared,
      camera,
      light,
      settings,
      timestampMs,
      sceneDepthView,
      tsSlot
    );

    if (
      this._pipelines.sceneCompositePipeline !== undefined &&
      (prepared.isTeacher || !this._pipelines.hasScenePrepass)
    ) {
      const hdrSceneView = this._targetPool.ensureSceneFallbackHdr(prepared.targets);
      const activeCompositeMaterialGroup = this._getCompositeMaterialGroup();
      const layerGroup = this._targetPool.getSceneCompositeBindGroup(
        prepared.targets,
        sceneDepthView,
        prepared.isTeacher ? prepared.writeTeacher : prepared.writeHist,
        prepared.isTeacher
      );
      const pass = encoder.beginRenderPass({
        label: 'Unified cloud scene layer',
        colorAttachments: [
          { view: hdrSceneView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
        ],
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 10,
                endOfPassWriteIndex: 11,
              },
            }
          : {}),
      });
      pass.setPipeline(this._pipelines.sceneCompositePipeline);
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, activeCompositeMaterialGroup);
      pass.setBindGroup(2, layerGroup);
      pass.draw(3);
      pass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 5;
      }

      const overPass = encoder.beginRenderPass({
        label: 'Unified cloud scene over',
        colorAttachments: [{ view: targetView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 12,
                endOfPassWriteIndex: 13,
              },
            }
          : {}),
      });
      overPass.setPipeline(this._pipelines.sceneOverPipeline);
      overPass.setBindGroup(0, this._emptyGroup);
      overPass.setBindGroup(1, this._emptyGroup);
      overPass.setBindGroup(2, this._targetPool.getSceneOverBindGroup(prepared.targets, sourceColorView));
      overPass.draw(3);
      overPass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 6;
      }
    } else {
      if (prepared.runSkyShell) {
        const activeCompositeMaterialGroup = this._getCompositeMaterialGroup();
        const shellLayerGroup = this._targetPool.getSceneCompositeBindGroup(
          prepared.targets,
          sceneDepthView,
          prepared.writeHist,
          false
        );
        const pass = encoder.beginRenderPass({
          label: 'Unified cloud scene sky-shells',
          colorAttachments: [
            {
              view: prepared.targets.skyShellBackView,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0, 0, 0, 1],
            },
            {
              view: prepared.targets.skyShellFrontView,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0, 0, 0, 1],
            },
          ],
          ...(tsSlot
            ? {
                timestampWrites: {
                  querySet: tsSlot.querySet,
                  beginningOfPassWriteIndex: 8,
                  endOfPassWriteIndex: 9,
                },
              }
            : {}),
        });
        const lunarActive = this._frameState.uniformData[99]! > 0.0;
        pass.setPipeline(this._pipelines.selectSceneSkyShellPipeline(prepared.nearSlabActive, lunarActive));
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, activeCompositeMaterialGroup);
        pass.setBindGroup(2, shellLayerGroup);
        pass.draw(3);
        pass.end();
        if (tsSlot) {
          tsSlot.mask |= 1 << 4;
        }
      }
      const prepassLayerGroup = this._targetPool.getSceneCompositePrepassBindGroup(
        prepared.targets,
        sceneDepthView,
        sourceColorView,
        prepared.writeHist
      );
      const fusedPipeline = this._pipelines.selectScenePrepassPipeline(
        camera.heightMetres,
        this._frameState.uniformData
      );
      const pass = encoder.beginRenderPass({
        label: 'Unified cloud scene layer+over',
        colorAttachments: [{ view: targetView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 10,
                endOfPassWriteIndex: 11,
              },
            }
          : {}),
      });
      pass.setPipeline(fusedPipeline);
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, this._getCompositePrepassMaterialGroup());
      pass.setBindGroup(2, prepassLayerGroup);
      pass.draw(3);
      pass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 5;
      }
    }
    if (tsSlot && tsSlot.mask !== 0) {
      this._profiler.encodeResolve(encoder, tsSlot);
      tsSlot.cpuEncodeMs = performance.now() - cpuStart;
      tsSlot.secondaryMoonSkipped = this._frameState.pendingSecondaryMoonSkipped;
      this._profiler.setPendingSceneSlot(tsSlot);
    } else {
      this._profiler.setPendingSceneSlot(undefined);
    }
  }

  /** Advance or revert pending temporal history, pose, and drift captured by {@link encodeSceneClouds}. */
  settleSceneFrame(accepted: boolean): void {
    const sceneTsSlot = this._profiler.takePendingSceneSlot();
    if (!this._frameState.hasPendingCommit) {
      return;
    }
    if (accepted) {
      this._commitFrame();
      if (sceneTsSlot && sceneTsSlot.mask !== 0) {
        this._profiler.scheduleReadback(
          sceneTsSlot,
          this._frameState.frameIndex,
          this._frameState.teacherSamples
        );
      }
    } else {
      this._frameState.rollbackPendingFrame();
    }
  }

  /** Encode and submit one complete real frame using a single GPUCommandEncoder. */
  renderFrame(
    presentationView: GPUTextureView,
    width: number,
    height: number,
    camera: UnifiedCloudFrameCamera,
    light: UnifiedCloudFrameLight,
    settings: UnifiedCloudSettings,
    timestampMs: number
  ): void {
    if (this._destroyed || width < 1 || height < 1) {
      return;
    }
    if (this._frameState.hasPendingCommit) {
      this._frameState.rollbackPendingFrame();
    }
    const cpuStart = performance.now();
    const prepared = this._prepareAndUploadUniforms(
      width,
      height,
      camera,
      light,
      settings,
      timestampMs,
      undefined
    );
    const {
      targets,
      isTeacher,
      runSkyShell,
      nearSlabActive,
      writeHist,
      writeTeacher,
      activeCompositePipeline,
    } = prepared;
    const secondaryMoonSkipped = this._frameState.pendingSecondaryMoonSkipped;

    const tsSlot = this._profiler.acquireSlot(false, prepared.atmoDirty);
    const enc = this.device.createCommandEncoder({ label: 'ucFrameEncoder' });
    this._encodeCoreCloudPasses(enc, prepared, camera, light, settings, timestampMs, undefined, tsSlot);

    const canRunFullPrepass =
      this._pipelines.compositePrepassPipeline !== undefined &&
      (!runSkyShell || this._pipelines.hasLabSkyShellPipeline);
    if (!isTeacher && runSkyShell && canRunFullPrepass) {
      const pass = enc.beginRenderPass({
        label: 'Unified cloud sky-shells',
        colorAttachments: [
          { view: targets.skyShellBackView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
          { view: targets.skyShellFrontView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
        ],
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 8,
                endOfPassWriteIndex: 9,
              },
            }
          : {}),
      });
      const activeCompositeMaterialGroup = this._getCompositeMaterialGroup();
      const lunarActive = this._frameState.uniformData[99]! > 0.0;
      pass.setPipeline(this._pipelines.selectLabSkyShellPipeline(nearSlabActive, lunarActive));
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, activeCompositeMaterialGroup);
      pass.setBindGroup(2, targets.compositeRealtimeGroups![writeHist]);
      pass.draw(3);
      pass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 4;
      }
    }
    {
      const pass = enc.beginRenderPass({
        label: 'Unified cloud HDR composite',
        colorAttachments: [
          { view: targets.hdrSceneView!, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
        ],
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 10,
                endOfPassWriteIndex: 11,
              },
            }
          : {}),
      });
      if (isTeacher && activeCompositePipeline) {
        this._targetPool.ensureTeacherTargets(targets);
        const activeCompositeMaterialGroup = this._getCompositeMaterialGroup();
        pass.setPipeline(activeCompositePipeline);
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, activeCompositeMaterialGroup);
        pass.setBindGroup(2, targets.compositeTeacherGroups![writeTeacher]);
      } else {
        const realtimePrepassPipe = canRunFullPrepass
          ? this._pipelines.compositePrepassPipeline!
          : (this._pipelines.compositePrepassFastPipeline ?? this._pipelines.compositePrepassPipeline!);
        pass.setPipeline(realtimePrepassPipe);
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, this._getCompositePrepassMaterialGroup());
        pass.setBindGroup(2, targets.compositePrepassRealtimeGroups![writeHist]);
      }
      pass.draw(3);
      pass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 5;
      }
    }

    const runBloom = !isTeacher && settings.quality !== 'low';
    if (runBloom) {
      const bloomLevels = 6;
      for (let lvl = 0; lvl < bloomLevels; lvl++) {
        const pass = enc.beginRenderPass({
          label: `Unified cloud bloom down ${lvl}`,
          colorAttachments: [
            { view: targets.bloomViews[lvl]!, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
          ],
          ...(tsSlot && lvl === 0
            ? { timestampWrites: { querySet: tsSlot.querySet, beginningOfPassWriteIndex: 12 } }
            : {}),
        });
        pass.setPipeline(
          lvl === 0 ? this._pipelines.bloomPrefilterPipeline! : this._pipelines.bloomDownPipeline!
        );
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, this._emptyGroup);
        pass.setBindGroup(2, targets.bloomDownGroups[lvl]!);
        pass.draw(3);
        pass.end();
      }
      for (let dstLvl = bloomLevels - 2; dstLvl >= 0; dstLvl--) {
        const step = 4 - dstLvl;
        const pass = enc.beginRenderPass({
          label: `Unified cloud bloom up ${dstLvl}`,
          colorAttachments: [{ view: targets.bloomViews[dstLvl]!, loadOp: 'load', storeOp: 'store' }],
        });
        pass.setPipeline(this._pipelines.bloomUpPipeline!);
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, this._emptyGroup);
        pass.setBindGroup(2, targets.bloomUpGroups[step]!);
        pass.draw(3);
        pass.end();
      }
    }

    {
      const pass = enc.beginRenderPass({
        label: 'Unified cloud present',
        colorAttachments: [
          { view: presentationView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
        ],
        ...(tsSlot
          ? {
              timestampWrites: !runBloom
                ? {
                    querySet: tsSlot.querySet,
                    beginningOfPassWriteIndex: 12,
                    endOfPassWriteIndex: 13,
                  }
                : {
                    querySet: tsSlot.querySet,
                    endOfPassWriteIndex: 13,
                  },
            }
          : {}),
      });
      pass.setPipeline(this._pipelines.presentPipeline!);
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, this._emptyGroup);
      pass.setBindGroup(2, targets.presentGroup!);
      pass.draw(3);
      pass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 6;
      }
    }

    if (tsSlot && tsSlot.mask !== 0) {
      this._profiler.encodeResolve(enc, tsSlot);
    }

    this.device.queue.submit([enc.finish()]);
    const cpuEncodeMs = performance.now() - cpuStart;
    this._commitFrame();

    if (tsSlot && tsSlot.mask !== 0) {
      tsSlot.cpuEncodeMs = cpuEncodeMs;
      tsSlot.secondaryMoonSkipped = secondaryMoonSkipped;
      this._profiler.scheduleReadback(tsSlot, this._frameState.frameIndex, this._frameState.teacherSamples);
    } else if (!this.timestampsSupported) {
      this._profiler.recordUnsupportedFrame(
        this._frameState.frameIndex,
        cpuEncodeMs,
        this._frameState.teacherSamples,
        secondaryMoonSkipped
      );
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._frameState.dispose();
    this._globalWeather.destroy();
    this._volumeCache?.destroy();
    this._volumeCache = undefined;
    this._low3dCache?.destroy();
    this._low3dCache = undefined;
    this._low3dMarchMaterialGroup = undefined;
    this._low3dCurlView = undefined;
    this._v2MarchMaterialGroups = [undefined, undefined];
    this._v2MarchStandalonePassGroup = undefined;
    this._v2MarchScenePassGroup = undefined;
    this._v2MarchSceneDepthView = undefined;
    this._pipelines?.destroy();
    this._clearMaterialPairGroups();
    this._boundShellMidTex = undefined;
    this._boundShellHighTex = undefined;
    this._highPackTextures.clear();
    this._highPackMeta.clear();
    this._baseMaterialEntries = [];
    this._targetPool.destroy();
    this._profiler.destroy();
    for (const tex of [...this._textures]) {
      this._releaseTexture(tex);
    }
    for (const buf of [...this._buffers]) {
      this._releaseBuffer(buf);
    }
    for (const qs of [...this._querySets]) {
      qs.destroy();
      this._querySets.delete(qs);
    }
  }

  private _trackTexture(desc: GPUTextureDescriptor): GPUTexture {
    const tex = this.device.createTexture(desc);
    this._textures.add(tex);
    return tex;
  }

  private _releaseTexture(tex: GPUTexture | undefined): void {
    if (tex && this._textures.delete(tex)) {
      tex.destroy();
    }
  }

  private _trackBuffer(desc: GPUBufferDescriptor): GPUBuffer {
    const buf = this.device.createBuffer(desc);
    this._buffers.add(buf);
    return buf;
  }

  private _releaseBuffer(buf: GPUBuffer | undefined): void {
    if (buf && this._buffers.delete(buf)) {
      buf.destroy();
    }
  }

  private _commitFrame(): void {
    this._profiler.recordSubmitTimestamp();
    this._frameState.commitPendingFrame();
  }

  private async _initialize(
    assetsOrPromise: UnifiedCloudAssetBundle | Promise<UnifiedCloudAssetBundle>,
    options?: UnifiedCloudCreateOptions
  ): Promise<void> {
    const dev = this.device;
    const assetsPromise = Promise.resolve(assetsOrPromise);

    this._uniformBuffer = this._trackBuffer({
      label: 'UnifiedCloudUniforms',
      size: UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._phaseLutBuffer = this._trackBuffer({
      label: 'UnifiedCloudPhaseLut',
      size: PHASE_LUT_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    dev.queue.writeBuffer(this._phaseLutBuffer, 0, buildCloudPhaseLutData());

    this._repeatSampler = dev.createSampler({
      label: 'UnifiedCloudRepeatLinear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      addressModeW: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });
    this._clampSampler = dev.createSampler({
      label: 'UnifiedCloudClampLinear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });
    this._equirectSampler = dev.createSampler({
      label: 'UnifiedCloudEquirectMip',
      addressModeU: 'repeat',
      addressModeV: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });

    const stdQuality = atmosphereQualities.standard;
    this._transmittanceTex = this._trackTexture({
      label: 'ucAtmoTransmittance',
      size: [stdQuality.transmittance[0], stdQuality.transmittance[1]],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    const smallLutW = Math.max(stdQuality.multipleScattering[0], 32);
    const smallLutH = Math.max(stdQuality.multipleScattering[1], 32);
    this._atmoSmallLutArrayTex = this._trackTexture({
      label: 'ucAtmoSmallLutArray',
      size: [smallLutW, smallLutH, 2],
      format: 'rgba16float',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._skyViewTex = this._trackTexture({
      label: 'ucAtmoSkyView',
      size: [SKY_VIEW_WIDTH, SKY_VIEW_HEIGHT],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._aerialTex = this._trackTexture({
      label: 'ucAtmoAerialPerspective',
      size: [AP_WIDTH, AP_HEIGHT, AP_DEPTH],
      dimension: '3d',
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });

    const enableSceneIntegration = options?.enableSceneIntegration === true;
    const pipelineVersion: CloudPipelineVersion = options?.pipelineVersion ?? 'v1';
    const preferVdb = (options?.initialSettings?.vdbBlendWeight ?? 0.36) > 0.001;
    const startupCompSpec = resolveStartupCompositeSpec(
      options?.initialSettings,
      options?.initialCameraHeightMetres
    );

    this._pipelines = new CloudPipelineLibrary({
      device: dev,
      presentationFormat: this.presentationFormat,
      enableSceneIntegration,
      preferVdb,
      startupCompSpec,
      pipelineVersion,
      initialQuality: options?.initialSettings?.quality,
      initialCameraHeightMetres: options?.initialCameraHeightMetres,
    });
    this._targetPool.configure(enableSceneIntegration, this._pipelines.targetPoolLayouts);
    if (pipelineVersion === 'v2') {
      this._volumeCache = new CloudVolumeCache(dev, {
        trackTexture: (desc) => this._trackTexture(desc),
        releaseTexture: (tex) => this._releaseTexture(tex),
        trackBuffer: (desc) => this._trackBuffer(desc),
        releaseBuffer: (buf) => this._releaseBuffer(buf),
      });
      this._volumeCache.configure(this._pipelines.v2CacheLayouts);
    }

    this._weatherTextures = new CloudWeatherTextureHelper(dev, {
      trackTexture: (desc) => this._trackTexture(desc),
      mipLayout: this._pipelines.mipLayout,
      repeatSampler: this._repeatSampler,
      equirectSampler: this._equirectSampler,
    });
    this._globalWeather.configureSamplers(this._weatherTextures, this._clampSampler, this._equirectSampler);

    const tView = this._transmittanceTex.createView();
    const atmoSmallLutView = this._atmoSmallLutArrayTex.createView({ dimension: '2d-array' });
    const skyViewV = this._skyViewTex.createView();
    const aerialV = this._aerialTex.createView({ dimension: '3d' });
    if (pipelineVersion === 'low3d') {
      this._low3dCache = new LowCloudVolumeCache(dev, {
        trackTexture: (desc) => this._trackTexture(desc),
        releaseTexture: (tex) => this._releaseTexture(tex),
        trackBuffer: (desc) => this._trackBuffer(desc),
        releaseBuffer: (buf) => this._releaseBuffer(buf),
      });
      this._low3dCache.configure(this._pipelines.low3dCacheLayouts, {
        skyViewView: skyViewV,
        transmittanceView: tView,
        atmoSmallLutView,
      });
    }

    const atmoBakePromise = bakeAtmosphereLuts(
      dev,
      this._frameState.resolvedAtmo,
      this._transmittanceTex,
      this._atmoSmallLutArrayTex,
      () => this._destroyed
    );
    const bakePipelinesPromise = createBakePipelineTasks(
      dev,
      this._pipelines.vertexModule,
      this._pipelines.bloomVertexModule,
      this._pipelines.mipLayout,
      {
        needV1DetailBake: pipelineVersion === 'v1',
        needNativeBake: false,
        needLow3dNoiseBake: pipelineVersion === 'low3d',
        needHeroBake: false,
      }
    );

    const uploadAndMipPromise = Promise.all([assetsPromise, bakePipelinesPromise]).then(
      async ([assets, bake]) => {
        this._weatherTextures.setPipelines(bake.mipPipe, bake.stretchBlitPipe);
        if (this._destroyed) {
          return;
        }
        const trackTex = (desc: GPUTextureDescriptor) => this._trackTexture(desc);
        const trackBuf = (desc: GPUBufferDescriptor) => this._trackBuffer(desc);
        const localWeatherArrayTex = this._weatherTextures.uploadLocalWeatherArray(
          assets.weather!,
          assets.turbulence!,
          'ucLocalWeatherArray'
        );
        const shapeTex = uploadVolume3D(
          dev,
          trackTex,
          assets.shape!,
          128,
          128,
          128,
          'r8unorm',
          'ucShape',
          true
        );
        const hasNubisNoise =
          pipelineVersion === 'v1' &&
          assets.nubisNoise !== undefined &&
          assets.nubisNoise.byteLength === 128 * 128 * 128 * 4;
        const isNubis16 =
          assets.vdbAtlas !== undefined &&
          assets.vdbAtlas.width >= 384 &&
          assets.vdbAtlas.height >= 384 &&
          (assets.vdbAtlas.format ?? 'rgba8unorm') === 'rgba8unorm';
        this._nubisAssetFlags = (isNubis16 ? 1 : 0) | (hasNubisNoise ? 2 : 0);
        const detailTex = hasNubisNoise
          ? uploadVolume3D(
              dev,
              trackTex,
              assets.nubisNoise!,
              128,
              128,
              128,
              'rgba8unorm',
              'ucDetail',
              true
            )
          : pipelineVersion === 'low3d'
            ? bakeLow3dNoise128(dev, trackTex, bake)
            : pipelineVersion === 'v1'
            ? bakeDetailVolume64(
                dev,
                trackTex,
                this._repeatSampler,
                assets.detail!,
                bake.detailBakeLayout,
                bake.detailBakePipe!,
                bake.detailMipLayout,
                bake.detailMipPipe
              )
            : bakeDetailCurlVolume64(
                dev,
                trackTex,
                this._repeatSampler,
                assets.detail!,
                bake.detailBakeLayout,
                bake.detailCurlBakePipe!,
                bake.detailMipLayout,
                bake.detailMipPipe
              );
        const curlTex = uploadVolume3D(dev, trackTex, assets.curl!, 64, 64, 64, 'rgba8unorm', 'ucCurl', true);
        this._low3dCurlView = curlTex.createView({ dimension: '3d' });
        const stbnBuffer = uploadStbnStorageBuffer(dev, trackBuf, assets.stbn, 'ucStbnBuffer');
        this._v2StbnBuffer = stbnBuffer;
        this._v2DetailCurlView = detailTex.createView({ dimension: '3d' });
        this._v2TransmittanceView = tView;
        this._v2AtmoSmallLutView = atmoSmallLutView;
        this._v2AerialView = aerialV;
        const externalVdb =
          assets.vdbAtlas &&
          assets.vdbAtlas.width > 1 &&
          assets.vdbAtlas.height > 1 &&
          assets.vdbAtlas.depth > 1
            ? assets.vdbAtlas
            : undefined;
        this._hasVdbAtlas = pipelineVersion !== 'low3d';
        let vdbTex: GPUTexture;
        if (pipelineVersion === 'low3d') {
          // low3d never samples the hero VDB atlas; bind a 1x1x1 zero volume for the shared material catalog.
          vdbTex = uploadVolume3D(
            dev,
            trackTex,
            new Uint8Array(4) as Uint8Array<ArrayBuffer>,
            1,
            1,
            1,
            'rgba8unorm',
            'ucVdbAtlasUnused'
          );
        } else if (externalVdb) {
          vdbTex = uploadVolume3D(
            dev,
            trackTex,
            externalVdb.data,
            externalVdb.width,
            externalVdb.height,
            externalVdb.depth,
            externalVdb.format ?? 'rgba8unorm',
            'ucVdbAtlas'
          );
        } else {
          const heroBake = await createHeroBakePipelineTasks(dev);
          if (this._destroyed) {
            return;
          }
          vdbTex = bakeProceduralHeroAtlas(
            dev,
            trackTex,
            this._repeatSampler,
            this._clampSampler,
            shapeTex,
            curlTex,
            heroBake.heroBakeDensityLayout,
            heroBake.heroBakeDensityPipe,
            heroBake.heroBakeAoLayout,
            heroBake.heroBakeAoPipe
          );
        }

        const mipTargets: GPUTexture[] = [];
        let maxShellW = 1;
        let maxShellH = 1;
        if (assets.highCloudPacks) {
          const ids: readonly UnifiedCloudHighPackId[] = [
            'synoptic',
            'altocumulusRadiatus',
            'altocumulusFrontal',
            'altocumulusUndulatus',
            'cirrostratusFibratus',
            'cirrusVertebratus',
          ];
          for (const id of ids) {
            const pack = assets.highCloudPacks[id];
            if (pack && pack.bitmap.width > 1 && pack.bitmap.height > 1) {
              const packTex = this._setHighCloudPackTexture(id, pack);
              mipTargets.push(packTex);
              maxShellW = Math.max(maxShellW, packTex.width);
              maxShellH = Math.max(maxShellH, packTex.height);
            }
          }
        }
        const defaultHighTex =
          this._highPackTextures.get('synoptic') ??
          this._highPackTextures.values().next().value ??
          this._weatherTextures.uploadRaw2D(
            new Uint8Array(4) as Uint8Array<ArrayBuffer>,
            1,
            1,
            'ucHighCloudFallback'
          );
        this._defaultHighTex = defaultHighTex;
        maxShellW = Math.max(maxShellW, defaultHighTex.width);
        maxShellH = Math.max(maxShellH, defaultHighTex.height);

        if (mipTargets.length > 0) {
          this._weatherTextures.generateMipmaps(mipTargets);
        }
        this._shellCloudArrayTex = this._weatherTextures.createShellCloudArray(
          maxShellW,
          maxShellH,
          'ucShellCloudArray'
        );
        this._shellCloudArrayView = this._shellCloudArrayTex.createView({ dimension: '2d-array' });
        this._boundShellMidTex = undefined;
        this._boundShellHighTex = undefined;

        this._globalWeather.initializeFromAssets(assets.globalCloudMap, assets.globalWeatherLayer1);
        if (assets.earthBaseMap && assets.earthBaseMap.width > 1 && assets.earthBaseMap.height > 1) {
          this._earthBaseMapTex = this._weatherTextures.uploadBitmap2D(assets.earthBaseMap, 'ucEarthBaseMap');
          this._weatherTextures.generateMipmaps([this._earthBaseMapTex], this._equirectSampler);
        } else {
          this._earthBaseMapTex = this._weatherTextures.uploadRaw2D(
            new Uint8Array(4) as Uint8Array<ArrayBuffer>,
            1,
            1,
            'ucEarthBaseMapFallback'
          );
        }
        this._earthBaseMapView = this._earthBaseMapTex.createView();
        this._targetPool.setEarthBaseMapView(this._earthBaseMapView);

        this._baseMaterialEntries = [
          { binding: 0, resource: localWeatherArrayTex.createView({ dimension: '2d-array' }) },
          { binding: 2, resource: shapeTex.createView({ dimension: '3d' }) },
          { binding: 3, resource: detailTex.createView({ dimension: '3d' }) },
          { binding: 4, resource: curlTex.createView({ dimension: '3d' }) },
          { binding: 5, resource: { buffer: stbnBuffer } },
          { binding: 6, resource: vdbTex.createView({ dimension: '3d' }) },
          { binding: 7, resource: tView },
          { binding: 8, resource: atmoSmallLutView },
          { binding: 10, resource: skyViewV },
          { binding: 11, resource: aerialV },
        ];
        this._clearMaterialPairGroups();
      }
    );

    await Promise.all([
      this._pipelines.compileInitialPipelines(preferVdb),
      atmoBakePromise,
      uploadAndMipPromise,
    ]);
    if (this._destroyed) {
      return;
    }

    this._sharedGroup = dev.createBindGroup({
      layout: this._pipelines.sharedLayout,
      entries: [
        { binding: 0, resource: { buffer: this._uniformBuffer } },
        { binding: 1, resource: this._repeatSampler },
        { binding: 2, resource: this._clampSampler },
        { binding: 3, resource: { buffer: this._phaseLutBuffer } },
      ],
    });
    this._emptyGroup = dev.createBindGroup({ layout: this._pipelines.emptyGroupLayout, entries: [] });
    this._atmoComputeMaterialGroup = dev.createBindGroup({
      layout: this._pipelines.atmoComputeMatLayout,
      entries: [
        { binding: 7, resource: tView },
        { binding: 8, resource: atmoSmallLutView },
      ],
    });
    this._atmoComputeOutGroup = dev.createBindGroup({
      layout: this._pipelines.atmoComputeOutLayout,
      entries: [
        { binding: 0, resource: skyViewV },
        { binding: 1, resource: aerialV },
      ],
    });

    this._profiler.initialize();
  }

  private _prepareAndUploadUniforms(
    width: number,
    height: number,
    camera: UnifiedCloudFrameCamera,
    light: UnifiedCloudFrameLight,
    settings: UnifiedCloudSettings,
    timestampMs: number,
    overrideExposureScale: number | undefined
  ): PreparedFrameEncode {
    const historyScale: 0.5 | 0.75 | 1 =
      this._pipelines.pipelineVersion !== 'v1'
        ? settings.quality === 'low'
          ? 0.5
          : settings.quality === 'medium'
            ? 0.75
            : 1
        : 1;
    const targets = this._targetPool.ensureTargets(
      width,
      height,
      settings.quality,
      this._onTargetsRecreated,
      { historyScale }
    );
    const prepared = this._frameState.prepareFrame({
      targets,
      width,
      height,
      camera,
      light,
      settings,
      timestampMs,
      overrideExposureScale,
      hasVdbAtlas: this._hasVdbAtlas,
      nubisAssetFlags: this._nubisAssetFlags,
      hasGlobalCloudMap: this._globalWeather.hasGlobalCloudMap,
      hasGlobalWeatherLayer1: this._globalWeather.hasGlobalWeatherLayer1,
      hasActiveCyclone: this._globalWeather.hasActiveCyclone,
      globalRegionBounds: this._globalWeather.globalRegionBounds,
      globalRegionMeta: this._globalWeather.globalRegionMeta,
      regionMaxAltMetres: this._globalWeather.regionMaxAltMetres,
      sceneIntegration: this._pipelines.sceneIntegration,
      hasHighPack: this._hasHighPackCb,
      getHighPackMeta: this._getHighPackMetaCb,
      ensureTeacherPipeline: this._ensureTeacherPipelineCb,
      resolveCompositePipeline: this._resolveCompositePipelineCb,
      hasLocalPannusNear: this._hasLocalPannusNearCb,
      packSynopticUniforms: this._packSynopticUniformsCb,
    });
    this.device.queue.writeBuffer(this._uniformBuffer, 0, this._frameState.uniformData);
    return prepared;
  }

  private _encodeCoreCloudPasses(
    enc: GPUCommandEncoder,
    prepared: PreparedFrameEncode,
    camera: UnifiedCloudFrameCamera,
    light: UnifiedCloudFrameLight,
    settings: UnifiedCloudSettings,
    timestampMs: number,
    sceneDepthView: GPUTextureView | undefined,
    tsSlot: CloudTimestampSlot | undefined
  ): void {
    const {
      targets,
      atmoDirty,
      lowActive,
      teacherPipeline,
      midAtlasId,
      highAtlasId,
      writeHist,
      writeTeacher,
    } = prepared;

    this._ensureShellCloudArraySynced(enc, midAtlasId, highAtlasId);

    if (atmoDirty) {
      const pass = enc.beginComputePass({
        label: 'Standard atmosphere view',
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 0,
                endOfPassWriteIndex: 1,
              },
            }
          : {}),
      });
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, this._atmoComputeMaterialGroup);
      pass.setBindGroup(2, this._atmoComputeOutGroup);
      pass.setPipeline(this._pipelines.skyViewPipeline);
      pass.dispatchWorkgroups(Math.ceil(SKY_VIEW_WIDTH / 8), Math.ceil(SKY_VIEW_HEIGHT / 8));
      pass.setPipeline(this._pipelines.aerialPipeline);
      pass.dispatchWorkgroups(Math.ceil(AP_WIDTH / 8), Math.ceil(AP_HEIGHT / 8));
      pass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 0;
      }
    }

    if (lowActive && teacherPipeline) {
      this._targetPool.ensureTeacherTargets(targets);
      const pass = enc.beginRenderPass({
        label: 'Unified cloud teacher (untimed)',
        colorAttachments: [
          {
            view: targets.teacherAccumView![writeTeacher],
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 0],
          },
        ],
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 6,
                endOfPassWriteIndex: 7,
              },
            }
          : {}),
      });
      pass.setPipeline(teacherPipeline);
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, this._getTeacherMaterialGroup());
      pass.setBindGroup(2, targets.teacherGroups![this._frameState.teacherIndex]);
      pass.draw(3);
      pass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 3;
      }
    } else if (lowActive) {
      if (
        this._pipelines.pipelineVersion === 'low3d' &&
        this._low3dCache !== undefined &&
        this._pipelines.low3dCachePipelines !== undefined
      ) {
        // Runs after the atmosphere view pass above so the sky-ambient reduction reads the fresh sky-view LUT.
        this._low3dCache.encodeUpdate({
          encoder: enc,
          sharedGroup: this._sharedGroup,
          pipelines: this._pipelines.low3dCachePipelines,
          camera,
          light,
          settings,
          timestampMs,
          bottomRadiusMetres: this.bottomRadiusMetres,
          hasSceneDepth: sceneDepthView !== undefined,
          debug: this._low3dDebug,
          tsSlot,
        });
        const pass = enc.beginRenderPass({
          label: 'Unified cloud low3d march',
          colorAttachments: [
            { view: targets.marchColorView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
            { view: targets.marchFrontView, loadOp: 'clear', storeOp: 'store', clearValue: [-1, 0, 0, 0] },
          ],
          ...(tsSlot
            ? {
                timestampWrites: {
                  querySet: tsSlot.querySet,
                  beginningOfPassWriteIndex: 2,
                  endOfPassWriteIndex: 3,
                },
              }
            : {}),
        });
        const marchPipeline = this._pipelines.selectLow3DMarchPipeline(this._frameState.uniformData);
        pass.setPipeline(marchPipeline);
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, this._getLow3DMarchMaterialGroup());
        pass.setBindGroup(2, this._getV2MarchPassGroup(sceneDepthView));
        pass.draw(3);
        pass.end();
        if (tsSlot) {
          tsSlot.mask |= 1 << 1;
          tsSlot.marchPipelineLabel = marchPipeline.label;
        }
      } else if (
        this._pipelines.pipelineVersion === 'v2' &&
        this._volumeCache !== undefined &&
        this._pipelines.v2CachePipelines !== undefined
      ) {
        this._volumeCache.ensureAllocated(settings.quality, () => {
          this._v2MarchMaterialGroups = [undefined, undefined];
        });
        this._volumeCache.updateAndEncode(
          enc,
          this._sharedGroup,
          this._getLightGridMaterialGroup(),
          this._pipelines.v2CachePipelines,
          camera,
          light,
          settings,
          this._frameState.uniformData,
          this.bottomRadiusMetres,
          sceneDepthView !== undefined,
          timestampMs,
          this._frameState.lowDriftMetres,
          tsSlot
        );
        {
          const pass = enc.beginRenderPass({
            label: 'Unified cloud v2 march',
            colorAttachments: [
              { view: targets.marchColorView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
              { view: targets.marchFrontView, loadOp: 'clear', storeOp: 'store', clearValue: [-1, 0, 0, 0] },
            ],
            ...(tsSlot
              ? {
                  timestampWrites: {
                    querySet: tsSlot.querySet,
                    beginningOfPassWriteIndex: 2,
                    endOfPassWriteIndex: 3,
                  },
                }
              : {}),
          });
          const marchPipeline = this._pipelines.selectV2MarchPipeline(this._frameState.uniformData);
          pass.setPipeline(marchPipeline);
          pass.setBindGroup(0, this._sharedGroup);
          pass.setBindGroup(1, this._getV2MarchMaterialGroup(this._volumeCache.activeGeneration));
          pass.setBindGroup(2, this._getV2MarchPassGroup(sceneDepthView));
          pass.draw(3);
          pass.end();
          if (tsSlot) {
            tsSlot.mask |= 1 << 1;
            tsSlot.marchPipelineLabel = marchPipeline.label;
          }
        }
      } else {
        {
          const pass = enc.beginRenderPass({
            label: 'Unified cloud march',
            colorAttachments: [
              { view: targets.marchColorView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
              { view: targets.marchFrontView, loadOp: 'clear', storeOp: 'store', clearValue: [-1, 0, 0, 0] },
            ],
            ...(tsSlot
              ? {
                  timestampWrites: {
                    querySet: tsSlot.querySet,
                    beginningOfPassWriteIndex: 2,
                    endOfPassWriteIndex: 3,
                  },
                }
              : {}),
          });
          const marchPipeline = this._pipelines.selectMarchPipeline(
            this._frameState.uniformData,
            this._hasVdbAtlas,
            prepared.localPannusPossible
          );
          pass.setPipeline(marchPipeline);
          pass.setBindGroup(0, this._sharedGroup);
          pass.setBindGroup(1, this._getMarchMaterialGroup());
          pass.draw(3);
          pass.end();
          if (tsSlot) {
            tsSlot.mask |= 1 << 1;
            tsSlot.marchPipelineLabel = marchPipeline.label;
          }
        }
      }
      {
        const pass = enc.beginRenderPass({
          label: 'Unified cloud resolve',
          colorAttachments: [
            {
              view: targets.histColorView[writeHist],
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0, 0, 0, 0],
            },
            {
              view: targets.histFrontView[writeHist],
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [-1, 0, 0, 0],
            },
            {
              view: targets.histMetaView[writeHist],
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0, 0, 0, 0],
            },
          ],
          ...(tsSlot
            ? {
                timestampWrites: {
                  querySet: tsSlot.querySet,
                  beginningOfPassWriteIndex: 4,
                  endOfPassWriteIndex: 5,
                },
              }
            : {}),
        });
        pass.setPipeline(this._pipelines.selectResolvePipeline(this._frameState.uniformData));
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, this._emptyGroup);
        pass.setBindGroup(2, targets.resolveGroups[this._frameState.histIndex]);
        pass.draw(3);
        pass.end();
        if (tsSlot) {
          tsSlot.mask |= 1 << 2;
        }
      }
    }
  }

  private _setHighCloudPackTexture(id: UnifiedCloudHighPackId, pack: UnifiedCloudHighPackAsset): GPUTexture {
    const prev = this._highPackTextures.get(id);
    if (prev) {
      this._releaseTexture(prev);
    }
    const tex = this._weatherTextures.uploadBitmap2D(pack.bitmap, `ucHighCloud_${id}`);
    this._highPackTextures.set(id, tex);
    this._highPackMeta.set(id, {
      midTauMax: pack.midTauMax,
      highTauMax: pack.highTauMax,
      uvOffsetX: pack.uvOffsetX,
      uvOffsetY: pack.uvOffsetY,
      midSigmaM: pack.midSigmaM,
      highSigmaM: pack.highSigmaM,
      midGain: pack.midGain,
      highGain: pack.highGain,
      phaseG: pack.phaseG,
      phaseG2: pack.phaseG2,
      phaseBlend: pack.phaseBlend,
      msContrib: pack.msContrib,
      msOcc: pack.msOcc,
      msEcc: pack.msEcc,
      shadowWeight: pack.shadowWeight,
      albedoMid: pack.albedoMid ?? 0.96,
    });
    return tex;
  }

  private _clearMaterialPairGroups(): void {
    this._marchMaterialGroup = undefined;
    this._lightGridMaterialGroup = undefined;
    this._teacherMaterialGroup = undefined;
    this._compositeMaterialGroup = undefined;
    this._compositePrepassMaterialGroup = undefined;
  }

  private _ensureShellCloudArrayCapacity(width: number, height: number): void {
    const targetW = Math.max(this._shellCloudArrayTex.width, width);
    const targetH = Math.max(this._shellCloudArrayTex.height, height);
    if (targetW === this._shellCloudArrayTex.width && targetH === this._shellCloudArrayTex.height) {
      return;
    }
    this._releaseTexture(this._shellCloudArrayTex);
    this._shellCloudArrayTex = this._weatherTextures.createShellCloudArray(
      targetW,
      targetH,
      'ucShellCloudArray'
    );
    this._shellCloudArrayView = this._shellCloudArrayTex.createView({ dimension: '2d-array' });
    this._boundShellMidTex = undefined;
    this._boundShellHighTex = undefined;
    this._clearMaterialPairGroups();
  }

  private _ensureShellCloudArraySynced(
    enc: GPUCommandEncoder,
    midAtlasId: CloudShellAtlasId | undefined,
    highAtlasId: CloudShellAtlasId | undefined
  ): void {
    const midTex = (midAtlasId ? this._highPackTextures.get(midAtlasId) : undefined) ?? this._defaultHighTex;
    const highTex =
      (highAtlasId ? this._highPackTextures.get(highAtlasId) : undefined) ?? this._defaultHighTex;
    if (midTex !== this._boundShellMidTex) {
      this._weatherTextures.syncShellCloudSlice(enc, this._shellCloudArrayTex, 0, midTex);
      this._boundShellMidTex = midTex;
    }
    if (highTex !== this._boundShellHighTex) {
      this._weatherTextures.syncShellCloudSlice(enc, this._shellCloudArrayTex, 1, highTex);
      this._boundShellHighTex = highTex;
    }
  }

  private _createPassMaterialGroup(
    layout: GPUBindGroupLayout,
    allowedBindings: ReadonlySet<number>
  ): GPUBindGroup {
    const entries: GPUBindGroupEntry[] = this._baseMaterialEntries.filter((e) =>
      allowedBindings.has(e.binding)
    );
    if (allowedBindings.has(12)) {
      entries.push({ binding: 12, resource: this._shellCloudArrayView });
    }
    if (allowedBindings.has(13)) {
      entries.push({ binding: 13, resource: this._globalWeather.globalCloudView });
    }
    return this.device.createBindGroup({ layout, entries });
  }

  private _getMarchMaterialGroup(): GPUBindGroup {
    this._marchMaterialGroup ??= this._createPassMaterialGroup(
      this._pipelines.marchMaterialLayout,
      MARCH_MAT_BINDINGS
    );
    return this._marchMaterialGroup;
  }

  private _getLightGridMaterialGroup(): GPUBindGroup {
    this._lightGridMaterialGroup ??= this._createPassMaterialGroup(
      this._pipelines.lightGridMaterialLayout,
      LIGHT_GRID_MAT_BINDINGS
    );
    return this._lightGridMaterialGroup;
  }

  private _getTeacherMaterialGroup(): GPUBindGroup {
    this._teacherMaterialGroup ??= this._createPassMaterialGroup(
      this._pipelines.teacherMaterialLayout,
      TEACHER_MAT_BINDINGS
    );
    return this._teacherMaterialGroup;
  }

  private _getCompositeMaterialGroup(): GPUBindGroup {
    this._compositeMaterialGroup ??= this._createPassMaterialGroup(
      this._pipelines.compositeMaterialLayout,
      COMPOSITE_MAT_BINDINGS
    );
    return this._compositeMaterialGroup;
  }

  private _getCompositePrepassMaterialGroup(): GPUBindGroup {
    this._compositePrepassMaterialGroup ??= this._createPassMaterialGroup(
      this._pipelines.compositePrepassMaterialLayout,
      PREPASS_MAT_BINDINGS
    );
    return this._compositePrepassMaterialGroup;
  }

  private _getV2MarchMaterialGroup(gen: 0 | 1): GPUBindGroup {
    let group = this._v2MarchMaterialGroups[gen];
    if (!group) {
      const views = this._volumeCache!.getGenerationViews(gen);
      group = this.device.createBindGroup({
        layout: this._pipelines.v2MarchMaterialLayout,
        entries: [
          { binding: 0, resource: { buffer: views.activeParamsBuf } },
          { binding: 1, resource: { buffer: views.brickOutBuf } },
          { binding: 2, resource: { buffer: this._v2StbnBuffer! } },
          { binding: 3, resource: views.nearMacroView },
          { binding: 4, resource: views.farMacroView },
          { binding: 5, resource: views.columnView },
          { binding: 6, resource: views.nearLightView },
          { binding: 7, resource: views.farLightView },
          { binding: 8, resource: this._v2DetailCurlView! },
          { binding: 9, resource: this._v2TransmittanceView! },
          { binding: 10, resource: this._v2AtmoSmallLutView! },
        ],
      });
      this._v2MarchMaterialGroups[gen] = group;
    }
    return group;
  }

  private _getLow3DMarchMaterialGroup(): GPUBindGroup {
    if (this._low3dMarchMaterialGroup) {
      return this._low3dMarchMaterialGroup;
    }
    const res = this._low3dCache!.marchResources;
    this._low3dMarchMaterialGroup = this.device.createBindGroup({
      label: 'ucLow3dMarchMaterialGroup',
      layout: this._pipelines.low3dMarchMaterialLayout,
      entries: [
        { binding: 0, resource: { buffer: res.paramsBuffer } },
        { binding: 1, resource: { buffer: res.brickBuffer } },
        { binding: 2, resource: { buffer: this._v2StbnBuffer! } },
        { binding: 3, resource: { buffer: res.skyAmbBuffer } },
        { binding: 4, resource: res.fieldView },
        { binding: 5, resource: res.lightView },
        { binding: 6, resource: this._v2DetailCurlView! },
        { binding: 7, resource: this._low3dCurlView! },
        { binding: 8, resource: this._v2TransmittanceView! },
        { binding: 9, resource: this._v2AtmoSmallLutView! },
      ],
    });
    return this._low3dMarchMaterialGroup;
  }

  private _getV2MarchPassGroup(sceneDepthView: GPUTextureView | undefined): GPUBindGroup {
    if (!this._pipelines.sceneIntegration) {
      this._v2MarchStandalonePassGroup ??= this.device.createBindGroup({
        layout: this._pipelines.v2MarchPassLayout,
        entries: [{ binding: 0, resource: this._v2AerialView! }],
      });
      return this._v2MarchStandalonePassGroup;
    }
    if (this._v2MarchScenePassGroup && this._v2MarchSceneDepthView === sceneDepthView) {
      return this._v2MarchScenePassGroup;
    }
    this._v2MarchSceneDepthView = sceneDepthView;
    this._v2MarchScenePassGroup = this.device.createBindGroup({
      layout: this._pipelines.v2MarchPassLayout,
      entries: [
        { binding: 0, resource: this._v2AerialView! },
        { binding: 1, resource: sceneDepthView! },
      ],
    });
    return this._v2MarchScenePassGroup;
  }
}
