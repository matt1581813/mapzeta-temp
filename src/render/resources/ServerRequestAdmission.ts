import { captureResourceFields } from '../../shared/data/ResourceRequest.js';
import { getResourceServerKey } from '../../shared/data/ResourceAddress.js';

/** Prepared numeric ordering; control work is a separate class so business values cannot starve cache fences/teardown. */
interface RequestOrder {
  readonly id: number;
  readonly control: boolean;
  priority: number;
}
/** A pending owner supplies its own priority/index; the scheduler creates no separate per-request heap wrapper. */
export interface ServerRequestNode<T> extends RequestOrder {
  readonly server: ServerRequestGroup<T> | undefined;
  admissionIndex: number;
  worstIndex: number;
}
/** One live host, retained only while queued/native/publication owners still reference it. */
export interface ServerRequestGroup<T> {
  readonly key: string | undefined;
  maximum: number;
  references: number;
  active: number;
  readonly queue: T[];
  readyIndex: number;
  readyOrder: number;
}
const fields = new Set(['maximumRequestsPerServer', 'requestsByServer', 'maximumQueuedRequests']);

/** Event-driven priority admission. Per-host and ready-host heaps touch only changed work; saturated requests are never scanned. */
export class ServerRequestAdmission<T extends ServerRequestNode<T>> {
  private _maximum = 18;
  private _overrides = new Map<string, number>();
  private readonly _servers = new Map<string, ServerRequestGroup<T>>();
  private readonly _local: ServerRequestGroup<T> = _group(undefined, Infinity);
  private readonly _ready: ServerRequestGroup<T>[] = [];
  private readonly _worst: T[] = [];
  private _maximumQueued = 20;
  private _queueDrops = 0;
  private _readySequence = 0;
  private _queued = 0;

  /**
   * @param options New per-host default and canonical host:port overrides; defaults preserve original 18.
   * @throws TypeError for invalid new settings.
   */
  constructor(options: unknown = {}) {
    this.configure(options);
  }
  /**
   * Apply new policy once, preserving actual native counts and the original priorityHeapLength shrink order.
   * Modification: Codex, 2026-10-28; add business waiting capacity and explicit displaced owners.
   * @param options Patch with maximumRequestsPerServer=18, requestsByServer host:port overrides and maximumQueuedRequests=20.
   * @returns Removed waiting owners on shrink, or undefined; the caller settles their logical/publication ownership.
   * @throws TypeError before any malformed patch changes the policy or queues.
   */
  configure(options: unknown): T[] | undefined {
    const raw = captureResourceFields(options, fields, 'request scheduling');
    let maximum = this._maximum;
    let overrides = this._overrides;
    let maximumQueued = this._maximumQueued;
    if (raw.maximumRequestsPerServer !== undefined) {
      maximum = _limit(raw.maximumRequestsPerServer);
    }
    if (raw.maximumQueuedRequests !== undefined) {
      maximumQueued = _limit(raw.maximumQueuedRequests);
    }
    if (raw.requestsByServer !== undefined) {
      const value = raw.requestsByServer;
      if (value === null || typeof value !== 'object') {
        throw new TypeError('requestsByServer must be a data record.');
      }
      const captured = captureResourceFields(
        value,
        new Set(Object.getOwnPropertyNames(value)),
        'requestsByServer'
      );
      overrides = new Map();
      for (const [key, limit] of Object.entries(captured)) {
        if (getResourceServerKey('https://' + key) !== key) {
          throw new TypeError('requestsByServer keys must be canonical host:port values.');
        }
        overrides.set(key, _limit(limit));
      }
    }
    let removed: T[] | undefined;
    if (maximumQueued < this._maximumQueued && this._worst.length > maximumQueued) {
      // Cesium's explicit heap shrink pops the best entries first (the original 1/3/2 assertion).
      // Ordinary overflow below removes the worst instead. Sorting occurs only at this configuration boundary.
      removed = this._worst.slice().sort(_compareRequests);
      removed.length = this._worst.length - maximumQueued;
      for (const item of removed) {
        this.remove(item);
      }
      this._queueDrops += removed.length;
    }
    this._maximum = maximum;
    this._maximumQueued = maximumQueued;
    this._overrides = overrides;
    for (const server of this._servers.values()) {
      server.maximum = overrides.get(server.key!) ?? maximum;
      this._sync(server);
    }
    return removed;
  }
  /**
   * @param url Already-absolute request address, absent for control work.
   * @returns One referenced host group; local URI/control work still uses the actual global native limit.
   */
  reference(url: string | undefined): ServerRequestGroup<T> {
    const key = url === undefined ? undefined : getResourceServerKey(url);
    if (key === undefined) {
      this._local.references++;
      return this._local;
    }
    let server = this._servers.get(key);
    if (server === undefined) {
      server = _group(key, this._overrides.get(key) ?? this._maximum);
      this._servers.set(key, server);
    }
    server.references++;
    return server;
  }
  /**
   * @param item Actual request entering the native wait phase.
   * @returns No value; its existing owner is the heap node.
   */
  enqueue(item: T): void {
    const server = item.server!;
    item.admissionIndex = server.queue.length;
    server.queue.push(item);
    this._requestUp(server, item.admissionIndex);
    if (!item.control) {
      item.worstIndex = this._worst.length;
      this._worst.push(item);
      this._worstUp(item.worstIndex);
    }
    this._queued++;
    this._sync(server);
  }
  /**
   * @returns The next ready request, with its host native slot acquired; undefined when all queued hosts are saturated.
   */
  take(): T | undefined {
    const server = this._ready[0];
    if (server === undefined) {
      return undefined;
    }
    this._removeReady(server);
    const item = server.queue[0]!;
    this._removeRequest(server, item);
    server.active++;
    this._sync(server);
    return item;
  }
  /**
   * @param item Waiting request cancelled before native execution.
   * @returns No value; no native/server slot is released because none was acquired.
   */
  remove(item: T): void {
    const server = item.server!;
    this._removeRequest(server, item);
    this._sync(server);
  }
  /**
   * @internal
   * @param item Known waiting owner whose checked scalar actually changed.
   * @returns No value; repairs host, worst-business and ready-host paths in place.
   */
  update(item: T): void {
    const server = item.server!;
    this._fixRequest(server, item.admissionIndex);
    if (!item.control) {
      this._fixWorst(item.worstIndex);
    }
    this._sync(server);
  }
  /**
   * @returns One worst excess waiting business owner, already removed, or undefined; callers first dispatch executable work.
   */
  takeExcess(): T | undefined {
    if (this._worst.length <= this._maximumQueued) {
      return undefined;
    }
    const item = this._worst[0]!;
    this.remove(item);
    this._queueDrops++;
    return item;
  }
  /**
   * @param item Request with an actual native result (or a post that failed before native execution).
   * @returns No value; cancellation alone never calls this.
   */
  complete(item: T): void {
    const server = item.server!;
    server.active--;
    this._sync(server);
  }
  /**
   * @param item Settled request releasing its host identity.
   * @returns No value; removes idle host records instead of retaining an unbounded origin cache.
   */
  retire(item: T): void {
    const server = item.server!;
    if (--server.references === 0 && server.key !== undefined) {
      this._servers.delete(server.key);
    }
  }
  /**
   * @internal
   * @param key Prepared canonical server key.
   * @param desired Number of real requests the caller plans, default one.
   * @returns Capacity from actual native counts, with no repeated parameter validation in content hot paths.
   */
  hasOpenSlots(key: string, desired = 1): boolean {
    const server = this._servers.get(key);
    return (server?.active ?? 0) + desired <= (server?.maximum ?? this._overrides.get(key) ?? this._maximum);
  }
  /**
   * @internal Available business waiting room;queried only for actual new content demand,without allocating diagnostics or changing policy.
   */
  get hasWaitingRoom(): boolean {
    return this._worst.length < this._maximumQueued;
  }
  /** Explicit detached counters; not built from a frame hook. */
  get diagnostics() {
    return {
      maximumRequestsPerServer: this._maximum,
      maximumQueuedRequests: this._maximumQueued,
      serverGroups: this._servers.size,
      queued: this._queued,
      queuedBusiness: this._worst.length,
      queueDrops: this._queueDrops,
    };
  }
  /**
   * @returns No value; drops this closed connection's waiting records, without claiming its aborted native tasks have completed.
   */
  destroy(): void {
    this._servers.clear();
    this._ready.length = 0;
    this._worst.length = 0;
    this._queued = 0;
    this._local.queue.length = 0;
    this._local.readyIndex = -1;
  }

  /**
   * @private Eligibility is a real queue/slot transition; policy values are already prepared. Equal-priority ready hosts retain rotation.
   */
  private _sync(server: ServerRequestGroup<T>): void {
    if (server.queue.length === 0 || server.active >= server.maximum) {
      this._removeReady(server);
      return;
    }
    if (server.readyIndex === -1) {
      server.readyOrder = ++this._readySequence;
      server.readyIndex = this._ready.length;
      this._ready.push(server);
      this._readyUp(server.readyIndex);
    } else {
      this._fixReady(server.readyIndex);
    }
  }
  /**
   * @private Remove one eligible host using its own index; no traversal of saturated hosts or their request queues.
   */
  private _removeReady(server: ServerRequestGroup<T>): void {
    const index = server.readyIndex;
    if (index === -1) {
      return;
    }
    const last = this._ready.pop()!;
    if (last !== server) {
      this._ready[index] = last;
      last.readyIndex = index;
      this._fixReady(index);
    }
    server.readyIndex = -1;
  }
  /**
   * @private Waiting phase proves heap membership; cancellation never searches all pending owners.
   */
  private _removeRequest(server: ServerRequestGroup<T>, item: T): void {
    const index = item.admissionIndex;
    const last = server.queue.pop()!;
    if (last !== item) {
      server.queue[index] = last;
      last.admissionIndex = index;
      this._fixRequest(server, index);
    }
    item.admissionIndex = -1;
    if (!item.control) {
      this._removeWorst(item);
    }
    this._queued--;
  }
  /**
   * @private One waiting owner's identity proves membership; control work never enters business capacity.
   */
  private _removeWorst(item: T): void {
    const index = item.worstIndex;
    const last = this._worst.pop()!;
    if (last !== item) {
      this._worst[index] = last;
      last.worstIndex = index;
      this._fixWorst(index);
    }
    item.worstIndex = -1;
  }
  /**
   * @private Repair a changed/replaced max-heap node without enumerating blocked hosts.
   */
  private _fixWorst(index: number): void {
    if (index > 0 && _compareRequests(this._worst[index]!, this._worst[(index - 1) >> 1]!) > 0) {
      this._worstUp(index);
    } else {
      this._worstDown(index);
    }
  }
  /**
   * @private Worse priority, then newer equal-priority id, rises to the eviction root.
   */
  private _worstUp(index: number): void {
    const item = this._worst[index]!;
    while (index > 0) {
      const parentIndex = (index - 1) >> 1;
      const parent = this._worst[parentIndex]!;
      if (_compareRequests(item, parent) <= 0) {
        break;
      }
      this._worst[index] = parent;
      parent.worstIndex = index;
      index = parentIndex;
    }
    this._worst[index] = item;
    item.worstIndex = index;
  }
  /**
   * @private Follow the worse child using existing references; removal allocates no wrapper or queue snapshot.
   */
  private _worstDown(index: number): void {
    const item = this._worst[index]!;
    while (true) {
      let child = index * 2 + 1;
      if (child >= this._worst.length) {
        break;
      }
      if (
        child + 1 < this._worst.length &&
        _compareRequests(this._worst[child + 1]!, this._worst[child]!) > 0
      ) {
        child++;
      }
      const next = this._worst[child]!;
      if (_compareRequests(item, next) >= 0) {
        break;
      }
      this._worst[index] = next;
      next.worstIndex = index;
      index = child;
    }
    this._worst[index] = item;
    item.worstIndex = index;
  }
  /**
   * @private A changed key or last-node replacement needs only one repair direction.
   */
  private _fixRequest(server: ServerRequestGroup<T>, index: number): void {
    if (index > 0 && _compareRequests(server.queue[index]!, server.queue[(index - 1) >> 1]!) < 0) {
      this._requestUp(server, index);
    } else {
      this._requestDown(server, index);
    }
  }
  /**
   * @private Move prepared request references upward in place, without tuple/swap allocations.
   */
  private _requestUp(server: ServerRequestGroup<T>, index: number): void {
    const queue = server.queue;
    const item = queue[index]!;
    while (index > 0) {
      const parentIndex = (index - 1) >> 1;
      const parent = queue[parentIndex]!;
      if (_compareRequests(item, parent) >= 0) {
        break;
      }
      queue[index] = parent;
      parent.admissionIndex = index;
      index = parentIndex;
    }
    queue[index] = item;
    item.admissionIndex = index;
  }
  /**
   * @private Move one prepared request down the smaller-child path; no frame-time sorting/callback polling.
   */
  private _requestDown(server: ServerRequestGroup<T>, index: number): void {
    const queue = server.queue;
    const item = queue[index]!;
    while (true) {
      let child = index * 2 + 1;
      if (child >= queue.length) {
        break;
      }
      if (child + 1 < queue.length && _compareRequests(queue[child + 1]!, queue[child]!) < 0) {
        child++;
      }
      const next = queue[child]!;
      if (_compareRequests(item, next) <= 0) {
        break;
      }
      queue[index] = next;
      next.admissionIndex = index;
      index = child;
    }
    queue[index] = item;
    item.admissionIndex = index;
  }
  /**
   * @private Host keys change only when their best queued request or actual native eligibility changes.
   */
  private _fixReady(index: number): void {
    if (index > 0 && _compareServers(this._ready[index]!, this._ready[(index - 1) >> 1]!) < 0) {
      this._readyUp(index);
    } else {
      this._readyDown(index);
    }
  }
  /**
   * @private In-place ready-host heap repair preserves each host's stable identity.
   */
  private _readyUp(index: number): void {
    const item = this._ready[index]!;
    while (index > 0) {
      const parentIndex = (index - 1) >> 1;
      const parent = this._ready[parentIndex]!;
      if (_compareServers(item, parent) >= 0) {
        break;
      }
      this._ready[index] = parent;
      parent.readyIndex = index;
      index = parentIndex;
    }
    this._ready[index] = item;
    item.readyIndex = index;
  }
  /**
   * @private The global root is the best eligible request; equal-priority hosts rotate by readyOrder.
   */
  private _readyDown(index: number): void {
    const item = this._ready[index]!;
    while (true) {
      let child = index * 2 + 1;
      if (child >= this._ready.length) {
        break;
      }
      if (
        child + 1 < this._ready.length &&
        _compareServers(this._ready[child + 1]!, this._ready[child]!) < 0
      ) {
        child++;
      }
      const next = this._ready[child]!;
      if (_compareServers(item, next) <= 0) {
        break;
      }
      this._ready[index] = next;
      next.readyIndex = index;
      index = child;
    }
    this._ready[index] = item;
    item.readyIndex = index;
  }
}
/**
 * @private Host state is allocated once per live origin, not once per frame or as one heap node per scheduling check.
 */
function _group<T>(key: string | undefined, maximum: number): ServerRequestGroup<T> {
  return { key, maximum, references: 0, active: 0, queue: [], readyIndex: -1, readyOrder: 0 };
}
/**
 * @private Stable FIFO applies only after control class and actual finite business priority are equal.
 */
function _compareRequests(a: RequestOrder, b: RequestOrder): number {
  if (a.control !== b.control) {
    return a.control ? -1 : 1;
  }
  return a.priority - b.priority || a.id - b.id;
}
/**
 * @private Compare best eligible work while retaining equal-priority host rotation rather than one host monopolizing default priority.
 */
function _compareServers<T extends RequestOrder>(a: ServerRequestGroup<T>, b: ServerRequestGroup<T>): number {
  const first = a.queue[0]!;
  const second = b.queue[0]!;
  if (first.control !== second.control) {
    return first.control ? -1 : 1;
  }
  return first.priority - second.priority || a.readyOrder - b.readyOrder;
}
/**
 * @private New policy numbers are checked at configure only; zero deliberately pauses a host without stopping control/cancel traffic.
 */
function _limit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('Request scheduling limits must be nonnegative safe integers.');
  }
  return value;
}
