import { readTileFeatureDescriptor, tilePickResolver } from '../virtualGeometry/mztt/MzttPick.js';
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
import {
  getDestructionMaterialPreset,
  type ResolvedDestructionMaterial,
} from '../../../shared/destruction/DestructionMaterialPresets.js';
import {
  buildResolvedSliceMaterialParams,
  deriveDestructionPhysics,
  DestructionMaterialStore,
  type DestructionMaterialSnapshot,
  type DestructionMaterialSyncPayload,
  type ResolvedSliceMaterialParams,
} from '../../../shared/destruction/DestructionMaterialProtocol.js';
import type { ScenePickResult } from '../../../shared/data/ScenePick.js';
import {
  FeatureFractureRuntime,
  type FractureMountDescriptor,
  type MountedFracture,
} from '../fracture/FeatureFractureRuntime.js';
import { RigidBodySimulationClient } from '../rigidBody/RigidBodySimulationClient.js';
import {
  computeInsetCoreProxyAabb,
  StaticColliderSync,
  type StaticProxyAabb,
  type StaticProxyModelInput,
} from '../rigidBody/StaticColliderSync.js';
import {
  createSceneAnchorFrame,
  decodeModelSpatialFeatures,
  SpatialFeatureIndex,
  spatialFeatureKey,
} from '../rigidBody/SpatialFeatureIndex.js';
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
import { ImpactAutoFractureScheduler } from '../../../shared/rigidBody/ImpactDamageRules.js';
import type { RbImpactOut } from '../../../shared/protocol/RigidBodyProtocol.js';
import type { RigidBodyWorldFrame } from '../../../shared/rigidBody/RigidBodyFrame.js';
import {
  DestructionCommitController,
  type DestructionCommitToken,
} from '../../pipeline/DestructionCommit.js';
import type { PreparedNaniteDestructionMask } from '../virtualGeometry/unified/NaniteStyleController.js';
import { GltfFeatureTransformPass } from './GltfFeatureTransformPass.js';
import {
  GltfStyleController,
  type GltfOutlineDrawItem,
  type GltfStyledSubDraw,
} from './GltfStyleController.js';
import { OutlineGroupRegistry } from './OutlineGroupRegistry.js';
import { SelectionOutlinePass } from '../postProcess/SelectionOutlinePass.js';
import type { NaniteSurfacePhase, SceneGeometryWork } from '../../pipeline/contracts/SceneGeometryWork.js';
import type { OcclusionPass, OcclusionBatch } from '../occlusion/OcclusionPass.js';
import { NativeGlassOit } from '../virtualGeometry/NativeGlassOit.js';
import { GpuShatterPass, MASS_DESTRUCTION_UNIFORM_BYTES } from '../fracture/GpuShatterPass.js';
import type { SceneDepthSnapshot } from '../../pipeline/contracts/SceneDepth.js';
import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';
import { BoundingSphere, Cartesian3, Ellipsoid, Matrix4 } from '@cesium/core';
import type {
  ModelCreateConfiguration,
  ModelSnapshot,
  ModelTransformPatch,
} from '../../../shared/protocol/ModelProtocol.js';
import type { ModelAssetData, ModelDrawData, ModelGeometryData } from '../../../shared/data/ModelAsset.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { UniformPageSet, UniformPageSlot } from '../../gpu/UniformPageSet.js';
import type { ResourceClient, ResourceOperation } from '../../resources/ResourceClient.js';
import { ModelSourceLoader } from '../../resources/ModelSourceLoader.js';
import type { SceneResourceCache } from '../../resources/SceneResourceCache.js';
import type { Camera } from '../../scene/Camera.js';
import { StaticModelProgram } from './StaticModelProgram.js';
import { ModelViewUniforms } from './ModelViewUniforms.js';
import type { PreparedDrawBindings } from '../../gpu/shaders/DrawBindingCompiler.js';
import type { SurfaceColorFormat } from '../../pipeline/contracts/SurfaceColor.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { TemporalGeometry, TemporalIndexedDraw } from '../temporalReconstruction/TemporalGeometry.js';
import { rigidTemporalMaterialPolicy } from '../../../shared/materials/TemporalMaterialPolicy.js';
import { readFetchOperation } from '../../../shared/data/ResourceRequest.js';
import { TileGpuResidency } from '../virtualGeometry/mztt/TileGpuResidency.js';
import { readTilePlacement } from '../virtualGeometry/mztt/readTilePlacement.js';
import { NaniteLoaderGroup } from '../../resources/NaniteLoaderGroup.js';
import { defaultAssetLoaderGroup, type AssetLoaderGroup } from '../../../shared/assets/AssetLoaderOptions.js';
import {
  NANITE_DEFAULT_TILE_RETIRE_DELAY_MS,
  NANITE_POOL_HIGH_WATERMARK,
  NANITE_RELAXED_TILE_RETIRE_DELAY_MS,
} from '../virtualGeometry/unified/NaniteLimits.js';
import { NaniteUnifiedRuntime } from '../virtualGeometry/unified/NaniteUnifiedRuntime.js';
import type { NativeRootPrimitive } from '../virtualGeometry/NativeRootPrimitive.js';

interface Geometry {
  readonly propertyTable?: ModelGeometryData['propertyTable'];
  readonly featureIds?: Uint32Array<ArrayBuffer> | undefined;
  readonly cpuPositions?: Float32Array<ArrayBuffer> | undefined;
  readonly cpuIndices?: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer> | undefined;
  readonly vertexCount: number;
  readonly positions: GPUBuffer;
  readonly indices: GPUBuffer;
  readonly indexFormat: GPUIndexFormat;
  readonly indexCount: number;
  readonly bounds: BoundingSphere;
}
interface TemporalPreparation {
  promise: Promise<void>;
  record: TemporalIndexedDraw | undefined;
}
interface Draw {
  readonly data: ModelDrawData;
  readonly geometry: Geometry;
  readonly slot: UniformPageSlot;
  readonly projectionSlot: UniformPageSlot;
  readonly projectionValues: { readonly mvp: Float64Array<ArrayBuffer> };
  readonly projectionRevision: { value: number };
  viewRevision: number;
  readonly command: IndexedDraw;
  readonly instanceBindings: PreparedDrawBindings;
  readonly uniformRevision: { value: number };
  readonly world: Matrix4;
  readonly linearWorld: Matrix4;
  mirrored: boolean;
  retired: boolean;
  materialToken: object;
  readonly geometryToken: object;
  readonly temporals: Map<TemporalGeometry, TemporalPreparation>;
  readonly values: {
    readonly color: number[];
    readonly anchorHigh: number[];
    readonly anchorLow: number[];
  };
  styleHidden?: boolean;
  userStyleHidden?: boolean;
  destructionIndices?: GPUBuffer | undefined;
  styleTranslucent?: boolean;
  styleOutlineGroupId?: number;
  styledBaseRgba?: readonly [number, number, number, number] | undefined;
  styledSubDraws?: GltfStyledSubDraw[] | undefined;
}
interface DestructionMaskOwner {
  readonly target: NormalizedModelStyleTarget;
  readonly nanite: PreparedNaniteDestructionMask | undefined;
}

type PendingStyleOp =
  | { readonly kind: 'set'; readonly entries: readonly NormalizedModelFeatureStyleEntry[] }
  | { readonly kind: 'clear'; readonly targets?: readonly NormalizedModelStyleTarget[] | undefined };
interface Instance {
  readonly loaderId: number;
  readonly id: number;
  configuration: ModelCreateConfiguration;
  status: ModelSnapshot['status'];
  revision: number;
  error: ModelSnapshot['error'];
  current: ResourceOperation<unknown> | undefined;
  readonly buffers: GPUBuffer[];
  readonly geometry: Geometry[];
  readonly draws: Draw[];
  pages: UniformPageSet | undefined;
  viewUniforms: ModelViewUniforms | undefined;
  readonly viewSlots: UniformPageSlot[];
  bounds: BoundingSphere | undefined;
  primitiveBatch?: OcclusionBatch & { rows: Float32Array<ArrayBuffer> };
  readonly mztt: MzttInstance | undefined;
  pendingStyleOps?: PendingStyleOp[] | undefined;
}
interface MzttInstance {
  pick?: import('../virtualGeometry/mztt/MzttPick.js').ResolveMztt;
  controller: AbortController;
  work?: Promise<void>;
  residency?: TileGpuResidency;
  unsubscribe?: () => void;
}
interface Placement {
  readonly world: Matrix4;
  readonly mirrored: boolean;
  readonly sphere: BoundingSphere;
}
// Accepted Cesium glTF correction: X -> local north, Y -> up, Z -> east; apply exactly once before node-world.
const gltfToLocal = Matrix4.fromArray([0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 1]);

/** Static glTF and streamed unified Nanite MZTT models share the Scene Worker and original surface submission. */
export class ModelCollection implements SceneGeometryWork {
  private _oitStage: NativeGlassOit | undefined;
  private _oitPreparing: Promise<NativeGlassOit> | undefined;
  private _oitActive = false;
  private _oitIdleFrames = 0;
  private _unified: NaniteUnifiedRuntime | undefined;
  private _unifiedPreparing: Promise<NaniteUnifiedRuntime> | undefined;
  private _unifiedActive = false;
  private readonly _outlineGroups = new OutlineGroupRegistry();
  private readonly _gltfStyles: GltfStyleController;
  private readonly _gltfOutlineDraws: GltfOutlineDrawItem[] = [];
  private _outlinePass: SelectionOutlinePass | undefined;
  private _outlinePreparing: Promise<SelectionOutlinePass> | undefined;
  private _explodeOptions: NormalizedModelExplodeOptions | undefined;
  private _customProgramId = 0;
  private _customProgramOptions: NormalizedFeatureTransformProgramOptions | undefined;
  private _explodeOriginEcef: readonly [number, number, number] = [0, 0, 0];
  private _explodeUpEcef: readonly [number, number, number] = [0, 0, 1];
  private _explodeLayerScale = 180;
  private _gltfTransformPass: GltfFeatureTransformPass | undefined;
  private _gltfTransformPreparing: Promise<GltfFeatureTransformPass> | undefined;
  private _gltfTransformMoved = false;
  private _gltfStyleMutated = false;
  private readonly _rigidBodyClient: RigidBodySimulationClient;
  private readonly _staticColliders = new StaticColliderSync();
  private readonly _spatialIndex = new SpatialFeatureIndex();
  private readonly _spatialIndexLoading = new Map<number, Promise<void>>();
  private readonly _destroyedSpatialKeys = new Set<string>();
  private readonly _collapseTimers = new Set<ReturnType<typeof setTimeout>>();
  private _collapseEpoch = 0;
  private readonly _impactScheduler = new ImpactAutoFractureScheduler();
  private readonly _materialStore = new DestructionMaterialStore();
  private _autoSecondaryFractures = 0;
  private readonly _fractureRuntime: FeatureFractureRuntime;
  private _gpuShatterPass: GpuShatterPass | undefined;
  private readonly _destructionCommit = new DestructionCommitController();
  private readonly _destructionOwners = new Map<NormalizedModelStyleTarget, DestructionMaskOwner>();
  private _geometryWorkRegistered = false;
  private _pendingMaskTouchedOpaque = false;
  private _pendingMaskTouchedGltf = false;
  private _destructionFrameView: FrameView | undefined;
  hasOcclusionCandidates = false;
  primitiveOccluder: IndexedDraw | undefined;
  private readonly _primitiveFrame: Instance[] = [];
  get hasNativeSurface(): boolean {
    return this._unifiedActive || this._fractureRuntime.hasOpaquePieces;
  }
  private readonly _oitDraws: IndexedDraw[] = [];
  private readonly _loaders = new Map<number, NaniteLoaderGroup>();
  private readonly _backend: WebGPUBackend;
  private readonly _resources: ResourceClient;
  private readonly _sources: ModelSourceLoader;
  private readonly _notify: (snapshot: ModelSnapshot) => void;
  private readonly _instances = new Map<number, Instance>();
  private readonly _commands: IndexedDraw[] = [];
  private readonly _mzttGlassFrame: IndexedDraw[] = [];
  private _programPromise: Promise<StaticModelProgram> | undefined;
  private _program: StaticModelProgram | undefined;
  private _colorFormat: SurfaceColorFormat = 'presentation';
  private _colorScale = 1;
  private _hdrRequested = false;
  private _viewUniforms: ModelViewUniforms | undefined;
  private _viewPromise: Promise<ModelViewUniforms> | undefined;
  private _closed = false;
  private _drawsRevision = 0;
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
    cache?: SceneResourceCache,
    _naniteInitialGeometryBytes?: number,
    _naniteIndicesPerVertex?: 2 | 3
  ) {
    this._backend = backend;
    this._resources = resources;
    this._sources = new ModelSourceLoader(resources);
    this._notify = notify;
    this._cache = cache;
    this._gltfStyles = new GltfStyleController(backend, this._outlineGroups);
    this._rigidBodyClient = new RigidBodySimulationClient(resources);
    this._fractureRuntime = new FeatureFractureRuntime(backend, this._rigidBodyClient, 'gpu');
    this._fractureRuntime.setWorldFrameReadyListener((frame) => this._syncStaticColliders(frame));
    this._fractureRuntime.setImpactListener((impacts) => this._handleRigidBodyImpacts(impacts));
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
    const work = [program?.prepareColorFormat(format)];
    for (const entry of this._instances.values()) {
      for (const primitive of entry.mztt?.residency?.resident?.glass ?? []) {
        work.push(primitive.prepareColorFormat(format));
      }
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
      for (const primitive of entry.mztt?.residency?.resident?.glass ?? []) {
        primitive.adoptColorFormat(format, scale);
      }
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
        for (const entry of this._instances.values()) {
          for (const draw of entry.draws) {
            await this._prepareTemporalDraw(draw, geometry);
          }
          const model = entry.mztt?.residency;
          const tile = model?.resident;
          if (tile !== undefined && tile.glass !== undefined && tile.glass.length > 0) {
            try {
              await this._prepareMzttTemporal(tile.glass, geometry);
            } catch (error) {
              if (model?.resident === tile && this._temporalOwners.has(geometry)) {
                throw error;
              }
            }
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
    for (const entry of this._instances.values()) {
      for (const primitive of entry.mztt?.residency?.resident?.glass ?? []) {
        primitive.adoptTemporal(geometry);
      }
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
      for (const primitive of entry.mztt?.residency?.resident?.glass ?? []) {
        primitive.releaseTemporal(geometry);
      }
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
      throw new TypeError('Legacy manifest model type "nanite" has been retired; use "mztt".');
    }
    const mztt: MzttInstance | undefined =
      configuration.type === 'mztt' ? { controller: new AbortController() } : undefined;
    if (mztt !== undefined) {
      let loader = this._loaders.get(group.id);
      if (!loader) {
        loader = new NaniteLoaderGroup(this._backend, this._resources, group.readSlots);
        this._loaders.set(group.id, loader);
      }
      loader.members++;
    }
    const entry: Instance = {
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
      mztt,
    };
    this._instances.set(id, entry);
    const snapshot = this._snapshot(entry);
    if (mztt !== undefined) {
      mztt.work = this._loadMztt(entry, mztt);
    } else {
      void this._load(entry);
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
    if (entry.mztt !== undefined) {
      if (patch.modelMatrix !== undefined || patch.scale !== undefined) {
        throw new TypeError('Nanite placement and scale are set when adding the model.');
      }
      if (!next.show) {
        entry.mztt.residency?.hide();
      }
      entry.configuration = next;
      entry.revision++;
      return this._snapshot(entry);
    }
    this._place(entry, next);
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
    return this._snapshot(entry);
  }
  /**
   * @param id Existing model identity.
   * @returns Explicit current model mirror.
   * @throws Missing model.
   */
  inspect(id: number): ModelSnapshot {
    return this._snapshot(this._get(id));
  }
  /**
   * @param id Existing model identity.
   * @returns Terminal state after cancellation/real resource retirement.
   * @throws Missing identity.
   */
  async remove(id: number): Promise<ModelSnapshot> {
    const entry = this._get(id);
    this._destructionCommit.invalidate(id);
    this._fractureRuntime.clear(id);
    this._staticColliders.removeModel(this._rigidBodyClient, id);
    this._spatialIndex.removeModel(id);
    this._spatialIndexLoading.delete(id);
    this._clearDestructionOwners(id);
    entry.status = 'destroyed';
    entry.revision++;
    entry.current?.cancel();
    entry.current = undefined;
    this._instances.delete(id);
    if (entry.mztt !== undefined) {
      this._commands.length = 0;
      this._drawsRevision++;
      await this._retireMztt(entry.mztt).finally(() => this._releaseLoader(entry.loaderId));
    } else {
      this._release(entry);
    }
    return this._snapshot(entry);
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
    this._mzttGlassFrame.length = 0;
    this._gltfOutlineDraws.length = 0;
    this._oitActive = false;
    this._oitDraws.length = 0;
    let hasGltfOit = false;
    for (const entry of this._instances.values()) {
      if (entry.status !== 'ready' || !entry.configuration.show) {
        continue;
      }
      if (entry.mztt?.residency !== undefined) {
        const residency = entry.mztt.residency;
        for (const draw of residency.prepareFrame(camera, view, this._mzttGlassFrame)) {
          this._commands.push(draw);
        }
        if (residency.frameResident?.unified) {
          this._unifiedActive = true;
        }
        continue;
      }
      const gltfTransformed = this._gltfTransformPass?.hasModel(entry.id) === true;
      if (entry.primitiveBatch && !gltfTransformed) {
        this._primitiveFrame.push(entry);
      }
      if (this._outlineGroups.hasActiveOutlines && entry.draws.length > 0) {
        this._gltfStyles.collectOutlineDraws(entry.draws, this._gltfOutlineDraws);
      }
      for (const draw of entry.draws) {
        if (gltfTransformed) {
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
        if (!gltfTransformed) {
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
    if (this._fractureRuntime.hasActiveFractures) {
      this._fractureRuntime.prepareFrame(view, this._colorScale, this._temporal);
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
      if (this._oitStage !== undefined) {
        this._oitActive = true;
      }
    }
    if (this._unified !== undefined && this._unified.hasMountedTiles) {
      this._unifiedActive ||= this._tilesVisibleUnified();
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
    for (const draw of this._mzttGlassFrame) {
      this._commands.push(draw);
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
      const tile = entry.mztt?.residency?.frameResident;
      if (tile) {
        tile.pickIndexed?.(pick, submitted, entry.mztt!.pick!);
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
    return this._gltfTransformMoved || this._gltfStyleMutated;
  }
  get depthContentRevision(): number {
    return this._drawsRevision + (this.clusterOcclusionRevision ?? 0);
  }
  prepareClusterVisibility(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView
  ): boolean {
    return this._unified!.prepareClusterVisibility(encoder, depth, frameView);
  }
  buildClusterRecovery(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot, frameView: FrameView): void {
    this._unified!.buildClusterRecovery(encoder, depth, frameView);
  }
  encodeVisMain(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    temporal: import('../temporalReconstruction/TemporalGeometry.js').TemporalGeometry | undefined,
    reusingVisibility: boolean
  ): void {
    this._unified!.encodeVisMain(encoder, depth, frameView, temporal, reusingVisibility);
  }
  encodeVisPost(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void {
    this._unified!.encodeVisPost(encoder, depth);
  }
  encodeVisClassify(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void {
    this._unified!.encodeVisClassify(encoder, depth);
  }
  captureClusterHistoryHzb(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    force: boolean
  ): void {
    this._unified!.captureClusterHistoryHzb(encoder, depth, frameView, force);
  }

  encodePrimitiveOcclusion(pass: GPUComputePassEncoder, stage: OcclusionPass, view: FrameView): void {
    for (const entry of this._primitiveFrame) {
      const batch = entry.primitiveBatch!;
      let masked = false;
      for (let i = 0; i < entry.draws.length; i++) {
        if (!entry.draws[i]!.command.indirect) {
          continue;
        }
        masked = true;
        const p = stage.project(entry.draws[i]!.command.primitiveOcclusion!.sphere, view);
        const at = i * 8;
        for (let j = 0; j < 5; j++) {
          batch.rows[at + j] = p[j]!;
        }
      }
      if (masked) {
        stage.maskPrimitives(pass, batch, batch.rows);
      }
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
    const applied = this._destructionCommit.applyPendingForFrame();

    if (applied) {
      if (this._pendingMaskTouchedOpaque) {
        this._drawsRevision++;
        this._pendingMaskTouchedOpaque = false;
      }
      if (this._pendingMaskTouchedGltf) {
        this._gltfStyleMutated = true;
        this._pendingMaskTouchedGltf = false;
      }

      if (this._fractureRuntime.hasActiveFractures && this._destructionFrameView !== undefined) {
        this._fractureRuntime.prepareFrame(this._destructionFrameView, this._colorScale, this._temporal);
      }

      if (
        this._oitStage !== undefined &&
        (this._fractureRuntime.hasGlassPieces || this._unified?.hasGlass === true)
      ) {
        this._oitActive = true;
        this._oitIdleFrames = 0;
      }
    }

    this._gltfTransformMoved = false;
    if (this._unifiedActive) {
      this._unified!.encode(encoder);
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
    if (this._unifiedActive) {
      this._unified!.encodeSurface(pass, colorFormat, temporal, phase);
    }
    if (
      this._fractureRuntime.hasOpaquePieces &&
      (phase === 'resolve' || phase === 'all' || phase === 'post')
    ) {
      this._fractureRuntime.encodeOpaque(pass, colorFormat, temporal);
    }
  }

  settle(submitted: boolean): void {
    this._gltfStyleMutated = false;
    if (this._unifiedActive) {
      this._unified!.settle(submitted);
    }
    this._oitStage?.settle(submitted);
    this._gltfTransformPass?.settle(submitted);
    this._fractureRuntime.settle(submitted);
    this._gpuShatterPass?.settle(submitted);
    this._destructionCommit.settle(submitted);
    this._destructionFrameView = undefined;
    if (submitted) {
      for (const loader of this._loaders.values()) {
        loader.notifyFrameSubmitted();
      }
    }
    this._mzttGlassFrame.length = 0;
  }

  /** Configure scene-wide GPU explode effect across both unified Nanite tiles and ordinary static glTF models. */
  async setExplodeEffect(options: NormalizedModelExplodeOptions | undefined): Promise<void> {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    this._explodeOptions = options;
    this._computeExplodeFrame();
    this._syncResidencyDynamicBounds();
    if (this._unified !== undefined) {
      await this._unified.setExplodeEffect(
        options,
        this._explodeOriginEcef,
        this._explodeUpEcef,
        this._explodeLayerScale
      );
    }
    for (const entry of Array.from(this._instances.values())) {
      if (entry.mztt !== undefined || entry.status !== 'ready') {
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
    const prevOptions = this._customProgramOptions;
    this._computeExplodeFrame(options);
    let compiledAny = false;
    let gltfPass: GltfFeatureTransformPass | undefined;
    const hasReadyGltf = Array.from(this._instances.values()).some(
      (e) => e.mztt === undefined && e.status === 'ready'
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
    this._syncResidencyDynamicBounds();
    const wantsGpuShatter =
      options.mode === 'stateful' &&
      options.uniformLayout.byteLength >= MASS_DESTRUCTION_UNIFORM_BYTES &&
      options.id.startsWith('mass-destruction:');
    if (wantsGpuShatter) {
      this._gpuShatterPass ??= new GpuShatterPass(this._backend);
      this._gpuShatterPass.clear();
      const spawnBuf = this._gpuShatterPass.ensureReady();
      this._syncGpuShatterMaterialTable();
      this._unified?.setShatterSpawnBuffer(spawnBuf);
    } else {
      this._unified?.setShatterSpawnBuffer(undefined);
      this._gpuShatterPass?.clear();
    }
    for (const entry of Array.from(this._instances.values())) {
      if (entry.mztt !== undefined || entry.status !== 'ready') {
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
    this._syncResidencyDynamicBounds();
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
        if (entry.mztt !== undefined || entry.status !== 'ready') {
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
    this._unified?.setShatterSpawnBuffer(undefined);
    this._gpuShatterPass?.clear();
    this._computeExplodeFrame();
    this._syncResidencyDynamicBounds();
    if (this._unified !== undefined) {
      await this._unified.clearFeatureTransformProgram();
    }
    if (this._gltfTransformPass !== undefined) {
      if (this._gltfTransformPass.clearCustomProgram()) {
        this._gltfStyleMutated = true;
      }
    }
    for (const entry of Array.from(this._instances.values())) {
      if (entry.mztt !== undefined || entry.status !== 'ready') {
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

  /** Inspect live Scene Worker fracture pool, active shards, and auto-sleep status. */
  inspectFractures(): FeatureFractureRuntimeSnapshot {
    const snap = this._fractureRuntime.inspect();
    return {
      ...snap,
      autoSecondaryFractures: this._autoSecondaryFractures,
      staticProxyCount: snap.staticProxyCount ?? this._staticColliders.count,
    };
  }

  /** Upsert a live physics field (radial blast, vortex, wind, gravity well) acting on rigid-body shards. */
  setPhysicsField(field: NormalizedPhysicsFieldDesc): void {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    this._fractureRuntime.upsertPhysicsField(field);
  }

  /** Remove one active physics field by id. */
  removePhysicsField(fieldId: number): void {
    if (this._closed) {
      return;
    }
    this._fractureRuntime.removePhysicsField(fieldId);
  }

  /** Remove all active physics fields. */
  clearPhysicsFields(): void {
    if (this._closed) {
      return;
    }
    this._fractureRuntime.clearPhysicsFields();
  }

  /** Configure impact-driven automatic secondary fracturing thresholds and rate limits. */
  setImpactFractureConfig(config: NormalizedImpactFractureConfig): void {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    this._impactScheduler.setConfig(config);
    this._syncImpactPreFilter();
  }

  /** Apply authoritative main-thread destruction material registry & binding sync (zero per-frame IPC). */
  syncDestructionMaterials(payload: DestructionMaterialSyncPayload): void {
    if (this._closed) {
      return;
    }
    if (!this._materialStore.applySyncPayload(payload)) {
      return;
    }
    this._syncImpactPreFilter();
    this._syncGpuShatterMaterialTable();
    const frame = this._fractureRuntime.worldFrame;
    if (frame !== undefined) {
      this._syncStaticColliders(frame);
    }
  }

  private _syncImpactPreFilter(): void {
    const cfg = this._impactScheduler.config;
    const matMin = this._materialStore.computeMinSecondaryImpulse();
    const minImp = Math.min(cfg.glassMinImpulse, cfg.solidMinImpulse, matMin);
    this._fractureRuntime.setImpactPreFilter(minImp, cfg.minClosingSpeed);
  }

  private _syncGpuShatterMaterialTable(): void {
    if (this._gpuShatterPass === undefined) {
      return;
    }
    this._gpuShatterPass.uploadMaterialTable(this._materialStore.packGpuTable());
  }

  /** Set world downward gravity magnitude in m/s² for rigid-body fracture simulation (default 9.81). */
  setPhysicsGravity(gravity: number): void {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    this._fractureRuntime.setGravity(gravity);
  }

  /**
   * Switch active destruction physics backend between `'gpu'` (full-featured native refresh-rate GPU
   * Compute solver, default) and `'wasm-rapier'` (Resource Worker Rapier3D WASM rigid-body solver).
   * Clears any in-flight fractures cleanly before switching so state never mixes across backends.
   */
  async setPhysicsBackend(backend: FracturePhysicsBackendMode): Promise<void> {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    if (this._fractureRuntime.physicsMode === backend) {
      return;
    }
    await this.clearFractures();
    this._fractureRuntime.setPhysicsBackend(backend);
  }

  /** Lazily ensure MZFT v3 spatial feature bounds are indexed for all matching ready models. */
  private async _ensureSpatialIndex(modelIds?: readonly number[]): Promise<void> {
    const filter = modelIds !== undefined ? new Set(modelIds) : undefined;
    const tasks: Promise<void>[] = [];
    for (const entry of this._instances.values()) {
      if (entry.status !== 'ready' || entry.mztt === undefined) {
        continue;
      }
      if (filter !== undefined && !filter.has(entry.id)) {
        continue;
      }
      if (this._spatialIndex.hasModel(entry.id)) {
        continue;
      }
      let loading = this._spatialIndexLoading.get(entry.id);
      if (loading === undefined) {
        const ctx = this._unified?.getFractureTileContext(entry.id);
        if (ctx === undefined) {
          // Tile GPU residency is still mounting asynchronously; retry on the next query without
          // poisoning the spatial index with an empty entry.
          continue;
        }
        if (ctx.featureDescriptor === undefined) {
          this._spatialIndex.setModelFeatures(entry.id, []);
          continue;
        }
        const desc = ctx.featureDescriptor;
        const comps = ctx.components.map((c, idx) => ({
          component: idx,
          geometry: c.geometry,
          blend: c.blend,
          matrix: c.matrix,
        }));
        const modelId = entry.id;
        loading = this._resources
          .requestNativeStream({ action: 'readFeatureBounds', ...desc })
          .promise.then((reply) => {
            if (this._closed || !this._instances.has(modelId)) {
              return;
            }
            if (reply.kind === 'featureBounds' && reply.bounds.hasFeatureBounds) {
              this._spatialIndex.setModelFeatures(
                modelId,
                decodeModelSpatialFeatures(modelId, reply.bounds, comps)
              );
            } else {
              this._spatialIndex.setModelFeatures(modelId, []);
            }
          })
          .catch(() => {
            // Do not permanently poison the spatial index on transient read errors.
          })
          .finally(() => {
            this._spatialIndexLoading.delete(modelId);
          });
        this._spatialIndexLoading.set(modelId, loading);
      }
      tasks.push(loading);
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  private _getSceneAnchorFrame(): RigidBodyWorldFrame {
    const centers: Cartesian3[] = [];
    for (const entry of this._instances.values()) {
      if (entry.status === 'ready' && entry.bounds !== undefined) {
        centers.push(entry.bounds.center);
      }
    }
    return createSceneAnchorFrame(centers, this._fractureRuntime.worldFrame);
  }

  /** Query intact building features inside a 3D sphere, cylinder, or horizontal slab volume. */
  async queryFeaturesInVolume(
    query: NormalizedDestructionVolumeQuery
  ): Promise<readonly SpatialFeatureCandidate[]> {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    await this._ensureSpatialIndex(query.modelIds);
    if (this._closed) {
      return [];
    }
    const frame = this._getSceneAnchorFrame();
    return this._spatialIndex.queryVolume(query, frame, this._destroyedSpatialKeys);
  }

  /**
   * Batch-fracture architectural features inside a 3D volume, optionally triggering a physics field
   * (e.g. artillery blast) and evaluating local structural support collapse.
   */
  async fractureInVolume(options: NormalizedBatchFractureVolumeOptions): Promise<BatchFractureVolumeResult> {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    await this._ensureSpatialIndex(options.query.modelIds);
    if (this._closed) {
      return { matched: 0, fractured: 0, totalPieces: 0, collapseScheduled: 0, results: [] };
    }
    const frame = this._getSceneAnchorFrame();
    const detail = this._spatialIndex.queryVolumeDetailed(
      options.query,
      frame,
      this._destroyedSpatialKeys,
      2
    );
    // Opt-in physical interaction: geometry without any assigned physical material does not fracture.
    const candidates = detail.candidates.filter(
      (cand) =>
        this._materialStore.resolve({
          explicitMaterial: options.fracture.material,
          modelId: cand.modelId,
          component: cand.component,
          ...(cand.featureId === undefined ? {} : { featureId: cand.featureId }),
          translucent: cand.translucent,
        }) !== undefined
    );
    const targetLimit = Math.min(detail.selectedCount, candidates.length);
    const matchedPhysicsCount = candidates.length === detail.candidates.length ? detail.totalMatched : candidates.length;
    if (candidates.length === 0 || targetLimit === 0 || this._closed) {
      if (options.field !== undefined && !this._closed) {
        this.setPhysicsField(options.field);
      }
      return {
        matched: matchedPhysicsCount,
        fractured: 0,
        totalPieces: 0,
        collapseScheduled: 0,
        results: [],
      };
    }

    const epoch = this._collapseEpoch;
    const results: FeatureFractureResult[] = [];
    const fracturedCandidates: SpatialFeatureCandidate[] = [];
    let totalPieces = 0;

    // Limit parallel Resource Worker slicing batches to keep UI/frame latency crisp.
    const concurrency = 4;
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (
        cursor < candidates.length &&
        results.length < targetLimit &&
        !this._closed &&
        this._collapseEpoch === epoch
      ) {
        const cand = candidates[cursor++]!;
        const sKey = spatialFeatureKey(cand.modelId, cand.set, cand.localId, cand.featureId);
        if (this._destroyedSpatialKeys.has(sKey)) {
          continue;
        }
        this._destroyedSpatialKeys.add(sKey);
        try {
          const res = await this.fractureFromPick(
            {
              kind: 'mztt',
              modelId: cand.modelId,
              component: cand.component,
              geometry: cand.geometry,
              ...(cand.featureId === undefined ? {} : { featureId: cand.featureId }),
            },
            undefined,
            options.fracture,
            { set: cand.set, localId: cand.localId }
          );
          if (res !== null) {
            results.push(res);
            fracturedCandidates.push(cand);
            totalPieces += res.pieceCount;
          } else {
            this._destroyedSpatialKeys.delete(sKey);
          }
        } catch (error: unknown) {
          this._destroyedSpatialKeys.delete(sKey);
          if (!this._closed) {
            console.warn('[MapZeta ModelCollection] fractureInVolume candidate failed:', error);
          }
        }
      }
    };

    const workers: Promise<void>[] = [];
    const laneCount = Math.min(concurrency, candidates.length);
    for (let i = 0; i < laneCount; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    if (this._closed || this._collapseEpoch !== epoch) {
      return {
        matched: matchedPhysicsCount,
        fractured: results.length,
        totalPieces,
        collapseScheduled: 0,
        results,
      };
    }

    if (options.field !== undefined) {
      this.setPhysicsField(options.field);
    }

    // Optional local structural support collapse (Chaos strain / anchor loss cascade).
    // Filter fractured seeds by resolved material `loadBearing` so non-structural curtain glass never collapses core columns.
    let collapseScheduled = 0;
    if (options.triggerSupportCollapse && fracturedCandidates.length > 0) {
      const loadBearingSeeds = fracturedCandidates.filter((cand) => {
        const snap = this._materialStore.resolve({
          explicitMaterial: options.fracture.material,
          modelId: cand.modelId,
          component: cand.component,
          ...(cand.featureId === undefined ? {} : { featureId: cand.featureId }),
          translucent: cand.translucent,
        });
        return snap !== undefined && deriveDestructionPhysics(snap).loadBearing;
      });
      const collapsePlan =
        loadBearingSeeds.length > 0
          ? this._spatialIndex.computeSupportCollapse(
              loadBearingSeeds,
              frame,
              this._destroyedSpatialKeys,
              options.maxCollapseTargets
            )
          : [];
      collapseScheduled = collapsePlan.length;
      for (let i = 0; i < collapsePlan.length; i++) {
        const { candidate, schedule } = collapsePlan[i]!;
        const cKey = spatialFeatureKey(
          candidate.modelId,
          candidate.set,
          candidate.localId,
          candidate.featureId
        );
        const timer = setTimeout(() => {
          this._collapseTimers.delete(timer);
          if (this._closed || this._collapseEpoch !== epoch || this._destroyedSpatialKeys.has(cKey)) {
            return;
          }
          this._destroyedSpatialKeys.add(cKey);
          const collapseOpts: NormalizedFeatureFractureOptions = {
            ...options.fracture,
            pieceCount: Math.max(4, Math.min(12, Math.round(options.fracture.pieceCount * 0.5))),
            ...(options.fracture.fractureDensity === undefined
              ? {}
              : { fractureDensity: Math.max(0.08, Math.min(0.45, options.fracture.fractureDensity * 0.5)) }),
            impulse: Math.min(4.5, options.fracture.impulse * 0.25),
            angularImpulse: Math.min(5, options.fracture.angularImpulse * 0.35),
          };
          void this.fractureFromPick(
            {
              kind: 'mztt',
              modelId: candidate.modelId,
              component: candidate.component,
              geometry: candidate.geometry,
              ...(candidate.featureId === undefined ? {} : { featureId: candidate.featureId }),
            },
            undefined,
            collapseOpts,
            { set: candidate.set, localId: candidate.localId }
          ).then((res) => {
            if (res === null) {
              this._destroyedSpatialKeys.delete(cKey);
            }
          });
        }, schedule.cascadeDelayMs);
        this._collapseTimers.add(timer);
      }
    }

    return {
      matched: matchedPhysicsCount,
      fractured: results.length,
      totalPieces,
      collapseScheduled,
      results,
    };
  }

  private _syncStaticColliders(frame: RigidBodyWorldFrame): void {
    const models: StaticProxyModelInput[] = [];
    const gpuBoxes: StaticProxyAabb[] = [];
    for (const entry of this._instances.values()) {
      if (
        entry.status !== 'ready' ||
        entry.bounds === undefined ||
        !this._materialStore.hasModelPhysics(entry.id, 'all')
      ) {
        continue;
      }
      models.push({
        modelId: entry.id,
        boundsCenterEcef: entry.bounds.center,
        boundsRadius: entry.bounds.radius,
      });
      const box = computeInsetCoreProxyAabb(frame, entry.bounds.center, entry.bounds.radius, entry.id);
      if (box !== undefined) {
        gpuBoxes.push(box);
      }
    }
    this._fractureRuntime.setGpuStaticBoxes(gpuBoxes);
    if (this._fractureRuntime.physicsMode === 'wasm-rapier') {
      this._staticColliders.syncModels(this._rigidBodyClient, frame, models);
    }
  }

  private _handleRigidBodyImpacts(impacts: readonly RbImpactOut[]): void {
    if (this._closed || !this._fractureRuntime.hasActiveFractures) {
      return;
    }
    const snap = this._fractureRuntime.inspect();
    const candidates = this._impactScheduler.selectCandidates(
      impacts,
      (slot) => this._fractureRuntime.getPieceImpactMetadata(slot),
      snap.totalPieces,
      performance.now()
    );
    if (candidates.length === 0) {
      return;
    }
    const frame = this._fractureRuntime.worldFrame;
    const maxLevel = this._impactScheduler.config.maxAutoFractureLevel;

    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]!;
      const slot = cand.piece.globalPieceIndex;
      let impactPointEcef: readonly [number, number, number] | undefined;
      if (frame !== undefined) {
        const pt = Matrix4.multiplyByPoint(
          frame.enuToEcef,
          new Cartesian3(cand.impactPointSim[0], cand.impactPointSim[1], cand.impactPointSim[2]),
          new Cartesian3()
        );
        impactPointEcef = [pt.x, pt.y, pt.z];
      }
      const autoAllowSecondary =
        cand.piece.resolvedMaterial?.allowSecondaryFracture ?? cand.piece.allowSecondaryFracture ?? true;
      const autoOptions: NormalizedFeatureFractureOptions = {
        pattern: 'auto',
        material: cand.piece.material ?? (cand.piece.translucent ? 'glass' : 'concrete'),
        pieceCount:
          cand.piece.resolvedMaterial?.fractureType === 'radial' || cand.piece.translucent ? 6 : 5,
        impulse: Math.min(10, Math.max(2.5, cand.closingSpeed * 0.35)),
        angularImpulse: Math.min(14, Math.max(3, cand.closingSpeed * 0.45)),
        gravity: this._fractureRuntime.gravity,
        ...(impactPointEcef === undefined ? {} : { impactPoint: impactPointEcef }),
        allowSecondaryFracture: autoAllowSecondary,
        maxFractureLevel: maxLevel,
        ...(cand.piece.resolvedMaterial === undefined
          ? {}
          : { resolvedMaterial: cand.piece.resolvedMaterial }),
      };
      void this.fractureFromPick(
        {
          kind: 'fracture',
          modelId: cand.piece.modelId,
          fractureId: cand.piece.fractureId,
          pieceId: slot,
        },
        undefined,
        autoOptions
      )
        .then((res) => {
          if (res !== null) {
            this._autoSecondaryFractures++;
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this._impactScheduler.completeJob(slot);
        });
    }
  }

  /** Revoke outstanding fracture requests and clear only runtime-owned masks. */
  async clearFractures(modelId?: number): Promise<void> {
    if (this._closed) {
      return;
    }

    this._destructionCommit.invalidate(modelId);
    this._fractureRuntime.clear(modelId);
    this._impactScheduler.reset();
    if (modelId === undefined) {
      this._collapseEpoch++;
      for (const t of this._collapseTimers) {
        clearTimeout(t);
      }
      this._collapseTimers.clear();
      this._destroyedSpatialKeys.clear();
      this._staticColliders.reset();
      this._autoSecondaryFractures = 0;
      this._materialStore.reclaimRetiredSlots();
    } else {
      this._staticColliders.removeModel(this._rigidBodyClient, modelId);
      const prefixF = `f:${modelId}:`;
      const prefixL = `l:${modelId}:`;
      for (const k of Array.from(this._destroyedSpatialKeys)) {
        if (k.startsWith(prefixF) || k.startsWith(prefixL)) {
          this._destroyedSpatialKeys.delete(k);
        }
      }
    }
    this._clearDestructionOwners(modelId);
    this._drawsRevision++;
    this._gltfStyleMutated = true;
  }

  private _clearDestructionOwners(modelId?: number): void {
    for (const [target, owner] of this._destructionOwners) {
      if (modelId !== undefined && target.modelId !== modelId) {
        continue;
      }

      this._destructionOwners.delete(target);

      if (owner.nanite !== undefined) {
        this._unified?.releasePreparedDestructionMasks(owner.nanite);
      }
    }

    if (modelId !== undefined) {
      this._unified?.clearDestructionMasks(modelId);
      this._gltfStyles.clearDestructionMasks(modelId);
      return;
    }

    for (const id of this._instances.keys()) {
      this._unified?.clearDestructionMasks(id);
      this._gltfStyles.clearDestructionMasks(id);
    }
  }

  private _publishDestructionOwner(owner: DestructionMaskOwner, masked: boolean): void {
    if (owner.nanite !== undefined) {
      const runtime = this._unified;
      if (runtime === undefined) {
        throw new Error('Unified runtime was retired before destruction commit.');
      }
      runtime.applyPreparedDestructionMasks(owner.nanite, masked);
    } else {
      this._gltfStyles.setDestructionMasks(owner.target.modelId, [owner.target], masked);
    }
  }

  /**
   * Multiple logical targets can resolve to the same local feature. Reapply
   * remaining owners after removing one so FIFO cannot expose a live group.
   * This runs only at a mask mutation boundary.
   */
  private _removeDestructionOwner(owner: DestructionMaskOwner): void {
    this._destructionOwners.delete(owner.target);
    this._publishDestructionOwner(owner, false);

    for (const other of this._destructionOwners.values()) {
      if (other.target.modelId === owner.target.modelId) {
        this._publishDestructionOwner(other, true);
      }
    }
  }

  private _enqueueFracture(
    token: DestructionCommitToken,
    desc: FractureMountDescriptor,
    prepared?: PreparedNaniteDestructionMask,
    expectedParentFractureId?: number
  ): Promise<MountedFracture | null> {
    const owner: DestructionMaskOwner | undefined =
      desc.hiddenTarget === undefined ? undefined : { target: desc.hiddenTarget, nanite: prepared };

    const recycled: DestructionMaskOwner[] = [];
    let appliedOwner = false;

    if (!this._geometryWorkRegistered) {
      this._geometryWorkRegistered = true;
      this._backend.setGeometryWork(this);
    }

    const pending = this._destructionCommit.enqueue<MountedFracture>({
      token,

      mount: () => {
        if (desc.parentPieceGlobalIndex !== undefined) {
          const current = this._fractureRuntime.getPieceSecondarySource(desc.parentPieceGlobalIndex);

          // A FIFO recycle can hand the same piece slot to a different group
          // between the GPU pose readback and this synchronous mount.
          if (
            current === undefined ||
            current.fractureId !== expectedParentFractureId ||
            current.modelId !== desc.modelId
          ) {
            throw new Error('Secondary fracture parent was retired.');
          }
        }

        return this._fractureRuntime.mountFracture(desc, true);
      },

      applyMask: (mounted) => {
        recycled.length = 0;
        appliedOwner = false;

        for (const target of mounted.recycledHiddenTargets) {
          const previous = this._destructionOwners.get(target);
          if (previous === undefined) {
            continue;
          }

          recycled.push(previous);
          this._removeDestructionOwner(previous);
          this._pendingMaskTouchedOpaque = true;
          if (previous.nanite === undefined) {
            this._pendingMaskTouchedGltf = true;
          }
        }

        if (owner !== undefined) {
          appliedOwner = true;
          this._destructionOwners.set(owner.target, owner);
          this._publishDestructionOwner(owner, true);
          if (!desc.translucent) {
            this._pendingMaskTouchedOpaque = true;
          }
          if (owner.nanite === undefined) {
            this._pendingMaskTouchedGltf = true;
          }
        }
      },

      rollbackMask: () => {
        try {
          if (owner !== undefined && appliedOwner) {
            this._removeDestructionOwner(owner);
            appliedOwner = false;
          }
        } finally {
          for (let i = recycled.length - 1; i >= 0; i--) {
            const previous = recycled[i]!;
            this._destructionOwners.set(previous.target, previous);
            this._publishDestructionOwner(previous, true);
          }
          recycled.length = 0;
        }

        if (!desc.translucent || recycled.length > 0) {
          this._drawsRevision++;
        }
        if (owner !== undefined && owner.nanite === undefined) {
          this._gltfStyleMutated = true;
        }
        this._pendingMaskTouchedOpaque = false;
        this._pendingMaskTouchedGltf = false;
      },

      rollbackMount: (mounted) => {
        this._fractureRuntime.rollbackMountedFracture(mounted.rollbackHandle!);
      },

      commitMount: (mounted) => {
        this._fractureRuntime.commitMountedFracture(mounted.rollbackHandle!);

        for (const previous of recycled) {
          if (previous.nanite !== undefined) {
            this._unified?.releasePreparedDestructionMasks(previous.nanite);
          }
        }
        recycled.length = 0;
      },
    });

    return pending.finally(() => {
      if (
        prepared !== undefined &&
        (owner === undefined || this._destructionOwners.get(owner.target) !== owner)
      ) {
        this._unified?.releasePreparedDestructionMasks(prepared);
      }
    });
  }

  /** Programmatically fracture a feature, primitive, or component target without screen picking. */
  async fractureFeature(
    target: NormalizedModelStyleTarget,
    options: NormalizedFeatureFractureOptions
  ): Promise<FeatureFractureResult | null> {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    const entry = this._get(target.modelId);
    if (entry.status !== 'ready') {
      return null;
    }
    if (entry.mztt !== undefined) {
      const ctx = this._unified?.getFractureTileContext(entry.id);
      if (ctx === undefined) {
        return null;
      }
      if (target.kind === 'component') {
        const comp = ctx.components[target.component];
        if (comp === undefined) {
          return null;
        }
        return await this.fractureFromPick(
          {
            kind: 'mztt',
            modelId: entry.id,
            component: target.component,
            geometry: comp.geometry,
          },
          undefined,
          options
        );
      }
      if (target.kind === 'feature' || target.kind === 'primitive') {
        if (ctx.featureDescriptor === undefined) {
          return null;
        }
        const query =
          target.kind === 'feature'
            ? { kind: 'feature' as const, featureId: target.featureId }
            : {
                kind: 'primitive' as const,
                sourcePrimitive: target.sourcePrimitive,
                ...(target.sourceMesh === undefined ? {} : { sourceMesh: target.sourceMesh }),
              };
        const queryKey =
          target.kind === 'feature'
            ? `resolve-feature:${target.featureId}`
            : `resolve-primitive:${target.sourceMesh ?? '*'}:${target.sourcePrimitive}`;

        const queryToken = this._destructionCommit.beginToken(entry.id, queryKey);
        if (queryToken === undefined) {
          return null;
        }

        const operation = this._resources.requestNativeStream({
          action: 'resolveFeatureTargets',
          ...ctx.featureDescriptor,
          queries: [query],
        });

        const res = await operation.promise.catch((error: unknown) => {
          const valid = this._destructionCommit.isTokenValid(queryToken);
          this._destructionCommit.releaseToken(queryToken);
          if (!valid) {
            return undefined;
          }
          throw error;
        });

        const valid = this._destructionCommit.isTokenValid(queryToken);
        this._destructionCommit.releaseToken(queryToken);

        if (!valid || res === undefined || res.kind !== 'featureTargets') {
          return null;
        }
        const match = res.results[0]?.matches[0];
        if (match === undefined) {
          return null;
        }
        const indexed =
          target.kind === 'feature'
            ? this._spatialIndex.findFeatureById(entry.id, target.featureId)
            : undefined;
        const geom =
          indexed?.geometry ??
          match.constantGeometries[0] ??
          match.pagedGeometries[0] ??
          ctx.components[0]?.geometry ??
          0;
        const compIdx =
          indexed?.component ??
          Math.max(
            0,
            ctx.components.findIndex((c) => c.geometry === geom)
          );
        return await this.fractureFromPick(
          {
            kind: 'mztt',
            modelId: entry.id,
            component: compIdx,
            geometry: geom,
            ...(target.kind === 'feature' ? { featureId: target.featureId } : {}),
            ...(target.kind === 'primitive'
              ? {
                  sourcePrimitive: target.sourcePrimitive,
                  ...(target.sourceMesh === undefined ? {} : { sourceMesh: target.sourceMesh }),
                }
              : {}),
          },
          undefined,
          options,
          { set: match.set, localId: match.localId }
        );
      }
      return null;
    }

    // Static glTF target.
    const hit: ScenePickResult = {
      kind: 'gltf',
      modelId: entry.id,
      ...(target.kind === 'feature' ? { featureId: target.featureId } : {}),
      ...(target.kind === 'primitive'
        ? {
            sourcePrimitive: target.sourcePrimitive,
            ...(target.sourceMesh === undefined ? {} : { sourceMesh: target.sourceMesh }),
          }
        : {}),
    };
    return await this.fractureFromPick(hit, undefined, options);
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
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }

    // Branch A: Secondary fracture on an already flying or settled shard.
    if (hit.kind === 'fracture') {
      const pieceId = hit.pieceId;
      if (pieceId === undefined || !options.allowSecondaryFracture) {
        return null;
      }
      const key = `fracture:${pieceId}`;
      const source = this._fractureRuntime.getPieceSecondarySource(pieceId);
      if (source === undefined || source.fractureLevel >= options.maxFractureLevel) {
        return null;
      }
      if (
        source.modelId !== hit.modelId ||
        (hit.fractureId !== undefined && source.fractureId !== hit.fractureId)
      ) {
        return null;
      }

      const token = this._destructionCommit.beginToken(hit.modelId, key);
      if (token === undefined) {
        return null;
      }

      try {
        const parentPose = await this._fractureRuntime.readPieceGpuPose(pieceId);
        if (!this._destructionCommit.isTokenValid(token)) {
          return null;
        }

        // Transform world ray/impact into the live parent piece's rotated local centroid frame.
        const invWorld = Matrix4.inverse(source.worldMatrix, new Matrix4());
        const invQ: readonly [number, number, number, number] = [
          -parentPose.quat[0],
          -parentPose.quat[1],
          -parentPose.quat[2],
          parentPose.quat[3],
        ];
        const rotByInvQ = (v: readonly [number, number, number]): readonly [number, number, number] => {
          const qx = invQ[0];
          const qy = invQ[1];
          const qz = invQ[2];
          const qw = invQ[3];
          const tx = 2 * (qy * v[2] - qz * v[1]);
          const ty = 2 * (qz * v[0] - qx * v[2]);
          const tz = 2 * (qx * v[1] - qy * v[0]);
          return [
            v[0] + qw * tx + (qy * tz - qz * ty),
            v[1] + qw * ty + (qz * tx - qx * tz),
            v[2] + qw * tz + (qx * ty - qy * tx),
          ];
        };

        let rayOriginLocal: readonly [number, number, number] | undefined;
        let rayDirLocal: readonly [number, number, number] | undefined;
        if (ray !== undefined) {
          const oParent = Matrix4.multiplyByPoint(invWorld, ray.origin, new Cartesian3());
          const dParent = Matrix4.multiplyByPointAsVector(invWorld, ray.direction, new Cartesian3());
          Cartesian3.normalize(dParent, dParent);
          rayOriginLocal = rotByInvQ([
            oParent.x - parentPose.pos[0],
            oParent.y - parentPose.pos[1],
            oParent.z - parentPose.pos[2],
          ]);
          rayDirLocal = rotByInvQ([dParent.x, dParent.y, dParent.z]);
        }

        let subResolvedParams: ResolvedSliceMaterialParams;
        let subSnap: DestructionMaterialSnapshot | undefined;
        if (options.material === 'auto' && source.resolvedMaterial !== undefined) {
          subResolvedParams = { ...source.resolvedMaterial, parentMassTons: source.mass };
        } else {
          subSnap = this._materialStore.resolve({
            explicitMaterial: options.material === 'auto' ? source.material : options.material,
            modelId: source.modelId,
            ...(source.component === undefined ? {} : { component: source.component }),
            ...(source.featureId === undefined ? {} : { featureId: source.featureId }),
            translucent: source.translucent,
            exteriorColor: source.exteriorColor,
          });
          if (subSnap === undefined) {
            return null;
          }
          subResolvedParams = buildResolvedSliceMaterialParams(subSnap, source.mass);
        }
        const resolvedSubMaterial = subResolvedParams.id;
        const subOptions: NormalizedFeatureFractureOptions = {
          ...options,
          material: resolvedSubMaterial,
          resolvedMaterial: subResolvedParams,
          pieceCount: Math.max(4, Math.min(16, Math.round(options.pieceCount * 0.5))),
          ...(options.fractureDensity === undefined
            ? {}
            : { fractureDensity: Math.max(0.08, Math.min(0.55, options.fractureDensity * 0.55)) }),
        };
        const streamRes = await this._resources.requestNativeStream({
          action: 'fractureRawMesh',
          positions: new Float32Array(source.localPositions),
          indices: new Uint32Array(source.localIndices),
          translucent: source.translucent,
          ...(rayOriginLocal === undefined ? {} : { rayOriginLocal }),
          ...(rayDirLocal === undefined ? {} : { rayDirLocal }),
          options: subOptions,
        }).promise;
        if (
          !this._destructionCommit.isTokenValid(token) ||
          streamRes.kind !== 'fracturePackage' ||
          streamRes.package.pieceCount === 0
        ) {
          return null;
        }
        const pkg = streamRes.package;
        if (source.translucent) {
          await this._ensureGlassOit(false);
          if (!this._destructionCommit.isTokenValid(token)) {
            return null;
          }
        }

        const mounted = await this._enqueueFracture(
          token,
          {
            modelId: source.modelId,
            hitKind: 'fracture',
            featureId: source.featureId,
            sourceMesh: source.sourceMesh,
            sourcePrimitive: source.sourcePrimitive,
            component: source.component,
            geometry: source.geometry,
            fractureLevel: source.fractureLevel + 1,
            parentPieceGlobalIndex: pieceId,
            translucent: source.translucent,
            material: resolvedSubMaterial,
            resolvedMaterial: subResolvedParams,
            allowSecondaryFracture:
              options.allowSecondaryFracture && subResolvedParams.allowSecondaryFracture,
            exteriorColor: source.exteriorColor,
            interiorColor:
              resolvedSubMaterial === source.material
                ? source.interiorColor
                : this._deriveInteriorColor(
                    source.exteriorColor,
                    source.translucent,
                    resolvedSubMaterial,
                    options.interiorColor,
                    subResolvedParams.fallbackInteriorRgba
                  ),
            worldMatrix: source.worldMatrix,
            upLocal: source.upLocal,
            groundLevelLocal: source.groundLevelLocal,
            gravity: options.gravity,
            parentPose,
            pkg,
          },
          undefined,
          source.fractureId
        );

        if (mounted === null || !this._destructionCommit.isTokenValid(token)) {
          return null;
        }

        return {
          fractureId: mounted.fractureId,
          modelId: source.modelId,
          pieceCount: mounted.pieceCount,
          triangleCount: mounted.triangleCount,
          pattern: pkg.pattern,
          material: resolvedSubMaterial,
          fractureLevel: source.fractureLevel + 1,
          translucent: source.translucent,
          hitKind: 'fracture',
          ...(source.featureId === undefined ? {} : { featureId: source.featureId }),
          ...(source.sourceMesh === undefined ? {} : { sourceMesh: source.sourceMesh }),
          ...(source.sourcePrimitive === undefined ? {} : { sourcePrimitive: source.sourcePrimitive }),
          parentPieceId: pieceId,
          extractMs: pkg.extractMs,
          fractureMs: pkg.fractureMs,
        };
      } catch (error) {
        if (!this._destructionCommit.isTokenValid(token)) {
          return null;
        }
        throw error;
      } finally {
        this._destructionCommit.releaseToken(token);
      }
    }

    // Branch B: Unified MZTT Nanite feature fracture.
    if (hit.kind === 'mztt') {
      const ctx = this._unified?.getFractureTileContext(hit.modelId);
      if (ctx === undefined) {
        return null;
      }
      const compIdx = hit.component ?? 0;
      const comp = ctx.components[compIdx];
      if (comp === undefined) {
        return null;
      }
      const key = `mztt:${hit.modelId}:${hit.featureId !== undefined ? String(hit.featureId) : `c${compIdx}`}`;
      const token = this._destructionCommit.beginToken(hit.modelId, key);
      if (token === undefined) {
        return null;
      }

      try {
        let mzftSet = resolvedMzft?.set ?? 0;
        let mzftLocalId = resolvedMzft?.localId ?? 0;
        let hiddenTarget: NormalizedModelStyleTarget;

        if (ctx.featureDescriptor !== undefined && hit.featureId !== undefined) {
          if (resolvedMzft === undefined) {
            const targetRes = await this._resources.requestNativeStream({
              action: 'resolveFeatureTargets',
              ...ctx.featureDescriptor,
              queries: [{ kind: 'feature', featureId: hit.featureId }],
            }).promise;

            if (!this._destructionCommit.isTokenValid(token) || targetRes.kind !== 'featureTargets') {
              return null;
            }

            const m = targetRes.results[0]?.matches[0];
            if (m === undefined) {
              return null;
            }

            mzftSet = m.set;
            mzftLocalId = m.localId;
          }
          hiddenTarget = { kind: 'feature', modelId: hit.modelId, featureId: hit.featureId };
        } else if (ctx.featureDescriptor !== undefined && hit.sourcePrimitive !== undefined) {
          if (resolvedMzft === undefined) {
            const targetRes = await this._resources.requestNativeStream({
              action: 'resolveFeatureTargets',
              ...ctx.featureDescriptor,
              queries: [
                {
                  kind: 'primitive',
                  sourcePrimitive: hit.sourcePrimitive,
                  ...(hit.sourceMesh === undefined ? {} : { sourceMesh: hit.sourceMesh }),
                },
              ],
            }).promise;

            if (!this._destructionCommit.isTokenValid(token) || targetRes.kind !== 'featureTargets') {
              return null;
            }

            const m = targetRes.results[0]?.matches[0];
            if (m === undefined) {
              return null;
            }

            mzftSet = m.set;
            mzftLocalId = m.localId;
          }
          hiddenTarget = {
            kind: 'primitive',
            modelId: hit.modelId,
            sourcePrimitive: hit.sourcePrimitive,
            ...(hit.sourceMesh === undefined ? {} : { sourceMesh: hit.sourceMesh }),
          };
        } else {
          hiddenTarget = { kind: 'component', modelId: hit.modelId, component: compIdx };
        }

        const worldMatrix = comp.matrix;
        const { rayOriginLocal, rayDirLocal, impactLocal, impactNormalLocal } =
          this._transformRayAndImpactToLocal(worldMatrix, ray, options);
        const { upLocal, groundLevelLocal } = this._computeFractureGroundFrame(worldMatrix, hit.modelId);

        const extColor: readonly [number, number, number, number] = [
          comp.color[0] ?? 0.78,
          comp.color[1] ?? 0.78,
          comp.color[2] ?? 0.8,
          comp.color[3] ?? 1.0,
        ];
        const matSnap = this._materialStore.resolve({
          explicitMaterial: options.material,
          modelId: hit.modelId,
          component: compIdx,
          ...(hit.featureId === undefined ? {} : { featureId: hit.featureId }),
          translucent: comp.blend,
          exteriorColor: extColor,
        });
        if (matSnap === undefined) {
          return null;
        }
        const resolvedMaterial = matSnap.id;
        const resolvedSliceMat = buildResolvedSliceMaterialParams(matSnap);
        const mzttOptions: NormalizedFeatureFractureOptions = {
          ...options,
          material: resolvedMaterial,
          resolvedMaterial: resolvedSliceMat,
        };

        const streamRes = await this._resources.requestNativeStream({
          action: 'fractureMzttFeature',
          tileUrl: ctx.tileUrl,
          ...(ctx.featureDescriptor === undefined ? {} : { feature: ctx.featureDescriptor }),
          ...(ctx.catalog === undefined ? {} : { catalog: ctx.catalog }),
          geometry: hit.geometry ?? comp.geometry,
          set: mzftSet,
          localId: mzftLocalId,
          ...(hit.page === undefined ? {} : { hintPage: hit.page }),
          ...(hit.cluster === undefined ? {} : { hintCluster: hit.cluster }),
          translucent: comp.blend,
          ...(rayOriginLocal === undefined ? {} : { rayOriginLocal }),
          ...(rayDirLocal === undefined ? {} : { rayDirLocal }),
          ...(impactLocal === undefined ? {} : { impactLocal }),
          ...(impactNormalLocal === undefined ? {} : { impactNormalLocal }),
          options: mzttOptions,
        }).promise;

        if (
          !this._destructionCommit.isTokenValid(token) ||
          streamRes.kind !== 'fracturePackage' ||
          streamRes.package.pieceCount === 0
        ) {
          return null;
        }
        const pkg = streamRes.package;
        const intColor = this._deriveInteriorColor(
          extColor,
          comp.blend,
          resolvedMaterial,
          options.interiorColor,
          resolvedSliceMat.fallbackInteriorRgba
        );

        if (comp.blend) {
          await this._ensureGlassOit(false);
          if (!this._destructionCommit.isTokenValid(token)) {
            return null;
          }
        }

        const runtime = this._unified;
        if (runtime === undefined) {
          return null;
        }

        const prepared = await runtime.prepareDestructionMasks(hit.modelId, [hiddenTarget]);

        if (!this._destructionCommit.isTokenValid(token) || prepared === undefined) {
          if (prepared !== undefined) {
            runtime.releasePreparedDestructionMasks(prepared);
          }
          return null;
        }

        const mounted = await this._enqueueFracture(
          token,
          {
            modelId: hit.modelId,
            hitKind: 'mztt',
            hiddenTarget,
            featureId: hit.featureId,
            sourceMesh: hit.sourceMesh,
            sourcePrimitive: hit.sourcePrimitive,
            component: compIdx,
            geometry: hit.geometry ?? comp.geometry,
            fractureLevel: 1,
            translucent: comp.blend,
            material: resolvedMaterial,
            resolvedMaterial: resolvedSliceMat,
            allowSecondaryFracture:
              options.allowSecondaryFracture && resolvedSliceMat.allowSecondaryFracture,
            exteriorColor: extColor,
            interiorColor: intColor,
            worldMatrix,
            upLocal,
            groundLevelLocal,
            gravity: options.gravity,
            pkg,
          },
          prepared
        );

        if (mounted === null || !this._destructionCommit.isTokenValid(token)) {
          return null;
        }

        const impactEcef = Matrix4.multiplyByPoint(
          worldMatrix,
          new Cartesian3(pkg.impactLocal[0], pkg.impactLocal[1], pkg.impactLocal[2]),
          new Cartesian3()
        );
        return {
          fractureId: mounted.fractureId,
          modelId: hit.modelId,
          pieceCount: mounted.pieceCount,
          triangleCount: mounted.triangleCount,
          pattern: pkg.pattern,
          material: resolvedMaterial,
          fractureLevel: 1,
          translucent: comp.blend,
          hitKind: 'mztt',
          ...(hit.featureId === undefined ? {} : { featureId: hit.featureId }),
          ...(hit.sourceMesh === undefined ? {} : { sourceMesh: hit.sourceMesh }),
          ...(hit.sourcePrimitive === undefined ? {} : { sourcePrimitive: hit.sourcePrimitive }),
          impactPoint: [impactEcef.x, impactEcef.y, impactEcef.z],
          extractMs: pkg.extractMs,
          fractureMs: pkg.fractureMs,
        };
      } catch (error) {
        if (!this._destructionCommit.isTokenValid(token)) {
          return null;
        }
        throw error;
      } finally {
        this._destructionCommit.releaseToken(token);
      }
    }

    // Branch C: Static glTF primitive / feature fracture.
    const entry = this._instances.get(hit.modelId);
    if (entry === undefined || entry.status !== 'ready' || entry.draws.length === 0) {
      return null;
    }
    const draw =
      entry.draws.find(
        (d) =>
          (hit.sourcePrimitive === undefined ||
            (d.data.sourcePrimitive ?? d.data.geometry) === hit.sourcePrimitive) &&
          (hit.sourceMesh === undefined || d.data.sourceMesh === hit.sourceMesh)
      ) ?? entry.draws[0]!;
    if (draw.geometry.cpuPositions === undefined || draw.geometry.cpuIndices === undefined) {
      return null;
    }
    const key = `gltf:${hit.modelId}:${hit.featureId !== undefined ? String(hit.featureId) : `p${draw.data.sourcePrimitive ?? draw.data.geometry}`}`;
    const token = this._destructionCommit.beginToken(hit.modelId, key);

    if (token === undefined) {
      return null;
    }

    try {
      if (hit.featureId !== undefined && draw.geometry.featureIds === undefined) {
        return null;
      }

      const extracted = this._extractGltfDrawFeatureMesh(draw, hit.featureId);
      if (extracted.indices.length === 0) {
        return null;
      }
      const extColor: readonly [number, number, number, number] = draw.styledBaseRgba ?? [
        draw.values.color[0] ?? 0.85,
        draw.values.color[1] ?? 0.85,
        draw.values.color[2] ?? 0.85,
        draw.values.color[3] ?? 1.0,
      ];
      const translucent = Boolean(draw.styleTranslucent || extColor[3] < 0.99);
      const gltfMatSnap = this._materialStore.resolve({
        explicitMaterial: options.material,
        modelId: hit.modelId,
        ...(hit.featureId === undefined ? {} : { featureId: hit.featureId }),
        translucent,
        exteriorColor: extColor,
      });
      if (gltfMatSnap === undefined) {
        return null;
      }
      const resolvedMaterial = gltfMatSnap.id;
      const gltfSliceMat = buildResolvedSliceMaterialParams(gltfMatSnap);
      const gltfOptions: NormalizedFeatureFractureOptions = {
        ...options,
        material: resolvedMaterial,
        resolvedMaterial: gltfSliceMat,
      };
      const intColor = this._deriveInteriorColor(
        extColor,
        translucent,
        resolvedMaterial,
        options.interiorColor,
        gltfSliceMat.fallbackInteriorRgba
      );

      const { rayOriginLocal, rayDirLocal, impactLocal, impactNormalLocal } =
        this._transformRayAndImpactToLocal(draw.world, ray, options);
      const { upLocal, groundLevelLocal } = this._computeFractureGroundFrame(draw.world, hit.modelId);

      const streamRes = await this._resources.requestNativeStream({
        action: 'fractureRawMesh',
        positions: extracted.positions,
        indices: extracted.indices,
        translucent,
        ...(rayOriginLocal === undefined ? {} : { rayOriginLocal }),
        ...(rayDirLocal === undefined ? {} : { rayDirLocal }),
        ...(impactLocal === undefined ? {} : { impactLocal }),
        ...(impactNormalLocal === undefined ? {} : { impactNormalLocal }),
        options: gltfOptions,
      }).promise;

      if (
        !this._destructionCommit.isTokenValid(token) ||
        streamRes.kind !== 'fracturePackage' ||
        streamRes.package.pieceCount === 0
      ) {
        return null;
      }
      const pkg = streamRes.package;
      const hiddenTarget: NormalizedModelStyleTarget =
        hit.featureId !== undefined
          ? {
              kind: 'feature',
              modelId: hit.modelId,
              featureId: hit.featureId,
              sourcePrimitive: draw.data.sourcePrimitive ?? draw.data.geometry,
            }
          : {
              kind: 'primitive',
              modelId: hit.modelId,
              sourcePrimitive: draw.data.sourcePrimitive ?? draw.data.geometry,
              ...(draw.data.sourceMesh === undefined ? {} : { sourceMesh: draw.data.sourceMesh }),
              ...(draw.data.sourceNode === undefined ? {} : { sourceNode: draw.data.sourceNode }),
            };

      if (translucent) {
        await this._ensureGlassOit(false);
        if (!this._destructionCommit.isTokenValid(token)) {
          return null;
        }
      }

      this._gltfStyles.prepareDestructionDraws(hit.modelId, entry.draws);

      const mounted = await this._enqueueFracture(token, {
        modelId: hit.modelId,
        hitKind: 'gltf',
        hiddenTarget,
        featureId: hit.featureId,
        sourceMesh: draw.data.sourceMesh,
        sourcePrimitive: draw.data.sourcePrimitive ?? draw.data.geometry,
        fractureLevel: 1,
        translucent,
        material: resolvedMaterial,
        resolvedMaterial: gltfSliceMat,
        allowSecondaryFracture: options.allowSecondaryFracture && gltfSliceMat.allowSecondaryFracture,
        exteriorColor: extColor,
        interiorColor: intColor,
        worldMatrix: draw.world,
        upLocal,
        groundLevelLocal,
        gravity: options.gravity,
        pkg,
      });

      if (mounted === null || !this._destructionCommit.isTokenValid(token)) {
        return null;
      }

      const impactEcef = Matrix4.multiplyByPoint(
        draw.world,
        new Cartesian3(pkg.impactLocal[0], pkg.impactLocal[1], pkg.impactLocal[2]),
        new Cartesian3()
      );
      return {
        fractureId: mounted.fractureId,
        modelId: hit.modelId,
        pieceCount: mounted.pieceCount,
        triangleCount: mounted.triangleCount,
        pattern: pkg.pattern,
        material: resolvedMaterial,
        fractureLevel: 1,
        translucent,
        hitKind: 'gltf',
        ...(hit.featureId === undefined ? {} : { featureId: hit.featureId }),
        ...(draw.data.sourceMesh === undefined ? {} : { sourceMesh: draw.data.sourceMesh }),
        sourcePrimitive: draw.data.sourcePrimitive ?? draw.data.geometry,
        impactPoint: [impactEcef.x, impactEcef.y, impactEcef.z],
        extractMs: pkg.extractMs,
        fractureMs: pkg.fractureMs,
      };
    } catch (error) {
      if (!this._destructionCommit.isTokenValid(token)) {
        return null;
      }
      throw error;
    } finally {
      this._destructionCommit.releaseToken(token);
    }
  }

  private _deriveInteriorColor(
    exterior: readonly [number, number, number, number],
    translucent: boolean,
    material: ResolvedDestructionMaterial,
    override?: readonly [number, number, number, number],
    fallbackBase?: readonly [number, number, number, number]
  ): readonly [number, number, number, number] {
    if (override !== undefined) {
      return override;
    }
    if (translucent || material === 'glass' || material === 'temperedGlass' || material === 'laminatedGlass') {
      // Crisp light frosted glass edge.
      return [
        Math.min(1, exterior[0] * 1.12 + 0.24),
        Math.min(1, exterior[1] * 1.12 + 0.24),
        Math.min(1, exterior[2] * 1.1 + 0.22),
        Math.min(0.84, Math.max(0.56, exterior[3] + 0.24)),
      ];
    }
    const base = fallbackBase ?? getDestructionMaterialPreset(material).defaultInteriorColor;
    // Blend the material preset's authentic cross-section tone (concrete grey, bright brushed steel,
    // warm masonry stone, or timber grain) with a subtle exterior tint so cuts stay legible.
    return [
      Math.max(0.06, base[0] * 0.72 + exterior[0] * 0.28),
      Math.max(0.06, base[1] * 0.72 + exterior[1] * 0.28),
      Math.max(0.06, base[2] * 0.72 + exterior[2] * 0.28),
      1.0,
    ];
  }

  private _transformRayAndImpactToLocal(
    worldMatrix: Matrix4,
    ray: { readonly origin: Cartesian3; readonly direction: Cartesian3 } | undefined,
    options: NormalizedFeatureFractureOptions
  ): {
    readonly rayOriginLocal?: readonly [number, number, number];
    readonly rayDirLocal?: readonly [number, number, number];
    readonly impactLocal?: readonly [number, number, number];
    readonly impactNormalLocal?: readonly [number, number, number];
  } {
    const inv = Matrix4.inverse(worldMatrix, new Matrix4());
    let rayOriginLocal: readonly [number, number, number] | undefined;
    let rayDirLocal: readonly [number, number, number] | undefined;
    let impactLocal: readonly [number, number, number] | undefined;
    let impactNormalLocal: readonly [number, number, number] | undefined;
    if (ray !== undefined) {
      const o = Matrix4.multiplyByPoint(inv, ray.origin, new Cartesian3());
      const d = Matrix4.multiplyByPointAsVector(inv, ray.direction, new Cartesian3());
      Cartesian3.normalize(d, d);
      rayOriginLocal = [o.x, o.y, o.z];
      rayDirLocal = [d.x, d.y, d.z];
    }
    if (options.impactPoint !== undefined) {
      const pt = Matrix4.multiplyByPoint(
        inv,
        new Cartesian3(options.impactPoint[0], options.impactPoint[1], options.impactPoint[2]),
        new Cartesian3()
      );
      impactLocal = [pt.x, pt.y, pt.z];
    }
    if (options.impactNormal !== undefined) {
      const n = Matrix4.multiplyByPointAsVector(
        inv,
        new Cartesian3(options.impactNormal[0], options.impactNormal[1], options.impactNormal[2]),
        new Cartesian3()
      );
      Cartesian3.normalize(n, n);
      impactNormalLocal = [n.x, n.y, n.z];
    }
    return {
      ...(rayOriginLocal === undefined ? {} : { rayOriginLocal }),
      ...(rayDirLocal === undefined ? {} : { rayDirLocal }),
      ...(impactLocal === undefined ? {} : { impactLocal }),
      ...(impactNormalLocal === undefined ? {} : { impactNormalLocal }),
    };
  }

  /** Compute local ENU up direction and realistic ground-plane height so falling shards settle on ground. */
  private _computeFractureGroundFrame(
    worldMatrix: Matrix4,
    modelId: number
  ): { readonly upLocal: readonly [number, number, number]; readonly groundLevelLocal: number } {
    const entry = this._instances.get(modelId);
    const anchor =
      entry?.bounds !== undefined
        ? Cartesian3.clone(entry.bounds.center, new Cartesian3())
        : Matrix4.getTranslation(worldMatrix, new Cartesian3());
    const anchorMag = Cartesian3.magnitude(anchor);
    const upWorld =
      anchorMag > 1e5 ? Cartesian3.normalize(anchor, new Cartesian3()) : new Cartesian3(0, 0, 1);

    let groundProjWorld: number;
    if (anchorMag > 1e5) {
      const surface = Ellipsoid.WGS84.scaleToGeodeticSurface(anchor, new Cartesian3());
      const surfaceProj = surface !== undefined ? Cartesian3.dot(surface, upWorld) : anchorMag - 5;
      const modelCenterProj = Cartesian3.dot(anchor, upWorld);
      const modelRadius = entry?.bounds?.radius ?? 10;
      const heightAboveSurface = modelCenterProj - modelRadius - surfaceProj;
      if (this._instances.size === 1 && heightAboveSurface > 12) {
        // Elevated single glTF fixture: place virtual floor slightly below the fixture so shards stay in view.
        groundProjWorld = Math.max(
          surfaceProj,
          modelCenterProj - modelRadius - Math.min(8, modelRadius * 2.5)
        );
      } else {
        groundProjWorld = surfaceProj;
      }
    } else {
      const modelCenterProj = Cartesian3.dot(anchor, upWorld);
      const modelRadius = entry?.bounds?.radius ?? 2;
      groundProjWorld = modelCenterProj - modelRadius - Math.min(4, modelRadius);
    }

    const inv = Matrix4.inverse(worldMatrix, new Matrix4());
    const upLocalVec = Matrix4.multiplyByPointAsVector(inv, upWorld, new Cartesian3());
    Cartesian3.normalize(upLocalVec, upLocalVec);
    const groundPtWorld = Cartesian3.multiplyByScalar(upWorld, groundProjWorld, new Cartesian3());
    const groundPtLocal = Matrix4.multiplyByPoint(inv, groundPtWorld, new Cartesian3());
    const groundLevelLocal = Cartesian3.dot(groundPtLocal, upLocalVec);
    return {
      upLocal: [upLocalVec.x, upLocalVec.y, upLocalVec.z],
      groundLevelLocal,
    };
  }

  private _extractGltfDrawFeatureMesh(
    draw: Draw,
    featureId: number | bigint | undefined
  ): { readonly positions: Float32Array<ArrayBuffer>; readonly indices: Uint32Array<ArrayBuffer> } {
    const srcPos = draw.geometry.cpuPositions!;
    const srcIdx = draw.geometry.cpuIndices!;
    const fids = draw.geometry.featureIds;
    if (featureId === undefined || fids === undefined) {
      const positions = new Float32Array(new ArrayBuffer(srcPos.byteLength));
      positions.set(srcPos);
      const indices = new Uint32Array(new ArrayBuffer(srcIdx.length * 4));
      indices.set(srcIdx);
      return { positions, indices };
    }
    const targetFid = Number(featureId);
    const outPos: number[] = [];
    const outIdx: number[] = [];
    const remap = new Map<number, number>();
    const emit = (v: number): number => {
      let id = remap.get(v);
      if (id === undefined) {
        id = outPos.length / 3;
        outPos.push(srcPos[v * 3]!, srcPos[v * 3 + 1]!, srcPos[v * 3 + 2]!);
        remap.set(v, id);
      }
      return id;
    };
    for (let i = 0; i + 2 < srcIdx.length; i += 3) {
      const v0 = srcIdx[i]!;
      const v1 = srcIdx[i + 1]!;
      const v2 = srcIdx[i + 2]!;
      if (fids[v0] === targetFid) {
        outIdx.push(emit(v0), emit(v1), emit(v2));
      }
    }
    const positions = new Float32Array(new ArrayBuffer(outPos.length * 4));
    positions.set(outPos);
    const indices = new Uint32Array(new ArrayBuffer(outIdx.length * 4));
    indices.set(outIdx);
    return { positions, indices };
  }

  /** Registered models share one scene-linear SDR surface. */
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
      if (entry.mztt !== undefined) {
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

  /**
   * Clear style overrides on specific targets, on one model, or across all models.
   */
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
    if (entry.mztt !== undefined) {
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

  private async _syncGltfStyles(entry: Instance): Promise<void> {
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

  private _syncResidencyDynamicBounds(): void {
    const custom = this._customProgramOptions;
    const customEnabled = custom !== undefined && custom.enabled;
    const explode = this._explodeOptions;
    const explodeEnabled = explode !== undefined && explode.enabled && explode.progress > 0;
    let explodeExpand = 0;
    if (explodeEnabled) {
      const modeMult = explode.mode === 'layered' ? 1.35 : explode.mode === 'spiral' ? 1.65 : 1.55;
      explodeExpand = explode.progress * Math.max(0, explode.radius) * modeMult + 6;
    }
    for (const entry of this._instances.values()) {
      const residency = entry.mztt?.residency;
      if (residency === undefined) {
        continue;
      }
      const coversCustom =
        customEnabled && (custom.modelIds === undefined || custom.modelIds.includes(entry.id));
      if (coversCustom) {
        if (custom.boundsPolicy.mode === 'bounded') {
          residency.setDynamicBoundsPolicy(custom.boundsPolicy.maxDisplacementMeters + 6, false);
        } else {
          // Both 'refit' and 'unbounded' keep the tile resident on CPU and delegate exact frustum culling to GPU dynRootBox.
          residency.setDynamicBoundsPolicy(0, true);
        }
        continue;
      }
      const coversExplode =
        explodeEnabled && (explode.modelIds === undefined || explode.modelIds.includes(entry.id));
      if (coversExplode) {
        residency.setDynamicBoundsPolicy(explodeExpand, false);
      } else {
        residency.setDynamicBoundsPolicy(0, false);
      }
    }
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

  private async _syncGltfTransforms(entry: Instance, updateManual = true): Promise<void> {
    if (entry.mztt !== undefined || entry.draws.length === 0) {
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
    if (this._oitStage === undefined) {
      this._oitPreparing ??= NativeGlassOit.create(this._backend).catch((error) => {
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
    if (withUnifiedGlass && this._unified !== undefined && !this._closed) {
      await this._unified.prepareGlass();
    }
  }

  private async _replayPendingStyleOps(entry: Instance): Promise<void> {
    const ops = entry.pendingStyleOps;
    if (ops === undefined || ops.length === 0) {
      return;
    }
    entry.pendingStyleOps = undefined;
    for (const op of ops) {
      if (this._instances.get(entry.id) !== entry || this._closed) {
        return;
      }
      if (entry.mztt !== undefined) {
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
  /** Explicit inspect-only counters; ordinary frames create no diagnostics object. */
  get diagnostics() {
    let draws = 0;
    let residentMzttTiles = 0;
    for (const entry of this._instances.values()) {
      draws += entry.mztt?.residency?.drawableCount ?? entry.draws.length;
      if (entry.mztt?.residency?.resident !== undefined) {
        residentMzttTiles++;
      }
    }
    const unifiedDiag = this._unified?.diagnostics;
    const poolDiag = unifiedDiag?.pool;
    const drawSample = this._unified?.drawSample;
    const usedBytes = (poolDiag?.usedChunks ?? 0) * 16384;
    return {
      naniteStreaming: {
        registrations: unifiedDiag?.scene.resourceCount ?? 0,
        rootRegistrations: residentMzttTiles,
        residentMzttTiles,
        contributedBytes: usedBytes,
        geometryBanks: poolDiag?.bankCount ?? 0,
        geometryBackingBytes: poolDiag?.backingBytes ?? 0,
        geometryUsedBytes: usedBytes,
        indexBanks: 0,
        indexAllocations: 0,
        indexBackingBytes: 0,
        indexUsedBytes: 0,
        loaders: Array.from(this._loaders, ([id, group]) => ({ id, ...group.diagnostics })),
      },
      models: this._instances.size,
      draws,
      ...(drawSample ? { naniteDraws: drawSample } : {}),
      ...(unifiedDiag === undefined ? {} : { unifiedNanite: unifiedDiag }),
      fineClusters: 0,
      fineComponents: unifiedDiag?.fineResources ?? 0,
      glassFineClusters: 0,
      glassGpuComponents: 0,
      fineErrors: unifiedDiag?.errors ?? 0,
      ...(unifiedDiag?.firstError === undefined ? {} : { fineError: unifiedDiag.firstError }),
    };
  }
  /**
   * @returns No value; revoke async model demand before releasing shared program ownership.
   */
  async destroy(): Promise<void> {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._destructionCommit.destroy();
    this._clearDestructionOwners();
    this._destructionFrameView = undefined;
    this._geometryWorkRegistered = false;
    this._backend.clearGeometryWork(this);
    this._oitDraws.length = 0;
    this._mzttGlassFrame.length = 0;
    const retirement: Promise<void>[] = [];
    for (const entry of this._instances.values()) {
      entry.status = 'destroyed';
      entry.current?.cancel();
      if (entry.mztt !== undefined) {
        retirement.push(this._retireMztt(entry.mztt).finally(() => this._releaseLoader(entry.loaderId)));
      } else {
        this._release(entry);
      }
    }
    this._instances.clear();
    this._primitiveFrame.length = 0;
    this.primitiveOccluder = undefined;
    this._temporalOwners.clear();
    this._temporal = undefined;
    this._sources.destroy();
    this._program?.destroy();
    this._viewUniforms?.destroy();
    const results = await Promise.allSettled(retirement);
    if (this._unifiedPreparing !== undefined) {
      await this._unifiedPreparing.catch(() => undefined);
    }
    await this._unified?.destroy();
    this._unified = undefined;
    if (this._gltfTransformPreparing !== undefined) {
      await this._gltfTransformPreparing.catch(() => undefined);
    }
    this._gltfTransformPass?.destroy();
    this._gltfTransformPass = undefined;
    this._fractureRuntime.destroy();
    this._gpuShatterPass?.destroy();
    this._gpuShatterPass = undefined;
    this._collapseEpoch++;
    for (const t of this._collapseTimers) {
      clearTimeout(t);
    }
    this._collapseTimers.clear();
    this._destroyedSpatialKeys.clear();
    this._spatialIndex.clear();
    this._spatialIndexLoading.clear();
    this._impactScheduler.reset();
    this._staticColliders.reset();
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

  private async _releaseLoader(id: number): Promise<void> {
    const group = this._loaders.get(id)!;
    if (--group.members === 0) {
      this._loaders.delete(id);
      await group.close();
    }
  }

  private async _loadMztt(
    entry: Instance,
    owner: MzttInstance,
    retirement?: Promise<unknown>
  ): Promise<void> {
    const { source, mztt } = entry.configuration;
    const signal = owner.controller.signal;
    try {
      if (retirement !== undefined) {
        await retirement;
        signal.throwIfAborted();
      }
      if (this._cache !== undefined && source.cache !== undefined && owner.unsubscribe === undefined) {
        this._cache.binding(source.cache);
        owner.unsubscribe = this._cache.invalidated.addEventListener((id) => {
          if (id === undefined || id === source.cache) {
            this._refreshMztt(entry, owner);
          }
        });
      }
      const url = this._resources.resolveRequest(readFetchOperation({ url: source.url }).request).url;
      const request = {
        url,
        byteLength: mztt!.byteLength,
        ...(source.cache === undefined || this._cache === undefined ? {} : { policyId: source.cache }),
      };
      const loader = this._loaders.get(entry.loaderId)!;
      const first = await loader.reads.run(
        signal,
        () => this._resources.requestMzttTile(request, signal).promise
      );
      signal.throwIfAborted();
      const { sphere, components, detail } = readTilePlacement(first, entry.configuration);
      const featureDescriptor = readTileFeatureDescriptor(url, first.metadata);
      owner.pick = tilePickResolver(
        entry.id,
        url,
        first.metadata,
        components,
        this._resources,
        featureDescriptor
      );
      const catalog = mztt!.detailCatalog;
      const clusteredGlass = components.some(
        (row) => row.blend && first.geometries[row.geometry]!.kind === 'native'
      );
      entry.bounds = sphere;
      owner.residency = new TileGpuResidency(
        [sphere],
        async (installSignal) => {
          const prepared = await loader.reads.run(
            installSignal,
            () => this._resources.requestMzttTile(request, installSignal).promise
          );
          installSignal.throwIfAborted();
          const runtime = (this._unified ??= await (this._unifiedPreparing ??= NaniteUnifiedRuntime.create(
            this._backend,
            this._resources,
            this._outlineGroups
          ).catch((error) => {
            this._unifiedPreparing = undefined;
            throw error;
          })));
          installSignal.throwIfAborted();
          runtime.setColorScale(this._colorScale);
          if (this._customProgramOptions !== undefined) {
            this._computeExplodeFrame();
            await runtime.setFeatureTransformProgram(
              this._customProgramOptions,
              this._explodeOriginEcef,
              this._explodeUpEcef,
              this._explodeLayerScale
            );
            installSignal.throwIfAborted();
          } else if (this._explodeOptions !== undefined) {
            this._computeExplodeFrame();
            await runtime.setExplodeEffect(
              this._explodeOptions,
              this._explodeOriginEcef,
              this._explodeUpEcef,
              this._explodeLayerScale
            );
            installSignal.throwIfAborted();
          }
          if (clusteredGlass) {
            await this._ensureGlassOit(true);
          }
          const tile = await runtime.mountTile({
            modelId: entry.id,
            featureDescriptor,
            prepared,
            request,
            catalog,
            components,
            detailCandidates: detail,
            pickResolve: owner.pick!,
            loader,
            signal: installSignal,
            prepareIndexedGlass: this._prepareMzttDetailSurface,
          });
          try {
            this._geometryWorkRegistered = true;
            this._backend.setGeometryWork(this);
            this._drawsRevision++;
            this._refreshExplodeFrame();
            await this._replayPendingStyleOps(entry);
            installSignal.throwIfAborted();
          } catch (error) {
            await tile.destroy();
            throw error;
          }
          return { ...tile, glassBounds: sphere, clusteredGlass };
        },
        (error) => {
          if (!signal.aborted) {
            this._fail(entry, error);
          }
        },
        () =>
          this._unified !== undefined && this._unified.poolOccupancyRatio < NANITE_POOL_HIGH_WATERMARK
            ? NANITE_RELAXED_TILE_RETIRE_DELAY_MS
            : NANITE_DEFAULT_TILE_RETIRE_DELAY_MS
      );
      this._syncResidencyDynamicBounds();
      entry.status = 'ready';
      entry.revision++;
      this._notify(this._snapshot(entry));
    } catch (error) {
      if (!signal.aborted) {
        owner.unsubscribe?.();
        this._fail(entry, error);
      }
    }
  }

  private _refreshMztt(entry: Instance, owner: MzttInstance): void {
    // A replacement root owns its bounds, placement matrices, materials and refinement rows together.
    owner.controller.abort();
    const retirement = Promise.all([owner.work, owner.residency?.destroy()]);
    delete owner.residency;
    owner.controller = new AbortController();
    entry.bounds = undefined;
    entry.status = 'loading';
    entry.error = undefined;
    entry.revision++;
    this._notify(this._snapshot(entry));
    owner.work = this._loadMztt(entry, owner, retirement);
  }

  private async _prepareMzttTemporal(
    surfaces: readonly NativeRootPrimitive[],
    geometry: TemporalGeometry
  ): Promise<void> {
    await Promise.all(surfaces.map((primitive) => primitive.prepareTemporal(geometry)));
  }

  private readonly _prepareMzttDetailSurface = async (
    primitive: NativeRootPrimitive,
    signal: AbortSignal
  ) => {
    await primitive.prepareColorFormat('hdr');
    const prepared = new Set<TemporalGeometry>();
    for (const geometry of this._temporalOwners) {
      signal.throwIfAborted();
      await primitive.prepareTemporal(geometry);
      prepared.add(geometry);
    }
    signal.throwIfAborted();
    for (const geometry of prepared) {
      if (!this._temporalOwners.has(geometry)) {
        primitive.releaseTemporal(geometry);
      }
    }
    primitive.adoptColorFormat(this._colorFormat, this._colorScale);
    primitive.adoptTemporal(this._temporal);
    this._drawsRevision++;
  };

  private _tilesVisibleUnified(): boolean {
    return this._unified?.hasActiveInstances === true;
  }

  private async _retireMztt(owner: MzttInstance): Promise<void> {
    owner.controller.abort();
    owner.unsubscribe?.();
    await owner.residency?.destroy();
    await owner.work;
  }

  /**
   * @private Fetch/CPU preparation are real resource jobs; each async return can cross explicit cancellation or Scene teardown.
   */
  private async _load(entry: Instance): Promise<void> {
    try {
      const { cache: policyId, cacheKey, httpCache, ...transport } = entry.configuration.source;
      const cache =
        policyId === undefined || this._cache === undefined
          ? undefined
          : { binding: this._cache.binding(policyId), cacheKey };
      const operation = this._sources.load(
        httpCache === undefined ? transport : { ...transport, cache: httpCache },
        undefined,
        cache
      );
      entry.current = operation;
      const asset = await operation.promise;
      if (this._instances.get(entry.id) !== entry) {
        return;
      }
      const program = await this._getProgram();
      if (this._instances.get(entry.id) !== entry) {
        return;
      }
      for (const geometry of asset.geometries) {
        await this._upload(entry, geometry);
        if (this._instances.get(entry.id) !== entry) {
          return;
        }
      }
      await this._prepareDraws(entry, asset, program);
      if (this._instances.get(entry.id) !== entry) {
        return;
      }
      await this._backend.prepareOcclusion();
      if (this._instances.get(entry.id) !== entry) {
        return;
      }
      const n = entry.draws.length;
      if (n > 0) {
        const rows = new Float32Array(n * 8);
        const words = new Uint32Array(rows.buffer);
        const bounds = this._backend.createBufferResource({
          label: 'glTF primitive screen bounds',
          size: rows.byteLength,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        entry.buffers.push(bounds);
        const args = this._backend.createBufferResource({
          label: 'glTF primitive indirect',
          size: n * 20,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC,
        });
        entry.buffers.push(args);
        entry.primitiveBatch = { bounds, args, rows };
        for (let i = 0; i < n; i++) {
          const cmd = entry.draws[i]!.command;
          cmd.primitiveOcclusion = {
            sphere: new BoundingSphere(),
            indirect: { buffer: args, offset: i * 20 },
          };
          words[i * 8 + 5] = cmd.indexCount;
        }
        this._geometryWorkRegistered = true;
        this._backend.setGeometryWork(this);
      }
      this._place(entry, entry.configuration);
      const depth = this._resources.schedulePreparation({
        execute: () => this._backend.prepareIndexedDepth(this),
      });
      entry.current = depth;
      await depth.promise;
      if (this._instances.get(entry.id) !== entry) {
        return;
      }
      entry.current = undefined;
      entry.status = 'ready';
      this._refreshExplodeFrame();
      await this._replayPendingStyleOps(entry);
      if (this._instances.get(entry.id) !== entry) {
        return;
      }
      if (this._explodeOptions?.enabled || this._customProgramOptions?.enabled) {
        this._gltfStyleMutated = true;
        await this._syncGltfTransforms(entry);
        if (this._instances.get(entry.id) !== entry) {
          return;
        }
      }
      entry.revision++;
      this._notify(this._snapshot(entry));
    } catch (error) {
      if (this._instances.get(entry.id) !== entry) {
        return;
      }
      entry.current = undefined;
      this._release(entry);
      this._fail(entry, error);
    }
  }

  private _fail(entry: Instance, error: unknown): void {
    entry.status = 'failed';
    entry.revision++;
    entry.error = Object.freeze({
      name: error instanceof Error ? error.name : 'Error',
      message: error instanceof Error ? error.message : String(error),
    });
    this._notify(this._snapshot(entry));
  }
  /**
   * @private Compiler creation is shared by actual model demand. Teardown during native compilation releases the eventual program.
   */
  private async _getProgram(): Promise<StaticModelProgram> {
    const loading = (this._viewPromise ??= ModelViewUniforms.create(this._backend));
    const view = await loading;
    // Last-model removal can revoke this pending View while its native preparation is still awaiting.
    if (this._closed || this._viewPromise !== loading) {
      view.destroy();
      throw new Error('Model View retired during preparation.');
    }
    this._viewUniforms = view;
    if (this._programPromise === undefined) {
      this._programPromise = this._createProgram(view);
    }
    return this._programPromise;
  }
  /**
   * @private The awaited native program may finish after Scene destruction, so it cannot publish a stale GPU owner.
   */
  private async _createProgram(view: ModelViewUniforms): Promise<StaticModelProgram> {
    const program = await StaticModelProgram.create(this._backend, false, view.layout);
    if (this._closed) {
      program.destroy();
      throw new Error('Model collection was destroyed during program preparation.');
    }
    this._program = program;
    // Modification:Codex,2026-10-31 — a real HDR request can precede the first model/program while its environment record still prepares. Finish that requested family before publishing model draws;current adopted color alone can still be presentation.
    await program.prepareColorFormat(this._hdrRequested ? 'hdr' : this._colorFormat);
    if (this._closed) {
      throw new Error('Model collection was destroyed during color preparation.');
    }
    return program;
  }
  /**
   * @private Native mapped storage is copied in bounded 256 KiB jobs; six-byte uint16 triangle indices get eight-byte native allocation.
   */
  private async _upload(entry: Instance, data: ModelGeometryData): Promise<void> {
    let positions!: GPUBuffer;
    let indices!: GPUBuffer;
    const allocation = this._resources.schedulePreparation({
      execute: () => {
        positions = this._backend.createBufferResource({
          size: Math.ceil(data.positions.byteLength / 4) * 4,
          usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE,
          mappedAtCreation: true,
        });
        entry.buffers.push(positions);
        indices = this._backend.createBufferResource({
          size: Math.ceil(data.indices.byteLength / 4) * 4,
          usage: GPUBufferUsage.INDEX,
          mappedAtCreation: true,
        });
        entry.buffers.push(indices);
      },
    });
    entry.current = allocation;
    await allocation.promise;
    if (this._instances.get(entry.id) !== entry) {
      return;
    }
    for (const [buffer, source] of [
      [positions, data.positions],
      [indices, data.indices],
    ] as const) {
      const destination = new Uint8Array(buffer.getMappedRange());
      const bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
      for (let offset = 0; offset < bytes.length; offset += 256 * 1024) {
        const start = offset;
        const end = Math.min(offset + 256 * 1024, bytes.length);
        const copy = this._resources.schedulePreparation({
          execute: () => destination.set(bytes.subarray(start, end), start),
        });
        entry.current = copy;
        await copy.promise;
        if (this._instances.get(entry.id) !== entry) {
          return;
        }
      }
      buffer.unmap();
    }
    entry.geometry.push({
      propertyTable: data.propertyTable,
      featureIds: data.featureIds,
      cpuPositions: data.positions,
      cpuIndices: data.indices,
      vertexCount: Math.floor(data.positions.length / 3),
      positions,
      indices,
      indexFormat: data.indices instanceof Uint16Array ? 'uint16' : 'uint32',
      indexCount: data.indices.length,
      bounds: BoundingSphere.fromCornerPoints(
        new Cartesian3(...data.minimum),
        new Cartesian3(...data.maximum)
      ),
    });
  }
  /**
   * @private Each draw acquires stable numeric storage once. A cancelled await releases its late binding instead of publishing it.
   */
  private async _prepareDraws(
    entry: Instance,
    asset: ModelAssetData,
    program: StaticModelProgram
  ): Promise<void> {
    const view = this._viewUniforms!;
    entry.viewUniforms = view;
    const allocation = this._resources.schedulePreparation({
      execute: () => {
        entry.pages = this._backend.createUniformPageSet({
          blockSize: 48,
          pageSlots: Math.max(1, asset.draws.length),
          label: 'static model uniforms',
        });
      },
    });
    entry.current = allocation;
    await allocation.promise;
    if (this._instances.get(entry.id) !== entry) {
      return;
    }
    for (const data of asset.draws) {
      let slot!: UniformPageSlot;
      let projectionSlot!: UniformPageSlot;
      const allocateSlot = this._resources.schedulePreparation({
        execute: () => {
          slot = entry.pages!.allocate();
          projectionSlot = view.modelPages.allocate();
          entry.viewSlots.push(projectionSlot);
        },
      });
      entry.current = allocateSlot;
      await allocateSlot.promise;
      if (this._instances.get(entry.id) !== entry) {
        return;
      }
      const values = {
        anchorHigh: [0, 0, 0, 0],
        anchorLow: [0, 0, 0, 0],
        color: [
          data.color[0] * this._colorScale,
          data.color[1] * this._colorScale,
          data.color[2] * this._colorScale,
          data.color[3],
        ],
      };
      const geometry = entry.geometry[data.geometry]!;
      const uniformRevision = { value: 0 };
      const projectionValues = { mvp: new Float64Array(16) };
      const projectionRevision = { value: 0 };
      const bindings = await program.bindings.prepare({
        uniforms: {
          model: { pages: entry.pages, slot, values, revision: uniformRevision },
          modelProjection: {
            pages: view.modelPages,
            slot: projectionSlot,
            values: projectionValues,
            revision: projectionRevision,
          },
        },
      });
      if (this._instances.get(entry.id) !== entry) {
        program.bindings.release(bindings);
        return;
      }
      // Native material preparation may cross a real surface/storage adoption.
      // Refresh the retained vector at publication without replacing its identity.
      for (let channel = 0; channel < 3; channel++) {
        values.color[channel] = data.color[channel]! * this._colorScale;
      }
      const draw: Draw = {
        data,
        geometry,
        slot,
        projectionSlot,
        projectionValues,
        projectionRevision,
        viewRevision: -1,
        world: new Matrix4(),
        linearWorld: new Matrix4(),
        instanceBindings: bindings,
        uniformRevision,
        mirrored: false,
        retired: false,
        materialToken: {},
        geometryToken: {},
        temporals: new Map(),
        values,
        command: {
          pipeline: program.pipeline(data.doubleSided, false, this._colorFormat),
          bindings: view.combine(bindings),
          positions: geometry.positions,
          get indices(): GPUBuffer {
            return draw.destructionIndices ?? geometry.indices;
          },
          indexFormat: geometry.indexFormat,
          indexCount: geometry.indexCount,
        },
      };
      entry.draws.push(draw);
      this._drawsRevision++;
      for (const temporal of this._temporalOwners) {
        await this._prepareTemporalDraw(draw, temporal);
        if (this._instances.get(entry.id) !== entry) {
          return;
        }
      }
    }
  }
  /**
   * @private Prepare complete worlds/bounds before publishing a changed external pose; all validation stays outside the frame.
   */
  private _place(entry: Instance, configuration: ModelCreateConfiguration): void {
    const base = Matrix4.fromArray(Array.from(configuration.modelMatrix));
    Matrix4.multiplyByUniformScale(base, configuration.scale, base);
    Matrix4.multiply(base, gltfToLocal, base);
    const placements: Placement[] = [];
    let bounds: BoundingSphere | undefined;
    for (const draw of entry.draws) {
      const world = Matrix4.multiply(base, Matrix4.fromArray(Array.from(draw.data.matrix)), new Matrix4());
      for (let i = 0; i < 16; i++) {
        if (!Number.isFinite(world[i])) {
          throw new RangeError('Model placement matrix overflowed.');
        }
      }
      const sphere = BoundingSphere.transform(draw.geometry.bounds, world, new BoundingSphere());
      // A node under a nonuniformly scaled parent can shear. Bound the largest singular value
      // by the largest absolute row sum of A^T A; a longest-column scale alone can underbound it.
      const dot = (i: number, j: number) =>
        world[i]! * world[j]! + world[i + 1]! * world[j + 1]! + world[i + 2]! * world[j + 2]!;
      const xy = Math.abs(dot(0, 4));
      const xz = Math.abs(dot(0, 8));
      const yz = Math.abs(dot(4, 8));
      sphere.radius =
        draw.geometry.bounds.radius *
        Math.sqrt(Math.max(dot(0, 0) + xy + xz, dot(4, 4) + xy + yz, dot(8, 8) + xz + yz));
      if (
        !Number.isFinite(sphere.radius) ||
        !Number.isFinite(sphere.center.x) ||
        !Number.isFinite(sphere.center.y) ||
        !Number.isFinite(sphere.center.z)
      ) {
        throw new RangeError('Model placement bounds overflowed.');
      }
      bounds =
        bounds === undefined ? BoundingSphere.clone(sphere) : BoundingSphere.union(bounds, sphere, bounds);
      const mirrored =
        world[0]! * (world[5]! * world[10]! - world[9]! * world[6]!) -
          world[4]! * (world[1]! * world[10]! - world[9]! * world[2]!) +
          world[8]! * (world[1]! * world[6]! - world[5]! * world[2]!) <
        0;
      placements.push({ world, mirrored, sphere });
    }
    for (let i = 0; i < entry.draws.length; i++) {
      const draw = entry.draws[i]!;
      const placement = placements[i]!;
      if (draw.command.primitiveOcclusion) {
        BoundingSphere.clone(placement.sphere, draw.command.primitiveOcclusion.sphere);
      }
      Matrix4.clone(placement.world, draw.world);
      Matrix4.setTranslation(placement.world, Cartesian3.ZERO, draw.linearWorld);
      draw.viewRevision = -1;
      encodePositionHighLow(
        placement.world[12]!,
        placement.world[13]!,
        placement.world[14]!,
        draw.values.anchorHigh,
        draw.values.anchorLow
      );
      draw.mirrored = placement.mirrored;
      draw.uniformRevision.value++;
      this._gltfStyles.syncDrawAnchors(draw);
      draw.command.pipeline = this._program!.pipeline(
        draw.data.doubleSided,
        placement.mirrored,
        this._colorFormat
      );
      for (const temporal of draw.temporals.values()) {
        if (temporal.record !== undefined) {
          temporal.record.pipeline = this._program!.temporalPipeline(
            draw.data.doubleSided,
            draw.mirrored,
            this._colorFormat
          );
        }
      }
    }
    entry.bounds = bounds;
  }
  /**
   * @private Remove actual binding/resource ownership; the Backend's existing transaction handles any encoded borrows.
   */
  private _release(entry: Instance): void {
    this._commands.length = 0;
    this._gltfTransformPass?.removeModel(entry.id);
    this._gltfStyles.removeModel(entry.id);
    for (const draw of entry.draws) {
      draw.retired = true;
      this._gltfStyles.releaseDrawResources(draw, entry.pages, this._program);
      for (const [owner, pending] of draw.temporals) {
        if (pending.record !== undefined) {
          owner.releaseDraw(pending.record);
        }
      }
      draw.temporals.clear();
      draw.command.temporal = undefined;
      this._program!.bindings.release(draw.instanceBindings);
    }
    delete entry.primitiveBatch;
    entry.draws.length = 0;
    for (const slot of entry.viewSlots) {
      entry.viewUniforms!.modelPages.release(slot);
    }
    entry.viewSlots.length = 0;
    entry.viewUniforms = undefined;
    this._drawsRevision++;
    if (entry.pages !== undefined) {
      this._backend.releaseUniformPageSet(entry.pages);
      entry.pages = undefined;
    }
    for (const buffer of entry.buffers) {
      this._backend.releaseBufferResource(buffer);
    }
    entry.buffers.length = 0;
    entry.geometry.length = 0;
    for (const other of this._instances.values()) {
      if (other !== entry && (other.draws.length !== 0 || other.status === 'loading')) {
        return;
      }
    }
    this._backend.releaseIndexedDepth(this);
    this._viewUniforms?.destroy();
    this._viewUniforms = undefined;
    this._viewPromise = undefined;
  }
  /**
   * @private External identity lookup is a command boundary, never a frame loop lookup.
   */
  private _get(id: number): Instance {
    const entry = this._instances.get(id);
    if (entry === undefined) {
      throw new Error(`Unknown model: ${id}`);
    }
    return entry;
  }
  /**
   * @private Share one actual native preparation per draw/extent,including the real model-load and pending-resize callers.
   */
  private _prepareTemporalDraw(draw: Draw, owner: TemporalGeometry): Promise<void> {
    let pending = draw.temporals.get(owner);
    if (pending === undefined) {
      pending = { promise: undefined as unknown as Promise<void>, record: undefined };
      draw.temporals.set(owner, pending);
      pending.promise = this._createTemporalDraw(draw, owner, pending);
    }
    return pending.promise;
  }
  /**
   * @private A model or extent may retire while native pipeline/binding preparation waits;release that exact late reader before returning.
   * Modification: Codex,2026-10-31; native held-binding reproduction showed that disabling temporal input incorrectly failed a still-live ordinary model load. Only an actually revoked dependency may be ignored.
   */
  private async _createTemporalDraw(
    draw: Draw,
    owner: TemporalGeometry,
    pending: TemporalPreparation
  ): Promise<void> {
    let record: TemporalIndexedDraw;
    try {
      await this._program!.prepareTemporal(owner.uniforms.layout);
      if (draw.retired || !this._temporalOwners.has(owner)) {
        return;
      }
      record = await owner.prepareDraw({
        pipeline: this._program!.temporalPipeline(draw.data.doubleSided, draw.mirrored, this._colorFormat),
        world: draw.world,
        policy: rigidTemporalMaterialPolicy,
        geometryToken: draw.geometryToken,
        materialToken: draw.materialToken,
      });
    } catch (error) {
      if (draw.retired || !this._temporalOwners.has(owner) || draw.temporals.get(owner) !== pending) {
        return;
      }
      throw error;
    }
    if (draw.retired || !this._temporalOwners.has(owner) || draw.temporals.get(owner) !== pending) {
      owner.releaseDraw(record);
      return;
    }
    record.pipeline = this._program!.temporalPipeline(
      draw.data.doubleSided,
      draw.mirrored,
      this._colorFormat
    );
    record.materialToken = draw.materialToken;
    pending.record = record;
    if (this._temporal === owner) {
      draw.command.temporal = record;
    }
  }
  /**
   * @private Copy a low-rate state mirror only for an explicit command or one terminal load event.
   */
  private _snapshot(entry: Instance): ModelSnapshot {
    const c = entry.configuration;
    const b = entry.bounds;
    return {
      id: entry.id,
      status: entry.status,
      revision: entry.revision,
      modelMatrix: [...c.modelMatrix],
      scale: c.scale,
      show: c.show,
      heightReference: 0,
      boundingSphere:
        b === undefined ? undefined : { center: [b.center.x, b.center.y, b.center.z], radius: b.radius },
      error: entry.error,
    };
  }
}
