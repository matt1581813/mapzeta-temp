import { tilePickResolver } from '../virtualGeometry/mztt/MzttPick.js';
import { propertyRow } from '../../../shared/data/GltfProperties.js';
import type { NaniteCullPhase, NaniteSurfacePhase } from '../../pipeline/contracts/SceneGeometryWork.js';
import { NaniteDrawStatistics } from '../virtualGeometry/NaniteDrawStatistics.js';
import type { OcclusionPass, OcclusionBatch } from '../occlusion/OcclusionPass.js';
import { NativeGlassOit } from '../virtualGeometry/NativeGlassOit.js';
import type { SceneDepthSnapshot } from '../../pipeline/contracts/SceneDepth.js';
import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';
import { BoundingSphere, Cartesian3, Matrix4 } from '@cesium/core';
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
import { NativeModelCollection } from '../virtualGeometry/NativeModelCollection.js';
import type { NativeGlassDraw } from '../virtualGeometry/NativeModelCollection.js';
import {
  maximumNativeModelManifestBytes,
  readNativeModelManifest,
} from '../virtualGeometry/readNativeModelManifest.js';
import type { SceneGeometryWork } from '../../pipeline/contracts/SceneGeometryWork.js';
import { installTile } from '../virtualGeometry/mztt/installTile.js';
import { TileGpuResidency } from '../virtualGeometry/mztt/TileGpuResidency.js';
import type { ResidentTile } from '../virtualGeometry/mztt/TileGpuResidency.js';
import { readTilePlacement } from '../virtualGeometry/mztt/readTilePlacement.js';
import { NaniteLoaderGroup } from '../../resources/NaniteLoaderGroup.js';
import { defaultAssetLoaderGroup, type AssetLoaderGroup } from '../../../shared/assets/AssetLoaderOptions.js';
import { NaniteStreamingManager } from '../virtualGeometry/NaniteStreamingManager.js';
import {
  NANITE_DEFAULT_TILE_RETIRE_DELAY_MS,
  NANITE_POOL_HIGH_WATERMARK,
  NANITE_RELAXED_TILE_RETIRE_DELAY_MS,
} from '../virtualGeometry/unified/NaniteLimits.js';
import { NaniteUnifiedRuntime } from '../virtualGeometry/unified/NaniteUnifiedRuntime.js';
import { MzttViewDetail } from '../virtualGeometry/mztt/MzttViewDetail.js';
import { nativeModelBufferManagerOptions } from '../virtualGeometry/prepareNativeStorage.js';
import type { NativeRootPrimitive } from '../virtualGeometry/NativeRootPrimitive.js';

interface Geometry {
  readonly propertyTable?: ModelGeometryData['propertyTable'];
  readonly featureIds?: Uint32Array<ArrayBuffer> | undefined;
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
}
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
  readonly native: NativeInstance | undefined;
  readonly mztt: MzttInstance | undefined;
}
interface MzttInstance {
  pick?: import('../virtualGeometry/mztt/MzttPick.js').ResolveMztt;
  controller: AbortController;
  work?: Promise<void>;
  residency?: TileGpuResidency;
  unsubscribe?: () => void;
}
interface NativeInstance {
  readonly controller: AbortController;
  work: Promise<void> | undefined;
  keys: readonly string[];
  collection: NativeModelCollection | undefined;
}
interface Placement {
  readonly world: Matrix4;
  readonly mirrored: boolean;
  readonly sphere: BoundingSphere;
}
// Accepted Cesium glTF correction: X -> local north, Y -> up, Z -> east; apply exactly once before node-world.
const gltfToLocal = Matrix4.fromArray([0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 1]);
const mib = 1024 * 1024;

/** Static glTF and streamed Nanite models share the Scene Worker and original surface submission. */
export class ModelCollection implements SceneGeometryWork {
  private _oitStage: NativeGlassOit | undefined;
  private _oitPreparing: Promise<NativeGlassOit> | undefined;
  private _oitActive = false;
  private _unified: NaniteUnifiedRuntime | undefined;
  private _unifiedPreparing: Promise<NaniteUnifiedRuntime> | undefined;
  private _unifiedActive = false;
  hasOcclusionCandidates = false;
  primitiveOccluder: IndexedDraw | undefined;
  private readonly _primitiveFrame: Instance[] = [];
  get hasNativeSurface(): boolean {
    return this._unifiedActive || this._mzttFrame.length > 0 || this._nativeFrame.length > 0;
  }
  private readonly _oitDraws: IndexedDraw[] = [];
  private readonly _loaders = new Map<number, NaniteLoaderGroup>();
  private readonly _streaming: NaniteStreamingManager;
  private readonly _backend: WebGPUBackend;
  private readonly _resources: ResourceClient;
  private readonly _sources: ModelSourceLoader;
  private readonly _notify: (snapshot: ModelSnapshot) => void;
  private readonly _instances = new Map<number, Instance>();
  private readonly _commands: IndexedDraw[] = [];
  private readonly _nativeKeys = new Set<string>();
  private readonly _nativeFrame = new Array<NativeModelCollection>();
  private readonly _mzttFrame = new Array<ResidentTile>();
  private readonly _occlusionTiles = new Array<ResidentTile>();
  private _clusterOcclusionRevision = 0;
  private readonly _mzttGlassFrame: IndexedDraw[] = [];
  private readonly _glass = new Array<NativeGlassDraw>();
  private _glassView = -1;
  private _glassProjection = -1;
  private _glassDirty = false;
  private _programPromise: Promise<StaticModelProgram> | undefined;
  private _program: StaticModelProgram | undefined;
  private _colorFormat: SurfaceColorFormat = 'presentation';
  private _colorScale = 1;
  private _hdrRequested = false;
  private _viewUniforms: ModelViewUniforms | undefined;
  private _viewPromise: Promise<ModelViewUniforms> | undefined;
  private _closed = false;
  private _drawStats: NaniteDrawStatistics | undefined;
  private _drawStatsLoading: Promise<NaniteDrawStatistics> | undefined;
  private _drawsRevision = 0;
  private _temporal: TemporalGeometry | undefined;
  private readonly _temporalOwners = new Set<TemporalGeometry>();

  private readonly _cache: SceneResourceCache | undefined;
  private readonly _useUnifiedNanite: boolean;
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
    naniteInitialGeometryBytes?: number,
    naniteIndicesPerVertex?: 2 | 3,
    naniteUnified = false
  ) {
    this._backend = backend;
    this._streaming = new NaniteStreamingManager(backend, naniteInitialGeometryBytes, naniteIndicesPerVertex);
    this._resources = resources;
    this._sources = new ModelSourceLoader(resources);
    this._notify = notify;
    this._cache = cache;
    this._useUnifiedNanite = naniteUnified;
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
      if (entry.status === 'ready' && entry.native?.collection !== undefined) {
        work.push(entry.native.collection.prepareColorFormat(format));
      }
      for (const primitive of _mzttSurfaces(entry.mztt?.residency?.resident)) {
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
      if (entry.status === 'ready') {
        entry.native?.collection?.adoptColorFormat(format, scale);
      }
      const tile = entry.mztt?.residency?.resident;
      tile?.raster?.setColorScale(scale);
      tile?.detail?.setColorScale(scale);
      for (const primitive of _mzttSurfaces(tile)) {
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
          const native = entry.native?.collection;
          if (entry.status === 'ready' && native !== undefined) {
            try {
              await native.prepareTemporal(geometry);
            } catch (error) {
              if (entry.status === 'ready' && this._temporalOwners.has(geometry)) {
                throw error;
              }
            }
          }
          for (const draw of entry.draws) {
            await this._prepareTemporalDraw(draw, geometry);
          }
          const model = entry.mztt?.residency;
          const tile = model?.resident;
          if (tile !== undefined) {
            try {
              await this._prepareMzttTemporal(tile, geometry);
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
      if (entry.status === 'ready') {
        entry.native?.collection?.adoptTemporal(geometry);
      }
      for (const primitive of _mzttSurfaces(entry.mztt?.residency?.resident)) {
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
      entry.native?.collection?.releaseTemporal(geometry);
      for (const primitive of _mzttSurfaces(entry.mztt?.residency?.resident)) {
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
    const native: NativeInstance | undefined =
      configuration.type === 'nanite'
        ? { controller: new AbortController(), work: undefined, keys: [], collection: undefined }
        : undefined;
    const mztt: MzttInstance | undefined =
      configuration.type === 'mztt' ? { controller: new AbortController() } : undefined;
    if (native || mztt) {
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
      native,
      mztt,
    };
    this._instances.set(id, entry);
    const snapshot = this._snapshot(entry);
    if (mztt !== undefined) {
      mztt.work = this._loadMztt(entry, mztt);
    } else if (native === undefined) {
      void this._load(entry);
    } else {
      native.work = this._loadNative(entry, native);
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
    if (entry.native !== undefined || entry.mztt !== undefined) {
      if (patch.modelMatrix !== undefined || patch.scale !== undefined) {
        throw new TypeError('Nanite placement and scale are set when adding the model.');
      }
      this._glassDirty ||= entry.configuration.show !== next.show;
      if (!next.show) {
        entry.mztt?.residency?.hide();
      }
      entry.configuration = next;
      entry.revision++;
      return this._snapshot(entry);
    }
    this._place(entry, next);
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
    entry.status = 'destroyed';
    entry.revision++;
    entry.current?.cancel();
    entry.current = undefined;
    this._instances.delete(id);
    if (entry.mztt !== undefined) {
      this._commands.length = 0;
      this._drawsRevision++;
      await this._retireMztt(entry.mztt).finally(() => this._releaseLoader(entry.loaderId));
    } else if (entry.native === undefined) {
      this._release(entry);
    } else {
      this._commands.length = 0;
      this._glass.length = 0;
      this._glassDirty = true;
      this._drawsRevision++;
      await this._retireNative(entry.native).finally(() => this._releaseLoader(entry.loaderId));
    }
    return this._snapshot(entry);
  }

  /**
   * Update prepared numeric matrices only when the authoritative camera or model changes; reuse every draw packet.
   * @param camera This Scene's prepared camera, after the current system/user task phase.
   * @returns Same mutable internal command array each frame; consumed synchronously by the Backend.
   */
  prepareFrame(camera: Camera, view: FrameView = camera.frameView): readonly IndexedDraw[] {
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
    this._nativeFrame.length = 0;
    this._mzttFrame.length = 0;
    this._mzttGlassFrame.length = 0;
    this._oitActive = false;
    this._oitDraws.length = 0;
    const base = camera.frameView;
    const collectGlass =
      this._glassDirty ||
      this._glassView !== base.viewRevision ||
      this._glassProjection !== base.projectionRevision;
    if (collectGlass) {
      this._glass.length = 0;
      this._glassView = base.viewRevision;
      this._glassProjection = base.projectionRevision;
      this._glassDirty = false;
    }
    for (const entry of this._instances.values()) {
      if (entry.status !== 'ready' || !entry.configuration.show) {
        continue;
      }
      if (entry.mztt?.residency !== undefined) {
        const residency = entry.mztt.residency;
        for (const draw of residency.prepareFrame(camera, view, this._mzttGlassFrame)) {
          this._commands.push(draw);
        }
        const tile = residency.frameResident;
        if (tile?.unified) {
          this._unifiedActive = true;
          continue;
        }
        if (tile?.clusteredGlass) {
          this._oitActive = true;
          if (tile.raster && tile.glassBounds) {
            this.hasOcclusionCandidates = true;
          }
        }
        if (tile?.raster !== undefined) {
          this._mzttFrame.push(tile);
          this.hasClusterOcclusion ||=
            tile.raster.hasClusterOcclusion || tile.detail?.hasClusterOcclusion === true;
        }
        continue;
      }
      if (entry.native !== undefined) {
        const native = entry.native.collection!;
        this._nativeFrame.push(native);
        for (const draw of native.prepareFrame(camera, view, collectGlass ? this._glass : false)) {
          this._commands.push(draw);
        }
        continue;
      }
      if (entry.primitiveBatch) {
        this._primitiveFrame.push(entry);
      }
      for (const draw of entry.draws) {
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
        const sphere = draw.command.primitiveOcclusion!.sphere;
        const distanceSquared = Cartesian3.distanceSquared(sphere.center, view.positionWC);
        const coverage = (sphere.radius * sphere.radius) / Math.max(distanceSquared, 1e-20);
        if (coverage > largestCoverage) {
          largestCoverage = coverage;
          this.primitiveOccluder = draw.command;
        }
        primitiveCount++;
        this._commands.push(draw.command);
      }
    }
    if (this._unified !== undefined && this._unified.hasMountedTiles) {
      this._unifiedActive ||= this._tilesVisibleUnified();
      if (this._unifiedActive) {
        this._unified.prepareFrame(camera, view);
        this.interactiveClusterView = this._unified.interactiveClusterView;
        this.hasClusterOcclusion ||= this._unified.hasActiveInstances;
        if (this._unified.hasGlass && this._oitStage !== undefined) {
          this._oitActive = true;
        }
      }
    }
    if (primitiveCount <= 1) {
      this.primitiveOccluder = undefined;
    }
    if (collectGlass && this._glass.length > 1) {
      this._glass.sort(_fartherGlassFirst);
    }
    for (const row of this._glass) {
      this._commands.push(row.draw);
    }
    for (const draw of this._mzttGlassFrame) {
      this._commands.push(draw);
    }
    if (this._oitActive) {
      let write = 0;
      for (const draw of this._commands) {
        if (draw.glassWinding === undefined) {
          this._commands[write++] = draw;
        } else {
          this._oitDraws.push(draw);
        }
      }
      this._commands.length = write;
    } else {
      this._oitStage?.releaseScreen();
    }
    return this._commands;
  }

  encodePick(pick: import('../picking/PickPass.js').PickDraws): void {
    const submitted = new Set([...this._commands, ...this._oitDraws]);
    if (this._unified !== undefined && this._unified.hasMountedTiles) {
      this._unified.encodePick(pick);
    }
    for (const entry of this._instances.values()) {
      if (entry.status !== 'ready' || !entry.configuration.show) {
        continue;
      }
      const tile = entry.mztt?.residency?.frameResident;
      if (tile) {
        const resolve = entry.mztt!.pick!;
        tile.pickIndexed?.(pick, submitted, resolve);
        if (!tile.unified && (pick.paused || !tile.raster || this._mzttFrame.includes(tile))) {
          tile.raster?.encodePick(pick, resolve);
          tile.detail?.encodePick(pick, resolve, submitted);
        }
      }
      for (const draw of entry.draws) {
        if (!submitted.has(draw.command)) {
          continue;
        }
        const data = draw.data;
        pick.model(
          draw.command,
          data.doubleSided ? 2 : draw.mirrored ? 1 : 0,
          (_placement, _index, vertex) => {
            const id = draw.geometry.featureIds?.[vertex];
            const metadata =
              id !== undefined && id !== data.nullFeatureId && draw.geometry.propertyTable
                ? propertyRow(draw.geometry.propertyTable, id)
                : data.metadata;
            return {
              kind: 'gltf',
              modelId: entry.id,
              ...(data.sourceNode === undefined ? {} : { sourceNode: data.sourceNode }),
              ...(data.sourceMesh === undefined ? {} : { sourceMesh: data.sourceMesh }),
              sourcePrimitive: data.sourcePrimitive ?? data.geometry,
              ...(id === undefined || id === data.nullFeatureId ? {} : { featureId: id }),
              ...(metadata === undefined ? {} : { metadata }),
            };
          }
        );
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
    if (this._unifiedActive) {
      return this._nativeFrame.length === 0 ? this._unified!.clusterOcclusionRevision : undefined;
    }
    return this._nativeFrame.length === 0 ? this._clusterOcclusionRevision : undefined;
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
  filterOpaqueClusters(pass: GPUComputePassEncoder, stage: OcclusionPass, phase: NaniteCullPhase): void {
    for (const tile of this._mzttFrame) {
      tile.raster!.filterOpaqueClusters(pass, stage, phase);
      tile.detail?.filterOpaqueClusters(pass, stage, phase);
    }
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

  encodeOcclusion(pass: GPUComputePassEncoder, stage: OcclusionPass, rasterView: FrameView): void {
    for (const tile of this._mzttFrame) {
      if (tile.clusteredGlass && tile.glassBounds) {
        const bound = stage.project(tile.glassBounds, rasterView);
        tile.raster!.maskGlass(pass, stage, bound);
        tile.detail?.maskGlass(pass, stage, bound);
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
    for (const tile of this._mzttFrame) {
      tile.raster!.encodeGlass(pass, stage);
      tile.detail?.encodeGlass(pass, stage);
    }
    if (this._unifiedActive && this._oitStage?.collectBindGroup !== undefined) {
      this._unified!.encodeGlass(pass, format, this._oitStage.collectBindGroup, temporal);
    }
    pass.end();
    stage.resolve(encoder, temporal?.history);
  }

  /** Visible Native owners encode their selection before the original shared surface pass. */
  encode(encoder: GPUCommandEncoder): void {
    if (this._unifiedActive) {
      this._unified!.encode(encoder);
    }
    for (const native of this._nativeFrame) {
      native.encode(encoder);
    }
    let changed = this._occlusionTiles.length !== this._mzttFrame.length;
    for (let i = 0; i < this._mzttFrame.length; i++) {
      const tile = this._mzttFrame[i]!;
      const detailChanged = tile.detail?.encode(encoder);
      const rootChanged = tile.raster!.encode(encoder);
      if (detailChanged || rootChanged || this._occlusionTiles[i] !== tile) {
        changed = true;
      }
      this._occlusionTiles[i] = tile;
    }
    this._occlusionTiles.length = this._mzttFrame.length;
    if (changed) {
      this._clusterOcclusionRevision++;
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
    if (phase !== 'post') {
      for (const native of this._nativeFrame) {
        native.encodeSurface(pass, colorFormat, temporal);
      }
    }
    for (const tile of this._mzttFrame) {
      tile.raster!.encodeSurface(pass, colorFormat, temporal, phase);
      tile.detail?.encodeSurface(pass, colorFormat, temporal, phase);
    }
  }

  settle(submitted: boolean): void {
    if (this._unifiedActive) {
      this._unified!.settle(submitted);
    }
    this._drawStats?.settle(submitted);
    for (const native of this._nativeFrame) {
      native.settle(submitted);
    }
    for (const tile of this._mzttFrame) {
      tile.raster!.settle(submitted);
      tile.detail?.settle(submitted);
    }
    if (submitted) {
      this._streaming.notifyFrameSubmitted();
      for (const loader of this._loaders.values()) {
        loader.notifyFrameSubmitted();
      }
    }
    this._nativeFrame.length = 0;
    this._mzttFrame.length = 0;
    this._mzttGlassFrame.length = 0;
  }
  /** Registered models share one scene-linear SDR surface. */
  get hasModels(): boolean {
    return this._instances.size !== 0;
  }
  async requestDrawStatistics(): Promise<void> {
    if (this._useUnifiedNanite) {
      if (this._unified === undefined && this._unifiedPreparing !== undefined) {
        await this._unifiedPreparing;
      }
      this._unified?.requestDrawStatistics();
      return;
    }
    const stats = await (this._drawStatsLoading ??= NaniteDrawStatistics.create(this._backend).catch(
      (error) => {
        this._drawStatsLoading = undefined;
        throw error;
      }
    ));
    if (!this._closed) {
      this._drawStats = stats;
      stats.request();
    }
  }
  encodeDrawStatistics(encoder: GPUCommandEncoder): void {
    if (this._unifiedActive) {
      this._unified!.encodeDrawStatistics(encoder);
      return;
    }
    const stats = this._drawStats;
    if (!stats?.requested) {
      return;
    }
    const pass = stats.begin(encoder);
    for (const tile of this._mzttFrame) {
      tile.raster!.recordDrawNumbers(pass, stats);
      tile.detail?.recordDrawNumbers(pass, stats);
    }
    stats.finish(encoder, pass);
  }
  /** Explicit inspect-only counters; ordinary frames create no diagnostics object. */
  get diagnostics() {
    let draws = 0;
    let residentMzttTiles = 0;
    let fineClusters = 0;
    let fineComponents = 0;
    let glassFineClusters = 0;
    let glassGpuComponents = 0;
    let fineErrors = 0;
    let fineError: string | undefined;
    for (const entry of this._instances.values()) {
      draws +=
        entry.status === 'ready' && entry.native !== undefined
          ? entry.native.collection!.drawableCount
          : (entry.mztt?.residency?.drawableCount ?? entry.draws.length);
      const resident = entry.mztt?.residency?.resident;
      if (resident !== undefined) {
        residentMzttTiles++;
      }
      const detail = resident?.detail?.diagnostics;
      if (detail !== undefined) {
        fineClusters += detail.clusters;
        fineComponents += detail.components;
        glassFineClusters += detail.glassFineClusters;
        glassGpuComponents += detail.glassGpuComponents;
        fineErrors += detail.errors;
        fineError ??= detail.firstError;
      }
    }
    const unifiedDiag = this._unified?.diagnostics;
    const resolvedFineError = unifiedDiag?.firstError ?? fineError;
    const drawSample = this._useUnifiedNanite ? this._unified?.drawSample : this._drawStats?.sample;
    return {
      naniteStreaming: {
        ...this._streaming.diagnostics,
        residentMzttTiles,
        loaders: Array.from(this._loaders, ([id, group]) => ({ id, ...group.diagnostics })),
      },
      models: this._instances.size,
      draws,
      ...(drawSample ? { naniteDraws: drawSample } : {}),
      ...(unifiedDiag === undefined ? {} : { unifiedNanite: unifiedDiag }),
      fineClusters,
      fineComponents: unifiedDiag ? unifiedDiag.fineResources : fineComponents,
      glassFineClusters,
      glassGpuComponents,
      fineErrors: unifiedDiag ? unifiedDiag.errors : fineErrors,
      ...(resolvedFineError === undefined ? {} : { fineError: resolvedFineError }),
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
    this._backend.clearGeometryWork(this);
    this._occlusionTiles.length = 0;
    this._oitDraws.length = 0;
    this._nativeFrame.length = 0;
    this._mzttFrame.length = 0;
    this._mzttGlassFrame.length = 0;
    this._glass.length = 0;
    const retirement: Promise<void>[] = [];
    for (const entry of this._instances.values()) {
      entry.status = 'destroyed';
      entry.current?.cancel();
      if (entry.mztt !== undefined) {
        retirement.push(this._retireMztt(entry.mztt).finally(() => this._releaseLoader(entry.loaderId)));
      } else if (entry.native === undefined) {
        this._release(entry);
      } else {
        retirement.push(this._retireNative(entry.native).finally(() => this._releaseLoader(entry.loaderId)));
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
    if (this._drawStatsLoading) {
      retirement.push(this._drawStatsLoading.then((stats) => stats.destroy()));
    }
    const results = await Promise.allSettled(retirement);
    if (this._unifiedPreparing !== undefined) {
      await this._unifiedPreparing.catch(() => undefined);
    }
    await this._unified?.destroy();
    this._unified = undefined;
    this._oitStage?.destroy();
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
      owner.pick = tilePickResolver(entry.id, url, first.metadata, components, this._resources);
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
          if (this._useUnifiedNanite) {
            const runtime = (this._unified ??= await (this._unifiedPreparing ??= NaniteUnifiedRuntime.create(
              this._backend,
              this._resources
            ).catch((error) => {
              this._unifiedPreparing = undefined;
              throw error;
            })));
            installSignal.throwIfAborted();
            runtime.setColorScale(this._colorScale);
            if (clusteredGlass) {
              this._oitPreparing ??= NativeGlassOit.create(this._backend).catch((error) => {
                this._oitPreparing = undefined;
                throw error;
              });
              this._oitStage = await this._oitPreparing;
              await runtime.prepareGlass();
            }
            const tile = await runtime.mountTile({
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
            this._backend.setGeometryWork(this);
            this._drawsRevision++;
            return { ...tile, glassBounds: sphere, clusteredGlass };
          }
          const tile = await installTile(
            this._backend,
            prepared.geometries,
            [components],
            installSignal,
            true,
            this._streaming
          );
          try {
            if (clusteredGlass) {
              this._oitPreparing ??= NativeGlassOit.create(this._backend).catch((error) => {
                this._oitPreparing = undefined;
                throw error;
              });
              this._oitStage = await this._oitPreparing;
              await this._backend.prepareOcclusion();
              this._backend.setGeometryWork(this);
            }
            await Promise.all(
              Array.from(_mzttSurfaces(tile), (primitive) => primitive.prepareColorFormat('hdr'))
            );
            const preparedOwners = new Set<TemporalGeometry>();
            for (const geometry of this._temporalOwners) {
              installSignal.throwIfAborted();
              await this._prepareMzttTemporal(tile, geometry);
              preparedOwners.add(geometry);
            }
            installSignal.throwIfAborted();
            if (tile.raster !== undefined) {
              tile.raster.setColorScale(this._colorScale);
              this._backend.setGeometryWork(this);
            }
            for (const primitive of _mzttSurfaces(tile)) {
              for (const geometry of preparedOwners) {
                if (!this._temporalOwners.has(geometry)) {
                  primitive.releaseTemporal(geometry);
                }
              }
              primitive.adoptColorFormat(this._colorFormat, this._colorScale);
              primitive.adoptTemporal(this._temporal);
            }
            this._drawsRevision++;
            if (catalog === undefined || detail.length === 0) {
              return { ...tile, clusteredGlass, glassBounds: sphere };
            }
            const refinement = new MzttViewDetail(
              this._backend,
              this._resources,
              request,
              catalog,
              detail,
              tile.view!,
              this._prepareMzttDetailSurface,
              this._streaming,
              loader,
              tile.raster,
              mztt!.detailPoolBudgetBytes
            );
            return {
              ...tile,
              detail: refinement,
              glassBounds: sphere,
              clusteredGlass,
              async destroy() {
                // Fine primitives borrow the root View. Release their bindings before the View retires.
                try {
                  await refinement.destroy();
                } finally {
                  await tile.destroy();
                }
              },
            };
          } catch (error) {
            await tile.destroy();
            throw error;
          }
        },
        (error) => {
          if (!signal.aborted) {
            this._fail(entry, error);
          }
        },
        this._useUnifiedNanite
          ? () =>
              this._unified !== undefined && this._unified.poolOccupancyRatio < NANITE_POOL_HIGH_WATERMARK
                ? NANITE_RELAXED_TILE_RETIRE_DELAY_MS
                : NANITE_DEFAULT_TILE_RETIRE_DELAY_MS
          : NANITE_DEFAULT_TILE_RETIRE_DELAY_MS
      );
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

  private async _prepareMzttTemporal(tile: ResidentTile, geometry: TemporalGeometry): Promise<void> {
    await Promise.all(Array.from(_mzttSurfaces(tile), (primitive) => primitive.prepareTemporal(geometry)));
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

  private async _loadNative(entry: Instance, native: NativeInstance): Promise<void> {
    const { signal } = native.controller;
    try {
      const request = this._resources.resolveRequest(
        readFetchOperation({ url: entry.configuration.source.url, responseType: 'blob', signal }).request
      );
      const loader = this._loaders.get(entry.loaderId)!;
      const blob = await loader.reads.run(signal, async () => {
        const operation = this._resources.fetchPrepared(request, undefined, 0, undefined);
        signal.addEventListener('abort', operation.cancel, { once: true });
        try {
          return (await operation.promise) as Blob;
        } finally {
          signal.removeEventListener('abort', operation.cancel);
        }
      });
      if (blob.size > maximumNativeModelManifestBytes) {
        throw new RangeError('Nanite model manifest exceeds its byte limit.');
      }
      const source: unknown = JSON.parse(await blob.text());
      signal.throwIfAborted();
      const manifest = readNativeModelManifest(source, request.url, entry.configuration);
      const keys = manifest.resources.map(({ key }) => key);
      // The Resource stream uses sidecar SHA identity. Reserve until actual close so a retired
      // handle cannot remove a newly opened stream for the same geometry.
      if (keys.some((key) => this._nativeKeys.has(key))) {
        throw new Error('Nanite geometry is already open in this Scene. Use placements in the same package.');
      }
      for (const key of keys) {
        this._nativeKeys.add(key);
      }
      native.keys = keys;
      this._backend.buffers ?? this._backend.initializeBufferManager(nativeModelBufferManagerOptions);
      const { rootVertices, rootIndices } = manifest.preparedRoots.storage;
      const rootBytes = rootVertices * 24 + rootIndices * 4;
      let budgetBytes = 32 * mib;
      // Segment 03 at the close reference view requires the 256 MiB BANK plan; the half-sized plan churns.
      while (budgetBytes < rootBytes * 24 && budgetBytes < 512 * mib) {
        budgetBytes *= 2;
      }
      const collection = await NativeModelCollection.create(
        this._backend,
        this._resources,
        manifest.resources,
        manifest.glass,
        { budgetBytes },
        {
          gpuLod: true,
          preparedRoots: manifest.preparedRoots,
          externalGeometryWork: true,
          clusterRaster: true,
          loader,
          signal,
        }
      );
      native.collection = collection;
      await collection.prepareColorFormat('hdr');
      for (const geometry of this._temporalOwners) {
        signal.throwIfAborted();
        try {
          await collection.prepareTemporal(geometry);
        } catch (error) {
          if (this._temporalOwners.has(geometry)) {
            throw error;
          }
        }
        if (!this._temporalOwners.has(geometry)) {
          collection.releaseTemporal(geometry);
        }
      }
      signal.throwIfAborted();
      collection.adoptColorFormat(this._colorFormat, this._colorScale);
      collection.adoptTemporal(this._temporal);
      this._backend.setGeometryWork(this);
      this._glassDirty = true;
      entry.bounds = manifest.bounds;
      entry.status = 'ready';
      entry.revision++;
      this._drawsRevision++;
      this._notify(this._snapshot(entry));
    } catch (failure) {
      let error = failure;
      try {
        await this._releaseNative(native);
      } catch (cleanup) {
        error = new AggregateError(
          [failure, cleanup],
          `${String(failure)}. Retirement failed with ${String(cleanup)}.`
        );
      }
      if (entry.status === 'destroyed') {
        if (error !== failure) {
          throw error;
        }
        return;
      }
      this._fail(entry, error);
    }
  }

  private async _retireNative(native: NativeInstance): Promise<void> {
    native.controller.abort();
    try {
      await native.work;
    } finally {
      await this._releaseNative(native);
    }
  }

  private async _releaseNative(native: NativeInstance): Promise<void> {
    try {
      await native.collection?.destroy();
    } finally {
      native.collection = undefined;
      for (const key of native.keys) {
        this._nativeKeys.delete(key);
      }
      native.keys = [];
    }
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
          usage: GPUBufferUsage.VERTEX,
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
          indices: geometry.indices,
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
    for (const draw of entry.draws) {
      draw.retired = true;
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
      if (
        other !== entry &&
        other.native === undefined &&
        (other.draws.length !== 0 || other.status === 'loading')
      ) {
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

function* _mzttSurfaces(tile: ResidentTile | undefined): Iterable<NativeRootPrimitive> {
  if (tile !== undefined) {
    for (const group of tile.placements) {
      for (const primitive of group) {
        if (primitive !== undefined) {
          yield primitive;
        }
      }
    }
    if (tile.detail !== undefined) {
      yield* tile.detail.surfaces();
    }
  }
}

function _fartherGlassFirst(a: NativeGlassDraw, b: NativeGlassDraw): number {
  return b.distanceSquared - a.distanceSquared;
}
