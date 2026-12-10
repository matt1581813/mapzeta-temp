import { PreparedResourceIds } from './PreparedResourceIds.js';
import { captureShaderFields } from './ShaderSource.js';
import { ShaderDiagnosticError } from './ShaderDiagnostic.js';
import { isBindGroupLayoutRecord } from './BindGroupLayoutCache.js';
import type { BindGroupLayoutRecord } from './BindGroupLayoutCache.js';
import type { ShaderLayoutOwner } from './PreparedLayoutCache.js';
import type { GpuResourceRegistry, GpuResourceReference } from '../GpuResourceRegistry.js';

/** Same-device native factories and the actual resource registry; no resource resolution RPC or second owner. */
export interface BindGroupCacheBackend extends ShaderLayoutOwner {
  readonly resources: GpuResourceRegistry;
  createBindGroup(descriptor: GPUBindGroupDescriptor): GPUBindGroup | Promise<GPUBindGroup>;
}
/** Static native identity; per-command dynamic offsets are deliberately absent. */
export interface CapturedBinding {
  readonly binding: number;
  readonly resource: GpuResourceReference;
  readonly staticOffset: number;
  readonly staticSize: number | null;
}
/** Retained prepared result. Consumers encode the native object directly, without repeating key preparation in a frame. */
export interface BindGroupRecord {
  readonly key: string;
  readonly layoutKey: string;
  readonly deviceGeneration: number;
  readonly bindings: readonly CapturedBinding[];
  readonly bindGroup: GPUBindGroup | undefined;
}
interface Request {
  readonly layout: BindGroupLayoutRecord;
  readonly bindings: readonly CapturedBinding[];
  readonly serialized: string;
  readonly label?: string;
}
interface Operation {
  readonly identity: { id: string };
  readonly epoch: number;
  promise: Promise<BindGroupRecord> | undefined;
}
interface Entry {
  readonly record: RecordValue;
  readonly order: number;
  references: number;
  heapIndex: number;
}
interface Statistics {
  hitCount: number;
  missCount: number;
  pendingDedupeCount: number;
  failedNegativeHitCount: number;
  createCount: number;
  evictionCount: number;
}
const requestFields = new Set(['layout', 'bindings', 'label']);
const bindingFields = new Set(['binding', 'resource', 'staticOffset', 'staticSize', 'dynamicOffset']);
const emptyBindings: readonly CapturedBinding[] = Object.freeze([]);

/** Frozen CPU identity with a revocable native field; invalidated records cannot indirectly retain a GPU binding. */
class RecordValue implements BindGroupRecord {
  readonly key: string;
  readonly layoutKey: string;
  readonly deviceGeneration: number;
  readonly bindings: readonly CapturedBinding[];
  #bindGroup: GPUBindGroup | undefined;
  /**
   * @internal Created only after successful current-owner native validation.
   */
  constructor(key: string, request: Request, generation: number, group: GPUBindGroup) {
    this.key = key;
    this.layoutKey = request.layout.key;
    this.deviceGeneration = generation;
    this.bindings = request.bindings;
    this.#bindGroup = group;
    Object.freeze(this);
  }
  /** Actual native object while this logical binding remains published. */
  get bindGroup(): GPUBindGroup | undefined {
    return this.#bindGroup;
  }
  /**
   * @internal Revoke JS ownership; encoded commands retain their own native references.
   */
  retire(): void {
    this.#bindGroup = undefined;
  }
}

/** Prepared binding cache with bounded CPU memos/failures and indexed creation-order eviction of idle native groups. */
export class BindGroupCache {
  readonly deviceGeneration: number;
  private readonly _backend: BindGroupCacheBackend;
  private readonly _entries = new Map<string, Entry>();
  private readonly _pending = new Map<string, Operation>();
  private readonly _failed = new Map<string, ShaderDiagnosticError>();
  private readonly _ids = new PreparedResourceIds();
  private readonly _keys = new Map<string, { id: string }>();
  private readonly _records = new WeakMap<BindGroupRecord, Entry>();
  private readonly _resourceKeys = new Map<GpuResourceReference, Set<string>>();
  private readonly _keyResources = new Map<string, readonly CapturedBinding[]>();
  private readonly _idle: Entry[] = [];
  private readonly _stats: Statistics = {
    hitCount: 0,
    missCount: 0,
    pendingDedupeCount: 0,
    failedNegativeHitCount: 0,
    createCount: 0,
    evictionCount: 0,
  };
  private _maximumEntries: number;
  private _epoch = 0;
  private _nextOrder = 1;
  private _destroyed = false;
  private _nativeInFlight = 0;

  /**
   * @param options Existing Backend and positive ready-idle/CPU key/failure budget (default 512).
   * @throws TypeError for a missing owner or invalid preparation-time budget.
   */
  constructor(options: { readonly backend: BindGroupCacheBackend; readonly maximumEntries?: number }) {
    if (options.backend === undefined) {
      throw new TypeError('BindGroup cache requires the existing backend.');
    }
    const maximum = options.maximumEntries ?? 512;
    _requireBudget(maximum);
    this._backend = options.backend;
    this.deviceGeneration = options.backend.deviceGeneration;
    this._maximumEntries = maximum;
  }
  /**
   * @returns Whether this device lifetime is permanently closed.
   */
  isDestroyed(): boolean {
    return this._destroyed;
  }
  /**
   * Prepare a binding set using immutable owned resource/layout identities.
   * @param options layout, bindings {binding,resource,staticOffset?,staticSize?,dynamicOffset?} and optional diagnostic label.
   * @returns One acquired native record. Retain it outside the frame loop; release each successful acquisition.
   * @throws Error for unknown/retired inputs, actual native/hash failure, cancellation or device generation retirement.
   */
  async getOrCreate(options: unknown): Promise<BindGroupRecord> {
    this._assertAlive();
    const epoch = this._epoch;
    const request = this._capture(options);
    const key = this._key(request.serialized);
    this._assertCurrent(request, epoch);
    const ready = this._entries.get(key);
    if (ready !== undefined) {
      this._retain(ready);
      this._stats.hitCount++;
      return ready.record;
    }
    const failed = this._failed.get(key);
    if (failed !== undefined) {
      this._stats.failedNegativeHitCount++;
      throw this._error(
        'binding-negative-cache-hit',
        `Bind-group creation is negatively cached: ${failed.message}`,
        key
      );
    }
    const pending = this._pending.get(key);
    if (pending !== undefined) {
      this._stats.pendingDedupeCount++;
      const record = await pending.promise!;
      this._assertCurrent(request, epoch);
      const entry = this._entries.get(key);
      if (entry?.record !== record) {
        throw this._stale(key);
      }
      this._retain(entry);
      return record;
    }
    // clear/invalidate cancel publication, but cannot cancel work already executing in the browser/GPU service.
    // Count actual native operations until settlement so repeated scene changes cannot build an unbounded queue.
    if (this._nativeInFlight >= this._maximumEntries) {
      throw this._error(
        'binding-preparation-capacity',
        'BindGroup native preparation capacity is full; retry after an existing preparation settles.',
        key
      );
    }
    const operation: Operation = { identity: this._keys.get(request.serialized)!, epoch, promise: undefined };
    this._pending.set(key, operation);
    this._index(key, request.bindings);
    this._stats.missCount++;
    operation.promise = this._create(key, request, operation);
    let record: BindGroupRecord | undefined;
    try {
      record = await operation.promise;
      this._assertCurrent(request, epoch);
      if (this._entries.get(key)?.record !== record) {
        throw this._stale(key);
      }
      return record;
    } catch (error) {
      if (record !== undefined) {
        this.release(record);
      }
      throw error;
    }
  }
  /**
   * @param options Same raw preparation input as getOrCreate.
   * @returns Its prepared key without creating a native object or acquiring references.
   * @throws Error for invalid/stale inputs or actual hashing failure.
   */
  async prepareKey(options: unknown): Promise<string> {
    this._assertAlive();
    const epoch = this._epoch;
    const request = this._capture(options);
    const key = this._key(request.serialized);
    this._assertCurrent(request, epoch);
    return key;
  }
  /**
   * @param key Already prepared identity.
   * @returns Published native record without acquiring; never performs hashing/native work.
   * @throws Error for a retired Backend lifetime.
   */
  get(key: string): BindGroupRecord | undefined {
    this._assertAlive();
    return this._entries.get(key)?.record;
  }
  /**
   * @param key Prepared identity.
   * @returns Current published consumer count; canceled records remain separately releasable.
   */
  getReferenceCount(key: string): number {
    return this._entries.get(key)?.references ?? 0;
  }
  /**
   * @param recordOrKey Acquired record, including one invalidated before release, or a currently published key.
   * @returns Whether a consumer reference was actually released.
   */
  release(recordOrKey: BindGroupRecord | string): boolean {
    const entry =
      typeof recordOrKey === 'string' ? this._entries.get(recordOrKey) : this._records.get(recordOrKey);
    if (entry === undefined || entry.references === 0) {
      return false;
    }
    entry.references--;
    if (entry.references === 0) {
      if (this._entries.get(entry.record.key) === entry) {
        this._pushIdle(entry);
        this._evict();
      } else {
        this._records.delete(entry.record);
      }
    }
    return true;
  }
  /**
   * @param key Prepared identity to cancel or retry.
   * @returns Whether ready/pending/failed work was revoked; the CPU key memo remains safe for unchanged live inputs.
   */
  invalidate(key: string): boolean {
    const entry = this._entries.get(key);
    let invalidated = false;
    if (entry !== undefined) {
      this._drop(entry);
      invalidated = true;
    }
    if (this._pending.delete(key)) {
      invalidated = true;
    }
    if (this._failed.delete(key)) {
      invalidated = true;
    }
    this._unindex(key);
    return invalidated;
  }
  /**
   * @param resource Actual Backend retirement identity, which may already be logically retired.
   * @returns Number of affected ready/pending/failed bindings; unrelated resources remain published.
   */
  invalidateResource(resource: GpuResourceReference): number {
    const keys = this._resourceKeys.get(resource);
    if (keys === undefined) {
      return 0;
    }
    let count = 0;
    for (const key of keys) {
      if (this.invalidate(key)) {
        count++;
      }
    }
    return count;
  }
  /**
   * @param maximum Positive preparation-time budget.
   * @returns No value; idle bindings and CPU memos/failures shrink immediately, active references remain protected.
   * @throws TypeError for an invalid budget.
   */
  setMaximumEntries(maximum: number): void {
    _requireBudget(maximum);
    this._maximumEntries = maximum;
    this._evict();
    this._trimKeys();
    this._trimFailures();
  }
  /** Cancel prior async publication and revoke native records; this current device can prepare new work afterward.
   * @returns No value.
   */
  clear(): void {
    this._epoch++;
    for (const entry of this._entries.values()) {
      entry.record.retire();
      entry.heapIndex = -1;
      if (entry.references === 0) {
        this._records.delete(entry.record);
      }
    }
    this._entries.clear();
    this._pending.clear();
    this._failed.clear();
    this._keys.clear();
    this._resourceKeys.clear();
    this._keyResources.clear();
    this._idle.length = 0;
  }
  /**
   * @param _info Backend's actual device-loss reason; no new listener is installed.
   * @returns No value; the old cache cannot be rebound.
   */
  markDeviceLost(_info?: { readonly message: string }): void {
    this.destroy();
  }
  /** Permanently revoke native/key ownership; outstanding logical consumer references remain releasable.
   * @returns No value.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.clear();
  }
  /**
   * @returns Detached explicit resource/cache diagnostics; not a per-frame message.
   */
  getStats(): Readonly<
    Statistics & {
      size: number;
      pendingSize: number;
      failedSize: number;
      keyMemoSize: number;
      evictableCount: number;
      resourceIndexSize: number;
      hashInFlightCount: number;
      nativeInFlightCount: number;
    }
  > {
    return Object.freeze({
      ...this._stats,
      size: this._entries.size,
      pendingSize: this._pending.size,
      failedSize: this._failed.size,
      keyMemoSize: this._keys.size,
      evictableCount: this._idle.length,
      resourceIndexSize: this._resourceKeys.size,
      hashInFlightCount: 0,
      nativeInFlightCount: this._nativeInFlight,
    });
  }

  /**
   * @private Admit raw request fields once; native factories validate device-specific GPU compatibility.
   */
  private _capture(options: unknown): Request {
    const raw = captureShaderFields(options, requestFields, 'BindGroup request');
    const layout = raw.layout;
    if (!isBindGroupLayoutRecord(layout)) {
      throw new TypeError('BindGroup layout must be an original prepared layout.');
    }
    if (layout.owner !== this._backend || layout.deviceGeneration !== this.deviceGeneration) {
      throw new Error('BindGroup layout belongs to another device generation or owner.');
    }
    if (raw.label !== undefined && typeof raw.label !== 'string') {
      throw new TypeError('BindGroup label must be a string.');
    }
    const input = raw.bindings;
    const expected = layout.descriptor.entries;
    if (!Array.isArray(input) || input.length !== expected.length) {
      throw new TypeError('Bindings must match every declared layout binding exactly.');
    }
    const rows = Object.getOwnPropertyDescriptors(input);
    if (Object.getOwnPropertySymbols(input).length !== 0 || Object.keys(rows).length !== input.length + 1) {
      throw new TypeError('Bindings must contain only dense data rows.');
    }
    const bindings: CapturedBinding[] = [];
    for (let i = 0; i < input.length; i++) {
      const row = rows[i];
      if (row === undefined || !Object.hasOwn(row, 'value')) {
        throw new TypeError('Bindings must contain data rows.');
      }
      const item = captureShaderFields(row.value as unknown, bindingFields, `bindings[${i}]`);
      if (
        typeof item.binding !== 'number' ||
        !Number.isSafeInteger(item.binding) ||
        item.binding < 0 ||
        item.binding > 0xffffffff
      ) {
        throw new TypeError('Binding index must be a u32.');
      }
      if (
        item.dynamicOffset !== undefined &&
        (typeof item.dynamicOffset !== 'number' ||
          !Number.isSafeInteger(item.dynamicOffset) ||
          item.dynamicOffset < 0 ||
          item.dynamicOffset > 0xffffffff)
      ) {
        throw new TypeError('Dynamic offset must be a u32; it is not part of native binding identity.');
      }
      const resource = this._backend.resources.resolve(item.resource);
      const staticOffset = item.staticOffset === undefined ? 0 : item.staticOffset;
      const staticSize = item.staticSize === undefined ? null : item.staticSize;
      if (
        typeof staticOffset !== 'number' ||
        !Number.isSafeInteger(staticOffset) ||
        staticOffset < 0 ||
        staticOffset % 4 !== 0 ||
        (staticSize !== null &&
          (typeof staticSize !== 'number' || !Number.isSafeInteger(staticSize) || staticSize <= 0))
      ) {
        throw new TypeError('Static binding offset/size is invalid.');
      }
      if (resource.kind === 'buffer') {
        if (
          staticOffset >= resource.byteLength ||
          (staticSize !== null && staticSize > resource.byteLength - staticOffset)
        ) {
          throw new RangeError('Static binding range exceeds the buffer capacity.');
        }
      } else if (staticOffset !== 0 || staticSize !== null) {
        throw new TypeError('Only buffer bindings accept static ranges.');
      }
      bindings.push(Object.freeze({ binding: item.binding, resource, staticOffset, staticSize }));
    }
    bindings.sort(_compareBinding);
    for (let i = 0; i < bindings.length; i++) {
      const binding = bindings[i]!;
      const declaration = expected[i]!;
      if (binding.binding !== declaration.binding) {
        throw new TypeError('Bindings must have distinct declared binding indices.');
      }
      const kind = binding.resource.kind;
      if (
        declaration.buffer !== undefined
          ? kind !== 'buffer'
          : declaration.sampler !== undefined
            ? kind !== 'sampler'
            : kind !== 'texture-view'
      ) {
        throw new TypeError('Binding resource kind does not match its layout declaration.');
      }
      if (declaration.externalTexture !== undefined) {
        throw new TypeError('External texture leases are not supported by the persistent binding cache.');
      }
    }
    const captured = bindings.length === 0 ? emptyBindings : Object.freeze(bindings);
    return {
      layout,
      bindings: captured,
      serialized: JSON.stringify([
        this.deviceGeneration,
        layout.key,
        captured.map((binding) => [
          binding.binding,
          binding.resource.id,
          binding.resource.kind,
          binding.staticOffset,
          binding.staticSize,
        ]),
      ]),
      ...(raw.label === undefined ? {} : { label: raw.label }),
    };
  }
  /**
   * @private One bounded string→hash memo; failed/cleared promises cannot delete a newer preparation for the same input.
   */
  private _key(serialized: string): string {
    let id = this._keys.get(serialized);
    if (id === undefined) {
      id = this._ids.acquire(serialized);
      this._keys.set(serialized, id);
      this._trimKeys();
    }
    return id.id;
  }
  /**
   * @private Build the native descriptor only on a real miss and publish only after native validation/current ownership succeeds.
   */
  private async _create(key: string, request: Request, operation: Operation): Promise<BindGroupRecord> {
    this._nativeInFlight++;
    try {
      this._stats.createCount++;
      const group = await this._backend.createBindGroup({
        layout: request.layout.layout,
        entries: request.bindings.map(_nativeEntry),
        ...(request.label === undefined ? {} : { label: request.label }),
      });
      this._assertCurrent(request, operation.epoch);
      if (this._pending.get(key) !== operation) {
        throw this._stale(key);
      }
      const record = new RecordValue(key, request, this.deviceGeneration, group);
      this._ids.retain(record, operation.identity);
      const entry: Entry = { record, references: 1, order: this._nextOrder++, heapIndex: -1 };
      this._pending.delete(key);
      this._entries.set(key, entry);
      this._records.set(record, entry);
      this._evict();
      return record;
    } catch (error) {
      this._assertAlive();
      if (
        this._pending.get(key) !== operation ||
        this._epoch !== operation.epoch ||
        request.bindings.some(_retired)
      ) {
        throw this._stale(key);
      }
      this._pending.delete(key);
      const failure = this._error(
        'binding-create-failed',
        error instanceof Error ? error.message : String(error),
        key
      );
      this._failed.set(key, failure);
      this._trimFailures();
      throw failure;
    } finally {
      this._nativeInFlight--;
    }
  }
  /**
   * @private Index static resource identities for eager ready/pending/failure invalidation, without scanning every group on retirement.
   */
  private _index(key: string, bindings: readonly CapturedBinding[]): void {
    this._keyResources.set(key, bindings);
    for (const binding of bindings) {
      let keys = this._resourceKeys.get(binding.resource);
      if (keys === undefined) {
        keys = new Set();
        this._resourceKeys.set(binding.resource, keys);
      }
      keys.add(key);
    }
  }
  /**
   * @private Remove reverse ownership when an entry/pending/failure is actually discarded.
   */
  private _unindex(key: string): void {
    const bindings = this._keyResources.get(key);
    if (bindings === undefined) {
      return;
    }
    // One native buffer/view can occupy several binding indices. Its first occurrence may already have removed this key's last reverse dependency.
    for (const binding of bindings) {
      const keys = this._resourceKeys.get(binding.resource);
      if (keys !== undefined) {
        keys.delete(key);
        if (keys.size === 0) {
          this._resourceKeys.delete(binding.resource);
        }
      }
    }
    this._keyResources.delete(key);
  }
  /**
   * @private Referenced groups are removed from the idle heap, then reinserted at their original creation order on final release.
   */
  private _retain(entry: Entry): void {
    if (entry.references === 0) {
      this._removeIdle(entry);
    }
    entry.references++;
  }
  /**
   * @private Revoke a known entry; active native encoders already hold their own native references.
   */
  private _drop(entry: Entry): void {
    this._entries.delete(entry.record.key);
    this._removeIdle(entry);
    entry.record.retire();
    this._unindex(entry.record.key);
    if (entry.references === 0) {
      this._records.delete(entry.record);
    }
  }
  /**
   * @private Enforce the idle/ready budget without ever evicting an active consumer reference.
   */
  private _evict(): void {
    while (this._entries.size > this._maximumEntries && this._idle.length > 0) {
      this._drop(this._idle[0]!);
      this._stats.evictionCount++;
    }
  }
  /**
   * @private Each idle entry occupies exactly one indexed heap slot; there are no stale eviction tokens to compact.
   */
  private _pushIdle(entry: Entry): void {
    entry.heapIndex = this._idle.length;
    this._idle.push(entry);
    this._siftUp(entry.heapIndex);
  }
  /**
   * @private Direct removal is O(log n), so invalidation never leaves a growing history of obsolete tokens.
   */
  private _removeIdle(entry: Entry): void {
    const index = entry.heapIndex;
    if (index < 0) {
      return;
    }
    const last = this._idle.pop()!;
    entry.heapIndex = -1;
    if (index === this._idle.length) {
      return;
    }
    this._idle[index] = last;
    last.heapIndex = index;
    if (index > 0 && last.order < this._idle[(index - 1) >> 1]!.order) {
      this._siftUp(index);
    } else {
      this._siftDown(index);
    }
  }
  /**
   * @private Restore creation-order priority toward the root after an insertion/removal.
   */
  private _siftUp(start: number): void {
    let index = start;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this._idle[parent]!.order <= this._idle[index]!.order) {
        return;
      }
      this._swap(index, parent);
      index = parent;
    }
  }
  /**
   * @private Restore creation-order priority toward the leaves; every swap updates the one authoritative node index.
   */
  private _siftDown(start: number): void {
    let index = start;
    while (index * 2 + 1 < this._idle.length) {
      let child = index * 2 + 1;
      if (child + 1 < this._idle.length && this._idle[child + 1]!.order < this._idle[child]!.order) {
        child++;
      }
      if (this._idle[index]!.order <= this._idle[child]!.order) {
        return;
      }
      this._swap(index, child);
      index = child;
    }
  }
  /**
   * @private Move two existing heap entries without allocating token objects.
   */
  private _swap(a: number, b: number): void {
    const first = this._idle[a]!;
    const second = this._idle[b]!;
    this._idle[a] = second;
    this._idle[b] = first;
    first.heapIndex = b;
    second.heapIndex = a;
  }
  /**
   * @private Key memos contain only bounded CPU strings/promises, never native references.
   */
  private _trimKeys(): void {
    while (this._keys.size > this._maximumEntries) {
      this._keys.delete(this._keys.keys().next().value!);
    }
  }
  /**
   * @private Evicted CPU failures also release their resource reverse indexes.
   */
  private _trimFailures(): void {
    while (this._failed.size > this._maximumEntries) {
      const key = this._failed.keys().next().value!;
      this._failed.delete(key);
      this._unindex(key);
    }
  }
  /**
   * @private Native/hash awaits invalidate actual resource/epoch proofs; only liveness, not admitted parameter structure, is revisited here.
   */
  private _assertCurrent(request: Request, epoch: number): void {
    this._assertAlive();
    if (epoch !== this._epoch) {
      throw this._stale();
    }
    if (request.bindings.some(_retired)) {
      throw this._error('binding-resource-retired', 'Binding resource was retired during preparation.');
    }
  }
  /**
   * @private A Backend generation transition permanently closes this cache, even without an explicit loss callback.
   */
  private _assertAlive(): void {
    if (
      !this._destroyed &&
      (this._backend.destroyed || this._backend.deviceGeneration !== this.deviceGeneration)
    ) {
      this.destroy();
    }
    if (this._destroyed) {
      throw new Error('BindGroup cache is destroyed or stale.');
    }
  }
  /**
   * @private Actual canceled ownership is distinct from a native validation failure and cannot enter the negative cache.
   */
  private _stale(key?: string): ShaderDiagnosticError {
    return this._error('binding-stale', 'Bind-group preparation is stale or invalidated.', key);
  }
  /**
   * @private Admit only CPU diagnostic context from actual native/cache failures, without retaining native descriptors.
   */
  private _error(code: string, message: string, key?: string): ShaderDiagnosticError {
    return new ShaderDiagnosticError({
      category: 'binding',
      severity: 'error',
      code,
      message,
      deviceGeneration: this.deviceGeneration,
      ...(key === undefined ? {} : { details: { bindingKey: key } }),
    });
  }
}

/**
 * @private Boundary budget changes are infrequent and cannot create an unlimited CPU/native idle cache.
 */
function _requireBudget(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('BindGroup maximumEntries must be a positive safe integer.');
  }
}
/**
 * @private Binding order is defined by declared indices, not caller array order.
 */
function _compareBinding(a: CapturedBinding, b: CapturedBinding): number {
  return a.binding - b.binding;
}
/**
 * @private Already admitted opaque references carry their current logical lifetime.
 */
function _retired(binding: CapturedBinding): boolean {
  return !binding.resource.live;
}
/**
 * @private Resolve admitted current native objects into a descriptor only on a cache miss.
 */
function _nativeEntry(binding: CapturedBinding): GPUBindGroupEntry {
  const resource = binding.resource;
  return {
    binding: binding.binding,
    resource:
      resource.kind === 'buffer'
        ? {
            buffer: resource.resource as GPUBuffer,
            offset: binding.staticOffset,
            ...(binding.staticSize === null ? {} : { size: binding.staticSize }),
          }
        : (resource.resource as GPUTextureView | GPUSampler),
  };
}
