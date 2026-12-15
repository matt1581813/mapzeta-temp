import { readTileFeatureDescriptor, tilePickResolver } from '../virtualGeometry/mztt/MzttPick.js';
import { propertyRow } from '../../../shared/data/GltfProperties.js';
import type {
  FeatureTransformProgramPatch,
  NormalizedFeatureTransformProgramOptions,
} from '../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type {
  NormalizedModelExplodeOptions,
  NormalizedModelFeatureStyleEntry,
  NormalizedModelStyleTarget,
} from '../../../shared/protocol/ModelStyleProtocol.js';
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
  styleTranslucent?: boolean;
  styleOutlineGroupId?: number;
  styledBaseRgba?: readonly [number, number, number, number] | undefined;
  styledSubDraws?: GltfStyledSubDraw[] | undefined;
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
  hasOcclusionCandidates = false;
  primitiveOccluder: IndexedDraw | undefined;
  private readonly _primitiveFrame: Instance[] = [];
  get hasNativeSurface(): boolean {
    return this._unifiedActive;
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
        if (draw.styleHidden) {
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
    if (this._unifiedActive && this._unified !== undefined && this._unified.hasMountedTiles) {
      this._unified.encodePick(pick);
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
    return (
      (this._unifiedActive && this._unified!.hasDynamicTransformMotion) ||
      this._gltfTransformMoved ||
      this._gltfStyleMutated
    );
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
    pass.end();
    stage.resolve(encoder, temporal?.history, this.hasDynamicTransformMotion);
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
    this._gltfTransformMoved = false;
    if (this._unifiedActive) {
      this._unified!.encode(encoder);
    }
    if (this._gltfTransformPass !== undefined && this._gltfTransformPass.activeModelCount > 0) {
      this._gltfTransformMoved = this._gltfTransformPass.encode(
        encoder,
        this._explodeOptions,
        this._explodeOriginEcef,
        this._explodeUpEcef,
        this._explodeLayerScale
      );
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
  }

  settle(submitted: boolean): void {
    this._gltfStyleMutated = false;
    if (this._unifiedActive) {
      this._unified!.settle(submitted);
    }
    this._oitStage?.settle(submitted);
    this._gltfTransformPass?.settle(submitted);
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
    for (const entry of Array.from(this._instances.values())) {
      if (entry.mztt !== undefined || entry.status !== 'ready') {
        continue;
      }
      this._gltfStyleMutated = true;
      await this._syncGltfTransforms(entry, false);
    }
  }

  /** Patch uniforms, Float64 origin anchor, boundsPolicy, or enabled flag on the currently active custom program. */
  async updateFeatureTransformProgram(
    programId: number,
    patch: FeatureTransformProgramPatch
  ): Promise<void> {
    if (this._closed) {
      throw new Error('Model collection is destroyed.');
    }
    if (this._customProgramOptions === undefined || this._customProgramId !== programId) {
      return;
    }
    const cur = this._customProgramOptions;
    const nextOrigin =
      patch.originEcef === undefined ? cur.originEcef : patch.originEcef === null ? undefined : patch.originEcef;
    const nextOptions: NormalizedFeatureTransformProgramOptions = Object.freeze({
      ...cur,
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.uniformBytes === undefined ? {} : { initialUniformBytes: new Uint8Array(patch.uniformBytes) }),
      ...(nextOrigin === undefined ? { originEcef: undefined } : { originEcef: nextOrigin }),
      ...(patch.boundsPolicy === undefined ? {} : { boundsPolicy: patch.boundsPolicy }),
    });
    this._customProgramOptions = nextOptions;
    this._computeExplodeFrame(nextOptions);
    this._syncResidencyDynamicBounds();
    if (this._unified !== undefined) {
      await this._unified.updateFeatureTransformProgram(patch);
      this._unified.updateExplodeFrame(
        this._explodeOriginEcef,
        this._explodeUpEcef,
        this._explodeLayerScale
      );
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
  async clearFeatureStyles(
    modelId?: number,
    targets?: readonly NormalizedModelStyleTarget[]
  ): Promise<void> {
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
      const modeMult =
        explode.mode === 'layered' ? 1.35 : explode.mode === 'spiral' ? 1.65 : 1.55;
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
    this._unified?.updateExplodeFrame(
      this._explodeOriginEcef,
      this._explodeUpEcef,
      this._explodeLayerScale
    );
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
      cpuIndices: data.featureIds === undefined ? undefined : data.indices,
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
