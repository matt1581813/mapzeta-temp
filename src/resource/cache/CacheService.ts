import type { FetchProgressCallback } from '../transport/FetchTransport.js';
import { ResourceBlobCache } from './ResourceBlobCache.js';
import type { BlobCacheBinding } from './ResourceBlobCache.js';
import { MAXIMUM_CACHE_LEASES } from '../../shared/protocol/CacheProtocol.js';
import type { CacheCommand, CacheNotification, CacheNotice } from '../../shared/protocol/CacheProtocol.js';
import type { BlobCacheSource, CacheStatistics, CacheBorrowedResult } from '../../shared/data/CacheData.js';

/** Existing native channel owner; the service emits only committed cache events. */
export interface CacheEventSink {
  sendCacheEvent(event: CacheNotification): void;
}
interface NativeLease {
  readonly blob: Blob;
  readonly binding: BlobCacheBinding;
  readonly sourceId: string;
  readonly controller: AbortController;
}

/** One native partition per direct resource connection; no Scene/provider ownership crosses here. */
export class CacheService {
  readonly id: number;
  private readonly _cache: ResourceBlobCache;
  private readonly _sink: CacheEventSink;
  private readonly _registrations = new Map<unknown, number>();
  private readonly _leases = new Map<number, NativeLease>();
  private readonly _requests = new Set<AbortController>();
  private readonly _removeRegistered: () => void;
  private readonly _removeInvalidated: () => void;
  private _state: 'opening' | 'ready' | 'closed' = 'opening';

  /**
   * @param id Initialize request identity, never reused by the client.
   * @param options Clone-safe partition identity checked by its actual owner.
   * @param sink Direct Resource Worker event capability.
   * @throws Invalid new partition input.
   */
  constructor(id: number, options: unknown, sink: CacheEventSink) {
    this.id = id;
    this._cache = new ResourceBlobCache(options);
    this._sink = sink;
    this._removeRegistered = this._cache.sourceRegistered.addEventListener(this._registered, this);
    this._removeInvalidated = this._cache.invalidated.addEventListener(this._invalidated, this);
  }
  /** Lifetime can change during a native await; do not retain a pre-await ready proof. */
  get closed(): boolean {
    return this._state === 'closed';
  }

  /** This capability stays inside the Resource Worker alongside the MZTT memory owner. */
  tileBinding(sourceId: string): BlobCacheBinding {
    if (this._state !== 'ready') {
      throw new Error('Resource cache connection is not ready or was destroyed.');
    }
    return this._cache.createSourceBinding(sourceId);
  }
  /**
   * @returns Real committed initial stats after native open; not construction readiness.
   * @throws Native open failure or retired owner.
   */
  async initialize(): Promise<CacheStatistics> {
    const stats = await this._getStats();
    if (this._state === 'closed') {
      throw new Error('Resource cache connection was destroyed.');
    }
    this._state = 'ready';
    return stats;
  }
  /**
   * @param requestId Current bounded resource job.
   * @param command Prepared operation envelope.
   * @param controller Actual resource job cancellation, kept alive for a borrowed result.
   * @returns Original native control/byte result.
   * @throws Invalid input, not-ready/retired identity or native storage failure.
   */
  async execute(
    requestId: number,
    command: Exclude<CacheCommand, { action: 'initialize' }>,
    controller: AbortController,
    onProgress?: FetchProgressCallback
  ): Promise<unknown> {
    if (this._state !== 'ready') {
      throw new Error('Resource cache connection is not ready or was destroyed.');
    }
    let result: unknown;
    switch (command.action) {
      case 'configure':
        result = await this._cache.configure(command.policy);
        break;
      case 'register':
        this._registrations.set(command.registration, requestId);
        try {
          result = await this._cache.registerSource(command.registration);
        } finally {
          this._registrations.delete(command.registration);
        }
        break;
      case 'configureSource':
        result = await this._cache.configureSource(command.sourceId, command.policy);
        break;
      case 'invalidate':
        result = await this._cache.invalidate(command.scope);
        break;
      case 'clear':
        result = await this._cache.clear(command.scope);
        break;
      case 'checkUpdates':
        result = await this._cache.checkForUpdates(command.comparison);
        break;
      case 'stats':
        result = await this._getStats(command.sourceId);
        break;
      case 'request':
        result = await this._request(requestId, command.sourceId, command.request, controller, onProgress);
        break;
      case 'current':
        result = await this._current(command.requestId, command.sourceId);
        break;
      case 'destroy':
        await this._destroyAsync();
        return undefined;
    }
    if (this.closed) {
      throw new Error('Resource cache connection was destroyed.');
    }
    return result;
  }

  /**
   * @private Stop new partition work, commit any coalesced deferred access updates, then close storage.
   */
  private async _destroyAsync(): Promise<void> {
    if (this._state === 'closed') {
      return;
    }
    this._retireHandles();
    try {
      await this._cache.flushPendingTouches();
    } catch {
      /* Preserve clean shutdown if native storage is already unavailable. */
    }
    this._cache.destroy();
  }

  /**
   * @returns No value; close only this native partition, preserving its bytes and other runtime work.
   */
  destroy(): void {
    if (this._state === 'closed') {
      return;
    }
    this._retireHandles();
    this._cache.destroy();
  }

  private _retireHandles(): void {
    this._state = 'closed';
    this._removeRegistered();
    this._removeInvalidated();
    this._registrations.clear();
    for (const controller of this._requests) {
      controller.abort();
    }
    for (const lease of this._leases.values()) {
      lease.controller.abort();
      lease.binding.reject(lease.blob);
    }
    this._leases.clear();
  }
  /**
   * @internal
   * @param notice Already-admitted same-partition terminal event.
   * @returns No value; releases strong native Blob references without cancelling accepted writes on ordinary release.
   */
  notify(notice: CacheNotice): void {
    const lease = this._leases.get(notice.requestId);
    if (this.closed || lease === undefined || lease.sourceId !== notice.sourceId) {
      return;
    }
    if (notice.notice === 'accept') {
      lease.binding.accept(lease.blob);
      return;
    }
    if (notice.cancelled) {
      lease.controller.abort();
    }
    lease.binding.release(lease.blob);
    this._leases.delete(notice.requestId);
  }
  /**
   * @private Borrowed results have a bounded native ledger after download completion; no unbounded in-flight or byte-reference queue.
   */
  private async _request(
    requestId: number,
    sourceId: string,
    options: unknown,
    controller: AbortController,
    onProgress?: FetchProgressCallback
  ): Promise<CacheBorrowedResult> {
    if (this._leases.size + this._requests.size >= MAXIMUM_CACHE_LEASES) {
      const error = new Error('Native cache borrowed-result capacity is full.');
      error.name = 'ResourceCapacityError';
      throw error;
    }
    this._requests.add(controller);
    try {
      const binding = this._cache.createSourceBinding(sourceId);
      const blob = await binding.request(
        {
          ...(options as Record<string, unknown>),
          signal: controller.signal,
        },
        onProgress
      );
      if (this.closed || controller.signal.aborted) {
        binding.reject(blob);
        controller.signal.throwIfAborted();
        throw new Error('Resource cache connection was destroyed.');
      }
      const tracked = binding.hasPending(blob);
      if (!tracked) {
        return { blob, requestId, tracked: false };
      }
      this._leases.set(requestId, { blob, binding, sourceId, controller });
      return {
        blob,
        requestId,
        tracked: true,
        ticketIdentity: binding.ticketIdentity(blob)!,
        fromCache: binding.isCacheHit(blob),
      };
    } finally {
      this._requests.delete(controller);
    }
  }
  /**
   * @private An actual native fence may complete after release/cancel; confirm the exact lease still owns the response.
   */
  private async _current(requestId: number, sourceId: string): Promise<boolean> {
    const lease = this._leases.get(requestId);
    if (this.closed || lease === undefined || lease.sourceId !== sourceId) {
      return false;
    }
    const current = await lease.binding.current(lease.blob);
    return (
      current && !this.closed && !lease.controller.signal.aborted && this._leases.get(requestId) === lease
    );
  }
  /**
   * @private Explicit statistics include actual strong lease ownership; never queried automatically from frames.
   */
  private async _getStats(sourceId?: string): Promise<CacheStatistics> {
    return {
      ...(await this._cache.getStats(sourceId)),
      outstandingLeases: this._leases.size,
      pendingLeaseRequests: this._requests.size,
      maximumLeases: MAXIMUM_CACHE_LEASES,
    };
  }
  /**
   * @private The original registration event precedes its revision invalidation and the request reply.
   */
  private _registered(options: unknown, record: BlobCacheSource): void {
    const requestId = this._registrations.get(options);
    if (this._state !== 'closed' && requestId !== undefined) {
      this._sink.sendCacheEvent({
        type: 'cacheEvent',
        event: 'registered',
        cacheId: this.id,
        requestId,
        record,
      });
    }
  }
  /**
   * @private Both local and native BroadcastChannel invalidations retain the same partition identity and ordering.
   */
  private _invalidated(sourceId: string | undefined): void {
    if (this._state !== 'closed') {
      this._sink.sendCacheEvent({ type: 'cacheEvent', event: 'invalidated', cacheId: this.id, sourceId });
    }
  }
}
