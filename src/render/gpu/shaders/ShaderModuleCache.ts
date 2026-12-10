import { ShaderModuleHandle } from './ShaderModuleHandle.js';
import { createCompilationReport, ShaderCompilationError } from './CompilationReport.js';
import type { CompilationReport } from './CompilationReport.js';
import { createShaderDiagnostic, ShaderDiagnosticError } from './ShaderDiagnostic.js';
import type { ShaderStage } from './ShaderDiagnostic.js';

/** Compiler result already admitted at its native/Artifact boundary; the cache never stores raw source text. */
export interface ShaderModuleCompileResult {
  readonly module: GPUShaderModule;
  readonly report?: CompilationReport;
}
export interface ShaderModuleAcquireOptions {
  readonly moduleKey: string;
  readonly deviceGeneration: string | number;
  readonly stage?: ShaderStage;
  /** Native/Artifact compiler for a cache miss; never supplied from a frame loop. */
  readonly compile: (
    handle: ShaderModuleHandle
  ) => ShaderModuleCompileResult | Promise<ShaderModuleCompileResult>;
}
interface Entry {
  readonly handle: ShaderModuleHandle;
  readonly stage: ShaderStage;
  promise: Promise<ShaderModuleHandle> | undefined;
}
interface Statistics {
  hit: number;
  miss: number;
  pending: number;
  compileSuccess: number;
  compileFailure: number;
  negativeHit: number;
  stale: number;
  release: number;
}

/** Refcounted pending/ready module cache, adapted from the accepted WebGPUShaderModuleCache. */
export class ShaderModuleCache {
  readonly deviceGeneration: string | number;
  private readonly _entries = new Map<string, Entry>();
  private readonly _negative = new Map<string, CompilationReport>();
  private readonly _handles = new Set<ShaderModuleHandle>();
  private readonly _maximumNegativeEntries: number;
  private readonly _stats: Statistics = {
    hit: 0,
    miss: 0,
    pending: 0,
    compileSuccess: 0,
    compileFailure: 0,
    negativeHit: 0,
    stale: 0,
    release: 0,
  };
  private _destroyed = false;

  /**
   * @param options Actual immutable device identity and optional positive CPU failure-report budget.
   * @throws RangeError for an invalid configured budget.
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
  /** Number of live/pending module entries; final release removes a ready entry. */
  get size(): number {
    return this._entries.size;
  }
  /**
   * @returns Whether this device-generation cache is permanently retired.
   */
  isDestroyed(): boolean {
    return this._destroyed;
  }

  /**
   * Acquire one reference to the shared ready or pending native compilation.
   * @param options Prepared full key, matching generation, stage and native compiler boundary.
   * @returns Ready logical handle; the caller must release its acquired reference.
   * @throws Error from stale ownership, negative cache or actual compilation; failed references are released.
   */
  async acquireModule(options: ShaderModuleAcquireOptions): Promise<ShaderModuleHandle> {
    const { moduleKey, deviceGeneration, compile } = options;
    if (moduleKey.length === 0) {
      throw new TypeError('Module key must be non-empty.');
    }
    if (this._destroyed || deviceGeneration !== this.deviceGeneration) {
      throw this._cacheError(
        moduleKey,
        'shader-module-owner-stale',
        'Shader module cache is destroyed or belongs to another device generation.'
      );
    }
    let entry = this._entries.get(moduleKey);
    if (entry !== undefined) {
      entry.handle.acquire();
      if (entry.handle.state === 'ready') {
        this._stats.hit++;
        return entry.handle;
      }
      this._stats.pending++;
      try {
        await entry.promise;
        // A readiness observer may have retired this Scene before this waiter's continuation.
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
    const negative = this._negative.get(moduleKey);
    if (negative !== undefined) {
      this._stats.negativeHit++;
      const cause = negative.diagnostics.find(_isError)!;
      throw this._cacheError(
        moduleKey,
        'webgpu-module-negative-cache-hit',
        `Shader module compilation is negatively cached: ${cause.message}`
      );
    }
    const handle = new ShaderModuleHandle({ moduleKey, deviceGeneration });
    handle.acquire();
    handle.beginCompilation();
    entry = { handle, stage: options.stage ?? 'compute', promise: undefined };
    this._handles.add(handle);
    this._entries.set(moduleKey, entry);
    this._stats.miss++;
    entry.promise = this._compileEntry(entry, compile);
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
   * @param moduleKey Prepared key.
   * @returns Current handle without acquiring, for explicit cancellation/inspection.
   */
  getHandle(moduleKey: string): ShaderModuleHandle | undefined {
    return this._entries.get(moduleKey)?.handle;
  }

  /**
   * @param value Candidate preparation input.
   * @returns Whether this actual cache owns the logical handle; no copied/foreign module can acquire native preparation rights.
   */
  owns(value: unknown): value is ShaderModuleHandle {
    return this._handles.has(value as ShaderModuleHandle);
  }

  /**
   * @param moduleKey Logical key to invalidate.
   * @returns Whether a live or negative entry was removed; late results cannot replace a new entry.
   */
  invalidate(moduleKey: string): boolean {
    if (this._destroyed) {
      return false;
    }
    const entry = this._entries.get(moduleKey);
    let invalidated = false;
    if (entry !== undefined) {
      if (
        entry.handle.markStale(
          this._cacheError(
            moduleKey,
            'shader-module-invalidated',
            'Shader module cache entry was explicitly invalidated.'
          )
        )
      ) {
        this._stats.stale++;
      }
      this._entries.delete(moduleKey);
      this._retireHandle(entry.handle);
      invalidated = true;
    }
    return this._negative.delete(moduleKey) || invalidated;
  }

  /**
   * @param handle Reference returned by this cache, including an old invalidated handle.
   * @returns Remaining references; native modules have no destroy method.
   */
  release(handle: ShaderModuleHandle): number {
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
      this._entries.get(handle.moduleKey)?.handle === handle
    ) {
      this._entries.delete(handle.moduleKey);
    }
    this._retireHandle(handle);
    return remaining;
  }

  /**
   * @param info Actual native-owner loss reason.
   * @returns Invalidated handle count; this owner can never bind a replacement device.
   */
  markDeviceLost(info?: { readonly message: string }): number {
    if (this._destroyed) {
      return 0;
    }
    let invalidated = 0;
    for (const entry of this._entries.values()) {
      if (
        entry.handle.markStale(
          this._cacheError(
            entry.handle.moduleKey,
            'shader-module-device-lost',
            info?.message ?? 'WebGPU device was lost.'
          )
        )
      ) {
        invalidated++;
        this._stats.stale++;
      }
      this._retireHandle(entry.handle);
    }
    this._entries.clear();
    this._negative.clear();
    this._destroyed = true;
    return invalidated;
  }
  /**
   * @param deviceGeneration Replacement native identity, used only in the retirement reason.
   * @returns Number of retired old-generation handles.
   */
  invalidateGeneration(deviceGeneration: string | number): number {
    return this.markDeviceLost({
      message: `Shader module cache was retired for replacement generation ${deviceGeneration}.`,
    });
  }

  /**
   * @returns Detached explicit diagnostics, without per-frame messages or native objects.
   */
  getStatistics(): Readonly<Statistics & { size: number; negativeSize: number }> {
    return Object.freeze({ ...this._stats, size: this._entries.size, negativeSize: this._negative.size });
  }

  /** Destroy logical handles but permit callers to release their outstanding references.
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
   * @private Compile one native result and settle only its own logical entry, never a replacement using the same key.
   */
  private async _compileEntry(
    entry: Entry,
    compile: ShaderModuleAcquireOptions['compile']
  ): Promise<ShaderModuleHandle> {
    const handle = entry.handle;
    try {
      const result = await compile(handle);
      if (handle.state !== 'compiling') {
        throw handle.error!;
      }
      if (result.module === undefined || result.module === null) {
        throw this._cacheError(
          handle.moduleKey,
          'shader-module-empty-result',
          'Compiler did not return a native GPUShaderModule.'
        );
      }
      if (result.report !== undefined && result.report.status !== 'ready') {
        throw this._cacheError(
          handle.moduleKey,
          'shader-module-invalid-report',
          'A successful native module requires a ready report.'
        );
      }
      handle.resolve(result.module, result.report);
      this._stats.compileSuccess++;
      if (handle.refCount === 0) {
        if (this._entries.get(handle.moduleKey) === entry) {
          this._entries.delete(handle.moduleKey);
        }
        this._retireHandle(handle);
      }
      return handle;
    } catch (error) {
      if (handle.state === 'stale' || handle.state === 'destroyed') {
        if (this._entries.get(handle.moduleKey) === entry) {
          this._entries.delete(handle.moduleKey);
        }
        throw handle.error ?? error;
      }
      const nativeError =
        error instanceof Error ? error : new Error('WebGPU shader module compilation failed.');
      const report =
        error instanceof ShaderCompilationError
          ? error.compilationReport
          : createCompilationReport({
              status: 'failed',
              moduleKey: handle.moduleKey,
              deviceGeneration: handle.deviceGeneration,
              stage: entry.stage,
              diagnostics: [
                createShaderDiagnostic({
                  category: 'module',
                  code: 'webgpu-module-compile-failed',
                  message: nativeError.message,
                  severity: 'error',
                  stage: entry.stage,
                  moduleKey: handle.moduleKey,
                  deviceGeneration: handle.deviceGeneration,
                }),
              ],
            });
      this._negative.set(handle.moduleKey, report);
      while (this._negative.size > this._maximumNegativeEntries) {
        this._negative.delete(this._negative.keys().next().value!);
      }
      handle.fail(nativeError, report);
      if (this._entries.get(handle.moduleKey) === entry) {
        this._entries.delete(handle.moduleKey);
      }
      this._stats.compileFailure++;
      throw error;
    }
  }
  /**
   * @private A zero-ref pending handle stays registered only while its current native operation can still be reacquired.
   */
  private _retireHandle(handle: ShaderModuleHandle): void {
    if (handle.refCount !== 0) {
      return;
    }
    if (
      this._entries.get(handle.moduleKey)?.handle === handle &&
      (handle.state === 'queued' || handle.state === 'compiling')
    ) {
      return;
    }
    this._handles.delete(handle);
  }
  /**
   * @private Capture actual cache/device failures as immutable CPU context.
   */
  private _cacheError(moduleKey: string, code: string, message: string): ShaderDiagnosticError {
    return new ShaderDiagnosticError({
      code,
      message,
      moduleKey,
      deviceGeneration: this.deviceGeneration,
      category: 'module',
      severity: 'error',
    });
  }
}

/**
 * @private A failed report's error diagnostic supplies the negative-cache cause, ahead of any warnings.
 */
function _isError(diagnostic: { readonly severity?: string }): boolean {
  return diagnostic.severity === 'error';
}
