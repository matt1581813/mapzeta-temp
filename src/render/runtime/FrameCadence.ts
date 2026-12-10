/**
 * Signed time-credit limiter from the accepted SceneWorkerRuntime._isFrameDue implementation.
 * It admits at most one frame per native callback and retains fractional credit across quantized clocks.
 */
export class FrameCadence {
  private _targetFrameRate: number | null = null;
  private _interval = 0;
  private _threshold = 0;
  private _catchUpThreshold = 0;
  private _lastFrameTime: number | undefined;
  private _credit = 0;

  /**
   * @param targetFrameRate Already admitted cap in Hz, or null for native uncapped callbacks.
   */
  constructor(targetFrameRate: number | null) {
    this.setTargetFrameRate(targetFrameRate);
  }

  /** Active cap; this is a request, not a claim about monitor refresh or achieved FPS. */
  get targetFrameRate(): number | null {
    return this._targetFrameRate;
  }

  /**
   * @param targetFrameRate Admitted configuration; unchanged updates preserve fractional clock state.
   */
  setTargetFrameRate(targetFrameRate: number | null): void {
    if (targetFrameRate === this._targetFrameRate) {
      return;
    }
    this._targetFrameRate = targetFrameRate;
    this._interval = targetFrameRate === null ? 0 : 1000 / targetFrameRate;
    this._threshold = this._interval * 0.5;
    this._catchUpThreshold = this._interval * 2;
    this.reset();
  }

  /** Discard paused elapsed time at an explicit start/rate-change transition. */
  reset(): void {
    this._lastFrameTime = undefined;
    this._credit = 0;
  }

  /**
   * @param timestamp Monotonic native frame timestamp, used directly without revalidation.
   * @returns Whether this callback admits one new render.
   */
  isFrameDue(timestamp: number): boolean {
    const interval = this._interval;
    if (interval === 0) {
      return true;
    }
    if (this._lastFrameTime === undefined) {
      this._lastFrameTime = timestamp;
      return true;
    }
    const elapsed = timestamp - this._lastFrameTime;
    this._lastFrameTime = timestamp;
    // Real lateness reanchors now. Fractional credit is not lateness and must survive rounding.
    if (elapsed >= this._catchUpThreshold) {
      this._credit = 0;
      return true;
    }
    const credit = Math.min(this._credit + elapsed, this._catchUpThreshold);
    if (credit < this._threshold) {
      this._credit = credit;
      return false;
    }
    // Nearest half-period admission preserves the original long-term cap; no backlog is queued.
    this._credit = credit - interval;
    return true;
  }
}
