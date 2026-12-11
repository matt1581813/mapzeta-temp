import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { GpuBufferManager, ManagedBufferBacking } from '../../gpu/buffers/GpuBufferManager.js';
import { NativeResidencyState } from './NativeResidencyState.js';
import type { NativeLodDirectory } from '../../../shared/nanite/NativeLodDirectory.js';
import { prepareNativeStorage } from './prepareNativeStorage.js';

/** Logical resident capacity,not physical WebGPU buffer dimensions or a BANK count. */
export interface NativeGeometryStorageOptions {
  /** Combined positions/normals/indices resident ceiling for this collection;not a whole-scene VRAM estimate. */
  readonly budgetBytes: number;
  /** Concurrent allocations;default is the catalog page count capped by the internal resident ledger capacity. */
  readonly maximumResidentPages?: number;
}

/** Owner notification revokes logical availability synchronously before another page reuses its physical addresses. */
export interface NativePoolPageOwner {
  retireNativePage(page: number): void;
}
interface NativePageExtent {
  readonly page: number;
  readonly vertices: number;
  readonly indices: number;
  readonly compactIndices: number;
}
/** Stable borrowed physical streams; all three parents are retired together by their geometry pool. */
export interface NativeGeometryStreams {
  readonly positions: GPUBuffer;
  readonly normals: GPUBuffer;
  readonly indices: GPUBuffer;
}
/** Bounded paired geometry storage. BANKs may be materialized on demand without relocating live ranges. */
export class NativeGeometryPool {
  private readonly _owners: (NativePoolPageOwner | undefined)[];
  private readonly _pages: Uint16Array;
  private readonly _listeners = new Set<() => void>();
  private readonly _viewGrowthRetries = new Map<() => void, number>();
  private _notification = false;
  private _waitingBackingSlots = 0;
  private _destroyed = false;
  capacityRevision = 0;
  /** Original native streams remain borrowable;the exact Manager handles own their retirement. */
  private readonly _streams: NativeGeometryStreams[] = [];
  private readonly _backings: ManagedBufferBacking[] = [];
  get banks(): readonly NativeGeometryStreams[] {
    return this._streams;
  }
  get positions(): GPUBuffer {
    return this._streams[0]!.positions;
  }
  get normals(): GPUBuffer {
    return this._streams[0]!.normals;
  }
  get indices(): GPUBuffer {
    return this._streams[0]!.indices;
  }
  get capacityBytes(): number {
    return this._streams.length * (this.state.vertexCapacity * 24 + this.state.indexCapacity * 4);
  }
  private constructor(
    readonly backend: WebGPUBackend,
    readonly state: NativeResidencyState,
    private readonly _manager: GpuBufferManager
  ) {
    this._owners = new Array(state.maximumPages);
    this._pages = new Uint16Array(state.maximumPages);
  }
  /** Create logical geometry storage from admitted resources;physical slicing and device limits stay inside this adapter.
   * @param backend Sole Scene Backend and its existing Manager.
   * @param directories Validated catalogs used to derive the largest indivisible page and parallel-stream layout.
   * @param options Resident byte/metadata budgets;callers supply no binding limit,BANK size or count.
   * @returns The existing paired allocator/reference/draw adapter;no new submission or per-frame capability query.
   * @throws Invalid or impossible logical budget,single-page/device incompatibility or actual managed/native failure.
   */
  static createManaged(
    backend: WebGPUBackend,
    directories: readonly NativeLodDirectory[],
    options: NativeGeometryStorageOptions,
    placementCounts?: readonly number[]
  ): NativeGeometryPool {
    const plan = prepareNativeStorage(directories, options, backend.device.limits, placementCounts);
    return NativeGeometryPool.create(backend, plan.vertices, plan.indices, plan.maximumPages, plan.banks);
  }
  /** Create bounded physical storage once.
   * @internal Explicit physical-layout seam for renderer diagnostics and compatibility;normal callers use createManaged.
   * @param backend Sole Scene GPU owner.
   * @param vertices Physical vertex capacity for each position/normal array.
   * @param indices Physical uint32 index capacity.
   * @param maximumPages Simultaneous allocations,default64.
   * @param bankCount Maximum physical BANK count. All streams are charged to the same backend manager.
   * @param initialBanks Materialized at creation. Further BANKs are allocated when a reservation needs their addresses.
   * 修改信息：Codex，2026-11-15；三个父资源纳入同一 Backend 显式 Manager 的预算及原 encoder 退休结算，不改变成对地址分配。
   * @returns Pool shared by explicitly resident BANKs;no queue submission.
   * @throws Error for missing/inactive Manager;RangeError for invalid,>32MiB or rejected backing;native errors retain identity after this call's partial backing rollback.
   */
  static create(
    backend: WebGPUBackend,
    vertices: number,
    indices: number,
    maximumPages = 64,
    bankCount = 1,
    initialBanks = bankCount
  ): NativeGeometryPool {
    const state = new NativeResidencyState(vertices, indices, maximumPages, bankCount);
    if (vertices * 24 + indices * 4 > 32 * 1024 * 1024) {
      throw new RangeError('Native physical pool exceeds32MiB.');
    }
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('Native geometry pool requires an initialized Backend buffer manager.');
    }
    const pool = new NativeGeometryPool(backend, state, manager);
    pool._allocateBanks(initialBanks);
    return pool;
  }

  private _allocateBanks(count: number): void {
    const firstBacking = this._backings.length;
    const firstBank = this._streams.length;
    try {
      while (this._streams.length < count) {
        for (const [name, size, usage] of [
          ['positions', this.state.vertexCapacity * 12, GPUBufferUsage.VERTEX],
          ['normals', this.state.vertexCapacity * 12, GPUBufferUsage.VERTEX],
          ['indices', this.state.indexCapacity * 4, GPUBufferUsage.INDEX],
        ] as const) {
          const backing = this._manager.tryCreateBacking({
            label: 'native resident pool ' + name,
            size,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | usage,
          });
          if ('reason' in backing) {
            throw new RangeError('Native resident pool ' + name + ' backing rejected: ' + backing.reason, {
              cause: backing,
            });
          }
          this._backings.push(backing);
        }
        const base = this._backings.length - 3;
        this._streams.push({
          positions: this._backings[base]!.resource.resource!,
          normals: this._backings[base + 1]!.resource.resource!,
          indices: this._backings[base + 2]!.resource.resource!,
        });
      }
    } catch (error) {
      this._streams.length = firstBank;
      for (const backing of this._backings.splice(firstBacking)) {
        this._manager.releaseBacking(backing);
      }
      throw error;
    }
  }

  setBankAllowance(count: number): void {
    if (count !== this.state.availableBanks) {
      this.state.availableBanks = count;
      this._changed();
    }
  }

  /** Retry a blocked view group after its demand survives two actual scene submissions. */
  requestViewGrowth(retry: () => void): void {
    if (this.state.availableBanks < this.state.bankCount && !this._viewGrowthRetries.has(retry)) {
      this._viewGrowthRetries.set(retry, this.backend.frameSubmissionSerial + 2);
    }
  }

  cancelViewGrowth(retry: () => void): void {
    this._viewGrowthRetries.delete(retry);
  }

  notifyFrameSubmitted(): void {
    if (this._waitingBackingSlots && this._manager.availableBackingSlots >= this._waitingBackingSlots) {
      this._waitingBackingSlots = 0;
      this._changed();
    }
    if (this._viewGrowthRetries.size !== 0) {
      queueMicrotask(this._retryViewGrowth);
    }
  }

  private readonly _retryViewGrowth = (): void => {
    for (const [retry, due] of this._viewGrowthRetries) {
      if (this.backend.frameSubmissionSerial >= due) {
        this._viewGrowthRetries.delete(retry);
        retry();
      }
    }
  };

  /** A BANK publishes positions, normals and indices together. Draw metadata shares their manager slots. */
  private _canGrowTo(count: number): boolean {
    const required = (count - this._streams.length) * 3;
    if (this._manager.availableBackingSlots >= required) return true;
    this._waitingBackingSlots = this._waitingBackingSlots ? Math.min(required, this._waitingBackingSlots) : required;
    return false;
  }
  /**
   * @internal Reserve one page;only unborrowed LRU pages can be replaced.
   * @param owner Actual BANK receiving revocation.
   * @param page Resource-local identity.
   * @param vertices Admitted page vertices.
   * @param indices Admitted page index count.
   * @param compactIndices One possible copy per placement in this bank's compact output.
   * @returns A reservation with one installation pin,or -1 when protected working sets consume capacity.
   */
  reserve(
    owner: NativePoolPageOwner,
    page: number,
    vertices: number,
    indices: number,
    compactIndices = indices
  ): number {
    if (this._destroyed) {
      throw new Error('Native physical pool is retired.');
    }
    let slot = this.state.reserve(vertices, indices, compactIndices);
    while (slot === -1) {
      const victim = this.state.oldestUnpinned();
      if (victim === -1) {
        return -1;
      }
      this.release(victim);
      slot = this.state.reserve(vertices, indices, compactIndices);
    }
    if (this.state.bank[slot]! >= this._streams.length) {
      if (!this._canGrowTo(this.state.bank[slot]! + 1)) {
        this.state.release(slot);
        return -1;
      }
      try {
        this._allocateBanks(this.state.bank[slot]! + 1);
      } catch (error) {
        this.state.release(slot);
        throw error;
      }
    }
    this._owners[slot] = owner;
    this._pages[slot] = page;
    this.state.pin(slot);
    return slot;
  }

  /** Admit the group before fetching. When retained slots are supplied, reclaim only for a verified fit. */
  reserveAvailableGroup(
    owner: NativePoolPageOwner,
    extents: readonly NativePageExtent[],
    retainedSlots?: readonly number[],
    allowViewGrowth = false
  ): number[] | undefined {
    const allowance = this.state.availableBanks;
    let slots = this.state.reserveGroup(extents);
    while (slots === undefined) {
      const victims = retainedSlots && this.state.planGroupEvictions(extents, retainedSlots);
      if (victims !== undefined) {
        for (const slot of victims) {
          this.release(slot);
        }
        slots = this.state.reserveGroup(extents)!;
        break;
      }
      if (!allowViewGrowth || this.state.availableBanks === this.state.bankCount) {
        this.state.availableBanks = allowance;
        return undefined;
      }
      // Try each BANK with reclaim before opening another. GPU buffers wait for a complete fit.
      this.state.availableBanks++;
      slots = this.state.reserveGroup(extents);
    }
    let requiredBanks = this._streams.length;
    for (const slot of slots) {
      requiredBanks = Math.max(requiredBanks, this.state.bank[slot]! + 1);
    }
    if (requiredBanks > this._streams.length) {
      if (!this._canGrowTo(requiredBanks)) {
        this.state.availableBanks = allowance;
        for (const slot of slots) this.state.release(slot);
        return undefined;
      }
      try {
        this._allocateBanks(requiredBanks);
      } catch (error) {
        this.state.availableBanks = allowance;
        for (const slot of slots) {
          this.state.release(slot);
        }
        throw error;
      }
    }
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i]!;
      this._owners[slot] = owner;
      this._pages[slot] = extents[i]!.page;
      this.state.pin(slot);
    }
    if (this.state.availableBanks > allowance) {
      this._changed();
    }
    return slots;
  }
  /**
   * @internal
   * @param slot Allocation whose lifetime is extended by a cut or transcode.
   * @returns No value.
   */
  pin(slot: number): void {
    this.state.pin(slot);
    this.state.touch(slot);
  }
  /**
   * @internal
   * @param slot Matching lifetime.
   * @returns No value;capacity listeners wake only when a page becomes replaceable.
   */
  unpin(slot: number): void {
    this.state.unpin(slot);
    if (this.state.pins[slot] === 0) {
      this._changed();
    }
  }
  /**
   * @internal
   * @param slot Known allocation.
   * @returns True only after returning real physical ranges and revoking their old logical owner.
   */
  release(slot: number): boolean {
    if (!this.state.release(slot)) {
      return false;
    }
    const owner = this._owners[slot]!;
    this._owners[slot] = undefined;
    owner.retireNativePage(this._pages[slot]!);
    this._changed();
    return true;
  }
  /**
   * @internal
   * @param listener Retained installation continuation,one per actual Set.
   * @returns No value.
   */
  addCapacityListener(listener: () => void): void {
    this._listeners.add(listener);
  }
  /**
   * @internal
   * @param listener Same retained owner callback.
   * @returns No value;removes late wakeups on owner shutdown.
   */
  removeCapacityListener(listener: () => void): void {
    this._listeners.delete(listener);
  }
  /** Wait for a new eviction opportunity. The waiting installation owns cancellation. */
  async waitForCapacityChange(revision: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.capacityRevision !== revision) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const changed = () => {
        // An already queued notification may refer to the revision just observed by the caller.
        if (this.capacityRevision !== revision) {
          this.removeCapacityListener(changed);
          signal.removeEventListener('abort', abort);
          resolve();
        }
      };
      const abort = () => {
        this.removeCapacityListener(changed);
        reject(signal.reason);
      };
      this.addCapacityListener(changed);
      signal.addEventListener('abort', abort, { once: true });
    });
  }
  /** Release pool GPU parents after all BANK owners have retired.
   * 修改信息：Codex，2026-11-15；用确切 Manager handle 退休三个父资源，原 encoder 结算前仍计费。
   * @returns No value;no GPU completion wait.
   * @throws Error when a live owner still has an allocation.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    if (this.state.usedVertices !== 0) {
      throw new Error('Native BANKs must retire before their physical pool.');
    }
    this._destroyed = true;
    this._listeners.clear();
    this._viewGrowthRetries.clear();
    for (const backing of this._backings) {
      this._manager.releaseBacking(backing);
    }
  }
  /**
   * @private Batch allocation-state notifications outside the mutation stack;no timer or frame polling is introduced.
   */
  private _changed(): void {
    this.capacityRevision++;
    if (this._notification) {
      return;
    }
    this._notification = true;
    queueMicrotask(this._notify);
  }
  /** One retained callback runs only after actual physical availability changes;destroy prevents a queued callback reviving owners. */
  private readonly _notify = (): void => {
    this._notification = false;
    if (this._destroyed) {
      return;
    }
    for (const listener of this._listeners) {
      listener();
    }
  };
}
