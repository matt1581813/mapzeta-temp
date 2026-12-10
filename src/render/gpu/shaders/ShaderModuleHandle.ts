import { ShaderDiagnosticError } from './ShaderDiagnostic.js';
import type { CompilationReport } from './CompilationReport.js';

export type ShaderModuleState = 'queued' | 'compiling' | 'ready' | 'failed' | 'stale' | 'destroyed';
/** Worker-local module reference; readiness resolves to this handle, never to the GPU object. */
export class ShaderModuleHandle {
  readonly moduleKey: string;
  readonly deviceGeneration: string | number;
  private _state: ShaderModuleState = 'queued';
  private _module: GPUShaderModule | undefined;
  private _report: CompilationReport | undefined;
  private _error: Error | undefined;
  private _refCount = 0;
  private _settled = false;
  private readonly _ready: Promise<ShaderModuleHandle>;
  private readonly _resolve: (value: ShaderModuleHandle) => void;
  private readonly _reject: (reason: Error) => void;

  /**
   * @param options Already admitted module key/device identity from this cache owner.
   * @throws Never; creates no native resource.
   */
  constructor(options: { readonly moduleKey: string; readonly deviceGeneration: string | number }) {
    this.moduleKey = options.moduleKey;
    this.deviceGeneration = options.deviceGeneration;
    let resolveReady!: (value: ShaderModuleHandle) => void;
    let rejectReady!: (reason: Error) => void;
    /** Bridge native compilation completion into the handle's separate readiness contract. */
    this._ready = new Promise<ShaderModuleHandle>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    this._resolve = resolveReady;
    this._reject = rejectReady;
    // Consumers normally await cache.acquireModule, not this separate readiness Promise.
    // Observe its rejection once so the same native failure does not create a second unhandled event.
    void this._ready.catch(_observeReadyFailure);
  }
  /** Current logical state. */
  get state(): ShaderModuleState {
    return this._state;
  }
  /** Outstanding consumer references, retained across invalidation until callers release them. */
  get refCount(): number {
    return this._refCount;
  }
  /** Actual native module only while ready and referenced. */
  get module(): GPUShaderModule | undefined {
    return this._module;
  }
  /** Last immutable CPU compilation report. */
  get compilationReport(): CompilationReport | undefined {
    return this._report;
  }
  /** Terminal lifecycle/native error, with no native module attached by this handle. */
  get error(): Error | undefined {
    return this._error;
  }
  /** Readiness resolves to this handle so final release also removes a settled Promise's indirect native reference. */
  get ready(): Promise<ShaderModuleHandle> {
    return this._ready;
  }
  /**
   * @returns Whether the logical handle has been destroyed.
   */
  isDestroyed(): boolean {
    return this._state === 'destroyed';
  }

  /**
   * @returns This retained handle.
   * @throws Error for terminal or already reclaimed native state.
   */
  acquire(): this {
    if (this._state === 'failed' || this._state === 'stale' || this._state === 'destroyed') {
      throw (
        this._error ??
        this._lifecycleError('shader-handle-not-acquirable', `Shader module handle is ${this._state}.`)
      );
    }
    if (this._state === 'ready' && this._module === undefined) {
      throw this._lifecycleError(
        'shader-handle-reclaimed',
        'Shader module handle was released and its native module reclaimed.'
      );
    }
    this._refCount++;
    return this;
  }
  /**
   * @returns Remaining references; zero immediately drops the native object from a ready handle.
   */
  release(): number {
    if (this._refCount === 0) {
      return 0;
    }
    this._refCount--;
    if (this._refCount === 0 && this._state === 'ready') {
      this._module = undefined;
    }
    return this._refCount;
  }
  /** Begin exactly one compilation.
   * @returns No value.
   * @throws Error for an invalid lifecycle transition.
   */
  beginCompilation(): void {
    if (this._state !== 'queued') {
      throw this._lifecycleError(
        'shader-handle-invalid-transition',
        `Shader compilation cannot start from ${this._state}.`
      );
    }
    this._state = 'compiling';
  }

  /**
   * @param module Validated native result.
   * @param report Already immutable report.
   * @returns False for a canceled terminal handle.
   * @throws Error for duplicate/unstarted resolution.
   */
  resolve(module: GPUShaderModule, report?: CompilationReport): boolean {
    if (this._state === 'stale' || this._state === 'destroyed') {
      return false;
    }
    if (this._state !== 'compiling') {
      throw this._lifecycleError(
        'shader-handle-invalid-transition',
        `Shader module resolution cannot start from ${this._state}.`
      );
    }
    this._module = this._refCount === 0 ? undefined : module;
    this._report = report;
    this._state = 'ready';
    this._settle();
    return true;
  }
  /**
   * @param error Native/lifecycle failure captured at the compiler boundary.
   * @param report Immutable CPU failure evidence.
   * @returns False if already retired.
   * @throws Error for duplicate/unstarted failure.
   */
  fail(error: Error, report?: CompilationReport): boolean {
    if (this._state === 'stale' || this._state === 'destroyed') {
      return false;
    }
    if (this._state !== 'compiling') {
      throw this._lifecycleError(
        'shader-handle-invalid-transition',
        `Shader module failure cannot start from ${this._state}.`
      );
    }
    this._module = undefined;
    this._report = report;
    this._error = error;
    this._state = 'failed';
    this._settle(error);
    return true;
  }
  /**
   * @param error Existing owner/entry retirement reason.
   * @returns Whether state changed; native identity clears immediately.
   */
  markStale(error?: Error): boolean {
    if (this._state === 'stale' || this._state === 'destroyed') {
      return false;
    }
    this._error =
      error ??
      this._lifecycleError('shader-handle-stale', 'Shader module belongs to a stale device generation.');
    this._module = undefined;
    this._state = 'stale';
    this._settle(this._error);
    return true;
  }
  /**
   * @returns Whether destruction changed state; consumers may still release their logical references.
   */
  destroy(): boolean {
    if (this._state === 'destroyed') {
      return false;
    }
    this._error = this._lifecycleError('shader-handle-destroyed', 'Shader module handle was destroyed.');
    this._module = undefined;
    this._state = 'destroyed';
    this._settle(this._error);
    return true;
  }
  /**
   * @private Promise settlement is a real one-shot lifecycle transition, independent of later native-reference release.
   */
  private _settle(error?: Error): void {
    if (this._settled) {
      return;
    }
    this._settled = true;
    if (error === undefined) {
      this._resolve(this);
    } else {
      this._reject(error);
    }
  }
  /**
   * @private Produce detached CPU context for an actual lifecycle failure.
   */
  private _lifecycleError(code: string, message: string): ShaderDiagnosticError {
    return new ShaderDiagnosticError({
      category: 'stale',
      severity: 'error',
      code,
      message,
      moduleKey: this.moduleKey,
      deviceGeneration: this.deviceGeneration,
    });
  }
}

/**
 * @private Only observes the separate readiness rejection; cache callers still receive the original rejecting acquisition Promise.
 */
function _observeReadyFailure(): undefined {
  return undefined;
}
