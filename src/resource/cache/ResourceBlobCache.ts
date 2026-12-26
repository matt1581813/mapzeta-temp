import { Event as CacheEvent } from '@cesium/core';
import { IndexedBlobStore } from './IndexedBlobStore.js';
import type { BlobCacheBytesRead, ModelCacheIdentity } from './IndexedBlobStore.js';
import type {
  BlobCacheControl,
  BlobCacheSource,
  BlobCacheTicket,
  BlobCacheWrite,
  BlobCacheInvalidationResult,
  CacheKeyRules,
  CacheTicketIdentity,
  CacheFetchRequest,
} from '../../shared/data/CacheData.js';
import {
  readCacheIdentifier as _identifier,
  readCachePolicy as _policy,
  assertCacheSourcePolicy as _sourcePolicy,
  readCacheInvalidation as _invalidation,
  readBlobCacheRequest as _request,
  readCacheCategory as _category,
  readCacheKeyRules as _keyRules,
} from '../../shared/data/CacheConfiguration.js';
import { FetchTransport, type FetchProgressCallback } from '../transport/FetchTransport.js';
import { fetchBoundedBlob } from '../transport/fetchBoundedBlob.js';
import type { BoundedBlobBody } from '../transport/fetchBoundedBlob.js';
import { captureResourceFields } from '../../shared/data/ResourceRequest.js';
import type { FetchRequest, ResponseMetadata } from '../../shared/data/ResourceRequest.js';

interface CacheRequest extends FetchRequest {
  readonly shareKey?: string;
}
/** Resource-local binary identity. The descriptor has already been checked at the format boundary. */
export interface BoundedCacheBody extends BoundedBlobBody {
  readonly variant: string;
  readonly modelBlock?: { readonly model: ModelCacheIdentity; readonly id: string };
}
type Counters = {
  hits: number;
  misses: number;
  expired: number;
  revalidated: number;
  writes: number;
  rejectedWrites: number;
  storageErrors: number;
  quotaErrors: number;
  writeAdmissionDropped: number;
};
/** Unregistered sources (e.g. persisted by an earlier session) key on the normalized URL alone. */
const EMPTY_KEY_RULES: CacheKeyRules = Object.freeze({
  ignoreQuery: Object.freeze([]),
  headers: Object.freeze([]),
});
/**
 * Accepted bodies awaiting IndexedDB commit stay in memory, so their bound is a memory budget independent of the
 * 1 GiB default disk capacity. Writes beyond it are dropped and counted; rendering is unaffected.
 */
const MAXIMUM_PENDING_WRITE_BYTES = 67108864;
const MAXIMUM_PENDING_WRITES = 1024;
interface Receipt {
  readonly ticket: BlobCacheTicket;
  readonly signal: AbortSignal | undefined;
  readonly hit: boolean;
  readonly store: boolean;
  readonly entry: BlobCacheWrite | undefined;
  started: boolean;
  identity: CacheTicketIdentity | undefined;
}
interface NetworkEntry {
  readonly id: number;
  readonly sourceId: string;
  readonly key: string;
  readonly request: CacheRequest;
  readonly ticket: BlobCacheTicket;
  readonly controller: AbortController;
  readonly promise: Promise<unknown>;
  readonly progressListeners: Set<FetchProgressCallback>;
  references: number;
  settled: boolean;
}
/** Realm-local cache identity, exact request hash and its four transactional generations. */
export type { CacheTicketIdentity } from '../../shared/data/CacheData.js';
/** Resource-side source binding; never a Scene/provider object or a transferable GPU handle. */
export interface BlobCacheBinding {
  readonly sourceId: string;
  registerModel(url: string, version: string): Promise<ModelCacheIdentity | undefined>;
  request(options: unknown, onProgress?: FetchProgressCallback): Promise<Blob>;
  requestBounded(request: CacheFetchRequest, body: BoundedCacheBody): Promise<{ blob: Blob; hit: boolean }>;
  requestBoundedBytes(
    request: CacheFetchRequest,
    body: BoundedCacheBody
  ): Promise<{ body: Blob | ArrayBuffer; hit: boolean }>;
  accept(blob: Blob | ArrayBuffer): void;
  acceptModel(blob: Blob | ArrayBuffer): Promise<void>;
  reject(blob: Blob | ArrayBuffer): void;
  release(blob: Blob | ArrayBuffer): void;
  current(blob: Blob | ArrayBuffer): Promise<boolean>;
  hasPending(blob: Blob | ArrayBuffer): boolean;
  isCacheHit(blob: Blob | ArrayBuffer): boolean;
  ticketIdentity(blob: Blob | ArrayBuffer): CacheTicketIdentity | undefined;
  readCachedModelBlock(
    model: ModelCacheIdentity,
    blockId: string,
    expectedByteLength: number
  ): Promise<{
    readonly hit: boolean;
    readonly bytes: ArrayBuffer | undefined;
    readonly ticket: BlobCacheTicket | undefined;
    readonly ttlMs: number;
  }>;
  storeCachedModelBlock(
    model: ModelCacheIdentity,
    blockId: string,
    bytes: Uint8Array,
    ticket: BlobCacheTicket,
    ttlMs: number,
    signal?: AbortSignal
  ): 'stored' | 'busy' | 'dropped';
}
const identifiers = new Set(['applicationId', 'partitionId']);
const registrationFields = new Set([
  'sourceId',
  'authPartition',
  'contentRevision',
  'category',
  'key',
  'policy',
]);
const clearFields = new Set(['sourceId']);
const comparisonFields = new Set(['sourceId', 'knownRevision', 'revision']);
let nextInstance = 0;

/**
 * Resource-side HTTP Blob cache with transactional receipts, adapted from PersistentResourceCache.
 * The execution owner admits requests; this component owns native persistence/HTTP policy, not a frame loop or GPU.
 */
export class ResourceBlobCache {
  readonly sourceRegistered = new CacheEvent<(options: unknown, record: BlobCacheSource) => void>();
  readonly invalidated = new CacheEvent<(sourceId: string | undefined) => void>();
  private readonly _identity: string;
  private readonly _privatePaths = new Map<string, string>();
  private readonly _instanceIdentity = ++nextInstance;
  private _store: IndexedBlobStore | undefined;
  private _opening: Promise<IndexedBlobStore> | undefined;
  private _channel: BroadcastChannel | undefined;
  private _closed = false;
  private readonly _pending = new WeakMap<Blob | ArrayBuffer, Receipt>();
  private readonly _inflight = new Map<number, NetworkEntry>();
  private _networkSequence = 0;
  private readonly _writes = new Set<Promise<void>>();
  private _pendingWriteBytes = 0;
  private _maximumPendingWriteBytes: number;
  private _maximumPendingWrites: number;
  private readonly _blockedSources = new Set<string>();
  private _partitionBlocked = false;
  private readonly _counters: Counters = _counters();
  private readonly _sourceCounters = new Map<string, Counters>();
  /** Key rules registered in this session; the policy key never depends on undeclared headers. */
  private readonly _keyRules = new Map<string, CacheKeyRules>();

  /**
   * @param options New applicationId/partitionId public identifiers, each at most 256 characters; credentials are not database names.
   * @throws TypeError for malformed identity data.
   */
  constructor(options: unknown) {
    const value = captureResourceFields(options, identifiers, 'cache');
    this._identity = JSON.stringify([
      _identifier(value.applicationId, 'applicationId'),
      _identifier(value.partitionId, 'partitionId'),
    ]);
    this._maximumPendingWriteBytes = MAXIMUM_PENDING_WRITE_BYTES;
    this._maximumPendingWrites = MAXIMUM_PENDING_WRITES;
  }
  /**
   * @private Open lazily and retain one connection owned by this cache instance.
   */
  private async _open(): Promise<IndexedBlobStore> {
    if (this._closed) {
      throw new Error('Persistent cache manager is destroyed.');
    }
    if (this._opening === undefined) {
      this._opening = this._createStore();
    }
    return await this._opening;
  }
  /**
   * @private Native async creation can outlive owner destruction; close the connection before exposing any late owner.
   * Modification: Codex, 2026-10-28; a reproduced first-transaction failure left the already-open database outside this owner's cleanup.
   */
  private async _createStore(): Promise<IndexedBlobStore> {
    const name = `mapzeta-resource-cache-v2-${this._identity}`;
    if (this._closed) {
      throw new Error('Persistent cache manager is destroyed.');
    }
    const store = new IndexedBlobStore({ name });
    let control: BlobCacheControl;
    // Until initial control succeeds, _store has not taken ownership. This local failure boundary must close it itself.
    try {
      control = await store.control();
    } catch (error) {
      store.close();
      throw error;
    }
    if (this._closed) {
      store.close();
      throw new Error('Persistent cache manager is destroyed.');
    }
    this._store = store;
    this._bound(control);
    if (typeof BroadcastChannel === 'function') {
      this._channel = new BroadcastChannel(name);
      this._channel.onmessage = this._onInvalidation;
    }
    return store;
  }
  /**
   * @private BroadcastChannel is an actual unknown-data boundary; only fixed non-sensitive invalidation facts are accepted.
   */
  private readonly _onInvalidation = (event: MessageEvent<unknown>): void => {
    const value = event.data;
    if (value === null || typeof value !== 'object') {
      return;
    }
    const packet = value as { type?: unknown; sourceId?: unknown };
    if (
      packet.type === 'invalidate' &&
      (packet.sourceId === undefined || typeof packet.sourceId === 'string')
    ) {
      this.invalidated.raiseEvent(packet.sourceId);
    }
  };
  /**
   * @param options New global policy fields.
   * @returns Committed policy; no disk clear or Scene refresh is implied.
   * @throws Configuration/native storage failure.
   */
  async configure(options: unknown): Promise<BlobCacheControl> {
    const policy = _policy(options);
    const control = await (await this._open()).configure(policy);
    this._bound(control);
    return control;
  }
  /**
   * @private Pending writes never exceed either the disk policy or the fixed in-memory write budget.
   */
  private _bound(control: BlobCacheControl): void {
    this._maximumPendingWriteBytes = Math.min(control.maxBytes, MAXIMUM_PENDING_WRITE_BYTES);
    this._maximumPendingWrites = Math.min(control.maxEntries, MAXIMUM_PENDING_WRITES);
  }
  /**
   * @private Global counters plus the owning policy's counters; storage errors without a source stay global only.
   */
  private _count(name: keyof Counters, sourceId?: string): void {
    this._counters[name]++;
    if (sourceId === undefined) {
      return;
    }
    let counters = this._sourceCounters.get(sourceId);
    if (counters === undefined) {
      counters = _counters();
      this._sourceCounters.set(sourceId, counters);
    }
    counters[name]++;
  }
  /**
   * @param options New sourceId/authPartition/contentRevision, optional category, key rules and source policy.
   * @returns Committed record; registration event precedes changed-revision invalidation.
   * @throws Input, permission or native storage failure.
   */
  async registerSource(options: unknown): Promise<BlobCacheSource> {
    const raw = captureResourceFields(options, registrationFields, 'cache source');
    const sourceId = _identifier(raw.sourceId, 'sourceId');
    const authPartition = _identifier(raw.authPartition, 'authPartition');
    const contentRevision = _identifier(raw.contentRevision, 'contentRevision');
    const category = raw.category === undefined ? undefined : _category(raw.category);
    const key = raw.key === undefined ? EMPTY_KEY_RULES : _keyRules(raw.key);
    const policy = _policy(raw.policy ?? {});
    _sourcePolicy(policy);
    const store = await this._open();
    const previous = await store.source(sourceId);
    if (previous !== undefined && previous.authPartition !== authPartition) {
      throw new Error('Use a different sourceId or partition for different permissions.');
    }
    const ttl = policy.ttlMs ?? previous?.ttlMs;
    const record = await store.register({
      sourceId,
      authPartition,
      contentRevision,
      enabled: policy.enabled ?? previous?.enabled ?? true,
      ...(ttl === undefined ? {} : { ttlMs: ttl }),
      ...(category === undefined ? {} : { category }),
    });
    this._keyRules.set(sourceId, key);
    this.sourceRegistered.raiseEvent(options, record);
    if (previous !== undefined && previous.contentRevision !== contentRevision) {
      this._notify(sourceId);
    }
    return record;
  }
  /**
   * @param sourceId New logical source identity, validated once before producing the stable binding.
   * @returns Local byte/receipt operations; no provider mutation.
   * @throws Closed ownership/invalid source identity.
   */
  createSourceBinding(sourceId: string): BlobCacheBinding {
    _identifier(sourceId, 'sourceId');
    if (this._closed) {
      throw new Error('Persistent cache manager is destroyed.');
    }
    const owner = this;
    return {
      sourceId,
      async registerModel(location, version) {
        const rules = owner._keyRules.get(sourceId) ?? EMPTY_KEY_RULES;
        const url = new URL(location);
        url.hash = '';
        for (const name of rules.ignoreQuery) {
          url.searchParams.delete(name);
        }
        if (
          owner._partitionBlocked ||
          owner._blockedSources.has(sourceId) ||
          rules.headers.length ||
          url.search ||
          url.username ||
          url.password
        ) {
          return undefined;
        }
        try {
          return await (await owner._open()).registerModel(sourceId, url.href, version);
        } catch {
          owner._count('storageErrors', sourceId);
          return undefined;
        }
      },
      /** A new request is captured once at this receiving boundary, before asynchronous storage/network work. */
      async request(options: unknown, onProgress?: FetchProgressCallback): Promise<Blob> {
        return await owner._request(sourceId, _request(options), undefined, false, onProgress);
      },
      async requestBounded(request, body) {
        const blob = await owner._request(sourceId, request, body, false);
        return { blob, hit: owner._pending.get(blob)?.hit === true };
      },
      async requestBoundedBytes(request, body) {
        const value = await owner._request(sourceId, request, body, true);
        return { body: value, hit: owner._pending.get(value)?.hit === true };
      },
      /** Apply bounded backpressure for cold model-block writes so burst persistence drops zero pages. */
      async acceptModel(blob: Blob | ArrayBuffer): Promise<void> {
        const receipt = owner._pending.get(blob);
        if (
          receipt !== undefined &&
          receipt.store &&
          !receipt.hit &&
          owner._maximumPendingWrites > 0 &&
          blob instanceof Blob &&
          blob.size <= owner._maximumPendingWriteBytes
        ) {
          while (
            owner._writes.size > 0 &&
            (owner._writes.size >= owner._maximumPendingWrites ||
              owner._pendingWriteBytes + blob.size > owner._maximumPendingWriteBytes)
          ) {
            await owner._writes.values().next().value;
          }
        }
        owner._accept(blob);
      },
      /** The rendering/upload owner explicitly accepts bytes; best-effort persistence never precedes acceptance. */
      accept(blob: Blob | ArrayBuffer): void {
        owner._accept(blob);
      },
      /** Discarded bytes lose their receipt and can never be written by a later accept. */
      reject(blob: Blob | ArrayBuffer): void {
        owner._pending.delete(blob);
      },
      /** Consumption releases the receipt without cancelling a write already accepted. */
      release(blob: Blob | ArrayBuffer): void {
        owner._pending.delete(blob);
      },
      /** Native freshness is checked by the actual source/key ticket, never a local cached boolean. */
      async current(blob: Blob | ArrayBuffer): Promise<boolean> {
        return await owner._current(blob);
      },
      /** Only real transactional receipts receive a wire lease in the future execution adapter. */
      hasPending(blob: Blob | ArrayBuffer): boolean {
        return owner._pending.has(blob);
      },
      async readCachedModelBlock(model, blockId, expectedByteLength) {
        if (owner._closed || owner._partitionBlocked || owner._blockedSources.has(sourceId)) {
          return { hit: false, bytes: undefined, ticket: undefined, ttlMs: 0 };
        }
        try {
          const store = await owner._open();
          const legacyPath = `${sourceId}:${model.id}/${blockId}`;
          const state = await store.readModelBlock(sourceId, model, blockId, legacyPath, Date.now(), true);
          if (!state.enabled) {
            return { hit: false, bytes: undefined, ticket: undefined, ttlMs: 0 };
          }
          if (
            state.fresh &&
            state.entry !== undefined &&
            state.entry.size === expectedByteLength &&
            state.entry.blob !== undefined
          ) {
            const bytes =
              state.entry.blob instanceof ArrayBuffer
                ? state.entry.blob
                : await state.entry.blob.arrayBuffer();
            owner._count('hits', sourceId);
            return { hit: true, bytes, ticket: state.ticket, ttlMs: state.ttlMs };
          }
          owner._count('misses', sourceId);
          return { hit: false, bytes: undefined, ticket: state.ticket, ttlMs: state.ttlMs };
        } catch {
          owner._count('storageErrors', sourceId);
          return { hit: false, bytes: undefined, ticket: undefined, ttlMs: 0 };
        }
      },
      storeCachedModelBlock(_model, _blockId, bytes, ticket, ttlMs, signal): 'stored' | 'busy' | 'dropped' {
        if (
          owner._closed ||
          owner._partitionBlocked ||
          owner._blockedSources.has(sourceId) ||
          ttlMs <= 0 ||
          bytes.byteLength === 0 ||
          bytes.byteLength > owner._maximumPendingWriteBytes
        ) {
          return 'dropped';
        }
        if (
          owner._writes.size >= owner._maximumPendingWrites ||
          owner._pendingWriteBytes + bytes.byteLength > owner._maximumPendingWriteBytes
        ) {
          return 'busy';
        }
        const now = Date.now();
        const blob = new Blob([bytes as unknown as BlobPart]);
        const receipt: Receipt = {
          ticket,
          signal,
          hit: false,
          store: true,
          started: true,
          identity: undefined,
          entry: {
            blob,
            validatedAt: now,
            expiresAt: now + ttlMs,
            lastAccessAt: now,
            headers: { 'content-type': 'application/octet-stream' },
            etag: null,
            lastModified: null,
          },
        };
        owner._pendingWriteBytes += bytes.byteLength;
        const write = owner._write(receipt);
        owner._writes.add(write);
        void write.finally(() => {
          owner._writes.delete(write);
          owner._pendingWriteBytes -= bytes.byteLength;
        });
        return 'stored';
      },
      /** True when this borrowed payload came from persistent cache rather than HTTP. */
      isCacheHit(blob: Blob | ArrayBuffer): boolean {
        return owner._pending.get(blob)?.hit === true;
      },
      /** Stable immutable identity is prepared once per receipt, not rebuilt for repeated consumers. */
      ticketIdentity(blob: Blob | ArrayBuffer): CacheTicketIdentity | undefined {
        return owner._ticketIdentity(blob);
      },
    };
  }
  /**
   * @param sourceId Registered source.
   * @param options New enable/TTL policy.
   * @returns Updated committed source policy generation.
   * @throws Input/native transaction failure.
   */
  async configureSource(sourceId: string, options: unknown): Promise<BlobCacheSource> {
    _identifier(sourceId, 'sourceId');
    const policy = _policy(options);
    _sourcePolicy(policy);
    return await (await this._open()).configureSource(sourceId, policy);
  }

  /**
   * @private Read using an already-captured request. Failed storage may fall back to HTTP; failed HTTP is never swallowed as cache success.
   */
  private _request(
    sourceId: string,
    prepared: CacheFetchRequest,
    binary?: BoundedCacheBody,
    preferArrayBuffer?: false,
    onProgress?: FetchProgressCallback
  ): Promise<Blob>;
  private _request(
    sourceId: string,
    prepared: CacheFetchRequest,
    binary: BoundedCacheBody,
    preferArrayBuffer: true,
    onProgress?: FetchProgressCallback
  ): Promise<Blob | ArrayBuffer>;
  private async _request(
    sourceId: string,
    prepared: CacheFetchRequest,
    binary?: BoundedCacheBody,
    preferArrayBuffer = false,
    onProgress?: FetchProgressCallback
  ): Promise<Blob | ArrayBuffer> {
    const { cacheKey, ...options } = prepared;
    const signal = options.signal;
    signal?.throwIfAborted();
    if (this._partitionBlocked || this._blockedSources.has(sourceId)) {
      return await this._fetchUncached(sourceId, { ...options, cache: 'no-cache' }, binary, onProgress);
    }
    let store: IndexedBlobStore;
    let state: BlobCacheBytesRead;
    try {
      store = await this._open();
      const rules = this._keyRules.get(sourceId) ?? EMPTY_KEY_RULES;
      // Credentials and query values selected by a policy must never become persistent lookup strings.
      const url = new URL(options.url, globalThis.location?.href);
      for (const name of rules.ignoreQuery) {
        url.searchParams.delete(name);
      }
      const privatePath =
        rules.headers.length || (cacheKey === undefined && (url.search || url.username || url.password));
      const block = binary?.modelBlock;
      if (block !== undefined && block.model.sourceId === sourceId && !privatePath) {
        const legacy = block.model.legacyPaths
          ? _policyKey(sourceId, options, cacheKey, rules, binary?.variant)
          : '';
        state = preferArrayBuffer
          ? await store.readModelBlock(sourceId, block.model, block.id, legacy, Date.now(), true)
          : await store.readModelBlock(sourceId, block.model, block.id, legacy, Date.now());
      } else {
        let path = _policyKey(sourceId, options, cacheKey, rules, binary?.variant);
        if (privatePath) {
          let id = this._privatePaths.get(path);
          if (id === undefined) {
            id = crypto.randomUUID();
            this._privatePaths.set(path, id);
            if (this._privatePaths.size > 65536) {
              this._privatePaths.delete(this._privatePaths.keys().next().value!);
            }
          }
          path = id;
        }
        state = await store.readPath(sourceId, path, Date.now());
      }
    } catch {
      this._count('storageErrors', sourceId);
      signal?.throwIfAborted();
      return await this._fetchUncached(sourceId, options, binary, onProgress);
    }
    signal?.throwIfAborted();
    if (!state.enabled) {
      return await this._fetchUncached(sourceId, options, binary, onProgress);
    }
    let current: boolean | undefined;
    try {
      // A stable model block key can survive a catalog descriptor length change.
      // Model block reads already verified freshness and epochs inside readModelBlock, and their
      // tile signal aborts on cache invalidation.
      const freshMatch = state.fresh && (binary === undefined || state.entry!.size === binary.byteLength);
      if (freshMatch && binary?.modelBlock !== undefined && signal !== undefined) {
        current = true;
      } else {
        current = freshMatch && (await store.current(state.ticket));
      }
    } catch {
      this._count('storageErrors', sourceId);
      signal?.throwIfAborted();
      return binary === undefined
        ? ((await FetchTransport.requestPrepared(options)) as Blob)
        : (await fetchBoundedBlob(options, binary)).body;
    }
    if (current) {
      signal?.throwIfAborted();
      this._count('hits', sourceId);
      const entry = state.entry!;
      const blob = entry.blob!;
      this._pending.set(blob, {
        ticket: state.ticket,
        hit: true,
        signal,
        store: false,
        entry: undefined,
        started: false,
        identity: undefined,
      });
      const access = Date.now();
      if (access - entry.lastAccessAt >= 60000) {
        void store.touchDeferred(state.ticket.key, access).catch(() => {
          this._count('storageErrors', sourceId);
        });
      }
      return blob;
    }
    this._count('misses', sourceId);
    if (state.entry !== undefined) {
      this._count('expired', sourceId);
    }
    const headers = new Headers(options.headers);
    // A conditional GET with Range can return a whole representation. The manifest already pins these bytes.
    if (binary === undefined && state.entry !== undefined) {
      if (state.entry.etag) {
        headers.set('If-None-Match', state.entry.etag);
      } else if (state.entry.lastModified) {
        headers.set('If-Modified-Since', state.entry.lastModified);
      }
    }
    const request = {
      ...options,
      headers: Object.fromEntries(headers),
      includeResponseMetadata: true,
      cache: 'no-cache',
    } as const;
    const response =
      binary === undefined
        ? ((await this._fetchNetwork(sourceId, request, state.ticket, onProgress)) as ResponseMetadata<
            Blob | undefined
          >)
        : await fetchBoundedBlob(request, binary);
    signal?.throwIfAborted();
    const now = Date.now();
    if (response.status === 304 && !state.entry?.blob) {
      throw new Error('Cache received 304 without matching bytes.');
    }
    const blob = response.status === 304 ? state.entry!.blob : response.body;
    if (!(blob instanceof Blob)) {
      throw new Error('Imagery cache expected a Blob response.');
    }
    if (response.status === 304) {
      this._count('revalidated', sourceId);
    }
    const merged = new Headers(response.status === 304 ? state.entry!.headers : undefined);
    for (const [name, value] of new Headers(response.headers)) {
      merged.set(name, value);
    }
    const policy = _freshness(merged, state.ttlMs, now);
    const safe: Record<string, string> = {};
    for (const name of [
      'cache-control',
      'age',
      'date',
      'expires',
      'etag',
      'last-modified',
      'vary',
      'content-type',
    ]) {
      const value = merged.get(name);
      if (value !== null) {
        safe[name] = value;
      }
    }
    this._pending.set(blob, {
      ticket: state.ticket,
      signal,
      hit: false,
      store: policy.store && state.ttlMs > 0,
      started: false,
      identity: undefined,
      entry: {
        blob,
        validatedAt: now,
        expiresAt: now + policy.ttlMs,
        lastAccessAt: now,
        headers: safe,
        etag: merged.get('etag'),
        lastModified: merged.get('last-modified'),
      },
    });
    return blob;
  }

  private async _fetchUncached(
    sourceId: string,
    request: CacheRequest,
    binary?: BoundedCacheBody,
    onProgress?: FetchProgressCallback
  ): Promise<Blob> {
    return binary === undefined
      ? ((await this._fetchNetwork(sourceId, request, undefined, onProgress)) as Blob)
      : (await fetchBoundedBlob(request, binary)).body;
  }
  /**
   * @private Only equal authoritative store tickets share a native download. No ticket means no same-generation claim.
   */
  private async _fetchNetwork(
    sourceId: string,
    options: CacheRequest,
    ticket?: BlobCacheTicket,
    onProgress?: FetchProgressCallback
  ): Promise<unknown> {
    const key = options.shareKey;
    if (key === undefined || options.responseType !== 'blob' || ticket === undefined) {
      return await FetchTransport.requestPrepared(options, onProgress);
    }
    let entry: NetworkEntry | undefined;
    for (const candidate of this._inflight.values()) {
      if (
        candidate.sourceId === sourceId &&
        candidate.key === key &&
        candidate.request.includeResponseMetadata === options.includeResponseMetadata &&
        _sameTicket(candidate.ticket, ticket)
      ) {
        entry = candidate;
        break;
      }
    }
    if (entry === undefined) {
      const controller = new AbortController();
      const { shareKey: _, ...request } = options;
      const id = ++this._networkSequence;
      const progressListeners = new Set<FetchProgressCallback>();
      if (onProgress !== undefined) {
        progressListeners.add(onProgress);
      }
      entry = {
        id,
        sourceId,
        key,
        request: options,
        ticket,
        controller,
        progressListeners,
        promise: FetchTransport.requestPrepared(
          { ...request, signal: controller.signal },
          (loadedBytes, totalBytes) => {
            for (const listener of progressListeners) {
              listener(loadedBytes, totalBytes);
            }
          }
        ),
        references: 0,
        settled: false,
      };
      this._inflight.set(id, entry);
      const owner = entry;
      void entry.promise.then(
        () => this._retireInflight(owner),
        () => this._retireInflight(owner)
      );
    } else if (onProgress !== undefined) {
      entry.progressListeners.add(onProgress);
    }
    entry.references++;
    try {
      return _cloneBlob(await _awaitShared(entry.promise, options.signal));
    } finally {
      entry.references--;
      if (entry.references === 0 && this._inflight.get(entry.id) === entry) {
        // A replacement must not join the abandoned controller, while the execution owner's job still waits for actual native completion.
        this._inflight.delete(entry.id);
        if (!entry.settled) {
          entry.controller.abort();
          try {
            await entry.promise;
          } catch {
            /* The caller's AbortError remains authoritative; this wait only retires its actual native transport. */
          }
        }
      }
    }
  }
  /**
   * @private A settled or abandoned generation cannot remove any newer request record.
   */
  private _retireInflight(entry: NetworkEntry): void {
    entry.settled = true;
    if (this._inflight.get(entry.id) === entry) {
      this._inflight.delete(entry.id);
    }
  }
  /**
   * @private Unknown/untracked network bytes have no cache proof; known receipts fail closed on cancellation, revocation or failed native verification.
   */
  private async _current(blob: Blob | ArrayBuffer): Promise<boolean> {
    const pending = this._pending.get(blob);
    if (pending === undefined) {
      return true;
    }
    if (
      this._closed ||
      pending.signal?.aborted ||
      this._partitionBlocked ||
      this._blockedSources.has(pending.ticket.sourceId)
    ) {
      return false;
    }
    try {
      return await (await this._open()).current(pending.ticket);
    } catch {
      this._count('storageErrors', pending.ticket.sourceId);
      return false;
    }
  }
  /**
   * @private Capture identity once per receipt. It contains no raw URL/header, and never substitutes for current(ticket).
   */
  private _ticketIdentity(blob: Blob | ArrayBuffer): CacheTicketIdentity | undefined {
    const pending = this._pending.get(blob);
    if (pending === undefined) {
      return undefined;
    }
    const ticket = pending.ticket;
    return (pending.identity ??= Object.freeze([
      this._instanceIdentity,
      ticket.key,
      ticket.controlEpoch,
      ticket.sourceEpoch,
      ticket.policyEpoch,
      ticket.keyEpoch,
    ] as const));
  }
  /**
   * Admit accepted bytes to bounded best-effort persistence without retaining an unbounded serialized-write tail.
   * Modification: Codex, 2026-10-28; an actual burst exceeded the committed byte/entry policy before native writes could complete.
   * @private
   * @param blob Accepted source bytes with an owned receipt. Rendering success is preserved when cache persistence is dropped.
   * @returns No value; one write or one counted admission drop. No main-thread acknowledgement is needed.
   */
  private _accept(blob: Blob | ArrayBuffer): void {
    const pending = this._pending.get(blob);
    if (
      pending === undefined ||
      pending.hit ||
      !pending.store ||
      pending.started ||
      pending.signal?.aborted ||
      this._closed
    ) {
      return;
    }
    pending.started = true;
    const size = pending.entry!.blob.size;
    if (
      this._writes.size >= this._maximumPendingWrites ||
      this._pendingWriteBytes + size > this._maximumPendingWriteBytes
    ) {
      const sourceId = pending.ticket.sourceId;
      this._count('rejectedWrites', sourceId);
      this._count('writeAdmissionDropped', sourceId);
      return;
    }
    this._pendingWriteBytes += size;
    const write = this._write(pending);
    this._writes.add(write);
    void write.finally(() => {
      this._writes.delete(write);
      this._pendingWriteBytes -= size;
    });
  }
  /** Explicit local write-queue diagnostics, never queried by a normal frame or used as a cached validity proof. */
  get writeDiagnostics() {
    return {
      pendingWrites: this._writes.size,
      pendingWriteBytes: this._pendingWriteBytes,
      maximumPendingWrites: this._maximumPendingWrites,
      maximumPendingWriteBytes: this._maximumPendingWriteBytes,
      droppedWrites: this._counters.writeAdmissionDropped,
    };
  }
  /**
   * @private One quota prune/retry is recoverable; storage failures preserve already successful HTTP bytes and remain visible in counters.
   */
  private async _write(pending: Receipt): Promise<void> {
    try {
      if (
        pending.signal?.aborted ||
        this._closed ||
        this._partitionBlocked ||
        this._blockedSources.has(pending.ticket.sourceId)
      ) {
        return;
      }
      const store = await this._open();
      let stored: boolean;
      const sourceId = pending.ticket.sourceId;
      try {
        stored = await store.put(pending.ticket, pending.entry!, pending.signal);
      } catch (error) {
        if (!(error instanceof Error) || error.name !== 'QuotaExceededError') {
          throw error;
        }
        this._count('quotaErrors', sourceId);
        await store.prune(Date.now());
        stored = await store.put(pending.ticket, pending.entry!, pending.signal);
      }
      this._count(stored ? 'writes' : 'rejectedWrites', sourceId);
    } catch {
      this._count('storageErrors', pending.ticket.sourceId);
    }
  }

  /**
   * @param options New source/key/revision invalidation scope.
   * @returns Committed fence/physical removal; failed revocation blocks reuse until a sufficiently wide recovery.
   * @throws Validation or actual invalidation failure.
   */
  async invalidate(options: unknown = {}): Promise<BlobCacheInvalidationResult> {
    const scope = _invalidation(options);
    let result: BlobCacheInvalidationResult;
    try {
      result = await (await this._open()).invalidate(scope);
    } catch (error) {
      if (scope.sourceId !== undefined) {
        this._blockedSources.add(scope.sourceId);
      } else {
        this._partitionBlocked = true;
      }
      this._count('storageErrors', scope.sourceId);
      throw error;
    }
    if (result.applied) {
      if (scope.sourceId !== undefined) {
        if (scope.keys === undefined) {
          this._blockedSources.delete(scope.sourceId);
        }
      } else {
        this._partitionBlocked = false;
        this._blockedSources.clear();
      }
      this._notify(scope.sourceId);
    }
    return result;
  }
  /**
   * @param options Optional sourceId only.
   * @returns Physical clear/fence without logical invalidation event or Scene refresh.
   * @throws Invalid configuration/native storage failure.
   */
  async clear(options: unknown = {}): Promise<BlobCacheInvalidationResult> {
    const raw = captureResourceFields(options, clearFields, 'cache clear');
    const sourceId = raw.sourceId === undefined ? undefined : _identifier(raw.sourceId, 'sourceId');
    return await (await this._open()).invalidate(sourceId === undefined ? {} : { sourceId });
  }
  /**
   * @param comparison New sourceId/knownRevision/revision from the application's checker.
   * @returns CAS-protected unchanged/changed/superseded result.
   * @throws Input/native storage failure.
   */
  async checkForUpdates(
    comparison: unknown
  ): Promise<{ status: 'changed' | 'unchanged' | 'superseded' } & Partial<BlobCacheInvalidationResult>> {
    const raw = captureResourceFields(comparison, comparisonFields, 'cache revision');
    const sourceId = _identifier(raw.sourceId, 'sourceId');
    const known = _identifier(raw.knownRevision, 'knownRevision');
    const revision = _identifier(raw.revision, 'revision');
    const source = await (await this._open()).source(sourceId);
    if (source === undefined) {
      throw new Error('Unknown cache source.');
    }
    if (source.contentRevision !== known) {
      return { status: 'superseded' };
    }
    if (source.contentRevision === revision) {
      return { status: 'unchanged' };
    }
    const result = await this.invalidate({ sourceId, revision, expectedEpoch: source.epoch });
    return { status: result.applied ? 'changed' : 'superseded', ...result };
  }
  /**
   * @private Broadcast only committed non-sensitive invalidation, after local registration ordering has been honored.
   */
  private _notify(sourceId: string | undefined): void {
    this.invalidated.raiseEvent(sourceId);
    this._channel?.postMessage({ type: 'invalidate', sourceId });
  }
  /**
   * @param sourceId Optional policy scope; counters and usage then belong to that policy only.
   * @returns Actual pending-write completion, counters, logical usage and committed settings.
   * @throws Native storage failure.
   */
  async getStats(sourceId?: string) {
    await Promise.all(this._writes);
    const store = await this._open();
    if (sourceId === undefined) {
      return { ...this._counters, ...(await store.stats()), control: await store.control() };
    }
    return {
      sourceId,
      ...(this._sourceCounters.get(sourceId) ?? _counters()),
      ...(await store.stats(sourceId)),
      control: await store.control(),
    };
  }
  /**
   * Flush coalesced deferred access-time updates before closing this partition connection.
   */
  async flushPendingTouches(): Promise<void> {
    if (this._closed) {
      return;
    }
    await Promise.all(this._writes);
    await this._store?.flushPendingTouches();
  }

  /**
   * @returns No value; closes only this byte-cache connection and its shared downloads, preserving stored data.
   */
  destroy(): void {
    this._closed = true;
    for (const entry of this._inflight.values()) {
      entry.controller.abort();
    }
    this._inflight.clear();
    this._privatePaths.clear();
    this._channel?.close();
    this._store?.close();
  }
}

/**
 * @private Fresh zeroed counters for the partition or one policy.
 */
function _counters(): Counters {
  return {
    hits: 0,
    misses: 0,
    expired: 0,
    revalidated: 0,
    writes: 0,
    rejectedWrites: 0,
    storageErrors: 0,
    quotaErrors: 0,
    writeAdmissionDropped: 0,
  };
}
/**
 * Policy request identity before hashing: policy id, normalized URL (or the caller's stable cacheKey) and only the declared header values.
 * The fragment is dropped, ignored query names are removed, and the remaining query is sorted so parameter order cannot split entries.
 * @internal Exported for direct unit tests of the production normalization.
 */
export function _policyKey(
  sourceId: string,
  request: FetchRequest,
  cacheKey: string | undefined,
  rules: CacheKeyRules,
  variant?: string
): string {
  let location: string;
  if (cacheKey !== undefined) {
    location = cacheKey;
  } else {
    const url = new URL(request.url, globalThis.location?.href);
    url.hash = '';
    for (const name of rules.ignoreQuery) {
      url.searchParams.delete(name);
    }
    url.searchParams.sort();
    location = url.href;
  }
  const key: [string, string, ...(string | (string | null)[])[]] = [sourceId, location];
  if (rules.headers.length !== 0) {
    const headers = new Headers(request.headers);
    key.push(rules.headers.map((name) => headers.get(name)));
  }
  if (variant !== undefined) {
    key.push(variant);
  }
  return JSON.stringify(key);
}
/**
 * @private HTTP freshness honors server storage restrictions and elapsed Age/Date; application TTL can only shorten it.
 */
function _freshness(headers: Headers, ttlMs: number, now: number): { store: boolean; ttlMs: number } {
  const control = headers.get('cache-control') ?? '';
  if (/\bno-store\b/i.test(control) || headers.has('vary')) {
    return { store: false, ttlMs: 0 };
  }
  if (/\bno-cache\b/i.test(control)) {
    return { store: true, ttlMs: 0 };
  }
  const maxAge = /(?:^|,)\s*max-age\s*=\s*"?(\d+)/i.exec(control);
  const date = Date.parse(headers.get('date') ?? '');
  const age = Number(headers.get('age') ?? 0) * 1000;
  const elapsed = Math.max(
    Number.isFinite(age) ? age : 0,
    Number.isFinite(date) ? Math.max(0, now - date) : 0
  );
  if (maxAge !== null) {
    ttlMs = Math.min(ttlMs, Math.max(0, Number(maxAge[1]) * 1000 - elapsed));
  } else if (headers.has('expires')) {
    const expires = Date.parse(headers.get('expires')!);
    ttlMs = Number.isFinite(expires) ? Math.min(ttlMs, Math.max(0, expires - now)) : 0;
  }
  return { store: true, ttlMs };
}
/**
 * @private Store tickets are already prepared; scalar equality avoids per-request serialized in-flight keys and never reuses old decisions.
 */
function _sameTicket(a: BlobCacheTicket, b: BlobCacheTicket): boolean {
  return (
    a.sourceId === b.sourceId &&
    a.key === b.key &&
    a.controlEpoch === b.controlEpoch &&
    a.sourceEpoch === b.sourceEpoch &&
    a.policyEpoch === b.policyEpoch &&
    a.keyEpoch === b.keyEpoch
  );
}
/**
 * @private One subscriber receives an independent cheap Blob wrapper, including inside metadata envelopes.
 */
function _cloneBlob(value: unknown): unknown {
  if (value instanceof Blob) {
    return value.slice(0, value.size, value.type);
  }
  const envelope = value as ResponseMetadata<Blob | undefined>;
  return envelope?.body instanceof Blob
    ? { ...envelope, body: envelope.body.slice(0, envelope.body.size, envelope.body.type) }
    : value;
}
/**
 * @private Await native work with independent subscriber cancellation; the last subscriber owns underlying controller abortion.
 */
function _awaitShared(promise: Promise<unknown>, signal: AbortSignal | undefined): Promise<unknown> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(new DOMException('The shared imagery request was aborted.', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    /** Remove the only abort listener on whichever native/subscriber result actually settles first. */
    const cleanup = (): void => signal.removeEventListener('abort', abort);
    /** Repeated abort/native completion cannot consume another subscriber's cancellation. */
    const abort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new DOMException('The shared imagery request was aborted.', 'AbortError'));
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
}
