import type { FramePipeline } from '../pipeline/FramePipeline.js';
import { NativeFrameScheduler } from './NativeFrameScheduler.js';
import type { AnimationFrameClock } from './NativeFrameScheduler.js';
import { FrameCadence } from './FrameCadence.js';

/** Existing Worker error boundary; actual user task exceptions cannot silently end the native loop. */
export interface FrameErrorOwner {
  /** Publish a failed frame after its scheduler has stopped. */
  reportFrameError(error: unknown): void;
}

/** Native Worker loop with the accepted signed-credit limiter; no timer or main-thread frame driver. */
export class FrameScheduler {
  running = false;
  private readonly _pipeline: FramePipeline;
  private readonly _errorOwner: FrameErrorOwner;
  private readonly _native: NativeFrameScheduler;
  private readonly _cadence: FrameCadence;
  private _loadTimeRatio: number;

  /**
   * @param pipeline Actual Scene frame transaction.
   * @param errorOwner Worker-level failure boundary.
   * @param scope Native Worker clock.
   * @param targetFrameRate Admitted initial render cap.
   * @param loadTimeRatio Admitted loading share,default0.5.
   * Modification: Codex,2026-10-31;forward the existing loading-window scalar at configuration changes only.
   */
  constructor(
    pipeline: FramePipeline,
    errorOwner: FrameErrorOwner,
    scope: AnimationFrameClock,
    targetFrameRate: number | null = 240,
    loadTimeRatio = 0.5
  ) {
    this._pipeline = pipeline;
    this._errorOwner = errorOwner;
    this._native = new NativeFrameScheduler(scope, this._onFrame);
    this._cadence = new FrameCadence(targetFrameRate);
    this._loadTimeRatio = loadTimeRatio;
    pipeline.configureFrameScheduling(targetFrameRate, loadTimeRatio);
  }

  /** Active requested rate, separate from achieved FPS. */
  get targetFrameRate(): number | null {
    return this._cadence.targetFrameRate;
  }
  /** Actual configured resource-loading share,without any fresh budget snapshot allocation. */
  get loadTimeRatio(): number {
    return this._loadTimeRatio;
  }

  /**
   * @param enabled Explicit user pause/resume.
   * @param targetFrameRate Admitted cap; repeated values do not reset the clock.
   * @param loadTimeRatio Admitted share;omission preserves the current value.
   * Modification: Codex,2026-10-31;loading-only updates must not reset render credit or change GPU preparation quotas.
   */
  configure(enabled: boolean, targetFrameRate: number | null, loadTimeRatio = this._loadTimeRatio): void {
    this._cadence.setTargetFrameRate(targetFrameRate);
    this._loadTimeRatio = loadTimeRatio;
    this._pipeline.configureFrameScheduling(targetFrameRate, loadTimeRatio);
    if (enabled) {
      this.start();
    } else {
      this.stop();
    }
  }

  /** Start actual Worker rAF; static views still submit new frames. */
  start(): void {
    if (this.running) {
      return;
    }
    this._cadence.reset();
    this._pipeline.closeLoadingWindow();
    this.running = true;
    this._native.request();
  }

  /** Stop the scheduled callback before resizing ownership away or destroying GPU resources. */
  stop(): void {
    this.running = false;
    this._native.cancel();
    this._pipeline.clearLoadingWindow();
  }

  /** Release the retained native consumer on Scene destruction, after stopping current work. */
  destroy(): void {
    this.stop();
    this._native.destroy();
    this._pipeline.destroy();
  }

  /**
   * @private A single retained native-rAF callback; no per-frame configuration parsing or RPC.
   */
  private readonly _onFrame = (timestamp: number): void => {
    try {
      this._pipeline.observeAnimationFrameTimestamp(timestamp);
      if (this._cadence.isFrameDue(timestamp)) {
        this._pipeline.render(timestamp);
      }
      this._native.request();
    } catch (error) {
      this.stop();
      this._errorOwner.reportFrameError(error);
    }
  };
}
