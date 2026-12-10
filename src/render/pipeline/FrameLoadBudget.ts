/** Construction-time native clock and stable loading/preparation configuration. */
export interface FrameLoadBudgetOptions {
  /** Native monotonic Worker clock; tests replace only this external time source. */
  readonly now?: () => number;
  /** Initial rendered-frame interval in ms until two rendered timestamps exist. Default 1000/60. */
  readonly frameIntervalMs?: number;
  /** CPU reserve subtracted from the tile queue slice, in ms. Default 0.75. */
  readonly reserveMs?: number;
  /** Maximum synchronous tile-load queue slice in ms. Default 1.25. */
  readonly maximumLoadSliceMs?: number;
  /** Newly ready GPU preparation admissions per actual frame. Default 8. Stable resources do not consume a slot. */
  readonly maximumPreparationOperations?: number;
}

/**
 * Worker-local CPU loading window, adapted from the accepted SceneWebGPULoadBudget.
 * It measures time/admission only; tile selection, cancellation, GPU ownership and frame scheduling stay with their owners.
 */
export class FrameLoadBudget {
  private readonly _now: () => number;
  private readonly _reserveMs: number;
  private readonly _maximumLoadSliceMs: number;
  private readonly _maximumPreparationOperations: number;
  private readonly _samples = new Float64Array(9);
  private _sampleCount = 0;
  private _pendingFrameTimestamp: number | undefined;
  private _lastFrameTimestamp: number | undefined;
  private _lastAnimationFrameTimestamp: number | undefined;
  private _fastestAnimationFrameIntervalMs: number | undefined;
  private _frameIntervalMs: number;
  private _frameStart: number | undefined;
  private _lastFrameDurationMs = 0;
  private _preparationOperations = 0;
  private _targetFrameRate: number | null = null;
  private _targetIntervalMs: number | undefined;
  private _loadTimeRatio = 0.5;
  private _schedulingIntervalMs: number | undefined;
  private _loadingWindowMs = 0;
  private _destroyed = false;

  /**
   * Capture stable options once, before any native frame runs.
   * @param options Native clock and explicit time/admission settings; see FrameLoadBudgetOptions.
   * @throws TypeError for invalid new construction settings.
   */
  constructor(options: FrameLoadBudgetOptions = {}) {
    const now = options.now ?? _timestamp;
    const interval = options.frameIntervalMs ?? 1000 / 60;
    const reserve = options.reserveMs ?? 0.75;
    const slice = options.maximumLoadSliceMs ?? 1.25;
    const operations = options.maximumPreparationOperations ?? 8;
    if (options.now !== undefined && typeof options.now !== 'function') {
      throw new TypeError('FrameLoadBudget now must be a function.');
    }
    if (!Number.isFinite(interval) || interval <= 0) {
      throw new TypeError('FrameLoadBudget frameIntervalMs must be positive and finite.');
    }
    if (!Number.isFinite(reserve) || reserve < 0 || !Number.isFinite(slice) || slice < 0) {
      throw new TypeError('FrameLoadBudget reserve/slice must be finite and nonnegative.');
    }
    if (!Number.isSafeInteger(operations) || operations <= 0) {
      throw new TypeError('FrameLoadBudget preparation count must be a positive safe integer.');
    }
    this._now = now;
    this._frameIntervalMs = interval;
    this._reserveMs = reserve;
    this._maximumLoadSliceMs = slice;
    this._maximumPreparationOperations = operations;
  }

  /**
   * @internal Consume already-admitted loop configuration at a change boundary, never from the frame loop.
   * @param targetFrameRate Validated cap in Hz, or null to use confirmed raw native cadence.
   * @param loadTimeRatio Validated loading share in [0,1];normal creation defaults0.5 and explicit configuration may replace it.
   * @returns No value; recomputes the stable interval/window scalars.
   */
  configureFrameScheduling(targetFrameRate: number | null, loadTimeRatio: number): void {
    this._targetFrameRate = targetFrameRate;
    this._targetIntervalMs = targetFrameRate === null ? undefined : 1000 / targetFrameRate;
    this._loadTimeRatio = loadTimeRatio;
    this._refreshSchedulingWindow();
  }

  /**
   * @internal Observe raw native callback time before the render limiter skips a callback.
   * @param timestamp Existing Worker rAF timestamp on its monotonic performance time origin.
   * @returns No value; one disjoint nine-interval numeric median confirms cadence. Slower delivery never enlarges it.
   */
  observeAnimationFrameTimestamp(timestamp: number): void {
    if (this._destroyed) {
      return;
    }
    const previous = this._lastAnimationFrameTimestamp;
    // Repeated/older quantized callbacks supply no new interval; this is cadence state, not argument validation.
    if (previous !== undefined && timestamp <= previous) {
      return;
    }
    if (previous !== undefined) {
      this._samples[this._sampleCount++] = timestamp - previous;
      if (this._sampleCount === 9) {
        this._samples.sort();
        const confirmed = this._samples[4]!;
        this._sampleCount = 0;
        if (
          this._fastestAnimationFrameIntervalMs === undefined ||
          confirmed < this._fastestAnimationFrameIntervalMs
        ) {
          this._fastestAnimationFrameIntervalMs = confirmed;
          this._refreshSchedulingWindow();
        }
      }
    }
    this._lastAnimationFrameTimestamp = timestamp;
  }

  /**
   * @internal Compute the common cutoff for CPU staging/result publication, without scheduling any work.
   * @param frameTime Actual Worker rAF timestamp; undefined means a manual/unrestricted queue boundary.
   * @param windowStart Whole-frame completion on the same Worker clock; defaults to frameTime before rendering.
   * @returns Deadline capped at the predicted next frame, or undefined for manual/destroyed ownership. Unconfirmed uncapped cadence stays closed.
   */
  getFrameDeadline(frameTime: number | undefined, windowStart = frameTime): number | undefined {
    if (this._destroyed || frameTime === undefined) {
      return undefined;
    }
    const interval = this._schedulingIntervalMs;
    return interval === undefined
      ? frameTime
      : Math.min(frameTime + interval, windowStart! + this._loadingWindowMs);
  }

  /**
   * @internal
   * @param timestamp Existing next rendered-frame timestamp, or undefined for manual work.
   * @returns No value; a skipped on-demand render still advances the last supplied frame identity.
   */
  setFrameTimestamp(timestamp: number | undefined): void {
    if (
      this._pendingFrameTimestamp !== undefined &&
      (this._lastFrameTimestamp === undefined || this._pendingFrameTimestamp > this._lastFrameTimestamp)
    ) {
      this._lastFrameTimestamp = this._pendingFrameTimestamp;
    }
    this._pendingFrameTimestamp = timestamp;
  }
  /**
   * @internal
   * @returns No value; begins actual CPU frame accounting and measures its rendered interval.
   */
  beginFrame(): void {
    if (this._destroyed) {
      return;
    }
    const timestamp = this._pendingFrameTimestamp;
    this._pendingFrameTimestamp = undefined;
    if (
      timestamp !== undefined &&
      this._lastFrameTimestamp !== undefined &&
      timestamp > this._lastFrameTimestamp
    ) {
      this._frameIntervalMs = Math.min(1000, Math.max(1, timestamp - this._lastFrameTimestamp));
    }
    if (timestamp !== undefined) {
      this._lastFrameTimestamp = timestamp;
    }
    this._frameStart = this._now();
  }
  /**
   * @returns Remaining synchronous tile-queue CPU ms, never more than the configured slice; zero outside an actual frame.
   */
  getLoadQueueTimeSlice(): number {
    if (this._destroyed || this._frameStart === undefined) {
      return 0;
    }
    const elapsed = Math.max(0, this._now() - this._frameStart);
    return Math.max(0, Math.min(this._maximumLoadSliceMs, this._frameIntervalMs - this._reserveMs - elapsed));
  }
  /**
   * @returns Whether one newly ready preparation may start. No active renderer frame retains the original unrestricted CPU preparation behavior.
   */
  tryAcquirePreparationSlot(): boolean {
    if (this._destroyed) {
      return false;
    }
    if (this._frameStart === undefined) {
      return true;
    }
    if (this._preparationOperations >= this._maximumPreparationOperations) {
      return false;
    }
    this._preparationOperations++;
    return true;
  }
  /**
   * @internal
   * @returns Whole-frame completion timestamp, reused for the publication cutoff; only a real active frame updates duration.
   */
  endFrame(): number {
    const now = this._now();
    if (!this._destroyed && this._frameStart !== undefined) {
      this._lastFrameDurationMs = Math.max(0, now - this._frameStart);
      this._frameStart = undefined;
      this._preparationOperations = 0;
    }
    return now;
  }
  /**
   * @internal
   * @returns Native abort timestamp; clears unfinished frame/preparation state without recording successful duration.
   */
  abortFrame(): number {
    this._frameStart = undefined;
    this._pendingFrameTimestamp = undefined;
    this._preparationOperations = 0;
    return this._now();
  }
  /** Detached state for explicit diagnostics, never constructed by a stable frame or sent per frame. */
  get diagnostics() {
    return {
      frameIntervalMs: this._frameIntervalMs,
      reserveMs: this._reserveMs,
      maximumLoadSliceMs: this._maximumLoadSliceMs,
      maximumPreparationOperations: this._maximumPreparationOperations,
      preparationOperations: this._preparationOperations,
      lastFrameDurationMs: this._lastFrameDurationMs,
      targetFrameRate: this._targetFrameRate,
      loadTimeRatio: this._loadTimeRatio,
      fastestAnimationFrameIntervalMs: this._fastestAnimationFrameIntervalMs,
    };
  }
  /**
   * @returns No value; releases all frame/cadence ownership while keeping the fixed nine-number storage reusable until collection.
   */
  destroy(): void {
    this._destroyed = true;
    this._pendingFrameTimestamp = undefined;
    this._lastFrameTimestamp = undefined;
    this._lastAnimationFrameTimestamp = undefined;
    this._fastestAnimationFrameIntervalMs = undefined;
    this._sampleCount = 0;
    this._frameStart = undefined;
    this._preparationOperations = 0;
  }
  /**
   * @private Cadence confirmation/configuration are the only places that recompute the loading share; no frame-time stable configuration normalization.
   */
  private _refreshSchedulingWindow(): void {
    this._schedulingIntervalMs = this._targetIntervalMs ?? this._fastestAnimationFrameIntervalMs;
    this._loadingWindowMs = (this._schedulingIntervalMs ?? 0) * this._loadTimeRatio;
  }
}
/**
 * @private Default native Worker clock; retained once by the owner, with no frame-created closure.
 */
function _timestamp(): number {
  return performance.now();
}
