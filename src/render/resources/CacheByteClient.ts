import { readBlobCacheRequest, readCacheIdentifier } from '../../shared/data/CacheConfiguration.js';
import { sameBlobTransport } from '../../shared/data/ResourceRequest.js';
import type {
  CacheBorrowedResult,
  CacheFetchRequest,
  CacheLeaseIdentity,
} from '../../shared/data/CacheData.js';
import type { ResourceClient, ResourceOperation } from './ResourceClient.js';
import type { CacheClient } from './CacheClient.js';
import { readRequestPriority, minimumRequestPriority } from '../../shared/data/readRequestPriority.js';

/** Explicit receiver-local Blob consumption; no native cache proof or GPU object is mirrored here. */
export interface CacheBinding {
  readonly sourceId: string;
  request(options: unknown, priority?: number): Promise<Blob>;
  requestOperation(
    options: unknown,
    priority?: number,
    onProgress?: (loadedBytes: number, totalBytes: number) => void
  ): ResourceOperation<Blob>;
  current(blob: Blob): Promise<boolean>;
  ticketIdentity(blob: Blob): CacheLeaseIdentity | undefined;
  isCacheHit?(blob: Blob): boolean;
  accept(blob: Blob): void;
  reject(blob: Blob): void;
  release(blob: Blob): void;
}
interface Waiting {
  readonly id: number;
  readonly promise: Promise<Blob>;
  entry: Entry | undefined;
  lease: Lease | undefined;
  priority: number;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  readonly resolve: (blob: Blob) => void;
  readonly reject: (error: unknown) => void;
  readonly onProgress: ((loadedBytes: number, totalBytes: number) => void) | undefined;
}
interface Entry {
  readonly sourceId: string;
  readonly key: string | undefined;
  readonly request: CacheFetchRequest;
  readonly operation: ResourceOperation<unknown>;
  readonly subscribers: Set<Waiting>;
  priority: number;
  settled: boolean;
}
interface CurrentBatch {
  readonly promise: Promise<boolean>;
  readonly resolve: (valid: boolean) => void;
  readonly reject: (error: unknown) => void;
}
interface Receipt {
  readonly sourceId: string;
  readonly requestId: number;
  readonly identity: CacheLeaseIdentity;
  readonly fromCache: boolean;
  references: number;
  accepted: boolean;
  terminal: boolean;
  allCancelled: boolean;
  batch: CurrentBatch | undefined;
}
interface Lease {
  readonly shared: Receipt;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  terminal: boolean;
}
let nextConnectionIdentity = 0;

/** Own pending byte subscribers and delivered leases separately from short control requests, so full bytes cannot block release/current controls. */
export class CacheByteClient {
  private readonly _resources: ResourceClient;
  private readonly _cache: CacheClient;
  private readonly _connectionIdentity = ++nextConnectionIdentity;
  private readonly _pending = new WeakMap<Blob, Lease>();
  private readonly _leases = new Set<Lease>();
  private readonly _inflight = new Map<string, Set<Entry>>();
  private readonly _unsettled = new Set<Entry>();
  private readonly _currents = new Set<ResourceOperation<unknown>>();
  private readonly _sourceRevisions = new Map<string, number>();
  private _partitionRevision = 0;
  private _owners = 0;
  private _sequence = 0;

  /**
   * @param resources Existing direct channel/admission.
   * @param cache Lifetime/control owner for this one native partition.
   */
  constructor(resources: ResourceClient, cache: CacheClient) {
    this._resources = resources;
    this._cache = cache;
  }
  /** Explicit local ledgers; no per-frame allocation or RPC. */
  get diagnostics() {
    return {
      leases: this._leases.size,
      unsettled: this._unsettled.size,
      owners: this._owners,
      currentRequests: this._currents.size,
    };
  }
  /**
   * @param sourceId New source identity, admitted once when producing the stable binding.
   * @returns Local request/current/accept/release methods.
   * @throws Invalid source or closed owner.
   */
  createSourceBinding(sourceId: string): CacheBinding {
    readCacheIdentifier(sourceId, 'sourceId');
    this._cache.requireActive();
    const owner = this;
    return {
      sourceId,
      /** Start one scheduled GET Blob request; immutable key+transport may share its native work. */
      request(options: unknown, priority?: number): Promise<Blob> {
        return owner._request(sourceId, options, priority);
      },
      /** Optional local command handle for changing pending demand; its id is a subscriber identity in this cache connection. */
      requestOperation(
        options: unknown,
        priority?: number,
        onProgress?: (loadedBytes: number, totalBytes: number) => void
      ): ResourceOperation<Blob> {
        return owner._operation(sourceId, options, priority, onProgress);
      },
      /** Verify a fresh native fence and the local lifetime/revision after the await. */
      current(blob: Blob): Promise<boolean> {
        return owner._current(sourceId, blob);
      },
      /** Reuse the stable generation identity, never a cached validity answer. */
      ticketIdentity(blob: Blob): CacheLeaseIdentity | undefined {
        const lease = owner._pending.get(blob);
        return lease !== undefined &&
          !lease.terminal &&
          !lease.shared.terminal &&
          lease.shared.sourceId === sourceId &&
          owner._cache.active
          ? lease.shared.identity
          : undefined;
      },
      /** True when this borrowed payload was satisfied from persistent storage instead of HTTP. */
      isCacheHit(blob: Blob): boolean {
        const lease = owner._pending.get(blob);
        return lease !== undefined && lease.shared.sourceId === sourceId && lease.shared.fromCache;
      },
      /** Begin best-effort persistence at most once per shared receipt, retaining its consumption lease. */
      accept(blob: Blob): void {
        owner._accept(sourceId, blob);
      },
      /** Discard without accepting bytes; the final consumer sends one release. */
      reject(blob: Blob): void {
        owner._release(sourceId, blob);
      },
      /** Finish byte consumption without aborting an already accepted write. */
      release(blob: Blob): void {
        owner._release(sourceId, blob);
      },
    };
  }
  /**
   * @internal
   * @param sourceId Committed invalidation scope.
   * @returns No value; isolates only future joins and fences outstanding current calls.
   */
  invalidate(sourceId: string | undefined): void {
    for (const entry of this._unsettled) {
      if (sourceId === undefined || entry.sourceId === sourceId) {
        this._isolate(entry);
      }
    }
    if (sourceId === undefined) {
      this._partitionRevision++;
    } else {
      this._sourceRevisions.set(sourceId, (this._sourceRevisions.get(sourceId) ?? 0) + 1);
    }
  }
  /**
   * @internal
   * @param error Original closure/failure.
   * @returns No value; aborts every pending owner and retires delivered leases exactly once.
   */
  close(error: unknown): void {
    for (const entry of this._unsettled) {
      entry.settled = true;
      this._isolate(entry);
      for (const subscriber of entry.subscribers) {
        this._detach(subscriber, true);
        subscriber.reject(error);
      }
      entry.operation.cancel();
    }
    this._unsettled.clear();
    for (const lease of this._leases) {
      this._retire(lease, true);
    }
    for (const operation of this._currents) {
      operation.cancel();
    }
    this._currents.clear();
    this._sourceRevisions.clear();
  }

  /**
   * @private New requests consume a bounded logical byte owner until cancellation, untracked delivery or explicit final consumption.
   */
  private async _request(sourceId: string, options: unknown, priority: number | undefined): Promise<Blob> {
    return await this._subscribe(sourceId, options, priority).promise;
  }
  /**
   * @private Only callers requesting a command handle allocate this wrapper; the original Promise API retains its original allocation path.
   */
  private _operation(
    sourceId: string,
    options: unknown,
    priority: number | undefined,
    onProgress?: (loadedBytes: number, totalBytes: number) => void
  ): ResourceOperation<Blob> {
    const subscriber = this._subscribe(sourceId, options, priority, onProgress);
    return Object.freeze({
      id: subscriber.id,
      promise: subscriber.promise,
      cancel: subscriber.onAbort,
      /** New external values are admitted here; settled subscriber records no longer retain the canonical result/operation. */
      setPriority: (value: number): void => this._setPriority(subscriber, readRequestPriority(value)),
    });
  }
  /**
   * @private Prepare one real subscriber before any await; a canonical request has the best live subscriber priority.
   */
  private _subscribe(
    sourceId: string,
    options: unknown,
    value: number | undefined,
    onProgress?: (loadedBytes: number, totalBytes: number) => void
  ): Waiting {
    const priority = readRequestPriority(value);
    const request = this._resources.resolveRequest(readBlobCacheRequest(options));
    request.signal?.throwIfAborted();
    this._cache.requireActive();
    if (this._owners >= this._resources.maximumRequests) {
      const error = new Error('Resource cache byte-owner capacity is full.');
      error.name = 'ResourceCapacityError';
      throw error;
    }
    let entry: Entry | undefined;
    const key = request.shareKey;
    const group = key === undefined ? undefined : this._inflight.get(key);
    if (group !== undefined) {
      for (const candidate of group) {
        if (candidate.sourceId === sourceId && sameBlobTransport(candidate.request, request)) {
          entry = candidate;
          break;
        }
      }
    }
    if (entry === undefined) {
      const { signal: _, ...wire } = request;
      const subscribers = new Set<Waiting>();
      const operation = this._resources.requestCachedBlob(
        { action: 'request', cacheId: this._cache.id, sourceId, request: wire },
        request,
        priority,
        (loadedBytes, totalBytes) => {
          for (const sub of subscribers) {
            sub.onProgress?.(loadedBytes, totalBytes);
          }
        }
      );
      entry = { sourceId, key, request, operation, subscribers, priority, settled: false };
      this._unsettled.add(entry);
      if (key !== undefined) {
        let owners = this._inflight.get(key);
        if (owners === undefined) {
          owners = new Set();
          this._inflight.set(key, owners);
        }
        owners.add(entry);
      }
      const original = entry;
      // Native completion is observed even after every caller cancels; ResourceClient releases tracked late replies.
      void operation.promise.then(
        (value) => this._deliver(original, value as CacheBorrowedResult),
        (error) => this._fail(original, error)
      );
    }
    let resolve!: (blob: Blob) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<Blob>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const subscriber: Waiting = {
      id: ++this._sequence,
      promise,
      entry,
      lease: undefined,
      priority,
      signal: request.signal,
      onAbort: () => this._cancel(subscriber),
      resolve,
      reject,
      onProgress,
    };
    entry.subscribers.add(subscriber);
    this._owners++;
    request.signal?.addEventListener('abort', subscriber.onAbort, { once: true });
    if (priority < entry.priority) {
      entry.priority = priority;
      this._resources.setPreparedPriority(entry.operation.id, priority);
    }
    return subscriber;
  }
  /**
   * @private Completed data is never an in-flight cache entry; each subscriber receives its own native Blob wrapper.
   */
  private _deliver(entry: Entry, result: CacheBorrowedResult): void {
    entry.settled = true;
    this._unsettled.delete(entry);
    this._isolate(entry);
    const shared: Receipt | undefined = result.tracked
      ? {
          sourceId: entry.sourceId,
          requestId: entry.operation.id,
          identity: Object.freeze([this._connectionIdentity, ...result.ticketIdentity!] as const),
          fromCache: result.fromCache === true,
          references: 0,
          accepted: false,
          terminal: false,
          allCancelled: true,
          batch: undefined,
        }
      : undefined;
    if (this._cache.closed || entry.subscribers.size === 0) {
      if (shared !== undefined) {
        this._releaseShared(shared);
      }
      for (const subscriber of entry.subscribers) {
        this._detach(subscriber, true);
        subscriber.reject(new Error('Resource cache connection was destroyed.'));
      }
      return;
    }
    let index = 0;
    for (const subscriber of entry.subscribers) {
      const blob = index++ === 0 ? result.blob : result.blob.slice(0, result.blob.size, result.blob.type);
      this._detach(subscriber, shared === undefined);
      if (shared !== undefined) {
        const lease: Lease = {
          shared,
          signal: subscriber.signal,
          onAbort: () => this._retire(lease, true),
          terminal: false,
        };
        subscriber.lease = lease;
        shared.references++;
        this._pending.set(blob, lease);
        this._leases.add(lease);
        lease.signal?.addEventListener('abort', lease.onAbort, { once: true });
      }
      subscriber.resolve(blob);
    }
  }
  /**
   * @private Failure settles remaining subscribers only; a prior cancelled generation cannot remove its replacement.
   */
  private _fail(entry: Entry, error: unknown): void {
    entry.settled = true;
    this._unsettled.delete(entry);
    this._isolate(entry);
    for (const subscriber of entry.subscribers) {
      this._detach(subscriber, true);
      subscriber.reject(error);
    }
  }
  /**
   * @private Detach exactly one waiting owner; delivery can transfer its count to a real consumption lease.
   */
  private _detach(subscriber: Waiting, releaseOwner: boolean): boolean {
    const entry = subscriber.entry;
    if (entry === undefined || !entry.subscribers.delete(subscriber)) {
      return false;
    }
    subscriber.entry = undefined;
    subscriber.signal?.removeEventListener('abort', subscriber.onAbort);
    if (releaseOwner) {
      this._owners--;
    }
    if (!entry.settled && entry.subscribers.size > 0 && subscriber.priority === entry.priority) {
      entry.priority = minimumRequestPriority(entry.subscribers, entry.priority);
      this._resources.setPreparedPriority(entry.operation.id, entry.priority);
    }
    return true;
  }
  /**
   * @private A subscriber's abort cannot cancel another; the final caller stops sharing and cancels native execution.
   */
  private _cancel(subscriber: Waiting): void {
    const entry = subscriber.entry;
    if (entry === undefined) {
      if (subscriber.lease !== undefined) {
        this._retire(subscriber.lease, true);
      }
      return;
    }
    if (!this._detach(subscriber, true)) {
      return;
    }
    subscriber.reject(new DOMException('The operation was aborted.', 'AbortError'));
    if (entry.subscribers.size === 0) {
      this._isolate(entry);
      entry.operation.cancel();
    }
  }
  /**
   * @private Actual changed pending demand repairs the canonical key; an optional retained operation cannot keep the completed canonical Blob alive.
   */
  private _setPriority(subscriber: Waiting, priority: number): void {
    const entry = subscriber.entry;
    if (entry === undefined || subscriber.priority === priority) {
      return;
    }
    const previous = subscriber.priority;
    subscriber.priority = priority;
    if (priority < entry.priority) {
      entry.priority = priority;
    } else if (previous === entry.priority) {
      entry.priority = minimumRequestPriority(entry.subscribers, entry.priority);
    }
    this._resources.setPreparedPriority(entry.operation.id, entry.priority);
  }
  /**
   * @private Identity-based removal preserves newer requests with the same explicit key.
   */
  private _isolate(entry: Entry): void {
    if (entry.key === undefined) {
      return;
    }
    const group = this._inflight.get(entry.key);
    if (group?.delete(entry) && group.size === 0) {
      this._inflight.delete(entry.key);
    }
  }
  /**
   * @private An untracked response needs no native proof; every tracked response rechecks both native and local generations after await.
   */
  private async _current(sourceId: string, blob: Blob): Promise<boolean> {
    const lease = this._pending.get(blob);
    if (lease === undefined) {
      return this._cache.active;
    }
    if (
      lease.terminal ||
      lease.shared.terminal ||
      lease.signal?.aborted ||
      lease.shared.sourceId !== sourceId ||
      !this._cache.active
    ) {
      return false;
    }
    const partition = this._partitionRevision;
    const revision = this._sourceRevisions.get(sourceId);
    try {
      const valid = await this._currentShared(lease.shared);
      return (
        valid &&
        !lease.terminal &&
        !lease.signal?.aborted &&
        this._cache.active &&
        partition === this._partitionRevision &&
        revision === this._sourceRevisions.get(sourceId)
      );
    } catch {
      return false;
    }
  }
  /**
   * @private Only simultaneous callers share a new native check; a later call always starts a fresh cohort.
   */
  private _currentShared(shared: Receipt): Promise<boolean> {
    if (shared.batch !== undefined) {
      return shared.batch.promise;
    }
    let resolve!: (valid: boolean) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<boolean>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const batch: CurrentBatch = { promise, resolve, reject };
    shared.batch = batch;
    queueMicrotask(() => {
      shared.batch = undefined;
      if (shared.terminal || !this._cache.active) {
        batch.resolve(false);
        return;
      }
      let operation: ResourceOperation<unknown>;
      try {
        operation = this._resources.requestCache({
          action: 'current',
          cacheId: this._cache.id,
          sourceId: shared.sourceId,
          requestId: shared.requestId,
        });
      } catch (error) {
        batch.reject(error);
        return;
      }
      this._currents.add(operation);
      void operation.promise.then(
        (value) => {
          this._currents.delete(operation);
          batch.resolve(value as boolean);
        },
        (error) => {
          this._currents.delete(operation);
          batch.reject(error);
        }
      );
    });
    return promise;
  }
  /**
   * @private Repeated accepts are one short synchronous notice; proof remains with the native service.
   */
  private _accept(sourceId: string, blob: Blob): void {
    const lease = this._pending.get(blob);
    if (
      !this._cache.active ||
      lease === undefined ||
      lease.terminal ||
      lease.shared.terminal ||
      lease.shared.sourceId !== sourceId ||
      lease.shared.accepted ||
      lease.signal?.aborted
    ) {
      return;
    }
    lease.shared.accepted = true;
    this._resources.notifyCache({
      type: 'cacheNotice',
      notice: 'accept',
      cacheId: this._cache.id,
      sourceId,
      requestId: lease.shared.requestId,
    });
  }
  /**
   * @private Unknown/consumed bytes never send a second terminal notice or revive a receipt.
   */
  private _release(sourceId: string, blob: Blob): void {
    const lease = this._pending.get(blob);
    if (lease !== undefined && lease.shared.sourceId === sourceId) {
      this._retire(lease, false);
    }
  }
  /**
   * @private A final normal consumer preserves accepted writes even if another subscriber cancelled.
   */
  private _retire(lease: Lease, cancelled: boolean): void {
    if (lease.terminal) {
      return;
    }
    lease.terminal = true;
    lease.signal?.removeEventListener('abort', lease.onAbort);
    this._leases.delete(lease);
    this._owners--;
    const shared = lease.shared;
    if (!cancelled) {
      shared.allCancelled = false;
    }
    if (--shared.references === 0) {
      this._releaseShared(shared);
    }
  }
  /**
   * @private The last consumption handle sends one release, without retaining the Blob or waiting for an acknowledgement.
   */
  private _releaseShared(shared: Receipt): void {
    if (shared.terminal) {
      return;
    }
    shared.terminal = true;
    if (this._cache.active && this._resources.active) {
      this._resources.notifyCache({
        type: 'cacheNotice',
        notice: 'release',
        cacheId: this._cache.id,
        sourceId: shared.sourceId,
        requestId: shared.requestId,
        cancelled: shared.allCancelled,
      });
    }
  }
}
