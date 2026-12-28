import type { ResourceClient, ResourceOperation } from './ResourceClient.js';
import type { CacheBinding } from './CacheByteClient.js';
import type { CachePolicyConsumer } from './SceneResourceCache.js';
import { readFetchRequest } from '../../shared/data/ResourceRequest.js';
import {
  DEFAULT_TRANSIENT_RETRY_ATTEMPTS,
  DEFAULT_TRANSIENT_RETRY_POLICY,
  isTransientRequestError,
  sleepWithAbort,
  transientRetryDelayMs,
} from '../../shared/data/RequestRetryPolicy.js';
import type { EllipsoidTileRequest } from '../../shared/data/EllipsoidTile.js';
import type { GeographicTilingScheme } from '../../shared/tiling/GeographicTilingScheme.js';
import { TileAvailability } from '../../shared/terrain/TileAvailability.js';
import {
  buildQuantizedMeshAcceptHeader,
  parseQuantizedMeshLayerJson,
  resolveQuantizedMeshLayerUrl,
  resolveQuantizedMeshTileUrl,
} from '../../shared/terrain/QuantizedMesh.js';
import type {
  QuantizedMeshConfiguration,
  QuantizedMeshLayerMetadata,
  QuantizedMeshResult,
} from '../../shared/terrain/QuantizedMesh.js';

interface ActiveLoad {
  readonly id: number;
  readonly controller: AbortController;
  readonly resolve: (mesh: QuantizedMeshResult) => void;
  readonly reject: (reason: unknown) => void;
  current: ResourceOperation<unknown> | undefined;
  priority: number;
}

const DEFAULT_GLOBAL_BOUNDS: readonly [number, number, number, number] = [-180, -90, 180, 90];
let nextQuantizedSource = 1;

/**
 * Scene-side owner for Cesium Quantized-Mesh 1.0 terrain.
 * Handles async `layer.json` initialization, static/dynamic `TileAvailability`, persistent
 * `SceneResourceCache` storage (written only after binary decoding succeeds) and bounded retries.
 */
export class QuantizedMeshSourceLoader implements CachePolicyConsumer {
  private readonly _loads = new Map<number, ActiveLoad>();
  private readonly _loadedMetadataKeys = new Set<string>();
  private readonly _sourceId = nextQuantizedSource++;
  private _nextId = 1;
  private _closed = false;
  private _ready = false;
  private _initPromise: Promise<void> | undefined;
  private _initOperation: ResourceOperation<unknown> | undefined;
  private _initError: unknown;
  private _metadata: QuantizedMeshLayerMetadata | undefined;
  private _availability: TileAvailability | undefined;
  private _maximumLevel = 0;
  private _acceptHeader = 'application/vnd.quantized-mesh,application/octet-stream;q=0.9,*/*;q=0.01';
  private _extCacheTag = 'base';
  private _cacheBinding: CacheBinding | undefined;
  private _onCacheInvalidated: (() => void) | undefined;
  private _cacheGeneration = 0;

  constructor(
    private readonly resources: ResourceClient,
    private readonly source: QuantizedMeshConfiguration,
    private readonly tilingScheme: GeographicTilingScheme
  ) {}

  get isReady(): boolean {
    return this._ready;
  }

  get initError(): unknown {
    return this._initError;
  }

  get metadata(): QuantizedMeshLayerMetadata | undefined {
    return this._metadata;
  }

  get maximumLevel(): number {
    return this._maximumLevel;
  }

  get bounds(): readonly [number, number, number, number] {
    return this._metadata?.bounds ?? DEFAULT_GLOBAL_BOUNDS;
  }

  get availability(): TileAvailability | undefined {
    return this._availability;
  }

  /**
   * Bind this terrain source to MapZeta's persistent `SceneResourceCache` (`category: 'terrain'`).
   * Raw `.terrain` Blobs are accepted into IndexedDB only after real binary decoding succeeds.
   */
  bindPersistentCache(binding: CacheBinding, onInvalidated?: () => void): void {
    if (this._closed) {
      throw new Error('Quantized-Mesh source retired.');
    }
    if (this._cacheBinding !== undefined) {
      throw new Error('An active Quantized-Mesh source cannot be rebound to a persistent cache.');
    }
    this._cacheBinding = binding;
    this._onCacheInvalidated = onInvalidated;
  }

  /**
   * Start fetching and parsing `layer.json` once. Idempotent across concurrent callers.
   */
  initialize(): Promise<void> {
    if (this._closed) {
      return Promise.reject(new Error('Quantized-Mesh source retired.'));
    }
    if (this._initPromise !== undefined) {
      return this._initPromise;
    }
    this._initPromise = this._loadLayerJson();
    return this._initPromise;
  }

  /**
   * Reset tile metadata checkpoints and active loads on explicit `SceneResourceCache.invalidate()`.
   */
  invalidateCache(): void {
    if (this._closed) {
      return;
    }
    this._cacheGeneration++;
    this._loadedMetadataKeys.clear();
    for (const id of [...this._loads.keys()]) {
      this._cancel(id);
    }
    if (this._metadata !== undefined) {
      this._rebuildAvailability(this._metadata);
    }
    this._onCacheInvalidated?.();
  }

  /** Return whether canonical XYZ tile `(level, x, y)` is present according to `TileAvailability`. */
  isTileAvailable(level: number, x: number, y: number): boolean {
    if (!this._ready || this._availability === undefined) {
      return false;
    }
    return this._availability.isTileAvailable(level, x, y);
  }

  /** Return whether at least one child of XYZ tile `(level, x, y)` is available. */
  hasAvailableChild(level: number, x: number, y: number): boolean {
    if (!this._ready || this._availability === undefined || level >= this._maximumLevel) {
      return false;
    }
    return this._availability.hasAvailableChild(level, x, y);
  }

  /** Return true when `level` carries subtree `metadata.available` ranges (`metadataAvailability`). */
  isMetadataCheckpoint(level: number): boolean {
    const interval = this._metadata?.metadataAvailability;
    return interval !== undefined && level % interval === 0;
  }

  /**
   * Determine whether `GlobeSurface` may refine past `tile` without speculative 404s.
   * Respects level-0 root fallback, `metadataAvailability` checkpoints and `TileAvailability`.
   */
  canRefineTile(tile: {
    readonly level: number;
    readonly x: number;
    readonly y: number;
    readonly isDone: boolean;
    readonly isFailed: boolean;
    readonly upsampledFromParent: boolean;
  }): boolean {
    if (!this._ready || tile.isFailed || tile.upsampledFromParent || tile.level >= this._maximumLevel) {
      return false;
    }
    if (tile.level === 0 && !tile.isDone) {
      return false;
    }
    if (this.isMetadataCheckpoint(tile.level)) {
      const key = `${tile.level}/${tile.x}/${tile.y}`;
      if (!this._loadedMetadataKeys.has(key) && !tile.isDone) {
        return false;
      }
    }
    return this.hasAvailableChild(tile.level, tile.x, tile.y);
  }

  /**
   * Fetch (via cache or HTTP) and decode one Quantized-Mesh `.terrain` tile in Resource Worker.
   */
  load(tile: EllipsoidTileRequest, priority: number): ResourceOperation<QuantizedMeshResult> {
    if (this._closed) {
      throw new Error('Quantized-Mesh source retired.');
    }
    const id = this._nextId++;
    let resolve!: (mesh: QuantizedMeshResult) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<QuantizedMeshResult>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const active: ActiveLoad = {
      id,
      controller: new AbortController(),
      resolve,
      reject,
      current: undefined,
      priority,
    };
    this._loads.set(id, active);
    void this._run(active, tile);
    return {
      id,
      promise,
      cancel: () => this._cancel(id),
      setPriority: (value: number) => {
        if (active.priority !== value) {
          active.priority = value;
          active.current?.setPriority(value);
        }
      },
    };
  }

  destroy(): void {
    this._closed = true;
    this._initOperation?.cancel();
    this._initOperation = undefined;
    for (const id of [...this._loads.keys()]) {
      this._cancel(id);
    }
    this._loadedMetadataKeys.clear();
    this._cacheBinding = undefined;
    this._onCacheInvalidated = undefined;
  }

  private async _loadLayerJson(): Promise<void> {
    try {
      const rawUrl = resolveQuantizedMeshLayerUrl(this.source.url);
      const request = this.resources.resolveRequest(
        readFetchRequest({
          url: rawUrl,
          responseType: 'text',
          ...(this.source.headers === undefined ? {} : { headers: this.source.headers }),
        })
      );
      const operation = this.resources.fetchPrepared(
        request,
        `qmLayer:${this._sourceId}:${request.url}`,
        0,
        DEFAULT_TRANSIENT_RETRY_POLICY
      );
      this._initOperation = operation;
      const text = (await operation.promise) as string;
      this._initOperation = undefined;
      if (this._closed) {
        return;
      }
      const metadata = parseQuantizedMeshLayerJson(JSON.parse(text), request.url);
      this._metadata = metadata;
      this._maximumLevel =
        this.source.maximumLevel === undefined
          ? metadata.maxzoom
          : Math.min(this.source.maximumLevel, metadata.maxzoom);
      this._acceptHeader = buildQuantizedMeshAcceptHeader(this.source, metadata);
      this._extCacheTag =
        [
          this.source.normalMode === 'auto' && this.source.requestVertexNormals && metadata.hasVertexNormals
            ? 'n'
            : '',
          this.source.requestWaterMask && metadata.hasWaterMask ? 'w' : '',
          this.source.requestMetadata && metadata.hasMetadata ? 'm' : '',
        ].join('') || 'b';
      this._rebuildAvailability(metadata);
      this._initError = undefined;
      this._ready = true;
    } catch (error) {
      this._initOperation = undefined;
      if (!this._closed) {
        this._initError = error;
      }
      throw error;
    }
  }

  private _rebuildAvailability(metadata: QuantizedMeshLayerMetadata): void {
    const availability = new TileAvailability(this.tilingScheme, this._maximumLevel);
    const isTms = metadata.scheme === 'tms';
    if (metadata.available !== undefined && metadata.available.length > 0) {
      availability.addAvailableRangesFromMetadata(0, metadata.available, isTms);
    } else if (metadata.metadataAvailability !== undefined) {
      // Dynamic metadata availability: level-0 roots always exist and carry the next subtree availability.
      availability.addAvailableTileRange(
        0,
        0,
        0,
        this.tilingScheme.getNumberOfXTilesAtLevel(0) - 1,
        this.tilingScheme.getNumberOfYTilesAtLevel(0) - 1
      );
    } else {
      // No availability table declared: mark all tiles intersecting bounds as available up to maximumLevel.
      const degToRad = Math.PI / 180;
      const west = metadata.bounds[0] * degToRad;
      const south = metadata.bounds[1] * degToRad;
      const east = metadata.bounds[2] * degToRad;
      const north = metadata.bounds[3] * degToRad;
      for (let level = 0; level <= this._maximumLevel; level++) {
        const nx = this.tilingScheme.getNumberOfXTilesAtLevel(level);
        const ny = this.tilingScheme.getNumberOfYTilesAtLevel(level);
        const startX = Math.max(0, Math.floor(((west + Math.PI) / (2 * Math.PI)) * nx));
        const endX = Math.min(nx - 1, Math.floor(((east + Math.PI) / (2 * Math.PI)) * nx - 1e-12));
        const startY = Math.max(0, Math.floor(((Math.PI * 0.5 - north) / Math.PI) * ny));
        const endY = Math.min(ny - 1, Math.floor(((Math.PI * 0.5 - south) / Math.PI) * ny - 1e-12));
        if (startX <= endX && startY <= endY) {
          availability.addAvailableTileRange(level, startX, startY, endX, endY);
        }
      }
    }
    this._availability = availability;
  }

  private async _run(active: ActiveLoad, tile: EllipsoidTileRequest): Promise<void> {
    if (!this._ready) {
      await this.initialize();
    }
    if (!this._loads.has(active.id) || this._closed || this._metadata === undefined) {
      return;
    }
    const metadata = this._metadata;
    const cacheBinding = this._cacheBinding;
    const generation = this._cacheGeneration;
    let borrowedBlob: Blob | undefined;
    let leaseSettled = false;

    try {
      const url = resolveQuantizedMeshTileUrl(metadata, tile.level, tile.x, tile.y);
      const headers: Record<string, string> = {
        ...(this.source.headers ?? {}),
        Accept: this._acceptHeader,
      };
      const request = this.resources.resolveRequest(
        readFetchRequest({ url, headers, responseType: 'blob' })
      );
      const cacheKey = `${metadata.version}|${tile.level}/${tile.x}/${tile.y}|${this._extCacheTag}`;
      const shareKey = `qm:${this._sourceId}:${generation}:${cacheKey}`;

      let blob: Blob;
      if (cacheBinding !== undefined) {
        blob = await this._fetchCachedBlob(cacheBinding, request.url, headers, cacheKey, shareKey, active);
        if (!this._loads.has(active.id) || this._closed || generation !== this._cacheGeneration) {
          cacheBinding.reject(blob);
          leaseSettled = true;
          return;
        }
        borrowedBlob = blob;
      } else {
        const operation = this.resources.fetchPrepared(
          request,
          shareKey,
          active.priority,
          DEFAULT_TRANSIENT_RETRY_POLICY
        );
        active.current = operation;
        blob = (await operation.promise) as Blob;
        if (!this._loads.has(active.id) || this._closed || generation !== this._cacheGeneration) {
          return;
        }
      }

      if (blob.size > 32 * 1024 * 1024) {
        throw new RangeError('Quantized-Mesh tile exceeds 32 MiB.');
      }

      const decodeOp = this.resources.requestQuantizedMesh(
        {
          ...tile,
          blob,
          heightGridSize: this.source.heightGridSize,
          normalMode: this.source.normalMode,
        },
        active.priority
      );
      active.current = decodeOp;
      const mesh = await decodeOp.promise;

      if (
        !this._closed &&
        this._loads.has(active.id) &&
        generation === this._cacheGeneration &&
        this._availability !== undefined
      ) {
        if (mesh.metadata?.available !== undefined) {
          this._availability.addAvailableRangesFromMetadata(
            tile.level + 1,
            mesh.metadata.available,
            metadata.scheme === 'tms'
          );
        }
        if (this.isMetadataCheckpoint(tile.level)) {
          this._loadedMetadataKeys.add(`${tile.level}/${tile.x}/${tile.y}`);
        }
      }

      if (cacheBinding !== undefined && borrowedBlob !== undefined) {
        leaseSettled = true;
        let accept = false;
        if (!this._closed && this._loads.has(active.id) && generation === this._cacheGeneration) {
          try {
            accept =
              (await cacheBinding.current(borrowedBlob)) &&
              !this._closed &&
              generation === this._cacheGeneration;
          } catch {
            accept = false;
          }
        }
        if (accept) {
          cacheBinding.accept(borrowedBlob);
          cacheBinding.release(borrowedBlob);
        } else {
          cacheBinding.reject(borrowedBlob);
        }
      }

      if (this._loads.delete(active.id)) {
        active.resolve(mesh);
      }
    } catch (error) {
      if (this._loads.delete(active.id)) {
        active.reject(error);
      }
    } finally {
      if (cacheBinding !== undefined && !leaseSettled && borrowedBlob !== undefined) {
        cacheBinding.reject(borrowedBlob);
      }
      active.current = undefined;
    }
  }

  private async _fetchCachedBlob(
    binding: CacheBinding,
    url: string,
    headers: Readonly<Record<string, string>>,
    cacheKey: string,
    shareKey: string,
    active: ActiveLoad
  ): Promise<Blob> {
    const signal = active.controller.signal;
    for (let attempt = 0; ; attempt++) {
      try {
        const operation = binding.requestOperation(
          { url, headers, responseType: 'blob', cacheKey, shareKey, signal },
          active.priority
        );
        active.current = operation;
        return await operation.promise;
      } catch (error) {
        if (
          attempt >= DEFAULT_TRANSIENT_RETRY_ATTEMPTS ||
          signal.aborted ||
          !this._loads.has(active.id) ||
          !isTransientRequestError(error)
        ) {
          throw error;
        }
        const okToRetry = await sleepWithAbort(transientRetryDelayMs(attempt), signal);
        if (!okToRetry || !this._loads.has(active.id)) {
          throw error;
        }
      }
    }
  }

  private _cancel(id: number): void {
    const active = this._loads.get(id);
    if (active === undefined) {
      return;
    }
    this._loads.delete(id);
    active.controller.abort(new DOMException('Quantized-Mesh loading aborted.', 'AbortError'));
    active.current?.cancel();
    active.reject(new DOMException('Quantized-Mesh loading aborted.', 'AbortError'));
  }
}
