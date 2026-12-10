import { prepareTerrainNormalVertex } from '../../gpu/shaderLibrary/prepareTerrainNormalVertex.js';
import type { TerrainRgbMesh } from '../../../shared/terrain/TerrainRgb.js';
import { TerrainNormalSeams } from './TerrainNormalSeams.js';
import { TerrainRgbSourceLoader } from '../../resources/TerrainRgbSourceLoader.js';
import { BoundingSphere, Cartesian3, Ellipsoid, IntersectionTests, Matrix4, Ray } from '@cesium/core';
import type {
  GlobeConfiguration,
  GlobePatch,
  GlobeSnapshot,
} from '../../../shared/protocol/GlobeProtocol.js';
import { ResourceAdmissionError } from '../../../shared/data/ResourceAdmissionError.js';
import { GeographicTilingScheme } from '../../../shared/tiling/GeographicTilingScheme.js';
import { createTerrainGridIndices } from '../../../shared/tiling/createTerrainGridIndices.js';
import { createTerrainGridEdges } from '../../../shared/terrain/createTerrainGridEdges.js';
import { intersectTerrainMesh } from '../../../shared/terrain/intersectTerrainMesh.js';
import type {
  TerrainMeshData,
  TerrainMeshEdges,
  TerrainMeshSource,
} from '../../../shared/terrain/TerrainMeshData.js';
import { TerrainFill } from './TerrainFill.js';
import type { TerrainFillNeighbor, TerrainFillPreparer } from './TerrainFill.js';
import { TerrainFillPropagation } from './TerrainFillPropagation.js';
import { TerrainHeightQuery } from './TerrainHeightQuery.js';
import type { Cartographic } from '@cesium/core';
import { TileSurfacePublication } from './TileSurfacePublication.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { UniformPageSet } from '../../gpu/UniformPageSet.js';
import type { ResourceClient } from '../../resources/ResourceClient.js';
import type { Camera } from '../../scene/Camera.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { PipelineLayoutRecord } from '../../gpu/shaders/PipelineLayoutCache.js';
import type { SurfaceColorFormat } from '../../pipeline/contracts/SurfaceColor.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { FrameLoadBudget } from '../../pipeline/FrameLoadBudget.js';
import { TemporalDrawUniforms } from '../temporalReconstruction/TemporalDrawUniforms.js';
import type { TemporalGeometry } from '../temporalReconstruction/TemporalGeometry.js';
import { TemporalSurfacePipeline } from '../temporalReconstruction/TemporalSurfacePipeline.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import { DrawBindingCompiler } from '../../gpu/shaders/DrawBindingCompiler.js';
import { UniformPacker } from '../../gpu/uniforms/UniformPacker.js';
import { QuadtreeTile, TileLoadState } from './QuadtreeTile.js';
import { QuadtreeSelector } from './QuadtreeSelector.js';
import type { SelectionProvider } from './QuadtreeSelector.js';
import { TileLoadDemand } from './TileLoadDemand.js';
import { TileReplacementQueue } from './TileReplacementQueue.js';
import { EllipsoidSurfaceTile } from './EllipsoidSurfaceTile.js';
import { GlobeView } from './GlobeView.js';
import { TileBoundingRegion } from './TileBoundingRegion.js';
import highLowCode from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import vertexCode from './shaders/ellipsoidSurfaceVertex.wgsl';
import fragmentCode from './shaders/ellipsoidSurfaceFragment.wgsl';
import unrealFragmentCode from './shaders/ellipsoidSurfaceUnrealFragment.wgsl';
import physicalVertexCode from './shaders/ellipsoidSurfacePhysicalVertex.wgsl';
import physicalFragmentCode from './shaders/ellipsoidSurfacePhysicalFragment.wgsl';
import type { GlobeLightingUniforms } from '../environment/lighting/GlobeLightingUniforms.js';
import { SurfacePassBindings } from '../../pipeline/SurfacePassBindings.js';
import type { ImageryLayerCollection } from '../imagery/ImageryLayerCollection.js';

type Tile = QuadtreeTile<EllipsoidSurfaceTile>;

type GlobeSurfaceColor = { format: SurfaceColorFormat; lighting: GlobeLightingUniforms | undefined };

/** Real 3D ellipsoid quadtree in the existing surface pass. GPU uploads use the Scene publication budget; native rAF/submit ownership is unchanged. */
export class GlobeSurface
  implements SelectionProvider<EllipsoidSurfaceTile>, TerrainFillPreparer<EllipsoidSurfaceTile>
{
  readonly tilingScheme: GeographicTilingScheme;
  private readonly _normalSeams: TerrainNormalSeams | undefined;
  private readonly _physicalVertexCode: string;
  private readonly _physicalBuffers: readonly (GPUVertexBufferLayout | null)[];
  private readonly _maximumTerrainLoads: number;
  private readonly _maximumTerrainLevel: number;
  private readonly _rgbSource: TerrainRgbSourceLoader | undefined;
  /** True only for a real DEM source; physical pipelines then consume prepared ECEF normals. */
  get usesTerrainNormals(): boolean {
    return this._rgbSource !== undefined;
  }
  private readonly _backend: WebGPUBackend;
  private readonly _resources: ResourceClient;
  private _configuration: GlobeConfiguration;
  private readonly _modules: ShaderModuleHandle[] = [];
  private _pipeline: Pick<PipelineHandle<GPURenderPipeline>, 'pipeline'> | undefined;
  private _compiler: DrawBindingCompiler | undefined;
  private _pipelineLayout: PipelineLayoutRecord | undefined;
  private _presentationPipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _hdrPipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _hdrPreparing: Promise<void> | undefined;
  private _unrealPipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _unrealPreparing: Promise<void> | undefined;
  private readonly _physicalPipelines = new Map<string, PipelineHandle<GPURenderPipeline>>();
  private readonly _physicalPreparing = new Map<string, Promise<void>>();
  private _lighting: GlobeLightingUniforms | undefined;
  private _pages: UniformPageSet | undefined;
  private _indices: GPUBuffer | undefined;
  private _indexCount = 0;
  private _terrainIndices: Uint16Array<ArrayBuffer> | undefined;
  private _terrainEdges: TerrainMeshEdges | undefined;
  private _retainedTerrainBytes = 0;
  private _retainedFillBytes = 0;
  private readonly _contents = new Set<EllipsoidSurfaceTile>();
  private readonly _commands: IndexedDraw[] = [];
  private readonly _pickCandidates: EllipsoidSurfaceTile[] = [];
  private readonly _pickOrigin = new Cartesian3();
  private readonly _pickInterval = { start: 0, stop: 0 };
  private readonly _selector: QuadtreeSelector<EllipsoidSurfaceTile>;
  private readonly _demand: TileLoadDemand<EllipsoidSurfaceTile>;
  private readonly _heightQuery: TerrainHeightQuery<EllipsoidSurfaceTile>;
  private _heightRevision = 0;
  private readonly _fillPropagation: TerrainFillPropagation<EllipsoidSurfaceTile>;
  private readonly _fills = new Set<EllipsoidSurfaceTile>();
  private _fillCoverageRevision = -1;
  private _fillGraphDirty = true;
  private _fillTraversalActive = false;
  private _fillAdvanceNeeded = false;
  private _residentFills = 0;
  private _activeFills = 0;
  private _renderedFills = 0;
  private _imagery: ImageryLayerCollection | undefined;
  private _renderedSurfaceTiles = 0;
  private readonly _replacement = new TileReplacementQueue<EllipsoidSurfaceTile>();
  private readonly _view: GlobeView;
  private readonly _queues: readonly Tile[][];
  private _pixelRatio: number;
  private _destroyed = false;
  private _failure: unknown;
  private _selectionReady: boolean;
  private _queueIndex = 0;
  private _tileIndex = 0;
  private _activeLoads = 0;
  private _waitingLoads = 0;
  private _queuedTiles = 0;
  private _residentTiles = 0;
  private _maximumRenderedLevel = 0;
  private _cancelledLoads = 0;
  private _releasedTiles = 0;
  private _colorFormat: SurfaceColorFormat = 'presentation';
  private _baseMaterial = {};
  private _temporal: TemporalGeometry | undefined;
  private _temporalLayout: BindGroupLayoutRecord | undefined;
  private readonly _temporalOwners = new Set<TemporalGeometry>();
  // While a new extent is preparing, new terrain tiles need its destination shader and the live color stays drawable.
  private readonly _pendingTemporalColors = new Map<TemporalGeometry, GlobeSurfaceColor>();
  private readonly _temporalPrograms = new Map<string, TemporalSurfacePipeline>();
  private readonly _temporalPreparing = new Map<string, Promise<TemporalSurfacePipeline>>();
  private _temporalPipeline: TemporalSurfacePipeline | undefined;

  /**
   * @private Retain one geographic/GPU owner; program setup is separate from asynchronous first-frame terrain demand.
   */
  private constructor(
    backend: WebGPUBackend,
    resources: ResourceClient,
    configuration: GlobeConfiguration,
    pixelRatio: number
  ) {
    this._backend = backend;
    this._resources = resources;
    this._configuration = configuration;
    this._pixelRatio = pixelRatio;
    this._selectionReady = !configuration.show;
    this._rgbSource =
      configuration.terrain === undefined
        ? undefined
        : new TerrainRgbSourceLoader(resources, configuration.terrain);
    this._maximumTerrainLevel =
      configuration.terrain === undefined ? 30 : Math.min(30, configuration.terrain.maximumLevel + 2);
    this._normalSeams = this._rgbSource === undefined ? undefined : new TerrainNormalSeams(backend);
    this._maximumTerrainLoads = Math.min(
      resources.maximumNativeRequests,
      this._rgbSource === undefined ? Infinity : 4
    );
    this._physicalVertexCode =
      this._rgbSource === undefined ? physicalVertexCode : prepareTerrainNormalVertex(physicalVertexCode);
    this._physicalBuffers =
      this._rgbSource === undefined
        ? [{ arrayStride: 20, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }]
        : [
            { arrayStride: 20, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
            null,
            { arrayStride: 12, attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x3' }] },
          ];
    this.tilingScheme = new GeographicTilingScheme({ ellipsoid: new Ellipsoid(...configuration.radii) });
    this._view = new GlobeView(this.tilingScheme.ellipsoid);
    this._selector = new QuadtreeSelector(this, {
      maximumScreenSpaceError: configuration.maximumScreenSpaceError,
    });
    this._demand = new TileLoadDemand(this._selector, this._cancelTile);
    this._heightQuery = new TerrainHeightQuery(this._selector.roots, this.tilingScheme.ellipsoid);
    this._fillPropagation = new TerrainFillPropagation(this._selector.roots, this);
    this._queues = [this._selector.high, this._selector.medium, this._selector.low];
  }
  /**
   * @param backend Sole Scene device.
   * @param resources Existing bounded direct channel.
   * @param configuration Admitted surface settings.
   * @param pixelRatio Admitted physical/CSS scale.
   * @returns Ready GPU program owner; actual frames start root/LOD requests without blocking Viewer startup.
   * @throws Actual program preparation failure after owned cleanup. Modification: Codex, 2026-10-28; terrain readiness is reported by completed selection/publication, not creation.
   */
  static async create(
    backend: WebGPUBackend,
    resources: ResourceClient,
    configuration: GlobeConfiguration,
    pixelRatio = 1
  ): Promise<GlobeSurface> {
    const surface = new GlobeSurface(backend, resources, configuration, pixelRatio);
    try {
      await surface._initializeProgram();
      return surface;
    } catch (error) {
      surface.destroy();
      throw error;
    }
  }
  /**
   * @param format Upcoming real attachment role.
   * @returns Shared native preparation with current terrain/fill/imagery commands unchanged.
   * @throws Actual native compilation or retirement failure.
   */
  async prepareColorFormat(
    format: SurfaceColorFormat,
    lighting?: GlobeLightingUniforms,
    temporalOnly = false
  ): Promise<void> {
    if (temporalOnly) {
      this._temporalLayout ??= await TemporalDrawUniforms.getLayout(this._backend);
      await this._prepareTemporalProgram(format, lighting);
      return;
    }
    if (format === 'physical') {
      const key = lighting!.variantKey;
      let work = this._physicalPreparing.get(key);
      if (work === undefined) {
        work = this._preparePhysical(lighting!);
        this._physicalPreparing.set(key, work);
      }
      await work;
    } else if (format === 'unreal') {
      this._unrealPreparing ??= this._prepareUnreal();
      await this._unrealPreparing;
    } else if (format !== 'presentation') {
      this._hdrPreparing ??= this._prepareHdr();
      await this._hdrPreparing;
    }
    if (this._temporalOwners.size !== 0) {
      await this._prepareTemporalProgram(format, lighting);
    }
  }
  /**
   * @param format Completed role, adopted atomically with its corresponding color target.
   * @returns No value; no terrain request, geometry or binding is recreated.
   */
  adoptColorFormat(format: SurfaceColorFormat, lighting?: GlobeLightingUniforms, temporalOnly = false): void {
    this._colorFormat = format;
    this._lighting = lighting;
    this._pipeline = temporalOnly
      ? this._temporalPrograms.get(_temporalKey(format, lighting))!
      : format === 'physical'
        ? this._physicalPipelines.get(lighting!.variantKey)!
        : format === 'unreal'
          ? this._unrealPipeline!
          : format === 'hdr'
            ? this._hdrPipeline!
            : this._presentationPipeline!;
    this._temporalPipeline = this._temporalPrograms.get(_temporalKey(format, lighting));
    for (const data of this._contents) {
      if (data.draw !== undefined) {
        data.draw.command.pipeline = this._pipeline.pipeline!;
        (data.draw.command.bindings as SurfacePassBindings).setProfile(lighting);
        if (this._temporalPipeline !== undefined) {
          data.publication!.selectTemporalPipeline(this._temporalPipeline.pipeline);
        }
      }
    }
  }
  /**
   * @param owner Unpublished temporal extent.
   * @returns Complete existing/staged terrain readers,without replacing current attachments or commands.
   * @throws Actual native error after candidate cleanup.
   */
  async prepareTemporal(owner: TemporalGeometry, target?: GlobeSurfaceColor): Promise<void> {
    this._temporalOwners.add(owner);
    if (target) this._pendingTemporalColors.set(owner, target);
    this._temporalLayout = owner.uniforms.layout;
    try {
      await this._prepareTemporalProgram(
        target?.format ?? this._colorFormat,
        target ? target.lighting : this._lighting
      );
      this._temporalPipeline = this._temporalPrograms.get(_temporalKey(this._colorFormat, this._lighting));
      let revision: number;
      do {
        revision = this._heightRevision;
        for (const data of this._contents) {
          for (const publication of [data.publication, data.terrainPreparation, data.fillPreparation]) {
            if (publication?.draw !== undefined) {
              await this._preparePublicationTemporal(data, publication, owner);
            }
          }
        }
      } while (revision !== this._heightRevision);
      if (this._destroyed) {
        throw new Error('Globe retired during temporal preparation.');
      }
    } catch (error) {
      this.releaseTemporal(owner);
      throw error;
    }
  }
  /**
   * @param owner Complete current extent,or Off.
   * @returns No value;publish alongside the matching Backend attachments.
   */
  adoptTemporal(owner: TemporalGeometry | undefined): void {
    this._temporal = owner;
    if (owner) this._pendingTemporalColors.delete(owner);
    for (const data of this._contents) {
      data.publication?.adoptTemporal(owner);
    }
  }
  /**
   * @param owner Cancelled/unbound extent.
   * @returns No value;actual native tails release their own readers.
   */
  releaseTemporal(owner: TemporalGeometry): void {
    this._temporalOwners.delete(owner);
    this._pendingTemporalColors.delete(owner);
    if (this._temporal === owner) {
      this.adoptTemporal(undefined);
    }
    for (const data of this._contents) {
      for (const publication of [data.publication, data.terrainPreparation, data.fillPreparation]) {
        publication?.releaseTemporal(owner);
      }
    }
  }
  /**
   * @returns Original requested Globe lighting switch,updated only at the public configuration boundary.
   */
  get enableLighting(): boolean {
    return this._configuration.enableLighting;
  }
  /**
   * @param patch Admitted visibility/color/LOD/cache changes.
   * @returns No value; stable numeric draw containers and prepared SSE are updated only here. Modification: Codex, 2026-10-30; preserve the private color vector captured by each prepared uniform writer.
   */
  configure(patch: GlobePatch): void {
    if (
      patch.baseColor !== undefined ||
      (patch.show !== undefined && patch.show !== this._configuration.show)
    ) {
      this._baseMaterial = {};
    }
    if (patch.show !== undefined && patch.show !== this._configuration.show) {
      this._heightRevision++;
    }
    if (patch.show === true && !this._configuration.show) {
      this._selectionReady = false;
    }
    this._configuration = { ...this._configuration, ...patch };
    if (patch.imageryTransmittanceCutoff !== undefined) {
      this._imagery?.setTransmittanceCutoff(patch.imageryTransmittanceCutoff);
    }
    if (patch.baseColor !== undefined) {
      for (const data of this._contents) {
        if (data.draw !== undefined) {
          for (let index = 0; index < 4; index++) {
            data.draw.values.color[index] = patch.baseColor[index]!;
          }
        }
      }
    }
    if (patch.maximumScreenSpaceError !== undefined) {
      this._selector.setMaximumScreenSpaceError(patch.maximumScreenSpaceError);
    }
    if (patch.show === false) {
      this._clearSelection();
    }
  }
  /**
   * @internal
   * @param ratio Admitted scale from the actual initialize/resize command.
   * @returns No value; the view prepares new SSE scalars on its next use.
   */
  setPixelRatio(ratio: number): void {
    this._pixelRatio = ratio;
  }
  /**
   * @internal
   * @param imagery Same-Scene imagery owner, or undefined after explicit retirement.
   * @returns No value; terrain and imagery keep one pass/GPU owner.
   */
  setImagery(imagery: ImageryLayerCollection | undefined): void {
    this._imagery = imagery;
    imagery?.setTransmittanceCutoff(this._configuration.imageryTransmittanceCutoff);
  }
  /** Retained CPU terrain-source arrays and shared topology only; normal publication workspaces and Resource caches are separate. */
  get retainedTerrainArrayBytes(): number {
    const edges = this._terrainEdges;
    return (
      this._retainedTerrainBytes +
      (this._terrainIndices?.byteLength ?? 0) +
      (edges === undefined
        ? 0
        : edges.west.byteLength + edges.south.byteLength + edges.east.byteLength + edges.north.byteLength)
    );
  }
  /** Exact owned temporary fill allocations, including the transferred backing capacity of fan views and all four result edges. */
  get retainedFillArrayBytes(): number {
    return this._retainedFillBytes;
  }
  /** Actual temporary GPU publications; a fill never implies native terrain completion. */
  get fillTileCount(): number {
    return this._residentFills;
  }
  /** Actual CPU/upload/binding preparations, including cancellation tails until they settle. */
  get fillingTileCount(): number {
    return this._activeFills;
  }
  /** Fills in this frame's real indexed command list, after ordinary ancestor coverage selection. */
  get renderedFillTileCount(): number {
    return this._renderedFills;
  }
  /** Changed at publication/retirement/visibility boundaries, so unchanged poses need no repeated mesh query. */
  get heightRevision(): number {
    return this._heightRevision;
  }
  /** Surface visibility is consumed separately from cached-height availability, preserving the original Globe contract. */
  get show(): boolean {
    return this._configuration.show;
  }
  /** Exact configured surface ellipsoid for Scene ground-height conversion. */
  get ellipsoid(): Ellipsoid {
    return this.tilingScheme.ellipsoid;
  }
  /**
   * @internal
   * @param position Prepared geographic point.
   * @returns Original existing-tree height, including valid cached culled meshes; missing geometry remains undefined.
   */
  getHeight(position: Readonly<Cartographic>): number | undefined {
    return this._heightQuery.getHeight(position);
  }
  /**
   * @internal
   * @param position Geodetic position of the camera.
   * @returns Zero on an ellipsoid, or the available terrain mesh height in metres, including negative elevations.
   */
  getCameraCollisionHeight(position: Readonly<Cartographic>): number | undefined {
    // Low-LOD ellipsoid triangles are chords. Their sag must not let navigation pass below the ellipsoid.
    return this._rgbSource === undefined ? 0 : this.getHeight(position);
  }
  /**
   * Query actual currently drawn CPU geometry, preserving native sphere ordering and backface semantics.
   * @internal
   * @param ray Already prepared world-space ray.
   * @param result Optional reusable point; unchanged on miss.
   * @param cullBackFaces Ignore back-facing triangles by default.
   * @returns Hit on the first native-ordered rendered tile, or undefined; never substitutes an ellipsoid for missing terrain.
   */
  pick(ray: Ray, result?: Cartesian3, cullBackFaces = true): Cartesian3 | undefined {
    if (this._destroyed || !this._configuration.show) {
      return undefined;
    }
    const candidates = this._pickCandidates;
    Cartesian3.clone(ray.origin, this._pickOrigin);
    for (const tile of this._selector.rendered) {
      const data = tile.data;
      if (
        data?.publication !== undefined &&
        IntersectionTests.raySphere(ray, data.bounds.boundingSphere, this._pickInterval) !== undefined
      ) {
        candidates.push(data);
      }
    }
    candidates.sort(this._comparePickTiles);
    let distance: number | undefined;
    for (const data of candidates) {
      distance = intersectTerrainMesh(ray, data.renderedMesh!, cullBackFaces);
      if (distance !== undefined) {
        break;
      }
    }
    candidates.length = 0;
    return distance === undefined ? undefined : Ray.getPoint(ray, distance, result);
  }
  /**
   * @returns Detached low-rate counters from actual selection, native jobs and published content; no per-frame diagnostic snapshot is built.
   */
  snapshot(): GlobeSnapshot {
    return {
      ...this._configuration,
      activeLighting: this._lighting !== undefined,
      tiles: this._residentTiles,
      renderedTiles: this._renderedSurfaceTiles,
      maximumRenderedLevel: this._maximumRenderedLevel,
      loadingTiles: this._activeLoads,
      queuedTiles: this._queuedTiles,
      tilesLoaded: this._selectionReady && this._queuedTiles === 0 && this._activeLoads === 0,
      cancelledLoads: this._cancelledLoads,
      releasedTiles: this._releasedTiles,
    };
  }

  /** Collect actual published terrain/imagery commands while preserving complete ancestor coverage.
   * Modification: Codex,2026-11-02; forward the current frame's existing CPU budget to resumable imagery preparation.
   * @param camera Authoritative current camera; culling continues to use its unjittered view.
   * @param view Actual raster view, optionally jittered by the current temporal owner.
   * @param budget Active Scene frame loading budget; absent for the existing synchronous/manual selection API.
   * @returns Reused actual draw list, keeping old complete draws until replacement publication finishes.
   * @throws Actual asynchronous loading failure on the normal frame error boundary.
   */
  prepareFrame(
    camera: Camera,
    view: FrameView = camera.frameView,
    budget?: FrameLoadBudget
  ): readonly IndexedDraw[] {
    if (this._failure !== undefined) {
      throw this._failure;
    }
    this._commands.length = 0;
    this._maximumRenderedLevel = 0;
    this._renderedFills = 0;
    this._renderedSurfaceTiles = 0;
    if (!this._configuration.show) {
      this._imagery?.clearSelection();
      return this._commands;
    }
    this._view.prepare(camera, this._backend.width, this._backend.height, this._pixelRatio);
    this._replacement.markStartOfRenderFrame();
    // There are no registered height-query callbacks in this slice. The previous frame's camera-needed demand has already been reconciled.
    this._selector.heightRequired.length = 0;
    this._selector.select(this._view);
    this._demand.update();
    this._replacement.trimTiles(this._configuration.tileCacheSize);
    if (this._normalSeams?.update(this._selector.rendered)) {
      this._baseMaterial = {};
    }
    this._imagery?.beginSelection(budget);
    for (const tile of this._selector.rendered) {
      const draw = tile.data?.draw;
      if (draw === undefined) {
        continue;
      }
      if (
        draw.projectionSource !== view.projection ||
        draw.viewRevision !== view.viewRevision ||
        draw.projectionRevision !== view.projectionRevision
      ) {
        Matrix4.clone(view.relativeViewProjection, draw.mvp);
        for (let i = 0; i < 16; i++) {
          draw.values.mvp[i] = draw.mvp[i]!;
        }
        for (let axis = 0; axis < 3; axis++) {
          draw.values.cameraHigh[axis] = view.positionHigh[axis]!;
          draw.values.cameraLow[axis] = view.positionLow[axis]!;
        }
        draw.viewRevision = view.viewRevision;
        draw.projectionRevision = view.projectionRevision;
        draw.projectionSource = view.projection;
      }
      this._commands.push(draw.command);
      this._renderedSurfaceTiles++;
      this._maximumRenderedLevel = Math.max(this._maximumRenderedLevel, tile.level);
      if (this._imagery !== undefined) {
        for (const command of this._imagery.prepareTile(tile.data!)) {
          this._commands.push(command);
        }
      }
      if (this._temporal !== undefined) {
        const temporal = draw.command.temporal!;
        temporal.materialToken = this._baseMaterial;
        temporal.compositionToken = this._imagery?.temporalComposition(tile.data!);
      }
      if (tile.data!.publication!.kind === 'fill') {
        this._renderedFills++;
      }
    }
    // Keep the coherent intended child cover loading/preparing behind the actual ancestor draw list.
    if (this._imagery !== undefined) {
      for (const tile of this._selector.preparationCoverage) {
        this._imagery.demandTile(tile.data!);
      }
    }
    if (this._imagery !== undefined) {
      for (const tile of this._selector.contentRequired) {
        this._imagery.demandTile(tile.data!);
      }
    }
    this._waitingLoads = 0;
    this._queuedTiles = 0;
    this._queueIndex = 0;
    this._tileIndex = 0;
    for (const queue of this._queues) {
      queue.sort(_compareLoadPriority);
      for (const tile of queue) {
        const data = this._content(tile);
        if (data.queueFrame === this._view.frameNumber) {
          continue;
        }
        data.queueFrame = this._view.frameNumber;
        this._queuedTiles++;
        if (data.loading) {
          if (data.operation !== undefined) {
            if (data.operation === data.sourceOperation) {
              data.operation.setPriority(tile.loadPriority);
            } else {
              this._resources.setPreparedPriority(data.operation.id, tile.loadPriority);
            }
          }
        } else if (data.retryFrame <= this._view.frameNumber) {
          this._waitingLoads++;
        }
      }
    }
    this._imagery?.endSelection();
    this._selectionReady = true;
    this._dispatchLoads();
    this._updateFills();
    this._imagery?.dispatch();
    return this._commands;
  }

  /**
   * @internal
   * @param tile Selected geographic identity.
   * @returns Actual frustum and native mesh-horizon visibility, recording distance before either rejection.
   */
  computeVisibility(tile: Tile): boolean {
    const data = this._content(tile);
    tile.distance = this._view.distance(data.bounds);
    return (
      this._view.cullingVolume.computeVisibility(data.bounds.boundingVolume) !== -1 &&
      this._view.horizonVisible(data.horizonPoint)
    );
  }
  /**
   * @internal
   * @param tile Visible tile with prepared bounds/distance.
   * @returns Original geometric SSE in CSS pixels.
   */
  computeScreenSpaceError(tile: Tile): number {
    return this._view.screenSpaceError(tile.data!.geometricError, tile.distance);
  }
  /**
   * @internal Permit descendants only after the real terrain publication completes.
   * Modification: Codex,2026-10-31 — CPU-ready mesh data precedes bounded upload/binding work. Refining during that gap lets descendant-limit fallback cancel the very parent publication needed for progress.
   * @param tile Original terrain owner; DONE denotes accepted native geometry/binding publication, independently of imagery readiness.
   * @returns Whether the completed native tile can produce the next address level. A ready fill does not complete still-loading native terrain.
   */
  canRefine(tile: Tile): boolean {
    return tile.state === TileLoadState.DONE && tile.level < this._maximumTerrainLevel;
  }
  /**
   * @internal
   * @param tile Selected or fallback owner.
   * @returns Whether geometry, bindings and pipeline have been fully published together.
   */
  hasDrawableContent(tile: Tile): boolean {
    return tile.data?.draw !== undefined;
  }
  /**
   * @internal
   * @param tile Published terrain candidate.
   * @returns Its complete prepared imagery/ancestor bindings, independent of terrain load state.
   */
  hasReadyReplacementContent(tile: Tile): boolean {
    return this._imagery?.hasReadyTile(tile.data!) ?? true;
  }
  /**
   * @internal
   * @param tile Potential coarser owner.
   * @returns Whether its real geometry and composed imagery can replace previously rendered descendants.
   */
  canRenderWithoutLosingDetail(tile: Tile): boolean {
    return tile.renderable && (this._imagery?.hasFinalTile(tile.data!) ?? true);
  }
  /**
   * @internal
   * @param tile Native priority candidate.
   * @returns Original distance/angle priority, or zero before bounds are prepared.
   */
  computeLoadPriority(tile: Tile): number {
    return tile.data === undefined
      ? 0
      : this._view.loadPriority(tile.data.bounds.boundingVolume.center, tile.distance);
  }
  /**
   * @internal
   * @param tile Actual visited identity.
   * @returns No value; the current selection keeps this member ahead of LRU retirement.
   */
  markVisited(tile: Tile): void {
    this._replacement.markTileRendered(tile);
  }

  /**
   * @internal
   * @param tile Actual missing leaf in the preparation cover.
   * @returns One retained ordered neighborhood, owned until native replacement or departure.
   */
  createFill(tile: Tile): TerrainFill<EllipsoidSurfaceTile> {
    const data = this._content(tile);
    const fill = new TerrainFill(tile, data.geometricError, 0, 0);
    if (this.usesTerrainNormals) {
      fill.generateNormals = true;
    }
    this._fills.add(data);
    return fill;
  }
  /**
   * @internal
   * @param fill Changed current neighborhood.
   * @returns True only for a complete source; native CPU work and GPU publication use existing bounded preparation credits.
   */
  prepareFill(fill: TerrainFill<EllipsoidSurfaceTile>): boolean {
    const data = fill.tile.data!;
    if (data.terrainReady) {
      return fill.source !== undefined;
    }
    if (fill.source !== undefined && !fill.changedThisFrame) {
      return true;
    }
    if (data.fillLoading) {
      return false;
    }
    if (data.fillRetryFrame > this._view.frameNumber || this._resources.availablePreparationRequests === 0) {
      this._fillAdvanceNeeded = true;
      return false;
    }
    void this._loadFill(data, fill).catch(this._onLoadFailure);
    return false;
  }

  /**
   * @internal
   * @param data This surface's retiring content.
   * @returns No value; cancel pending work and retire its CPU source and actual binding/slot/buffer once.
   */
  retireTile(data: EllipsoidSurfaceTile): void {
    this._imagery?.retireTile(data);
    this._cancelTile(data.tile);
    this._retireGpu(data);
    this._contents.delete(data);
  }
  /**
   * @returns No value; revoke async ownership before freeing all tile/program/depth resources. Native late returns cannot republish into this surface.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._rgbSource?.destroy();
    this._normalSeams?.destroy();
    this._fillPropagation.reset();
    this._demand.destroy();
    this._commands.length = 0;
    this._pickCandidates.length = 0;
    this._renderedFills = 0;
    this._replacement.clear();
    for (const data of this._contents) {
      this.retireTile(data);
    }
    this._contents.clear();
    this._temporal = undefined;
    this._temporalOwners.clear();
    this._pendingTemporalColors.clear();
    for (const pipeline of this._temporalPrograms.values()) {
      pipeline.destroy();
    }
    this._temporalPrograms.clear();
    this._temporalPipeline = undefined;
    this._compiler?.destroy();
    if (this._pages !== undefined) {
      this._backend.releaseUniformPageSet(this._pages);
    }
    if (this._indices !== undefined) {
      this._backend.releaseBufferResource(this._indices);
    }
    this._terrainIndices = undefined;
    this._terrainEdges = undefined;
    if (this._presentationPipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._presentationPipeline);
    }
    if (this._hdrPipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._hdrPipeline);
    }
    if (this._unrealPipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._unrealPipeline);
    }
    for (const pipeline of this._physicalPipelines.values()) {
      this._backend.pipelineCompiler.release(pipeline);
    }
    this._physicalPipelines.clear();
    this._lighting = undefined;
    for (const module of this._modules) {
      this._backend.shaderCompiler.release(module);
    }
    this._modules.length = 0;
    this._backend.releaseIndexedDepth(this);
  }

  /**
   * @private Create metadata once when a tile becomes relevant. Bounds existence is distinct from terrainReady and drawable publication.
   */
  private _content(tile: Tile): EllipsoidSurfaceTile {
    if (tile.data !== undefined) {
      return tile.data;
    }
    const data = new EllipsoidSurfaceTile(this, tile, this._configuration.radii, this._configuration.terrain);
    tile.data = data;
    this._contents.add(data);
    return data;
  }
  /**
   * @private Native globe pick ordering, using one retained comparator instead of a new closure on every pointer query.
   */
  private readonly _comparePickTiles = (a: EllipsoidSurfaceTile, b: EllipsoidSurfaceTile): number =>
    BoundingSphere.distanceSquaredTo(a.bounds.boundingSphere, this._pickOrigin) -
    BoundingSphere.distanceSquaredTo(b.bounds.boundingSphere, this._pickOrigin);
  /**
   * @private Hide/removal drops workload demand while retaining already-ready cache entries for the existing LRU owner.
   */
  private _clearSelection(): void {
    this._commands.length = 0;
    this._renderedSurfaceTiles = 0;
    this._selector.rendered.length = 0;
    this._selector.preparationCoverage.length = 0;
    this._selector.contentRequired.length = 0;
    this._selector.heightRequired.length = 0;
    for (const queue of this._queues) {
      queue.length = 0;
    }
    this._waitingLoads = 0;
    this._queuedTiles = 0;
    this._maximumRenderedLevel = 0;
    this._renderedFills = 0;
    this._selectionReady = true;
    this._fillPropagation.reset();
    this._fillCoverageRevision = -1;
    this._fillGraphDirty = true;
    this._fillTraversalActive = false;
    this._demand.update();
    for (const data of this._fills) {
      this._retireFill(data, true);
    }
  }
  /**
   * @private Only actual unfinished owners are cancelled; ready content is not evicted as a side effect of demand changes.
   */
  private readonly _cancelTile = (tile: Tile): void => {
    const data = tile.data;
    if (data === undefined) {
      return;
    }
    this._retireFill(data, true);
    if (!data.loading || data.cancelled) {
      return;
    }
    data.cancelled = true;
    this._cancelledLoads++;
    data.operation?.cancel();
    data.terrainPreparation?.destroy();
    data.terrainPreparation = undefined;
  };
  /**
   * Admit only actual CPU requests under native/logical/publication credits; no mesh generation or GPU work runs here.
   * Modification: Codex, 2026-10-28; remove the extra coordinator job. With a one-request budget it consumed the only credit before it could admit terrain.
   * @private
   * @returns No value; original selection and real settlement trigger bounded native posts. GPU uploads still use schedulePreparation.
   */
  private _dispatchLoads(): void {
    if (this._destroyed || !this._resources.active || !this._configuration.show || this._waitingLoads === 0) {
      return;
    }
    while (
      this._activeLoads < this._maximumTerrainLoads &&
      this._resources.availablePreparationRequests > 0
    ) {
      const tile = this._nextLoad();
      if (tile === undefined) {
        this._waitingLoads = 0;
        return;
      }
      this._waitingLoads = Math.max(0, this._waitingLoads - 1);
      void this._loadTile(tile).catch(this._onLoadFailure);
    }
  }
  /**
   * @private The cursor belongs to the latest completed selection and never retains an obsolete copy of the queue.
   */
  private _nextLoad(): Tile | undefined {
    while (this._queueIndex < this._queues.length) {
      const queue = this._queues[this._queueIndex]!;
      while (this._tileIndex < queue.length) {
        const tile = queue[this._tileIndex++]!;
        const data = tile.data!;
        if (
          tile.needsLoading &&
          !data.loading &&
          data.retryFrame <= this._view.frameNumber &&
          this._demand.discardReason(tile) === undefined
        ) {
          return tile;
        }
      }
      this._queueIndex++;
      this._tileIndex = 0;
    }
    return undefined;
  }
  /**
   * @private Propagate a real asynchronous tile failure through the existing frame owner, rather than reporting successful convergence.
   */
  private readonly _onLoadFailure = (error: unknown): void => {
    if (!this._destroyed) {
      this._failure = error;
    }
  };
  /**
   * @private Cancellation, eviction and Scene destruction can really occur across each await. Both identity and generation must still own the publication.
   */
  private _current(data: EllipsoidSurfaceTile, generation: number): boolean {
    return (
      !this._destroyed && !data.cancelled && data.tile.data === data && data.tile.generation === generation
    );
  }
  /**
   * @private Native mesh, bounded upload and binding preparation publish one drawable only after all actual dependencies succeed.
   */
  private async _loadTile(tile: Tile): Promise<void> {
    const data = this._content(tile);
    const generation = tile.generation;
    data.loading = true;
    data.cancelled = false;
    tile.state = TileLoadState.LOADING;
    this._activeLoads++;
    let staged: TileSurfacePublication | undefined;
    try {
      const request =
        this._rgbSource === undefined
          ? this._resources.requestEllipsoidTile(data.request, tile.loadPriority)
          : this._rgbSource.load(data.request, tile.loadPriority);
      data.operation = request;
      data.sourceOperation = this._rgbSource === undefined ? undefined : request;
      const payload = await request.promise;
      data.sourceOperation = undefined;
      const mesh =
        this._rgbSource === undefined
          ? {
              ...payload,
              indices: this._terrainIndices!,
              edges: this._terrainEdges!,
              surfaceVertexCount: 256,
              minimumHeight: 0,
              maximumHeight: 0,
              normals: undefined,
            }
          : (payload as TerrainRgbMesh);
      if (!this._current(data, generation)) {
        return;
      }
      data.terrainReady = true;
      this._cancelFillPreparation(data);
      staged = data.terrainPreparation = this._newPublication('terrain');
      let previous: TileSurfacePublication | undefined;
      const upload = this._resources.schedulePreparation({
        execute: () => {
          if (this._current(data, generation)) {
            previous = data.publication;
            staged!.createGeometry(mesh.vertices, undefined, previous, mesh.normals);
          }
        },
      });
      data.operation = upload;
      await upload.promise;
      if (!this._current(data, generation)) {
        return;
      }
      data.operation = undefined;
      if (
        !(await staged.prepareDraw(previous, this._configuration.baseColor)) ||
        !this._current(data, generation)
      ) {
        return;
      }
      for (const owner of this._temporalOwners) {
        await this._preparePublicationTemporal(data, staged, owner);
        if (!this._current(data, generation)) {
          return;
        }
      }
      this._retireFill(data, false);
      this._publishGpu(data, staged, mesh.center);
      staged = undefined;
      data.terrainPreparation = undefined;
      this._setTerrainSource(data, {
        tile,
        dirty: false,
        mesh: {
          center: mesh.center,
          vertices: mesh.vertices,
          heights: mesh.heights,
          webMercatorT: mesh.webMercatorT,
          indices: this._terrainIndices!,
          edges: this._terrainEdges!,
          surfaceVertexCount: mesh.surfaceVertexCount,
          minimumHeight: mesh.minimumHeight,
          maximumHeight: mesh.maximumHeight,
          ...(mesh.normals === undefined ? {} : { normals: mesh.normals }),
        },
      });
      // Culling metadata adopts with this exact drawable; CPU readiness alone must not change visibility of an older fill.
      data.horizonPoint = mesh.horizonPoint === undefined ? undefined : new Cartesian3(...mesh.horizonPoint);
      if (this._rgbSource !== undefined) {
        data.bounds = new TileBoundingRegion({
          rectangle: tile.rectangle,
          ellipsoid: this.ellipsoid,
          minimumHeight: mesh.minimumHeight - mesh.skirtHeight,
          maximumHeight: mesh.maximumHeight,
        });
      }
      tile.state = TileLoadState.DONE;
    } catch (error) {
      if (!this._current(data, generation)) {
        return;
      }
      if (
        error instanceof ResourceAdmissionError ||
        (error instanceof Error && error.name === 'ResourceCapacityError')
      ) {
        tile.state = TileLoadState.START;
        data.retryFrame = this._view.frameNumber + 1;
      } else {
        tile.state = TileLoadState.FAILED;
        throw error;
      }
    } finally {
      staged?.destroy();
      data.terrainPreparation = undefined;
      if (data.publication?.kind !== 'terrain') {
        data.terrainReady = false;
      }
      if (!this._current(data, generation) && tile.data === data) {
        tile.state = TileLoadState.START;
      }
      data.operation = undefined;
      data.sourceOperation = undefined;
      data.loading = false;
      this._activeLoads--;
      this._dispatchLoads();
      this._fillAdvanceNeeded = true;
    }
  }
  /**
   * @private Release actual staged/committed owners without confusing a late fill with the native publication replacing it.
   */
  private _retireGpu(data: EllipsoidSurfaceTile): void {
    this._retireFill(data, true);
    data.terrainPreparation?.destroy();
    data.terrainPreparation = undefined;
    this._setTerrainSource(data, undefined);
    this._retirePublication(data);
    data.terrainReady = false;
  }
  /**
   * @private Replace/release the actual CPU owner once per publication/retirement, sharing topology rather than duplicating it per tile.
   */
  private _setTerrainSource(
    data: EllipsoidSurfaceTile,
    source: TerrainFillNeighbor<EllipsoidSurfaceTile> | undefined
  ): void {
    if (data.terrainSource === source) {
      return;
    }
    if (data.terrainSource !== undefined) {
      this._retainedTerrainBytes -= _terrainArrayBytes(data.terrainSource.mesh);
    }
    data.terrainSource = source;
    if (source !== undefined) {
      this._retainedTerrainBytes += _terrainArrayBytes(source.mesh);
    }
    this._fillGraphDirty = true;
  }
  /**
   * @private Keep propagation tied to coherent intended coverage while ordinary selection continues drawing ready ancestors.
   */
  private _updateFills(): void {
    const selector = this._selector;
    const coverage = selector.preparationCoverage;
    if (this._fillCoverageRevision !== selector.preparationRevision || this._fillGraphDirty) {
      this._fillCoverageRevision = selector.preparationRevision;
      this._fillGraphDirty = false;
      this._fillPropagation.reset();
      this._fillTraversalActive = false;
      let source = false;
      let missing = false;
      for (const tile of coverage) {
        const data = this._content(tile);
        data.fillDemandRevision = this._fillCoverageRevision;
        if (data.terrainSource !== undefined) {
          source = true;
        } else if (!data.terrainReady) {
          missing = true;
        }
      }
      for (const data of this._fills) {
        if (data.fillDemandRevision !== this._fillCoverageRevision) {
          this._retireFill(data, true);
        }
      }
      // Let real native terrain seed a new cover first; fully unprepared children must not compete with their initial terrain requests.
      if (source && missing) {
        this._fillPropagation.beginCoverage(coverage);
        this._fillTraversalActive = true;
        this._fillAdvanceNeeded = true;
      }
    }
    if (!this._fillAdvanceNeeded || !this._fillTraversalActive) {
      return;
    }
    this._fillAdvanceNeeded = false;
    if (!this._fillPropagation.advance()) {
      return;
    }
    let pending = false;
    // Only after all propagated edges are known may terminal or disconnected leaves prepare their original middle-height fill.
    for (const tile of coverage) {
      const data = tile.data!;
      if (data.terrainReady) {
        continue;
      }
      const fill = (data.fill ??= this.createFill(tile));
      if (!this.prepareFill(fill)) {
        pending = true;
      }
    }
    if (!pending) {
      this._fillTraversalActive = false;
    }
  }
  /**
   * @private Native and fill geometry share one program/ABI; no new device, pass or presentation mechanism is introduced.
   */
  private _newPublication(kind: 'terrain' | 'fill'): TileSurfacePublication {
    return new TileSurfacePublication(
      this._backend,
      this._pages!,
      this._compiler!,
      this._pipeline!.pipeline!,
      this._indices!,
      this._indexCount,
      kind
    );
  }
  /**
   * @private Commit all new geometry together, transferring stable uniforms before retiring the replaced buffers.
   */
  private _publishGpu(
    data: EllipsoidSurfaceTile,
    publication: TileSurfacePublication,
    center: readonly [number, number, number]
  ): void {
    const previous = data.publication;
    publication.commit(previous, center, this._configuration.baseColor);
    publication.draw!.command.pipeline = this._pipeline!.pipeline!;
    (publication.draw!.command.bindings as SurfacePassBindings).setProfile(this._lighting);
    data.publication = publication;
    if (this._temporalPipeline !== undefined) {
      publication.selectTemporalPipeline(this._temporalPipeline.pipeline);
    }
    publication.adoptTemporal(this._temporal);
    if (previous === undefined) {
      this._residentTiles++;
    } else if (previous.kind === 'fill') {
      this._residentFills--;
    }
    if (publication.kind === 'fill') {
      this._residentFills++;
    }
    if (previous !== undefined) {
      this._imagery?.retireTile(data);
    }
    previous?.destroy();
    data.tile.renderable = true;
    this._heightRevision++;
  }
  /**
   * @private The committed owner is distinct from both preparations and can retire once without freeing borrowed uniforms twice.
   */
  private _retirePublication(data: EllipsoidSurfaceTile): void {
    const publication = data.publication;
    if (publication === undefined) {
      return;
    }
    data.publication = undefined;
    publication.destroy();
    this._residentTiles--;
    this._releasedTiles++;
    if (publication.kind === 'fill') {
      this._residentFills--;
    }
    data.tile.renderable = false;
    this._heightRevision++;
  }
  /**
   * @private Actual native readiness, demand departure and destruction can interrupt pending CPU or GPU preparation.
   */
  private _cancelFillPreparation(data: EllipsoidSurfaceTile): void {
    if (data.fillLoading && !data.fillCancelled) {
      data.fillCancelled = true;
      data.fillOperation?.cancel();
    }
    data.fillPreparation?.destroy();
    data.fillPreparation = undefined;
  }
  /**
   * @private Temporary CPU neighborhoods are not terrain-cache entries and leave with their demand or real replacement.
   */
  private _retireFill(data: EllipsoidSurfaceTile, retirePublication: boolean): void {
    this._cancelFillPreparation(data);
    if (data.fill !== undefined) {
      if (data.fill.source !== undefined) {
        this._retainedFillBytes -= _fillArrayBytes(data.fill.source.mesh);
      }
      data.fill.clear();
      data.fill = undefined;
      this._fills.delete(data);
    }
    if (retirePublication && data.publication?.kind === 'fill') {
      this._retirePublication(data);
    }
  }
  /**
   * @private Real CPU results may outlive changed edges, native replacement, cancellation or a freed tile generation.
   */
  private _currentFill(
    data: EllipsoidSurfaceTile,
    fill: TerrainFill<EllipsoidSurfaceTile>,
    generation: number,
    revision: number
  ): boolean {
    return (
      !this._destroyed &&
      !data.fillCancelled &&
      !data.terrainReady &&
      data.tile.data === data &&
      data.tile.generation === generation &&
      data.fill === fill &&
      fill.revision === revision
    );
  }
  /**
   * @private Prepare one actual Resource Worker mesh, bounded GPU upload and binding result before changing either the source or drawable publication.
   */
  private async _loadFill(
    data: EllipsoidSurfaceTile,
    fill: TerrainFill<EllipsoidSurfaceTile>
  ): Promise<void> {
    const tile = data.tile;
    const generation = tile.generation;
    const revision = fill.revision;
    data.fillLoading = true;
    data.fillCancelled = false;
    this._activeFills++;
    let staged: TileSurfacePublication | undefined;
    try {
      const request = this._resources.requestTerrainFill(fill, tile.loadPriority);
      data.fillOperation = request;
      const mesh = await request.promise;
      if (!this._currentFill(data, fill, generation, revision)) {
        return;
      }
      staged = data.fillPreparation = this._newPublication('fill');
      let previous: TileSurfacePublication | undefined;
      const upload = this._resources.schedulePreparation({
        execute: () => {
          if (this._currentFill(data, fill, generation, revision)) {
            previous = data.publication;
            staged!.createGeometry(mesh.vertices, mesh.indices, previous, mesh.normals);
          }
        },
      });
      data.fillOperation = upload;
      await upload.promise;
      if (!this._currentFill(data, fill, generation, revision)) {
        return;
      }
      data.fillOperation = undefined;
      if (
        !(await staged.prepareDraw(previous, this._configuration.baseColor)) ||
        !this._currentFill(data, fill, generation, revision)
      ) {
        return;
      }
      for (const owner of this._temporalOwners) {
        await this._preparePublicationTemporal(data, staged, owner);
        if (!this._currentFill(data, fill, generation, revision)) {
          return;
        }
      }
      if (fill.source !== undefined) {
        this._retainedFillBytes -= _fillArrayBytes(fill.source.mesh);
      }
      fill.publish(mesh, revision);
      this._retainedFillBytes += _fillArrayBytes(mesh);
      this._publishGpu(data, staged, mesh.center);
      staged = undefined;
      data.fillPreparation = undefined;
    } catch (error) {
      if (!this._currentFill(data, fill, generation, revision)) {
        return;
      }
      if (
        error instanceof ResourceAdmissionError ||
        (error instanceof Error && error.name === 'ResourceCapacityError')
      ) {
        data.fillRetryFrame = this._view.frameNumber + 1;
      } else {
        throw error;
      }
    } finally {
      staged?.destroy();
      data.fillPreparation = undefined;
      data.fillOperation = undefined;
      data.fillLoading = false;
      this._activeFills--;
      this._fillAdvanceNeeded = true;
    }
  }
  /**
   * @private A staged publication can cross real color adoption while native bindings await;its actual commit reselects the latest complete variant.
   */
  private async _preparePublicationTemporal(
    data: EllipsoidSurfaceTile,
    publication: TileSurfacePublication,
    owner: TemporalGeometry
  ): Promise<void> {
    const target = this._pendingTemporalColors.get(owner);
    const pipeline = await this._prepareTemporalProgram(
      target?.format ?? this._colorFormat,
      target ? target.lighting : this._lighting
    );
    if (!this._temporalOwners.has(owner) || publication.draw === undefined) {
      return;
    }
    await publication.prepareTemporal(owner, pipeline.pipeline, data.temporalState, this._baseMaterial);
    if (!this._pendingTemporalColors.has(owner) && this._temporalPipeline !== undefined) {
      publication.selectTemporalPipeline(this._temporalPipeline.pipeline);
    }
  }
  /**
   * @private Cache a finite set of real shader/color/lighting variants at structural preparation,never by inspecting descriptors per frame.
   */
  private _prepareTemporalProgram(
    format: SurfaceColorFormat,
    lighting: GlobeLightingUniforms | undefined
  ): Promise<TemporalSurfacePipeline> {
    const key = _temporalKey(format, lighting);
    let work = this._temporalPreparing.get(key);
    if (work === undefined) {
      work = this._createTemporalProgram(key, format, lighting);
      this._temporalPreparing.set(key, work);
    }
    return work;
  }
  /**
   * @private Feature-owned shader slots preserve original color arithmetic and group1 lighting while adding only motion/true-depth outputs.
   */
  private async _createTemporalProgram(
    key: string,
    format: SurfaceColorFormat,
    lighting: GlobeLightingUniforms | undefined
  ): Promise<TemporalSurfacePipeline> {
    const physical = format === 'physical';
    const helper = physical ? lighting!.shaderCode : '';
    const groups = this._compiler!.layouts;
    const pipeline = await TemporalSurfacePipeline.create(this._backend, {
      id: 'ellipsoidSurface.' + key,
      vertexCode: helper + highLowCode + (physical ? this._physicalVertexCode : vertexCode),
      fragmentCode: physical
        ? helper + physicalFragmentCode.replace('/*ATMOSPHERE_ARGUMENT*/', lighting!.shaderArguments)
        : format === 'unreal'
          ? unrealFragmentCode
          : fragmentCode,
      output: physical ? 'out' : 'output',
      position: 'relativePosition',
      groups: [groups[0]!, physical ? lighting!.layout : groups[1]!, groups[2]!, groups[3]!],
      drawLayout: this._temporalLayout!,
      buffers: physical
        ? this._physicalBuffers
        : [{ arrayStride: 20, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }],
      color: { format: format === 'presentation' ? this._backend.format : 'rgba16float' },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
      depth: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
    });
    if (this._destroyed) {
      pipeline.destroy();
      throw new Error('Globe retired during temporal pipeline preparation.');
    }
    this._temporalPrograms.set(key, pipeline);
    return pipeline;
  }
  /**
   * @private Prepare only the existing surface program/index/pages. The first completed view selection owns root request admission.
   */
  private async _initializeProgram(): Promise<void> {
    const backend = this._backend;
    const vertex = await createShaderSource({
      id: 'ellipsoidSurface.vertex',
      stage: 'vertex',
      entryPoints: ['main'],
      code: highLowCode + vertexCode,
    });
    this._modules.push(await backend.shaderCompiler.acquireModule({ source: vertex }));
    const fragment = await createShaderSource({
      id: 'ellipsoidSurface.fragment',
      stage: 'fragment',
      entryPoints: ['main'],
      code: fragmentCode,
    });
    this._modules.push(await backend.shaderCompiler.acquireModule({ source: fragment }));
    const group = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 3,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 144 },
        },
      ],
    });
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const layout = await backend.pipelineLayouts.getOrCreate([group, empty, empty, empty]);
    this._pipelineLayout = layout;
    this._pipeline = this._presentationPipeline = await this._preparePipeline(backend.format);
    const packer = new UniformPacker({
      members: [
        { name: 'mvp', type: 'mat4x4<f32>' },
        { name: 'color', type: 'vec4<f32>' },
        { name: 'anchorHigh', type: 'vec4<f32>' },
        { name: 'anchorLow', type: 'vec4<f32>' },
        { name: 'cameraHigh', type: 'vec4<f32>' },
        { name: 'cameraLow', type: 'vec4<f32>' },
      ],
    });
    this._compiler = await DrawBindingCompiler.create(backend, {
      groups: [
        { layout: group, bindings: [{ binding: 0, name: 'surface', packer }] },
        { layout: empty, bindings: [] },
        { layout: empty, bindings: [] },
        { layout: empty, bindings: [] },
      ],
    });
    const gridSize = this._configuration.terrain?.gridSize ?? 16;
    const indexData = (this._terrainIndices = createTerrainGridIndices(gridSize));
    this._terrainEdges = createTerrainGridEdges(gridSize);
    this._indexCount = indexData.length;
    // At most32KiB per page;retain tile addresses while coalescing sparse visible slots into one native upload.
    await this._resources.schedulePreparation({
      execute: () => {
        const indices = backend.createBufferResource({
          size: indexData.byteLength,
          usage: GPUBufferUsage.INDEX,
          mappedAtCreation: true,
        });
        this._indices = indices;
        new Uint16Array(indices.getMappedRange()).set(indexData);
        indices.unmap();
        this._pages = backend.createUniformPageSet({
          blockSize: 144,
          pageSlots: 128,
          label: 'ellipsoid tile uniforms',
          uploadMode: 'span',
        });
        backend.prepareIndexedDepth(this);
      },
    }).promise;
  }
  /**
   * @private Prepare one fixed floating variant; real teardown while native compilation waits must revoke its eventual lease.
   */
  private async _prepareHdr(): Promise<void> {
    const pipeline = await this._preparePipeline('rgba16float');
    if (this._destroyed) {
      this._backend.pipelineCompiler.release(pipeline);
      throw new Error('Globe was destroyed during color preparation.');
    }
    this._hdrPipeline = pipeline;
  }
  /**
   * @private Prepare fixed UE base-color decoding without rebuilding native/fill geometry or modifying current draw bindings.
   */
  private async _prepareUnreal(): Promise<void> {
    const source = await createShaderSource({
      id: 'ellipsoidSurface.unreal.fragment',
      stage: 'fragment',
      entryPoints: ['main'],
      code: unrealFragmentCode,
    });
    const module = await this._backend.shaderCompiler.acquireModule({ source });
    if (this._destroyed) {
      this._backend.shaderCompiler.release(module);
      throw new Error('Globe was destroyed during UE color preparation.');
    }
    this._modules.push(module);
    const pipeline = await this._preparePipeline('rgba16float', module);
    if (this._destroyed) {
      this._backend.pipelineCompiler.release(pipeline);
      throw new Error('Globe was destroyed during UE color preparation.');
    }
    this._unrealPipeline = pipeline;
  }
  /**
   * @private Native terrain and fill keep the same geometry, depth, uniforms and Shader modules across color formats.
   */
  private async _preparePipeline(
    format: GPUTextureFormat,
    fragment: ShaderModuleHandle = this._modules[1]!,
    vertex: ShaderModuleHandle = this._modules[0]!,
    layout: PipelineLayoutRecord = this._pipelineLayout!,
    normals = false
  ): Promise<PipelineHandle<GPURenderPipeline>> {
    return await this._backend.pipelineCompiler.acquireRender({
      layout,
      vertex: {
        module: vertex,
        entryPoint: 'main',
        buffers: normals
          ? this._physicalBuffers
          : [{ arrayStride: 20, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }],
      },
      fragment: { module: fragment, entryPoint: 'main', targets: [{ format }] },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
    });
  }
  /**
   * @private Compile the original Lambert/T body at actual lighting preparation; material and spatial bindings stay retained across adoption.
   */
  private async _preparePhysical(lighting: GlobeLightingUniforms): Promise<void> {
    const helper = lighting.shaderCode;
    const vertex = await this._backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'ellipsoidSurface.physical.vertex.' + lighting.variantKey,
        stage: 'vertex',
        entryPoints: ['main'],
        code: helper + highLowCode + this._physicalVertexCode,
      }),
    });
    if (this._destroyed) {
      this._backend.shaderCompiler.release(vertex);
      throw new Error('Globe was destroyed during physical shader preparation.');
    }
    this._modules.push(vertex);
    const fragment = await this._backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'ellipsoidSurface.physical.fragment.' + lighting.variantKey,
        stage: 'fragment',
        entryPoints: ['main'],
        code: helper + physicalFragmentCode.replace('/*ATMOSPHERE_ARGUMENT*/', lighting.shaderArguments),
      }),
    });
    if (this._destroyed) {
      this._backend.shaderCompiler.release(fragment);
      throw new Error('Globe was destroyed during physical shader preparation.');
    }
    this._modules.push(fragment);
    const groups = this._compiler!.layouts;
    const layout = await this._backend.pipelineLayouts.getOrCreate([
      groups[0]!,
      lighting.layout,
      groups[2]!,
      groups[3]!,
    ]);
    const pipeline = await this._preparePipeline('rgba16float', fragment, vertex, layout, true);
    if (this._destroyed) {
      this._backend.pipelineCompiler.release(pipeline);
      throw new Error('Globe was destroyed during physical color preparation.');
    }
    this._physicalPipelines.set(lighting.variantKey, pipeline);
  }
}
/**
 * @private Original numeric load ordering, reused by the three stable selection queues.
 */
function _compareLoadPriority(a: Tile, b: Tile): number {
  return a.loadPriority - b.loadPriority;
}
/**
 * @private Known finite color/lighting families;used only when preparing/adopting native variants.
 */
function _temporalKey(format: SurfaceColorFormat, lighting: GlobeLightingUniforms | undefined): string {
  return format === 'physical' ? 'physical.' + lighting!.variantKey : format;
}
/**
 * @private Count actual per-tile numeric allocations; source edge/index storage belongs to the shared surface owner.
 */
function _terrainArrayBytes(mesh: TerrainMeshSource): number {
  return (
    mesh.vertices.byteLength +
    mesh.heights.byteLength +
    (mesh.webMercatorT?.byteLength ?? 0) +
    (mesh.normals?.byteLength ?? 0)
  );
}
/**
 * @private Resource fill outputs own eight distinct transferred buffers; views may be shorter than their backing allocations.
 */
function _fillArrayBytes(mesh: TerrainMeshData): number {
  const edges = mesh.edges;
  return (
    (mesh.normals?.buffer.byteLength ?? 0) +
    mesh.vertices.buffer.byteLength +
    mesh.heights.buffer.byteLength +
    (mesh.webMercatorT?.buffer.byteLength ?? 0) +
    mesh.indices.buffer.byteLength +
    edges.west.buffer.byteLength +
    edges.south.buffer.byteLength +
    edges.east.buffer.byteLength +
    edges.north.buffer.byteLength
  );
}
