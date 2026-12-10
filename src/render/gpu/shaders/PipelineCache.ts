import { PipelineHandle } from './PipelineHandle.js';
import type { NativePipeline } from './PipelineHandle.js';
import { createPipelineReport, PipelineCompilationError } from './PipelineReport.js';
import type { PipelineReport } from './PipelineReport.js';
import { createShaderDiagnostic, ShaderDiagnosticError } from './ShaderDiagnostic.js';

export interface PipelineAcquireOptions<T extends NativePipeline> {
  readonly pipelineKey: string;
  readonly deviceGeneration: string | number;
  readonly compile: (
    handle: PipelineHandle<T>
  ) =>
    | { readonly pipeline: T; readonly report?: PipelineReport }
    | Promise<{ readonly pipeline: T; readonly report?: PipelineReport }>;
}
interface Entry<T extends NativePipeline> {
  readonly handle: PipelineHandle<T>;
  promise: Promise<PipelineHandle<T>> | undefined;
}
interface Statistics {
  hit: number;
  pending: number;
  miss: number;
  compileSuccess: number;
  compileFailure: number;
  negativeHit: number;
  release: number;
  stale: number;
}

/** One device/domain's typed native pipeline cache; compute/render share lifecycle implementation, not native identities. */
export class PipelineCache<T extends NativePipeline> {
  readonly deviceGeneration: string | number;
  private readonly _entries = new Map<string, Entry<T>>();
  private readonly _negative = new Map<string, PipelineReport>();
  private readonly _handles = new Set<PipelineHandle<T>>();
  private readonly _maximumNegativeEntries: number;
  private readonly _stats: Statistics = {
    hit: 0,
    pending: 0,
    miss: 0,
    compileSuccess: 0,
    compileFailure: 0,
    negativeHit: 0,
    release: 0,
    stale: 0,
  };
  private _destroyed = false;

  /**
   * @param options Actual immutable device generation and optional positive CPU failure-report budget.
   * @throws RangeError for an invalid budget.
   */
  constructor(options: {
    readonly deviceGeneration: string | number;
    readonly maximumNegativeEntries?: number;
  }) {
    const maximum = options.maximumNegativeEntries ?? 256;
    if (!Number.isSafeInteger(maximum) || maximum < 1) {
      throw new RangeError('maximumNegativeEntries must be positive.');
    }
    this.deviceGeneration = options.deviceGeneration;
    this._maximumNegativeEntries = maximum;
  }
  /** Live/pending entries, excluding canceled handles still held by consumers. */
  get size(): number {
    return this._entries.size;
  }
  /**
   * @returns Whether the immutable device owner has been permanently retired.
   */
  isDestroyed(): boolean {
    return this._destroyed;
  }
  /**
   * @param key Already prepared identity.
   * @returns Current logical handle without acquiring.
   */
  getHandle(key: string): PipelineHandle<T> | undefined {
    return this._entries.get(key)?.handle;
  }
  /**
   * @param key Already prepared identity.
   * @returns A retained ready handle or undefined; performs no preparation, hash or native work.
   */
  acquireReadyPipeline(key: string): PipelineHandle<T> | undefined {
    if (this._destroyed) {
      return undefined;
    }
    const handle = this._entries.get(key)?.handle;
    if (handle?.state !== 'ready') {
      return undefined;
    }
    handle.acquire();
    this._stats.hit++;
    return handle;
  }
  /**
   * @param options Prepared domain/device key and native factory.
   * @returns One acquired ready logical handle.
   * @throws Error for stale ownership, cached or actual failure.
   */
  async acquirePipeline(options: PipelineAcquireOptions<T>): Promise<PipelineHandle<T>> {
    if (this._destroyed || options.deviceGeneration !== this.deviceGeneration) {
      throw this._cacheError(
        options.pipelineKey,
        'pipeline-owner-stale',
        'Pipeline cache is destroyed or belongs to another device generation.'
      );
    }
    let entry = this._entries.get(options.pipelineKey);
    if (entry !== undefined) {
      entry.handle.acquire();
      if (entry.handle.state === 'ready') {
        this._stats.hit++;
        return entry.handle;
      }
      this._stats.pending++;
      try {
        await entry.promise;
        if (entry.handle.state === 'stale' || entry.handle.state === 'destroyed') {
          throw entry.handle.error!;
        }
        return entry.handle;
      } catch (error) {
        entry.handle.release();
        this._retireHandle(entry.handle);
        throw error;
      }
    }
    const negative = this._negative.get(options.pipelineKey);
    if (negative !== undefined) {
      this._stats.negativeHit++;
      throw new PipelineCompilationError(negative);
    }
    const handle = new PipelineHandle<T>({
      pipelineKey: options.pipelineKey,
      deviceGeneration: this.deviceGeneration,
    });
    handle.acquire();
    handle.beginCompilation();
    entry = { handle, promise: undefined };
    this._entries.set(options.pipelineKey, entry);
    this._handles.add(handle);
    this._stats.miss++;
    entry.promise = this._compile(entry, options.compile);
    try {
      await entry.promise;
      if (handle.state === 'stale' || handle.state === 'destroyed') {
        throw handle.error!;
      }
      return handle;
    } catch (error) {
      handle.release();
      this._retireHandle(handle);
      throw error;
    }
  }
  /**
   * @param handle Caller-owned acquired reference, including a retired handle.
   * @returns Remaining references; final release drops the ready native pipeline.
   */
  release(handle: PipelineHandle<T>): number {
    if (!this._handles.has(handle)) {
      return 0;
    }
    const hadReference = handle.refCount > 0;
    const remaining = handle.release();
    if (hadReference) {
      this._stats.release++;
    }
    if (
      remaining === 0 &&
      handle.state === 'ready' &&
      this._entries.get(handle.pipelineKey)?.handle === handle
    ) {
      this._entries.delete(handle.pipelineKey);
    }
    this._retireHandle(handle);
    return remaining;
  }
  /**
   * @param key Prepared logical identity to cancel/retry.
   * @returns Whether live or negative ownership was revoked; late results cannot republish.
   */
  invalidate(key: string): boolean {
    if (this._destroyed) {
      return false;
    }
    const entry = this._entries.get(key);
    let invalidated = false;
    if (entry !== undefined) {
      if (entry.handle.markStale()) {
        this._stats.stale++;
      }
      this._entries.delete(key);
      this._retireHandle(entry.handle);
      invalidated = true;
    }
    return this._negative.delete(key) || invalidated;
  }
  /**
   * @param info Backend-coordinated loss reason.
   * @returns Retired handle count; the instance cannot be rebound to another device.
   */
  markDeviceLost(info?: { readonly message: string }): number {
    if (this._destroyed) {
      return 0;
    }
    let retired = 0;
    this._destroyed = true;
    for (const entry of this._entries.values()) {
      if (
        entry.handle.markStale(
          this._cacheError(
            entry.handle.pipelineKey,
            'pipeline-device-lost',
            info?.message ?? 'WebGPU device was lost.'
          )
        )
      ) {
        retired++;
        this._stats.stale++;
      }
      this._retireHandle(entry.handle);
    }
    this._entries.clear();
    this._negative.clear();
    return retired;
  }
  /**
   * @param generation Replacement identity used in the old owner's retirement reason.
   * @returns Retired handle count.
   */
  invalidateGeneration(generation: string | number): number {
    return this.markDeviceLost({ message: `Pipeline owner retired for device generation ${generation}.` });
  }
  /**
   * @returns Detached explicit diagnostics; not called for per-frame snapshots.
   */
  getStatistics(): Readonly<Statistics & { size: number; negativeSize: number }> {
    return Object.freeze({ ...this._stats, size: this._entries.size, negativeSize: this._negative.size });
  }
  /** Drop native references while leaving logical consumer releases valid.
   * @returns No value.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const handle of this._handles) {
      handle.destroy();
      this._retireHandle(handle);
    }
    this._entries.clear();
    this._negative.clear();
  }

  /**
   * @private Settle only this operation's entry; the same key may already name a replacement.
   */
  private async _compile(
    entry: Entry<T>,
    compile: PipelineAcquireOptions<T>['compile']
  ): Promise<PipelineHandle<T>> {
    const handle = entry.handle;
    try {
      const result = await compile(handle);
      if (handle.state !== 'compiling') {
        throw handle.error!;
      }
      if (result.pipeline === undefined || result.pipeline === null) {
        throw new Error('Native compiler returned no pipeline.');
      }
      if (result.report !== undefined && result.report.status !== 'ready') {
        throw new Error('Native pipeline success requires a ready report.');
      }
      handle.resolve(result.pipeline, result.report);
      this._stats.compileSuccess++;
      if (handle.refCount === 0) {
        if (this._entries.get(handle.pipelineKey) === entry) {
          this._entries.delete(handle.pipelineKey);
        }
        this._retireHandle(handle);
      }
      return handle;
    } catch (error) {
      if (handle.state === 'stale' || handle.state === 'destroyed') {
        if (this._entries.get(handle.pipelineKey) === entry) {
          this._entries.delete(handle.pipelineKey);
        }
        throw handle.error ?? error;
      }
      const nativeError = error instanceof Error ? error : new Error('Native pipeline compilation failed.');
      const report =
        error instanceof PipelineCompilationError
          ? error.pipelineReport
          : createPipelineReport(handle, 'failed', [
              createShaderDiagnostic({
                category: 'pipeline',
                code: 'webgpu-pipeline-compile-failed',
                message: nativeError.message,
                severity: 'error',
                pipelineKey: handle.pipelineKey,
                deviceGeneration: this.deviceGeneration,
              }),
            ]);
      this._negative.set(handle.pipelineKey, report);
      while (this._negative.size > this._maximumNegativeEntries) {
        this._negative.delete(this._negative.keys().next().value!);
      }
      handle.fail(nativeError, report);
      if (this._entries.get(handle.pipelineKey) === entry) {
        this._entries.delete(handle.pipelineKey);
      }
      this._stats.compileFailure++;
      throw error;
    }
  }
  /**
   * @private Pending zero-ref work remains reacquirable; canceled/settled zero-ref handles retain no cache ownership.
   */
  private _retireHandle(handle: PipelineHandle<T>): void {
    if (handle.refCount !== 0) {
      return;
    }
    if (this._entries.get(handle.pipelineKey)?.handle === handle && handle.state === 'compiling') {
      return;
    }
    this._handles.delete(handle);
  }
  /**
   * @private Capture a concrete device/cache retirement as immutable CPU context.
   */
  private _cacheError(pipelineKey: string, code: string, message: string): ShaderDiagnosticError {
    return new ShaderDiagnosticError({
      category: 'pipeline',
      severity: 'error',
      pipelineKey,
      deviceGeneration: this.deviceGeneration,
      code,
      message,
    });
  }
}
