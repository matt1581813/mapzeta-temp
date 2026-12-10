import type { PipelineCompiler } from './PipelineCompiler.js';
import type { CapturedPipeline } from './PipelineDescriptor.js';
import type { PipelineHandle } from './PipelineHandle.js';

/** Ready render ownership transfers to the ticket's caller;cancelled acquisitions release their late result internally. */
export interface PipelineWarmupTicket {
  readonly id: number;
  readonly promise: Promise<PipelineHandle<GPURenderPipeline>>;
}
/** Higher priority starts first;equal priorities retain scheduling order. */
export interface PipelineWarmupOptions {
  readonly priority?: number;
}
interface WarmupItem {
  readonly id: number;
  readonly priority: number;
  request: CapturedPipeline<GPURenderPipelineDescriptor> | undefined;
  state: 'queued' | 'running' | 'cancelled' | 'completed' | 'failed';
  readonly resolve: (handle: PipelineHandle<GPURenderPipeline>) => void;
  readonly reject: (reason: unknown) => void;
}

/** Worker-local render preparation queue;uses the existing Compiler/cache and owns no device,layout or frame driver.
 * Adapted from the accepted legacy WebGPUShaderWarmupScheduler;reference SHA and original tests are retained in pipelineWarmup/baseline.json.
 */
export class PipelineWarmupScheduler {
  private readonly _compiler: PipelineCompiler;
  private readonly _concurrency: number;
  private readonly _queue: WarmupItem[] = [];
  private readonly _tickets = new Map<number, WarmupItem>();
  private readonly _statistics = { scheduled: 0, started: 0, succeeded: 0, failed: 0, cancelled: 0 };
  private _nextId = 1;
  private _running = 0;
  private _destroyed = false;

  /**
   * @param options Existing Compiler and optional positive native-acquisition concurrency,default1.
   * @returns A caller-owned queue;Compiler.warmup instead supplies its lazily owned default instance.
   * @throws RangeError for invalid concurrency.
   */
  constructor(options: { readonly compiler: PipelineCompiler; readonly concurrency?: number }) {
    const concurrency = options.concurrency ?? 1;
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
      throw new RangeError('Warmup concurrency must be a positive integer.');
    }
    this._compiler = options.compiler;
    this._concurrency = concurrency;
  }
  /** Number of native acquisitions not yet settled,including ones whose public ticket was cancelled. */
  get runningCount(): number {
    return this._running;
  }
  /**
   * @returns Whether the queue has permanently stopped admitting work.
   */
  isDestroyed(): boolean {
    return this._destroyed;
  }

  /** Capture one render request at the preparation boundary and enqueue its exact module/layout/state identities.
   * @param request Original Compiler render options:owned layout/vertex,optional fragment/primitive/depth/multisample/label.
   * @param options Finite priority,default0;larger values start before other queued work.
   * @returns Ticket whose ready pipeline reference belongs to the caller.
   * @throws Error for destroyed ownership;TypeError for invalid priority or actual Compiler request admission.
   */
  schedule(request: unknown, options: PipelineWarmupOptions = {}): PipelineWarmupTicket {
    if (this._destroyed) {
      throw new Error('Pipeline warmup scheduler is destroyed.');
    }
    const priority = options.priority ?? 0;
    if (!Number.isFinite(priority)) {
      throw new TypeError('Warmup priority must be finite.');
    }
    const prepared = this._compiler.captureRender(request);
    // Freeze only newly captured CPU containers,never GPU objects or mutable module handles.
    Object.freeze(prepared.descriptor.vertex);
    if (prepared.descriptor.fragment !== undefined) {
      Object.freeze(prepared.descriptor.fragment);
    }
    Object.freeze(prepared.descriptor);
    Object.freeze(prepared.modules);
    Object.freeze(prepared);
    let resolve!: (handle: PipelineHandle<GPURenderPipeline>) => void;
    let reject!: (reason: unknown) => void;
    /** Bridge an independently cancellable ticket to actual native acquisition settlement. */
    const promise = new Promise<PipelineHandle<GPURenderPipeline>>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const item: WarmupItem = {
      id: this._nextId++,
      priority,
      request: prepared,
      state: 'queued',
      resolve,
      reject,
    };
    this._tickets.set(item.id, item);
    this._queue.push(item);
    this._queue.sort(_compareWarmups);
    this._statistics.scheduled++;
    this._pump();
    return { id: item.id, promise };
  }
  /**
   * @param request Actual Compiler render request.
   * @param options Finite scheduling priority.
   * @returns Ready caller-owned pipeline;use schedule when cancellation by id is required.
   * @throws Same synchronous admission errors as schedule;native errors reject the returned Promise.
   */
  enqueue(request: unknown, options: PipelineWarmupOptions = {}): Promise<PipelineHandle<GPURenderPipeline>> {
    return this.schedule(request, options).promise;
  }
  /**
   * @param id Positive scheduler-issued ticket identity.
   * @returns Whether a still-live ticket was newly cancelled;running native work keeps its slot until settlement.
   * @throws TypeError for an invalid id at this public preparation boundary.
   */
  cancel(id: number): boolean {
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new TypeError('Warmup ticket id must be a positive integer.');
    }
    const item = this._tickets.get(id);
    if (item === undefined || !this._cancel(item)) {
      return false;
    }
    this._pump();
    return true;
  }
  /**
   * @returns Detached CPU statistics;running includes cancelled but genuinely unfinished native work.
   */
  getStatistics(): Readonly<{
    scheduled: number;
    started: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    queued: number;
    running: number;
  }> {
    return Object.freeze({ ...this._statistics, queued: this._queue.length, running: this._running });
  }
  /** Immediately reject live tickets and release queued captures;running native ownership settles independently.
   * @returns No value;repeated shutdown is inert.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const item of this._tickets.values()) {
      this._cancel(item);
    }
  }

  /**
   * @private Cancel actual queued/running ownership;the queue itself proves membership,so no repeated descriptor or id validation.
   * @param item Actual live scheduler record.
   * @returns Whether cancellation changed its state.
   */
  private _cancel(item: WarmupItem): boolean {
    if (item.state === 'cancelled') {
      return false;
    }
    const queued = item.state === 'queued';
    item.state = 'cancelled';
    this._statistics.cancelled++;
    const error = new Error('Pipeline warmup was cancelled.');
    error.name = 'PipelineWarmupCancelledError';
    item.reject(error);
    if (queued) {
      this._queue.splice(this._queue.indexOf(item), 1);
      this._tickets.delete(item.id);
      this._compiler.releasePreparation(item.request!);
      item.request = undefined;
    }
    return true;
  }
  /**
   * @private Fill only available real native slots,without frames,timers or RPC.
   * @returns No value;each started acquisition owns its eventual completion bookkeeping.
   */
  private _pump(): void {
    if (this._destroyed) {
      return;
    }
    while (this._running < this._concurrency && this._queue.length > 0) {
      const item = this._queue.shift()!;
      item.state = 'running';
      this._running++;
      this._statistics.started++;
      void this._run(item);
    }
  }
  /**
   * @private A cancelled ticket does not cancel the Compiler/cache Promise or prematurely release its concurrency slot.
   * @param item Actual started capture whose module ownership transfers to the Compiler exactly once.
   * @returns Native settlement and all queue bookkeeping;native failures remain on the ticket Promise.
   */
  private async _run(item: WarmupItem): Promise<void> {
    const request = item.request!;
    item.request = undefined;
    try {
      const handle = await this._compiler.acquireCapturedRender(request);
      if (item.state === 'cancelled') {
        this._compiler.release(handle);
        return;
      }
      item.state = 'completed';
      this._statistics.succeeded++;
      item.resolve(handle);
    } catch (error) {
      if (item.state !== 'cancelled') {
        item.state = 'failed';
        this._statistics.failed++;
        item.reject(error);
      }
    } finally {
      this._running--;
      this._tickets.delete(item.id);
      this._pump();
    }
  }
}

/**
 * @private Compare admitted priorities and monotonic ids;only queued preparation runs this comparator.
 * @param left Captured queued job.
 * @param right Captured queued job.
 * @returns Descending priority then ascending original scheduling order.
 */
function _compareWarmups(left: WarmupItem, right: WarmupItem): number {
  return right.priority - left.priority || left.id - right.id;
}
