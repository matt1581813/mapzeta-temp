import { Clock, ClockRange, JulianDate, TimeStandard } from '@cesium/core';
import { readClockConfiguration } from '../../shared/protocol/ClockProtocol.js';
import type { ClockConfiguration, ClockDate, ClockState } from '../../shared/protocol/ClockProtocol.js';

type NativeClockOptions = NonNullable<ConstructorParameters<typeof Clock>[0]>;

/** Authoritative scene time uses the pinned core Clock, with no per-frame state capture or main RPC. */
export class SceneClock {
  readonly native: Clock;
  private _revision = 0;
  private _tickCount = 0;
  private _stopCount = 0;
  private readonly _removeStop: () => void;

  /**
   * @param configuration External initial native fields; the owner validates before constructing Clock.
   * @throws Error for invalid native configuration.
   */
  constructor(configuration: ClockConfiguration) {
    const admitted = readClockConfiguration(configuration);
    const options: NativeClockOptions = {};
    if (admitted.startTime !== undefined) {
      options.startTime = _nativeDate(admitted.startTime);
    }
    if (admitted.stopTime !== undefined) {
      options.stopTime = _nativeDate(admitted.stopTime);
    }
    if (admitted.currentTime !== undefined) {
      options.currentTime = _nativeDate(admitted.currentTime);
    }
    if (admitted.multiplier !== undefined) {
      options.multiplier = admitted.multiplier;
    }
    if (admitted.clockStep !== undefined) {
      options.clockStep = admitted.clockStep;
    }
    if (admitted.clockRange !== undefined) {
      options.clockRange = admitted.clockRange;
    }
    if (admitted.canAnimate !== undefined) {
      options.canAnimate = admitted.canAnimate;
    }
    if (admitted.shouldAnimate !== undefined) {
      options.shouldAnimate = admitted.shouldAnimate;
    }
    this.native = new Clock(options);
    _requireInterval(this.native.startTime, this.native.stopTime, this.native.clockRange);
    this._removeStop = this.native.onStop.addEventListener(this._onStop);
  }

  /**
   * Apply ordered native setter operations at the Worker command ingress.
   * @param configuration External partial config; property insertion order defines setter order.
   * @returns Nothing; the following Scene response captures state once after applying the command.
   * @throws Error before any write for invalid fields or an invalid effective start/stop interval.
   */
  configure(configuration: ClockConfiguration): void {
    const admitted = readClockConfiguration(configuration);
    const clock = this.native;
    const start = admitted.startTime === undefined ? clock.startTime : _nativeDate(admitted.startTime);
    const stop = admitted.stopTime === undefined ? clock.stopTime : _nativeDate(admitted.stopTime);
    _requireInterval(start, stop, admitted.clockRange ?? clock.clockRange);
    for (const field of Object.keys(admitted)) {
      // This closed switch invokes native setters in user-requested order; no reflective methods exist.
      switch (field) {
        case 'startTime':
          if (admitted.startTime !== undefined) {
            clock.startTime = start;
          }
          break;
        case 'stopTime':
          if (admitted.stopTime !== undefined) {
            clock.stopTime = stop;
          }
          break;
        case 'currentTime':
          if (admitted.currentTime !== undefined) {
            clock.currentTime = _nativeDate(admitted.currentTime);
          }
          break;
        case 'multiplier':
          if (admitted.multiplier !== undefined) {
            clock.multiplier = admitted.multiplier;
          }
          break;
        case 'clockStep':
          if (admitted.clockStep !== undefined) {
            clock.clockStep = admitted.clockStep;
          }
          break;
        case 'clockRange':
          if (admitted.clockRange !== undefined) {
            clock.clockRange = admitted.clockRange;
          }
          break;
        case 'canAnimate':
          if (admitted.canAnimate !== undefined) {
            clock.canAnimate = admitted.canAnimate;
          }
          break;
        case 'shouldAnimate':
          if (admitted.shouldAnimate !== undefined) {
            clock.shouldAnimate = admitted.shouldAnimate;
          }
          break;
      }
    }
    this._revision++;
  }

  /**
   * @returns The original core Clock.tick result and alias semantics; errors from native Worker listeners propagate.
   */
  tick(): JulianDate {
    const value = this.native.tick();
    this._tickCount++;
    return value;
  }

  /**
   * @returns Independent records only for explicit operations or already-subscribed low-rate Scene snapshots.
   */
  snapshot(): ClockState {
    const clock = this.native;
    return {
      startTime: _date(clock.startTime),
      stopTime: _date(clock.stopTime),
      currentTime: _date(clock.currentTime),
      multiplier: clock.multiplier,
      clockStep: clock.clockStep,
      clockRange: clock.clockRange,
      canAnimate: clock.canAnimate,
      shouldAnimate: clock.shouldAnimate,
      revision: this._revision,
      tickCount: this._tickCount,
      stopCount: this._stopCount,
    };
  }
  /** Release the single native counter listener after native scheduling stops;Clock mathematics and user event behavior remain original. */
  destroy(): void {
    this._removeStop();
  }
  /**
   * @private One stable listener counts actual native stop events without per-tick temporary listeners,arrays or snapshots.
   */
  private readonly _onStop = (): void => {
    this._stopCount++;
  };
}

/**
 * @private Copy raw TAI components exactly; JulianDate's default constructor otherwise interprets UTC.
 */
function _nativeDate(value: ClockDate): JulianDate {
  const date = new JulianDate(0, 0, TimeStandard.TAI);
  date.dayNumber = value.dayNumber;
  date.secondsOfDay = value.secondsOfDay;
  return date;
}

/**
 * @private Serialize only the two components, at an explicit snapshot boundary.
 */
function _date(value: JulianDate): ClockDate {
  return { dayNumber: value.dayNumber, secondsOfDay: value.secondsOfDay };
}

/**
 * @private Reject an actually nonterminating native LOOP_STOP interval before tick; configuration-time only.
 */
function _requireInterval(start: JulianDate, stop: JulianDate, range: ClockRange): void {
  const duration = JulianDate.secondsDifference(stop, start);
  if (duration < 0) {
    throw new TypeError('Clock stopTime must not precede startTime');
  }
  // Native LOOP_STOP repeatedly subtracts the interval; a zero interval with forward time cannot finish.
  if (range === ClockRange.LOOP_STOP && duration === 0) {
    throw new TypeError('Clock LOOP_STOP requires a positive duration');
  }
}
