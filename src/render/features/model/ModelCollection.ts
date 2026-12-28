import { propertyRow } from '../../../shared/data/GltfProperties.js';
import type {
  FeatureTransformProgramPatch,
  FeatureTransformProgramRuntimeSnapshot,
  FeatureTransformSleepState,
  NormalizedFeatureTransformProgramOptions,
} from '../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type {
  NormalizedModelExplodeOptions,
  NormalizedModelFeatureStyleEntry,
  NormalizedModelStyleTarget,
} from '../../../shared/protocol/ModelStyleProtocol.js';
import type {
  FeatureFractureResult,
  FeatureFractureRuntimeSnapshot,
  FracturePhysicsBackendMode,
  NormalizedFeatureFractureOptions,
} from '../../../shared/protocol/FeatureFractureProtocol.js';
import type { DestructionMaterialSyncPayload } from '../../../shared/destruction/DestructionMaterialProtocol.js';
import type { ScenePickResult } from '../../../shared/data/ScenePick.js';
import { FeatureFractureRuntime } from '../fracture/FeatureFractureRuntime.js';
import { ModelDestructionCoordinator } from '../fracture/ModelDestructionCoordinator.js';
import { RigidBodySimulationClient } from '../rigidBody/RigidBodySimulationClient.js';
import type {
  BatchFractureVolumeResult,
  NormalizedBatchFractureVolumeOptions,
  NormalizedDestructionVolumeQuery,
  SpatialFeatureCandidate,
} from '../../../shared/destruction/DestructionVolumeProtocol.js';
import type {
  NormalizedImpactFractureConfig,
  NormalizedPhysicsFieldDesc,
} from '../../../shared/fields/FieldTypes.js';
import { GltfFeatureTransformPass } from './GltfFeatureTransformPass.js';
import { GltfStyleController, type GltfOutlineDrawItem } from './GltfStyleController.js';
import { OutlineGroupRegistry } from './OutlineGroupRegistry.js';
import { SelectionOutlinePass } from '../postProcess/SelectionOutlinePass.js';
import type {
  NaniteSurfacePhase,
  SceneGeometryWork,
  SharedHzbHistoryContext,
} from '../../pipeline/contracts/SceneGeometryWork.js';
import { DYNAMIC_PRIMITIVE_ROW_FLOATS, type OcclusionPass } from '../occlusion/OcclusionPass.js';
import { NativeGlassOit } from '../virtualGeometry/NativeGlassOit.js';
import { GpuShatterPass, MASS_DESTRUCTION_UNIFORM_BYTES } from '../fracture/GpuShatterPass.js';
import type { SceneWindHub } from '../wind/SceneWindHub.js';
import type { SceneDepthSnapshot } from '../../pipeline/contracts/SceneDepth.js';
import { BoundingSphere, Cartesian3, Ellipsoid, Matrix4 } from '@cesium/core';
import type {
  ModelCreateConfiguration,
  ModelSnapshot,
  ModelTransformPatch,
} from '../../../shared/protocol/ModelProtocol.js';
import type { ModelDrawData } from '../../../shared/data/ModelAsset.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { ResourceClient } from '../../resources/ResourceClient.js';
import { ModelSourceLoader } from '../../resources/ModelSourceLoader.js';
import type { SceneResourceCache } from '../../resources/SceneResourceCache.js';
import type { Camera } from '../../scene/Camera.js';
import type { StaticModelProgram } from './StaticModelProgram.js';
import type { ModelViewUniforms } from './ModelViewUniforms.js';
import type { SurfaceColorFormat } from '../../pipeline/contracts/SurfaceColor.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { TemporalGeometry } from '../temporalReconstruction/TemporalGeometry.js';
import { defaultAssetLoaderGroup, type AssetLoaderGroup } from '../../../shared/assets/AssetLoaderOptions.js';
import type { NaniteUnifiedRuntime } from '../virtualGeometry/unified/NaniteUnifiedRuntime.js';
import type { GltfPbrModelRuntime } from './GltfPbrModelRuntime.js';
import {
  createModelSnapshot,
  type GltfPbrInstance,
  type ModelInstance,
  type NanitePbrInstance,
} from './ModelCollectionTypes.js';
import { ModelLoaderCoordinator } from './ModelLoaderCoordinator.js';

/** Static glTF and streamed unified Nanite MZTT models share the Scene Worker and original surface submission. */
export class ModelCollection implements SceneGeometryWork {
  private _oitStage: NativeGlassOit | undefined;
  private _oitPreparing: Promise<NativeGlassOit> | undefined;
  private _oitActive = false;
  private _oitIdleFrames = 0;
  private _unified: NaniteUnifiedRuntime | undefined;
  private _unifiedPreparing: Promise<NaniteUnifiedRuntime> | undefined;
  private _unifiedGlassRequested = false;
  private _prepareUnifiedGlassEarly: ((targetFormat?: GPUTextureFormat) => Promise<void>) | undefined;
  private _unifiedActive = false;
  private _gltfPbrRuntime: GltfPbrModelRuntime | undefined;
  private _gltfPbrRuntimePreparing: Promise<GltfPbrModelRuntime> | undefined;
  private readonly _outlineGroups = new OutlineGroupRegistry();
  private readonly _gltfStyles: GltfStyleController;
  private readonly _gltfOutlineDraws: GltfOutlineDrawItem[] = [];
  private _outlinePass: SelectionOutlinePass | undefined;
  private _outlinePreparing: Promise<SelectionOutlinePass> | undefined;
  private _explodeOptions: NormalizedModelExplodeOptions | undefined;
  private _customProgramId = 0;
  private _customProgramOptions: NormalizedFeatureTransformProgramOptions | undefined;
  private _unifiedAppliedRuntime: NaniteUnifiedRuntime | undefined;
  private _unifiedAppliedProgramId = 0;
  private _unifiedProgramApplying: Promise<void> | undefined;
  private _explodeOriginEcef: readonly [number, number, number] = [0, 0, 0];
  private _explodeUpEcef: readonly [number, number, number] = [0, 0, 1];
  private _explodeLayerScale = 180;
  private _gltfTransformPass: GltfFeatureTransformPass | undefined;
  private _gltfTransformPreparing: Promise<GltfFeatureTransformPass> | undefined;
  private _gltfTransformMoved = false;
  private _gltfStyleMutated = false;
  private readonly _rigidBodyClient: RigidBodySimulationClient;
  private readonly _fractureRuntime: FeatureFractureRuntime;
  private _gpuShatterPass: GpuShatterPass | undefined;
  private _windHub: SceneWindHub | undefined;
  private readonly _destruction: ModelDestructionCoordinator;
  private readonly _loader: ModelLoaderCoordinator;
  private _geometryWorkRegistered = false;
  private _destructionFrameView: FrameView | undefined;
  hasOcclusionCandidates = false;
  primitiveOccluder: IndexedDraw | undefined;
  private readonly _primitiveFrame: ModelInstance[] = [];
  get hasNativeSurface(): boolean {
    return (
      this._unifiedActive ||
      this._fractureRuntime.hasOpaquePieces ||
      this._gltfPbrRuntime?.hasOpaqueDraws === true
    );
  }
  get hasForwardOpaqueMain(): boolean {
    return this._fractureRuntime.hasOpaquePieces || this._gltfPbrRuntime?.hasOpaqueDraws === true;
  }
  get hasGlassDraws(): boolean {
    return this._oitActive;
  }
  get hasStaticPrimitiveOcclusion(): boolean {
    return (
      this._primitiveFrame.length > 0 ||
      this._gltfPbrRuntime?.hasOpaqueDraws === true ||
      this._fractureRuntime.hasOpaquePieces
    );
  }
  private readonly _oitDraws: IndexedDraw[] = [];
  private readonly _backend: WebGPUBackend;
  private readonly _resources: ResourceClient;
  private readonly _sources: ModelSourceLoader;
  private readonly _notify: (snapshot: ModelSnapshot) => void;
  private readonly _instances = new Map<number, ModelInstance>();
  private readonly _commands: IndexedDraw[] = [];
  private _programPromise: Promise<StaticModelProgram> | undefined;
  private _program: StaticModelProgram | undefined;
  private _colorFormat: SurfaceColorFormat = 'presentation';
  private _colorScale = 1;
  private _hdrRequested = false;
  private _viewUniforms: ModelViewUniforms | undefined;
  private _viewPromise: Promise<ModelViewUniforms> | undefined;
  private _closed = false;
  private _drawsRevision = 0;
  private _dynamicOpaqueRevision = 0;
  private _temporal: TemporalGeometry | undefined;
  private readonly _temporalOwners = new Set<TemporalGeometry>();
  private readonly _cache: SceneResourceCache | undefined;

  /**
   * @param backend Sole Scene GPU owner.
   * @param resources Existing bounded resource/preparation channel.
   * @param notify Single ready/failure state transition, never per-frame feedback.
   * @param cache Optional policy registry; without it model cache policies are inert.
   */
  constructor(
    backend: WebGPUBackend,
    resources: ResourceClient,
    notify: (snapshot: ModelSnapshot) => void,
    cache?: SceneResourceCache
  ) {
    this._backend = backend;
    this._resources = resources;
    this._sources = new ModelSourceLoader(resources);
    this._notify = notify;
    this._cache = cache;
    this._gltfStyles = new GltfStyleController(backend, this._outlineGroups);
    this._rigidBodyClient = new RigidBodySimulationClient(resources);
    this._fractureRuntime = new FeatureFractureRuntime(backend, this._rigidBodyClient, 'gpu');

    const self = this;
    this._destruction = new ModelDestructionCoordinator({
      get closed() {
        return self._closed;
      },
      resources,
      instances: this._instances,
      get unified() {
        return self._unified;
      },
      gltfStyles: this._gltfStyles,
      fractureRuntime: this._fractureRuntime,
      rigidBodyClient: this._rigidBodyClient,
      get gpuShatterPass() {
        return self._gpuShatterPass;
      },
      getModel: (id) => this._get(id),
      ensureGlassOit: (withUnifiedGlass) => this._ensureGlassOit(withUnifiedGlass),
      registerGeometryWork: () => {
        if (!this._geometryWorkRegistered) {
          this._geometryWorkRegistered = true;
          this._backend.setGeometryWork(this);
        }
      },
      bumpDrawsRevision: () => {
        this._drawsRevision++;
      },
      markGltfStyleMutated: () => {
        this._gltfStyleMutated = true;
      },
    });

    this._loader = new ModelLoaderCoordinator({
      owner: this,
      get closed() {
        return self._closed;
      },
      backend,
      resources,
      sources: this._sources,
      cache,
      instances: this._instances,
      gltfStyles: this._gltfStyles,
      get gltfTransformPass() {
        return self._gltfTransformPass;
      },
      outlineGroups: this._outlineGroups,
      temporalOwners: this._temporalOwners,
      get colorFormat() {
        return self._colorFormat;
      },
      get colorScale() {
        return self._colorScale;
      },
      get hdrRequested() {
        return self._hdrRequested;
      },
      get temporal() {
        return self._temporal;
      },
      get customProgramOptions() {
        return self._customProgramOptions;
      },
      get explodeOptions() {
        return self._explodeOptions;
      },
      get explodeOriginEcef() {
        return self._explodeOriginEcef;
      },
      get explodeUpEcef() {
        return self._explodeUpEcef;
      },
      get explodeLayerScale() {
        return self._explodeLayerScale;
      },
      get program() {
        return self._program;
      },
      set program(value) {
        self._program = value;
      },
      get programPromise() {
        return self._programPromise;
      },
      set programPromise(value) {
        self._programPromise = value;
      },
      get viewUniforms() {
        return self._viewUniforms;
      },
      set viewUniforms(value) {
        self._viewUniforms = value;
      },
      get viewPromise() {
        return self._viewPromise;
      },
      set viewPromise(value) {
        self._viewPromise = value;
      },
      get unified() {
        return self._unified;
      },
      set unified(value) {
        self._unified = value;
      },
      get unifiedPreparing() {
        return self._unifiedPreparing;
      },
      set unifiedPreparing(value) {
        self._unifiedPreparing = value;
      },
      get gltfPbrRuntime() {
        return self._gltfPbrRuntime;
      },
      set gltfPbrRuntime(value) {
        self._gltfPbrRuntime = value;
      },
      get gltfPbrRuntimePreparing() {
        return self._gltfPbrRuntimePreparing;
      },
      set gltfPbrRuntimePreparing(value) {
        self._gltfPbrRuntimePreparing = value;
      },
      notify: (snapshot) => this._notify(snapshot),
      onUnifiedRasterReady: (prepareGlass) => {
        this._prepareUnifiedGlassEarly = prepareGlass;
        if (this._unifiedGlassRequested && !this._closed) {
          const targetFormat: GPUTextureFormat =
            this._colorFormat !== 'presentation' || this._hdrRequested ? 'rgba16float' : this._backend.format;
          void prepareGlass(targetFormat).catch(() => undefined);
        }
      },
      clearUnifiedRasterReady: () => {
        this._prepareUnifiedGlassEarly = undefined;
      },
      ensureGlassOit: (withUnifiedGlass) => this._ensureGlassOit(withUnifiedGlass),
      ensureGlassOitForPbr: (targetFormat) => this._ensureGlassOitForPbr(targetFormat),
      registerGeometryWork: () => {
        this._geometryWorkRegistered = true;
        this._backend.setGeometryWork(this);
      },
      bumpDrawsRevision: () => {
        this._drawsRevision++;
      },
      markGltfStyleMutated: () => {
        this._gltfStyleMutated = true;
      },
      clearCommands: () => {
        this._commands.length = 0;
      },
      computeExplodeFrame: () => this._computeExplodeFrame(),
      refreshExplodeFrame: () => this._refreshExplodeFrame(),
      syncUnifiedCustomProgram: (runtime) => this._syncUnifiedCustomProgram(runtime),
      replayPendingStyleOps: (entry) => this._replayPendingStyleOps(entry),
      syncGltfTransforms: (entry, updateManual) => this._syncGltfTransforms(entry, updateManual),
    });

    this._fractureRuntime.setWorldFrameReadyListener((frame) => this._destruction.syncStaticColliders(frame));
    this._fractureRuntime.setImpactListener((impacts) => this._destruction.handleRigidBodyImpacts(impacts));
  }

  /**
   * @param format Upcoming actual attachment role.
   * @returns Native readiness while existing commands stay drawable; absent model demand allocates no program.
   * @throws Actual compilation or collection destruction.
   */
  async prepareColorFormat(format: SurfaceColorFormat): Promise<void> {
    if (format !== 'presentation') {
      this._hdrRequested = true;
    }
    const program =
      this._program ?? (this._programPromise === undefined ? undefined : await this._programPromise);
    const work: (Promise<void> | undefined)[] = [program?.prepareColorFormat(format)];
    const targetFmt: GPUTextureFormat = format !== 'presentation' ? 'rgba16float' : this._backend.format;
    const wantTemporal = this._temporal !== undefined || this._temporalOwners.size > 0;
    if (this._gltfPbrRuntime !== undefined) {
      work.push(this._gltfPbrRuntime.prepareColorFormat(targetFmt, false));
      if (wantTemporal) {
        work.push(this._gltfPbrRuntime.prepareColorFormat(targetFmt, true));
      }
    }
    if (this._unified !== undefined) {
      work.push(
        this._unified.prepareColorFormat(format !== 'presentation' ? 'hdr' : 'presentation', wantTemporal)
      );
    }
    if (this._oitStage !== undefined) {
      work.push(this._oitStage.ensureResolveFormat(targetFmt));
    }
    await Promise.all(work);
    if (this._closed) {
      throw new Error('Model collection was destroyed during color preparation.');
    }
  }

  /**
   * @param format Completed preparation, adopted with its matching surface attachment.
   * @returns No value; existing commands and future transform/load publications select the same format.
   */
  adoptColorFormat(format: SurfaceColorFormat, scale = 1): void {
    this._colorFormat = format;
    this._colorScale = scale;
    this._unified?.setColorScale(scale);
    for (const entry of this._instances.values()) {
      for (const draw of entry.draws) {
        draw.command.pipeline = this._program!.pipeline(draw.data.doubleSided, draw.mirrored, format);
        for (const temporal of draw.temporals.values()) {
          if (temporal.record !== undefined) {
            temporal.record.pipeline = this._program!.temporalPipeline(
              draw.data.doubleSided,
              draw.mirrored,
              format
            );
          }
        }
        for (let channel = 0; channel < 3; channel++) {
          draw.values.color[channel] = draw.data.color[channel]! * scale;
        }
        draw.uniformRevision.value++;
      }
      if (this._program !== undefined && entry.draws.length > 0) {
        this._gltfStyles.adoptColorFormat(entry.draws, this._program, format, scale);
      }
    }
  }

  /**
   * @param geometry Unpublished fixed-extent temporal owner.
   * @returns Readiness of all current and subsequent model contributions,without changing current drawing.
   * @throws Native preparation or collection retirement after candidate cleanup.
   */
  async prepareTemporal(geometry: TemporalGeometry): Promise<void> {
    this._temporalOwners.add(geometry);
    try {
      let revision: number;
      do {
        revision = this._drawsRevision;
        if (this._gltfPbrRuntime !== undefined) {
          await this._gltfPbrRuntime.prepareColorFormat(this._backend.format, true);
          if (this._hdrRequested || this._colorFormat === 'hdr') {
            await this._gltfPbrRuntime.prepareColorFormat('rgba16float', true);
          }
        }
        if (this._unified !== undefined) {
          await this._unified.prepareColorFormat(
            this._hdrRequested || this._colorFormat !== 'presentation' ? 'hdr' : 'presentation',
            true
          );
        }
        for (const entry of this._instances.values()) {
          for (const draw of entry.draws) {
            await this._loader.prepareTemporalDraw(draw, geometry);
          }
        }
      } while (revision !== this._drawsRevision);
      if (this._closed) {
        throw new Error('Models retired during temporal preparation.');
      }
    } catch (error) {
      this.releaseTemporal(geometry);
      throw error;
    }
  }

  /**
   * @param geometry Complete matching owner,or undefined for Off.
   * @returns No value;publish prepared records synchronously with the same Backend attachment transition.
   */
  adoptTemporal(geometry: TemporalGeometry | undefined): void {
    this._temporal = geometry;
    if (geometry === undefined && this._unified !== undefined && !this._closed) {
      void this._unified
        .prepareColorFormat(this._colorFormat !== 'presentation' ? 'hdr' : 'presentation', false)
        .catch(() => undefined);
    }
    for (const entry of this._instances.values()) {
      for (const draw of entry.draws) {
        draw.command.temporal = geometry === undefined ? undefined : draw.temporals.get(geometry)!.record;
      }
    }
  }

  /**
   * @param geometry Cancelled/unbound owner.
   * @returns No value;late native results cannot publish after this removal.
   */
  releaseTemporal(geometry: TemporalGeometry): void {
    this._temporalOwners.delete(geometry);
    if (this._temporal === geometry) {
      this.adoptTemporal(undefined);
    }
    for (const entry of this._instances.values()) {
      for (const draw of entry.draws) {
        const pending = draw.temporals.get(geometry);
        if (pending?.record !== undefined) {
          geometry.releaseDraw(pending.record);
        }
        draw.temporals.delete(geometry);
      }
    }
  }

  /**
   * @param id Main-allocated positive Scene identity.
   * @param configuration Admitted clone-safe source/pose.
   * @returns Immediate loading state; native loading never occupies a control RPC through completion.
   * @throws Duplicate/capacity/closed-owner errors.
   */
  create(
    id: number,
    configuration: ModelCreateConfiguration,
    group: AssetLoaderGroup = defaultAssetLoaderGroup
  ): ModelSnapshot {
    if (this._closed) {
      throw new Error('Model collection was destroyed.');
    }
    if (this._instances.has(id)) {
      throw new Error('Model identity already exists.');
    }
    if (this._instances.size >= this._resources.maximumRequests) {
      throw new Error('Model instance capacity is full.');
    }
    if (configuration.type === 'nanite') {
      throw new TypeError('Legacy manifest model type "nanite" has been retired; use "mzn".');
    }
    const nanitePbr: NanitePbrInstance | undefined =
      configuration.type === 'nanitePbr' || configuration.type === 'mzn'
        ? { controller: new AbortController() }
        : undefined;
    const gltfPbr: GltfPbrInstance | undefined =
      configuration.type === 'gltfPbr' ? { controller: new AbortController() } : undefined;
    const entry: ModelInstance = {
      id,
      loaderId: group.id,
      configuration,
      status: 'loading',
      revision: 0,
      error: undefined,
      current: undefined,
      buffers: [],
      geometry: [],
      draws: [],
      pages: undefined,
      viewUniforms: undefined,
      viewSlots: [],
      bounds: undefined,
      ...(nanitePbr === undefined ? {} : { nanitePbr }),
      ...(gltfPbr === undefined ? {} : { gltfPbr }),
    };
    this._instances.set(id, entry);
    const snapshot = createModelSnapshot(entry);
    if (nanitePbr !== undefined) {
      nanitePbr.work = this._loader.loadNanitePbr(entry, nanitePbr);
    } else if (gltfPbr !== undefined) {
      gltfPbr.work = this._loader.loadGltfPbr(entry, gltfPbr);
    } else {
      void this._loader.loadGltf(entry);
    }
    return snapshot;
  }

  /**
   * @param id Existing instance identity.
   * @param patch Admitted partial pose/visibility.
   * @returns New state after atomic transform preparation.
   * @throws Missing/terminal owner or nonrepresentable placement.
   */
  configure(id: number, patch: ModelTransformPatch): ModelSnapshot {
    const entry = this._get(id);
    const next = { ...entry.configuration, ...patch };
    if (entry.gltfPbr !== undefined) {
      if (patch.modelMatrix !== undefined || patch.scale !== undefined) {
        entry.gltfPbr.mounted?.setPlacement(next.modelMatrix, next.scale);
      }
      if (patch.show !== undefined) {
        entry.gltfPbr.mounted?.setVisible(next.show);
      }
      entry.configuration = next;
      entry.revision++;
      return createModelSnapshot(entry);
    }
    if (entry.nanitePbr !== undefined) {
      if (patch.modelMatrix !== undefined || patch.scale !== undefined) {
        throw new TypeError('Nanite placement and scale are set when adding the model.');
      }
      if (patch.show !== undefined) {
        entry.nanitePbr.mounted?.setVisible(next.show);
      }
      entry.configuration = next;
      entry.revision++;
      return createModelSnapshot(entry);
    }
    this._loader.placeGltf(entry, next);
    this._gltfTransformPass?.invalidateModelPlacement(id);
    this._refreshExplodeFrame();
    if (next.show !== entry.configuration.show) {
      for (const draw of entry.draws) {
        draw.materialToken = {};
        for (const temporal of draw.temporals.values()) {
          if (temporal.record !== undefined) {
            temporal.record.materialToken = draw.materialToken;
          }
        }
      }
    }
    entry.configuration = next;
    entry.revision++;
    return createModelSnapshot(entry);
  }

  /**
   * @param id Existing model identity.
   * @returns Explicit current model mirror.
   * @throws Missing model.
   */
  inspect(id: number): ModelSnapshot {
    return createModelSnapshot(this._get(id));
  }

  /**
   * @param id Existing model identity.
   * @returns Terminal state after cancellation/real resource retirement.
   * @throws Missing identity.
   */
  async remove(id: number): Promise<ModelSnapshot> {
    const entry = this._get(id);
    this._destruction.onModelRemoved(id);
    entry.status = 'destroyed';
    entry.revision++;
    entry.current?.cancel();
    entry.current = undefined;
    this._instances.delete(id);
    if (entry.nanitePbr !== undefined) {
      this._commands.length = 0;
      this._drawsRevision++;
      await this._loader.retireNanitePbr(entry.nanitePbr);
    } else if (entry.gltfPbr !== undefined) {
      this._commands.length = 0;
      this._drawsRevision++;
      await this._loader.retireGltfPbr(entry.gltfPbr);
    } else {
      this._loader.releaseGltf(entry);
    }
    return createModelSnapshot(entry);
  }

  /**
   * Update prepared numeric matrices only when the authoritative camera or model changes; reuse every draw packet.
   * @param camera This Scene's prepared camera, after the current system/user task phase.
   * @returns Same mutable internal command array each frame; consumed synchronously by the Backend.
   */
  prepareFrame(camera: Camera, view: FrameView = camera.frameView): readonly IndexedDraw[] {
    this._destructionFrameView = view;
    this.interactiveClusterView = camera.isNavigationView;
    this.hasOcclusionCandidates = false;
    this.hasClusterOcclusion = false;
    this._unifiedActive = false;
    this._primitiveFrame.length = 0;
    this.primitiveOccluder = undefined;
    let largestCoverage = 0;
    let primitiveCount = 0;
    this._viewUniforms?.prepareFrame(view);
    this._commands.length = 0;
    this._gltfOutlineDraws.length = 0;
    this._oitActive = false;
    this._oitDraws.length = 0;
    let hasGltfOit = false;
    for (const entry of this._instances.values()) {
      if (entry.status !== 'ready' || !entry.configuration.show) {
        continue;
      }
      if (entry.nanitePbr?.mounted !== undefined) {
        this._unifiedActive = true;
        continue;
      }
      if (entry.gltfPbr !== undefined) {
        continue;
      }
      const gltfTransformed = this._gltfTransformPass?.hasModel(entry.id) === true;
      if (entry.primitiveBatch) {
        this._primitiveFrame.push(entry);
      }
      if (this._outlineGroups.hasActiveOutlines && entry.draws.length > 0) {
        this._gltfStyles.collectOutlineDraws(entry.draws, this._gltfOutlineDraws);
      }
      for (const draw of entry.draws) {
        if (draw.styledSubDraws !== undefined) {
          draw.command.primitiveOcclusion = undefined;
          draw.command.indirect = undefined;
        } else if (draw.primitiveOcclusion !== undefined) {
          draw.command.primitiveOcclusion = draw.primitiveOcclusion;
        }
        if (draw.command.glassWinding !== undefined || draw.styleTranslucent) {
          // C3 encodeGlassCull attaches indirect args when H2 Final HZB is ready; default to non-indirect fallback.
          draw.command.indirect = undefined;
        }
        if (draw.viewRevision !== this._viewUniforms!.revision) {
          // Keep the original Float64 View*linear product; narrowing occurs only in the existing packer.
          Matrix4.multiply(
            view.relativeViewProjection,
            draw.linearWorld,
            draw.projectionValues.mvp as unknown as Matrix4
          );
          draw.projectionRevision.value++;
          draw.viewRevision = this._viewUniforms!.revision;
        }
        if (draw.styledSubDraws !== undefined) {
          for (const sub of draw.styledSubDraws) {
            if (sub.translucent) {
              hasGltfOit = true;
            }
            this._commands.push(sub.command);
          }
          continue;
        }
        // Destruction uses private degenerate indices. Keep the command in
        // the frame list so FIFO recycling can restore it during encode.
        if (draw.userStyleHidden ?? draw.styleHidden) {
          continue;
        }
        if (draw.styleTranslucent) {
          hasGltfOit = true;
        }
        if (!gltfTransformed && draw.command.glassWinding === undefined && !draw.styleTranslucent) {
          const sphere = draw.command.primitiveOcclusion!.sphere;
          const distanceSquared = Cartesian3.distanceSquared(sphere.center, view.positionWC);
          const coverage = (sphere.radius * sphere.radius) / Math.max(distanceSquared, 1e-20);
          if (coverage > largestCoverage) {
            largestCoverage = coverage;
            this.primitiveOccluder = draw.command;
          }
          primitiveCount++;
        }
        this._commands.push(draw.command);
      }
    }
    if (hasGltfOit && this._oitStage !== undefined) {
      this._oitActive = true;
    }
    if (this._gltfPbrRuntime?.hasActiveDraws) {
      this._gltfPbrRuntime.prepareFrame(view, this._colorScale, this._temporal, camera.frameView);
      if (this._gltfPbrRuntime.hasTranslucentDraws && this._oitStage !== undefined) {
        this._oitActive = true;
      }
    }
    if (this._fractureRuntime.hasActiveFractures) {
      this._fractureRuntime.prepareFrame(view, this._colorScale, this._temporal);
      void this._backend.prepareOcclusion();
      if (this._fractureRuntime.hasGlassPieces && this._oitStage !== undefined) {
        this._oitActive = true;
      }
    }
    if (this._gpuShatterPass !== undefined && this._gpuShatterPass.hasActiveSession) {
      this._gpuShatterPass.prepareFrame(
        view,
        this._colorScale,
        this._explodeOriginEcef,
        this._unified?.getStatefulSimulationFrame()?.timeSeconds ?? 0
      );
      void this._backend.ensureSharedHzbReady();
      if (this._oitStage !== undefined) {
        this._oitActive = true;
      }
    }
    if (this._unified !== undefined && this._unified.hasMountedTiles) {
      this._unifiedActive ||= this._unified.hasActiveInstances;
      if (this._unifiedActive) {
        this._unified.prepareFrame(camera, view);
        this.interactiveClusterView = this._unified.interactiveClusterView;
        this.hasClusterOcclusion = this._unified.hasActiveInstances;
        if (this._unified.hasGlass && this._oitStage !== undefined) {
          this._oitActive = true;
        }
      }
    }
    if (primitiveCount <= 1) {
      this.primitiveOccluder = undefined;
    }
    if (this._oitActive) {
      this._oitIdleFrames = 0;
      let write = 0;
      for (const draw of this._commands) {
        if (draw.glassWinding === undefined) {
          this._commands[write++] = draw;
        } else {
          this._oitDraws.push(draw);
        }
      }
      this._commands.length = write;
    } else if (++this._oitIdleFrames >= 120) {
      // Hysteresis grace window avoids thrashing ~132 MiB OIT screen buffers when glass briefly leaves the frustum.
      this._oitIdleFrames = 0;
      this._oitStage?.releaseScreen();
    }
    return this._commands;
  }

  encodePick(pick: import('../picking/PickPass.js').PickDraws): void {
    const submitted = new Set([...this._commands, ...this._oitDraws]);
    // Run fullscreen Nanite VisBuffer pick first (depthCompare: 'always') so foreground opaque/glass
    // fracture shards can overwrite background wall IDs via Reverse-Z depthCompare: 'greater-equal'.
    if (this._unifiedActive && this._unified !== undefined && this._unified.hasMountedTiles) {
      this._unified.encodePick(pick);
    }
    if (this._fractureRuntime.hasActiveFractures) {
      this._fractureRuntime.encodePick(pick);
    }
    for (const entry of this._instances.values()) {
      if (entry.status !== 'ready' || !entry.configuration.show) {
        continue;
      }
      for (const draw of entry.draws) {
        const data = draw.data;
        const mode = data.doubleSided ? 2 : draw.mirrored ? 1 : 0;
        const resolveGltf = (_placement: number, _index: number, vertex: number) => {
          const id = draw.geometry.featureIds?.[vertex];
          const metadata =
            id !== undefined && id !== data.nullFeatureId && draw.geometry.propertyTable
              ? propertyRow(draw.geometry.propertyTable, id)
              : data.metadata;
          return {
            kind: 'gltf' as const,
            modelId: entry.id,
            ...(data.sourceNode === undefined ? {} : { sourceNode: data.sourceNode }),
            ...(data.sourceMesh === undefined ? {} : { sourceMesh: data.sourceMesh }),
            sourcePrimitive: data.sourcePrimitive ?? data.geometry,
            ...(id === undefined || id === data.nullFeatureId ? {} : { featureId: id }),
            ...(metadata === undefined ? {} : { metadata }),
          };
        };
        if (draw.styledSubDraws !== undefined) {
          for (const sub of draw.styledSubDraws) {
            if (submitted.has(sub.command)) {
              pick.model(sub.command, mode, resolveGltf);
            }
          }
          continue;
        }
        if (!submitted.has(draw.command)) {
          continue;
        }
        pick.model(draw.command, mode, resolveGltf);
      }
    }
  }

  hasClusterOcclusion = false;
  interactiveClusterView = false;
  get ownsClusterHzb(): boolean {
    return this._unifiedActive;
  }
  get ownsClusterVisBuffer(): boolean {
    return this._unifiedActive && Boolean(this._unified?.ownsClusterVisBuffer);
  }
  get clusterOcclusionRevision(): number | undefined {
    return this._unifiedActive ? this._unified!.clusterOcclusionRevision : undefined;
  }
  get hasDynamicTransformMotion(): boolean {
    // Unified Nanite encodes exact per-pixel motion vectors for opaque transforms (drawTemporalCluster)
    // and per-feature negative Reverse-Z depth flags for moving glass (collectNaniteCluster), so only
    // non-Nanite glTF dynamic transforms need to force whole-screen non-stationary TAA.
    return (
      this._gltfTransformMoved || this._gltfStyleMutated || this._gltfPbrRuntime?.hasDynamicMotion === true
    );
  }
  get opaqueDepthRevision(): number {
    return (
      this._drawsRevision +
      (this.clusterOcclusionRevision ?? 0) +
      (this._gltfPbrRuntime?.opaqueRevision ?? 0) +
      this._fractureRuntime.opaqueRevision +
      this._dynamicOpaqueRevision
    );
  }
  get depthContentRevision(): number {
    return this.opaqueDepthRevision;
  }
  prepareClusterVisibility(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    sharedHzb: SharedHzbHistoryContext
  ): boolean {
    return this._unified!.prepareClusterVisibility(encoder, depth, frameView, sharedHzb);
  }
  buildClusterRecovery(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    currentHzbView: GPUTextureView,
    currentHzbMipCount: number
  ): void {
    this._unified!.buildClusterRecovery(encoder, depth, frameView, currentHzbView, currentHzbMipCount);
  }
  encodeGlassCull(
    encoder: GPUCommandEncoder,
    finalHzbView: GPUTextureView,
    depth?: SceneDepthSnapshot,
    frameView?: FrameView,
    runNaniteGlass = true,
    occlusion?: OcclusionPass
  ): void {
    if (runNaniteGlass && this._unifiedActive && this._unified !== undefined) {
      this._unified.encodeGlassCull(encoder, finalHzbView);
    }
    if (depth === undefined || frameView === undefined) {
      return;
    }
    // Phase C3: 262k GPU shatter glass shards cull on H2 Final HZB before Glass OIT.
    if (this._gpuShatterPass !== undefined && this._gpuShatterPass.hasActiveSession) {
      this._gpuShatterPass.encodeVisibilityCull(encoder, finalHzbView, depth.width, depth.height, true);
    }
    // Phase C3: FeatureFractureRuntime glass shard pieces cull & index compact on H2 Final HZB.
    if (this._fractureRuntime.hasGlassPieces) {
      this._fractureRuntime.encodeOcclusionGlass(encoder, frameView, depth, finalHzbView);
    }
    if (occlusion === undefined) {
      return;
    }
    let glassPass: GPUComputePassEncoder | undefined;
    // Phase C3: Translucent PBR (`BLEND` / `transmission`) cull on H2 Final HZB.
    if (this._gltfPbrRuntime?.hasTranslucentDraws) {
      glassPass ??= encoder.beginComputePass({ label: 'scene.occlusion.forwardGlass' });
      this._gltfPbrRuntime.encodeOcclusionGlass(glassPass, occlusion, frameView, depth, finalHzbView);
    }
    if (this._oitDraws.length === 0) {
      glassPass?.end();
      return;
    }
    for (const entry of this._primitiveFrame) {
      const batch = entry.primitiveBatch!;
      const dynBounds = this._gltfTransformPass?.getModelDynamicBounds(entry.id);
      if (dynBounds !== undefined) {
        const rows = (batch.dynGlassRows ??= new Float32Array(
          entry.draws.length * DYNAMIC_PRIMITIVE_ROW_FLOATS
        ));
        const words = new Uint32Array(rows.buffer);
        let entryHasGlass = false;
        for (let i = 0; i < entry.draws.length; i++) {
          const draw = entry.draws[i]!;
          const cmd = draw.command;
          const occ = cmd.primitiveOcclusion;
          const isGlassDraw =
            draw.styledSubDraws === undefined &&
            !(draw.userStyleHidden ?? draw.styleHidden) &&
            (cmd.glassWinding !== undefined || draw.styleTranslucent === true);
          if (!isGlassDraw || !occ) {
            occlusion.packDynamicRow(
              rows,
              words,
              i,
              frameView.relativeViewProjection,
              frameView.positionWC,
              draw.world,
              depth.width,
              depth.height,
              0,
              0,
              0,
              0
            );
            continue;
          }
          entryHasGlass = true;
          cmd.indirect = occ.indirect;
          occlusion.packDynamicRow(
            rows,
            words,
            i,
            frameView.relativeViewProjection,
            frameView.positionWC,
            draw.world,
            depth.width,
            depth.height,
            cmd.indexCount,
            cmd.firstIndex ?? 0,
            0,
            i * 16 + dynBounds.currBank * 8
          );
        }
        if (entryHasGlass) {
          glassPass ??= encoder.beginComputePass({ label: 'scene.occlusion.forwardGlass' });
          occlusion.maskDynamicPrimitivesGlass(glassPass, finalHzbView, batch, dynBounds.buffer, rows);
        }
        continue;
      }

      const rows = (batch.glassRows ??= new Float32Array(entry.draws.length * 8));
      const words = new Uint32Array(rows.buffer);
      let entryHasGlass = false;
      for (let i = 0; i < entry.draws.length; i++) {
        const draw = entry.draws[i]!;
        const cmd = draw.command;
        const occ = cmd.primitiveOcclusion;
        const isGlassDraw =
          draw.styledSubDraws === undefined &&
          !(draw.userStyleHidden ?? draw.styleHidden) &&
          (cmd.glassWinding !== undefined || draw.styleTranslucent === true);
        const at = i * 8;
        if (!isGlassDraw || !occ) {
          words[at + 5] = 0;
          continue;
        }
        entryHasGlass = true;
        cmd.indirect = occ.indirect;
        const p = occlusion.project(occ.sphere, frameView, depth.width, depth.height);
        for (let j = 0; j < 5; j++) {
          rows[at + j] = p[j]!;
        }
        words[at + 5] = cmd.indexCount;
        words[at + 6] = 0;
        words[at + 7] = (cmd.firstIndex ?? 0) >>> 0;
      }
      if (entryHasGlass) {
        glassPass ??= encoder.beginComputePass({ label: 'scene.occlusion.forwardGlass' });
        occlusion.maskPrimitivesGlass(glassPass, finalHzbView, batch, rows);
      }
    }
    glassPass?.end();
  }
  encodeVisMain(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    temporal: TemporalGeometry | undefined,
    reusingVisibility: boolean,
    preserveDepth = false
  ): void {
    this._unified!.encodeVisMain(encoder, depth, frameView, temporal, reusingVisibility, preserveDepth);
  }
  encodeVisPost(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void {
    this._unified!.encodeVisPost(encoder, depth);
  }
  encodeVisClassify(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void {
    this._unified!.encodeVisClassify(encoder, depth);
  }

  encodePrimitiveOcclusionMain(
    encoder: GPUCommandEncoder,
    stage: OcclusionPass,
    view: FrameView,
    depth: SceneDepthSnapshot,
    sharedHzb: SharedHzbHistoryContext
  ): boolean {
    let anyMasked = false;
    const historyValid = sharedHzb.historyValid;
    let primPass: GPUComputePassEncoder | undefined;

    for (const entry of this._primitiveFrame) {
      const batch = entry.primitiveBatch!;
      const dynBounds = this._gltfTransformPass?.getModelDynamicBounds(entry.id);
      if (dynBounds !== undefined) {
        const rows = (batch.dynMainRows ??= new Float32Array(
          entry.draws.length * DYNAMIC_PRIMITIVE_ROW_FLOATS
        ));
        const words = new Uint32Array(rows.buffer);
        const canUseHistory = historyValid && dynBounds.prevBank >= 0;
        const bank = canUseHistory ? dynBounds.prevBank : dynBounds.currBank;
        const projVp = canUseHistory ? sharedHzb.prevRelativeViewProjection : view.relativeViewProjection;
        const projEye = canUseHistory ? sharedHzb.prevCameraWC : view.positionWC;
        let entryHasMask = false;
        for (let i = 0; i < entry.draws.length; i++) {
          const draw = entry.draws[i]!;
          const cmd = draw.command;
          const occ = cmd.primitiveOcclusion;
          if (!occ || !cmd.indirect || cmd.glassWinding !== undefined || draw.styleTranslucent) {
            stage.packDynamicRow(rows, words, i, projVp, projEye, draw.world, depth.width, depth.height, 0, 0, 0, 0);
            continue;
          }
          entryHasMask = true;
          stage.packDynamicRow(
            rows,
            words,
            i,
            projVp,
            projEye,
            draw.world,
            depth.width,
            depth.height,
            cmd.indexCount,
            cmd.firstIndex ?? 0,
            canUseHistory ? 1 : 2,
            i * 16 + bank * 8
          );
        }
        if (entryHasMask) {
          primPass ??= encoder.beginComputePass({ label: 'scene.occlusion.forwardMain' });
          stage.maskDynamicPrimitivesMain(primPass, sharedHzb.historyHzbView, batch, dynBounds.buffer, rows);
          if (canUseHistory) {
            anyMasked = true;
          }
        }
        continue;
      }

      const words = new Uint32Array(batch.rows.buffer);
      let entryHasMask = false;
      for (let i = 0; i < entry.draws.length; i++) {
        const draw = entry.draws[i]!;
        const cmd = draw.command;
        const occ = cmd.primitiveOcclusion;
        const at = i * 8;
        if (!occ || !cmd.indirect || cmd.glassWinding !== undefined || draw.styleTranslucent) {
          words[at + 5] = 0;
          continue;
        }
        entryHasMask = true;
        // Project against previous frame pose when History HZB is valid; otherwise current pose for frustum cull.
        const p = historyValid
          ? stage.project(
              occ.sphere,
              view,
              depth.width,
              depth.height,
              sharedHzb.prevRelativeViewProjection,
              sharedHzb.prevCameraWC
            )
          : stage.project(occ.sphere, view, depth.width, depth.height);
        for (let j = 0; j < 5; j++) {
          batch.rows[at + j] = p[j]!;
        }
        const c = occ.sphere.center;
        const e = view.positionWC;
        const enclosing =
          (c.x - e.x) ** 2 + (c.y - e.y) ** 2 + (c.z - e.z) ** 2 <= occ.sphere.radius ** 2;
        words[at + 5] = cmd.indexCount;
        words[at + 6] = (historyValid ? 1 : 0) | (enclosing ? 2 : 0);
        words[at + 7] = (cmd.firstIndex ?? 0) >>> 0;
      }
      if (entryHasMask) {
        primPass ??= encoder.beginComputePass({ label: 'scene.occlusion.forwardMain' });
        stage.maskPrimitivesMain(primPass, sharedHzb.historyHzbView, batch, batch.rows);
        if (historyValid) {
          anyMasked = true;
        }
      }
    }

    if (this._gltfPbrRuntime?.hasOpaqueDraws) {
      primPass ??= encoder.beginComputePass({ label: 'scene.occlusion.forwardMain' });
      if (this._gltfPbrRuntime.encodeOcclusionMain(primPass, stage, view, depth, sharedHzb)) {
        anyMasked = true;
      }
    }
    primPass?.end();

    if (this._fractureRuntime.hasOpaquePieces) {
      if (this._fractureRuntime.encodeOcclusionMain(encoder, view, depth, sharedHzb)) {
        anyMasked = true;
      }
    }
    return anyMasked;
  }

  encodePrimitiveOcclusionPost(
    encoder: GPUCommandEncoder,
    stage: OcclusionPass,
    view: FrameView,
    depth: SceneDepthSnapshot,
    currentHzbView: GPUTextureView
  ): void {
    let primPass: GPUComputePassEncoder | undefined;
    for (const entry of this._primitiveFrame) {
      const batch = entry.primitiveBatch!;
      const dynBounds = this._gltfTransformPass?.getModelDynamicBounds(entry.id);
      if (dynBounds !== undefined) {
        const rows = (batch.dynPostRows ??= new Float32Array(
          entry.draws.length * DYNAMIC_PRIMITIVE_ROW_FLOATS
        ));
        const words = new Uint32Array(rows.buffer);
        let entryHasMask = false;
        for (let i = 0; i < entry.draws.length; i++) {
          const draw = entry.draws[i]!;
          const cmd = draw.command;
          const occ = cmd.primitiveOcclusion;
          if (!occ || !cmd.indirect || cmd.glassWinding !== undefined || draw.styleTranslucent) {
            stage.packDynamicRow(
              rows,
              words,
              i,
              view.relativeViewProjection,
              view.positionWC,
              draw.world,
              depth.width,
              depth.height,
              0,
              0,
              0,
              0
            );
            continue;
          }
          entryHasMask = true;
          stage.packDynamicRow(
            rows,
            words,
            i,
            view.relativeViewProjection,
            view.positionWC,
            draw.world,
            depth.width,
            depth.height,
            cmd.indexCount,
            cmd.firstIndex ?? 0,
            0,
            i * 16 + dynBounds.currBank * 8
          );
        }
        if (entryHasMask) {
          primPass ??= encoder.beginComputePass({ label: 'scene.occlusion.forwardPost' });
          stage.maskDynamicPrimitivesPost(primPass, currentHzbView, batch, dynBounds.buffer, rows);
        }
        continue;
      }

      const postWords = new Uint32Array(batch.postRows.buffer);
      let entryHasMask = false;
      for (let i = 0; i < entry.draws.length; i++) {
        const draw = entry.draws[i]!;
        const cmd = draw.command;
        const occ = cmd.primitiveOcclusion;
        const at = i * 8;
        if (!occ || !cmd.indirect || cmd.glassWinding !== undefined || draw.styleTranslucent) {
          postWords[at + 5] = 0;
          continue;
        }
        entryHasMask = true;
        const p = stage.project(occ.sphere, view, depth.width, depth.height);
        for (let j = 0; j < 5; j++) {
          batch.postRows[at + j] = p[j]!;
        }
        postWords[at + 5] = cmd.indexCount;
        postWords[at + 6] = 0;
        postWords[at + 7] = (cmd.firstIndex ?? 0) >>> 0;
      }
      if (entryHasMask) {
        primPass ??= encoder.beginComputePass({ label: 'scene.occlusion.forwardPost' });
        stage.maskPrimitivesPost(primPass, currentHzbView, batch, batch.postRows);
      }
    }
    if (this._gltfPbrRuntime?.hasOpaqueDraws) {
      primPass ??= encoder.beginComputePass({ label: 'scene.occlusion.forwardPost' });
      this._gltfPbrRuntime.encodeOcclusionPost(primPass, stage, view, depth, currentHzbView);
    }
    primPass?.end();

    if (this._fractureRuntime.hasOpaquePieces) {
      this._fractureRuntime.encodeOcclusionPost(encoder, view, depth, currentHzbView);
    }
  }

  encodeGlass(
    encoder: GPUCommandEncoder,
    view: GPURenderPassColorAttachment['view'],
    format: GPUTextureFormat,
    depth: SceneDepthSnapshot,
    temporal: TemporalGeometry | undefined
  ): void {
    if (!this._oitActive) {
      return;
    }
    const stage = this._oitStage!;
    const pass = stage.begin(encoder, view, format, depth);
    let previous: IndexedDraw['bindings'] | undefined;
    for (const draw of this._oitDraws) {
      if (draw.bindings !== previous) {
        draw.bindings.writeUniforms();
        previous = draw.bindings;
      }
      stage.drawIndexed(pass, draw);
    }
    if (this._unifiedActive && this._oitStage?.collectBindGroup !== undefined) {
      this._unified!.encodeGlass(pass, format, this._oitStage.collectBindGroup, temporal);
    }
    if (this._gltfPbrRuntime?.hasTranslucentDraws && this._oitStage?.collectBindGroup !== undefined) {
      this._gltfPbrRuntime.encodeGlass(pass, format, this._oitStage.collectBindGroup);
    }
    if (this._fractureRuntime.hasGlassPieces && this._oitStage?.collectBindGroup !== undefined) {
      this._fractureRuntime.encodeGlass(pass, format, this._oitStage.collectBindGroup);
    }
    if (
      this._gpuShatterPass !== undefined &&
      this._gpuShatterPass.hasActiveSession &&
      this._oitStage?.collectBindGroup !== undefined
    ) {
      this._gpuShatterPass.encodeGlass(pass, format, this._oitStage.collectBindGroup);
    }
    pass.end();
    // Unified Nanite moving glass and fracture glass shards both tag their own negative Reverse-Z depth sign bit
    // so intact 528m building curtain walls retain full static-glass TAA without flickering; only glTF needs full-screen fallback.
    const fullScreenDynamicGlass = this._gltfTransformMoved || this._gltfStyleMutated;
    stage.resolve(encoder, temporal?.history, fullScreenDynamicGlass);
  }

  encodeOverlay(
    encoder: GPUCommandEncoder,
    view: GPURenderPassColorAttachment['view'],
    _format: GPUTextureFormat,
    depth: SceneDepthSnapshot
  ): void {
    if (!this._outlineGroups.hasActiveOutlines) {
      this._outlinePass?.releaseScreen();
      return;
    }
    this._outlinePass?.encode(
      encoder,
      view,
      depth,
      this._outlineGroups,
      this._unifiedActive ? this._unified : undefined,
      this._gltfOutlineDraws
    );
  }

  /** Visible Native owners encode their selection and GPU per-feature transforms before the shared surface pass. */
  encode(encoder: GPUCommandEncoder): void {
    const applied = this._destruction.applyPendingForFrame();

    if (applied) {
      if (this._fractureRuntime.hasActiveFractures && this._destructionFrameView !== undefined) {
        this._fractureRuntime.prepareFrame(this._destructionFrameView, this._colorScale, this._temporal);
        void this._backend.prepareOcclusion();
      }

      if (
        this._oitStage !== undefined &&
        (this._fractureRuntime.hasGlassPieces || this._unified?.hasGlass === true)
      ) {
        this._oitActive = true;
        this._oitIdleFrames = 0;
      }
    }

    // P1-6: Execute pending GPU shatter clear strictly BEFORE `_unified.encode()` emits same-frame spawn events.
    if (this._gpuShatterPass !== undefined) {
      this._gpuShatterPass.encodePendingReset(encoder);
    }
    this._gltfTransformMoved = false;
    if (this._unifiedActive) {
      this._unified!.encode(encoder);
    }
    if (this._gltfPbrRuntime?.hasActiveDraws) {
      this._gltfPbrRuntime.encode(encoder);
    }
    if (this._gpuShatterPass !== undefined) {
      this._gpuShatterPass.encodeCompute(encoder, this._unified?.getStatefulSimulationFrame());
    }
    if (this._gltfTransformPass !== undefined && this._gltfTransformPass.activeModelCount > 0) {
      this._gltfTransformMoved = this._gltfTransformPass.encode(
        encoder,
        this._explodeOptions,
        this._explodeOriginEcef,
        this._explodeUpEcef,
        this._explodeLayerScale,
        performance.now()
      );
      if (this._gltfTransformMoved) {
        this._dynamicOpaqueRevision++;
      }
    }
    if (this._gltfStyleMutated) {
      this._dynamicOpaqueRevision++;
    }
    if (this._fractureRuntime.hasActiveFractures) {
      this._fractureRuntime.encodePhysics(encoder, performance.now());
    }
  }

  encodeSurface(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    temporal: TemporalGeometry | undefined,
    phase: NaniteSurfacePhase = 'all'
  ): void {
    if (this._unifiedActive && (phase === 'resolve' || phase === 'all' || phase === 'post' || !this._unified!.ownsClusterVisBuffer)) {
      this._unified!.encodeSurface(pass, colorFormat, temporal, phase);
    }
    // P0-B unified frame graph: PBR OPAQUE/MASK & opaque fracture run Two-Pass Main (R1) + Post (R4).
    if (phase !== 'resolve') {
      const forwardPhase = phase === 'post' ? 'post' : phase === 'main' ? 'main' : 'all';
      if (this._gltfPbrRuntime?.hasOpaqueDraws) {
        this._gltfPbrRuntime.encodeSurface(pass, colorFormat, temporal, forwardPhase);
      }
      if (this._fractureRuntime.hasOpaquePieces) {
        this._fractureRuntime.encodeOpaque(pass, colorFormat, temporal, forwardPhase);
      }
    }
  }

  settle(submitted: boolean): void {
    this._gltfStyleMutated = false;
    if (this._unifiedActive) {
      this._unified!.settle(submitted);
    }
    this._gltfPbrRuntime?.settle(submitted);
    this._oitStage?.settle(submitted);
    this._gltfTransformPass?.settle(submitted);
    this._fractureRuntime.settle(submitted);
    this._gpuShatterPass?.settle(submitted);
    this._destruction.settle(submitted);
    this._destructionFrameView = undefined;
  }

  /** Configure scene-wide GPU explode effect across both unified Nanite tiles and ordinary static glTF models. */
  async setExplodeEffect(options: NormalizedModelExplodeOptions | undefined): Promise<void> {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    this._explodeOptions = options;
    this._computeExplodeFrame();
    if (this._unified !== undefined) {
      await this._unified.setExplodeEffect(
        options,
        this._explodeOriginEcef,
        this._explodeUpEcef,
        this._explodeLayerScale
      );
    }
    for (const entry of Array.from(this._instances.values())) {
      if (this._isUnifiedNanite(entry) || entry.gltfPbr !== undefined || entry.status !== 'ready') {
        continue;
      }
      await this._syncGltfTransforms(entry, false);
    }
  }

  /**
   * Compile and activate a custom stateless FeatureTransformProgram across Nanite MZTT and static glTF models.
   * Rejects atomically with user-mapped WGSL compilation diagnostics without disrupting any currently active program.
   */
  async createFeatureTransformProgram(
    programId: number,
    options: NormalizedFeatureTransformProgramOptions
  ): Promise<void> {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    if (this._unified === undefined && this._unifiedPreparing !== undefined) {
      await this._unifiedPreparing.catch(() => undefined);
      if (this._closed) {
        throw new Error('Model collection is destroyed.');
      }
    }
    const prevOptions = this._customProgramOptions;
    this._computeExplodeFrame(options);
    let compiledAny = false;
    let compiledUnified: NaniteUnifiedRuntime | undefined;
    let gltfPass: GltfFeatureTransformPass | undefined;
    const hasReadyGltf = Array.from(this._instances.values()).some(
      (e) => !this._isUnifiedNanite(e) && e.gltfPbr === undefined && e.status === 'ready'
    );
    try {
      if (this._unified !== undefined) {
        await this._unified.setFeatureTransformProgram(
          options,
          this._explodeOriginEcef,
          this._explodeUpEcef,
          this._explodeLayerScale
        );
        compiledAny = true;
        compiledUnified = this._unified;
      }
      if (hasReadyGltf || !compiledAny) {
        gltfPass = await this._ensureGltfTransformPass();
        await gltfPass.setCustomProgram(options);
        compiledAny = true;
      }
    } catch (error) {
      // Restore compute frame for the preserved previous program before propagating compilation diagnostics.
      this._computeExplodeFrame(prevOptions);
      throw error;
    }
    this._customProgramId = programId;
    this._customProgramOptions = options;
    this._unifiedAppliedRuntime = compiledUnified;
    this._unifiedAppliedProgramId = compiledUnified !== undefined ? programId : 0;
    const wantsGpuShatter =
      options.mode === 'stateful' &&
      options.uniformLayout.byteLength >= MASS_DESTRUCTION_UNIFORM_BYTES &&
      options.id.startsWith('mass-destruction:');
    if (wantsGpuShatter) {
      this._gpuShatterPass ??= new GpuShatterPass(this._backend);
      this._gpuShatterPass.setWindHub(this._windHub);
      this._gpuShatterPass.clear();
      const spawnBuf = this._gpuShatterPass.ensureReady();
      this._destruction.syncGpuShatterMaterialTable();
      this._unified?.setShatterSpawnBuffer(spawnBuf);
    } else {
      this._unified?.setShatterSpawnBuffer(undefined);
      this._gpuShatterPass?.clear();
    }
    if (compiledUnified === undefined && this._unified !== undefined) {
      await this._syncUnifiedCustomProgram(this._unified);
    }
    for (const entry of Array.from(this._instances.values())) {
      if (this._isUnifiedNanite(entry) || entry.gltfPbr !== undefined || entry.status !== 'ready') {
        continue;
      }
      this._gltfStyleMutated = true;
      await this._syncGltfTransforms(entry, false);
    }
  }

  /** Patch uniforms, Float64 origin anchor, boundsPolicy, or enabled flag on the currently active custom program. */
  async updateFeatureTransformProgram(programId: number, patch: FeatureTransformProgramPatch): Promise<void> {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    if (this._customProgramOptions === undefined || this._customProgramId !== programId) {
      return;
    }
    const cur = this._customProgramOptions;
    const nextOrigin =
      patch.originEcef === undefined
        ? cur.originEcef
        : patch.originEcef === null
          ? undefined
          : patch.originEcef;
    const nextOptions: NormalizedFeatureTransformProgramOptions = Object.freeze({
      ...cur,
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.paused === undefined ? {} : { paused: patch.paused }),
      ...(patch.uniformBytes === undefined
        ? {}
        : { initialUniformBytes: new Uint8Array(patch.uniformBytes) }),
      ...(nextOrigin === undefined ? { originEcef: undefined } : { originEcef: nextOrigin }),
      ...(patch.boundsPolicy === undefined ? {} : { boundsPolicy: patch.boundsPolicy }),
    });
    this._customProgramOptions = nextOptions;
    this._computeExplodeFrame(nextOptions);
    if (this._unifiedProgramApplying !== undefined) {
      await this._unifiedProgramApplying.catch(() => undefined);
      if (this._closed || this._customProgramId !== programId) {
        return;
      }
    }
    if (this._unified !== undefined) {
      await this._unified.updateFeatureTransformProgram(patch);
      this._unified.updateExplodeFrame(this._explodeOriginEcef, this._explodeUpEcef, this._explodeLayerScale);
    }
    if (this._gltfTransformPass !== undefined) {
      const changed = this._gltfTransformPass.updateCustomProgram(patch);
      if (changed) {
        this._gltfStyleMutated = true;
      }
    }
    if (patch.enabled !== undefined) {
      for (const entry of Array.from(this._instances.values())) {
        if (this._isUnifiedNanite(entry) || entry.gltfPbr !== undefined || entry.status !== 'ready') {
          continue;
        }
        await this._syncGltfTransforms(entry, false);
      }
    }
  }

  /** Destroy a custom FeatureTransformProgram; only clears GPU state if this program is the currently active owner. */
  async destroyFeatureTransformProgram(programId: number): Promise<void> {
    if (this._closed || this._customProgramId !== programId) {
      return;
    }
    this._customProgramId = 0;
    this._customProgramOptions = undefined;
    this._unifiedAppliedRuntime = undefined;
    this._unifiedAppliedProgramId = 0;
    this._unifiedProgramApplying = undefined;
    this._unified?.setShatterSpawnBuffer(undefined);
    this._gpuShatterPass?.clear();
    this._computeExplodeFrame();
    if (this._unified !== undefined) {
      await this._unified.clearFeatureTransformProgram();
    }
    if (this._gltfTransformPass !== undefined) {
      if (this._gltfTransformPass.clearCustomProgram()) {
        this._gltfStyleMutated = true;
      }
    }
    for (const entry of Array.from(this._instances.values())) {
      if (this._isUnifiedNanite(entry) || entry.gltfPbr !== undefined || entry.status !== 'ready') {
        continue;
      }
      await this._syncGltfTransforms(entry, false);
    }
  }

  /** Inspect live Scene Worker diagnostics for an active FeatureTransformProgram across Nanite and glTF. */
  inspectFeatureTransformProgram(programId: number): FeatureTransformProgramRuntimeSnapshot | null {
    if (this._closed || this._customProgramOptions === undefined || this._customProgramId !== programId) {
      return null;
    }
    const naniteSnap = this._unified?.inspectFeatureTransformProgram(programId) ?? null;
    const gltfSnap =
      this._gltfTransformPass !== undefined && this._gltfTransformPass.activeModelCount > 0
        ? this._gltfTransformPass.inspectCustomProgram(programId)
        : null;
    const shatterStats =
      this._gpuShatterPass !== undefined && this._gpuShatterPass.hasActiveSession
        ? this._gpuShatterPass.getStats()
        : undefined;
    const withShatter = (
      base: FeatureTransformProgramRuntimeSnapshot
    ): FeatureTransformProgramRuntimeSnapshot =>
      shatterStats === undefined
        ? base
        : Object.freeze({
            ...base,
            gpuShatteredPanels: shatterStats.spawnedPanels,
            gpuActiveShards: shatterStats.activeShards,
          });
    if (naniteSnap !== null && gltfSnap !== null) {
      const rank = (s: FeatureTransformSleepState): number =>
        s === 'active' ? 3 : s === 'sleepPending' ? 2 : s === 'preparing' ? 1 : 0;
      const mergedSleep =
        rank(naniteSnap.sleepState) >= rank(gltfSnap.sleepState)
          ? naniteSnap.sleepState
          : gltfSnap.sleepState;
      return withShatter(
        Object.freeze({
          id: programId,
          label: naniteSnap.label,
          mode: naniteSnap.mode,
          enabled: naniteSnap.enabled,
          paused: naniteSnap.paused,
          sleepState: mergedSleep,
          simulationTick: Math.max(naniteSnap.simulationTick, gltfSnap.simulationTick),
          wakeRevision: Math.max(naniteSnap.wakeRevision, gltfSnap.wakeRevision),
          activeCount: naniteSnap.activeCount + gltfSnap.activeCount,
          dispatchCount: naniteSnap.dispatchCount + gltfSnap.dispatchCount,
          refitCount: naniteSnap.refitCount + gltfSnap.refitCount,
        })
      );
    }
    if (naniteSnap !== null) {
      return withShatter(naniteSnap);
    }
    if (gltfSnap !== null) {
      return gltfSnap;
    }
    const fallbackGltf = this._gltfTransformPass?.inspectCustomProgram(programId) ?? null;
    if (fallbackGltf !== null) {
      return fallbackGltf;
    }
    return Object.freeze({
      id: programId,
      label: this._customProgramOptions.id,
      mode: this._customProgramOptions.mode,
      enabled: this._customProgramOptions.enabled,
      paused: this._customProgramOptions.paused,
      sleepState: 'preparing',
      simulationTick: 0,
      wakeRevision: 1,
      activeCount: 0,
      dispatchCount: 0,
      refitCount: 0,
    });
  }

  /** Bind or detach the authoritative SceneWindHub so GPU shatter shards sample `@group(1)` CFD wind. */
  setWindHub(hub: SceneWindHub | undefined): void {
    this._windHub = hub;
    this._gpuShatterPass?.setWindHub(hub);
  }

  /** Inspect live Scene Worker fracture pool, active shards, and auto-sleep status. */
  inspectFractures(): FeatureFractureRuntimeSnapshot {
    return this._destruction.inspectFractures();
  }

  /** Upsert a live physics field (radial blast, vortex, wind, gravity well) acting on rigid-body shards. */
  setPhysicsField(field: NormalizedPhysicsFieldDesc): void {
    this._destruction.setPhysicsField(field);
  }

  /** Remove one active physics field by id. */
  removePhysicsField(fieldId: number): void {
    this._destruction.removePhysicsField(fieldId);
  }

  /** Remove all active physics fields. */
  clearPhysicsFields(): void {
    this._destruction.clearPhysicsFields();
  }

  /** Configure impact-driven automatic secondary fracturing thresholds and rate limits. */
  setImpactFractureConfig(config: NormalizedImpactFractureConfig): void {
    this._destruction.setImpactFractureConfig(config);
  }

  /** Apply authoritative main-thread destruction material registry & binding sync (zero per-frame IPC). */
  syncDestructionMaterials(payload: DestructionMaterialSyncPayload): void {
    this._destruction.syncDestructionMaterials(payload);
  }

  /** Set world downward gravity magnitude in m/s² for rigid-body fracture simulation (default 9.81). */
  setPhysicsGravity(gravity: number): void {
    this._destruction.setPhysicsGravity(gravity);
  }

  /**
   * Switch active destruction physics backend between `'gpu'` (full-featured native refresh-rate GPU
   * Compute solver, default) and `'wasm-rapier'` (Resource Worker Rapier3D WASM rigid-body solver).
   */
  async setPhysicsBackend(backend: FracturePhysicsBackendMode): Promise<void> {
    await this._destruction.setPhysicsBackend(backend);
  }

  /** Query intact building features inside a 3D sphere, cylinder, or horizontal slab volume. */
  async queryFeaturesInVolume(
    query: NormalizedDestructionVolumeQuery
  ): Promise<readonly SpatialFeatureCandidate[]> {
    return await this._destruction.queryFeaturesInVolume(query);
  }

  /**
   * Batch-fracture architectural features inside a 3D volume, optionally triggering a physics field
   * (e.g. artillery blast) and evaluating local structural support collapse.
   */
  async fractureInVolume(options: NormalizedBatchFractureVolumeOptions): Promise<BatchFractureVolumeResult> {
    return await this._destruction.fractureInVolume(options);
  }

  /** Revoke outstanding fracture requests and clear only runtime-owned masks. */
  async clearFractures(modelId?: number): Promise<void> {
    await this._destruction.clearFractures(modelId);
  }

  /** Programmatically fracture a feature, primitive, or component target without screen picking. */
  async fractureFeature(
    target: NormalizedModelStyleTarget,
    options: NormalizedFeatureFractureOptions
  ): Promise<FeatureFractureResult | null> {
    return await this._destruction.fractureFeature(target, options);
  }

  /**
   * Real-time fracture driven by a ScenePickResult + optional camera pick ray.
   * Supports Unified MZTT Nanite features, static glTF primitives/features, and secondary shard fracture.
   */
  async fractureFromPick(
    hit: ScenePickResult,
    ray: { readonly origin: Cartesian3; readonly direction: Cartesian3 } | undefined,
    options: NormalizedFeatureFractureOptions,
    resolvedMzft?: { readonly set: number; readonly localId: number }
  ): Promise<FeatureFractureResult | null> {
    return await this._destruction.fractureFromPick(hit, ray, options, resolvedMzft);
  }

  /**
   * Apply incremental feature/primitive/component/model style patches across one or more models.
   * Works seamlessly for both unified MZTT Nanite models and static glTF models (and queues if still loading).
   */
  async setFeatureStyles(entries: readonly NormalizedModelFeatureStyleEntry[]): Promise<void> {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    const byModel = new Map<number, NormalizedModelFeatureStyleEntry[]>();
    for (const item of entries) {
      const id = item.target.modelId;
      this._get(id);
      let list = byModel.get(id);
      if (list === undefined) {
        list = [];
        byModel.set(id, list);
      }
      list.push(item);
    }
    for (const [modelId, list] of byModel) {
      const entry = this._instances.get(modelId);
      if (entry === undefined || entry.status === 'destroyed' || entry.status === 'failed') {
        continue;
      }
      if (this._isUnifiedNanite(entry)) {
        if (this._unified?.hasStyledModel(modelId)) {
          await this._unified.applyModelFeatureStyles(modelId, list);
          if (this._unified.hasGlass) {
            await this._ensureGlassOit(true);
          }
          if (this._outlineGroups.hasActiveOutlines) {
            await this._ensureOutlinePass();
          }
        } else {
          (entry.pendingStyleOps ??= []).push({ kind: 'set', entries: list });
        }
      } else {
        this._gltfStyles.applyLogicalEntries(modelId, list);
        if (entry.status === 'ready') {
          await this._syncGltfStyles(entry);
        } else {
          (entry.pendingStyleOps ??= []).push({ kind: 'set', entries: list });
        }
      }
    }
  }

  /** Clear style overrides on specific targets, on one model, or across all models. */
  async clearFeatureStyles(modelId?: number, targets?: readonly NormalizedModelStyleTarget[]): Promise<void> {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    if (targets !== undefined && targets.length > 0) {
      const byModel = new Map<number, NormalizedModelStyleTarget[]>();
      for (const t of targets) {
        this._get(t.modelId);
        let list = byModel.get(t.modelId);
        if (list === undefined) {
          list = [];
          byModel.set(t.modelId, list);
        }
        list.push(t);
      }
      for (const [id, list] of byModel) {
        await this._clearOneModelStyles(id, list);
      }
      return;
    }
    if (modelId !== undefined) {
      this._get(modelId);
      await this._clearOneModelStyles(modelId, undefined);
      return;
    }
    for (const id of Array.from(this._instances.keys())) {
      await this._clearOneModelStyles(id, undefined);
    }
  }

  private async _clearOneModelStyles(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[] | undefined
  ): Promise<void> {
    const entry = this._instances.get(modelId);
    if (entry === undefined || entry.status === 'destroyed' || entry.status === 'failed') {
      return;
    }
    if (this._isUnifiedNanite(entry)) {
      if (this._unified?.hasStyledModel(modelId)) {
        await this._unified.clearModelFeatureStyles(modelId, targets);
      } else if (targets === undefined) {
        entry.pendingStyleOps = undefined;
      } else {
        (entry.pendingStyleOps ??= []).push({ kind: 'clear', targets });
      }
    } else {
      this._gltfStyles.clearLogical(modelId, targets);
      if (entry.status === 'ready') {
        await this._syncGltfStyles(entry);
      } else if (targets === undefined) {
        entry.pendingStyleOps = undefined;
      }
    }
  }

  private async _syncGltfStyles(entry: ModelInstance): Promise<void> {
    const { needsOit } = await this._gltfStyles.syncModelDraws(
      entry.id,
      entry.draws,
      entry.pages,
      this._program,
      this._viewUniforms,
      this._colorFormat,
      this._colorScale
    );
    if (needsOit) {
      await this._ensureGlassOit(false);
      this._backend.setGeometryWork(this);
    }
    if (this._outlineGroups.hasActiveOutlines) {
      await this._ensureOutlinePass();
      this._backend.setGeometryWork(this);
    }
    this._gltfStyleMutated = true;
    await this._syncGltfTransforms(entry);
    this._gltfTransformPass?.invalidateModelPlacement(entry.id);
  }

  private _computeExplodeFrame(
    customOverride: NormalizedFeatureTransformProgramOptions | undefined = this._customProgramOptions
  ): void {
    const customActive = customOverride !== undefined && customOverride.enabled;
    const filterIds = customActive ? customOverride.modelIds : this._explodeOptions?.modelIds;
    let combined: BoundingSphere | undefined;
    for (const entry of this._instances.values()) {
      if (entry.bounds === undefined) {
        continue;
      }
      if (filterIds !== undefined && !filterIds.includes(entry.id)) {
        continue;
      }
      combined =
        combined === undefined
          ? BoundingSphere.clone(entry.bounds)
          : BoundingSphere.union(combined, entry.bounds, combined);
    }
    if (combined === undefined) {
      for (const entry of this._instances.values()) {
        if (entry.bounds === undefined) {
          continue;
        }
        combined =
          combined === undefined
            ? BoundingSphere.clone(entry.bounds)
            : BoundingSphere.union(combined, entry.bounds, combined);
      }
    }
    const explicitOrigin = customActive ? customOverride.originEcef : this._explodeOptions?.origin;
    const originVec =
      explicitOrigin !== undefined
        ? new Cartesian3(explicitOrigin[0], explicitOrigin[1], explicitOrigin[2])
        : combined !== undefined
          ? combined.center
          : Cartesian3.ZERO;
    this._explodeOriginEcef = [originVec.x, originVec.y, originVec.z];
    if (Cartesian3.magnitude(originVec) > 1000) {
      const n = Ellipsoid.WGS84.geodeticSurfaceNormal(originVec, new Cartesian3());
      this._explodeUpEcef = n !== undefined ? [n.x, n.y, n.z] : [0, 0, 1];
    } else {
      this._explodeUpEcef = [0, 0, 1];
    }
    this._explodeLayerScale = combined !== undefined ? Math.max(0.5, combined.radius * 0.65) : 180;
  }

  private _refreshExplodeFrame(): void {
    this._computeExplodeFrame();
    this._unified?.updateExplodeFrame(this._explodeOriginEcef, this._explodeUpEcef, this._explodeLayerScale);
  }

  private async _ensureGltfTransformPass(): Promise<GltfFeatureTransformPass> {
    if (this._gltfTransformPass !== undefined) {
      return this._gltfTransformPass;
    }
    this._gltfTransformPreparing ??= GltfFeatureTransformPass.create(this._backend).catch((error) => {
      this._gltfTransformPreparing = undefined;
      throw error;
    });
    const pass = await this._gltfTransformPreparing;
    if (this._closed) {
      pass.destroy();
      throw new Error('Model collection is destroyed.');
    }
    this._gltfTransformPass = pass;
    return pass;
  }

  private async _syncGltfTransforms(entry: ModelInstance, updateManual = true): Promise<void> {
    if (this._isUnifiedNanite(entry) || entry.draws.length === 0) {
      return;
    }
    const wantsCustom =
      this._customProgramOptions?.enabled === true &&
      (this._customProgramOptions.modelIds === undefined ||
        this._customProgramOptions.modelIds.includes(entry.id));
    const wantsExplode =
      !wantsCustom &&
      this._explodeOptions?.enabled === true &&
      (this._explodeOptions.modelIds === undefined || this._explodeOptions.modelIds.includes(entry.id));
    const hasManual = this._gltfStyles.hasModelManualTransforms(entry.id);
    if (!wantsCustom && !wantsExplode && !hasManual) {
      this._gltfTransformPass?.removeModel(entry.id);
      return;
    }
    const wasActive = this._gltfTransformPass?.hasModel(entry.id) === true;
    const pass = await this._ensureGltfTransformPass();
    if (this._instances.get(entry.id) !== entry || this._closed) {
      return;
    }
    if (wantsCustom && !pass.hasActiveCustomProgram && this._customProgramOptions !== undefined) {
      await pass.setCustomProgram(this._customProgramOptions);
      if (this._instances.get(entry.id) !== entry || this._closed) {
        return;
      }
    }
    if (wasActive && !updateManual) {
      return;
    }
    pass.ensureModel(entry.id, entry.draws);
    if (!wasActive || updateManual) {
      pass.setManualOverrides(entry.id, (_idx, draw, fid) =>
        this._gltfStyles.resolveManualTransform(entry.id, draw.data as ModelDrawData, fid)
      );
    }
    this._backend.setGeometryWork(this);
  }

  private async _ensureOutlinePass(): Promise<void> {
    if (this._outlinePass !== undefined || this._closed) {
      return;
    }
    this._outlinePreparing ??= SelectionOutlinePass.create(this._backend).catch((error) => {
      this._outlinePreparing = undefined;
      throw error;
    });
    const outline = await this._outlinePreparing;
    if (this._closed) {
      if (this._outlinePass !== outline) {
        outline.destroy();
      }
      return;
    }
    this._outlinePass = outline;
  }

  private async _ensureGlassOit(withUnifiedGlass: boolean): Promise<void> {
    if (this._closed) {
      return;
    }
    if (withUnifiedGlass) {
      this._unifiedGlassRequested = true;
    }
    const activeTargetFormat: GPUTextureFormat =
      this._colorFormat !== 'presentation' || this._hdrRequested ? 'rgba16float' : this._backend.format;
    const oitPromise = (async (): Promise<void> => {
      if (this._oitStage === undefined) {
        this._oitPreparing ??= NativeGlassOit.create(this._backend, {
          compileIndexed: !withUnifiedGlass,
          targetFormat: activeTargetFormat,
        }).catch((error) => {
          this._oitPreparing = undefined;
          throw error;
        });
        const stage = await this._oitPreparing;
        if (this._closed) {
          if (this._oitStage !== stage) {
            stage.destroy();
          }
          return;
        }
        this._oitStage = stage;
      }
      if (!this._closed) {
        await this._oitStage.ensureResolveFormat(activeTargetFormat);
      }
      if (!withUnifiedGlass && !this._closed) {
        await this._oitStage.ensureIndexed();
      }
    })();

    let unifiedGlassPromise: Promise<void> | undefined;
    if (withUnifiedGlass) {
      if (this._unified !== undefined) {
        unifiedGlassPromise = this._unified.prepareGlass(activeTargetFormat);
      } else if (this._prepareUnifiedGlassEarly !== undefined) {
        unifiedGlassPromise = this._prepareUnifiedGlassEarly(activeTargetFormat);
      } else if (this._unifiedPreparing !== undefined) {
        unifiedGlassPromise = this._unifiedPreparing.then((rt) =>
          this._closed ? undefined : rt.prepareGlass(activeTargetFormat)
        );
      }
    }

    if (unifiedGlassPromise !== undefined) {
      await Promise.all([oitPromise, unifiedGlassPromise]);
    } else {
      await oitPromise;
    }
  }

  private async _ensureGlassOitForPbr(
    targetFormat: GPUTextureFormat
  ): Promise<import('../../gpu/shaders/BindGroupLayoutCache.js').BindGroupLayoutRecord | undefined> {
    if (this._closed) {
      return undefined;
    }
    if (this._oitStage === undefined) {
      this._oitPreparing ??= NativeGlassOit.create(this._backend, {
        compileIndexed: false,
        targetFormat,
      }).catch((error) => {
        this._oitPreparing = undefined;
        throw error;
      });
      const stage = await this._oitPreparing;
      if (this._closed) {
        if (this._oitStage !== stage) {
          stage.destroy();
        }
        return undefined;
      }
      this._oitStage = stage;
    }
    if (!this._closed) {
      await this._oitStage.ensureResolveFormat(targetFormat);
    }
    return this._closed ? undefined : this._oitStage.collectLayoutRecord;
  }

  private async _replayPendingStyleOps(entry: ModelInstance): Promise<void> {
    const ops = entry.pendingStyleOps;
    if (ops === undefined || ops.length === 0) {
      return;
    }
    entry.pendingStyleOps = undefined;
    for (const op of ops) {
      if (this._instances.get(entry.id) !== entry || this._closed) {
        return;
      }
      if (this._isUnifiedNanite(entry)) {
        if (this._unified?.hasStyledModel(entry.id)) {
          if (op.kind === 'set') {
            await this._unified.applyModelFeatureStyles(entry.id, op.entries);
            if (this._unified.hasGlass) {
              await this._ensureGlassOit(true);
            }
            if (this._outlineGroups.hasActiveOutlines) {
              await this._ensureOutlinePass();
            }
          } else {
            await this._unified.clearModelFeatureStyles(entry.id, op.targets);
          }
        }
      } else {
        if (op.kind === 'set') {
          this._gltfStyles.applyLogicalEntries(entry.id, op.entries);
        } else {
          this._gltfStyles.clearLogical(entry.id, op.targets);
        }
        await this._syncGltfStyles(entry);
      }
    }
  }

  get hasModels(): boolean {
    return this._instances.size !== 0;
  }

  async requestDrawStatistics(): Promise<void> {
    if (this._unified === undefined && this._unifiedPreparing !== undefined) {
      await this._unifiedPreparing;
    }
    this._unified?.requestDrawStatistics();
  }

  encodeDrawStatistics(encoder: GPUCommandEncoder): void {
    if (this._unifiedActive) {
      this._unified!.encodeDrawStatistics(encoder);
    }
  }

  configureNaniteSvt(options: {
    readonly heatmapOverlay?: boolean;
    readonly paused?: boolean;
    readonly clearPool?: boolean;
  }): void {
    this._unified?.configureSvt(options);
  }

  configureNaniteGeometry(options: {
    readonly visMode?: 'lit' | 'clusters' | 'triangles' | 'lod' | 'pages';
    readonly wireframe?: boolean;
    readonly streamPaused?: boolean;
    readonly evictDetailPages?: boolean;
  }): void {
    this._unified?.configureGeometryDebug(options);
  }

  configureGltfSvt(options: {
    readonly heatmapOverlay?: boolean;
    readonly paused?: boolean;
    readonly clearPool?: boolean;
  }): void {
    this._gltfPbrRuntime?.configureSvt(options);
  }

  /** Explicit inspect-only counters; ordinary frames create no diagnostics object. */
  get diagnostics() {
    let draws = 0;
    let residentNaniteModels = 0;
    for (const entry of this._instances.values()) {
      draws += entry.draws.length;
      if (entry.nanitePbr?.mounted !== undefined) {
        residentNaniteModels++;
      }
    }
    const unifiedDiag = this._unified?.diagnostics;
    const poolDiag = unifiedDiag?.pool;
    const drawSample = this._unified?.drawSample;
    const naniteTextures = this._unified?.inspectTextureDiagnostics();
    const naniteGeometryStream = this._unified?.inspectGeometryStreamDiagnostics();
    const gltfPbrDiag =
      this._gltfPbrRuntime !== undefined ? this._gltfPbrRuntime.inspectDiagnostics() : undefined;
    const usedBytes = (poolDiag?.usedChunks ?? 0) * 16384;
    return {
      naniteStreaming: {
        registrations: unifiedDiag?.scene.resourceCount ?? 0,
        rootRegistrations: residentNaniteModels,
        residentMzttTiles: residentNaniteModels,
        contributedBytes: usedBytes,
        geometryBanks: poolDiag?.bankCount ?? 0,
        geometryBackingBytes: poolDiag?.backingBytes ?? 0,
        geometryUsedBytes: usedBytes,
        indexBanks: 0,
        indexAllocations: 0,
        indexBackingBytes: 0,
        indexUsedBytes: 0,
        loaders: [],
      },
      models: this._instances.size,
      draws,
      ...(drawSample ? { naniteDraws: drawSample } : {}),
      ...(naniteTextures ? { naniteTextures } : {}),
      ...(naniteGeometryStream ? { naniteGeometryStream } : {}),
      ...(gltfPbrDiag ? { gltfPbr: gltfPbrDiag } : {}),
      ...(unifiedDiag === undefined ? {} : { unifiedNanite: unifiedDiag }),
      fineClusters: 0,
      fineComponents: unifiedDiag?.fineResources ?? 0,
      glassFineClusters: 0,
      glassGpuComponents: 0,
      fineErrors: unifiedDiag?.errors ?? 0,
    };
  }

  /** Revoke async model demand before releasing shared program ownership. */
  async destroy(): Promise<void> {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._unifiedGlassRequested = false;
    this._prepareUnifiedGlassEarly = undefined;
    this._destruction.beginDestroy();
    this._destructionFrameView = undefined;
    this._geometryWorkRegistered = false;
    this._backend.clearGeometryWork(this);
    this._oitDraws.length = 0;
    const retirement: Promise<void>[] = [];
    for (const entry of this._instances.values()) {
      entry.status = 'destroyed';
      entry.current?.cancel();
      if (entry.nanitePbr !== undefined) {
        retirement.push(this._loader.retireNanitePbr(entry.nanitePbr));
      } else if (entry.gltfPbr !== undefined) {
        retirement.push(this._loader.retireGltfPbr(entry.gltfPbr));
      } else {
        this._loader.releaseGltf(entry);
      }
    }
    this._instances.clear();
    this._primitiveFrame.length = 0;
    this.primitiveOccluder = undefined;
    this._temporalOwners.clear();
    this._temporal = undefined;
    this._loader.destroy();
    this._sources.destroy();
    this._program?.destroy();
    this._viewUniforms?.destroy();
    const results = await Promise.allSettled(retirement);
    if (this._unifiedPreparing !== undefined) {
      await this._unifiedPreparing.catch(() => undefined);
    }
    await this._unified?.destroy();
    this._unified = undefined;
    if (this._gltfPbrRuntimePreparing !== undefined) {
      await this._gltfPbrRuntimePreparing.catch(() => undefined);
    }
    this._gltfPbrRuntime?.destroy();
    this._gltfPbrRuntime = undefined;
    this._gltfPbrRuntimePreparing = undefined;
    this._unifiedAppliedRuntime = undefined;
    this._unifiedAppliedProgramId = 0;
    this._unifiedProgramApplying = undefined;
    if (this._gltfTransformPreparing !== undefined) {
      await this._gltfTransformPreparing.catch(() => undefined);
    }
    this._gltfTransformPass?.destroy();
    this._gltfTransformPass = undefined;
    this._fractureRuntime.destroy();
    this._gpuShatterPass?.destroy();
    this._gpuShatterPass = undefined;
    this._destruction.finishDestroy();
    if (this._oitPreparing !== undefined) {
      const lateOit = await this._oitPreparing.catch(() => undefined);
      if (lateOit !== undefined && lateOit !== this._oitStage) {
        lateOit.destroy();
      }
      this._oitPreparing = undefined;
    }
    this._oitStage?.destroy();
    this._oitStage = undefined;
    if (this._outlinePreparing !== undefined) {
      const lateOutline = await this._outlinePreparing.catch(() => undefined);
      if (lateOutline !== undefined && lateOutline !== this._outlinePass) {
        lateOutline.destroy();
      }
      this._outlinePreparing = undefined;
    }
    this._outlinePass?.destroy();
    this._outlinePass = undefined;
    this._gltfStyles.destroy();
    this._outlineGroups.clear();
    for (const result of results) {
      if (result.status === 'rejected') {
        throw result.reason;
      }
    }
  }

  /** Single-flight installation of the active custom program & GPU shatter spawn queue onto a newly created Nanite runtime. */
  private async _syncUnifiedCustomProgram(runtime: NaniteUnifiedRuntime): Promise<void> {
    if (this._closed || this._customProgramOptions === undefined) {
      return;
    }
    if (this._unifiedProgramApplying !== undefined) {
      await this._unifiedProgramApplying.catch(() => undefined);
    }
    if (this._closed || this._customProgramOptions === undefined) {
      return;
    }
    const spawnBuf = this._gpuShatterPass?.hasActiveSession
      ? this._gpuShatterPass.spawnQueueBuffer
      : undefined;
    if (this._unifiedAppliedRuntime === runtime && this._unifiedAppliedProgramId === this._customProgramId) {
      if (spawnBuf !== undefined) {
        runtime.setShatterSpawnBuffer(spawnBuf);
      }
      return;
    }
    const targetId = this._customProgramId;
    const targetOptions = this._customProgramOptions;
    if (spawnBuf !== undefined) {
      runtime.setShatterSpawnBuffer(spawnBuf);
    }
    this._computeExplodeFrame(targetOptions);
    const applying = runtime
      .setFeatureTransformProgram(
        targetOptions,
        this._explodeOriginEcef,
        this._explodeUpEcef,
        this._explodeLayerScale
      )
      .then(() => {
        if (!this._closed && this._customProgramId === targetId) {
          this._unifiedAppliedRuntime = runtime;
          this._unifiedAppliedProgramId = targetId;
          const activeSpawn = this._gpuShatterPass?.hasActiveSession
            ? this._gpuShatterPass.spawnQueueBuffer
            : undefined;
          if (activeSpawn !== undefined) {
            runtime.setShatterSpawnBuffer(activeSpawn);
          }
        }
      })
      .finally(() => {
        if (this._unifiedProgramApplying === applying) {
          this._unifiedProgramApplying = undefined;
        }
      });
    this._unifiedProgramApplying = applying;
    await applying;
  }

  private _isUnifiedNanite(entry: ModelInstance): boolean {
    return entry.nanitePbr !== undefined;
  }

  /** External identity lookup is a command boundary, never a frame loop lookup. */
  private _get(id: number): ModelInstance {
    const entry = this._instances.get(id);
    if (entry === undefined) {
      throw new Error(`Unknown model: ${id}`);
    }
    return entry;
  }
}
