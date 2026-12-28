import { WebMercatorProjection } from '@cesium/core';
import type {
  ImageryLayerConfiguration,
  ImageryLayerPatch,
  ImageryLayerSnapshot,
  ImagerySnapshot,
  ImageryTileError,
} from '../../../shared/protocol/ImageryProtocol.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { ResourceClient, ResourceOperation } from '../../resources/ResourceClient.js';
import type { EllipsoidSurfaceTile } from '../globe/EllipsoidSurfaceTile.js';
import type { TileSurfacePublication } from '../globe/TileSurfacePublication.js';
import {
  ImageryArrayCapacityError,
  ImageryTextureArrayPool,
} from '../../globe/imagery/ImageryTextureArrayPool.js';
import { ImagerySurfaceDraw } from '../../globe/imagery/ImagerySurfaceDraw.js';
import type {
  ImagerySurfaceImage,
  PreparedImagerySurface,
  PreparedImageryColor,
  ReadyTileImageryComposite,
} from '../../globe/imagery/ImagerySurfaceDraw.js';
import type { SurfaceColorFormat } from '../../pipeline/contracts/SurfaceColor.js';
import type { GlobeLightingUniforms } from '../environment/lighting/GlobeLightingUniforms.js';
import { ImageryTileMapping } from '../../globe/imagery/ImageryTileMapping.js';
import type { ImageryTileAssociation } from '../../globe/imagery/ImageryTileMapping.js';
import { ImageryTextureLoader } from './ImageryTextureLoader.js';
import type {
  ImagerySourceHandle,
  ImageryTextureLease,
  ImageryImageObserver,
  ImageryAncestorLease,
} from './ImageryTextureLoader.js';
import type { SceneResourceCache } from '../../resources/SceneResourceCache.js';
import { imageryLayerCover } from './findOpaqueImageryPrefix.js';
import type { ImageryLayerCover } from './findOpaqueImageryPrefix.js';
import type { TemporalGeometry } from '../temporalReconstruction/TemporalGeometry.js';
import type { FrameLoadBudget } from '../../pipeline/FrameLoadBudget.js';

interface Layer {
  id: number;
  configuration: ImageryLayerConfiguration;
  status: ImageryLayerSnapshot['status'];
  revision: number;
  source: ImagerySourceHandle | undefined;
  mapper: ImageryTileMapping | undefined;
  base: boolean | undefined;
  error: ImageryLayerSnapshot['error'];
}
interface Association {
  layer: Layer;
  mapping: ImageryTileAssociation;
  lease: ImageryTextureLease | undefined;
  reproject: boolean;
  ancestors: ImageryAncestorLease[];
  fallback: ImageryAncestorLease | undefined;
  selected: ImageryTextureLease | undefined;
  selectedMapping: ImagerySurfaceImage['mapping'] | undefined;
}
const noCommands: readonly IndexedDraw[] = Object.freeze([]);
type WorkPhase = 'retire' | 'map' | 'select' | 'opaque' | 'suspend' | 'restore' | 'collect';
type WorkResult = 'progress' | 'blocked' | 'done';
interface MaterialScan {
  index: number;
  missing: number;
  readonly images: ImagerySurfaceImage[];
  readonly leases: ImageryTextureLease[];
  readonly imageRevision: number;
}
interface TileWork {
  revision: number;
  phase: WorkPhase | undefined;
  layer: number;
  mappings: readonly ImageryTileAssociation[] | undefined;
  mappingIndex: number;
  index: number;
  previousPrefix: number;
  prefix: number;
  transmittance: number;
  imageRevision: number;
  scan: MaterialScan | undefined;
}
/** One stable terrain-owned demand/publication record. Image completions set a scalar instead of scanning the entire collection. */
class TileSelection implements ImageryImageObserver {
  readonly associations: Association[] = [];
  revision = -1;
  epoch = -1;
  active = false;
  dirty = true;
  coverageDirty = true;
  pending = 0;
  preparing = false;
  occludedPrefix = 0;
  publication: TileSurfacePublication | undefined;
  current: PreparedImagerySurface | undefined;
  staging: PreparedImagerySurface | undefined;
  currentImages: ImageryTextureLease[] = [];
  currentCoverage = false;
  currentFinal = false;
  operation: ResourceOperation<unknown> | undefined;
  /** Persistent per-tile cursors; notifications enqueue this owner without allocating per-layer jobs. */
  readonly work: TileWork = {
    revision: -1,
    phase: undefined,
    layer: 0,
    mappings: undefined,
    mappingIndex: 0,
    index: 0,
    previousPrefix: 0,
    prefix: 0,
    transmittance: 1,
    imageRevision: 0,
    scan: undefined,
  };
  imageRevision = 0;
  imageDemandBlocked = false;
  queued = false;
  workPrevious: TileSelection | undefined;
  workNext: TileSelection | undefined;
  /**
   * @param data Actual existing quadtree tile metadata/geometry owner.
   * @param owner Sole local imagery collection receiving image notifications.
   */
  constructor(
    readonly data: EllipsoidSurfaceTile,
    private readonly owner: ImageryLayerCollection
  ) {}
  /**
   * @returns No value; notification is strictly local to this actual content consumer.
   */
  imageChanged(): void {
    this.imageRevision++;
    this.dirty = true;
    this.coverageDirty = true;
    this.owner.enqueueTileWork(this);
  }
}

/** Ordinary Scene-owned imagery layers, demand, prepared texture variants and actual tile draw publication. */
export class ImageryLayerCollection {
  private readonly _pool: ImageryTextureArrayPool;
  private readonly _textures: ImageryTextureLoader;
  private readonly _layers = new Map<number, Layer>();
  private readonly _ordered: Layer[] = [];
  private readonly _visible: Layer[] = [];
  private readonly _tiles = new Map<EllipsoidSurfaceTile, TileSelection>();
  private _active: TileSelection[] = [];
  private _next: TileSelection[] = [];
  private _epoch = 0;
  private _revision = 0;
  private _selectionRevision = -1;
  private _selectingRevision = -1;
  private _program: ImagerySurfaceDraw | undefined;
  private _programPromise: Promise<ImagerySurfaceDraw> | undefined;
  private _closed = false;
  private _visibleDirty = true;
  private _materialPreparationActive = false;
  /** A non-base layer could hide what lies beneath it on some tile; otherwise demand never waits for, nor runs, the occlusion scan. */
  private _occlusionPossible = false;
  /** Remaining light through the proven covers at or below which lower layers are treated as hidden. 0 keeps the exact opaque-only proof. */
  private _transmittanceCutoff = 0;
  private readonly _cover: ImageryLayerCover = { start: 0, opacity: 0 };
  private _workDeadline: number | undefined;
  private _workHead: TileSelection | undefined;
  private _workTail: TileSelection | undefined;
  private _workCount = 0;
  private readonly _removeCacheInvalidation: (() => void) | undefined;
  private readonly _temporalOwners = new Set<TemporalGeometry>();
  private _temporal: TemporalGeometry | undefined;
  /** Tile failures of subscribed layers since the last take; emptied by the owner's one-shot flush. */
  private _tileErrors: ImageryTileError[] = [];
  /**
   * @param backend Sole Scene GPU owner.
   * @param resources Existing direct resource/preparation channel.
   * @param notify Only real async source ready/failure state, never a per-frame list.
   * @param cache Optional actual Viewer partition; its committed events replace source demand without frame polling.
   * @param scheduleTileErrors Called when the first tile failure of a subscribed layer is queued after a take; the owner later calls takeTileErrors once.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    private readonly _notify: (state: ImageryLayerSnapshot) => void,
    cache?: SceneResourceCache,
    private readonly _scheduleTileErrors?: () => void,
    private readonly _terrainNormals = false
  ) {
    this._pool = new ImageryTextureArrayPool({ backend: _backend });
    this._textures = new ImageryTextureLoader(_backend, _resources, this._pool, cache, this._onImageFailed);
    this._removeCacheInvalidation = cache?.invalidated.addEventListener(this._onCacheInvalidated);
  }
  /**
   * @param format Upcoming Scene attachment role.
   * @param gamma Admitted native Cesium gamma, absent for compatibility sampling.
   * @param signal Actual owning record cancellation.
   * @returns Native readiness without replacing any published source/texture binding.
   * @throws Actual native creation or collection retirement.
   */
  async prepareColor(
    format: SurfaceColorFormat,
    gamma?: number,
    signal?: AbortSignal,
    lighting?: GlobeLightingUniforms,
    temporalOnly = false
  ): Promise<PreparedImageryColor> {
    this._programPromise ??= this._createProgram();
    const program = await this._programPromise;
    return await program.prepareColor(format, gamma, signal, lighting, temporalOnly);
  }
  /**
   * @param color Prepared current-record token, or undefined for original display compatibility.
   * @returns No value; all existing/late/new tile commands select this prepared interpretation.
   */
  adoptColor(color: PreparedImageryColor | undefined): void {
    this._program?.adoptColor(color);
  }
  /**
   * @param color Cancelled candidate or unbound previous native token.
   * @returns Whether its actual native profile ownership retired.
   */
  releaseColor(color: PreparedImageryColor): boolean {
    return this._program!.releaseColor(color);
  }
  /**
   * @param owner Unpublished temporal extent.
   * @returns Existing native imagery readiness;empty collections defer GPU programs until actual layer demand.
   * @throws Actual native preparation failure.
   */
  async prepareTemporal(owner: TemporalGeometry, color?: PreparedImageryColor): Promise<void> {
    this._temporalOwners.add(owner);
    const program =
      this._program ?? (this._programPromise === undefined ? undefined : await this._programPromise);
    await program?.prepareTemporal(owner, color);
  }
  /**
   * @param owner Complete matching extent,or Off.
   * @returns No value;future real program creation inherits the same adoption.
   */
  adoptTemporal(owner: TemporalGeometry | undefined): void {
    this._temporal = owner;
    this._program?.adoptTemporal(owner);
  }
  /**
   * @param owner Cancelled/unbound extent.
   * @returns No value;no old owner can reappear through a late program load.
   */
  releaseTemporal(owner: TemporalGeometry): void {
    this._temporalOwners.delete(owner);
    if (this._temporal === owner) {
      this.adoptTemporal(undefined);
    }
    this._program?.releaseTemporal(owner);
  }
  /**
   * @param data Actual rendered tile.
   * @returns Bare complete published composition identity,or undefined for genuinely empty imagery.
   */
  temporalComposition(data: EllipsoidSurfaceTile): object | undefined {
    const current = this._tiles.get(data)?.current;
    return current === undefined ? undefined : this._program!.temporalIdentity(current);
  }
  /** Whether any ready imagery layer is currently visible in the active selection epoch. */
  get hasVisibleLayers(): boolean {
    return this._visible.length > 0;
  }
  /**
   * @param data Actual rendered tile.
   * @returns Ready precomposited tile imagery handle for GPU Terrain Nanite sampling, or undefined.
   */
  getTileComposite(data: EllipsoidSurfaceTile): ReadyTileImageryComposite | undefined {
    if (this._visible.length === 0 || this._program === undefined) {
      return undefined;
    }
    const current = this._tiles.get(data)?.current;
    return current === undefined ? undefined : this._program.getTileComposite(current);
  }
  /**
   * @param id Main-owned identity.
   * @param configuration Admitted descriptor.
   * @param index Optional exact layer insertion.
   * @returns Short loading acknowledgement; source readiness is a later actual state event.
   * @throws Duplicate/index/closed errors.
   */
  create(
    id: number,
    configuration: ImageryLayerConfiguration,
    index = this._ordered.length
  ): ImageryLayerSnapshot {
    if (this._closed || this._layers.has(id)) {
      throw new Error('Imagery collection is closed or identity exists.');
    }
    if (index > this._ordered.length) {
      throw new RangeError('Imagery insertion index exceeds layer count.');
    }
    const layer: Layer = {
      id,
      configuration,
      status: 'loading',
      revision: 0,
      source: undefined,
      mapper: undefined,
      base: undefined,
      error: undefined,
    };
    this._layers.set(id, layer);
    this._ordered.splice(index, 0, layer);
    this._refresh();
    void this._initialize(layer);
    return this._snapshot(layer);
  }
  /**
   * @param id Existing identity.
   * @param patch Admitted show/alpha changes.
   * @returns Applied source state; render participation is completed by subsequent real frames.
   * @throws Missing owner or actual GPU update error.
   */
  configure(id: number, patch: ImageryLayerPatch): ImageryLayerSnapshot {
    const layer = this._get(id);
    const previous = layer.configuration;
    layer.configuration = { ...previous, ...patch };
    layer.revision++;
    const opacity = layer.configuration.show ? layer.configuration.alpha : 0;
    this._setAlpha(id, opacity);
    if (
      previous.show !== layer.configuration.show ||
      (previous.alpha === 0) !== (layer.configuration.alpha === 0) ||
      (previous.alpha === 1) !== (layer.configuration.alpha === 1) ||
      (this._transmittanceCutoff > 0 && previous.alpha !== layer.configuration.alpha)
    ) {
      this._refresh();
    }
    return this._snapshot(layer);
  }
  /**
   * @param id Layer identity.
   * @param index Desired zero-based order.
   * @returns Updated explicit layer mirror.
   * @throws Missing/out-of-range identity/index.
   */
  move(id: number, index: number): ImageryLayerSnapshot {
    const layer = this._get(id);
    if (index >= this._ordered.length) {
      throw new RangeError('Imagery move index exceeds layer count.');
    }
    const previous = this._ordered.indexOf(layer);
    if (previous !== index) {
      this._ordered.splice(previous, 1);
      this._ordered.splice(index, 0, layer);
      layer.revision++;
      this._refresh();
    }
    return this._snapshot(layer);
  }
  /**
   * @param id Existing identity.
   * @returns Explicit source/configuration readiness, distinct from tile convergence.
   * @throws Missing layer.
   */
  inspect(id: number): ImageryLayerSnapshot {
    return this._snapshot(this._get(id));
  }
  /**
   * @param id Existing identity.
   * @returns Terminal state after cancelling its own demand; published references retire at real replacement.
   * @throws Missing layer.
   */
  remove(id: number): ImageryLayerSnapshot {
    const layer = this._get(id);
    this._setAlpha(id, 0);
    this._layers.delete(id);
    this._ordered.splice(this._ordered.indexOf(layer), 1);
    layer.status = 'destroyed';
    layer.revision++;
    if (layer.source !== undefined) {
      this._textures.close(layer.source);
    }
    this._refresh();
    if (this._ordered.length === 0) {
      this.clearSelection(true);
    }
    return this._snapshot(layer);
  }
  /** Explicit small scalar state; no source/tile collection clone or remote inspection in ordinary frames. */
  snapshot(): ImagerySnapshot {
    let loaded = this._selectionRevision === this._revision;
    let visible = 0;
    for (const layer of this._ordered) {
      if (layer.configuration.show) {
        if (layer.status === 'ready') {
          visible++;
        } else {
          loaded = false;
        }
      }
    }
    let drawn = 0;
    let occluded = 0;
    for (const tile of this._active) {
      drawn += tile.associations.length - tile.occludedPrefix;
      occluded += tile.occludedPrefix;
      if (
        tile.revision !== this._revision ||
        tile.dirty ||
        tile.coverageDirty ||
        tile.work.phase !== undefined ||
        tile.preparing ||
        tile.pending !== 0
      ) {
        loaded = false;
      }
    }
    return {
      layers: this._ordered.length,
      visibleLayers: visible,
      pendingImages: this._textures.pending,
      readyImages: this._textures.ready,
      cancelledImages: this._textures.cancelled,
      failedImages: this._textures.failed,
      reprojectedImages: this._textures.reprojected,
      drawnTileLayers: drawn,
      occludedTileLayers: occluded,
      tilesLoaded: loaded,
    };
  }
  /**
   * @returns Queued tile failures in arrival order, or undefined when none; the next failure schedules a new flush.
   */
  takeTileErrors(): ImageryTileError[] | undefined {
    if (this._tileErrors.length === 0) {
      return undefined;
    }
    const errors = this._tileErrors;
    this._tileErrors = [];
    return errors;
  }
  /** Begin a real selection epoch, reusing both active lists and the existing CPU window.
   * Modification: Codex,2026-11-02; persist layer/association progress across budgeted frames.
   * @param budget Current Scene frame budget; omission drains the same work synchronously for existing manual callers.
   * @returns No value; stores a monotonic cutoff without adding a new frame quota.
   */
  beginSelection(budget?: FrameLoadBudget): void {
    if (this._visibleDirty) {
      this._rebuildVisible();
    }
    this._epoch++;
    this._next.length = 0;
    this._selectingRevision = this._revision;
    this._workDeadline =
      budget === undefined ? undefined : performance.now() + budget.getLoadQueueTimeSlice();
  }
  /**
   * @param data Actual published terrain candidate.
   * @returns True only after its complete image/fallback bindings can replace its rendered ancestor. This is content publication state, not parameter validation.
   */
  hasReadyTile(data: EllipsoidSurfaceTile): boolean {
    if (this._visible.length === 0) {
      return true;
    }
    const state = this._tiles.get(data);
    return (
      state !== undefined &&
      state.revision === this._revision &&
      state.publication === data.publication &&
      (state.currentCoverage || state.associations.length === 0)
    );
  }
  /**
   * @param data Coarser terrain candidate.
   * @returns Complete target-image publication, so zoom-out cannot replace detailed imagery with a lower-resolution fallback.
   */
  hasFinalTile(data: EllipsoidSurfaceTile): boolean {
    if (this._visible.length === 0) {
      return true;
    }
    const state = this._tiles.get(data);
    return (
      state !== undefined &&
      state.revision === this._revision &&
      state.publication === data.publication &&
      !state.coverageDirty &&
      state.work.phase === undefined &&
      (state.currentFinal || state.associations.length === 0)
    );
  }
  /**
   * @param data Desired preparation-cover terrain, including children still covered by an ancestor draw.
   * @returns No value; real demand and native bindings may prepare without promoting unready geometry or images.
   */
  demandTile(data: EllipsoidSurfaceTile): void {
    if (this._visible.length !== 0) {
      this._prepareTile(data);
    }
  }
  /**
   * @param data Actual rendered native/fill terrain owner.
   * @returns Stable prepared commands; source/geometry/configuration transitions do preparation, stable frames do no mapping/lookup.
   */
  prepareTile(data: EllipsoidSurfaceTile): readonly IndexedDraw[] {
    if (this._visible.length === 0) {
      return noCommands;
    }
    return this._prepareTile(data).current?.commands ?? noCommands;
  }
  /**
   * @private Each terrain identity is demanded once per selection; rendered and intended coverage can refer to the same tile.
   */
  private _prepareTile(data: EllipsoidSurfaceTile): TileSelection {
    let state = this._tiles.get(data);
    if (state === undefined) {
      state = new TileSelection(data, this);
      this._tiles.set(data, state);
    }
    if (state.epoch !== this._epoch) {
      state.epoch = this._epoch;
      this._next.push(state);
    }
    if (!state.active) {
      state.active = true;
      state.dirty = true;
      state.coverageDirty = true;
    }
    if (state.publication !== data.publication) {
      this._releaseStaging(state);
      this._releaseCurrent(state);
      state.publication = data.publication;
      state.operation?.cancel();
      state.work.scan = undefined;
      if (state.work.phase === 'collect') {
        state.work.phase = undefined;
      }
      state.dirty = true;
    }
    if (
      state.revision !== this._revision ||
      state.coverageDirty ||
      (state.dirty && data.publication !== undefined)
    ) {
      this.enqueueTileWork(state);
    }
    if (this._workDeadline === undefined) {
      if (this._visibleDirty) {
        this._rebuildVisible();
      }
      this._processWork();
    }
    return state;
  }
  /** Reconcile actual view departure; loaded cached geometry/draws remain with the terrain LRU.
   * @returns No value.
   */
  endSelection(): void {
    for (const state of this._active) {
      if (state.epoch !== this._epoch) {
        this._deactivate(state);
      }
    }
    const previous = this._active;
    this._active = this._next;
    this._next = previous;
    this._next.length = 0;
    this._processWork();
    if (this._selectingRevision === this._revision) {
      this._selectionRevision = this._revision;
    }
  }
  /** Dispatch after the actual terrain owner has admitted its critical coverage work.
   * @returns No value.
   */
  dispatch(): void {
    this._textures.dispatch();
  }
  /**
   * @param data Actual LRU-retiring terrain identity.
   * @returns No value; release draw leases before source-demand leases and native geometry.
   */
  retireTile(data: EllipsoidSurfaceTile): void {
    const state = this._tiles.get(data);
    if (state === undefined) {
      return;
    }
    state.active = false;
    this._removeWork(state);
    state.work.scan = undefined;
    state.work.mappings = undefined;
    state.work.phase = undefined;
    state.operation?.cancel();
    this._releaseStaging(state);
    this._releaseCurrent(state);
    this._releaseAssociations(state);
    this._tiles.delete(data);
    state.revision = -1;
  }
  /**
   * @param retire Whether the whole scene surface was hidden/removed, retiring all existing imagery consumers.
   * @returns No value; stale native tails do not resurrect demand.
   */
  /**
   * @param value Admitted globe imageryTransmittanceCutoff in [0,1).
   * @returns No value; a real change re-derives every tile's proof through the existing revision rebuild.
   */
  setTransmittanceCutoff(value: number): void {
    if (value === this._transmittanceCutoff) {
      return;
    }
    this._transmittanceCutoff = value;
    this._refresh();
  }
  clearSelection(retire = false): void {
    for (const state of this._active) {
      this._deactivate(state);
    }
    this._active.length = 0;
    this._next.length = 0;
    if (retire) {
      for (const data of this._tiles.keys()) {
        this.retireTile(data);
      }
    }
    this._selectionRevision = this._revision;
  }
  /** Retire native consumers before sources/pool.
   * @returns No value; no per-frame event or GPU-idle wait is introduced.
   */
  destroy(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._removeCacheInvalidation?.();
    this.clearSelection(true);
    for (const layer of this._ordered) {
      layer.status = 'destroyed';
      layer.revision++;
      if (layer.source !== undefined) {
        this._textures.close(layer.source);
      }
      this._notify(this._snapshot(layer));
    }
    this._layers.clear();
    this._ordered.length = 0;
    this._visible.length = 0;
    this._temporal = undefined;
    this._temporalOwners.clear();
    this._program?.destroy();
    this._textures.destroy();
    this._pool.destroy();
  }

  /**
   * @private A shared static source can back several layers; each subscribed layer receives its own record. Runs only on actual terminal tile failures.
   */
  private readonly _onImageFailed = (
    handle: ImagerySourceHandle,
    x: number,
    y: number,
    level: number,
    error: unknown
  ): void => {
    if (this._closed || this._scheduleTileErrors === undefined) {
      return;
    }
    const name = error instanceof Error ? error.name : 'Error';
    const message = error instanceof Error ? error.message : String(error);
    const empty = this._tileErrors.length === 0;
    for (const layer of this._ordered) {
      if (layer.source === handle && layer.configuration.reportTileErrors) {
        this._tileErrors.push({ layer: layer.id, x, y, level, name, message });
      }
    }
    if (empty && this._tileErrors.length !== 0) {
      this._scheduleTileErrors();
    }
  };
  /**
   * @private Only a committed logical invalidation changes associations; physical clear intentionally emits none. Stable unrelated source images remain reusable.
   */
  private readonly _onCacheInvalidated = (sourceId: string | undefined): void => {
    if (this._textures.invalidate(sourceId)) {
      this._refresh();
    }
  };
  /**
   * @private Prepare source and static program independently; retire a late source/program instead of publishing into a removed owner.
   */
  private async _initialize(layer: Layer): Promise<void> {
    try {
      this._programPromise ??= this._createProgram();
      const [source, program] = await Promise.allSettled([
        this._textures.open(layer.configuration.source),
        this._programPromise,
      ]);
      if (source.status === 'fulfilled') {
        if (this._closed || this._layers.get(layer.id) !== layer) {
          this._textures.close(source.value);
          return;
        }
        layer.source = source.value;
      } else {
        throw source.reason;
      }
      if (program.status === 'rejected') {
        throw program.reason;
      }
      layer.status = 'ready';
      layer.revision++;
      this._refresh();
      this._notify(this._snapshot(layer));
    } catch (error) {
      if (this._layers.get(layer.id) === layer) {
        layer.status = 'failed';
        layer.revision++;
        layer.error = {
          name: error instanceof Error ? error.name : 'Error',
          message: error instanceof Error ? error.message : String(error),
        };
        this._refresh();
        this._notify(this._snapshot(layer));
      }
    }
  }
  /**
   * @private Static GPU program is shared across all layers and tiles.
   */
  private async _createProgram(): Promise<ImagerySurfaceDraw> {
    // Scene tiles normally draw the composite. A failed bake prepares the ordered batches before switching.
    const program = await ImagerySurfaceDraw.create(
      this._backend,
      this._pool,
      this._textures,
      this._terrainNormals,
      true
    );
    try {
      if (this._closed) {
        throw new Error('Imagery collection was destroyed during program preparation.');
      }
      this._program = program;
      for (const owner of this._temporalOwners) {
        await program.prepareTemporal(owner);
      }
      if (this._closed) {
        throw new Error('Imagery collection retired during temporal preparation.');
      }
      program.adoptTemporal(this._temporal);
      return program;
    } catch (error) {
      program.destroy();
      if (this._program === program) {
        this._program = undefined;
      }
      throw error;
    }
  }
  /**
   * @private Only real layer topology/readiness changes rebuild the small visible list and per-layer mapper.
   */
  private _refresh(): void {
    this._revision++;
    this._visibleDirty = true;
  }
  /**
   * @private Coalesce real configuration/source changes into one prepared visible cohort; unchanged source/base-role mappings keep their identity.
   */
  private _rebuildVisible(): void {
    this._visibleDirty = false;
    this._visible.length = 0;
    this._occlusionPossible = false;
    for (const layer of this._ordered) {
      if (layer.status === 'ready' && layer.configuration.show) {
        const base = this._visible.length === 0;
        if (layer.mapper === undefined || layer.base !== base) {
          const source = layer.source!.source;
          layer.mapper = new ImageryTileMapping(
            {
              tilingScheme: source.tilingScheme,
              rectangle: source.rectangle,
              tileWidth: source.tileWidth,
              minimumLevel: source.minimumLevel,
              maximumLevel: source.maximumLevel ?? 30,
            },
            { base }
          );
          layer.base = base;
        }
        if (!base && (layer.configuration.alpha === 1 || this._transmittanceCutoff > 0)) {
          this._occlusionPossible = true;
        }
        this._visible.push(layer);
      }
    }
  }

  /**
   * @internal
   * @param state Actual local image observer.
   * @returns No value;queue links are reused and inactive/cancelled owners never resume.
   */
  enqueueTileWork(state: TileSelection): void {
    if (this._closed || !state.active) {
      return;
    }
    state.imageDemandBlocked =
      this._occlusionPossible && (state.coverageDirty || state.revision !== this._revision);
    if (state.queued) {
      return;
    }
    state.queued = true;
    state.workPrevious = this._workTail;
    state.workNext = undefined;
    if (this._workTail === undefined) {
      this._workHead = state;
    } else {
      this._workTail.workNext = state;
    }
    this._workTail = state;
    this._workCount++;
  }
  /**
   * @private Remove this actual pending owner in constant time;no per-layer jobs or allocated queue nodes.
   */
  private _removeWork(state: TileSelection): void {
    if (!state.queued) {
      return;
    }
    const previous = state.workPrevious;
    const next = state.workNext;
    if (previous === undefined) {
      this._workHead = next;
    } else {
      previous.workNext = next;
    }
    if (next === undefined) {
      this._workTail = previous;
    } else {
      next.workPrevious = previous;
    }
    state.queued = false;
    state.workPrevious = undefined;
    state.workNext = undefined;
    this._workCount--;
  }
  /**
   * @private Spend the existing CPU slice in fair real work units;blocked GPU owners yield without a spin loop.
   * @returns No value;unfinished owners retain their cursors and old complete draw receipts. A topology change stops this cohort immediately.
   */
  private _processWork(): void {
    let blocked = 0;
    while (
      this._workHead !== undefined &&
      !this._visibleDirty &&
      (this._workDeadline === undefined || performance.now() < this._workDeadline)
    ) {
      const state = this._workHead;
      this._removeWork(state);
      const result = this._advanceWork(state);
      if (result !== 'done') {
        this.enqueueTileWork(state);
      }
      if (result === 'blocked') {
        blocked++;
        if (blocked >= this._workCount) {
          break;
        }
      } else {
        blocked = 0;
      }
    }
  }
  /**
   * @private Start a real topology revision without discarding the old complete GPU command list.
   */
  private _beginRebuild(state: TileSelection): void {
    const work = state.work;
    state.operation?.cancel();
    work.revision = this._revision;
    work.phase = 'retire';
    work.layer = 0;
    work.mappings = undefined;
    work.mappingIndex = 0;
    work.scan = undefined;
    state.dirty = true;
    state.coverageDirty = true;
    state.currentCoverage = false;
    state.currentFinal = false;
  }
  /**
   * @private Begin one complete ready/opacity scan;image notifications do not rewind a scan already in progress.
   */
  private _beginDemand(state: TileSelection): void {
    const work = state.work;
    work.phase = 'select';
    work.index = 0;
    work.previousPrefix = state.occludedPrefix;
    work.prefix = 0;
    work.transmittance = 1;
    work.imageRevision = state.imageRevision;
  }
  /**
   * @private Advance one real layer/association/proof/material unit;each tile resumes at its exact cursor.
   */
  private _advanceWork(state: TileSelection): WorkResult {
    const work = state.work;
    if (work.revision !== this._revision) {
      this._beginRebuild(state);
    }
    if (work.phase === undefined) {
      if (state.coverageDirty) {
        this._beginDemand(state);
      } else if (state.dirty && state.data.publication !== undefined) {
        work.phase = 'collect';
        work.imageRevision = state.imageRevision;
      } else {
        return 'done';
      }
    }
    switch (work.phase) {
      case 'retire': {
        const association = state.associations.pop();
        if (association !== undefined) {
          this._releaseAncestors(association, state);
          if (association.lease !== undefined) {
            this._textures.release(association.lease, state);
          }
          return 'progress';
        }
        state.occludedPrefix = 0;
        work.phase = 'map';
        return 'progress';
      }
      case 'map': {
        if (work.mappings !== undefined && work.mappingIndex < work.mappings.length) {
          const mapping = work.mappings[work.mappingIndex++]!;
          const layer = this._visible[work.layer - 1]!;
          const association: Association = {
            layer,
            mapping,
            reproject:
              layer.source!.source.tilingScheme.projection instanceof WebMercatorProjection &&
              !mapping.useWebMercatorT,
            lease: undefined,
            ancestors: [],
            fallback: undefined,
            selected: undefined,
            selectedMapping: undefined,
          };
          this._acquire(association, state);
          state.associations.push(association);
          return 'progress';
        }
        work.mappings = undefined;
        if (work.layer < this._visible.length) {
          const layer = this._visible[work.layer++]!;
          if (layer.configuration.alpha !== 0) {
            work.mappings = layer.mapper!.map({
              rectangle: state.data.tile.rectangle,
              level: state.data.tile.level,
              geometricError: state.data.geometricError,
            });
            work.mappingIndex = 0;
          }
          return 'progress';
        }
        state.revision = this._revision;
        this._beginDemand(state);
        return 'progress';
      }
      case 'select': {
        if (work.index < state.associations.length) {
          const index = work.index++;
          const association = state.associations[index]!;
          if (
            index >= work.previousPrefix &&
            (association.lease === undefined || association.lease.state === 'cancelled')
          ) {
            this._restoreDemand(association, state);
          }
          this._selectReady(association, state);
          return 'progress';
        }
        work.phase = this._occlusionPossible ? 'opaque' : 'suspend';
        work.index = this._occlusionPossible ? state.associations.length - 1 : 0;
        return 'progress';
      }
      case 'opaque': {
        if (work.index >= 0) {
          const cover = imageryLayerCover(state.associations, work.index, this._cover);
          if (cover.start > 0) {
            work.index = cover.start - 1;
            work.transmittance *= 1 - cover.opacity;
            if (work.transmittance > this._transmittanceCutoff) {
              return 'progress';
            }
            work.prefix = cover.start;
          }
        }
        work.phase = 'suspend';
        work.index = 0;
        return 'progress';
      }
      case 'suspend': {
        if (work.index < work.prefix) {
          const association = state.associations[work.index++]!;
          this._releaseAncestors(association, state);
          if (association.lease !== undefined && association.lease.state !== 'ready') {
            this._textures.release(association.lease, state);
            association.lease = undefined;
            association.selected = undefined;
            association.selectedMapping = undefined;
          }
          return 'progress';
        }
        work.phase = 'restore';
        work.index = work.prefix;
        return 'progress';
      }
      case 'restore': {
        if (work.index < work.previousPrefix) {
          const association = state.associations[work.index++]!;
          if (association.lease === undefined || association.lease.state === 'cancelled') {
            this._restoreDemand(association, state);
            this._selectReady(association, state);
          }
          return 'progress';
        }
        state.occludedPrefix = work.prefix;
        state.coverageDirty = state.imageRevision !== work.imageRevision;
        state.imageDemandBlocked = this._occlusionPossible && state.coverageDirty;
        work.phase = 'collect';
        return 'progress';
      }
      case 'collect':
        return this._update(state, true);
      default:
        return 'done';
    }
  }
  /**
   * @private Restore an actually cancelled/absent demand only after this position is required again.
   */
  private _restoreDemand(association: Association, state: TileSelection): void {
    this._releaseAncestors(association, state);
    if (association.lease !== undefined) {
      this._textures.release(association.lease, state);
    }
    association.lease = undefined;
    association.selected = undefined;
    this._acquire(association, state);
  }
  /**
   * @private An association owns one independently releasable source variant; source/pixel sharing remains below it.
   */
  private _acquire(association: Association, state: TileSelection): void {
    const mapping = association.mapping;
    association.lease = this._textures.acquire(
      association.layer.source!,
      mapping.x,
      mapping.y,
      mapping.level,
      association.reproject,
      state
    );
    association.ancestors = this._textures.acquireAncestors(
      association.layer.source!,
      mapping.x,
      mapping.y,
      mapping.level,
      association.reproject,
      state
    );
  }
  /**
   * @private Completion changes only this tile's dirty flag. Prepare one snapshot while new images coalesce behind it.
   * Modification: Codex,2026-11-01 — simultaneous raw reservations can fill the finite array before either replacement prepares its linear reader. Admit one material transaction through publication/retirement;other selected tiles keep their existing dirty flag and old draw without allocating another waiting snapshot.
   * Modification: Codex,2026-11-02 — reuse an identical published selection at this dirty boundary; completion flags can converge without another GPU material transaction.
   * @param state Actual active terrain owner and its retained association scan.
   * @param incremental Advance one material unit when true;manual callers drain the same implementation when false.
   * @returns Whether this owner progressed, awaits real native preparation, or finished the captured revision.
   */
  private _update(state: TileSelection, incremental = false): WorkResult {
    if (!incremental) {
      state.work.imageRevision = state.imageRevision;
    }
    let result = this._advanceMaterial(state);
    while (!incremental && result === 'progress' && state.work.phase === 'collect') {
      result = this._advanceMaterial(state);
    }
    return result;
  }
  /**
   * @private Collect one real selected association,sharing the exact same algorithm with unbudgeted callers.
   */
  private _collectMaterial(state: TileSelection, scan: MaterialScan, association: Association): void {
    const target = association.lease;
    const fallback = association.fallback?.lease;
    if (
      target === undefined ||
      target.state === 'queued' ||
      target.state === 'loading' ||
      fallback?.state === 'queued' ||
      fallback?.state === 'loading'
    ) {
      state.pending++;
    }
    // Original Cesium FAILED/INVALID imagery is a per-tile state: the closest usable ancestor substitutes and the layer stays ready.
    // With no usable ancestor the tile is done without this layer; only source/native failures retire the whole layer.
    const lease = association.selected;
    if (lease === undefined) {
      if (
        (target?.state === 'discarded' || target?.state === 'failed') &&
        (fallback === undefined || fallback.state === 'failed')
      ) {
        scan.missing++;
      }
      return;
    }
    scan.images.push({
      source: lease.receipt!,
      layerId: association.layer.id,
      alpha: association.layer.configuration.alpha,
      mapping: association.selectedMapping!,
    });
    scan.leases.push(lease);
    // A target can become ready between scan segments. The still-selected old ancestor must keep its demand pin until the next selection or actual draw handoff.
    if (target?.state === 'ready' && lease === target) {
      this._releaseAncestors(association, state);
    }
  }
  /**
   * @private Finish one captured ready set without falsely certifying notifications that arrived after its selection scan.
   */
  private _advanceMaterial(state: TileSelection): WorkResult {
    const work = state.work;
    if (work.scan === undefined) {
      if (state.data.publication === undefined) {
        work.phase = undefined;
        return state.coverageDirty ? 'progress' : 'done';
      }
      if (
        state.preparing ||
        this._materialPreparationActive ||
        this._resources.availablePreparationRequests === 0
      ) {
        return 'blocked';
      }
      work.phase = 'collect';
      work.scan = {
        index: state.occludedPrefix,
        missing: 0,
        images: [],
        leases: [],
        imageRevision: work.imageRevision,
      };
      state.pending = 0;
    }
    const scan = work.scan;
    if (scan.index < state.associations.length) {
      this._collectMaterial(state, scan, state.associations[scan.index++]!);
      return 'progress';
    }
    if (
      state.preparing ||
      this._materialPreparationActive ||
      this._resources.availablePreparationRequests === 0
    ) {
      return 'blocked';
    }
    const fresh = scan.imageRevision === state.imageRevision;
    const images = scan.images;
    const leases = scan.leases;
    const required = state.associations.length - state.occludedPrefix - scan.missing;
    work.scan = undefined;
    work.phase = undefined;
    state.dirty = !fresh;
    state.coverageDirty = !fresh;
    state.imageDemandBlocked = this._occlusionPossible && !fresh;
    if (images.length === 0) {
      if (state.pending === 0) {
        this._releaseCurrent(state);
        state.currentCoverage = required === 0;
        state.currentFinal = fresh && state.currentCoverage;
      }
      return fresh ? 'done' : 'progress';
    }
    if (
      state.current !== undefined &&
      this._program!.matchesSelection(state.current, images, state.data.publication!.identity)
    ) {
      state.currentCoverage = images.length === required;
      state.currentFinal = fresh && state.pending === 0 && state.currentCoverage;
      return fresh ? 'done' : 'progress';
    }
    for (const lease of leases) {
      this._textures.retain(lease);
    }
    state.preparing = true;
    void this._publish(
      state,
      images,
      leases,
      state.revision,
      state.data.publication!,
      fresh && state.pending === 0,
      required
    );
    return fresh ? 'done' : 'progress';
  }
  /**
   * @private Select real ready target/fallback pixels before testing coverage or staging a restored association. Published old draws retain their own independent leases.
   */
  private _selectReady(association: Association, state: TileSelection): void {
    const target = association.lease;
    let lease = target?.state === 'ready' ? target : undefined;
    let ancestor: ImageryAncestorLease | undefined;
    association.fallback = undefined;
    if (lease === undefined) {
      for (const candidate of association.ancestors) {
        if (candidate.lease.state === 'ready') {
          lease = candidate.lease;
          ancestor = candidate;
          break;
        }
      }
    }
    // Original INVALID/FAILED semantics still drive the closest usable parent, even while a farther ready ancestor remains drawable.
    if (target?.state === 'discarded' || target?.state === 'failed') {
      const mapping = association.mapping;
      const fallback = this._textures.acquireDiscardAncestor(
        association.layer.source!,
        mapping.x,
        mapping.y,
        mapping.level,
        association.reproject,
        state,
        association.ancestors
      );
      association.fallback = fallback;
      if (fallback?.lease.state === 'ready') {
        lease = fallback.lease;
        ancestor = fallback;
      }
    }
    if (lease === undefined) {
      association.selected = undefined;
      association.selectedMapping = undefined;
      return;
    }
    if (association.selected === lease) {
      return;
    }
    association.selected = lease;
    if (ancestor === undefined) {
      association.selectedMapping = association.mapping;
    } else {
      const rectangle = association.layer.source!.source.tilingScheme.tileXYToRectangle(
        ancestor.x,
        ancestor.y,
        ancestor.level
      );
      const useWebMercatorT = association.mapping.useWebMercatorT && !ancestor.reproject;
      association.selectedMapping = association.layer.mapper!.mapReadyImage(
        state.data.tile.rectangle,
        association.mapping,
        rectangle,
        useWebMercatorT
      );
    }
  }
  /**
   * @private Publish one complete tile;only proven array capacity failure can retire inactive imagery and retry once.
   * Modification: Codex,2026-10-31 — native/source failures remain observable. Release the failed candidate before reclaiming slots;keep the old visible draw pinned until a complete replacement is ready. An oversized live working set must not form an endless retry queue.
   * Modification: Codex,2026-10-31 — a neighboring async publication can already have reclaimed capacity before this catch runs. Retry actual admission once even when this owner's recovery frees no additional slots.
   * Modification: Codex,2026-11-02 — pass this exact immutable terrain publication identity for UV/T reuse; a new real/fill geometry publication receives its own buffer capture.
   */
  private async _publish(
    state: TileSelection,
    images: ImagerySurfaceImage[],
    leases: ImageryTextureLease[],
    revision: number,
    publication: TileSurfacePublication,
    final: boolean,
    requiredImages: number
  ): Promise<void> {
    let prepared: PreparedImagerySurface | undefined;
    let committed = false;
    this._materialPreparationActive = true;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const operation = this._resources.schedulePreparation({
            execute: () => {
              this._continuing(state, revision, publication);
              prepared = this._program!.stage({
                command: state.data.draw!.command,
                values: state.data.draw!.values,
                mesh: state.data.renderedMesh!,
                geometryToken: publication.identity,
                images,
                temporal: {
                  world: state.data.draw!.world,
                  tile: state.data.temporalState,
                  geometryToken: publication.identity,
                },
              });
              state.staging = prepared;
            },
          });
          state.operation = operation;
          await operation.promise;
          this._continuing(state, revision, publication);
          await this._program!.prepare(prepared!);
          this._continuing(state, revision, publication);
          break;
        } catch (error) {
          if (prepared !== undefined) {
            if (state.staging === prepared) {
              state.staging = undefined;
            }
            this._program!.release(prepared);
            prepared = undefined;
          }
          if (attempt !== 0 || !(error instanceof ImageryArrayCapacityError)) {
            throw error;
          }
          // Recovery's delta describes this call only;another failed candidate
          // may have released slots since the original async admission failure.
          this._continuing(state, revision, publication);
          this._releaseCachedResidencies();
        }
      }
      for (const layer of this._visible) {
        this._program!.setAlpha(prepared!, layer.id, layer.configuration.alpha);
      }
      if (state.staging === prepared) {
        state.staging = undefined;
      }
      this._releaseCurrent(state);
      state.current = prepared;
      state.currentImages = leases;
      state.currentCoverage = images.length === requiredImages;
      state.currentFinal = final && state.currentCoverage;
      committed = true;
    } catch (error) {
      if (
        !this._closed &&
        state.active &&
        state.revision === revision &&
        state.data.publication === publication &&
        (error as Error).name !== 'AbortError'
      ) {
        for (const association of state.associations) {
          this._fail(association.layer, error);
        }
      }
    } finally {
      if (!committed) {
        if (prepared !== undefined) {
          if (state.staging === prepared) {
            state.staging = undefined;
          }
          this._program!.release(prepared);
        }
        for (const lease of leases) {
          this._textures.release(lease);
        }
      }
      state.operation = undefined;
      state.preparing = false;
      this._materialPreparationActive = false;
    }
  }
  /**
   * @private Capacity pressure may retire settled inactive imagery before terrain's independent LRU. Keep every active/coverage/preparing record and its original geometry;future demand rebuilds the retired imagery from the existing source cache. Count both source-cache disposal during retirement and the final unused-slot sweep. This bounded-owner scan runs only after actual admission failure.
   */
  private _releaseCachedResidencies(): number {
    const before = this._pool.statistics.residentLayers;
    for (const [data, state] of this._tiles) {
      if (!state.active && !state.preparing) {
        this.retireTile(data);
      }
    }
    this._pool.releaseUnusedResidencies();
    return before - this._pool.statistics.residentLayers;
  }
  /**
   * @private These independently mutable owners can change during actual native/resource awaits.
   */
  private _continuing(state: TileSelection, revision: number, publication: TileSurfacePublication): void {
    if (
      this._closed ||
      !state.active ||
      state.revision !== revision ||
      this._revision !== revision ||
      state.data.publication !== publication
    ) {
      throw new DOMException('Imagery tile preparation was superseded.', 'AbortError');
    }
  }
  /**
   * @private Cached ready draws may survive view departure; unneeded pending image subscriptions do not.
   */
  private _deactivate(state: TileSelection): void {
    state.active = false;
    this._removeWork(state);
    state.imageDemandBlocked = false;
    state.work.scan = undefined;
    if (state.revision === this._revision) {
      state.work.phase = undefined;
    }
    state.operation?.cancel();
    for (const association of state.associations) {
      this._releaseAncestors(association, state);
      if (association.lease !== undefined && association.lease.state !== 'ready') {
        this._textures.release(association.lease, state);
        association.lease = undefined;
        state.dirty = true;
      }
    }
  }
  private _releaseStaging(state: TileSelection): void {
    if (state.staging !== undefined) {
      const staged = state.staging;
      state.staging = undefined;
      this._program!.release(staged);
    }
  }
  /**
   * @private Source leases retire after the draw's stronger publication retain has been released.
   */
  private _releaseCurrent(state: TileSelection): void {
    if (state.current !== undefined) {
      this._program!.release(state.current);
      state.current = undefined;
    }
    for (const lease of state.currentImages) {
      this._textures.release(lease);
    }
    state.currentImages = [];
    state.currentCoverage = false;
    state.currentFinal = false;
  }
  /**
   * @private Only actual pending/ready ancestor subscriptions are held; the published draw independently owns its sampled image.
   */
  private _releaseAncestors(association: Association, state: TileSelection): void {
    for (const ancestor of association.ancestors) {
      this._textures.release(ancestor.lease, state);
    }
    association.ancestors.length = 0;
  }
  /**
   * @private Changed layer structure or terrain retirement relinquishes every actual association subscription once.
   */
  private _releaseAssociations(state: TileSelection): void {
    for (const association of state.associations) {
      this._releaseAncestors(association, state);
      if (association.lease !== undefined) {
        this._textures.release(association.lease, state);
      }
    }
    state.associations.length = 0;
  }
  /**
   * @private Apply opacity to current GPU materials immediately; no stable-frame parameter inspection is introduced.
   */
  private _setAlpha(id: number, alpha: number): void {
    for (const state of this._tiles.values()) {
      if (state.current !== undefined) {
        this._program!.setAlpha(state.current, id, alpha);
      }
    }
  }
  /**
   * @private Preserve the first actual source/native failure as layer state while the Scene continues submitting new frames.
   */
  private _fail(layer: Layer, error: unknown): void {
    if (layer.status === 'failed' || layer.status === 'destroyed') {
      return;
    }
    layer.status = 'failed';
    layer.revision++;
    layer.error = {
      name: error instanceof Error ? error.name : 'Error',
      message: error instanceof Error ? error.message : String(error),
    };
    this._setAlpha(layer.id, 0);
    this._refresh();
    this._notify(this._snapshot(layer));
  }
  /**
   * @private Explicit layer identity ingress; stable draw calls retain the actual objects.
   */
  private _get(id: number): Layer {
    const layer = this._layers.get(id);
    if (this._closed || layer === undefined) {
      throw new Error('Imagery layer is not active.');
    }
    return layer;
  }
  /**
   * @private Scalar mirror only at command/ready/failure boundaries.
   */
  private _snapshot(layer: Layer): ImageryLayerSnapshot {
    return {
      id: layer.id,
      status: layer.status,
      revision: layer.revision,
      index: layer.status === 'destroyed' ? -1 : this._ordered.indexOf(layer),
      show: layer.configuration.show,
      alpha: layer.configuration.alpha,
      ...(layer.error === undefined ? {} : { error: layer.error }),
    };
  }
}
