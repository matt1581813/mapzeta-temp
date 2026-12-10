import { readModelRequest } from '../../shared/data/ResourceRequest.js';
import type { FetchRequest, ResourceRetryPolicy } from '../../shared/data/ResourceRequest.js';
import { readRequestPriority } from '../../shared/data/readRequestPriority.js';
import type { ModelAssetData } from '../../shared/data/ModelAsset.js';
import type { ModelPreparationResult } from '../../shared/data/ModelPreparation.js';
import type { ResourceClient, ResourceOperation } from './ResourceClient.js';
import type { CacheBinding } from './CacheByteClient.js';

/** Persistent cache policy for one model load: root plus every external buffer are read through the binding. */
export interface ModelCacheUse {
  readonly binding: CacheBinding;
  /** Replaces the root URL in the cache key. */ readonly cacheKey: string | undefined;
}

interface Loading {
  readonly id: number;
  readonly request: FetchRequest;
  readonly shareKey: string | undefined;
  readonly retry: ResourceRetryPolicy | undefined;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  readonly resolve: (asset: ModelAssetData) => void;
  readonly reject: (error: unknown) => void;
  priority: number;
  cancelled: boolean;
  current: ResourceOperation<unknown> | undefined;
  readonly cache: ModelCacheUse | undefined;
  /** Bytes borrowed from the cache binding; accepted together only after the complete asset is prepared. */
  readonly borrowed: Blob[];
}

/** Scene-local model-content owner. HTTP stays scheduled here; parsing/geometry remain in the sole Resource Worker. */
export class ModelSourceLoader {
  private readonly _resources: ResourceClient;
  private readonly _pending = new Map<number, Loading>();
  private _nextId = 1;
  private _closed = false;

  /**
   * @param resources Existing direct resource connection; it retains all native/server/publication ownership.
   */
  constructor(resources: ResourceClient) {
    this._resources = resources;
  }
  /** Explicit owner counters; no per-frame content snapshot or RPC. */
  get diagnostics() {
    return {
      pending: this._pending.size,
      closed: this._closed,
      maximumPending: this._resources.maximumRequests,
    };
  }

  /**
   * Load one static model using prepared HTTP, external dependency scheduling and native CPU geometry preparation.
   * @param options New URL/GET headers/credentials/cache/signal, optional shareKey and finite Scene-local retry policy.
   * @param priority Optional finite waiting-work priority; smaller values run first.
   * @param cache Optional persistent cache policy binding for the root and its external buffers.
   * @returns Stable source-operation id/Promise/cancel/update handle. Geographic placement and GPU resources are separate render-owner work.
   * @throws Error for closed/source capacity or malformed new request configuration.
   */
  load(options: unknown, priority?: number, cache?: ModelCacheUse): ResourceOperation<ModelAssetData> {
    if (this._closed) {
      throw new Error('Model source loader was destroyed.');
    }
    const prepared = readModelRequest(options);
    const value = readRequestPriority(priority);
    const request = this._resources.resolveRequest(prepared.request);
    if (this._pending.size >= this._resources.maximumRequests) {
      const error = new Error('Model loading-owner capacity is full.');
      error.name = 'ResourceCapacityError';
      throw error;
    }
    const id = this._nextId++;
    let resolve!: (asset: ModelAssetData) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<ModelAssetData>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    /** A retained handle keeps the owner/id only, never the root Blob, prepared asset or loading record. */
    const cancel = (): void => this._cancel(id);
    /** New external priority is checked once; internal child updates consume its prepared scalar. */
    const setPriority = (priority: number): void => this._setPriority(id, readRequestPriority(priority));
    const entry: Loading = {
      id,
      request: Object.freeze({ ...request, signal: undefined }),
      shareKey: prepared.shareKey,
      retry: prepared.retry,
      signal: request.signal,
      onAbort: cancel,
      resolve,
      reject,
      priority: value,
      cancelled: false,
      current: undefined,
      cache,
      borrowed: [],
    };
    this._pending.set(id, entry);
    if (request.signal?.aborted) {
      this._cancel(id);
    } else {
      request.signal?.addEventListener('abort', cancel, { once: true });
      void this._run(entry);
    }
    return Object.freeze({ id, promise, cancel, setPriority });
  }

  /**
   * @param reason Optional source-owner teardown cause.
   * @returns No value; cancels its current children without closing the shared resource connection.
   */
  destroy(reason: unknown = new Error('Model source loader was destroyed.')): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    for (const entry of this._pending.values()) {
      this._cancel(entry.id, reason);
    }
  }

  /**
   * @private Every await can cross real cancellation; check that lifetime before creating another child or publishing the asset.
   */
  private async _run(entry: Loading): Promise<void> {
    try {
      const source = await this._fetch(entry, entry.request, entry.cache?.cacheKey);
      if (entry.cancelled) {
        return;
      }
      let result = await this._prepare(entry, source);
      if (entry.cancelled) {
        return;
      }
      if (result.kind === 'dependencies') {
        const buffers: (Blob | undefined)[] = [];
        const byUrl = new Map<string, Blob>();
        for (const dependency of result.dependencies) {
          const url = new URL(dependency.uri, entry.request.url).href;
          let blob = byUrl.get(url);
          if (blob === undefined) {
            blob = await this._fetch(entry, Object.freeze({ ...entry.request, url }));
            if (entry.cancelled) {
              return;
            }
            byUrl.set(url, blob);
          }
          buffers[dependency.index] = blob;
        }
        result = await this._prepare(entry, source, Object.freeze(buffers));
        if (entry.cancelled) {
          return;
        }
        if (result.kind !== 'asset') {
          throw new Error('Model preparation still requires external buffer bytes.');
        }
      }
      this._finish(entry, true, result.asset);
    } catch (error) {
      this._finish(entry, false, error);
    } finally {
      entry.current = undefined;
    }
  }
  /**
   * @private Real fetches use the already admitted immutable request and existing sharing/retry/server limits; no field recapture.
   */
  private async _fetch(entry: Loading, request: FetchRequest, cacheKey?: string): Promise<Blob> {
    if (entry.cache !== undefined) {
      return await this._fetchCached(entry, entry.cache.binding, request, cacheKey);
    }
    const operation = this._resources.fetchPrepared(request, entry.shareKey, entry.priority, entry.retry);
    entry.current = operation;
    const blob = await operation.promise;
    if (!(blob instanceof Blob)) {
      throw new Error('Model HTTP body must contain Blob bytes.');
    }
    return blob;
  }
  /**
   * @private Policy-backed GET with the same finite retry decisions as the uncached path; each attempt is a fresh cache request.
   */
  private async _fetchCached(
    entry: Loading,
    binding: CacheBinding,
    request: FetchRequest,
    cacheKey: string | undefined
  ): Promise<Blob> {
    for (let attempt = 0; ;) {
      const operation = binding.requestOperation(
        {
          ...request,
          ...(entry.shareKey === undefined ? {} : { shareKey: entry.shareKey }),
          ...(cacheKey === undefined ? {} : { cacheKey }),
        },
        entry.priority
      );
      entry.current = operation;
      try {
        const blob = await operation.promise;
        if (entry.cancelled) {
          binding.reject(blob);
          throw new DOMException('Model loading was aborted.', 'AbortError');
        }
        entry.borrowed.push(blob);
        return blob;
      } catch (error) {
        const retry = entry.retry;
        if (entry.cancelled || retry === undefined || attempt >= retry.retryAttempts) {
          throw error;
        }
        attempt++;
        const approved = await retry.retryCallback(
          { url: request.url, retryCount: attempt, retryAttempts: retry.retryAttempts },
          error
        );
        if (entry.cancelled) {
          throw new DOMException('Model loading was aborted.', 'AbortError');
        }
        if (!approved) {
          throw error;
        }
      }
    }
  }
  /**
   * @private Both metadata discovery and geometry preparation use the real bounded native/publication channel.
   */
  private async _prepare(
    entry: Loading,
    source: Blob,
    buffers?: readonly (Blob | undefined)[]
  ): Promise<ModelPreparationResult> {
    const operation = this._resources.requestModelPreparation({ source, buffers }, entry.priority);
    entry.current = operation;
    return await operation.promise;
  }
  /**
   * @private A source cancellation is terminal now; its child's real native tail retains the existing channel credits.
   */
  private _cancel(
    id: number,
    reason: unknown = new DOMException('Model loading was aborted.', 'AbortError')
  ): void {
    const entry = this._pending.get(id);
    if (entry === undefined) {
      return;
    }
    entry.cancelled = true;
    entry.current?.cancel();
    this._finish(entry, false, reason);
  }
  /**
   * @private Actual priority changes update the current child and are reused by subsequent stages without callbacks/RPC polling.
   */
  private _setPriority(id: number, priority: number): void {
    const entry = this._pending.get(id);
    if (entry === undefined || entry.priority === priority) {
      return;
    }
    entry.priority = priority;
    if (entry.current !== undefined) {
      this._resources.setPreparedPriority(entry.current.id, priority);
    }
  }
  /**
   * @private Cancellation and a late child rejection can both reach here; the actual owner-map removal settles listeners/Promise exactly once.
   */
  private _finish(entry: Loading, success: boolean, value: unknown): void {
    if (!this._pending.delete(entry.id)) {
      return;
    }
    entry.signal?.removeEventListener('abort', entry.onAbort);
    entry.current = undefined;
    this._settleBorrowed(entry, success);
    if (success) {
      entry.resolve(value as ModelAssetData);
    } else {
      entry.reject(value);
    }
  }
  /**
   * @private The asset is persisted all-or-nothing: accept every borrowed body after preparation succeeds, otherwise discard them all.
   */
  private _settleBorrowed(entry: Loading, success: boolean): void {
    const binding = entry.cache?.binding;
    if (binding === undefined) {
      return;
    }
    for (const blob of entry.borrowed) {
      if (success) {
        binding.accept(blob);
        binding.release(blob);
      } else {
        binding.reject(blob);
      }
    }
    entry.borrowed.length = 0;
  }
}
