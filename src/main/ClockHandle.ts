import { ClockStep, JulianDate, TimeStandard } from '@cesium/core';
import { readClockConfiguration } from '../shared/protocol/ClockProtocol.js';
import type { ClockConfiguration, ClockState } from '../shared/protocol/ClockProtocol.js';
import type { SceneOperation, SceneSnapshot } from '../shared/protocol/SceneProtocol.js';
import { ClockEventDispatcher } from './clock/ClockEventDispatcher.js';
import type { ClockEvent } from './clock/ClockEventDispatcher.js';

/**
 * @internal Existing bounded Scene transport;this is not an extra Worker or RPC queue.
 */
export interface ClockHost {
  readonly snapshot: Pick<SceneSnapshot, 'clock'>;
  requireLive(): void;
  request(
    operation: Extract<SceneOperation, { type: 'configureClock' | 'tickClock' }>
  ): Promise<Pick<SceneSnapshot, 'clock'>>;
}
/**
 * @internal The existing main frame queue owns both user tasks and this single Clock observer.
 */
export interface ClockFrameTasks {
  addMainTask(callback: () => void): number;
  removeMainTask(id: number): boolean;
}

/** Explicit main-thread Clock API; time advances only in its dedicated Scene Worker. */
export class ClockHandle {
  private readonly _tick: ClockEventDispatcher;
  private readonly _stop: ClockEventDispatcher;
  private _mainTask: number | undefined;
  private _closed = false;
  private _pendingOperations = 0;
  private _lastTick: number;
  private _lastStop: number;

  /**
   * @internal
   * @param _bridge Single Viewer-owned channel.
   * @param _tasks Its actual existing low-rate main queue.
   */
  constructor(
    private readonly _bridge: ClockHost,
    private readonly _tasks: ClockFrameTasks
  ) {
    const state = _bridge.snapshot.clock;
    this._lastTick = state.tickCount;
    this._lastStop = state.stopCount;
    this._tick = new ClockEventDispatcher(this._requireLive, this._synchronizeInterest);
    this._stop = new ClockEventDispatcher(this._requireLive, this._synchronizeInterest);
  }
  /** Confirmed tick notifications follow the main queue (default12Hz),not native render frequency. */
  get onTick(): ClockEvent {
    return this._tick;
  }
  /** At least one native stop since previous feedback;getSnapshot().stopCount preserves the full cumulative count without replay. */
  get onStop(): ClockEvent {
    return this._stop;
  }

  /**
   * @returns Most recently received state, without advancing time or querying the Worker.
   * @throws Error for a closed/faulted owner.
   */
  getSnapshot(): ClockState {
    this._requireLive();
    return this._bridge.snapshot.clock;
  }

  /** Apply ordered native fields;unchanged values return confirmed cached state without a command.
   * Modification: Codex,2026-10-31; preserve inert callback echoes and outstanding-operation corrections.
   * @param configuration Ordered native fields;dates are TAI values or JulianDate instances,captured by native postMessage before the first await.
   * @returns Actual updated receipt,or the immutable confirmed state for a no-op.
   * @throws Invalid input,effective native interval,transport or closed-owner error.
   */
  async configure(configuration: ClockConfiguration): Promise<ClockState> {
    this._requireLive();
    const captured = readClockConfiguration(configuration);
    const state = this._bridge.snapshot.clock;
    // Codex,2026-10-31:an inert feedback echo needs no RPC. A pending tick or
    // write may still change native values,so an explicit correction must post.
    if (this._pendingOperations === 0 && _sameConfiguration(captured, state)) {
      return state;
    }
    const request = this._bridge.request({ type: 'configureClock', configuration: captured });
    this._pendingOperations++;
    try {
      return (await request).clock;
    } finally {
      this._pendingOperations--;
    }
  }

  /**
   * @returns This manual operation's native JulianDate result; no GPU frame is requested.
   * @throws Error for native failure or closed ownership.
   */
  async tick(): Promise<JulianDate> {
    this._requireLive();
    const request = this._bridge.request({ type: 'tickClock' });
    this._pendingOperations++;
    let snapshot: Pick<SceneSnapshot, 'clock'>;
    try {
      snapshot = await request;
    } finally {
      this._pendingOperations--;
    }
    const date = new JulianDate(0, 0, TimeStandard.TAI);
    date.dayNumber = snapshot.clock.currentTime.dayNumber;
    date.secondsOfDay = snapshot.clock.currentTime.secondsOfDay;
    // Capture the actual return before callbacks;one may synchronously destroy
    // its Viewer. No later read or automatic second tick may touch that owner.
    this._deliver(snapshot.clock);
    return date;
  }
  /**
   * @internal Close callbacks before the Viewer immediately destroys its shared main queue;do not post through a failed/dying channel.
   */
  destroy(): void {
    this._closed = true;
    this._mainTask = undefined;
    this._tick.clear();
    this._stop.clear();
  }
  /**
   * @private Admission only;stable internal delivery consumes already decoded facts without schema checks or cloning.
   */
  private readonly _requireLive = (): void => {
    if (this._closed) {
      throw new Error('Clock has been destroyed');
    }
    this._bridge.requireLive();
  };
  /**
   * @private One real task exists while either signal has listeners;registration/removal alone changes wire interest.
   */
  private readonly _synchronizeInterest = (): void => {
    if (this._closed) {
      return;
    }
    const active = this._tick.numberOfListeners + this._stop.numberOfListeners !== 0;
    if (active && this._mainTask === undefined) {
      this._mainTask = this._tasks.addMainTask(this._onMainFrame);
    } else if (!active && this._mainTask !== undefined) {
      const id = this._mainTask;
      this._mainTask = undefined;
      this._tasks.removeMainTask(id);
    }
  };
  /**
   * @private The bridge applies current Camera/Scene/Clock facts before the queue calls this observer.
   */
  private readonly _onMainFrame = (): void => {
    if (!this._closed) {
      this._deliver(this._bridge.snapshot.clock);
    }
  };
  /**
   * @private Accept counters before invoking code that may reenter configure/tick or destroy the Scene;never apply an old mirror afterward.
   */
  private _deliver(state: ClockState): void {
    if (this._closed || state.tickCount === this._lastTick) {
      return;
    }
    const stopped = state.stopCount !== this._lastStop;
    this._lastTick = state.tickCount;
    this._lastStop = state.stopCount;
    if (stopped) {
      this._stop.emit(this);
    }
    if (!this._closed) {
      this._tick.emit(this);
    }
  }
}
/**
 * @private Exact value comparison at the configuration entry only;setting SYSTEM_CLOCK deliberately refreshes time even when its enum is unchanged.
 */
function _sameConfiguration(value: ClockConfiguration, state: ClockState): boolean {
  return (
    (value.startTime === undefined || _sameDate(value.startTime, state.startTime)) &&
    (value.stopTime === undefined || _sameDate(value.stopTime, state.stopTime)) &&
    (value.currentTime === undefined || _sameDate(value.currentTime, state.currentTime)) &&
    (value.multiplier === undefined || value.multiplier === state.multiplier) &&
    (value.clockStep === undefined ||
      (value.clockStep !== ClockStep.SYSTEM_CLOCK && value.clockStep === state.clockStep)) &&
    (value.clockRange === undefined || value.clockRange === state.clockRange) &&
    (value.canAnimate === undefined || value.canAnimate === state.canAnimate) &&
    (value.shouldAnimate === undefined || value.shouldAnimate === state.shouldAnimate)
  );
}
/**
 * @private Compare native TAI components without stringification,timezone conversion or capturing another date.
 */
function _sameDate(left: ClockState['currentTime'], right: ClockState['currentTime']): boolean {
  return left.dayNumber === right.dayNumber && left.secondsOfDay === right.secondsOfDay;
}
