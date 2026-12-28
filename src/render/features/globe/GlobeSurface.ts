import { prepareTerrainNormalVertex } from '../../gpu/shaderLibrary/prepareTerrainNormalVertex.js';
import { resolveTerrainCachePolicyDefinition } from '../../../shared/terrain/TerrainRgb.js';
import type { TerrainRgbMesh } from '../../../shared/terrain/TerrainRgb.js';
import { resolveQuantizedMeshCachePolicyDefinition } from '../../../shared/terrain/QuantizedMesh.js';
import type { QuantizedMeshResult } from '../../../shared/terrain/QuantizedMesh.js';
import { createUpsampledTerrainMesh } from '../../../shared/terrain/createUpsampledTerrainMesh.js';
import { TerrainNormalSeams } from './TerrainNormalSeams.js';
import { TerrainRgbSourceLoader } from '../../resources/TerrainRgbSourceLoader.js';
import { QuantizedMeshSourceLoader } from '../../resources/QuantizedMeshSourceLoader.js';
import type { CachePolicyConsumer, SceneResourceCache } from '../../resources/SceneResourceCache.js';
import { BoundingSphere, Cartesian3, Cartographic, Ellipsoid, IntersectionTests, Matrix4, Ray } from '@cesium/core';
import type {
  GlobeConfiguration,
  GlobePatch,
  GlobeSnapshot,
} from '../../../shared/protocol/GlobeProtocol.js';
import { ResourceAdmissionError } from '../../../shared/data/ResourceAdmissionError.js';
import { ResourceRequestError } from '../../../shared/data/ResourceRequest.js';
import { GeographicTilingScheme } from '../../../shared/tiling/GeographicTilingScheme.js';
import { createTerrainGridIndices } from '../../../shared/tiling/createTerrainGridIndices.js';
import { createTerrainWireframeIndices } from '../../../shared/tiling/createTerrainWireframeIndices.js';
import { createTerrainGridEdges } from '../../../shared/terrain/createTerrainGridEdges.js';
import { intersectTerrainMesh } from '../../../shared/terrain/intersectTerrainMesh.js';
import type {
  TerrainIndexArray,
  TerrainMeshData,
  TerrainMeshEdges,
  TerrainMeshSource,
} from '../../../shared/terrain/TerrainMeshData.js';
import { BareTerrainHeightfield } from '../terrain/BareTerrainHeightfield.js';
import { TerrainHeightfieldPool } from '../terrain/TerrainHeightfieldPool.js';
import { TerrainImageryAtlas } from '../terrain/TerrainImageryAtlas.js';
import { TerrainModificationMap } from '../terrain/TerrainModificationMap.js';
import { TerrainNanitePipeline } from '../terrain/TerrainNanitePipeline.js';
import { TerrainTinClusterPool } from '../terrain/TerrainTinClusterPool.js';
import { TerrainTinNanitePipeline } from '../terrain/TerrainTinNanitePipeline.js';
import {
  DEFAULT_TERRAIN_NANITE_CONFIGURATION,
  readTerrainNaniteOptions,
} from '../../../shared/terrain/TerrainNaniteContract.js';
import {
  DEFAULT_TERRAIN_MODIFICATIONS_CONFIGURATION,
  DEFAULT_TERRAIN_UNDERWATER_CONFIGURATION,
  applyVerticalExaggeration,
  computeEffectiveTileHeightBounds,
  prepareTerrainSurfaceModifiers,
  readTerrainModificationsOptions,
  readTerrainUnderwaterOptions,
  rectangleIntersectsAnyModification,
  rectangleIntersectsHeightModification,
  type PreparedTerrainSurfaceModifiers,
} from '../../../shared/terrain/TerrainSurfaceModifiers.js';
import { TerrainFill } from './TerrainFill.js';
import type { TerrainFillNeighbor, TerrainFillPreparer } from './TerrainFill.js';
import { TerrainFillPropagation } from './TerrainFillPropagation.js';
import { TerrainHeightQuery } from './TerrainHeightQuery.js';
import { TileSurfacePublication } from './TileSurfacePublication.js';
import type { WebGPUBackend, TerrainSurfaceWork } from '../../gpu/WebGPUBackend.js';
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
import { QuadtreeTile, TileLoadState, TileSelection } from './QuadtreeTile.js';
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
import wireframeVertexCode from './shaders/ellipsoidWireframeVertex.wgsl';
import wireframeFragmentCode from './shaders/ellipsoidWireframeFragment.wgsl';
import wireframePhysicalFragmentCode from './shaders/ellipsoidWireframePhysicalFragment.wgsl';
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
  private _maximumTerrainLevel: number;
  private readonly _rgbSource: TerrainRgbSourceLoader | undefined;
  private readonly _quantizedSource: QuantizedMeshSourceLoader | undefined;
  private readonly _resourceCache: SceneResourceCache | undefined;
  private _terrainCachePolicyId: string | undefined;
  private get _hasDemSource(): boolean {
    return this._rgbSource !== undefined || this._quantizedSource !== undefined;
  }
  /** True when a real DEM source is configured with vertex normals enabled (`normalMode !== 'none'`). */
  get usesTerrainNormals(): boolean {
    return this._hasDemSource && this._configuration.terrain?.normalMode !== 'none';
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
  private _indexFormat: GPUIndexFormat = 'uint16';
  private _terrainIndices: TerrainIndexArray | undefined;
  private _terrainEdges: TerrainMeshEdges | undefined;
  private _wireframeIndices: GPUBuffer | undefined;
  private _wireframeIndexCount = 0;
  private _wireframeVertexModule: ShaderModuleHandle | undefined;
  private _wireframeFragmentModule: ShaderModuleHandle | undefined;
  private readonly _wireframePhysicalModules = new Map<string, ShaderModuleHandle>();
  private readonly _wireframePipelines = new Map<string, PipelineHandle<GPURenderPipeline>>();
  private readonly _wireframePreparing = new Map<string, Promise<void>>();
  private readonly _wireframeTemporalPrograms = new Map<string, TemporalSurfacePipeline>();
  private readonly _wireframeTemporalPreparing = new Map<string, Promise<TemporalSurfacePipeline>>();
  private _bareHeightfield: BareTerrainHeightfield | undefined;
  private _terrainModMap: TerrainModificationMap | undefined;
  private _preparedModifiers: PreparedTerrainSurfaceModifiers;
  private _terrainTinImageryAtlas: TerrainImageryAtlas | undefined;
  private _terrainHeightImageryAtlas: TerrainImageryAtlas | undefined;
  private _terrainNanitePool: TerrainHeightfieldPool | undefined;
  private _terrainNanitePipeline: TerrainNanitePipeline | undefined;
  private _terrainTinPool: TerrainTinClusterPool | undefined;
  private _terrainTinPipeline: TerrainTinNanitePipeline | undefined;
  private _terrainNanitePreparing: Promise<void> | undefined;
  private readonly _terrainNaniteSeedSlots: number[] = [];
  private readonly _terrainTinCandidateClusters: number[] = [];
  private readonly _terrainSurfaceWork: TerrainSurfaceWork;
  private _retainedTerrainBytes = 0;
  private _retainedFillBytes = 0;
  private readonly _contents = new Set<EllipsoidSurfaceTile>();
  private readonly _commands: IndexedDraw[] = [];
  private readonly _pickCandidates: EllipsoidSurfaceTile[] = [];
  private readonly _pickOrigin = new Cartesian3();
  private readonly _pickPointScratch = new Cartesian3();
  private readonly _pickCartoScratch = new Cartographic();
  private readonly _camCartoScratch = new Cartographic();
  private readonly _pickInterval = { start: 0, stop: 0 };
  private readonly _selector: QuadtreeSelector<EllipsoidSurfaceTile>;
  private readonly _demand: TileLoadDemand<EllipsoidSurfaceTile>;
  private readonly _heightQuery: TerrainHeightQuery<EllipsoidSurfaceTile>;
  private _heightRevision = 0;
  private readonly _fillPropagation: TerrainFillPropagation<EllipsoidSurfaceTile>;
  private readonly _fillCoverageScratch: Tile[] = [];
  private readonly _fills = new Set<EllipsoidSurfaceTile>();
  private _fillCoverageRevision = -1;
  private _fillGraphDirty = true;
  private _fillTraversalActive = false;
  private _fillAdvanceNeeded = false;
  private _deferredFillRetirements = false;
  private _residentFills = 0;
  private _activeFills = 0;
  private _renderedFills = 0;
  private _imagery: ImageryLayerCollection | undefined;
  private _renderedSurfaceTiles = 0;
  private _opaqueDepthRevision = 0;
  private _lastSubmittedTileSigA = 0;
  private _lastSubmittedTileSigB = 0;
  private _lastSubmittedTileCount = -1;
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
    pixelRatio: number,
    resourceCache?: SceneResourceCache
  ) {
    this._backend = backend;
    this._resources = resources;
    this._configuration = configuration;
    this._pixelRatio = pixelRatio;
    this._resourceCache = resourceCache;
    this._selectionReady = !configuration.show;
    this.tilingScheme = new GeographicTilingScheme({ ellipsoid: new Ellipsoid(...configuration.radii) });
    this._preparedModifiers = prepareTerrainSurfaceModifiers({
      ellipsoid: this.tilingScheme.ellipsoid,
      verticalExaggeration: configuration.verticalExaggeration,
      verticalExaggerationRelativeHeight: configuration.verticalExaggerationRelativeHeight,
      modifications: configuration.modifications,
      underwater: configuration.underwater,
    });
    this._rgbSource =
      configuration.terrain?.kind === 'terrainRgb'
        ? new TerrainRgbSourceLoader(resources, configuration.terrain)
        : undefined;
    this._quantizedSource =
      configuration.terrain?.kind === 'quantizedMesh'
        ? new QuantizedMeshSourceLoader(resources, configuration.terrain, this.tilingScheme)
        : undefined;
    this._maximumTerrainLevel =
      configuration.terrain === undefined
        ? 30
        : configuration.terrain.kind === 'terrainRgb'
          ? Math.min(30, configuration.terrain.maximumLevel + 2)
          : Math.min(28, configuration.terrain.maximumLevel ?? 20);
    this._normalSeams = this.usesTerrainNormals ? new TerrainNormalSeams(backend) : undefined;
    this._maximumTerrainLoads = Math.min(
      resources.maximumNativeRequests,
      this._hasDemSource ? 12 : Infinity
    );
    this._physicalVertexCode = this.usesTerrainNormals
      ? prepareTerrainNormalVertex(physicalVertexCode)
      : physicalVertexCode;
    this._physicalBuffers = this.usesTerrainNormals
      ? [
          { arrayStride: 20, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
          null,
          { arrayStride: 12, attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x3' }] },
        ]
      : [{ arrayStride: 20, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }];
    this._view = new GlobeView(this.tilingScheme.ellipsoid);
    this._selector = new QuadtreeSelector(this, {
      maximumScreenSpaceError: configuration.maximumScreenSpaceError,
      loadingDescendantLimit: configuration.loadingDescendantLimit,
      preloadAncestors: configuration.preloadAncestors,
      preloadSiblings: configuration.preloadSiblings,
    });
    this._demand = new TileLoadDemand(this._selector, this._cancelTile);
    this._demand.preserveCulledLow = configuration.preloadSiblings;
    this._heightQuery = new TerrainHeightQuery(this._selector.roots, this.tilingScheme.ellipsoid);
    this._fillPropagation = new TerrainFillPropagation(this._selector.roots, this);
    this._queues = [this._selector.high, this._selector.medium, this._selector.low];
    this._terrainSurfaceWork = {
      get active(): boolean {
        return false;
      },
      get wantsHzb(): boolean {
        return false;
      },
      get wantsPostPass(): boolean {
        return false;
      },
      encodeCompute: (encoder, hzb) => {
        this._terrainModMap?.encodeUpdates(encoder);
        this._terrainTinImageryAtlas?.encodeUpdates(encoder);
        this._terrainHeightImageryAtlas?.encodeUpdates(encoder);
        if (this._terrainNanitePipeline?.active) {
          this._terrainNanitePipeline.encodeCompute(encoder, hzb);
        }
        if (this._terrainTinPipeline?.active) {
          this._terrainTinPipeline.encodeCompute(encoder, hzb);
        }
      },
      encodePostCompute: (encoder, currentHzbView) => {
        if (this._terrainNanitePipeline?.active && this._terrainNanitePipeline.wantsPostPass) {
          this._terrainNanitePipeline.encodePostCompute(encoder, currentHzbView);
        }
        if (this._terrainTinPipeline?.active && this._terrainTinPipeline.wantsPostPass) {
          this._terrainTinPipeline.encodePostCompute(encoder, currentHzbView);
        }
      },
      encodeSurface: (pass, colorFormat, temporal, phase) => {
        if (this._terrainNanitePipeline?.active) {
          this._terrainNanitePipeline.encodeSurface(pass, colorFormat, temporal, phase);
        }
        if (this._terrainTinPipeline?.active) {
          this._terrainTinPipeline.encodeSurface(pass, colorFormat, temporal, phase);
        }
      },
      settle: (submitted) => {
        this._terrainModMap?.settle(submitted);
        this._terrainTinImageryAtlas?.settle(submitted);
        this._terrainHeightImageryAtlas?.settle(submitted);
        this._terrainNanitePipeline?.settle(submitted);
        this._terrainTinPipeline?.settle(submitted);
      },
    };
    Object.defineProperty(this._terrainSurfaceWork, 'active', {
      get: () =>
        this.naniteEnabled &&
        (Boolean(this._terrainNanitePipeline?.active) || Boolean(this._terrainTinPipeline?.active)),
    });
    Object.defineProperty(this._terrainSurfaceWork, 'wantsHzb', {
      get: () =>
        this.naniteEnabled &&
        Boolean(this._configuration.nanite?.enableHzbOcclusion) &&
        (Boolean(this._terrainNanitePipeline?.active) || Boolean(this._terrainTinPipeline?.active)),
    });
    Object.defineProperty(this._terrainSurfaceWork, 'wantsPostPass', {
      get: () =>
        this.naniteEnabled &&
        (Boolean(this._terrainNanitePipeline?.active && this._terrainNanitePipeline.wantsPostPass) ||
          Boolean(this._terrainTinPipeline?.active && this._terrainTinPipeline.wantsPostPass)),
    });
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
    pixelRatio = 1,
    resourceCache?: SceneResourceCache
  ): Promise<GlobeSurface> {
    const surface = new GlobeSurface(backend, resources, configuration, pixelRatio, resourceCache);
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
      if (this._configuration.wireframe) {
        await this.prepareWireframe(format, lighting);
      }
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
    if (this._configuration.wireframe) {
      await this.prepareWireframe(format, lighting);
    }
    if (this._terrainNanitePipeline !== undefined) {
      await this._terrainNanitePipeline.prepareVariant(
        format,
        lighting,
        this._configuration.wireframe,
        this._temporalOwners.size !== 0
      );
    }
    if (this._terrainTinPipeline !== undefined) {
      await this._terrainTinPipeline.prepareVariant(
        format,
        lighting,
        this._configuration.wireframe,
        this._temporalOwners.size !== 0
      );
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
      if (this._configuration.wireframe) {
        await this.prepareWireframe(
          target?.format ?? this._colorFormat,
          target ? target.lighting : this._lighting
        );
      }
      if (this._terrainNanitePipeline !== undefined) {
        await this._terrainNanitePipeline.prepareVariant(
          target?.format ?? this._colorFormat,
          target ? target.lighting : this._lighting,
          this._configuration.wireframe,
          true
        );
      }
      if (this._terrainTinPipeline !== undefined) {
        await this._terrainTinPipeline.prepareVariant(
          target?.format ?? this._colorFormat,
          target ? target.lighting : this._lighting,
          this._configuration.wireframe,
          true
        );
      }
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
  /** True when GPU-driven Terrain Nanite (Route B Native TIN or Route C Heightfield) is enabled. */
  get naniteEnabled(): boolean {
    return this._configuration.nanite?.enabled === true;
  }
  private _wantsNativeTinNanite(): boolean {
    const cfg = this._configuration.nanite;
    return (
      cfg !== undefined &&
      cfg.enabled &&
      this._quantizedSource !== undefined &&
      (cfg.tinMode === 'auto' || cfg.tinMode === 'nativeTin')
    );
  }
  private _wantsHeightfieldNanite(): boolean {
    const cfg = this._configuration.nanite;
    if (cfg === undefined || !cfg.enabled) {
      return false;
    }
    if (this._quantizedSource !== undefined) {
      // Hybrid auto-routing: Quantized-Mesh tiles intersecting height edits use Route C GPU subdivision.
      return cfg.tinMode === 'heightfield' || (cfg.tinMode === 'auto' && this._preparedModifiers.hasAnyHeightModification);
    }
    return this._rgbSource !== undefined;
  }
  /**
   * Lazily allocate the active Terrain Nanite GPU pool & pipeline (Route B Native Irregular TIN for Quantized-Mesh
   * or Route C Heightfield Subdivision for Terrain-RGB / explicit heightfield mode), backfilling resident tiles
   * from retained CPU geometry with zero HTTP re-downloads.
   */
  async prepareNanite(): Promise<void> {
    if (this._destroyed) {
      return;
    }
    const cfg = this._configuration.nanite;
    if (cfg === undefined || !cfg.enabled) {
      this._backend.clearTerrainWork(this._terrainSurfaceWork);
      return;
    }
    if (this._terrainNanitePreparing !== undefined) {
      await this._terrainNanitePreparing;
      if (this._destroyed || !this.naniteEnabled) {
        return;
      }
    }
    const work = this._prepareNaniteInternal(cfg.patchGridSize);
    this._terrainNanitePreparing = work;
    try {
      await work;
    } finally {
      if (this._terrainNanitePreparing === work) {
        this._terrainNanitePreparing = undefined;
      }
    }
  }
  private async _prepareNaniteInternal(patchGridSize: 9 | 17): Promise<void> {
    const wantTin = this._wantsNativeTinNanite();
    const wantHeight = this._wantsHeightfieldNanite();
    if ((wantTin || wantHeight) && this._terrainModMap === undefined) {
      const modMap = await TerrainModificationMap.create(this._backend, this.ellipsoid);
      if (this._destroyed) {
        modMap.destroy();
        throw new Error('Globe was destroyed during TerrainModificationMap preparation.');
      }
      modMap.applyModifiers(this._preparedModifiers, this._preparedModifiers.pages.length > 0, 0);
      this._terrainModMap = modMap;
    }

    if (wantTin) {
      if (this._terrainTinImageryAtlas === undefined) {
        const atlas = await TerrainImageryAtlas.create(this._backend, 512);
        if (this._destroyed) {
          atlas.destroy();
          throw new Error('Globe was destroyed during Route B TerrainImageryAtlas preparation.');
        }
        this._terrainTinImageryAtlas = atlas;
      }
      if (this._terrainTinPool === undefined) {
        const pool = new TerrainTinClusterPool(this._backend, this.ellipsoid);
        this._terrainTinPool = pool;
        for (const data of this._contents) {
          const src = data.terrainSource?.mesh;
          if (src !== undefined && 'indices' in src && 'surfaceVertexCount' in src) {
            const tile = data.tile;
            pool.ingestTile(
              `${tile.level}/${tile.x}/${tile.y}`,
              tile.level,
              src as TerrainMeshData,
              tile.rectangle,
              data.rawSkirtHeight
            );
          }
        }
      }
      if (this._terrainTinPipeline === undefined) {
        const pipeline = await TerrainTinNanitePipeline.create(
          this._backend,
          this._terrainTinPool,
          this.ellipsoid,
          this._colorFormat,
          this._lighting,
          this._configuration.wireframe,
          this._temporal !== undefined,
          this._terrainTinImageryAtlas,
          this._terrainModMap
        );
        if (this._destroyed) {
          pipeline.destroy();
          throw new Error('Globe was destroyed during Route B TIN Nanite preparation.');
        }
        this._terrainTinPipeline = pipeline;
      } else {
        await this._terrainTinPipeline.prepareVariant(
          this._colorFormat,
          this._lighting,
          this._configuration.wireframe,
          this._temporal !== undefined
        );
      }
    }

    if (wantHeight) {
      if (this._terrainHeightImageryAtlas === undefined) {
        const atlas = await TerrainImageryAtlas.create(this._backend, 512);
        if (this._destroyed) {
          atlas.destroy();
          throw new Error('Globe was destroyed during Route C TerrainImageryAtlas preparation.');
        }
        this._terrainHeightImageryAtlas = atlas;
      }
      if (this._terrainNanitePool === undefined) {
        const pool = new TerrainHeightfieldPool(this._backend, this.ellipsoid);
        this._terrainNanitePool = pool;
        for (const data of this._contents) {
          const grid = data.terrainSource?.mesh.heightGrid;
          if (grid !== undefined) {
            const tile = data.tile;
            pool.ingestTile(
              `${tile.level}/${tile.x}/${tile.y}`,
              tile.level,
              tile.rectangle,
              data.geometricError,
              grid
            );
          }
        }
      }
      if (
        this._terrainNanitePipeline !== undefined &&
        this._terrainNanitePipeline.patchGridSize !== patchGridSize
      ) {
        const previous = this._terrainNanitePipeline;
        this._terrainNanitePipeline = undefined;
        previous.destroy();
      }
      if (this._terrainNanitePipeline === undefined) {
        const pipeline = await TerrainNanitePipeline.create(
          this._backend,
          this._terrainNanitePool,
          this.ellipsoid,
          patchGridSize,
          this._colorFormat,
          this._lighting,
          this._configuration.wireframe,
          this._temporal !== undefined,
          this._terrainHeightImageryAtlas,
          this._terrainModMap
        );
        if (this._destroyed) {
          pipeline.destroy();
          throw new Error('Globe was destroyed during Route C Heightfield Nanite preparation.');
        }
        this._terrainNanitePipeline = pipeline;
      } else {
        await this._terrainNanitePipeline.prepareVariant(
          this._colorFormat,
          this._lighting,
          this._configuration.wireframe,
          this._temporal !== undefined
        );
      }
    }

    if (!this._destroyed && this.naniteEnabled && (wantTin || wantHeight)) {
      this._backend.setTerrainWork(this._terrainSurfaceWork);
    }
  }
  /**
   * @param patch Admitted visibility/color/LOD/cache changes.
   * @returns No value; stable numeric draw containers and prepared SSE are updated only here. Modification: Codex, 2026-10-30; preserve the private color vector captured by each prepared uniform writer.
   */
  configure(patch: GlobePatch): void {
    if (
      patch.baseColor !== undefined ||
      (patch.show !== undefined && patch.show !== this._configuration.show) ||
      (patch.wireframe !== undefined && patch.wireframe !== this._configuration.wireframe)
    ) {
      this._baseMaterial = {};
    }
    if (patch.show !== undefined && patch.show !== this._configuration.show) {
      this._heightRevision++;
    }
    if (patch.show === true && !this._configuration.show) {
      this._selectionReady = false;
    }
    const {
      nanite: nanitePatch,
      modifications: modsPatch,
      underwater: underwaterPatch,
      ...restPatch
    } = patch;
    const mergedNanite =
      nanitePatch === undefined
        ? this._configuration.nanite
        : readTerrainNaniteOptions(
            nanitePatch,
            this._configuration.nanite ?? DEFAULT_TERRAIN_NANITE_CONFIGURATION
          );
    const mergedMods =
      modsPatch === undefined
        ? this._configuration.modifications
        : readTerrainModificationsOptions(
            modsPatch,
            this._configuration.modifications ?? DEFAULT_TERRAIN_MODIFICATIONS_CONFIGURATION
          );
    const mergedUnderwater =
      underwaterPatch === undefined
        ? this._configuration.underwater
        : readTerrainUnderwaterOptions(
            underwaterPatch,
            this._configuration.underwater ?? DEFAULT_TERRAIN_UNDERWATER_CONFIGURATION
          );
    const modifiersChanged =
      patch.verticalExaggeration !== undefined ||
      patch.verticalExaggerationRelativeHeight !== undefined ||
      modsPatch !== undefined ||
      underwaterPatch !== undefined;
    const editsChanged = modsPatch !== undefined;
    this._configuration = {
      ...this._configuration,
      ...restPatch,
      ...(mergedNanite === undefined ? {} : { nanite: mergedNanite }),
      ...(mergedMods === undefined ? {} : { modifications: mergedMods }),
      ...(mergedUnderwater === undefined ? {} : { underwater: mergedUnderwater }),
    };
    if (modifiersChanged) {
      this._preparedModifiers = prepareTerrainSurfaceModifiers({
        ellipsoid: this.ellipsoid,
        verticalExaggeration: this._configuration.verticalExaggeration,
        verticalExaggerationRelativeHeight: this._configuration.verticalExaggerationRelativeHeight,
        modifications: this._configuration.modifications,
        underwater: this._configuration.underwater,
      });
      this._terrainModMap?.applyModifiers(this._preparedModifiers, editsChanged);
      if (editsChanged) {
        this._bareHeightfield?.invalidateForModificationChange();
      }
      for (const data of this._contents) {
        this._refreshTileBounds(data);
      }
      this._baseMaterial = {};
      this._opaqueDepthRevision++;
      this._heightRevision++;
    }
    if (patch.nanite !== undefined && mergedNanite !== undefined && !mergedNanite.enabled) {
      this._terrainNaniteSeedSlots.length = 0;
      this._terrainTinCandidateClusters.length = 0;
      this._backend.clearTerrainWork(this._terrainSurfaceWork);
    }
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
    if (patch.preloadAncestors !== undefined) {
      this._selector.setPreloadAncestors(patch.preloadAncestors);
    }
    if (patch.preloadSiblings !== undefined) {
      this._selector.setPreloadSiblings(patch.preloadSiblings);
      this._demand.preserveCulledLow = patch.preloadSiblings;
    }
    if (patch.loadingDescendantLimit !== undefined) {
      this._selector.setLoadingDescendantLimit(patch.loadingDescendantLimit);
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

  /** Monotonic revision tracking changes to the actual submitted terrain/fill tile set for scene HZB invalidation. */
  get opaqueDepthRevision(): number {
    return this._opaqueDepthRevision;
  }
  /** Surface visibility is consumed separately from cached-height availability, preserving the original Globe contract. */
  get show(): boolean {
    return this._configuration.show;
  }
  /** Exact configured surface ellipsoid for Scene ground-height conversion. */
  get ellipsoid(): Ellipsoid {
    return this.tilingScheme.ellipsoid;
  }
  /** Layer A real-time bare-terrain GPU heightfield (global fixed lon/lat base map + resident grids); active for DEM sources. */
  get bareTerrainHeightfield(): BareTerrainHeightfield | undefined {
    return this._bareHeightfield;
  }
  /** Shared multi-scale ROI bidirectional terrain modification map (operator/control/bounds GPU pyramid). */
  get terrainModificationMap(): TerrainModificationMap | undefined {
    return this._terrainModMap;
  }
  /**
   * @internal
   * @param position Prepared geographic point.
   * @returns Effective height (modified + exaggerated) from the deepest cached mesh, or undefined on miss/cutout.
   */
  getHeight(position: Readonly<Cartographic>): number | undefined {
    return this._heightQuery.getHeight(position, this._preparedModifiers);
  }
  /**
   * @internal
   * @param position Geodetic position of the camera.
   * @returns Effective terrain collision height in metres (including negative bathymetry), or undefined inside a clip cutout.
   */
  getCameraCollisionHeight(position: Readonly<Cartographic>): number | undefined {
    if (!this._hasDemSource) {
      if (this._preparedModifiers.hasAnyClip) {
        const res = this._heightQuery.getHeight(position, this._preparedModifiers);
        return res;
      }
      return 0;
    }
    return this.getHeight(position);
  }
  /**
   * Query actual currently drawn CPU geometry, preserving native sphere ordering and backface semantics.
   * Under active vertical exaggeration or terrain modifications/clipping, marches along candidate tile
   * intervals using the CPU-isomorphic height field so oblique rays pass through clip cutouts cleanly.
   * @internal
   */
  pick(ray: Ray, result?: Cartesian3, cullBackFaces = true): Cartesian3 | undefined {
    if (this._destroyed || !this._configuration.show) {
      return undefined;
    }
    const mods = this._preparedModifiers;
    const useModifiedPick =
      Math.abs(mods.verticalExaggeration - 1) > 1e-5 ||
      mods.hasAnyHeightModification ||
      mods.hasAnyClip;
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
    if (!useModifiedPick) {
      for (const data of candidates) {
        distance = intersectTerrainMesh(ray, data.renderedMesh!, cullBackFaces);
        if (distance !== undefined) {
          break;
        }
      }
    } else {
      for (const data of candidates) {
        const hit = IntersectionTests.raySphere(ray, data.bounds.boundingSphere, this._pickInterval);
        if (hit === undefined) {
          continue;
        }
        const tStart = Math.max(0, hit.start);
        const tStop = hit.stop;
        if (tStop <= tStart) {
          continue;
        }
        const hitDist = this._pickModifiedInterval(ray, tStart, tStop);
        if (hitDist !== undefined) {
          distance = hitDist;
          break;
        }
      }
    }
    candidates.length = 0;
    return distance === undefined ? undefined : Ray.getPoint(ray, distance, result);
  }
  snapshot(): GlobeSnapshot {
    const enabled = this.naniteEnabled;
    const useTin = this._wantsNativeTinNanite();
    const useHeight = this._wantsHeightfieldNanite();
    const tinStats = useTin && this._terrainTinPipeline !== undefined ? this._terrainTinPipeline.getStatistics(enabled) : undefined;
    const heightStats =
      useHeight && this._terrainNanitePipeline !== undefined ? this._terrainNanitePipeline.getStatistics(enabled) : undefined;
    const naniteStats =
      tinStats !== undefined && heightStats !== undefined && heightStats.activeSeedTiles > 0
        ? {
            enabled,
            mode: 'hybrid' as const,
            residentAtlasTiles: heightStats.residentAtlasTiles + tinStats.residentAtlasTiles,
            atlasCapacity: heightStats.atlasCapacity + tinStats.atlasCapacity,
            atlasTextureSize: heightStats.atlasTextureSize,
            atlasGpuBytes: heightStats.atlasGpuBytes,
            tinClusterCount: tinStats.tinClusterCount,
            tinBankGpuBytes: tinStats.tinBankGpuBytes,
            activeSeedTiles: tinStats.activeSeedTiles + heightStats.activeSeedTiles,
            visibleClusters: tinStats.visibleClusters + heightStats.visibleClusters,
            culledFrustumClusters: tinStats.culledFrustumClusters + heightStats.culledFrustumClusters,
            culledHorizonClusters: tinStats.culledHorizonClusters + heightStats.culledHorizonClusters,
            culledBackfaceClusters: tinStats.culledBackfaceClusters + heightStats.culledBackfaceClusters,
            culledOcclusionClusters: tinStats.culledOcclusionClusters + heightStats.culledOcclusionClusters,
            recoveredOcclusionClusters:
              tinStats.recoveredOcclusionClusters + heightStats.recoveredOcclusionClusters,
            renderedTriangles: tinStats.renderedTriangles + heightStats.renderedTriangles,
            maxDepthUsed: Math.max(tinStats.maxDepthUsed, heightStats.maxDepthUsed),
          }
        : tinStats !== undefined
          ? tinStats
          : heightStats !== undefined
            ? heightStats
            : this._configuration.nanite !== undefined
              ? {
                  enabled,
                  mode: 'off' as const,
                  residentAtlasTiles:
                    this._terrainNanitePool?.residentCount ?? this._terrainTinPool?.residentTileCount ?? 0,
                  atlasCapacity: this._terrainNanitePool?.maxSlots ?? this._terrainTinPool?.maxTiles ?? 256,
                  atlasTextureSize: this._terrainNanitePool?.atlasTextureSize ?? 0,
                  atlasGpuBytes: this._terrainNanitePool?.gpuBytes ?? 0,
                  tinClusterCount: this._terrainTinPool?.residentClusterCount ?? 0,
                  tinBankGpuBytes: this._terrainTinPool?.gpuBytes ?? 0,
                  activeSeedTiles: 0,
                  visibleClusters: 0,
                  culledFrustumClusters: 0,
                  culledHorizonClusters: 0,
                  culledBackfaceClusters: 0,
                  culledOcclusionClusters: 0,
                  recoveredOcclusionClusters: 0,
                  renderedTriangles: 0,
                  maxDepthUsed: 0,
                }
              : undefined;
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
      ...(naniteStats === undefined ? {} : { naniteStats }),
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
      this._terrainNaniteSeedSlots.length = 0;
      this._terrainTinCandidateClusters.length = 0;
      if (this._configuration.nanite !== undefined) {
        this._terrainNanitePipeline?.updateFrame({
          view,
          camera,
          cullingVolume: this._view.cullingVolume,
          pixelRatio: this._pixelRatio,
          seedSlots: this._terrainNaniteSeedSlots,
          configuration: this._configuration.nanite,
          baseColor: this._configuration.baseColor,
          wireframe: this._configuration.wireframe,
          colorFormat: this._colorFormat,
          lighting: this._lighting,
          temporal: this._temporal,
        });
        this._terrainTinPipeline?.updateFrame({
          view,
          camera,
          cullingVolume: this._view.cullingVolume,
          candidateClusters: this._terrainTinCandidateClusters,
          activeTileCount: 0,
          configuration: this._configuration.nanite,
          baseColor: this._configuration.baseColor,
          wireframe: this._configuration.wireframe,
          colorFormat: this._colorFormat,
          lighting: this._lighting,
          temporal: this._temporal,
        });
      }
      if (this._lastSubmittedTileCount !== 0) {
        this._lastSubmittedTileCount = 0;
        this._lastSubmittedTileSigA = 0;
        this._lastSubmittedTileSigB = 0;
        this._opaqueDepthRevision++;
      }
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
    const wireframeActive = this._configuration.wireframe && this._wireframeIndices !== undefined;
    const wireframeKey = wireframeActive ? _wireframeKey(this._colorFormat, this._lighting) : undefined;
    const wireframePipeline =
      wireframeKey === undefined ? undefined : this._wireframePipelines.get(wireframeKey)?.pipeline;
    const wireframeTemporalPipeline =
      wireframeKey === undefined || this._temporal === undefined
        ? undefined
        : this._wireframeTemporalPrograms.get(wireframeKey)?.pipeline;
    const naniteConfig = this._configuration.nanite;
    const heightPool = this._terrainNanitePool;
    const heightPipeline = this._terrainNanitePipeline;
    const heightActive =
      this._wantsHeightfieldNanite() &&
      heightPool !== undefined &&
      heightPipeline !== undefined &&
      naniteConfig !== undefined;
    const heightVariantReady =
      heightActive &&
      heightPipeline.isVariantReady(this._colorFormat, this._lighting, this._temporal !== undefined);

    const tinPool = this._terrainTinPool;
    const tinPipeline = this._terrainTinPipeline;
    const tinActive =
      this._wantsNativeTinNanite() &&
      tinPool !== undefined &&
      tinPipeline !== undefined &&
      naniteConfig !== undefined;
    const tinVariantReady =
      tinActive &&
      tinPipeline.isVariantReady(this._colorFormat, this._lighting, this._temporal !== undefined);

    this._terrainNaniteSeedSlots.length = 0;
    this._terrainTinCandidateClusters.length = 0;
    let tinActiveTiles = 0;
    let tileSigA = (tinVariantReady ? 1 : 0) | (heightVariantReady ? 2 : 0);
    let tileSigB = 2166136261 >>> 0;
    const tinAtlas = this._terrainTinImageryAtlas;
    const heightAtlas = this._terrainHeightImageryAtlas;
    if (tinAtlas !== undefined && tinVariantReady) {
      tinAtlas.beginFrame();
    }
    if (heightAtlas !== undefined && heightVariantReady) {
      heightAtlas.beginFrame();
    }
    const camCarto = this.ellipsoid.cartesianToCartographic(camera.positionWC, this._camCartoScratch);
    const camAlt = camCarto !== undefined ? camCarto.height : 0;
    this._terrainModMap?.updateCameraAltitude(camAlt);
    if (heightActive) {
      heightPool.beginFrame();
    }
    if (tinActive) {
      tinPool.beginFrame();
    }
    for (const tile of this._selector.rendered) {
      const draw = tile.data?.draw;
      if (draw === undefined) {
        continue;
      }
      const imageryCommands =
        this._imagery !== undefined ? this._imagery.prepareTile(tile.data!) : undefined;
      const hasImagery = imageryCommands !== undefined && imageryCommands.length > 0;
      const hasAnyAtlas = tinAtlas !== undefined || heightAtlas !== undefined;
      const imageryComposite =
        hasImagery && hasAnyAtlas
          ? this._imagery!.getTileComposite(tile.data!)
          : undefined;
      const canNaniteHandleImagery = !hasImagery || imageryComposite !== undefined;
      const pubKind = tile.data!.publication?.kind === 'terrain' ? 1 : 2;
      const tileKey = `${tile.level}/${tile.x}/${tile.y}`;
      const tileHash =
        (((tile.level + 1) * 73856093) ^
          ((tile.x + 1) * 19349663) ^
          ((tile.y + 1) * 83492791) ^
          (pubKind * 2654435761) ^
          (hasImagery ? 0x5a5a5a5a : 0)) >>>
        0;
      tileSigA = (tileSigA + tileHash) >>> 0;
      tileSigB = Math.imul(tileSigB ^ tileHash, 16777619) >>> 0;
      if (canNaniteHandleImagery && tile.data!.publication?.kind === 'terrain') {
        // Hybrid routing: Quantized-Mesh tiles intersecting height-modifying ROI pages divert to Route C
        // GPU subdivision so sparse flat TIN triangles refine crisply along foundation pit walls & slopes.
        const preferHeightForEdit =
          heightVariantReady &&
          tinVariantReady &&
          rectangleIntersectsHeightModification(tile.rectangle, this._preparedModifiers);
        if (tinVariantReady && !preferHeightForEdit) {
          const entry = tinPool.getTile(tileKey);
          if (
            entry !== undefined &&
            this._terrainTinCandidateClusters.length + entry.clusterCount <=
              tinPipeline.maxCandidateClusters &&
            (!hasImagery || (tinAtlas !== undefined && tinAtlas.bindTileSlot(entry.tileSlot, tileKey, imageryComposite!)))
          ) {
            for (let ci = 0; ci < entry.clusterCount; ci++) {
              this._terrainTinCandidateClusters.push(entry.clusterOffset + ci);
            }
            tinActiveTiles++;
            this._renderedSurfaceTiles++;
            this._maximumRenderedLevel = Math.max(this._maximumRenderedLevel, tile.level);
            continue;
          }
        }
        if (heightVariantReady) {
          const slot = heightPool.getSlot(tileKey);
          if (
            slot >= 0 &&
            (!hasImagery || (heightAtlas !== undefined && heightAtlas.bindTileSlot(slot, tileKey, imageryComposite!)))
          ) {
            this._terrainNaniteSeedSlots.push(slot);
            this._renderedSurfaceTiles++;
            this._maximumRenderedLevel = Math.max(this._maximumRenderedLevel, tile.level);
            continue;
          }
        }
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
      if (imageryCommands !== undefined) {
        for (const command of imageryCommands) {
          this._commands.push(command);
        }
      }
      if (wireframePipeline !== undefined && (this._temporal === undefined || wireframeTemporalPipeline !== undefined)) {
        const wireframeDraw = tile.data!.publication!.getWireframeCommand(
          wireframePipeline,
          this._wireframeIndices!,
          this._wireframeIndexCount,
          this._indexFormat,
          wireframeTemporalPipeline
        );
        if (wireframeDraw !== undefined) {
          this._commands.push(wireframeDraw);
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
    if (
      this._renderedSurfaceTiles !== this._lastSubmittedTileCount ||
      tileSigA !== this._lastSubmittedTileSigA ||
      tileSigB !== this._lastSubmittedTileSigB
    ) {
      this._lastSubmittedTileCount = this._renderedSurfaceTiles;
      this._lastSubmittedTileSigA = tileSigA;
      this._lastSubmittedTileSigB = tileSigB;
      this._opaqueDepthRevision++;
    }
    if (tinAtlas !== undefined && tinVariantReady) {
      tinAtlas.endFramePreparation();
    }
    if (heightAtlas !== undefined && heightVariantReady) {
      heightAtlas.endFramePreparation();
    }
    const tinHasImagery = tinAtlas?.hasActiveImagery === true;
    const heightHasImagery = heightAtlas?.hasActiveImagery === true;
    const { shrinkMeters, disableHorizon } = this._computeHorizonPolicy(camAlt);
    if (heightPipeline !== undefined && naniteConfig !== undefined) {
      heightPipeline.updateFrame({
        view,
        camera,
        cullingVolume: this._view.cullingVolume,
        pixelRatio: this._pixelRatio,
        seedSlots: heightActive ? this._terrainNaniteSeedSlots : [],
        configuration: naniteConfig,
        baseColor: this._configuration.baseColor,
        wireframe: this._configuration.wireframe,
        colorFormat: this._colorFormat,
        lighting: this._lighting,
        temporal: this._temporal,
        hasImagery: heightHasImagery,
        horizonShrinkMeters: shrinkMeters,
        disableHorizonCulling: disableHorizon,
      });
    }
    if (tinPipeline !== undefined && naniteConfig !== undefined) {
      tinPipeline.updateFrame({
        view,
        camera,
        cullingVolume: this._view.cullingVolume,
        candidateClusters: tinActive ? this._terrainTinCandidateClusters : [],
        activeTileCount: tinActive ? tinActiveTiles : 0,
        configuration: naniteConfig,
        baseColor: this._configuration.baseColor,
        wireframe: this._configuration.wireframe,
        colorFormat: this._colorFormat,
        lighting: this._lighting,
        temporal: this._temporal,
        hasImagery: tinHasImagery,
        horizonShrinkMeters: shrinkMeters,
        disableHorizonCulling: disableHorizon,
      });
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
    for (let q = 0; q < this._queues.length; q++) {
      const queue = this._queues[q]!;
      // High/medium queues prioritize closest target tiles; low queue (ancestor/sibling preloads)
      // prioritizes finest nearby ancestors/siblings first so pan margins warm up immediately.
      queue.sort(q === 2 ? _compareLowPriority : _compareLoadPriority);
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
    this._bareHeightfield?.flushPendingUpdates();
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
    if (this._view.cullingVolume.computeVisibility(data.bounds.boundingVolume) === -1) {
      return false;
    }
    const mods = this._preparedModifiers;
    // Bypass static h=0/E=1 horizon culling when bathymetry/negative heights, exaggeration, or modifications are active.
    const bypassHorizon =
      mods.underwater.enabled ||
      mods.hasAnyClip ||
      Math.abs(mods.verticalExaggeration - 1) > 1e-5 ||
      data.rawMinimumHeight < 0 ||
      rectangleIntersectsAnyModification(tile.rectangle, mods);
    return bypassHorizon || this._view.horizonVisible(data.horizonPoint);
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
    if (this._quantizedSource !== undefined) {
      return this._quantizedSource.canRefineTile({
        level: tile.level,
        x: tile.x,
        y: tile.y,
        isDone: tile.state === TileLoadState.DONE,
        isFailed: tile.state === TileLoadState.FAILED,
        upsampledFromParent: tile.upsampledFromParent,
      });
    }
    if (tile.level >= this._maximumTerrainLevel) {
      return false;
    }
    if (this._rgbSource === undefined) {
      return tile.state === TileLoadState.DONE;
    }
    if (tile.state === TileLoadState.DONE) {
      return true;
    }
    // Keep level-0 roots as guaranteed fallback coverage, and never refine past FAILED tiles.
    // For deterministic DEM pyramids (Terrain-RGB), allow refining through unloaded START and
    // coarsening LOADING tiles inside source bounds so camera jumps target the view SSE level
    // directly and zoom-out coarsening keeps rendered high-res descendants visible until ready.
    if (tile.level === 0 || tile.state === TileLoadState.FAILED) {
      return false;
    }
    const terrain = this._configuration.terrain;
    const bounds = terrain !== undefined && 'bounds' in terrain ? terrain.bounds : undefined;
    if (bounds === undefined) {
      return true;
    }
    const degToRad = Math.PI / 180;
    const rect = tile.rectangle;
    return (
      rect.east >= bounds[0] * degToRad &&
      rect.west <= bounds[2] * degToRad &&
      rect.north >= bounds[1] * degToRad &&
      rect.south <= bounds[3] * degToRad
    );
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
    const key = `${data.tile.level}/${data.tile.x}/${data.tile.y}`;
    this._bareHeightfield?.retireTile(key);
    this._terrainNanitePool?.retireTile(key);
    this._terrainTinPool?.retireTile(key);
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
    const cacheConsumer: CachePolicyConsumer | undefined = this._rgbSource ?? this._quantizedSource;
    if (this._terrainCachePolicyId !== undefined && cacheConsumer !== undefined) {
      this._resourceCache?.detach(this._terrainCachePolicyId, cacheConsumer);
      this._terrainCachePolicyId = undefined;
    }
    this._bareHeightfield?.destroy();
    this._bareHeightfield = undefined;
    this._backend.clearTerrainWork(this._terrainSurfaceWork);
    if (this._terrainNanitePipeline !== undefined) {
      this._terrainNanitePipeline.destroy();
      this._terrainNanitePipeline = undefined;
    }
    this._terrainNanitePool?.destroy();
    this._terrainNanitePool = undefined;
    if (this._terrainTinPipeline !== undefined) {
      this._terrainTinPipeline.destroy();
      this._terrainTinPipeline = undefined;
    }
    this._terrainTinPool?.destroy();
    this._terrainTinPool = undefined;
    this._terrainTinImageryAtlas?.destroy();
    this._terrainTinImageryAtlas = undefined;
    this._terrainHeightImageryAtlas?.destroy();
    this._terrainHeightImageryAtlas = undefined;
    this._terrainModMap?.destroy();
    this._terrainModMap = undefined;
    this._terrainNanitePreparing = undefined;
    this._terrainNaniteSeedSlots.length = 0;
    this._terrainTinCandidateClusters.length = 0;
    this._rgbSource?.destroy();
    this._quantizedSource?.destroy();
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
    if (this._wireframeIndices !== undefined) {
      this._backend.releaseBufferResource(this._wireframeIndices);
      this._wireframeIndices = undefined;
    }
    for (const pipeline of this._wireframePipelines.values()) {
      this._backend.pipelineCompiler.release(pipeline);
    }
    this._wireframePipelines.clear();
    this._wireframePreparing.clear();
    for (const program of this._wireframeTemporalPrograms.values()) {
      program.destroy();
    }
    this._wireframeTemporalPrograms.clear();
    this._wireframeTemporalPreparing.clear();
    if (this._wireframeVertexModule !== undefined) {
      this._backend.shaderCompiler.release(this._wireframeVertexModule);
      this._wireframeVertexModule = undefined;
    }
    if (this._wireframeFragmentModule !== undefined) {
      this._backend.shaderCompiler.release(this._wireframeFragmentModule);
      this._wireframeFragmentModule = undefined;
    }
    for (const module of this._wireframePhysicalModules.values()) {
      this._backend.shaderCompiler.release(module);
    }
    this._wireframePhysicalModules.clear();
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
   * @private On explicit `ResourceCache.invalidate()`, reset cached terrain publications so fresh bytes reload cleanly.
   */
  private _onTerrainCacheInvalidated(): void {
    if (this._destroyed) {
      return;
    }
    this._terrainNanitePool?.clear();
    this._terrainTinPool?.clear();
    this._terrainTinImageryAtlas?.clear();
    this._terrainHeightImageryAtlas?.clear();
    for (const data of this._contents) {
      this._retireGpu(data);
      data.loadFailures = 0;
      data.retryFrame = 0;
      data.tile.upsampledFromParent = false;
      data.tile.state = TileLoadState.START;
    }
    this._fillCoverageRevision = -1;
    this._fillGraphDirty = true;
    this._fillAdvanceNeeded = true;
    this._deferredFillRetirements = false;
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
    if (this._hasDemSource) {
      let inheritedBounds = false;
      let ancestor = tile.parent;
      while (ancestor !== undefined) {
        const ancData = ancestor.data;
        if (ancData !== undefined && ancData.terrainReady) {
          if (ancData.rawMinimumHeight < data.rawMinimumHeight) {
            data.rawMinimumHeight = ancData.rawMinimumHeight - 200;
            inheritedBounds = true;
          }
          if (ancData.rawMaximumHeight > data.rawMaximumHeight) {
            data.rawMaximumHeight = ancData.rawMaximumHeight + 200;
            inheritedBounds = true;
          }
          break;
        }
        ancestor = ancestor.parent;
      }
      if (
        inheritedBounds ||
        this._preparedModifiers.underwater.enabled ||
        Math.abs(this._preparedModifiers.verticalExaggeration - 1) > 1e-5 ||
        this._preparedModifiers.hasAnyHeightModification
      ) {
        this._refreshTileBounds(data);
      }
    }
    return data;
  }

  private _refreshTileBounds(data: EllipsoidSurfaceTile): void {
    if (!this._hasDemSource) {
      return;
    }
    let rawMin = data.rawMinimumHeight;
    if (!data.terrainReady && this._preparedModifiers.underwater.enabled) {
      const terrain = this._configuration.terrain;
      const srcMin = terrain !== undefined && 'heightRange' in terrain ? terrain.heightRange[0] : -11500;
      rawMin = Math.min(rawMin, Math.max(srcMin, -11500));
    }
    const [effMin, effMax] = computeEffectiveTileHeightBounds(
      data.tile.rectangle,
      rawMin,
      data.rawMaximumHeight,
      this._preparedModifiers
    );
    const skirtScaled = data.rawSkirtHeight * Math.max(1, this._preparedModifiers.verticalExaggeration);
    data.bounds = new TileBoundingRegion({
      rectangle: data.tile.rectangle,
      ellipsoid: this.ellipsoid,
      minimumHeight: effMin - skirtScaled,
      maximumHeight: effMax,
    });
  }

  private _computeHorizonPolicy(camAlt: number): {
    readonly shrinkMeters: number;
    readonly disableHorizon: boolean;
  } {
    const mods = this._preparedModifiers;
    const seaEff = applyVerticalExaggeration(
      mods.underwater.seaLevel,
      mods.verticalExaggeration,
      mods.verticalExaggerationRelativeHeight
    );
    const deepestRaw = Math.min(
      -11500,
      Number.isFinite(mods.globalMinTargetHeight) ? mods.globalMinTargetHeight : 0
    ) - mods.globalMaxDownwardDelta;
    const deepestEff = applyVerticalExaggeration(
      deepestRaw,
      mods.verticalExaggeration,
      mods.verticalExaggerationRelativeHeight
    );
    // Shrink spherical horizon occluder to lowest effective bathymetry/excavation elevation (P0-6).
    const maxSafeShrink = this.ellipsoid.minimumRadius * 0.25;
    const shrinkMeters =
      mods.underwater.enabled || this._hasDemSource
        ? Math.min(maxSafeShrink, Math.max(0, -deepestEff))
        : 0;
    const disableHorizon =
      mods.hasAnyClip || (mods.underwater.enabled && camAlt < seaEff);
    return { shrinkMeters, disableHorizon };
  }

  private _pickModifiedInterval(ray: Ray, tStart: number, tStop: number): number | undefined {
    const steps = 48;
    const dt = (tStop - tStart) / steps;
    let prevT = tStart;
    let prevAbove: boolean | undefined;
    for (let i = 0; i <= steps; i++) {
      const t = i === steps ? tStop : tStart + i * dt;
      Ray.getPoint(ray, t, this._pickPointScratch);
      const carto = this.ellipsoid.cartesianToCartographic(this._pickPointScratch, this._pickCartoScratch);
      if (carto === undefined) {
        prevAbove = undefined;
        continue;
      }
      const surfH = this.getHeight(carto);
      if (surfH === undefined) {
        // Inside a clip cutout or unpopulated area: ray passes cleanly through to subterranean targets.
        prevAbove = undefined;
        prevT = t;
        continue;
      }
      const above = carto.height > surfH;
      if (prevAbove === true && !above) {
        let lo = prevT;
        let hi = t;
        for (let iter = 0; iter < 12; iter++) {
          const mid = 0.5 * (lo + hi);
          Ray.getPoint(ray, mid, this._pickPointScratch);
          const midCarto = this.ellipsoid.cartesianToCartographic(this._pickPointScratch, this._pickCartoScratch);
          const midSurfH = midCarto === undefined ? undefined : this.getHeight(midCarto);
          if (midCarto === undefined || midSurfH === undefined || midCarto.height > midSurfH) {
            lo = mid;
          } else {
            hi = mid;
          }
        }
        return 0.5 * (lo + hi);
      }
      prevAbove = above;
      prevT = t;
    }
    return undefined;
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
    this._deferredFillRetirements = false;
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
      const isQuantized = this._quantizedSource !== undefined;
      let mesh:
        | TerrainRgbMesh
        | QuantizedMeshResult
        | (TerrainMeshData & {
            readonly skirtHeight?: number;
            readonly horizonPoint?: readonly [number, number, number] | undefined;
          });
      let upsampled = false;
      if (isQuantized) {
        if (!this._quantizedSource!.isReady) {
          await this._quantizedSource!.initialize();
          if (!this._current(data, generation)) {
            return;
          }
          this._maximumTerrainLevel = this._quantizedSource!.maximumLevel;
        }
        if (!this._quantizedSource!.isTileAvailable(tile.level, tile.x, tile.y)) {
          upsampled = true;
          const ancestorHeightGrid = this._findNearestAncestorHeightGrid(tile);
          mesh = createUpsampledTerrainMesh({
            rectangle: tile.rectangle,
            level: tile.level,
            ellipsoid: this.ellipsoid,
            generateNormals: this.usesTerrainNormals,
            ...(ancestorHeightGrid === undefined ? {} : { ancestorHeightGrid }),
          });
        } else {
          const request = this._quantizedSource!.load(data.request, tile.loadPriority);
          data.operation = request;
          data.sourceOperation = request;
          mesh = await request.promise;
          data.sourceOperation = undefined;
        }
      } else if (this._rgbSource !== undefined) {
        const request = this._rgbSource.load(data.request, tile.loadPriority);
        data.operation = request;
        data.sourceOperation = request;
        mesh = await request.promise;
        data.sourceOperation = undefined;
      } else {
        const request = this._resources.requestEllipsoidTile(data.request, tile.loadPriority);
        data.operation = request;
        data.sourceOperation = undefined;
        const payload = await request.promise;
        mesh = {
          ...payload,
          indices: this._terrainIndices!,
          edges: this._terrainEdges!,
          surfaceVertexCount: 256,
          minimumHeight: 0,
          maximumHeight: 0,
        };
      }
      if (!this._current(data, generation)) {
        return;
      }
      tile.upsampledFromParent = upsampled;
      data.terrainReady = true;
      this._cancelFillPreparation(data);
      staged = data.terrainPreparation = this._newPublication('terrain');
      let previous: TileSurfacePublication | undefined;
      const customIndices = isQuantized ? mesh.indices : undefined;
      const customSurfaceIndexCount = isQuantized ? _countSurfaceIndices(mesh) : undefined;
      const upload = this._resources.schedulePreparation({
        execute: () => {
          if (this._current(data, generation)) {
            previous = data.publication;
            staged!.createGeometry(
              mesh.vertices,
              customIndices,
              previous,
              mesh.normals,
              customSurfaceIndexCount
            );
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
      const bindingCheck = await staged.ensureValidBindings(data.publication, this._configuration.baseColor);
      if (!bindingCheck.valid || !this._current(data, generation)) {
        return;
      }
      if (bindingCheck.rebound) {
        for (const owner of this._temporalOwners) {
          await this._preparePublicationTemporal(data, staged, owner);
          if (!this._current(data, generation)) {
            return;
          }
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
          indices: isQuantized ? mesh.indices : this._terrainIndices!,
          edges: isQuantized ? mesh.edges : this._terrainEdges!,
          surfaceVertexCount: mesh.surfaceVertexCount,
          minimumHeight: mesh.minimumHeight,
          maximumHeight: mesh.maximumHeight,
          ...(mesh.normals === undefined ? {} : { normals: mesh.normals }),
          ...('referenceHeight' in mesh && mesh.referenceHeight !== undefined
            ? { referenceHeight: mesh.referenceHeight }
            : {}),
          ...('heightGrid' in mesh && mesh.heightGrid !== undefined ? { heightGrid: mesh.heightGrid } : {}),
        },
      });
      const tileKey = `${tile.level}/${tile.x}/${tile.y}`;
      if (
        this._bareHeightfield !== undefined &&
        !upsampled &&
        'heightGrid' in mesh &&
        mesh.heightGrid !== undefined
      ) {
        this._bareHeightfield.ingestTile(tileKey, tile.level, mesh.heightGrid);
      }
      if (this._terrainNanitePool !== undefined && 'heightGrid' in mesh && mesh.heightGrid !== undefined) {
        this._terrainNanitePool.ingestTile(
          tileKey,
          tile.level,
          tile.rectangle,
          data.geometricError,
          mesh.heightGrid
        );
      }
      const skirtH = 'skirtHeight' in mesh && mesh.skirtHeight !== undefined ? mesh.skirtHeight : 0;
      data.rawMinimumHeight = mesh.minimumHeight;
      data.rawMaximumHeight = mesh.maximumHeight;
      data.rawSkirtHeight = skirtH;
      if (this._terrainTinPool !== undefined && isQuantized) {
        this._terrainTinPool.ingestTile(
          tileKey,
          tile.level,
          data.terrainSource!.mesh as TerrainMeshData,
          tile.rectangle,
          skirtH
        );
      }
      // Culling metadata adopts with this exact drawable; CPU readiness alone must not change visibility of an older fill.
      data.horizonPoint = mesh.horizonPoint === undefined ? undefined : new Cartesian3(...mesh.horizonPoint);
      if (this._hasDemSource) {
        this._refreshTileBounds(data);
      }
      data.loadFailures = 0;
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
      } else if (this._hasDemSource && !data.terrainReady) {
        // Isolate remote terrain URL / network / decode failures to this tile so the Scene render loop
        // and all other tiles continue running smoothly (ancestor or stitched TerrainFill covers this tile).
        if (_isTransientTerrainRequestError(error) && data.loadFailures < 3) {
          data.loadFailures++;
          tile.state = TileLoadState.START;
          data.retryFrame = this._view.frameNumber + 60 * 2 ** (data.loadFailures - 1);
        } else {
          tile.state = TileLoadState.FAILED;
          this._fillGraphDirty = true;
        }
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
  private _hasNearbyRealAncestor(tile: Tile): boolean {
    let ancestor = tile.parent;
    let steps = 1;
    while (ancestor !== undefined && steps <= 2) {
      if (ancestor.level >= 1 && ancestor.data?.publication?.kind === 'terrain') {
        return true;
      }
      ancestor = ancestor.parent;
      steps++;
    }
    return false;
  }
  private _findNearestAncestorHeightGrid(
    tile: Tile
  ): import('../../../shared/heightfield/HeightfieldContract.js').TerrainHeightGridData | undefined {
    let parent = tile.parent;
    while (parent !== undefined) {
      const grid = parent.data?.terrainSource?.mesh.heightGrid;
      if (grid !== undefined) {
        return grid;
      }
      parent = parent.parent;
    }
    return undefined;
  }
  private _needsTerrainFill(tile: Tile, data: EllipsoidSurfaceTile): boolean {
    if (data.terrainReady) {
      return false;
    }
    if (!this._hasDemSource) {
      return true;
    }
    if (
      tile.state === TileLoadState.FAILED ||
      (tile.lastSelectionFrame === this._view.frameNumber && tile.lastSelection === TileSelection.RENDERED)
    ) {
      return true;
    }
    // Keep nearby loaded real DEM ancestors (L-1 / L-2) rendered instead of replacing them with
    // sparse starburst TerrainFill placeholders while children download over HTTP.
    return !this._hasNearbyRealAncestor(tile);
  }
  /**
   * @private Keep propagation tied to coherent intended coverage while ordinary selection continues drawing ready ancestors.
   */
  private _updateFills(): void {
    const selector = this._selector;
    const coverage = selector.preparationCoverage;
    if (!this._fillGraphDirty && this._hasDemSource) {
      for (const tile of selector.rendered) {
        const data = tile.data;
        if (data !== undefined && !data.terrainReady && data.publication === undefined && !data.fillLoading) {
          this._fillGraphDirty = true;
          break;
        }
      }
    }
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
        } else if (this._needsTerrainFill(tile, data)) {
          missing = true;
        }
      }
      this._deferredFillRetirements = false;
      for (const data of this._fills) {
        if (data.fillDemandRevision !== this._fillCoverageRevision) {
          const renderedThisFrame =
            data.tile.lastSelectionFrame === this._view.frameNumber &&
            data.tile.lastSelection === TileSelection.RENDERED;
          if (renderedThisFrame) {
            // Keep actively drawn fill publication live for the current frame's already-collected commands.
            this._cancelFillPreparation(data);
            this._deferredFillRetirements = true;
          } else {
            this._retireFill(data, true);
          }
        }
      }
      // Let real native terrain seed a new cover first; fully unprepared children must not compete with their initial terrain requests.
      if (source && missing) {
        if (!this._hasDemSource) {
          this._fillPropagation.beginCoverage(coverage);
        } else {
          this._fillCoverageScratch.length = 0;
          for (const tile of coverage) {
            const data = tile.data!;
            if (data.terrainSource !== undefined || this._needsTerrainFill(tile, data)) {
              this._fillCoverageScratch.push(tile);
            }
          }
          this._fillPropagation.beginCoverage(this._fillCoverageScratch);
        }
        this._fillTraversalActive = true;
        this._fillAdvanceNeeded = true;
      }
    } else if (this._deferredFillRetirements) {
      let stillDeferred = false;
      for (const data of this._fills) {
        if (data.fillDemandRevision !== this._fillCoverageRevision) {
          const renderedThisFrame =
            data.tile.lastSelectionFrame === this._view.frameNumber &&
            data.tile.lastSelection === TileSelection.RENDERED;
          if (renderedThisFrame) {
            stillDeferred = true;
          } else {
            this._retireFill(data, true);
          }
        }
      }
      this._deferredFillRetirements = stillDeferred;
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
      if (!this._needsTerrainFill(tile, data)) {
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
      kind,
      this._indexFormat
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
    this._imagery?.retireTile(data);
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
      const bindingCheck = await staged.ensureValidBindings(data.publication, this._configuration.baseColor);
      if (!bindingCheck.valid || !this._currentFill(data, fill, generation, revision)) {
        return;
      }
      if (bindingCheck.rebound) {
        for (const owner of this._temporalOwners) {
          await this._preparePublicationTemporal(data, staged, owner);
          if (!this._currentFill(data, fill, generation, revision)) {
            return;
          }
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
    const gridSize =
      this._configuration.terrain?.kind === 'terrainRgb' ? this._configuration.terrain.gridSize : 16;
    const indexData = (this._terrainIndices = createTerrainGridIndices(gridSize));
    this._indexFormat = indexData instanceof Uint32Array ? 'uint32' : 'uint16';
    this._terrainEdges = createTerrainGridEdges(gridSize);
    this._indexCount = indexData.length;
    if (this._hasDemSource) {
      const modMap = await TerrainModificationMap.create(backend, this.ellipsoid);
      if (this._destroyed) {
        modMap.destroy();
        throw new Error('Globe was destroyed during TerrainModificationMap preparation.');
      }
      modMap.applyModifiers(this._preparedModifiers, this._preparedModifiers.pages.length > 0, 0);
      this._terrainModMap = modMap;

      const bareHeightfield = await BareTerrainHeightfield.create(backend, { modificationMap: modMap });
      if (this._destroyed) {
        bareHeightfield.destroy();
        throw new Error('Globe was destroyed during bare terrain heightfield preparation.');
      }
      this._bareHeightfield = bareHeightfield;
      const terrainConfig = this._configuration.terrain;
      if (this._resourceCache !== undefined && terrainConfig !== undefined) {
        const policy =
          terrainConfig.kind === 'quantizedMesh'
            ? resolveQuantizedMeshCachePolicyDefinition(terrainConfig)
            : resolveTerrainCachePolicyDefinition(terrainConfig);
        const consumer = this._rgbSource ?? this._quantizedSource;
        if (policy !== undefined && consumer !== undefined) {
          await this._resourceCache.ensurePolicy(policy);
          if (this._destroyed) {
            throw new Error('Globe was destroyed during terrain cache registration.');
          }
          const binding = this._resourceCache.attach(policy.id, consumer);
          this._terrainCachePolicyId = policy.id;
          if (this._rgbSource !== undefined) {
            this._rgbSource.bindPersistentCache(binding, () => this._onTerrainCacheInvalidated());
          } else if (this._quantizedSource !== undefined) {
            this._quantizedSource.bindPersistentCache(binding, () => this._onTerrainCacheInvalidated());
          }
        }
      }
      if (this._quantizedSource !== undefined) {
        // Kick off async layer.json loading without blocking Viewer.create().
        void this._quantizedSource.initialize().then(
          () => {
            if (!this._destroyed && this._quantizedSource !== undefined) {
              this._maximumTerrainLevel = this._quantizedSource.maximumLevel;
            }
          },
          () => {
            /* Error is surfaced on root tile load if layer.json remains unreachable. */
          }
        );
      }
    }
    // At most32KiB per page;retain tile addresses while coalescing sparse visible slots into one native upload.
    await this._resources.schedulePreparation({
      execute: () => {
        const indices = backend.createBufferResource({
          label: 'globeSurface.sharedIndices',
          size: Math.ceil(indexData.byteLength / 4) * 4,
          usage: GPUBufferUsage.INDEX,
          mappedAtCreation: true,
        });
        this._indices = indices;
        if (indexData instanceof Uint32Array) {
          new Uint32Array(indices.getMappedRange()).set(indexData);
        } else {
          new Uint16Array(indices.getMappedRange()).set(indexData);
        }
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
    if (this._configuration.wireframe) {
      await this.prepareWireframe();
    }
    if (this.naniteEnabled) {
      await this.prepareNanite();
    }
  }
  /**
   * Lazily allocate the shared deduplicated line-list index buffer and compile the wireframe overlay
   * pipeline for the specified color/lighting format (plus colorOnly TAA variant when temporal is active).
   */
  async prepareWireframe(
    format: SurfaceColorFormat = this._colorFormat,
    lighting: GlobeLightingUniforms | undefined = this._lighting
  ): Promise<void> {
    if (this._destroyed || this._terrainIndices === undefined) {
      return;
    }
    if (this._wireframeIndices === undefined) {
      const gridSize =
        this._configuration.terrain?.kind === 'terrainRgb' ? this._configuration.terrain.gridSize : 16;
      const surfaceTriIndices = (gridSize - 1) * (gridSize - 1) * 6;
      const edgeData = createTerrainWireframeIndices(this._terrainIndices, surfaceTriIndices);
      const buffer = this._backend.createBufferResource({
        label: 'globeSurface.sharedWireframeIndices',
        size: Math.max(4, Math.ceil(edgeData.byteLength / 4) * 4),
        usage: GPUBufferUsage.INDEX,
        mappedAtCreation: true,
      });
      if (edgeData instanceof Uint32Array) {
        new Uint32Array(buffer.getMappedRange()).set(edgeData);
      } else {
        new Uint16Array(buffer.getMappedRange()).set(edgeData);
      }
      buffer.unmap();
      this._wireframeIndices = buffer;
      this._wireframeIndexCount = edgeData.length;
    }
    const key = _wireframeKey(format, lighting);
    let work = this._wireframePreparing.get(key);
    if (work === undefined) {
      work = this._prepareWireframePipeline(key, format, lighting);
      this._wireframePreparing.set(key, work);
    }
    await work;
    if (format !== 'presentation' && !this._destroyed && !this._wireframePreparing.has('presentation')) {
      const fallback = this._prepareWireframePipeline('presentation', 'presentation', undefined);
      this._wireframePreparing.set('presentation', fallback);
      await fallback;
    }
    if (this._temporalOwners.size !== 0 && !this._destroyed) {
      let tWork = this._wireframeTemporalPreparing.get(key);
      if (tWork === undefined) {
        tWork = this._createWireframeTemporalProgram(key, format, lighting);
        this._wireframeTemporalPreparing.set(key, tWork);
      }
      await tWork;
    }
    if (this._terrainNanitePipeline !== undefined && !this._destroyed) {
      await this._terrainNanitePipeline.prepareVariant(
        format,
        lighting,
        true,
        this._temporalOwners.size !== 0
      );
    }
    if (this._terrainTinPipeline !== undefined && !this._destroyed) {
      await this._terrainTinPipeline.prepareVariant(
        format,
        lighting,
        true,
        this._temporalOwners.size !== 0
      );
    }
  }
  /**
   * @private Compile one line-list wireframe overlay pipeline sharing the tile's surface/lighting bind groups.
   */
  private async _prepareWireframePipeline(
    key: string,
    format: SurfaceColorFormat,
    lighting: GlobeLightingUniforms | undefined
  ): Promise<void> {
    if (this._wireframeVertexModule === undefined) {
      const vertex = await this._backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: 'ellipsoidSurface.wireframe.vertex',
          stage: 'vertex',
          entryPoints: ['main'],
          code: highLowCode + wireframeVertexCode,
        }),
      });
      if (this._destroyed) {
        this._backend.shaderCompiler.release(vertex);
        throw new Error('Globe was destroyed during wireframe shader preparation.');
      }
      this._wireframeVertexModule = vertex;
    }
    let fragment: ShaderModuleHandle;
    let layout = this._pipelineLayout!;
    if (format === 'physical') {
      const light = lighting!;
      let mod = this._wireframePhysicalModules.get(light.variantKey);
      if (mod === undefined) {
        mod = await this._backend.shaderCompiler.acquireModule({
          source: await createShaderSource({
            id: 'ellipsoidSurface.wireframe.physical.fragment.' + light.variantKey,
            stage: 'fragment',
            entryPoints: ['main'],
            code: light.shaderCode + wireframePhysicalFragmentCode,
          }),
        });
        if (this._destroyed) {
          this._backend.shaderCompiler.release(mod);
          throw new Error('Globe was destroyed during physical wireframe shader preparation.');
        }
        this._wireframePhysicalModules.set(light.variantKey, mod);
      }
      fragment = mod;
      const groups = this._compiler!.layouts;
      layout = await this._backend.pipelineLayouts.getOrCreate([
        groups[0]!,
        light.layout,
        groups[2]!,
        groups[3]!,
      ]);
    } else {
      if (this._wireframeFragmentModule === undefined) {
        const mod = await this._backend.shaderCompiler.acquireModule({
          source: await createShaderSource({
            id: 'ellipsoidSurface.wireframe.fragment',
            stage: 'fragment',
            entryPoints: ['main'],
            code: wireframeFragmentCode,
          }),
        });
        if (this._destroyed) {
          this._backend.shaderCompiler.release(mod);
          throw new Error('Globe was destroyed during wireframe fragment preparation.');
        }
        this._wireframeFragmentModule = mod;
      }
      fragment = this._wireframeFragmentModule;
    }
    const targetFormat: GPUTextureFormat =
      format === 'presentation' ? this._backend.format : 'rgba16float';
    const pipeline = await this._backend.pipelineCompiler.acquireRender({
      layout,
      vertex: {
        module: this._wireframeVertexModule,
        entryPoint: 'main',
        buffers: [{ arrayStride: 20, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }],
      },
      fragment: { module: fragment, entryPoint: 'main', targets: [{ format: targetFormat }] },
      primitive: { topology: 'line-list', cullMode: 'none' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'greater-equal' },
    });
    if (this._destroyed) {
      this._backend.pipelineCompiler.release(pipeline);
      throw new Error('Globe was destroyed during wireframe pipeline preparation.');
    }
    this._wireframePipelines.set(key, pipeline);
  }
  /**
   * @private Compile color-only temporal wireframe variant preserving underlying solid motion and depth.
   */
  private async _createWireframeTemporalProgram(
    key: string,
    format: SurfaceColorFormat,
    lighting: GlobeLightingUniforms | undefined
  ): Promise<TemporalSurfacePipeline> {
    const physical = format === 'physical';
    const groups = this._compiler!.layouts;
    const pipeline = await TemporalSurfacePipeline.create(this._backend, {
      id: 'ellipsoidSurface.wireframe.' + key,
      vertexCode: highLowCode + wireframeVertexCode,
      fragmentCode: physical ? lighting!.shaderCode + wireframePhysicalFragmentCode : wireframeFragmentCode,
      output: 'output',
      position: 'relativePosition',
      groups: [groups[0]!, physical ? lighting!.layout : groups[1]!, groups[2]!, groups[3]!],
      drawLayout: this._temporalLayout!,
      buffers: [{ arrayStride: 20, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }],
      color: { format: format === 'presentation' ? this._backend.format : 'rgba16float' },
      primitive: { topology: 'line-list', cullMode: 'none' },
      depth: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'greater-equal' },
      colorOnly: true,
    });
    if (this._destroyed) {
      pipeline.destroy();
      throw new Error('Globe retired during temporal wireframe preparation.');
    }
    this._wireframeTemporalPrograms.set(key, pipeline);
    return pipeline;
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
 * @private Original numeric load ordering, reused by high/medium selection queues.
 */
function _compareLoadPriority(a: Tile, b: Tile): number {
  return a.loadPriority - b.loadPriority;
}
/**
 * @private Low-priority preload ordering: prefer finest nearby ancestors/siblings first so panning hits real terrain immediately.
 */
function _compareLowPriority(a: Tile, b: Tile): number {
  return b.level !== a.level ? b.level - a.level : a.loadPriority - b.loadPriority;
}
/**
 * @private Known finite color/lighting families;used only when preparing/adopting native variants.
 */
function _temporalKey(format: SurfaceColorFormat, lighting: GlobeLightingUniforms | undefined): string {
  return format === 'physical' ? 'physical.' + lighting!.variantKey : format;
}
/**
 * @private Wireframe pipeline cache key: presentation SDR, floating HDR/UE, or physical lighting variant.
 */
function _wireframeKey(format: SurfaceColorFormat, lighting: GlobeLightingUniforms | undefined): string {
  return format === 'physical'
    ? 'physical.' + lighting!.variantKey
    : format === 'presentation'
      ? 'presentation'
      : 'rgba16float';
}
/**
 * @private Transient network/rate-limit/5xx terrain fetch failures are eligible for bounded frame-backoff retry.
 */
function _isTransientTerrainRequestError(error: unknown): boolean {
  if (error instanceof ResourceRequestError) {
    return (
      error.statusCode === undefined ||
      error.statusCode === 408 ||
      error.statusCode === 429 ||
      error.statusCode >= 500
    );
  }
  return error instanceof Error && error.name === 'ResourceRequestError';
}
/**
 * @private Count actual per-tile numeric allocations; source edge/index storage belongs to the shared surface owner.
 */
function _terrainArrayBytes(mesh: TerrainMeshSource & { readonly heightGrid?: { readonly relativeHeights: Float32Array } }): number {
  return (
    mesh.vertices.byteLength +
    mesh.heights.byteLength +
    (mesh.webMercatorT?.byteLength ?? 0) +
    (mesh.normals?.byteLength ?? 0) +
    (mesh.heightGrid?.relativeHeights.byteLength ?? 0)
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
/**
 * @private Exclude trailing skirt triangles when extracting TIN wireframe overlay edges.
 */
function _countSurfaceIndices(mesh: TerrainMeshData): number {
  let skirtTriangles = 0;
  for (const edge of [mesh.edges.west, mesh.edges.south, mesh.edges.east, mesh.edges.north]) {
    if (edge.length >= 2) {
      skirtTriangles += (edge.length - 1) * 2;
    }
  }
  return Math.max(0, mesh.indices.length - skirtTriangles * 3);
}
