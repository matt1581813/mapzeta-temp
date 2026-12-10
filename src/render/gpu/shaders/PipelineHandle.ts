import { ShaderDiagnosticError } from './ShaderDiagnostic.js';
import type { PipelineReport } from './PipelineReport.js';

export type NativePipeline = GPURenderPipeline | GPUComputePipeline;
export type PipelineState = 'queued' | 'compiling' | 'ready' | 'failed' | 'stale' | 'destroyed';
/** One referenced Worker-local pipeline; settled readiness never retains the native object as its Promise value. */
export class PipelineHandle<T extends NativePipeline = NativePipeline> {
  readonly pipelineKey: string;
  readonly deviceGeneration: string | number;
  private _state: PipelineState = 'queued';
  private _pipeline: T | undefined;
  private _report: PipelineReport | undefined;
  private _error: Error | undefined;
  private _refCount = 0;
  private _settled = false;
  private readonly _ready: Promise<PipelineHandle<T>>;
  private readonly _resolve: (handle: PipelineHandle<T>) => void;
  private readonly _reject: (error: Error) => void;

  /**
   * @param options Prepared key and immutable device identity owned by this cache.
   * @throws Never; creates no native resource.
   */
  constructor(options: { readonly pipelineKey: string; readonly deviceGeneration: string | number }) {
    this.pipelineKey = options.pipelineKey;
    this.deviceGeneration = options.deviceGeneration;
    let resolveReady!: (handle: PipelineHandle<T>) => void;
    let rejectReady!: (error: Error) => void;
    /** Bridge the native preparation into its distinct handle readiness contract. */
    this._ready = new Promise<PipelineHandle<T>>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    this._resolve = resolveReady;
    this._reject = rejectReady;
    void this._ready.catch(_observeReadyFailure);
  }
  /** Current logical preparation/lifetime state. */
  get state(): PipelineState {
    return this._state;
  }
  /** Actual native pipeline only while ready and retained. */
  get pipeline(): T | undefined {
    return this._pipeline;
  }
  /** Outstanding consumer references. */
  get refCount(): number {
    return this._refCount;
  }
  /** Last immutable CPU preparation report. */
  get compilationReport(): PipelineReport | undefined {
    return this._report;
  }
  /** Terminal native/lifecycle reason. */
  get error(): Error | undefined {
    return this._error;
  }
  /** Resolved handle releases its native field at final release, including through an already settled Promise. */
  get ready(): Promise<PipelineHandle<T>> {
    return this._ready;
  }
  /**
   * @returns Whether logical destruction occurred.
   */
  isDestroyed(): boolean {
    return this._state === 'destroyed';
  }
  /**
   * @returns This retained handle.
   * @throws Error for terminal or already reclaimed native state.
   */
  acquire(): this {
    if (this._state === 'stale' || this._state === 'destroyed' || this._state === 'failed') {
      throw this._error!;
    }
    if (this._state === 'ready' && this._pipeline === undefined) {
      throw this._lifecycleError(
        'pipeline-reclaimed',
        'Pipeline handle was released and its native resource reclaimed.'
      );
    }
    this._refCount++;
    return this;
  }
  /**
   * @returns Remaining consumer references; zero drops a ready pipeline, which has no native destroy method.
   */
  release(): number {
    if (this._refCount === 0) {
      return 0;
    }
    this._refCount--;
    if (this._refCount === 0 && this._state === 'ready') {
      this._pipeline = undefined;
    }
    return this._refCount;
  }
  /** Begin exactly one native preparation.
   * @returns No value.
   * @throws Error for an invalid state transition.
   */
  beginCompilation(): void {
    if (this._state !== 'queued') {
      throw this._lifecycleError(
        'pipeline-invalid-transition',
        `Pipeline compilation cannot start from ${this._state}.`
      );
    }
    this._state = 'compiling';
  }
  /**
   * @param pipeline Actual accepted native pipeline.
   * @param report Admitted CPU outcome.
   * @returns False for a retired handle.
   * @throws Error for duplicate/unstarted completion.
   */
  resolve(pipeline: T, report?: PipelineReport): boolean {
    if (this._state === 'stale' || this._state === 'destroyed') {
      return false;
    }
    if (this._state !== 'compiling') {
      throw this._lifecycleError(
        'pipeline-invalid-transition',
        `Pipeline resolution cannot start from ${this._state}.`
      );
    }
    this._pipeline = this._refCount === 0 ? undefined : pipeline;
    this._report = report;
    this._state = 'ready';
    this._settle();
    return true;
  }
  /**
   * @param error Concrete native/preparation error.
   * @param report Immutable CPU evidence.
   * @returns False if already retired.
   * @throws Error for duplicate/unstarted failure.
   */
  fail(error: Error, report?: PipelineReport): boolean {
    if (this._state === 'stale' || this._state === 'destroyed') {
      return false;
    }
    if (this._state !== 'compiling') {
      throw this._lifecycleError(
        'pipeline-invalid-transition',
        `Pipeline failure cannot start from ${this._state}.`
      );
    }
    this._pipeline = undefined;
    this._report = report;
    this._error = error;
    this._state = 'failed';
    this._settle(error);
    return true;
  }
  /**
   * @param error Concrete entry/device retirement reason.
   * @returns Whether native ownership was newly revoked.
   */
  markStale(error?: Error): boolean {
    if (this._state === 'stale' || this._state === 'destroyed') {
      return false;
    }
    this._error = error ?? this._lifecycleError('pipeline-stale', 'Pipeline device owner was retired.');
    this._pipeline = undefined;
    this._state = 'stale';
    this._settle(this._error);
    return true;
  }
  /** Clear native ownership while leaving caller references releasable.
   * @returns Whether destruction changed state.
   */
  destroy(): boolean {
    if (this._state === 'destroyed') {
      return false;
    }
    this._error = this._lifecycleError('pipeline-destroyed', 'Pipeline handle was destroyed.');
    this._pipeline = undefined;
    this._state = 'destroyed';
    this._settle(this._error);
    return true;
  }
  /**
   * @private Readiness has one completion; native retirement can subsequently change the handle without settling again.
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
   * @private CPU evidence describes an actual invalid lifetime/transition, without retaining native descriptors.
   */
  private _lifecycleError(code: string, message: string): ShaderDiagnosticError {
    return new ShaderDiagnosticError({
      category: 'pipeline',
      severity: 'error',
      code,
      message,
      pipelineKey: this.pipelineKey,
      deviceGeneration: this.deviceGeneration,
    });
  }
}
/**
 * @private Observe only the separate ready rejection; the acquisition Promise retains its original rejecting outcome.
 */
function _observeReadyFailure(): undefined {
  return undefined;
}
