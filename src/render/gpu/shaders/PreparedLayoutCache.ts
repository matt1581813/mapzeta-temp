import { PreparedResourceIds } from './PreparedResourceIds.js';
/** The existing native Backend, with checked preparation-time factories and one real device generation. */
export interface ShaderLayoutOwner {
  readonly deviceGeneration: number;
  readonly destroyed: boolean;
  /** Native factory may complete GPU validation asynchronously. */
  createBindGroupLayout(
    descriptor: GPUBindGroupLayoutDescriptor
  ): GPUBindGroupLayout | Promise<GPUBindGroupLayout>;
  /** Native factory may complete GPU validation asynchronously. */
  createPipelineLayout(
    descriptor: GPUPipelineLayoutDescriptor
  ): GPUPipelineLayout | Promise<GPUPipelineLayout>;
}
/** Cache registration options; the budget independently bounds ready layouts and retained failures. */
export interface PreparedLayoutOptions {
  readonly backend: ShaderLayoutOwner;
  readonly maximumEntries?: number;
}
/** Immutable prepared native identity; consumers retain this record outside any frame-time keying. */
export interface NativeLayoutRecord<Descriptor, Layout> {
  readonly key: string;
  readonly deviceGeneration: number;
  readonly owner: ShaderLayoutOwner;
  readonly descriptor: Descriptor;
  readonly layout: Layout;
}
interface CacheStats {
  hitCount: number;
  missCount: number;
  pendingDedupeCount: number;
  failedNegativeHitCount: number;
  createCount: number;
  evictionCount: number;
}

/** Shared pending/negative/FIFO lifecycle used by the two actual native layout caches. No frame-time use. */
export abstract class PreparedLayoutCache<Descriptor, RecordType extends { readonly key: string }> {
  readonly backend: ShaderLayoutOwner;
  readonly deviceGeneration: number;
  private readonly _maximumEntries: number;
  private readonly _ids = new PreparedResourceIds();
  private readonly _entries = new Map<string, RecordType>();
  private readonly _pending = new Map<string, Promise<RecordType>>();
  private readonly _failed = new Map<string, unknown>();
  private readonly _stats: CacheStats = {
    hitCount: 0,
    missCount: 0,
    pendingDedupeCount: 0,
    failedNegativeHitCount: 0,
    createCount: 0,
    evictionCount: 0,
  };
  private _destroyed = false;

  /**
   * @param options Existing Backend and positive ready/negative entry budgets.
   * @throws TypeError for missing owner or invalid registration-time budget.
   */
  constructor(options: PreparedLayoutOptions) {
    if (options.backend === undefined) {
      throw new TypeError('Layout cache requires the existing backend owner.');
    }
    const maximum = options.maximumEntries ?? 256;
    if (!Number.isSafeInteger(maximum) || maximum < 1) {
      throw new TypeError('maximumEntries must be a positive safe integer.');
    }
    this.backend = options.backend;
    this.deviceGeneration = options.backend.deviceGeneration;
    this._maximumEntries = maximum;
  }

  /** Ready records retained by this cache, independent of consumer-held records. */
  get readyCount(): number {
    return this._entries.size;
  }
  /** Retained concrete preparation failures, bounded independently of ready records. */
  get failedCount(): number {
    return this._failed.size;
  }

  /**
   * @param key Full layout digest from a prepared record.
   * @returns Ready record without preparing native work.
   * @throws Error for stale ownership or malformed digest.
   */
  get(key: string): RecordType | undefined {
    this._assertAlive();
    return this._entries.get(key);
  }

  /**
   * @param key Full prepared layout digest.
   * @returns Whether a ready/negative reference was removed.
   * @throws TypeError for a malformed digest.
   */
  invalidate(key: string): boolean {
    return this._entries.delete(key) || this._failed.delete(key);
  }

  /** Drop ready/failed/pending publication references; an earlier operation cannot republish into the cleared maps.
   * @returns No value.
   */
  clear(): void {
    this._entries.clear();
    this._failed.clear();
    this._pending.clear();
  }

  /** Revoke this cache instance and release references; layouts have no native destroy operation.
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
   * @returns Immutable diagnostic counters; never called to construct a per-frame snapshot.
   */
  getStats(): Readonly<CacheStats> {
    return Object.freeze({ ...this._stats });
  }

  /**
   * @internal Prepare an already captured/keyed descriptor; asynchronous completion can invalidate its device proof.
   */
  protected async _getOrCreate(signature: string, descriptor: Descriptor): Promise<RecordType> {
    this._assertAlive();
    const identity = this._ids.acquire(signature);
    const key = identity.id;
    const ready = this._entries.get(key);
    if (ready !== undefined) {
      this._stats.hitCount++;
      return ready;
    }
    const failed = this._failed.get(key);
    if (failed !== undefined) {
      this._stats.failedNegativeHitCount++;
      throw failed;
    }
    const pending = this._pending.get(key);
    if (pending !== undefined) {
      this._stats.pendingDedupeCount++;
      const record = await pending;
      // Every waiter crossed an actual async boundary; the first publisher cannot certify another waiter's device lifetime.
      this._assertAlive();
      return record;
    }
    this._stats.missCount++;
    this._stats.createCount++;
    const operation = this._createRecord(key, descriptor);
    this._pending.set(key, operation);
    try {
      const record = await operation;
      this._ids.retain(record, identity);
      this._assertAlive();
      if (this._pending.get(key) === operation) {
        this._pending.delete(key);
        this._entries.set(key, record);
        this._evict(this._entries);
      }
      return record;
    } catch (error) {
      if (this._pending.get(key) === operation) {
        this._pending.delete(key);
        if (typeof error === 'object' && error !== null) {
          this._ids.retain(error, identity);
        }
        this._failed.set(key, error);
        this._evict(this._failed);
      }
      throw error;
    }
  }

  /**
   * @internal Actual lifetime check at preparation/async completion boundaries; never invoked per draw.
   */
  protected _assertAlive(): void {
    if (
      this._destroyed ||
      this.backend.destroyed ||
      this.backend.deviceGeneration !== this.deviceGeneration
    ) {
      throw new Error('Shader layout cache is destroyed or stale.');
    }
  }

  /**
   * @internal Implement one native layout factory; the base class owns concurrent publication and diagnostics.
   */
  protected abstract _createRecord(key: string, descriptor: Descriptor): Promise<RecordType>;

  /**
   * @private A configuration budget bounds retained strong references, without pretending to destroy native layouts.
   */
  private _evict<T>(entries: Map<string, T>): void {
    while (entries.size > this._maximumEntries) {
      entries.delete(entries.keys().next().value!);
      this._stats.evictionCount++;
    }
  }
}
