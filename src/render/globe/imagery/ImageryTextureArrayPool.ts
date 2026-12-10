// Residency/admission adapted from Cesium WebGPUImageryTextureArrayPool (Apache-2.0).
// Accepted source and original specs: artifacts/migration/imageryArrayPool/reference.
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';

const bankTargetBytes = 64 * 1024 * 1024;
const defaultMaximumBytes = 1024 * 1024 * 1024;
const maximumIdleRecords = 512;
/** A new source cannot fit even in an empty batch;split/bank-count and native failures remain distinct. */
export class ImageryArrayCapacityError extends Error {
  /** Preserve a real byte-capacity failure so the owning collection may retire inactive caches once. */
  constructor() {
    super('Imagery bank budget cannot admit the next surface batch.');
    this.name = 'ImageryArrayCapacityError';
  }
}
/** Native caller texture metadata; only registerSource creates receipts accepted by this pool. */
export interface ImageryArraySource {
  readonly width: number;
  readonly height: number;
  readonly format: 'rgba8unorm' | 'rgba8unorm-srgb';
  readonly mipLevelCount: number;
}
/** One stable sampling view and sampler;raw/sRGB view aliases can share one native storage bank and its layer addresses. */
export interface ImageryArrayBank {
  readonly id: number;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly sampler: GPUSampler;
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly mipLevelCount: number;
  readonly layers: number;
}
/** One physical layer per source; ready means queue acceptance, not GPU-idle completion. */
export interface ImageryArrayResidency {
  readonly source: ImageryArraySource;
  readonly bank: ImageryArrayBank;
  readonly layer: number;
  readonly state: 'reserved' | 'queued' | 'ready';
  readonly released: boolean;
}
/** Preparation-only mutable batch. Admission preserves source order and binds at most two array views,including aliases of one physical bank. */
export interface ImageryArrayBatch {
  banks: ImageryArrayBank[];
  slots: number[];
  layers: number[];
  residencies: ImageryArrayResidency[];
}
/** Immutable resolution retained by the draw consumer, with no native allocation on memo hits. */
export interface ImageryArrayResolution {
  readonly banks: readonly ImageryArrayBank[];
  readonly slots: readonly number[];
  readonly layers: readonly number[];
  readonly residencies: readonly ImageryArrayResidency[];
}
interface Bank extends ImageryArrayBank {
  key: string;
  free: number[];
  views: Map<ImageryArraySource['format'], Bank>;
}
interface Source {
  receipt: ImageryArraySource;
  texture: GPUTexture | undefined;
  sampler: Readonly<GPUSamplerDescriptor>;
  key: string;
  residency: Residency | undefined;
}
interface Residency extends ImageryArrayResidency {
  bank: Bank;
  state: 'reserved' | 'queued' | 'ready';
  released: boolean;
  promise: Promise<void> | undefined;
  error: unknown;
}
interface ResolutionRecord {
  sources: readonly ImageryArraySource[];
  value: ImageryArrayResolution;
  users: number;
}

/**
 * @private Count RGBA bytes including the original allocated mip chain.
 * @param {ImageryArraySource} source Captured native dimensions/mips.
 * @returns {number} Bytes per layer.
 */
function layerBytes(source: ImageryArraySource): number {
  let bytes = 0;
  for (let level = 0; level < source.mipLevelCount; level++) {
    bytes += Math.max(source.width >> level, 1) * Math.max(source.height >> level, 1) * 4;
  }
  return bytes;
}
/**
 * @private Compare ordered receipt identities without keys, snapshots or allocations.
 * @param {readonly ImageryArraySource[]} a Stored sequence.
 * @param {readonly ImageryArraySource[]} b Requested sequence.
 * @returns {boolean} Exact identity/order equality.
 */
function sameSequence(a: readonly ImageryArraySource[], b: readonly ImageryArraySource[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) {
      return false;
    }
  }
  return true;
}
/**
 * @private Determine whether a memo still owns its actual layers.
 * @param {ImageryArrayResolution} value Existing resolution.
 * @returns {boolean} No source residency has retired.
 */
function isLive(value: ImageryArrayResolution): boolean {
  for (const residency of value.residencies) {
    if (residency.released) {
      return false;
    }
  }
  return true;
}

/** Scene-owned, bounded imagery array banks. Source/batch preparation is separate from stable frame encoding. */
export class ImageryTextureArrayPool {
  readonly statistics = {
    banks: 0,
    allocatedBytes: 0,
    residentLayers: 0,
    copySubmissions: 0,
    copiedLayers: 0,
    reservationFailures: 0,
    duplicateLayers: 0,
  };
  private readonly _backend: WebGPUBackend;
  private readonly _generation: number;
  private readonly _maximumBytes: number;
  private readonly _sources = new Map<ImageryArraySource, Source>();
  private readonly _categories = new Map<string, Bank[]>();
  private readonly _banks: Bank[] = [];
  private _memo = new WeakMap<ImageryArraySource, ResolutionRecord[]>();
  private readonly _idleRecords = new Set<ResolutionRecord>();
  private _queue: Residency[] = [];
  private _flush: Promise<void> | undefined;
  private _destroyed = false;
  /**
   * @param options Sole Scene Backend and optional total bank byte budget (default 1 GiB).
   * @throws RangeError for an invalid entry budget.
   */
  constructor(options: { backend: WebGPUBackend; maximumBytes?: number }) {
    const maximumBytes = options.maximumBytes ?? defaultMaximumBytes;
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
      throw new RangeError('maximumBytes must be a nonnegative safe integer.');
    }
    this._backend = options.backend;
    this._generation = options.backend.deviceGeneration;
    this._maximumBytes = maximumBytes;
  }
  /** Live source owners, not leases or copied mip count. */
  get sourceCount(): number {
    return this._sources.size;
  }
  /** Unretained memo records only; pinned consumers are counted by their actual lifetime. */
  get idleResolutionCount(): number {
    return this._idleRecords.size;
  }
  /**
   * @returns Whether explicit pool destruction has completed.
   */
  isDestroyed(): boolean {
    return this._destroyed;
  }

  /**
   * Capture one caller-owned immutable imagery source before admitting any batch.
   * @param options Same-Backend 2D/single-layer/single-sample RGBA8 COPY_SRC texture and its color sampler descriptor.
   * @returns Opaque stable source receipt; caller retains native texture ownership and releases this receipt before retiring it.
   * @throws Error for inactive ownership or incompatible texture/compare sampler. Native bank creation validates remaining sampler semantics.
   */
  registerSource(options: { texture: GPUTexture; sampler: GPUSamplerDescriptor }): ImageryArraySource {
    this._active();
    const texture = options.texture;
    if (!this._backend.hasTextureResource(texture)) {
      throw new Error('Imagery source texture is retired or foreign to this Backend.');
    }
    if (texture.format !== 'rgba8unorm' && texture.format !== 'rgba8unorm-srgb') {
      throw new Error('Imagery array source format must be RGBA8 UNORM or sRGB.');
    }
    if (texture.dimension !== '2d' || texture.depthOrArrayLayers !== 1 || texture.sampleCount !== 1) {
      throw new Error('Imagery array source must be 2D, single-layer and single-sample.');
    }
    if ((texture.usage & GPUTextureUsage.COPY_SRC) === 0) {
      throw new Error('Imagery array source requires COPY_SRC usage.');
    }
    const descriptor = options.sampler;
    if (descriptor.compare !== undefined) {
      throw new Error('Imagery color arrays cannot use a comparison sampler.');
    }
    // Canonical WebGPU defaults are captured once. Labels and property insertion order do not split equivalent categories.
    const sampler = Object.freeze({
      addressModeU: descriptor.addressModeU ?? 'clamp-to-edge',
      addressModeV: descriptor.addressModeV ?? 'clamp-to-edge',
      addressModeW: descriptor.addressModeW ?? 'clamp-to-edge',
      magFilter: descriptor.magFilter ?? 'nearest',
      minFilter: descriptor.minFilter ?? 'nearest',
      mipmapFilter: descriptor.mipmapFilter ?? 'nearest',
      lodMinClamp: descriptor.lodMinClamp ?? 0,
      lodMaxClamp: descriptor.lodMaxClamp ?? 32,
      maxAnisotropy: descriptor.maxAnisotropy ?? 1,
    });
    const receipt = Object.freeze({
      width: texture.width,
      height: texture.height,
      format: texture.format,
      mipLevelCount: texture.mipLevelCount,
    });
    // Codex,2026-10-31:RGBA8 UNORM/sRGB copies are format-compatible. Keep each
    // source's mip bytes in its own layer while sharing compatible storage capacity.
    // The per-source interpretation remains on the actual cached array view.
    const key = [
      receipt.width,
      receipt.height,
      'rgba8unorm',
      receipt.mipLevelCount,
      sampler.addressModeU,
      sampler.addressModeV,
      sampler.addressModeW,
      sampler.magFilter,
      sampler.minFilter,
      sampler.mipmapFilter,
      sampler.lodMinClamp,
      sampler.lodMaxClamp,
      sampler.maxAnisotropy,
    ].join('|');
    this._sources.set(receipt, { receipt, texture, sampler, key, residency: undefined });
    return receipt;
  }
  /**
   * @returns Empty preparation state; stable draw consumers retain a committed resolution instead.
   */
  beginBatch(): ImageryArrayBatch {
    return { banks: [], slots: [], layers: [], residencies: [] };
  }
  /**
   * @param receipt Live source from registerSource.
   * @param batch Current ordered preparation batch.
   * @returns False for exhausted budget or a third bank; rejected sources never enter the batch and never gain duplicate layers.
   * @throws Error for retired/foreign ownership.
   */
  admit(receipt: ImageryArraySource, batch: ImageryArrayBatch): boolean {
    this._active();
    const source = this._source(receipt);
    let residency = source.residency;
    if (residency === undefined) {
      residency = this._reserve(source, batch.banks);
      if (residency === undefined) {
        return false;
      }
      source.residency = residency;
    }
    let slot = batch.banks.indexOf(residency.bank);
    if (slot < 0) {
      if (batch.banks.length === 2) {
        return false;
      }
      slot = batch.banks.length;
      batch.banks.push(residency.bank);
    }
    batch.slots.push(slot);
    batch.layers.push(residency.layer);
    batch.residencies.push(residency);
    return true;
  }
  /**
   * @param sources Exactly the admitted sequence.
   * @param batch Preparation result for these sources.
   * @returns No value; keeps an existing live resolution stable.
   * @throws Error for an incomplete or incorrectly ordered commit.
   */
  commitBatch(sources: readonly ImageryArraySource[], batch: ImageryArrayBatch): void {
    if (sources.length === 0 || sources.length !== batch.residencies.length) {
      throw new Error('Imagery texture-array batch is incomplete.');
    }
    for (let index = 0; index < sources.length; index++) {
      if (batch.residencies[index]!.source !== sources[index]) {
        throw new Error('Imagery texture-array commit order differs from admission.');
      }
    }
    const first = sources[0]!;
    let records = this._memo.get(first);
    if (records === undefined) {
      records = [];
      this._memo.set(first, records);
    }
    let existing: ResolutionRecord | undefined;
    for (let index = records.length - 1; index >= 0; index--) {
      const record = records[index]!;
      if (!isLive(record.value)) {
        records.splice(index, 1);
        this._idleRecords.delete(record);
      } else if (existing === undefined && sameSequence(record.sources, sources)) {
        existing = record;
      }
    }
    if (existing !== undefined) {
      this._touch(existing);
      return;
    }
    const record: ResolutionRecord = {
      sources: sources.slice(),
      value: Object.freeze({
        banks: Object.freeze(batch.banks.slice()),
        slots: Object.freeze(batch.slots.slice()),
        layers: Object.freeze(batch.layers.slice()),
        residencies: Object.freeze(batch.residencies.slice()),
      }),
      users: 0,
    };
    records.push(record);
    this._idleRecords.add(record);
    this._trimIdle();
  }
  /**
   * @param sources Nonempty ordered live sources.
   * @returns Stable immutable at-most-two-bank resolution; a hit creates no native view/sampler/texture or new resolution.
   * @throws Error if the caller must split this batch or an owner retired.
   */
  resolveBatch(sources: readonly ImageryArraySource[]): ImageryArrayResolution {
    this._active();
    if (sources.length === 0) {
      throw new Error('Imagery texture-array batch is incomplete.');
    }
    const record = this._findRecord(sources);
    if (record !== undefined) {
      this._touch(record);
      return record.value;
    }
    const batch = this.beginBatch();
    for (const source of sources) {
      if (!this.admit(source, batch)) {
        throw new Error('Imagery texture-array batch cannot be resolved within two banks or bank budget.');
      }
    }
    this.commitBatch(sources, batch);
    return this._findRecord(sources)!.value;
  }
  /**
   * @param sources Ordered draw-consumer sequence.
   * @returns No value; pins actual slot/layer ownership until its consumer releases it.
   * @throws Error if admission fails.
   */
  retainBatch(sources: readonly ImageryArraySource[]): void {
    this.resolveBatch(sources);
    const record = this._findRecord(sources)!;
    if (record.users++ === 0) {
      this._idleRecords.delete(record);
    }
  }
  /**
   * @param sources Previously retained sequence; already invalidated sources are ignored.
   * @returns No value; newly idle records stay within the same 512-record bound.
   * @throws Error for a live resolution released without a matching retain.
   */
  releaseBatch(sources: readonly ImageryArraySource[]): void {
    const record = this._findRecord(sources);
    if (record === undefined) {
      return;
    }
    if (record.users === 0) {
      throw new Error('Imagery batch has no retained consumer.');
    }
    if (--record.users === 0) {
      this._idleRecords.add(record);
      this._trimIdle();
    }
  }
  /**
   * @param receipt Registered source.
   * @returns Its one physical residency, or undefined before admission/after retirement; explicit inspection does not allocate a snapshot.
   */
  getResidency(receipt: ImageryArraySource): ImageryArrayResidency | undefined {
    return this._sources.get(receipt)?.residency;
  }

  /** Reclaim unreferenced array slots at an actual capacity failure,without retiring source pixels or bank storage.
   * @returns Number of slots returned to existing banks;all retained draw batches and unfinished native copies remain valid.
   * @throws Actual pool/device retirement at this resource-preparation boundary.
   * Modification: Codex,2026-10-31 — source/terrain cache lifetimes can outlive a finite array budget. Inspect existing batch retains only on pressure,never in the frame loop;queued standalone ensureResident work also owns its slot until queue acceptance.
   */
  releaseUnusedResidencies(): number {
    this._active();
    const retained = new Set<ImageryArrayResidency>();
    for (const source of this._sources.values()) {
      const records = this._memo.get(source.receipt);
      if (records !== undefined) {
        for (const record of records) {
          if (record.users !== 0 && isLive(record.value)) {
            for (const residency of record.value.residencies) {
              retained.add(residency);
            }
          }
        }
      }
    }
    let released = 0;
    for (const source of this._sources.values()) {
      const residency = source.residency;
      if (residency !== undefined && residency.state !== 'queued' && !retained.has(residency)) {
        source.residency = undefined;
        residency.released = true;
        residency.bank.free.push(residency.layer);
        this.statistics.residentLayers--;
        released++;
      }
    }
    return released;
  }

  /**
   * @param sources Ordered admitted source sequence.
   * @returns Resolves after all mip copies have been accepted by the same native queue; no GPU-idle wait.
   * @throws Error for retirement, bank admission or native submission failure; retry retains the same layer.
   */
  async ensureResident(sources: readonly ImageryArraySource[]): Promise<void> {
    let pending: Promise<void>[] | undefined;
    for (const entry of this.resolveBatch(sources).residencies) {
      const residency = entry as Residency;
      if (residency.state === 'ready') {
        continue;
      }
      residency.promise ??= this._schedule(residency);
      (pending ??= []).push(residency.promise);
    }
    if (pending !== undefined) {
      await Promise.all(pending);
    }
  }
  /**
   * @param receipt Retiring source handle.
   * @returns Whether it owned live state; releases its one layer but never destroys the caller texture.
   */
  releaseSource(receipt: ImageryArraySource): boolean {
    const source = this._sources.get(receipt);
    if (source === undefined) {
      return false;
    }
    this._sources.delete(receipt);
    source.texture = undefined;
    const residency = source.residency;
    if (residency !== undefined) {
      residency.released = true;
      residency.bank.free.push(residency.layer);
      this.statistics.residentLayers--;
    }
    return true;
  }
  /** Close source/bank/native ownership before the Backend.
   * @returns No value; queued requests reject without starting another submit.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const receipt of this._sources.keys()) {
      this.releaseSource(receipt);
    }
    this._queue.length = 0;
    if (!this._backend.destroyed) {
      for (const bank of this._banks) {
        this._backend.releaseSamplerResource(bank.sampler);
        this._backend.releaseTextureResource(bank.texture);
      }
    }
    this._banks.length = 0;
    this._categories.clear();
    this._idleRecords.clear();
    this._memo = new WeakMap();
    this.statistics.banks = 0;
    this.statistics.allocatedBytes = 0;
  }

  /**
   * @private Enforce actual pool/device ownership at preparation and await boundaries.
   */
  private _active(): void {
    if (this._destroyed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
      throw new Error('Imagery array pool/device generation is retired.');
    }
  }
  /**
   * @private Resolve a factory-created source receipt, including real retirement.
   */
  private _source(receipt: ImageryArraySource): Source {
    const source = this._sources.get(receipt);
    if (source === undefined) {
      throw new Error('Imagery source is retired or foreign to this pool.');
    }
    return source;
  }
  /**
   * @private Reserve one independent source layer, preferring this batch's compatible storage before allocation.
   * Modification: Codex,2026-10-31 — select the source's cached view before consuming the shared free slot;alias failure keeps existing consumers intact.
   */
  private _reserve(source: Source, preferred: readonly ImageryArrayBank[]): Residency | undefined {
    let bank: Bank | undefined;
    for (const item of preferred) {
      const candidate = item as Bank;
      if (candidate.key === source.key && candidate.free.length > 0) {
        bank = candidate;
        break;
      }
    }
    let banks = this._categories.get(source.key);
    if (banks === undefined) {
      banks = [];
      this._categories.set(source.key, banks);
    }
    if (bank === undefined) {
      for (const candidate of banks) {
        if (candidate.free.length > 0) {
          bank = candidate;
          break;
        }
      }
    }
    if (bank === undefined) {
      bank = this._createBank(source);
      if (bank === undefined) {
        this.statistics.reservationFailures++;
        return undefined;
      }
      banks.push(bank);
    }
    bank = this._bankView(bank, source.receipt.format);
    const residency: Residency = {
      source: source.receipt,
      bank,
      layer: bank.free.pop()!,
      state: 'reserved',
      released: false,
      promise: undefined,
      error: undefined,
    };
    this.statistics.residentLayers++;
    return residency;
  }
  /**
   * @private Allocate compatible RGBA8 storage within the original64MiB/device/byte bounds;each source keeps its own full mip chain.
   * Modification: Codex,2026-10-31 — declare the sRGB-compatible view once;budget and retirement count the physical parent only.
   */
  private _createBank(source: Source): Bank | undefined {
    const receipt = source.receipt;
    const bytes = layerBytes(receipt);
    const layers = Math.max(
      1,
      Math.min(this._backend.device.limits.maxTextureArrayLayers, Math.floor(bankTargetBytes / bytes))
    );
    const byteLength = bytes * layers;
    if (this.statistics.allocatedBytes + byteLength > this._maximumBytes) {
      return undefined;
    }
    const id = this._banks.length + 1;
    const texture = this._backend.createTextureResource({
      label: `MapZeta imagery array bank ${id}`,
      size: { width: receipt.width, height: receipt.height, depthOrArrayLayers: layers },
      format: 'rgba8unorm',
      viewFormats: ['rgba8unorm-srgb'],
      mipLevelCount: receipt.mipLevelCount,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    let view: GPUTextureView;
    let sampler: GPUSampler;
    try {
      view = this._backend.createTextureView(texture, { format: receipt.format, dimension: '2d-array' });
      sampler = this._backend.createSamplerResource(source.sampler);
    } catch (error) {
      this._backend.releaseTextureResource(texture);
      throw error;
    }
    const free: number[] = [];
    for (let layer = layers - 1; layer >= 0; layer--) {
      free.push(layer);
    }
    const bank: Bank = {
      id,
      key: source.key,
      texture,
      view,
      sampler,
      width: receipt.width,
      height: receipt.height,
      format: receipt.format,
      mipLevelCount: receipt.mipLevelCount,
      layers,
      free,
      views: new Map(),
    };
    bank.views.set(receipt.format, bank);
    this._banks.push(bank);
    this.statistics.banks = this._banks.length;
    this.statistics.allocatedBytes += byteLength;
    return bank;
  }
  /**
   * @private Cache at most two sampling interpretations of one native parent;both aliases share its free-list and retire with that parent.
   * @param bank Actual compatible storage or one of its existing aliases.
   * @param format Source interpretation already admitted by registerSource.
   * @returns Stable view alias;the caller reserves a different physical layer for each source.
   * @throws Native view creation error without consuming a slot or retiring the live parent.
   */
  private _bankView(bank: Bank, format: ImageryArraySource['format']): Bank {
    let alias = bank.views.get(format);
    if (alias === undefined) {
      const view = this._backend.createTextureView(bank.texture, { format, dimension: '2d-array' });
      alias = { ...bank, format, view };
      bank.views.set(format, alias);
    }
    return alias;
  }
  /**
   * @private Find an exact live sequence without creating string keys or nested WeakMap trees.
   */
  private _findRecord(sources: readonly ImageryArraySource[]): ResolutionRecord | undefined {
    const records = this._memo.get(sources[0]!);
    if (records !== undefined) {
      for (const record of records) {
        if (sameSequence(record.sources, sources) && isLive(record.value)) {
          return record;
        }
      }
    }
    return undefined;
  }
  /**
   * @private Refresh only an evictable record's LRU position.
   */
  private _touch(record: ResolutionRecord): void {
    if (record.users === 0) {
      this._idleRecords.delete(record);
      this._idleRecords.add(record);
    }
  }
  /**
   * @private Bound only unretained memo records; never remap a live consumer to different layers.
   */
  private _trimIdle(): void {
    while (this._idleRecords.size > maximumIdleRecords) {
      const record = this._idleRecords.values().next().value!;
      this._idleRecords.delete(record);
      const first = record.sources[0]!;
      const records = this._memo.get(first)!;
      records.splice(records.indexOf(record), 1);
      if (records.length === 0) {
        this._memo.delete(first);
      }
    }
  }
  /**
   * @private Share one pending batch submit across sources; a rejected native submit can be retried in the same layer.
   */
  private _schedule(residency: Residency): Promise<void> {
    residency.state = 'queued';
    this._queue.push(residency);
    this._flush ??= this._runFlush();
    return this._flush.then(() => {
      if (residency.state !== 'ready') {
        const error =
          residency.error ?? new Error('Imagery source retired before its array residency was copied.');
        residency.promise = undefined;
        residency.error = undefined;
        if (!residency.released) {
          residency.state = 'reserved';
        }
        throw error;
      }
    });
  }
  /**
   * @private Copy all original mip levels after the actual encoder boundary is free. Timers only defer queued resource preparation; they never produce frames or wait for GPU idle.
   */
  private async _runFlush(): Promise<void> {
    await Promise.resolve();
    // All MapZeta render/compute/copy frame work shares one transaction, unlike the legacy external-compute flag.
    for (
      let waits = 0;
      this._backend.frameActive &&
      !this._destroyed &&
      !this._backend.destroyed &&
      this._backend.deviceGeneration === this._generation;
      waits++
    ) {
      await new Promise<void>((resolve) => setTimeout(resolve, waits < 64 ? 0 : 8));
    }
    const queue = this._queue;
    this._queue = [];
    this._flush = undefined;
    const accepted: Residency[] = [];
    for (const residency of queue) {
      const source = this._sources.get(residency.source);
      const texture = source?.texture;
      if (
        this._destroyed ||
        this._backend.destroyed ||
        this._backend.deviceGeneration !== this._generation ||
        residency.released ||
        texture === undefined ||
        !this._backend.hasTextureResource(texture)
      ) {
        residency.error = new Error('Imagery source/device retired before its array residency copy.');
        continue;
      }
      accepted.push(residency);
    }
    if (accepted.length === 0) {
      return;
    }
    try {
      const encoder = this._backend.createTextureWorkEncoder();
      for (const residency of accepted) {
        const source = this._sources.get(residency.source)!.texture!;
        const bank = residency.bank;
        for (let level = 0; level < bank.mipLevelCount; level++) {
          encoder.copyTextureToTexture(
            { texture: source, mipLevel: level },
            { texture: bank.texture, mipLevel: level, origin: { x: 0, y: 0, z: residency.layer } },
            {
              width: Math.max(bank.width >> level, 1),
              height: Math.max(bank.height >> level, 1),
              depthOrArrayLayers: 1,
            }
          );
        }
      }
      this._backend.submitTextureWork(encoder);
      this.statistics.copySubmissions++;
      this.statistics.copiedLayers += accepted.length;
      for (const residency of accepted) {
        residency.state = 'ready';
      }
    } catch (error) {
      for (const residency of accepted) {
        residency.error = error;
      }
    }
  }
}
