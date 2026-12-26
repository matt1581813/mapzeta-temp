import { BoundingSphere, Cartesian3, Matrix4 } from '@cesium/core';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { NaniteSurfacePhase } from '../../../pipeline/contracts/SceneGeometryWork.js';
import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type { Camera } from '../../../scene/Camera.js';
import type { ScenePickResult } from '../../../../shared/data/ScenePick.js';
import type { DecodedFeatureBounds, FeatureDescriptor } from '../../../../shared/nanite/NativeStream.js';
import type {
  FeatureTransformProgramPatch,
  FeatureTransformProgramRuntimeSnapshot,
  NormalizedFeatureBoundsPolicy,
  NormalizedFeatureTransformProgramOptions,
} from '../../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type {
  NormalizedModelExplodeOptions,
  NormalizedModelFeatureStyleEntry,
  NormalizedModelStyleTarget,
} from '../../../../shared/protocol/ModelStyleProtocol.js';
import type { NaniteDrawSample } from '../../../../shared/protocol/SceneProtocol.js';
import type {
  NaniteGeometryDebugOptions,
  NaniteGeometryStreamDiagnostics,
  NaniteGeometryVisMode,
  NanitePbrModelDescriptor,
  NanitePbrTextureDiagnostics,
  NanitePbrTextureManifest,
  NaniteSvtControlOptions,
} from '../../../../shared/nanite/NanitePbrMaterial.js';
import type {
  MznManifest,
  MznMaterialManifestEntry,
  MznPrepackedPage,
  ParsedMznRoot,
} from '../../../../shared/nanite/MznFormat.js';
import type { CacheBinding } from '../../../resources/CacheByteClient.js';
import { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import type { OutlineGroupRegistry } from '../../model/OutlineGroupRegistry.js';
import type { PickDraws } from '../../picking/PickPass.js';
import type { TemporalGeometry } from '../../temporalReconstruction/TemporalGeometry.js';
import {
  NaniteCullPipeline,
  type NaniteCullViewInput,
  type NaniteExplodeCullParams,
} from './NaniteCullPipeline.js';
import { createExplodeCullScratch, populateExplodeCullParams } from './NaniteExplodeBounds.js';
import { NaniteFeatureStylePool } from './NaniteFeatureStylePool.js';
import { NaniteFeatureTransformPass } from './NaniteFeatureTransformPass.js';
import { NaniteFeedback, type NaniteFeedbackCallbacks } from './NaniteFeedback.js';
import { NaniteHzbPyramid } from './NaniteHzbPyramid.js';
import {
  NANITE_BINS_PER_BANK,
  NANITE_DEFAULT_MAX_BYTES,
  nativeModelBufferManagerOptions,
} from './NaniteLimits.js';
import { NanitePagePool, type ResidentPageHandle } from './NanitePagePool.js';
import { NaniteRasterPass } from './NaniteRasterPass.js';
import {
  NaniteSceneTable,
  type NaniteInstanceHandle,
  type NaniteResourceHandle,
  type NaniteSceneFlushTransaction,
} from './NaniteSceneTable.js';
import {
  NaniteStyleController,
  type PreparedNaniteDestructionMask,
  type StyleMutationOutcome,
  type StyleResidentPageInfo,
} from './NaniteStyleController.js';
import { NaniteVisibilityPass } from './NaniteVisibilityPass.js';
import { NaniteTextureBank, type NanitePbrMaterialHandle } from './textures/NaniteTextureBank.js';
import type { BuiltNanitePbrModel } from './textures/NanitePbrMeshBuilder.js';
import { MznPageStreamer, type MznMeshStreamHandle } from './streaming/MznPageStreamer.js';

const OPENING_PIXELS = 1;

export interface NaniteComponentMetadata {
  readonly geometry: number;
  readonly matrix: Matrix4;
  readonly doubleSided: boolean;
  readonly blend: boolean;
  readonly color: readonly [number, number, number, number];
}

export interface NaniteTrianglePick {
  readonly component: number;
  readonly page: number;
  readonly cluster: number;
  readonly triangle: number;
  readonly vertex: number;
}

export type ResolveNanitePick = (hit: NaniteTrianglePick) => Promise<ScenePickResult>;

export interface UnifiedMountPbrModelOptions {
  readonly modelId: number;
  readonly model: BuiltNanitePbrModel;
  readonly baseMatrix: Matrix4;
  readonly descriptor: NanitePbrModelDescriptor;
  readonly manifest?: NanitePbrTextureManifest;
  readonly cacheBinding?: CacheBinding;
  readonly visible: boolean;
}

export interface UnifiedMountMznModelOptions {
  readonly modelId: number;
  readonly assetId: string;
  readonly manifestUrl: string;
  readonly mznManifest: MznManifest;
  readonly parsedRoot: ParsedMznRoot;
  readonly rootPages: readonly MznPrepackedPage[];
  readonly baseMatrix: Matrix4;
  readonly descriptor: NanitePbrModelDescriptor;
  readonly manifest?: NanitePbrTextureManifest;
  readonly cacheBinding?: CacheBinding;
  readonly visible: boolean;
}

interface MountedMznModelContext {
  readonly modelId: number;
  readonly assetId: string;
  readonly manifestUrl: string;
  readonly featureDescriptor: FeatureDescriptor | undefined;
  readonly components: readonly NaniteComponentMetadata[];
}

export interface MountedNanitePbrModel {
  readonly modelId: number;
  readonly bounds: BoundingSphere;
  readonly hasGlass: boolean;
  readonly primitiveCount: number;
  readonly clusterCount: number;
  readonly triangleCount: number;
  setVisible(visible: boolean): void;
  destroy(): void;
}

interface InternalMountedPbrModel extends MountedNanitePbrModel {
  readonly resources: NaniteResourceHandle[];
  readonly instances: NaniteInstanceHandle[];
  readonly pages: ResidentPageHandle[];
  readonly materials: NanitePbrMaterialHandle[];
  readonly glassInstanceCount: number;
  destroyed: boolean;
}

/**
 * Scene-wide unified Nanite GPU runtime coordinating pooled 16 KiB compact cluster chunks,
 * flat SceneTable state, single-pass GPU LOD, 3-phase HZB occlusion, OIT glass, and picking.
 */
export class NaniteUnifiedRuntime {
  clusterOcclusionRevision = 0;
  interactiveClusterView = false;
  drawSample: NaniteDrawSample | undefined;

  private readonly _pbrModels = new Set<InternalMountedPbrModel>();
  private readonly _mznModels = new Map<number, MountedMznModelContext>();
  private readonly _instanceMeta = new Map<
    number,
    { readonly component: number; readonly resolve: ResolveNanitePick }
  >();
  private _slotPageIndex = new Int32Array(32_768).fill(-1);
  private _slotLocalCluster = new Uint16Array(32_768);

  private readonly _mznStreamer: MznPageStreamer;

  private _colorScale = 1;
  private _visibleGlassCount = 0;
  private _forceReselect = true;
  private _cutRebuiltThisFrame = false;
  private _pendingHistoryCommit = true;
  private _frameCommitHistory = false;
  private _hadSubmittedFrame = false;
  private _surfaceUniformWritten = false;
  private _hadGlassLastClassify = false;
  private _flushTx: NaniteSceneFlushTransaction | undefined;
  private _latestCullInput: NaniteCullViewInput | undefined;
  private readonly _cullInputPlanesScratch: { x: number; y: number; z: number; w: number }[] = Array.from(
    { length: 6 },
    () => ({ x: 0, y: 0, z: 0, w: 0 })
  );
  private readonly _cullInputCamPosScratch = { x: 0, y: 0, z: 0 };
  private readonly _cullInputCamFwdScratch = { x: 0, y: 0, z: -1 };
  private readonly _cullInputScratch: {
    cameraPositionWC: { x: number; y: number; z: number };
    forwardWC: { x: number; y: number; z: number };
    planes: { x: number; y: number; z: number; w: number }[];
    near: number;
    projectionY: number;
    physicalHeight: number;
    maximumPixelsPerEdge: number;
    hysteresis: number;
    orthographic: boolean;
    includeResidentDemand: boolean;
    commitHistory: boolean;
    currentRelativeViewProjection?: Matrix4;
    currentCameraWC?: Cartesian3;
  } = {
    cameraPositionWC: this._cullInputCamPosScratch,
    forwardWC: this._cullInputCamFwdScratch,
    planes: this._cullInputPlanesScratch,
    near: 0.1,
    projectionY: 1,
    physicalHeight: 1,
    maximumPixelsPerEdge: OPENING_PIXELS,
    hysteresis: 0,
    orthographic: false,
    includeResidentDemand: true,
    commitHistory: true,
  };
  private _spatialTransformRevision = 0;
  private _lastFineSelectionSpatialRev = -1;

  private _lastBaseViewRev = -1;
  private _lastBaseProjRev = -1;
  private _lastPhysicalHeight = 0;
  private _lastResidencyRev = -1;
  private _lastActiveRev = -1;
  private _lastCapRev = -1;
  private _lastBankRev = -1;
  private _lastStyleRev = -1;
  private _baseView: FrameView | undefined;
  private _rasterView: FrameView | undefined;

  private readonly _planes: { x: number; y: number; z: number; w: number }[] = Array.from(
    { length: 6 },
    () => ({ x: 0, y: 0, z: 0, w: 0 })
  );
  private readonly _camPos = { x: 0, y: 0, z: 0 };
  private readonly _camForward = { x: 0, y: 0, z: -1 };
  private _cullNear = 0.1;
  private _cullProjY = 1;
  private _cullOrtho = false;

  private _hasHzbHistory = false;
  private _hzbBuiltThisFrame = false;
  private readonly _hzbViewProjection = new Matrix4();
  private readonly _hzbViewMatrix = new Matrix4();
  private readonly _hzbEye = new Cartesian3();
  private readonly _pendingHzbViewProjection = new Matrix4();
  private readonly _pendingHzbViewMatrix = new Matrix4();
  private readonly _pendingHzbEye = new Cartesian3();

  private _drawStatsBacking: ManagedBufferBacking | undefined;
  private _drawStatsRequested = false;
  private _drawStatsEncoded = false;
  private _drawStatsMapping: Promise<void> | undefined;
  private _drawStatsDeferredRelease = false;

  private _closed = false;

  private readonly _feedbackCallbacks: NaniteFeedbackCallbacks = {
    onSummary: ({ visibleCount, overflowCount }) => {
      if (overflowCount > 0 && !this._closed) {
        this._cull.ensureVisibleCapacity(visibleCount + overflowCount);
        this._forceReselect = true;
        this._feedback.markDirty();
      }
    },
    onPageDemand: (instance, pageIndex, wanted, used, priority) => {
      this._mznStreamer.recordPageDemand(instance.instanceId, pageIndex, wanted, used, priority ?? 0);
    },
    onComplete: (submissionSerial) => {
      if (!this._closed) {
        this._mznStreamer.applyFeedback(submissionSerial);
      }
    },
  };

  private readonly _styles: NaniteStyleController;
  private _transformPass: NaniteFeatureTransformPass | undefined;
  private _transformPassPromise: Promise<NaniteFeatureTransformPass> | undefined;
  private _shatterSpawnBuffer: GPUBuffer | undefined;
  private _explodeOptions: NormalizedModelExplodeOptions | undefined;
  private _explodeOriginEcef: readonly [number, number, number] = [0, 0, 0];
  private _explodeUpEcef: readonly [number, number, number] = [0, 0, 1];
  private _explodeLayerScale = 180;
  private _dynamicTransformMotion = false;
  private _pendingDynamicMutation = false;
  private readonly _explodeCullScratch = createExplodeCullScratch();
  private _customProgramActive = false;
  private _customProgramPolicy: NormalizedFeatureBoundsPolicy | undefined;
  private _customProgramModelIds: readonly number[] | undefined;
  private _hzbTransformRevision = -1;
  private _hzbResidencyRevision = -1;
  private _hzbActiveInstanceRevision = -1;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    private readonly _pool: NanitePagePool,
    private readonly _scene: NaniteSceneTable,
    private readonly _stylePool: NaniteFeatureStylePool,
    private readonly _cull: NaniteCullPipeline,
    private readonly _raster: NaniteRasterPass,
    private readonly _vis: NaniteVisibilityPass,
    private readonly _textureBank: NaniteTextureBank,
    private readonly _hzb: NaniteHzbPyramid,
    private readonly _feedback: NaniteFeedback,
    private readonly _viewUniforms: ModelViewUniforms
  ) {
    this._styles = new NaniteStyleController(
      _stylePool,
      _pool,
      _scene,
      _resources,
      () => _backend.frameSubmissionSerial + 1,
      (outcome) => this._applyStyleMutationOutcome(outcome),
      () => this._ensureTransformPass()
    );
    const markReselectAndFeedback = () => {
      this._forceReselect = true;
      this._feedback.markDirty();
    };
    this._mznStreamer = new MznPageStreamer({
      resources: _resources,
      pool: _pool,
      scene: _scene,
      isClosed: () => this._closed,
      nextSubmissionSerial: () => _backend.frameSubmissionSerial + 1,
      recordPickSlots: (pageIndex, slots) => this._recordPickSlots(pageIndex, slots),
      clearPickSlots: (slots) => this._clearPickSlots(slots),
      markReselectAndFeedback,
    });
  }

  static async create(
    backend: WebGPUBackend,
    resources: ResourceClient,
    outlines?: OutlineGroupRegistry,
    options?: {
      readonly onRasterReady?: (prepareGlass: (targetFormat?: GPUTextureFormat) => Promise<void>) => void;
      readonly initialResolveVariant?: 0 | 1 | 2;
    }
  ): Promise<NaniteUnifiedRuntime> {
    if (backend.buffers === undefined) {
      backend.initializeBufferManager(nativeModelBufferManagerOptions);
    }
    const pool = await NanitePagePool.create(backend, {
      maxBytes: NANITE_DEFAULT_MAX_BYTES,
      coldEpochAge: 48,
      deferInstaller: true,
    });
    let scene: NaniteSceneTable | undefined;
    let stylePool: NaniteFeatureStylePool | undefined;
    let cull: NaniteCullPipeline | undefined;
    let raster: NaniteRasterPass | undefined;
    let textureBank: NaniteTextureBank | undefined;
    let vis: NaniteVisibilityPass | undefined;
    let hzb: NaniteHzbPyramid | undefined;
    let feedback: NaniteFeedback | undefined;
    let viewUniforms: ModelViewUniforms | undefined;
    try {
      scene = NaniteSceneTable.create(backend, { maxBanks: pool.geometry.maxBanks });
      stylePool = new NaniteFeatureStylePool(backend, outlines);
      feedback = NaniteFeedback.create(backend);
      const initSettled = await Promise.allSettled([
        NaniteCullPipeline.create(backend, { maxBanks: pool.geometry.maxBanks }).then((v) => {
          cull = v;
        }),
        NaniteRasterPass.create(backend, pool, { compileOpaqueFallback: false }).then((v) => {
          raster = v;
          options?.onRasterReady?.((targetFormat?: GPUTextureFormat) => v.prepareGlass(targetFormat));
        }),
        NaniteTextureBank.create(backend, resources).then(async (tb) => {
          textureBank = tb;
          vis = await NaniteVisibilityPass.create(backend, pool, tb, {
            deferPbrPipelines: true,
            ...(options?.initialResolveVariant === undefined
              ? {}
              : { initialResolveVariant: options.initialResolveVariant }),
          });
        }),
        NaniteHzbPyramid.create(backend, { halfResolution: true }).then((v) => {
          hzb = v;
        }),
        ModelViewUniforms.create(backend).then((v) => {
          viewUniforms = v;
        }),
      ]);
      const initErr = initSettled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (initErr !== undefined) {
        throw initErr.reason;
      }
      const runtime = new NaniteUnifiedRuntime(
        backend,
        resources,
        pool,
        scene,
        stylePool,
        cull!,
        raster!,
        vis!,
        textureBank!,
        hzb!,
        feedback,
        viewUniforms!
      );
      backend.prepareIndexedDepth(runtime);
      return runtime;
    } catch (error) {
      viewUniforms?.destroy();
      feedback?.destroy();
      hzb?.destroy();
      vis?.destroy();
      textureBank?.destroy();
      raster?.destroy();
      cull?.destroy();
      stylePool?.destroy();
      scene?.destroy();
      pool.destroy();
      throw error;
    }
  }

  readonly ownsClusterVisBuffer = true;

  get hasMountedTiles(): boolean {
    return this._pbrModels.size > 0;
  }

  get textureBank(): NaniteTextureBank {
    return this._textureBank;
  }

  inspectTextureDiagnostics(): NanitePbrTextureDiagnostics | undefined {
    return this._textureBank.hasMaterials ? this._textureBank.inspectDiagnostics() : undefined;
  }

  inspectGeometryStreamDiagnostics(): NaniteGeometryStreamDiagnostics | undefined {
    if (!this._mznStreamer.hasStreamingMeshes && this._pbrModels.size === 0) {
      return undefined;
    }
    const modeNames: readonly NaniteGeometryVisMode[] = ['lit', 'clusters', 'triangles', 'lod', 'pages'];
    const visMode = modeNames[this._vis.debugVisMode] ?? 'lit';
    return this._mznStreamer.inspectDiagnostics(visMode, this._vis.debugWireframe);
  }

  configureSvt(options: NaniteSvtControlOptions): void {
    if (!this._closed) {
      this._textureBank.configureSvt(options);
    }
  }

  configureGeometryDebug(options: NaniteGeometryDebugOptions): void {
    if (this._closed) {
      return;
    }
    let visModeCode: number | undefined;
    if (options.visMode !== undefined) {
      visModeCode =
        options.visMode === 'clusters'
          ? 1
          : options.visMode === 'triangles'
            ? 2
            : options.visMode === 'lod'
              ? 3
              : options.visMode === 'pages'
                ? 4
                : 0;
    }
    this._vis.setDebugOptions(visModeCode, options.wireframe);
    if (options.streamPaused !== undefined) {
      this._mznStreamer.setPaused(options.streamPaused);
    }
    if (options.evictDetailPages === true) {
      this._mznStreamer.evictAllDetailPages();
    }
    this._forceReselect = true;
    this._feedback.markDirty();
  }

  /**
   * Mount a clusterized PBR model directly into the unified Nanite page pool, scene table,
   * VisBuffer PBR resolve pass, and progressive streaming NaniteTextureBank.
   */
  async mountPbrModel(options: UnifiedMountPbrModelOptions): Promise<MountedNanitePbrModel> {
    if (this._closed) {
      throw new Error('NaniteUnifiedRuntime is destroyed.');
    }
    const manifestByName = new Map(
      (options.manifest?.materials ?? []).map((m) => [m.materialName, m] as const)
    );
    const matHandlesByIndex = new Map<number, NanitePbrMaterialHandle>();
    const registeredMaterials: NanitePbrMaterialHandle[] = [];
    const resources: NaniteResourceHandle[] = [];
    const instances: NaniteInstanceHandle[] = [];
    const pages: ResidentPageHandle[] = [];
    let glassInstanceCount = 0;

    try {
      // 1. Register all opaque PBR materials in parallel so resident tails download concurrently.
      const opaqueMaterialDefs = new Map<number, (typeof options.model.primitives)[number]['material']>();
      for (const prim of options.model.primitives) {
        if (!prim.material.translucent && !opaqueMaterialDefs.has(prim.materialIndex)) {
          opaqueMaterialDefs.set(prim.materialIndex, prim.material);
        }
      }
      const regEntries = Array.from(opaqueMaterialDefs.entries());
      const pbrPipelinePromise =
        regEntries.length > 0 ? this._vis.ensurePbrResolvePipelines() : Promise.resolve();
      const ntcPipelinePromise =
        options.descriptor.ntcMode === 'sample' ? this._vis.ensureNtcResolvePipelines() : Promise.resolve();
      const svtPoolFormat: 'bc7-bc5' | 'rgba8' =
        options.descriptor.ntcMode === 'decode' || options.descriptor.preferCompressedTextures === false
          ? 'rgba8'
          : 'bc7-bc5';
      const svtTailDim = options.descriptor.svtTailDimension;
      const svtPipelinePromise = options.descriptor.svtEnabled
        ? (async () => {
            const svt = await this._textureBank.ensureSvtBank(svtPoolFormat, svtTailDim);
            await Promise.all([
              svt.ensureFeedbackPipeline(),
              this._vis.ensureSvtResolvePipelines(svtPoolFormat, svtTailDim),
            ]);
          })()
        : Promise.resolve();
      if (options.descriptor.svtEnabled) {
        await this._textureBank.ensureSvtBank(svtPoolFormat, svtTailDim);
      }
      const [settled] = await Promise.all([
        Promise.allSettled(
          regEntries.map(async ([matIndex, matDef]) => {
            const mSpec = manifestByName.get(matDef.name);
            const handle = await this._textureBank.registerMaterial({
              name: matDef.name,
              baseColorFactor: mSpec?.baseColorFactor ?? matDef.baseColorFactor,
              roughnessFactor: mSpec?.roughnessFactor ?? matDef.roughnessFactor,
              metallicFactor: mSpec?.metallicFactor ?? matDef.metallicFactor,
              doubleSided: matDef.doubleSided,
              ...(mSpec?.albedo === undefined ? {} : { albedoMips: mSpec.albedo }),
              ...(mSpec?.arm === undefined ? {} : { armMips: mSpec.arm }),
              ...(mSpec?.normal === undefined ? {} : { normalMips: mSpec.normal }),
              ...((mSpec?.fallbackAlbedoUrl ?? matDef.albedoUri)
                ? { fallbackAlbedoUrl: mSpec?.fallbackAlbedoUrl ?? matDef.albedoUri! }
                : {}),
              ...((mSpec?.fallbackArmUrl ?? matDef.armUri)
                ? { fallbackArmUrl: mSpec?.fallbackArmUrl ?? matDef.armUri! }
                : {}),
              ...((mSpec?.fallbackNormalUrl ?? matDef.normalUri)
                ? { fallbackNormalUrl: mSpec?.fallbackNormalUrl ?? matDef.normalUri! }
                : {}),
              ...(mSpec?.ntcUrl === undefined ? {} : { ntcUrl: mSpec.ntcUrl }),
              ...(mSpec?.ntcByteLength === undefined ? {} : { ntcByteLength: mSpec.ntcByteLength }),
              ...(options.descriptor.ntcMode === undefined ? {} : { ntcMode: options.descriptor.ntcMode }),
              ...(options.descriptor.svtEnabled === undefined
                ? {}
                : { svtEnabled: options.descriptor.svtEnabled }),
              ...(options.descriptor.svtHeatmapOverlay === undefined
                ? {}
                : { svtHeatmapOverlay: options.descriptor.svtHeatmapOverlay }),
              ...(options.descriptor.svtTailDimension === undefined
                ? {}
                : { svtTailDimension: options.descriptor.svtTailDimension }),
              ...(mSpec?.svtTileUrlTemplate === undefined
                ? {}
                : { svtTileUrlTemplate: mSpec.svtTileUrlTemplate }),
              ...(mSpec?.svtImageTileUrlTemplate === undefined
                ? {}
                : { svtImageTileUrlTemplate: mSpec.svtImageTileUrlTemplate }),
              ...(mSpec?.svtNtcTileUrlTemplate === undefined
                ? {}
                : { svtNtcTileUrlTemplate: mSpec.svtNtcTileUrlTemplate }),
              ...(options.descriptor.preferCompressedTextures === undefined
                ? {}
                : { preferCompressed: options.descriptor.preferCompressedTextures }),
              ...(options.descriptor.streaming === undefined
                ? {}
                : { streaming: options.descriptor.streaming }),
              ...(options.descriptor.initialMaxDimension === undefined
                ? {}
                : { initialMaxDimension: options.descriptor.initialMaxDimension }),
              ...(options.descriptor.targetMaxDimension === undefined
                ? {}
                : { targetMaxDimension: options.descriptor.targetMaxDimension }),
              ...(options.descriptor.lodBias === undefined ? {} : { lodBias: options.descriptor.lodBias }),
              ...(options.cacheBinding === undefined ? {} : { cacheBinding: options.cacheBinding }),
            });
            return { matIndex, handle };
          })
        ),
        pbrPipelinePromise,
        ntcPipelinePromise,
        svtPipelinePromise,
      ]);
      let firstError: unknown;
      for (const item of settled) {
        if (item.status === 'fulfilled') {
          matHandlesByIndex.set(item.value.matIndex, item.value.handle);
          registeredMaterials.push(item.value.handle);
        } else if (firstError === undefined) {
          firstError = item.reason;
        }
      }
      if (firstError !== undefined) {
        throw firstError;
      }
      if (this._closed) {
        throw new Error('NaniteUnifiedRuntime destroyed while mounting PBR model.');
      }

      // 2. Install compact clusters into NanitePagePool + register in NaniteSceneTable.
      const pageOwner = { onPageEvicted() {} };
      const worldSpheres: BoundingSphere[] = [];
      let clusterCount = 0;
      let triangleCount = 0;

      for (let i = 0; i < options.model.primitives.length; i++) {
        const prim = options.model.primitives[i]!;
        const page = this._pool.installCompactPage(pageOwner, options.modelId * 1024 + i, prim.clusters);
        if (page === undefined) {
          throw new Error('NanitePagePool lacks capacity to install compact PBR primitive.');
        }
        pages.push(page);
        const res = this._scene.registerResource(prim.directory);
        resources.push(res);
        this._scene.setPageResidency(res, 0, page.clusterSlots);
        this._recordPickSlots(0, page.clusterSlots);

        const worldMatrix = Matrix4.multiply(options.baseMatrix, prim.worldMatrix, new Matrix4());
        const worldSphere = BoundingSphere.transform(prim.localBounds, worldMatrix, new BoundingSphere());
        worldSpheres.push(worldSphere);

        const matHandle = prim.material.translucent ? undefined : matHandlesByIndex.get(prim.materialIndex);
        if (matHandle !== undefined) {
          const sx = Math.hypot(worldMatrix[0]!, worldMatrix[1]!, worldMatrix[2]!);
          const sy = Math.hypot(worldMatrix[4]!, worldMatrix[5]!, worldMatrix[6]!);
          const sz = Math.hypot(worldMatrix[8]!, worldMatrix[9]!, worldMatrix[10]!);
          const worldScale = Math.max(sx, sy, sz, 1e-6);
          const invWorldMatrix = Matrix4.inverse(worldMatrix, new Matrix4());
          if (prim.spatialBounds.length > 0) {
            for (const sb of prim.spatialBounds) {
              const subWorldSphere = BoundingSphere.transform(sb.sphere, worldMatrix, new BoundingSphere());
              this._textureBank.attachMaterialBounds(matHandle, subWorldSphere, sb.texelFactor * worldScale, {
                worldMatrix,
                invWorldMatrix,
                aabbMin: sb.aabbMin,
                aabbMax: sb.aabbMax,
                worldScale,
              });
            }
          } else {
            this._textureBank.attachMaterialBounds(matHandle, worldSphere, prim.texelFactor * worldScale);
          }
        }

        const inst = this._scene.addInstance(res, {
          modelMatrix: worldMatrix,
          color: prim.material.baseColorFactor,
          cullMode: prim.material.doubleSided ? 2 : 0,
          blend: prim.material.translucent,
          visible: options.visible,
          yUp: true,
          ...(matHandle === undefined ? {} : { pbrMaterialSlot: matHandle.slot }),
        });
        instances.push(inst);
        if (prim.material.translucent) {
          glassInstanceCount++;
        }
        this._instanceMeta.set(inst.instanceId, {
          component: i,
          resolve: ({ component, page: hitPage, cluster, triangle, vertex }) =>
            Promise.resolve({
              kind: 'mztt',
              modelId: options.modelId,
              component,
              geometry: prim.materialIndex >= 0 ? prim.materialIndex : i,
              page: hitPage,
              cluster,
              triangle,
              clusterVertex: vertex,
            }),
        });
        clusterCount += prim.clusters.length;
        triangleCount += prim.triangleCount;
      }

      if (glassInstanceCount > 0) {
        this._visibleGlassCount += glassInstanceCount;
      }
      this._forceReselect = true;
      this._feedback.markDirty();

      const bounds =
        worldSpheres.length > 0
          ? BoundingSphere.fromBoundingSpheres(worldSpheres)
          : BoundingSphere.transform(options.model.localBounds, options.baseMatrix, new BoundingSphere());

      const runtime = this;
      const mounted: InternalMountedPbrModel = {
        modelId: options.modelId,
        bounds,
        hasGlass: glassInstanceCount > 0,
        primitiveCount: options.model.primitives.length,
        clusterCount,
        triangleCount,
        resources,
        instances,
        pages,
        materials: registeredMaterials,
        glassInstanceCount,
        destroyed: false,
        setVisible(visible: boolean): void {
          if (mounted.destroyed) {
            return;
          }
          for (const inst of mounted.instances) {
            runtime._scene.setInstanceVisible(inst, visible);
          }
          runtime._forceReselect = true;
          runtime._feedback.markDirty();
        },
        destroy(): void {
          if (mounted.destroyed) {
            return;
          }
          mounted.destroyed = true;
          runtime._pbrModels.delete(mounted);
          if (mounted.glassInstanceCount > 0) {
            runtime._visibleGlassCount = Math.max(0, runtime._visibleGlassCount - mounted.glassInstanceCount);
          }
          for (const inst of mounted.instances) {
            runtime._instanceMeta.delete(inst.instanceId);
            runtime._scene.removeInstance(inst);
          }
          for (const res of mounted.resources) {
            runtime._scene.unregisterResource(res);
          }
          for (const page of mounted.pages) {
            runtime._clearPickSlots(page.clusterSlots);
            runtime._pool.releasePage(page, true);
          }
          for (const mat of mounted.materials) {
            runtime._textureBank.releaseMaterial(mat);
          }
          runtime._forceReselect = true;
          runtime._feedback.markDirty();
        },
      };
      this._pbrModels.add(mounted);
      return mounted;
    } catch (error) {
      for (const inst of instances) {
        this._instanceMeta.delete(inst.instanceId);
        this._scene.removeInstance(inst);
      }
      for (const res of resources) {
        this._scene.unregisterResource(res);
      }
      for (const page of pages) {
        this._clearPickSlots(page.clusterSlots);
        this._pool.releasePage(page, true);
      }
      for (const mat of registeredMaterials) {
        this._textureBank.releaseMaterial(mat);
      }
      throw error;
    }
  }

  /**
   * Mount a unified `MZN v1` multi-level streaming model: registers zero-copy SI-meter `f32` `MZDR`
   * directories in `NaniteSceneTable`, installs Resource-Worker-prepacked `Page 0` roots in
   * `NanitePagePool`, binds 0..4 UV PBR/SVT/NTC materials, and delegates `Pages 1..P-1` streaming
   * to `MznPageStreamer` via Resource Worker OPFS + Range coalescing.
   */
  async mountMznModel(options: UnifiedMountMznModelOptions): Promise<MountedNanitePbrModel> {
    if (this._closed) {
      throw new Error('NaniteUnifiedRuntime is destroyed.');
    }
    const { mznManifest, parsedRoot, rootPages } = options;
    const rootPageByMesh = new Map<number, MznPrepackedPage>();
    for (const rp of rootPages) {
      rootPageByMesh.set(rp.meshIndex, rp);
    }

    const defaultMaterial: MznMaterialManifestEntry = {
      name: 'default',
      baseColorFactor: [1, 1, 1, 1],
      roughnessFactor: 1,
      metallicFactor: 0,
      alphaMode: 'OPAQUE',
      alphaCutoff: 0.5,
      doubleSided: false,
      texCoord: 0,
      albedoTexCoord: 0,
      armTexCoord: 0,
      normalTexCoord: 0,
    };
    const manifestByName = new Map(
      (options.manifest?.materials ?? []).map((m) => [m.materialName, m] as const)
    );
    const matHandlesByIndex = new Map<number, NanitePbrMaterialHandle>();
    const registeredMaterials: NanitePbrMaterialHandle[] = [];
    const resources: NaniteResourceHandle[] = [];
    const instances: NaniteInstanceHandle[] = [];
    const streamHandles: MznMeshStreamHandle[] = [];
    const uncommittedRootPages: ResidentPageHandle[] = [];
    let glassInstanceCount = 0;

    try {
      // 1. Register PBR/SVT/NTC materials ONLY when an explicit texture manifest is bound.
      // Untextured architectural BIM models leave `pbrMaterialSlot` unset and shade via the fast
      // architectural VisBuffer path (`naniteVisResolve.wgsl` + `naniteFeatureStyle.wgsl`, 0 texture VRAM).
      if (options.manifest !== undefined) {
        const opaqueMaterialDefs = new Map<number, MznMaterialManifestEntry>();
        for (const mesh of parsedRoot.meshes) {
          const matDef = mznManifest.materials[mesh.materialIndex] ?? defaultMaterial;
          if (matDef.alphaMode !== 'BLEND' && !mesh.blend && !opaqueMaterialDefs.has(mesh.materialIndex)) {
            opaqueMaterialDefs.set(mesh.materialIndex, matDef);
          }
        }
        for (const instRec of parsedRoot.instances) {
          if (instRec.materialOverride !== 0xffffffff) {
            const matDef = mznManifest.materials[instRec.materialOverride] ?? defaultMaterial;
            if (matDef.alphaMode !== 'BLEND' && !opaqueMaterialDefs.has(instRec.materialOverride)) {
              opaqueMaterialDefs.set(instRec.materialOverride, matDef);
            }
          }
        }

        const regEntries = Array.from(opaqueMaterialDefs.entries());
        const pbrPipelinePromise =
          regEntries.length > 0 ? this._vis.ensurePbrResolvePipelines() : Promise.resolve();
        const ntcPipelinePromise =
          options.descriptor.ntcMode === 'sample' ? this._vis.ensureNtcResolvePipelines() : Promise.resolve();
        const svtPoolFormat: 'bc7-bc5' | 'rgba8' =
          options.descriptor.ntcMode === 'decode' || options.descriptor.preferCompressedTextures === false
            ? 'rgba8'
            : 'bc7-bc5';
        const svtTailDim = options.descriptor.svtTailDimension;
        const svtPipelinePromise = options.descriptor.svtEnabled
          ? (async () => {
              const svt = await this._textureBank.ensureSvtBank(svtPoolFormat, svtTailDim);
              await Promise.all([
                svt.ensureFeedbackPipeline(),
                this._vis.ensureSvtResolvePipelines(svtPoolFormat, svtTailDim),
              ]);
            })()
          : Promise.resolve();
        if (options.descriptor.svtEnabled) {
          await this._textureBank.ensureSvtBank(svtPoolFormat, svtTailDim);
        }

        const [settled] = await Promise.all([
          Promise.allSettled(
            regEntries.map(async ([matIndex, matDef]) => {
              const mSpec = manifestByName.get(matDef.name);
              const handle = await this._textureBank.registerMaterial({
                name: matDef.name,
                baseColorFactor: mSpec?.baseColorFactor ?? matDef.baseColorFactor,
                roughnessFactor: mSpec?.roughnessFactor ?? matDef.roughnessFactor,
                metallicFactor: mSpec?.metallicFactor ?? matDef.metallicFactor,
                doubleSided: matDef.doubleSided,
                alphaMask: matDef.alphaMode === 'MASK',
                alphaCutoff: matDef.alphaCutoff,
                texCoord: matDef.texCoord,
                albedoTexCoord: matDef.albedoTexCoord,
                armTexCoord: matDef.armTexCoord,
                normalTexCoord: matDef.normalTexCoord,
                ...(mSpec?.albedo === undefined ? {} : { albedoMips: mSpec.albedo }),
                ...(mSpec?.arm === undefined ? {} : { armMips: mSpec.arm }),
                ...(mSpec?.normal === undefined ? {} : { normalMips: mSpec.normal }),
                ...(mSpec?.fallbackAlbedoUrl === undefined
                  ? {}
                  : { fallbackAlbedoUrl: mSpec.fallbackAlbedoUrl }),
                ...(mSpec?.fallbackArmUrl === undefined ? {} : { fallbackArmUrl: mSpec.fallbackArmUrl }),
                ...(mSpec?.fallbackNormalUrl === undefined
                  ? {}
                  : { fallbackNormalUrl: mSpec.fallbackNormalUrl }),
                ...(mSpec?.ntcUrl === undefined ? {} : { ntcUrl: mSpec.ntcUrl }),
                ...(mSpec?.ntcByteLength === undefined ? {} : { ntcByteLength: mSpec.ntcByteLength }),
                ...(options.descriptor.ntcMode === undefined ? {} : { ntcMode: options.descriptor.ntcMode }),
                ...(options.descriptor.svtEnabled === undefined
                  ? {}
                  : { svtEnabled: options.descriptor.svtEnabled }),
                ...(options.descriptor.svtHeatmapOverlay === undefined
                  ? {}
                  : { svtHeatmapOverlay: options.descriptor.svtHeatmapOverlay }),
                ...(options.descriptor.svtTailDimension === undefined
                  ? {}
                  : { svtTailDimension: options.descriptor.svtTailDimension }),
                ...(mSpec?.svtTileUrlTemplate === undefined
                  ? {}
                  : { svtTileUrlTemplate: mSpec.svtTileUrlTemplate }),
                ...(mSpec?.svtImageTileUrlTemplate === undefined
                  ? {}
                  : { svtImageTileUrlTemplate: mSpec.svtImageTileUrlTemplate }),
                ...(mSpec?.svtNtcTileUrlTemplate === undefined
                  ? {}
                  : { svtNtcTileUrlTemplate: mSpec.svtNtcTileUrlTemplate }),
                ...(options.descriptor.preferCompressedTextures === undefined
                  ? {}
                  : { preferCompressed: options.descriptor.preferCompressedTextures }),
                ...(options.descriptor.streaming === undefined
                  ? {}
                  : { streaming: options.descriptor.streaming }),
                ...(options.descriptor.initialMaxDimension === undefined
                  ? {}
                  : { initialMaxDimension: options.descriptor.initialMaxDimension }),
                ...(options.descriptor.targetMaxDimension === undefined
                  ? {}
                  : { targetMaxDimension: options.descriptor.targetMaxDimension }),
                ...(options.descriptor.lodBias === undefined ? {} : { lodBias: options.descriptor.lodBias }),
                ...(options.cacheBinding === undefined ? {} : { cacheBinding: options.cacheBinding }),
              });
              return { matIndex, handle };
            })
          ),
          pbrPipelinePromise,
          ntcPipelinePromise,
          svtPipelinePromise,
        ]);
        let firstError: unknown;
        for (const item of settled) {
          if (item.status === 'fulfilled') {
            matHandlesByIndex.set(item.value.matIndex, item.value.handle);
            registeredMaterials.push(item.value.handle);
          } else if (firstError === undefined) {
            firstError = item.reason;
          }
        }
        if (firstError !== undefined) {
          throw firstError;
        }
        if (this._closed) {
          throw new Error('NaniteUnifiedRuntime destroyed while mounting MZN model.');
        }
      }

      // Resolve optional MZFT v3 BIM feature sidecar descriptor.
      const featureDescriptor: FeatureDescriptor | undefined =
        mznManifest.featureSidecar !== undefined
          ? {
              token: crypto.randomUUID(),
              url: new URL(mznManifest.featureSidecar.uri, options.manifestUrl).href,
              total: mznManifest.featureSidecar.totalBytes,
              length: mznManifest.featureSidecar.directoryBytes,
            }
          : undefined;

      // 2. Pre-reserve SceneTable capacities once, then register each MZN mesh resource & install Page 0.
      let totalHierWords = 0;
      let totalResidencyWords = 0;
      for (let mi = 0; mi < parsedRoot.directories.length; mi++) {
        const d = parsedRoot.directories[mi]!;
        totalHierWords +=
          d.nodeCount * 64 + d.clusterCount * 7 + d.rootCount + d.groupCount * 2 + d.groupPageLinkCount;
        totalResidencyWords +=
          Math.ceil(d.localPageCount / 32) +
          Math.ceil(Math.max(1, d.groupCount) / 32) +
          d.partCount +
          Math.ceil(d.clusterCount / 32) +
          d.clusterCount;
      }
      this._scene.reserveMznCapacity(
        parsedRoot.meshes.length,
        totalHierWords,
        totalResidencyWords,
        parsedRoot.instances.length
      );

      const meshResources: NaniteResourceHandle[] = new Array(parsedRoot.meshes.length);
      const meshRootHandles: ResidentPageHandle[] = new Array(parsedRoot.meshes.length);
      const meshRootPageKeys: number[] = new Array(parsedRoot.meshes.length);
      const meshPageSlices: (readonly (typeof parsedRoot.pageDirectory)[number][])[] = new Array(
        parsedRoot.meshes.length
      );
      const meshRootTris: number[] = new Array(parsedRoot.meshes.length);
      const meshSourceTris: number[] = new Array(parsedRoot.meshes.length);
      const meshInstanceCounts = new Uint32Array(parsedRoot.meshes.length);
      for (const instRec of parsedRoot.instances) {
        meshInstanceCounts[instRec.meshIndex] = (meshInstanceCounts[instRec.meshIndex] ?? 0) + 1;
      }

      for (let mi = 0; mi < parsedRoot.meshes.length; mi++) {
        const mesh = parsedRoot.meshes[mi]!;
        const dir = parsedRoot.directories[mi]!;
        const rootPage = rootPageByMesh.get(mi);
        if (rootPage === undefined) {
          throw new Error(`Missing prepacked root Page 0 for MZN mesh ${mi}.`);
        }
        const matDef = mznManifest.materials[mesh.materialIndex] ?? defaultMaterial;
        const cullMode: 0 | 1 | 2 = mesh.doubleSided || matDef.doubleSided ? 2 : 0;
        const blend = mesh.blend || matDef.alphaMode === 'BLEND';

        const rootPageKey = this._mznStreamer.allocatePageKey();
        const rootHandle = this._pool.installPrepackedPage(
          this._mznStreamer.pageOwner,
          rootPageKey,
          rootPage,
          { cullMode, blend }
        );
        if (rootHandle === undefined) {
          throw new Error('NanitePagePool lacks capacity to install MZN root Page 0.');
        }
        uncommittedRootPages.push(rootHandle);

        const res = this._scene.registerMznResource(dir);
        resources.push(res);
        this._scene.setPageResidency(res, 0, rootHandle.clusterSlots);
        this._recordPickSlots(0, rootHandle.clusterSlots);

        meshResources[mi] = res;
        meshRootHandles[mi] = rootHandle;
        meshRootPageKeys[mi] = rootPageKey;
        meshPageSlices[mi] = parsedRoot.pageDirectory.slice(
          mesh.globalPageStart,
          mesh.globalPageStart + mesh.localPageCount
        );
        meshRootTris[mi] = rootPage.totalTriangles;
        meshSourceTris[mi] = Math.max(
          rootPage.totalTriangles,
          Math.round(
            (mznManifest.summary.sourceTriangles * mesh.totalClusters) /
              Math.max(1, mznManifest.summary.totalClusters)
          )
        );
      }

      // 3. Create Scene instances with full Float64 translation + 3x3 linear basis and attach texel cells.
      const cellsByMaterial = new Map<number, (typeof parsedRoot.texelCells)[number][]>();
      for (const cell of parsedRoot.texelCells) {
        const list = cellsByMaterial.get(cell.materialIndex) ?? [];
        list.push(cell);
        cellsByMaterial.set(cell.materialIndex, list);
      }
      const attachedTexelMaterials = new Set<number>();
      const meshStreamHandles = new Map<number, MznMeshStreamHandle>();
      const coalesceTargetBytes =
        options.descriptor.coalesceTargetBytes ?? mznManifest.streaming.pageBudgetBytes;

      const worldSpheres: BoundingSphere[] = [];
      const tileComponents: NaniteComponentMetadata[] = [];
      const styleComponents: {
        readonly component: number;
        readonly geometry: number;
        readonly modelMatrix: Matrix4;
        readonly baseBlend: boolean;
        readonly baseAlpha: number;
        readonly handle: NaniteInstanceHandle;
        readonly res: NaniteResourceHandle;
      }[] = [];

      for (let ii = 0; ii < parsedRoot.instances.length; ii++) {
        const instRec = parsedRoot.instances[ii]!;
        const mi = instRec.meshIndex;
        const mesh = parsedRoot.meshes[mi]!;
        const dir = parsedRoot.directories[mi]!;
        const res = meshResources[mi]!;
        const matIdx =
          instRec.materialOverride !== 0xffffffff ? instRec.materialOverride : mesh.materialIndex;
        const matDef = mznManifest.materials[matIdx] ?? defaultMaterial;
        const blend = mesh.blend || matDef.alphaMode === 'BLEND' || (instRec.flags & 4) !== 0;
        const cullMode: 0 | 1 | 2 =
          mesh.doubleSided || matDef.doubleSided || (instRec.flags & 2) !== 0 ? 2 : 0;

        const l = instRec.linearColMajor;
        const ox = mesh.origin[0];
        const oy = mesh.origin[1];
        const oz = mesh.origin[2];
        const tx = instRec.translation[0] + l[0] * ox + l[3] * oy + l[6] * oz;
        const ty = instRec.translation[1] + l[1] * ox + l[4] * oy + l[7] * oz;
        const tz = instRec.translation[2] + l[2] * ox + l[5] * oy + l[8] * oz;
        const instLocal = Matrix4.fromArray([
          l[0],
          l[1],
          l[2],
          0,
          l[3],
          l[4],
          l[5],
          0,
          l[6],
          l[7],
          l[8],
          0,
          tx,
          ty,
          tz,
          1,
        ]);
        const worldMatrix = Matrix4.multiply(options.baseMatrix, instLocal, new Matrix4());

        const cx = (mesh.aabbMin[0] + mesh.aabbMax[0]) * 0.5;
        const cy = (mesh.aabbMin[1] + mesh.aabbMax[1]) * 0.5;
        const cz = (mesh.aabbMin[2] + mesh.aabbMax[2]) * 0.5;
        const r = Math.max(
          1e-4,
          Math.hypot(mesh.aabbMax[0] - cx, mesh.aabbMax[1] - cy, mesh.aabbMax[2] - cz)
        );
        const worldSphere = BoundingSphere.transform(
          new BoundingSphere(new Cartesian3(cx, cy, cz), r),
          worldMatrix,
          new BoundingSphere()
        );
        worldSpheres.push(worldSphere);

        const matHandle = blend ? undefined : matHandlesByIndex.get(matIdx);
        if (matHandle !== undefined) {
          const sx = Math.hypot(worldMatrix[0]!, worldMatrix[1]!, worldMatrix[2]!);
          const sy = Math.hypot(worldMatrix[4]!, worldMatrix[5]!, worldMatrix[6]!);
          const sz = Math.hypot(worldMatrix[8]!, worldMatrix[9]!, worldMatrix[10]!);
          const worldScale = Math.max(sx, sy, sz, 1e-6);
          const invWorldMatrix = Matrix4.inverse(worldMatrix, new Matrix4());
          const cells = attachedTexelMaterials.has(matIdx) ? undefined : cellsByMaterial.get(matIdx);
          if (cells !== undefined && cells.length > 0) {
            attachedTexelMaterials.add(matIdx);
            for (const sb of cells) {
              const scx = (sb.aabbMin[0] + sb.aabbMax[0]) * 0.5;
              const scy = (sb.aabbMin[1] + sb.aabbMax[1]) * 0.5;
              const scz = (sb.aabbMin[2] + sb.aabbMax[2]) * 0.5;
              const sr = Math.max(
                1e-4,
                Math.hypot(sb.aabbMax[0] - scx, sb.aabbMax[1] - scy, sb.aabbMax[2] - scz)
              );
              const subWorldSphere = BoundingSphere.transform(
                new BoundingSphere(new Cartesian3(scx, scy, scz), sr),
                worldMatrix,
                new BoundingSphere()
              );
              this._textureBank.attachMaterialBounds(matHandle, subWorldSphere, sb.texelFactor * worldScale, {
                worldMatrix,
                invWorldMatrix,
                aabbMin: sb.aabbMin,
                aabbMax: sb.aabbMax,
                worldScale,
              });
            }
          } else {
            this._textureBank.attachMaterialBounds(
              matHandle,
              worldSphere,
              Math.max(r * 2, 1e-4) * worldScale
            );
          }
        }

        const inst = this._scene.addInstance(res, {
          modelMatrix: worldMatrix,
          color: matDef.baseColorFactor,
          cullMode,
          blend,
          visible: options.visible && (instRec.flags & 1) !== 0,
          yUp: mznManifest.coordinateSystem.upAxis === 'Y',
          ...(matHandle === undefined ? {} : { pbrMaterialSlot: matHandle.slot }),
        });
        instances.push(inst);
        if (blend) {
          glassInstanceCount++;
        }

        const existingStream = meshStreamHandles.get(mi);
        if (existingStream === undefined) {
          const streamHandle = this._mznStreamer.registerMesh({
            modelId: options.modelId,
            assetId: options.assetId,
            instanceId: inst.instanceId,
            meshIndex: mi,
            key: `mesh${mi}`,
            materialName: matDef.name,
            resource: res,
            pages: meshPageSlices[mi]!,
            rootPageKey: meshRootPageKeys[mi]!,
            rootHandle: meshRootHandles[mi]!,
            cullMode,
            blend,
            coalesceTargetBytes,
            sourceTriangles: meshSourceTris[mi]!,
            rootTriangles: meshRootTris[mi]!,
            levelCount: dir.levelCount,
            ...(featureDescriptor === undefined
              ? {}
              : {
                  needsBeforePublish: () => this._styles.needsFeatureBindingForGeometry(options.modelId, mi),
                  beforePublishPage: (localPageIndex, handle) =>
                    this._styles.bindPagesBeforePublish(options.modelId, [
                      {
                        isFine: true,
                        geometry: mi,
                        pageIndex: localPageIndex,
                        clusterSlots: handle.clusterSlots,
                        handle,
                      },
                    ]),
                  onPageInstalled: (localPageIndex, handle) => {
                    this._styles.onPageResident(
                      options.modelId,
                      true,
                      mi,
                      localPageIndex,
                      handle.clusterSlots,
                      handle
                    );
                  },
                  onPageEvicted: (localPageIndex, handle) => {
                    this._styles.onPageEvicted(options.modelId, true, mi, localPageIndex, handle);
                  },
                }),
          });
          meshStreamHandles.set(mi, streamHandle);
          streamHandles.push(streamHandle);
        } else {
          existingStream.attachInstance(inst.instanceId);
        }

        const compIdx = ii;
        tileComponents.push({
          geometry: mi,
          matrix: worldMatrix,
          doubleSided: cullMode === 2,
          blend,
          color: matDef.baseColorFactor,
        });
        styleComponents.push({
          component: compIdx,
          geometry: mi,
          modelMatrix: worldMatrix,
          baseBlend: blend,
          baseAlpha: matDef.baseColorFactor[3],
          handle: inst,
          res,
        });

        this._instanceMeta.set(inst.instanceId, {
          component: compIdx,
          resolve: async ({ component, page: hitPage, cluster, triangle, vertex }) => {
            const baseHit = {
              kind: 'mztt' as const,
              modelId: options.modelId,
              component,
              geometry: mi,
              triangle,
              ...(hitPage === 0xffffffff ? {} : { page: hitPage, cluster, clusterVertex: vertex }),
            };
            if (featureDescriptor === undefined) {
              return baseHit;
            }
            const resPick = await this._resources.requestNativeStream({
              action: 'pickFeature',
              ...featureDescriptor,
              component,
              geometry: mi,
              page: hitPage,
              cluster,
              triangle,
              vertex,
            }).promise;
            if (resPick.kind !== 'feature') {
              throw new Error('Missing MZN MZFT pick lookup result.');
            }
            return { ...baseHit, ...resPick.identity };
          },
        });
      }

      // All root pages whose meshes are owned by MznPageStreamer are now tracked cleanly.
      for (let mi = 0; mi < parsedRoot.meshes.length; mi++) {
        if (meshStreamHandles.has(mi)) {
          const idx = uncommittedRootPages.indexOf(meshRootHandles[mi]!);
          if (idx >= 0) {
            uncommittedRootPages.splice(idx, 1);
          }
        }
      }

      if (glassInstanceCount > 0 && options.visible) {
        this._visibleGlassCount += glassInstanceCount;
      }

      // 4. Register MZN model in NaniteStyleController (3-tier styles, X-ray outlines, GPU explode,
      //    MZFB v1 precomputed bounds + dynamic BVH refit, and destruction masks).
      let modelVisible = options.visible;
      let transformActive = false;
      let refitByGeom:
        | Map<
            number,
            { readonly childCount: number; readonly leafMetaWords: Uint32Array; readonly firstEdge: number }
          >
        | undefined;
      let refitEdgeWords: Uint32Array | undefined;
      let refitEdgeWidthBytes: 2 | 4 | undefined;

      const syncMznRefit = (active: boolean): void => {
        if (active) {
          const tp = this._transformPass;
          if (
            refitByGeom === undefined ||
            refitEdgeWords === undefined ||
            refitEdgeWidthBytes === undefined ||
            tp === undefined ||
            !tp.hasTile(options.modelId)
          ) {
            return;
          }
          tp.setTileRefitEdges(options.modelId, refitEdgeWords, refitEdgeWidthBytes);
          for (let mi = 0; mi < parsedRoot.meshes.length; mi++) {
            if (meshInstanceCounts[mi]! > 1) {
              continue;
            }
            const res = meshResources[mi]!;
            const refit = refitByGeom.get(mi);
            if (refit !== undefined && refit.childCount === res.nodeCount * 4) {
              const dynSlotBase = this._scene.allocateResourceDynNodeBounds(res);
              this._scene.activateResourceDynNodeBounds(res);
              const rootsInfo = this._scene.getResourceRootsInfo(res);
              tp.registerTileRefitResource(options.modelId, {
                resourceSlot: res.resourceSlot,
                dynSlotBase,
                nodeBaseWord: this._scene.getResourceNodeBase(res),
                leafMetaWords: refit.leafMetaWords,
                firstEdge: refit.firstEdge,
                mznDirectory: parsedRoot.directories[mi]!,
                rootsWordRel: rootsInfo.rootsWordRel,
                rootCount: rootsInfo.rootCount,
              });
            }
          }
          this._forceReselect = true;
          this._feedback.markDirty();
        } else {
          for (let mi = 0; mi < parsedRoot.meshes.length; mi++) {
            this._scene.deactivateResourceDynNodeBounds(meshResources[mi]!);
          }
        }
      };

      const applyMznPrecomputedBounds = (bounds: DecodedFeatureBounds): void => {
        if (bounds.geomMaxHalfWords !== undefined && bounds.geomMaxHalfWords.length >= 4) {
          const w = bounds.geomMaxHalfWords;
          const f = new Float32Array(w.buffer, w.byteOffset, w.length);
          for (let i = 0; i + 3 < w.length; i += 4) {
            const geom = w[i]!;
            const res = meshResources[geom];
            if (res !== undefined) {
              this._scene.setResourceExplodeGeomHalf(res, f[i + 1]!, f[i + 2]!, f[i + 3]!);
            }
          }
        }
        if (
          bounds.hasNodeBounds &&
          bounds.nodeGeoms !== undefined &&
          bounds.nodeQuantHeader !== undefined &&
          bounds.nodeCentroidWords !== undefined
        ) {
          const quantHeader = bounds.nodeQuantHeader;
          const allWords = bounds.nodeCentroidWords;
          for (let i = 0; i < bounds.nodeGeoms.length; i++) {
            const g = bounds.nodeGeoms[i]!;
            const res = meshResources[g.geometry];
            const start = g.startRecord * 3;
            const end = start + g.childCount * 3;
            if (res !== undefined && end <= allWords.length && g.childCount === res.nodeCount * 4) {
              this._scene.setResourceNodeCentroidBounds(res, quantHeader, allWords.subarray(start, end));
            }
          }
        }
        if (
          bounds.hasNodeRefit &&
          bounds.refitGeoms !== undefined &&
          bounds.refitLeafMetaWords !== undefined &&
          bounds.refitEdgeWords !== undefined &&
          bounds.refitEdgeWidthBytes !== undefined
        ) {
          const map = new Map<
            number,
            { readonly childCount: number; readonly leafMetaWords: Uint32Array; readonly firstEdge: number }
          >();
          const allMeta = bounds.refitLeafMetaWords;
          for (let i = 0; i < bounds.refitGeoms.length; i++) {
            const g = bounds.refitGeoms[i]!;
            const end = g.firstLeaf + g.leafCount;
            if (end <= allMeta.length) {
              map.set(g.geometry, {
                childCount: g.childCount,
                leafMetaWords: allMeta.subarray(g.firstLeaf, end),
                firstEdge: g.firstEdge,
              });
            }
          }
          refitByGeom = map;
          refitEdgeWords = bounds.refitEdgeWords;
          refitEdgeWidthBytes = bounds.refitEdgeWidthBytes;
        }
        if (transformActive) {
          syncMznRefit(true);
        }
        this._forceReselect = true;
        this._feedback.markDirty();
      };

      this._mznModels.set(options.modelId, {
        modelId: options.modelId,
        assetId: options.assetId,
        manifestUrl: options.manifestUrl,
        featureDescriptor,
        components: tileComponents,
      });

      this._styles.registerTile({
        modelId: options.modelId,
        featureDescriptor,
        components: styleComponents.map((c) => ({
          component: c.component,
          geometry: c.geometry,
          modelMatrix: c.modelMatrix,
          baseBlend: c.baseBlend,
          baseAlpha: c.baseAlpha,
          getActiveInstance: () => c.handle,
          getLocalBoundRadius: () => this._scene.getResourceLocalMaxRadius(c.res),
        })),
        isVisible: () => modelVisible,
        onPrecomputedBoundsReady: (bounds) => {
          if (!this._closed && !mounted.destroyed) {
            applyMznPrecomputedBounds(bounds);
          }
        },
        onTransformActivationChanged: (active, bounds) => {
          if (this._closed || mounted.destroyed) {
            return;
          }
          transformActive = active;
          if (active) {
            if (bounds !== undefined && refitByGeom === undefined && bounds.hasNodeRefit) {
              applyMznPrecomputedBounds(bounds);
            }
            syncMznRefit(true);
          } else {
            syncMznRefit(false);
          }
        },
        getResidentPagesForGeometry: (geom: number) => {
          const pagesOut: StyleResidentPageInfo[] = [];
          const rootHandle = meshRootHandles[geom];
          if (rootHandle !== undefined && this._pool.isPageAlive(rootHandle)) {
            pagesOut.push({
              isFine: true,
              geometry: geom,
              pageIndex: 0,
              clusterSlots: rootHandle.clusterSlots,
              handle: rootHandle,
            });
          }
          const sh = meshStreamHandles.get(geom);
          if (sh !== undefined) {
            for (const dp of sh.getResidentDetailPages()) {
              if (this._pool.isPageAlive(dp.handle)) {
                pagesOut.push({
                  isFine: true,
                  geometry: geom,
                  pageIndex: dp.localPageIndex,
                  clusterSlots: dp.handle.clusterSlots,
                  handle: dp.handle,
                });
              }
            }
          }
          return pagesOut;
        },
      });

      if (this._explodeOptions?.enabled === true || this._customProgramActive) {
        void this._styles.reconcileTileExplode(options.modelId).then((out) => {
          if (!this._closed && !mounted.destroyed) {
            this._applyStyleMutationOutcome(out);
          }
        });
      }

      this._forceReselect = true;
      this._feedback.markDirty();

      const bMin = mznManifest.coordinateSystem.boundsMin;
      const bMax = mznManifest.coordinateSystem.boundsMax;
      const fcx = (bMin[0] + bMax[0]) * 0.5;
      const fcy = (bMin[1] + bMax[1]) * 0.5;
      const fcz = (bMin[2] + bMax[2]) * 0.5;
      const fr = Math.max(1e-4, Math.hypot(bMax[0] - fcx, bMax[1] - fcy, bMax[2] - fcz));
      const bounds =
        worldSpheres.length > 0
          ? BoundingSphere.fromBoundingSpheres(worldSpheres)
          : BoundingSphere.transform(
              new BoundingSphere(new Cartesian3(fcx, fcy, fcz), fr),
              options.baseMatrix,
              new BoundingSphere()
            );

      const runtime = this;
      const assetId = options.assetId;
      const mounted: InternalMountedPbrModel = {
        modelId: options.modelId,
        bounds,
        hasGlass: glassInstanceCount > 0,
        primitiveCount: parsedRoot.meshes.length,
        clusterCount: mznManifest.summary.totalClusters,
        triangleCount: mznManifest.summary.sourceTriangles,
        resources,
        instances,
        pages: uncommittedRootPages.slice(),
        materials: registeredMaterials,
        glassInstanceCount,
        destroyed: false,
        setVisible(visible: boolean): void {
          if (mounted.destroyed || modelVisible === visible) {
            return;
          }
          modelVisible = visible;
          if (mounted.glassInstanceCount > 0) {
            runtime._visibleGlassCount = Math.max(
              0,
              runtime._visibleGlassCount +
                (visible ? mounted.glassInstanceCount : -mounted.glassInstanceCount)
            );
          }
          runtime._styles.syncTileVisibility(options.modelId);
          runtime._forceReselect = true;
          runtime._feedback.markDirty();
        },
        destroy(): void {
          if (mounted.destroyed) {
            return;
          }
          mounted.destroyed = true;
          runtime._pbrModels.delete(mounted);
          runtime._mznModels.delete(options.modelId);
          runtime._styles.unregisterTile(options.modelId);
          if (mounted.glassInstanceCount > 0 && modelVisible) {
            runtime._visibleGlassCount = Math.max(0, runtime._visibleGlassCount - mounted.glassInstanceCount);
          }
          for (const sh of streamHandles) {
            sh.unregister();
          }
          for (const extraPage of mounted.pages) {
            runtime._clearPickSlots(extraPage.clusterSlots);
            if (runtime._pool.isPageAlive(extraPage)) {
              runtime._pool.releasePage(extraPage, true);
            }
          }
          for (const inst of mounted.instances) {
            runtime._instanceMeta.delete(inst.instanceId);
            runtime._scene.removeInstance(inst);
          }
          for (const res of mounted.resources) {
            runtime._scene.unregisterResource(res);
          }
          for (const mat of mounted.materials) {
            runtime._textureBank.releaseMaterial(mat);
          }
          try {
            void runtime._resources.mzn({ action: 'closeAsset', assetId }).promise.catch(() => undefined);
          } catch {
            // ResourceClient may already be destroyed during Viewer shutdown.
          }
          runtime._forceReselect = true;
          runtime._feedback.markDirty();
        },
      };
      this._pbrModels.add(mounted);
      return mounted;
    } catch (error) {
      this._mznModels.delete(options.modelId);
      this._styles.unregisterTile(options.modelId);
      for (const sh of streamHandles) {
        sh.unregister();
      }
      for (const page of uncommittedRootPages) {
        this._clearPickSlots(page.clusterSlots);
        if (this._pool.isPageAlive(page)) {
          this._pool.releasePage(page, true);
        }
      }
      for (const inst of instances) {
        this._instanceMeta.delete(inst.instanceId);
        this._scene.removeInstance(inst);
      }
      for (const res of resources) {
        this._scene.unregisterResource(res);
      }
      for (const mat of registeredMaterials) {
        this._textureBank.releaseMaterial(mat);
      }
      try {
        void this._resources
          .mzn({ action: 'closeAsset', assetId: options.assetId })
          .promise.catch(() => undefined);
      } catch {
        // Ignore shutdown races.
      }
      throw error;
    }
  }

  get hasActiveInstances(): boolean {
    return this._scene.activeInstanceCount > 0;
  }

  get hasGlass(): boolean {
    return this._visibleGlassCount > 0 || this._styles.dynamicGlassCount > 0;
  }

  get hasActiveOutlines(): boolean {
    return this._styles.hasActiveOutlines;
  }

  get hasDynamicTransformMotion(): boolean {
    return this._dynamicTransformMotion;
  }

  get stylePool(): NaniteFeatureStylePool {
    return this._stylePool;
  }

  get pagePool(): NanitePagePool {
    return this._pool;
  }

  get sceneTable(): NaniteSceneTable {
    return this._scene;
  }

  get cullPipeline(): NaniteCullPipeline {
    return this._cull;
  }

  get viewUniforms(): ModelViewUniforms {
    return this._viewUniforms;
  }

  prepareDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[]
  ): Promise<PreparedNaniteDestructionMask | undefined> {
    if (this._closed) {
      return Promise.resolve(undefined);
    }
    return this._styles.prepareDestructionMasks(modelId, targets);
  }

  applyPreparedDestructionMasks(
    prepared: PreparedNaniteDestructionMask,
    masked: boolean
  ): StyleMutationOutcome {
    const outcome = this._styles.applyPreparedDestructionMasks(prepared, masked);
    this._applyDestructionMaskOutcome(outcome);
    return outcome;
  }

  applyDestructionMasksDirect(
    prepared: PreparedNaniteDestructionMask,
    masked: boolean
  ): StyleMutationOutcome {
    return this.applyPreparedDestructionMasks(prepared, masked);
  }

  async setDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[],
    masked: boolean
  ): Promise<StyleMutationOutcome> {
    const outcome = await this._styles.setDestructionMasks(modelId, targets, masked);
    this._applyStyleMutationOutcome(outcome);
    return outcome;
  }

  clearDestructionMasks(modelId: number): StyleMutationOutcome {
    const outcome = this._styles.clearDestructionMasks(modelId);
    this._applyStyleMutationOutcome(outcome);
    return outcome;
  }

  releasePreparedDestructionMasks(prepared: PreparedNaniteDestructionMask): void {
    this._styles.releasePreparedDestructionMasks(prepared);
  }

  hasStyledModel(modelId: number): boolean {
    return this._styles.hasModel(modelId);
  }

  async applyModelFeatureStyles(
    modelId: number,
    entries: readonly NormalizedModelFeatureStyleEntry[]
  ): Promise<boolean> {
    if (this._closed || !this._styles.hasModel(modelId)) {
      return false;
    }
    const outcome = await this._styles.applyEntries(modelId, entries);
    if (outcome.occlusionDirty || outcome.styleDirty) {
      this._spatialTransformRevision++;
    }
    this._applyStyleMutationOutcome(outcome);
    return true;
  }

  async clearModelFeatureStyles(
    modelId: number,
    targets?: readonly NormalizedModelStyleTarget[]
  ): Promise<boolean> {
    if (this._closed || !this._styles.hasModel(modelId)) {
      return false;
    }
    const outcome = await this._styles.clearModel(modelId, targets);
    if (outcome.occlusionDirty || outcome.styleDirty) {
      this._spatialTransformRevision++;
    }
    this._applyStyleMutationOutcome(outcome);
    return true;
  }

  /** Configure scene-wide GPU explode effect across mounted Nanite tiles. */
  async setExplodeEffect(
    options: NormalizedModelExplodeOptions | undefined,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerScale: number
  ): Promise<void> {
    if (this._closed) {
      return;
    }
    if (options?.enabled === true) {
      await this._cull.ensureDynamicPipelines();
      if (this._closed) {
        return;
      }
    }
    this._explodeOptions = options;
    this._explodeOriginEcef = originEcef;
    this._explodeUpEcef = upEcef;
    this._explodeLayerScale = Math.max(0.5, layerScale);
    this._spatialTransformRevision++;
    const outcome = await this._styles.setExplodeEffect(options);
    this._applyStyleMutationOutcome(outcome);
  }

  /**
   * Compile and activate a custom stateless FeatureTransformProgram across mounted Nanite tiles.
   * Compilation errors reject cleanly before mutating any active transform/cull state.
   */
  async setFeatureTransformProgram(
    options: NormalizedFeatureTransformProgramOptions,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerScale: number
  ): Promise<void> {
    if (this._closed) {
      return;
    }
    const pass = await this._ensureTransformPass();
    await pass.setCustomProgram(options);
    if (this._closed) {
      return;
    }
    this._customProgramActive = options.enabled;
    this._customProgramPolicy = options.boundsPolicy;
    this._customProgramModelIds = options.modelIds;
    this._explodeOriginEcef = originEcef;
    this._explodeUpEcef = upEcef;
    this._explodeLayerScale = Math.max(0.5, layerScale);
    this._spatialTransformRevision++;
    this._pendingDynamicMutation = true;
    this._forceReselect = true;
    const outcome = await this._styles.setCustomProgramState({
      enabled: options.enabled,
      modelIds: options.modelIds,
      boundsPolicy: options.boundsPolicy,
    });
    this._applyStyleMutationOutcome(outcome);
  }

  /** Update uniforms, Float64 origin anchor, boundsPolicy, or enabled flag of the active custom program. */
  async updateFeatureTransformProgram(patch: FeatureTransformProgramPatch): Promise<void> {
    if (this._closed || this._transformPass === undefined) {
      return;
    }
    const changed = this._transformPass.updateCustomProgram(patch);
    if (!changed) {
      return;
    }
    const prevActive = this._customProgramActive;
    const prevPolicy = this._customProgramPolicy;
    if (patch.enabled !== undefined) {
      this._customProgramActive = patch.enabled;
    }
    if (patch.boundsPolicy !== undefined) {
      this._customProgramPolicy = patch.boundsPolicy;
    }
    this._spatialTransformRevision++;
    this._pendingDynamicMutation = true;
    this._forceReselect = true;
    if (prevActive !== this._customProgramActive || prevPolicy !== this._customProgramPolicy) {
      const outcome = await this._styles.setCustomProgramState(
        this._customProgramPolicy === undefined
          ? undefined
          : {
              enabled: this._customProgramActive,
              modelIds: this._customProgramModelIds,
              boundsPolicy: this._customProgramPolicy,
            }
      );
      this._applyStyleMutationOutcome(outcome);
    }
  }

  /** Read-only mounted MZN model metadata for on-demand Resource Worker primitive fracturing. */
  getFractureTileContext(modelId: number):
    | {
        readonly kind: 'mzn';
        readonly assetId: string;
        readonly manifestUrl: string;
        readonly featureDescriptor: FeatureDescriptor | undefined;
        readonly components: readonly NaniteComponentMetadata[];
      }
    | undefined {
    const mzn = this._mznModels.get(modelId);
    if (mzn === undefined) {
      return undefined;
    }
    return {
      kind: 'mzn',
      assetId: mzn.assetId,
      manifestUrl: mzn.manifestUrl,
      featureDescriptor: mzn.featureDescriptor,
      components: mzn.components,
    };
  }

  /** Clear the active custom FeatureTransformProgram and restore explode / manual / identity state. */
  async clearFeatureTransformProgram(): Promise<void> {
    if (this._closed) {
      return;
    }
    const cleared = this._transformPass?.clearCustomProgram() ?? false;
    const wasActive = this._customProgramActive || this._customProgramPolicy !== undefined;
    this._customProgramActive = false;
    this._customProgramPolicy = undefined;
    this._customProgramModelIds = undefined;
    if (!cleared && !wasActive) {
      return;
    }
    this._spatialTransformRevision++;
    this._pendingDynamicMutation = true;
    this._forceReselect = true;
    const outcome = await this._styles.setCustomProgramState(undefined);
    this._applyStyleMutationOutcome(outcome);
  }

  /** Return live runtime diagnostics for the currently active Nanite FeatureTransformProgram, if any. */
  inspectFeatureTransformProgram(programId: number): FeatureTransformProgramRuntimeSnapshot | null {
    if (this._closed || this._transformPass === undefined) {
      return null;
    }
    return this._transformPass.inspectCustomProgram(programId);
  }

  /** Bind an external GPU shatter spawn queue buffer into NaniteFeatureTransformPass. */
  setShatterSpawnBuffer(buffer: GPUBuffer | undefined): void {
    this._shatterSpawnBuffer = buffer;
    this._transformPass?.setShatterSpawnBuffer(buffer);
  }

  /** Expose active stateful FeatureTransformProgram uniform buffer & stepping state for GpuShatterPass. */
  getStatefulSimulationFrame(): ReturnType<NaniteFeatureTransformPass['getStatefulSimulationFrame']> {
    if (this._closed || this._transformPass === undefined) {
      return undefined;
    }
    return this._transformPass.getStatefulSimulationFrame();
  }

  /** Update shared explode origin/up/scale when models load or unload while transforms are active. */
  updateExplodeFrame(
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerScale: number
  ): void {
    const safeScale = Math.max(0.5, layerScale);
    if (
      originEcef[0] !== this._explodeOriginEcef[0] ||
      originEcef[1] !== this._explodeOriginEcef[1] ||
      originEcef[2] !== this._explodeOriginEcef[2] ||
      upEcef[0] !== this._explodeUpEcef[0] ||
      upEcef[1] !== this._explodeUpEcef[1] ||
      upEcef[2] !== this._explodeUpEcef[2] ||
      safeScale !== this._explodeLayerScale
    ) {
      this._explodeOriginEcef = originEcef;
      this._explodeUpEcef = upEcef;
      this._explodeLayerScale = safeScale;
      this._spatialTransformRevision++;
    }
  }

  get totalBins(): number {
    return Math.min(this._cull.maxBins, this._pool.banks.length * NANITE_BINS_PER_BANK);
  }

  get poolOccupancyRatio(): number {
    return this._pool.occupancyRatio;
  }

  prepareGlass(targetFormat?: GPUTextureFormat): Promise<void> {
    return this._raster.prepareGlass(targetFormat);
  }

  /** Lazily ensure VisBuffer resolve & glass pipelines for a newly requested color format / TAA mode. */
  async prepareColorFormat(format: 'presentation' | 'hdr', temporal: boolean): Promise<void> {
    if (this._closed) {
      return;
    }
    const variant: 0 | 1 | 2 = format === 'hdr' ? (temporal ? 2 : 1) : 0;
    const work: Promise<void>[] = [this._vis.ensureResolveVariant(variant)];
    if (this.hasGlass) {
      work.push(this._raster.prepareGlass(format === 'hdr' ? 'rgba16float' : this._backend.format));
    }
    await Promise.all(work);
  }

  setColorScale(scale: number): void {
    this._colorScale = scale;
  }

  get diagnostics() {
    return {
      pool: this._pool.diagnostics,
      scene: this._scene.diagnostics,
      visibleCapacity: this._cull.maxVisibleClusters,
      feedbackSnapshots: this._feedback.snapshots,
      fineResources: 0,
      queuedDetailPages: this._mznStreamer.pendingInstallCount,
      readingDetailBatches: 0,
      readyDetailPages: 0,
      cpuFallbackComponents: 0,
      errors: 0,
    };
  }

  prepareFrame(camera: Camera, rasterView: FrameView): void {
    if (this._closed) {
      return;
    }
    // Frame-budgeted GPU installation of Resource-Worker-prepacked MZN detail pages.
    this._mznStreamer.drainPendingInstalls();
    const base = camera.frameView;
    this._baseView = base;
    this._rasterView = rasterView;
    this.interactiveClusterView = camera.isNavigationView;
    this._viewUniforms.prepareFrame(rasterView);

    const height = this._backend.height;
    const baseViewChanged =
      this._lastBaseViewRev !== base.viewRevision ||
      this._lastBaseProjRev !== base.projectionRevision ||
      this._lastPhysicalHeight !== height;

    const spatialTransformChanged = this._lastFineSelectionSpatialRev !== this._spatialTransformRevision;
    if (baseViewChanged || spatialTransformChanged) {
      const volume = camera.frustum.computeCullingVolume(camera.positionWC, camera.directionWC, camera.upWC);
      if (baseViewChanged) {
        for (let i = 0; i < 6; i++) {
          const src = volume.planes[i]!;
          const dst = this._planes[i]!;
          dst.x = src.x;
          dst.y = src.y;
          dst.z = src.z;
          dst.w = src.w;
        }
        this._camPos.x = base.positionWC.x;
        this._camPos.y = base.positionWC.y;
        this._camPos.z = base.positionWC.z;
        this._camForward.x = camera.directionWC.x;
        this._camForward.y = camera.directionWC.y;
        this._camForward.z = camera.directionWC.z;
        this._cullNear = camera.frustum.near;
        this._cullProjY = base.projection[5]!;
        this._cullOrtho = base.depthConvention === 'reverse-z-finite-orthographic';
      }
      this._lastFineSelectionSpatialRev = this._spatialTransformRevision;
    }

    const now = performance.now();
    this._pool.reclaimIdleTailBanks(now);
    if (this._textureBank.hasMaterials) {
      this._textureBank.updateStreaming(base.positionWC, this._cullProjY, height, now, this._planes);
      this._textureBank.pumpUploads(now);
      this._textureBank.tickMipFade(now);
    }
  }

  encode(encoder: GPUCommandEncoder): void {
    if (this._closed || this._baseView === undefined || this._rasterView === undefined) {
      return;
    }
    this._textureBank.encodeNtcDecodes(encoder);
    const base = this._baseView;
    const height = this._backend.height;
    this._scene.updateCurrentViewTransform(this._rasterView.relativeViewProjection);
    this._flushTx = this._scene.flush(encoder);
    this._stylePool.flush(encoder);
    this._dynamicTransformMotion = this._pendingDynamicMutation;
    this._pendingDynamicMutation = false;
    if (this._transformPass !== undefined && this._transformPass.activeTileCount > 0) {
      const transformsChanged = this._transformPass.encode(
        encoder,
        this._stylePool,
        this._pool,
        this._explodeOptions,
        this._explodeOriginEcef,
        this._explodeUpEcef,
        this._explodeLayerScale,
        this._scene,
        performance.now()
      );
      if (transformsChanged) {
        this._dynamicTransformMotion = true;
        this._spatialTransformRevision++;
        this._forceReselect = true;
      }
    }

    const viewRev = base.viewRevision;
    const projRev = base.projectionRevision;
    const residencyRev = this._scene.residencyRevision;
    const activeRev = this._scene.activeInstanceRevision;
    const capRev = this._cull.bindingRevision;
    const bankRev = this._pool.bankRevision;
    const styleRev = this._stylePool.bindingRevision;

    if (this._cull.consumeTraversalRetryNeeded()) {
      this._forceReselect = true;
    }

    const needsSelect =
      this._forceReselect ||
      this._lastBaseViewRev !== viewRev ||
      this._lastBaseProjRev !== projRev ||
      this._lastPhysicalHeight !== height ||
      this._lastResidencyRev !== residencyRev ||
      this._lastActiveRev !== activeRev ||
      this._lastCapRev !== capRev ||
      this._lastBankRev !== bankRev ||
      this._lastStyleRev !== styleRev;

    if (needsSelect) {
      this._cullInputCamPosScratch.x = this._camPos.x;
      this._cullInputCamPosScratch.y = this._camPos.y;
      this._cullInputCamPosScratch.z = this._camPos.z;
      this._cullInputCamFwdScratch.x = this._camForward.x;
      this._cullInputCamFwdScratch.y = this._camForward.y;
      this._cullInputCamFwdScratch.z = this._camForward.z;
      for (let i = 0; i < 6; i++) {
        const src = this._planes[i]!;
        const dst = this._cullInputPlanesScratch[i]!;
        dst.x = src.x;
        dst.y = src.y;
        dst.z = src.z;
        dst.w = src.w;
      }
      this._cullInputScratch.near = this._cullNear;
      this._cullInputScratch.projectionY = this._cullProjY;
      this._cullInputScratch.physicalHeight = Math.max(1, height);
      this._cullInputScratch.orthographic = this._cullOrtho;
      this._latestCullInput = this._cullInputScratch;
      this._cutRebuiltThisFrame = true;
      this._pendingHistoryCommit = true;
      this.clusterOcclusionRevision++;
      this._feedback.markDirty();
      this._forceReselect = false;
      this._lastBaseViewRev = viewRev;
      this._lastBaseProjRev = projRev;
      this._lastPhysicalHeight = height;
      this._lastResidencyRev = residencyRev;
      this._lastActiveRev = activeRev;
      this._lastCapRev = capRev;
      this._lastBankRev = bankRev;
      this._lastStyleRev = styleRev;
    } else {
      this._cutRebuiltThisFrame = false;
      if (this._hasHzbHistory || this._hadSubmittedFrame) {
        this._feedback.encodeCopy(encoder, this._scene, performance.now());
      }
    }

    this._viewUniforms.writeUniforms();
    this._raster.bindScene(
      this._cull.getRasterBindings(this._pool, this._scene, this._viewUniforms, this._stylePool.buffer)
    );
  }

  prepareClusterVisibility(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView
  ): boolean {
    if (this._hzb.ensureForDepth(depth)) {
      this._hasHzbHistory = false;
      this._cull.invalidateCommittedHistory();
    }
    this._vis.ensureForDepth(depth);
    const cullInput = this._latestCullInput;
    const pyramidView = this._hzb.pyramidView;
    if (cullInput === undefined || pyramidView === undefined) {
      return false;
    }
    let historyValid =
      this._hasHzbHistory && Cartesian3.distanceSquared(frameView.positionWC, this._hzbEye) <= 100 * 100;
    for (let axis = 0; historyValid && axis < 3; axis++) {
      const a = frameView.viewMatrix;
      const b = this._hzbViewMatrix;
      const dot = a[axis]! * b[axis]! + a[axis + 4]! * b[axis + 4]! + a[axis + 8]! * b[axis + 8]!;
      historyValid = dot >= 0.25881904510252074;
    }
    this._frameCommitHistory = true;
    this._pendingHistoryCommit = false;
    const explodeCull = this._getExplodeCullParams();
    this._cullInputScratch.currentRelativeViewProjection = frameView.relativeViewProjection;
    this._cullInputScratch.currentCameraWC = frameView.positionWC;
    this._cull.encodeMainCullAndBin(
      encoder,
      this._pool,
      this._scene,
      pyramidView,
      this._cullInputScratch,
      {
        relativeViewProjection: historyValid ? this._hzbViewProjection : frameView.relativeViewProjection,
        cameraWC: historyValid ? this._hzbEye : frameView.positionWC,
        depthWidth: depth.width,
        depthHeight: depth.height,
        historyValid,
      },
      this.hasGlass,
      this._frameCommitHistory,
      this.hasActiveOutlines,
      this._styles.maxFeatureBoundExpandMeters,
      this._stylePool.buffer,
      explodeCull,
      this._spatialTransformRevision
    );
    return historyValid;
  }

  buildClusterRecovery(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot, frameView: FrameView): void {
    this._hzb.ensureForDepth(depth);
    this._vis.ensureForDepth(depth);
    const cullInput = this._latestCullInput;
    if (cullInput === undefined) {
      return;
    }
    const explodeCull = this._getExplodeCullParams();
    this._cullInputScratch.currentRelativeViewProjection = frameView.relativeViewProjection;
    this._cullInputScratch.currentCameraWC = frameView.positionWC;
    this._cull.encodePostCullAndGlass(
      encoder,
      this._pool,
      this._scene,
      this._hzb,
      this._cullInputScratch,
      {
        relativeViewProjection: frameView.relativeViewProjection,
        cameraWC: frameView.positionWC,
        depthWidth: depth.width,
        depthHeight: depth.height,
        historyValid: true,
      },
      this.hasGlass,
      this._hadGlassLastClassify,
      this._frameCommitHistory,
      this._styles.maxFeatureBoundExpandMeters,
      this._stylePool.buffer,
      explodeCull
    );
    this._hadGlassLastClassify = this.hasGlass;
    this._hzbBuiltThisFrame = true;
    Matrix4.clone(frameView.relativeViewProjection, this._pendingHzbViewProjection);
    Matrix4.clone(frameView.viewMatrix, this._pendingHzbViewMatrix);
    Cartesian3.clone(frameView.positionWC, this._pendingHzbEye);
    if (this._hasHzbHistory || this._hadSubmittedFrame) {
      this._feedback.encodeCopy(encoder, this._scene, performance.now());
    }
  }

  encodeVisMain(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    temporal: TemporalGeometry | undefined,
    reusingVisibility: boolean
  ): void {
    const rasterView = this._rasterView ?? frameView;
    this._vis.encodeVisMain(
      encoder,
      depth,
      this._cull,
      this._scene,
      this._stylePool,
      this._viewUniforms,
      rasterView,
      temporal,
      reusingVisibility,
      this._colorScale,
      this._cutRebuiltThisFrame,
      this._hadSubmittedFrame,
      this._backend.frameSubmissionSerial + 1
    );
  }

  encodeVisPost(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void {
    this._vis.encodeVisPost(encoder, depth);
  }

  encodeVisClassify(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void {
    this._vis.encodeVisClassify(encoder, depth);
  }

  captureClusterHistoryHzb(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    force: boolean
  ): void {
    const resized = this._hzb.ensureForDepth(depth);
    if (resized && !force) {
      return;
    }
    const pass = encoder.beginComputePass({ label: 'nanite.hzbHistory' });
    if (force) {
      this._hzb.encodeBuild(pass);
    } else {
      this._hzb.encodeBuildIndirect(
        pass,
        this._cull.indirectArgsBuffer,
        this._cull.hzbRefreshDispatchOffsetBytes
      );
    }
    pass.end();
    this._hzbBuiltThisFrame = true;
    Matrix4.clone(frameView.relativeViewProjection, this._pendingHzbViewProjection);
    Matrix4.clone(frameView.viewMatrix, this._pendingHzbViewMatrix);
    Cartesian3.clone(frameView.positionWC, this._pendingHzbEye);
  }

  encodeSurface(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    temporal: TemporalGeometry | undefined,
    phase: NaniteSurfacePhase = 'all'
  ): void {
    if (!this.hasActiveInstances) {
      return;
    }
    if (phase === 'resolve') {
      this._vis.encodeResolve(pass, colorFormat, temporal !== undefined);
      return;
    }
    this._ensureRasterUniform(temporal);
    this._raster.encodeOpaque(pass, colorFormat, temporal !== undefined, phase === 'post' ? 'post' : 'main');
  }

  encodeGlass(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    collectGroup: GPUBindGroup,
    temporal: TemporalGeometry | undefined
  ): void {
    if (!this.hasGlass) {
      return;
    }
    this._ensureRasterUniform(temporal);
    this._raster.encodeGlass(pass, colorFormat, collectGroup);
  }

  encodePick(pick: PickDraws): void {
    if (!this.hasMountedTiles) {
      return;
    }
    const pageSnap = this._slotPageIndex.slice();
    const localSnap = this._slotLocalCluster.slice();
    const instSnap = new Map(this._instanceMeta);
    const resolveHit = (instanceId: number, clusterSlot: number, packedTriVert: number) => {
      const meta = instSnap.get(instanceId);
      const page = pageSnap[clusterSlot] ?? -1;
      if (meta === undefined || page < 0) {
        throw new Error('Pick hit does not belong to live unified Nanite geometry.');
      }
      return meta.resolve({
        component: meta.component,
        page,
        cluster: localSnap[clusterSlot]!,
        triangle: packedTriVert & 0xffff,
        vertex: packedTriVert >>> 16,
      });
    };
    if (this._vis.encodePick(pick, resolveHit)) {
      if (this.hasGlass) {
        this._raster.encodePick(pick, resolveHit, 2);
      }
      return;
    }
    this._raster.encodePick(pick, resolveHit);
  }

  requestDrawStatistics(): void {
    if (this._closed || this._drawStatsMapping !== undefined) {
      return;
    }
    if (this._drawStatsBacking === undefined) {
      const res = this._backend.buffers!.tryCreateBacking({
        label: 'nanite unified draw stats readback',
        size: 64,
        usage: 1 /* MAP_READ */ | 8 /* COPY_DST */,
      });
      if ('reason' in res) {
        throw new RangeError(`Unified draw stats backing rejected: ${res.reason}`, { cause: res });
      }
      this._drawStatsBacking = res;
    }
    this._drawStatsRequested = true;
  }

  encodeDrawStatistics(encoder: GPUCommandEncoder): void {
    if (
      !this._drawStatsRequested ||
      this._drawStatsBacking === undefined ||
      this._drawStatsMapping !== undefined
    ) {
      return;
    }
    encoder.copyBufferToBuffer(
      this._cull.hzbStateBuffer,
      0,
      this._drawStatsBacking.resource.resource!,
      0,
      64
    );
    this._drawStatsEncoded = true;
    this._drawStatsRequested = false;
  }

  settle(submitted: boolean): void {
    this._textureBank.settle(submitted);
    this._flushTx?.settle(submitted);
    this._flushTx = undefined;
    this._stylePool.settle(submitted);
    this._transformPass?.settle(submitted);
    this._surfaceUniformWritten = false;
    this._cull.settleHistoryCommit(submitted && this._frameCommitHistory);
    this._cull.settleDepthReadback(submitted);
    if (!submitted && this._frameCommitHistory) {
      this._pendingHistoryCommit = true;
    }
    this._frameCommitHistory = false;

    if (submitted) {
      this._hadSubmittedFrame = true;
      if (this._hzbBuiltThisFrame) {
        Matrix4.clone(this._pendingHzbViewProjection, this._hzbViewProjection);
        Matrix4.clone(this._pendingHzbViewMatrix, this._hzbViewMatrix);
        Cartesian3.clone(this._pendingHzbEye, this._hzbEye);
        this._hasHzbHistory = true;
        this._hzbTransformRevision = this._spatialTransformRevision;
        this._hzbResidencyRevision = this._scene.residencyRevision;
        this._hzbActiveInstanceRevision = this._scene.activeInstanceRevision;
        this._scene.commitHzbView(this._hzbViewProjection);
      }
      this._feedback.onSubmitted(
        this._scene,
        this._backend.frameSubmissionSerial,
        performance.now(),
        this._feedbackCallbacks
      );
      if (this._drawStatsEncoded && this._drawStatsBacking !== undefined) {
        this._drawStatsEncoded = false;
        const backing = this._drawStatsBacking;
        const buffer = backing.resource.resource!;
        const frameSerial = this._backend.frameSubmissionSerial;
        this._drawStatsMapping = buffer
          .mapAsync(1)
          .then(
            () => {
              try {
                if (!this._closed) {
                  const w = new Uint32Array(buffer.getMappedRange(0, 64));
                  this.drawSample = {
                    frameSerial,
                    opaqueCandidateClusters: w[0]! + w[1]!,
                    opaqueCandidateTriangles: w[8]!,
                    opaqueDrawnClusters: w[0]! + w[3]!,
                    opaqueDrawnTriangles: w[9]! + w[10]!,
                    glassCandidateClusters: w[2]!,
                    glassCandidateTriangles: w[11]!,
                    glassDrawnClusters: w[4]!,
                    glassDrawnTriangles: w[12]!,
                  };
                }
              } finally {
                buffer.unmap();
              }
            },
            () => {}
          )
          .finally(() => {
            this._drawStatsMapping = undefined;
            if (this._drawStatsDeferredRelease) {
              this._drawStatsDeferredRelease = false;
              this._backend.buffers!.releaseBacking(backing);
            }
          });
      }
    } else {
      if (this._cutRebuiltThisFrame) {
        this._forceReselect = true;
      }
      this._feedback.cancelEncoded();
      if (this._drawStatsEncoded) {
        this._drawStatsEncoded = false;
        this._drawStatsRequested = true;
      }
    }
    this._hzbBuiltThisFrame = false;
  }

  async destroy(): Promise<void> {
    if (this._closed) {
      return;
    }
    this._closed = true;
    for (const pbrModel of Array.from(this._pbrModels)) {
      pbrModel.destroy();
    }
    this._mznStreamer.destroy();
    await this._feedback.whenIdle();
    await this._drawStatsMapping;
    if (this._drawStatsBacking !== undefined) {
      if (this._drawStatsMapping === undefined) {
        this._backend.buffers!.releaseBacking(this._drawStatsBacking);
      } else {
        this._drawStatsDeferredRelease = true;
      }
      this._drawStatsBacking = undefined;
    }
    if (this._transformPassPromise !== undefined) {
      await this._transformPassPromise.catch(() => undefined);
    }
    this._transformPass?.destroy();
    this._transformPass = undefined;
    this._vis.destroy();
    this._textureBank.destroy();
    this._raster.destroy();
    this._cull.destroy();
    this._hzb.destroy();
    this._feedback.destroy();
    this._stylePool.destroy();
    this._scene.destroy();
    this._pool.destroy();
    this._viewUniforms.destroy();
    this._backend.releaseIndexedDepth(this);
  }

  private async _ensureTransformPass(): Promise<NaniteFeatureTransformPass> {
    if (this._transformPass !== undefined) {
      await this._cull.ensureDynamicPipelines();
      return this._transformPass;
    }
    this._transformPassPromise ??= Promise.all([
      NaniteFeatureTransformPass.create(this._backend),
      this._cull.ensureDynamicPipelines(),
    ]).then(([pass]) => {
      if (this._closed) {
        pass.destroy();
        throw new Error('NaniteUnifiedRuntime is closed.');
      }
      this._transformPass = pass;
      if (this._shatterSpawnBuffer !== undefined) {
        pass.setShatterSpawnBuffer(this._shatterSpawnBuffer);
      }
      return pass;
    });
    return this._transformPassPromise;
  }

  private _applyDestructionMaskOutcome(outcome: StyleMutationOutcome): void {
    if (outcome.occlusionDirty) {
      this._hasHzbHistory = false;
      this._cull.invalidateCommittedHistory();
      this._forceReselect = true;
      this.clusterOcclusionRevision++;
      this._feedback.markDirty();
    } else if (outcome.outlineDirty) {
      this._forceReselect = true;
      this.clusterOcclusionRevision++;
    } else if (outcome.reselectOnly) {
      this._forceReselect = true;
    }
  }

  private _applyStyleMutationOutcome(outcome: StyleMutationOutcome): void {
    if (outcome.occlusionDirty) {
      this._hasHzbHistory = false;
      this._cull.invalidateCommittedHistory();
      this._forceReselect = true;
      this._pendingDynamicMutation = true;
      this.clusterOcclusionRevision++;
      this._feedback.markDirty();
    } else if (outcome.outlineDirty || (outcome.styleDirty && !outcome.glassOnlyDestruction)) {
      this._pendingDynamicMutation = true;
      if (outcome.outlineDirty) {
        this._forceReselect = true;
        this.clusterOcclusionRevision++;
      }
    } else if (outcome.reselectOnly) {
      this._forceReselect = true;
    }
  }

  private _ensureRasterUniform(temporal: TemporalGeometry | undefined): void {
    if (this._surfaceUniformWritten || this._rasterView === undefined) {
      return;
    }
    this._surfaceUniformWritten = true;
    const prevView = temporal?.history.valid
      ? temporal.history.previousRelativeViewProjection
      : this._rasterView.relativeViewProjection;
    this._scene.updatePreviousViewTransformAndUpload(prevView);
    this._raster.writeFrameUniform(
      temporal,
      this._colorScale,
      this._cutRebuiltThisFrame,
      this._hadSubmittedFrame,
      this._scene.transformStride,
      this.totalBins,
      this._backend.frameSubmissionSerial + 1
    );
  }

  private _getExplodeCullParams(): NaniteExplodeCullParams {
    const dynPrevSame =
      !this._dynamicTransformMotion &&
      this._hasHzbHistory &&
      this._hzbTransformRevision === this._spatialTransformRevision &&
      this._hzbResidencyRevision === this._scene.residencyRevision &&
      this._hzbActiveInstanceRevision === this._scene.activeInstanceRevision;
    return populateExplodeCullParams(
      this._explodeCullScratch,
      this._explodeOptions,
      this._explodeOriginEcef,
      this._explodeUpEcef,
      this._explodeLayerScale,
      this._styles.maxManualBoundExpandMeters,
      dynPrevSame,
      this._customProgramActive,
      this._customProgramPolicy
    );
  }

  private _recordPickSlots(pageIndex: number, clusterSlots: Uint32Array): void {
    let maxSlot = -1;
    for (let i = 0; i < clusterSlots.length; i++) {
      if (clusterSlots[i]! > maxSlot) {
        maxSlot = clusterSlots[i]!;
      }
    }
    if (maxSlot >= this._slotPageIndex.length) {
      let nextLen = this._slotPageIndex.length;
      while (nextLen <= maxSlot) {
        nextLen *= 2;
      }
      const nextPages = new Int32Array(nextLen).fill(-1);
      nextPages.set(this._slotPageIndex);
      const nextLocals = new Uint16Array(nextLen);
      nextLocals.set(this._slotLocalCluster);
      this._slotPageIndex = nextPages;
      this._slotLocalCluster = nextLocals;
    }
    for (let i = 0; i < clusterSlots.length; i++) {
      const slot = clusterSlots[i]!;
      this._slotPageIndex[slot] = pageIndex;
      this._slotLocalCluster[slot] = i;
    }
  }

  private _clearPickSlots(clusterSlots: Uint32Array): void {
    for (let i = 0; i < clusterSlots.length; i++) {
      const slot = clusterSlots[i]!;
      if (slot < this._slotPageIndex.length) {
        this._slotPageIndex[slot] = -1;
      }
    }
  }
}
