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
import { planTerrainRgbTile } from '../../shared/terrain/TerrainRgb.js';
import type {
  TerrainRgbAddress,
  TerrainRgbConfiguration,
  TerrainRgbMesh,
  TerrainRgbPreparationRequest,
} from '../../shared/terrain/TerrainRgb.js';

interface Load {
  readonly id: number;
  readonly controller: AbortController;
  readonly resolve: (mesh: TerrainRgbMesh) => void;
  readonly reject: (reason: unknown) => void;
  readonly entries: Set<SharedBlobEntry>;
  current: ResourceOperation<unknown> | undefined;
  priority: number;
}
interface SharedBlobEntry {
  readonly key: string;
  readonly generation: number;
  readonly cacheBinding: CacheBinding | undefined;
  readonly consumers: Set<number>;
  readonly controller: AbortController;
  promise: Promise<Blob>;
  operation: ResourceOperation<unknown> | undefined;
  priority: number;
  blob: Blob | undefined;
  fetched: boolean;
  failed: boolean;
  accepting: boolean;
  settled: boolean;
  disposed: boolean;
  leaseClosed: boolean;
}
let nextSource = 1;

/** Scene-side source owner. Fetches use existing server admission and optional persistent `SceneResourceCache`; decoding/meshing runs only in Resource Worker. */
export class TerrainRgbSourceLoader implements CachePolicyConsumer {
  private readonly _loads = new Map<number, Load>();
  private readonly _blobs = new Map<string, Blob>();
  private readonly _sharedBlobs = new Map<string, SharedBlobEntry>();
  private _bytes = 0;
  private _nextId = 1;
  private readonly _sourceId = nextSource++;
  private _closed = false;
  private _cacheBinding: CacheBinding | undefined;
  private _onCacheInvalidated: (() => void) | undefined;
  private _cacheGeneration = 0;
  /**
   * @param resources Existing direct channel and publication budget.
   * @param source Immutable creation-time source configuration.
   */
  constructor(
    private readonly resources: ResourceClient,
    private readonly source: TerrainRgbConfiguration
  ) {}
  /**
   * Bind this terrain source to MapZeta's persistent `SceneResourceCache` (`category: 'terrain'`).
   * Bytes are accepted into persistent storage only after real PNG decoding succeeds.
   */
  bindPersistentCache(binding: CacheBinding, onInvalidated?: () => void): void {
    if (this._closed) {
      throw new Error('Terrain-RGB source retired.');
    }
    if (this._cacheBinding !== undefined) {
      throw new Error('An active Terrain-RGB source cannot be rebound to a persistent cache.');
    }
    this._cacheBinding = binding;
    this._onCacheInvalidated = onInvalidated;
  }
  /**
   * Invoked by `SceneResourceCache` upon explicit invalidation/checkForUpdates: clears RAM blob cache,
   * cancels in-flight cached fetches, and notifies the owning globe to refresh invalidated tiles.
   */
  invalidateCache(): void {
    if (this._closed) {
      return;
    }
    this._cacheGeneration++;
    this._blobs.clear();
    this._bytes = 0;
    for (const id of [...this._loads.keys()]) {
      this._cancel(id);
    }
    this._disposeAllSharedBlobs();
    this._onCacheInvalidated?.();
  }
  /** Load one tile with shared in-flight/unsettled PNG deduplication across concurrent tiles.
   * @param tile Prepared geographic address/radii.
   * @param priority Existing spatial priority.
   * @returns Cancellable source operation; no GPU objects or frame scheduling are owned here.
   * @throws Error if this source has retired.
   */
  load(tile: EllipsoidTileRequest, priority: number): ResourceOperation<TerrainRgbMesh> {
    if (this._closed) {
      throw new Error('Terrain-RGB source retired.');
    }
    const id = this._nextId++;
    let resolve!: (mesh: TerrainRgbMesh) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<TerrainRgbMesh>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const load: Load = {
      id,
      controller: new AbortController(),
      resolve,
      reject,
      entries: new Set(),
      current: undefined,
      priority,
    };
    this._loads.set(id, load);
    void this._run(load, tile);
    return {
      id,
      promise,
      cancel: () => this._cancel(id),
      setPriority: (value: number) => {
        if (load.priority !== value) {
          load.priority = value;
          load.current?.setPriority(value);
          for (const entry of load.entries) {
            this._recomputeEntryPriority(entry);
          }
        }
      },
    };
  }
  /**
   * @returns No value; cancellation rejects callers now while native tails keep the original ResourceClient credits.
   */
  destroy(): void {
    this._closed = true;
    for (const id of [...this._loads.keys()]) {
      this._cancel(id);
    }
    this._disposeAllSharedBlobs();
    this._blobs.clear();
    this._bytes = 0;
    this._cacheBinding = undefined;
    this._onCacheInvalidated = undefined;
  }
  /**
   * @private Fetch complete PNG dependencies before admitting a CPU job; one-credit resource channels fall back to sequential fetches so they cannot deadlock.
   */
  private async _run(load: Load, tile: EllipsoidTileRequest): Promise<void> {
    const cacheBinding = this._cacheBinding;
    const generation = this._cacheGeneration;
    try {
      const plan = planTerrainRgbTile(tile, this.source);
      const tiles: TerrainRgbPreparationRequest['tiles'][number][] = new Array(plan.tiles.length);
      const maxParallel =
        typeof this.resources.maximumRequests === 'number' && this.resources.maximumRequests >= 4 ? 4 : 1;
      if (maxParallel === 1 || plan.tiles.length <= 1) {
        for (let i = 0; i < plan.tiles.length; i++) {
          tiles[i] = await this._loadDependency(load, plan.sourceLevel, plan.tiles[i]!, generation, cacheBinding);
        }
      } else {
        let nextIndex = 0;
        let firstError: unknown;
        let hasError = false;
        const workerCount = Math.min(maxParallel, plan.tiles.length);
        const workers: Promise<void>[] = [];
        for (let w = 0; w < workerCount; w++) {
          workers.push(
            (async () => {
              while (!hasError && this._loads.has(load.id) && !this._closed && generation === this._cacheGeneration) {
                const index = nextIndex++;
                if (index >= plan.tiles.length) {
                  return;
                }
                try {
                  tiles[index] = await this._loadDependency(
                    load,
                    plan.sourceLevel,
                    plan.tiles[index]!,
                    generation,
                    cacheBinding
                  );
                } catch (error) {
                  if (!hasError) {
                    hasError = true;
                    firstError = error;
                    load.controller.abort(error);
                  }
                  return;
                }
              }
            })()
          );
        }
        await Promise.all(workers);
        if (hasError) {
          throw firstError;
        }
      }
      if (!this._loads.has(load.id) || this._closed || generation !== this._cacheGeneration) {
        return;
      }
      const operation = this.resources.requestTerrainRgb(
        { ...tile, source: this.source, plan, tiles },
        load.priority
      );
      load.current = operation;
      const mesh = await operation.promise;
      const stillValid = !this._closed && this._loads.has(load.id) && generation === this._cacheGeneration;
      if (stillValid && load.entries.size > 0) {
        await Promise.all([...load.entries].map((entry) => this._acceptValidatedEntry(entry)));
      }
      if (this._loads.delete(load.id)) {
        load.resolve(mesh);
      }
    } catch (error) {
      if (this._loads.delete(load.id)) {
        load.reject(error);
      }
    } finally {
      for (const entry of [...load.entries]) {
        this._releaseConsumer(entry, load);
      }
      load.entries.clear();
      load.current = undefined;
    }
  }
  /**
   * @private Acquire one PNG dependency via RAM LRU or shared in-flight/unsettled table so concurrent tiles never duplicate HTTP or IndexedDB reads.
   */
  private async _loadDependency(
    load: Load,
    sourceLevel: number,
    address: TerrainRgbAddress,
    generation: number,
    cacheBinding: CacheBinding | undefined
  ): Promise<TerrainRgbPreparationRequest['tiles'][number]> {
    if (!this._loads.has(load.id) || this._closed || generation !== this._cacheGeneration) {
      throw new DOMException('Terrain-RGB loading aborted.', 'AbortError');
    }
    const y = this.source.scheme === 'xyz' ? address.y : 2 ** sourceLevel - address.y - 1;
    const url = this.source.url
      .replaceAll('{z}', String(sourceLevel))
      .replaceAll('{x}', String(address.x))
      .replaceAll('{y}', String(y));
    const key = `terrainRgb:${this._sourceId}:${generation}:${url}`;
    const cached = this._blobs.get(key);
    if (cached !== undefined) {
      this._blobs.delete(key);
      this._blobs.set(key, cached);
      return { ...address, key, blob: cached };
    }
    const existing = this._sharedBlobs.get(key);
    if (
      existing !== undefined &&
      !existing.disposed &&
      !existing.failed &&
      existing.generation === generation
    ) {
      existing.consumers.add(load.id);
      load.entries.add(existing);
      this._recomputeEntryPriority(existing);
      const blob =
        existing.blob !== undefined
          ? existing.blob
          : await _awaitWithAbort(existing.promise, load.controller.signal);
      if (!this._loads.has(load.id) || this._closed || generation !== this._cacheGeneration) {
        throw new DOMException('Terrain-RGB loading aborted.', 'AbortError');
      }
      return { ...address, key, blob };
    }
    const controller = new AbortController();
    const entry: SharedBlobEntry = {
      key,
      generation,
      cacheBinding,
      consumers: new Set([load.id]),
      controller,
      promise: undefined as unknown as Promise<Blob>,
      operation: undefined,
      priority: load.priority,
      blob: undefined,
      fetched: false,
      failed: false,
      accepting: false,
      settled: false,
      disposed: false,
      leaseClosed: false,
    };
    entry.promise = this._fetchSharedEntry(entry, url);
    // Prevent unhandled rejection when all consumers abort before underlying transport settles.
    entry.promise.catch(() => {});
    this._sharedBlobs.set(key, entry);
    load.entries.add(entry);
    const blob = await _awaitWithAbort(entry.promise, load.controller.signal);
    if (!this._loads.has(load.id) || this._closed || generation !== this._cacheGeneration) {
      throw new DOMException('Terrain-RGB loading aborted.', 'AbortError');
    }
    return { ...address, key, blob };
  }
  /**
   * @private Execute one canonical fetch (via persistent cache or uncached transport) for a shared URL entry.
   */
  private async _fetchSharedEntry(entry: SharedBlobEntry, url: string): Promise<Blob> {
    try {
      const request = this.resources.resolveRequest(readFetchRequest({ url, responseType: 'blob' }));
      const blob =
        entry.cacheBinding !== undefined
          ? await this._fetchCachedBlob(entry.cacheBinding, request.url, entry)
          : await this._fetchDirectBlob(request, entry);
      entry.operation = undefined;
      entry.fetched = true;
      if (blob.size > 8 * 1024 * 1024) {
        entry.blob = blob;
        this._rejectLeaseOnce(entry);
        entry.blob = undefined;
        throw new Error('Terrain-RGB PNG exceeds 8 MiB.');
      }
      if (
        entry.disposed ||
        this._closed ||
        entry.generation !== this._cacheGeneration ||
        entry.consumers.size === 0
      ) {
        entry.blob = blob;
        this._rejectLeaseOnce(entry);
        entry.blob = undefined;
        throw new DOMException('Terrain-RGB loading aborted.', 'AbortError');
      }
      entry.blob = blob;
      return blob;
    } catch (error) {
      entry.operation = undefined;
      entry.failed = true;
      entry.disposed = true;
      if (this._sharedBlobs.get(entry.key) === entry) {
        this._sharedBlobs.delete(entry.key);
      }
      throw error;
    }
  }
  /**
   * @private Acquire one persisted/HTTP Blob through `SceneResourceCache` with bounded transient retries.
   */
  private async _fetchCachedBlob(
    binding: CacheBinding,
    url: string,
    entry: SharedBlobEntry
  ): Promise<Blob> {
    const signal = entry.controller.signal;
    for (let attempt = 0; ; attempt++) {
      try {
        const operation = binding.requestOperation(
          { url, responseType: 'blob', shareKey: entry.key, signal },
          entry.priority
        );
        entry.operation = operation;
        return await operation.promise;
      } catch (error) {
        if (
          attempt >= DEFAULT_TRANSIENT_RETRY_ATTEMPTS ||
          signal.aborted ||
          entry.disposed ||
          this._closed ||
          entry.consumers.size === 0 ||
          !isTransientRequestError(error)
        ) {
          throw error;
        }
        const okToRetry = await sleepWithAbort(transientRetryDelayMs(attempt), signal);
        if (!okToRetry || entry.disposed || this._closed || entry.consumers.size === 0) {
          throw error;
        }
      }
    }
  }
  /**
   * @private Acquire one uncached Blob via ResourceClient with the shared transient retry policy.
   */
  private async _fetchDirectBlob(
    request: ReturnType<ResourceClient['resolveRequest']>,
    entry: SharedBlobEntry
  ): Promise<Blob> {
    const operation = this.resources.fetchPrepared(
      request,
      entry.key,
      entry.priority,
      DEFAULT_TRANSIENT_RETRY_POLICY
    );
    entry.operation = operation;
    return (await operation.promise) as Blob;
  }
  /**
   * @private Promote a validated PNG entry from `_sharedBlobs` into persistent IndexedDB + RAM LRU atomically with zero re-fetch gap.
   */
  private async _acceptValidatedEntry(entry: SharedBlobEntry): Promise<void> {
    if (entry.settled || entry.disposed || entry.accepting || entry.blob === undefined) {
      return;
    }
    entry.accepting = true;
    const blob = entry.blob;
    const binding = entry.cacheBinding;
    try {
      if (binding === undefined) {
        if (!this._closed && entry.generation === this._cacheGeneration) {
          this._rememberBlob(entry.key, blob);
        }
        return;
      }
      let accept = false;
      if (!this._closed && entry.generation === this._cacheGeneration) {
        try {
          accept =
            (await binding.current(blob)) &&
            !this._closed &&
            entry.generation === this._cacheGeneration &&
            !entry.leaseClosed;
        } catch {
          accept = false;
        }
      }
      if (accept) {
        this._acceptLeaseOnce(entry);
        this._rememberBlob(entry.key, blob);
      } else {
        this._rejectLeaseOnce(entry);
      }
    } finally {
      entry.settled = true;
      entry.disposed = true;
      entry.blob = undefined;
      if (this._sharedBlobs.get(entry.key) === entry) {
        this._sharedBlobs.delete(entry.key);
      }
    }
  }
  /**
   * @private Detach one tile load from a shared PNG entry; abort or reject the underlying lease only when the last consumer leaves unvalidated.
   */
  private _releaseConsumer(entry: SharedBlobEntry, load: Load): void {
    load.entries.delete(entry);
    if (!entry.consumers.delete(load.id)) {
      return;
    }
    if (entry.consumers.size > 0) {
      this._recomputeEntryPriority(entry);
      return;
    }
    if (entry.settled || entry.accepting || entry.disposed) {
      return;
    }
    entry.disposed = true;
    if (this._sharedBlobs.get(entry.key) === entry) {
      this._sharedBlobs.delete(entry.key);
    }
    if (!entry.fetched) {
      entry.controller.abort(new DOMException('Terrain-RGB loading aborted.', 'AbortError'));
      entry.operation?.cancel();
      entry.operation = undefined;
    } else {
      this._rejectLeaseOnce(entry);
      entry.blob = undefined;
    }
  }
  /**
   * @private Maintain best (lowest) spatial priority across all live consumers of a pending shared PNG.
   */
  private _recomputeEntryPriority(entry: SharedBlobEntry): void {
    if (entry.fetched || entry.disposed || entry.consumers.size === 0) {
      return;
    }
    let best = Number.POSITIVE_INFINITY;
    for (const id of entry.consumers) {
      const consumer = this._loads.get(id);
      if (consumer !== undefined && consumer.priority < best) {
        best = consumer.priority;
      }
    }
    if (Number.isFinite(best) && best !== entry.priority) {
      entry.priority = best;
      entry.operation?.setPriority(best);
    }
  }
  /**
   * @private Force-retire every outstanding shared entry on invalidation or loader destruction.
   */
  private _disposeAllSharedBlobs(): void {
    for (const entry of [...this._sharedBlobs.values()]) {
      entry.disposed = true;
      entry.consumers.clear();
      if (!entry.fetched) {
        entry.controller.abort(new DOMException('Terrain-RGB loading aborted.', 'AbortError'));
        entry.operation?.cancel();
        entry.operation = undefined;
      } else if (!entry.settled) {
        this._rejectLeaseOnce(entry);
        entry.blob = undefined;
      }
    }
    this._sharedBlobs.clear();
  }
  private _acceptLeaseOnce(entry: SharedBlobEntry): void {
    if (!entry.leaseClosed && entry.cacheBinding !== undefined && entry.blob !== undefined) {
      entry.leaseClosed = true;
      entry.cacheBinding.accept(entry.blob);
      entry.cacheBinding.release(entry.blob);
    }
  }
  private _rejectLeaseOnce(entry: SharedBlobEntry): void {
    if (!entry.leaseClosed && entry.cacheBinding !== undefined && entry.blob !== undefined) {
      entry.leaseClosed = true;
      entry.cacheBinding.reject(entry.blob);
    }
  }
  /**
   * @private Retain validated source PNG Blobs in a bounded 16 MiB RAM LRU for zero-copy halo reuse across adjacent tiles.
   */
  private _rememberBlob(key: string, blob: Blob): void {
    while (this._bytes + blob.size > 16 * 1024 * 1024 && this._blobs.size !== 0) {
      const oldest = this._blobs.keys().next().value!;
      this._bytes -= this._blobs.get(oldest)!.size;
      this._blobs.delete(oldest);
    }
    const previous = this._blobs.get(key);
    if (previous !== undefined) {
      this._bytes -= previous.size;
    }
    this._blobs.set(key, blob);
    this._bytes += blob.size;
  }
  /**
   * @private The owner map distinguishes real cancellation from late completion without an extra RPC or timer.
   */
  private _cancel(id: number): void {
    const load = this._loads.get(id);
    if (load === undefined) {
      return;
    }
    this._loads.delete(id);
    load.controller.abort(new DOMException('Terrain-RGB loading aborted.', 'AbortError'));
    load.current?.cancel();
    for (const entry of [...load.entries]) {
      this._releaseConsumer(entry, load);
    }
    load.entries.clear();
    load.reject(new DOMException('Terrain-RGB loading aborted.', 'AbortError'));
  }
}

/**
 * @private Race a shared dependency promise against one consumer's AbortSignal without leaking listeners.
 */
function _awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Terrain-RGB loading aborted.', 'AbortError')
    );
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason ?? new DOMException('Terrain-RGB loading aborted.', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}
