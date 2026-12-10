import { ClockRange, ClockStep } from '@cesium/core';

/** Lossless TAI date components; this is data, not a cloned class prototype or an ISO string. */
export interface ClockDate {
  dayNumber: number;
  secondsOfDay: number;
}

/** Native Clock constructor fields or an explicit ordered partial configuration update. */
export interface ClockConfiguration {
  readonly startTime?: ClockDate;
  readonly stopTime?: ClockDate;
  readonly currentTime?: ClockDate;
  readonly multiplier?: number;
  readonly clockStep?: ClockStep;
  readonly clockRange?: ClockRange;
  readonly canAnimate?: boolean;
  readonly shouldAnimate?: boolean;
}

/** Full explicit query result; dates are independent records, and tickCount is not a render serial. */
export interface ClockState extends Required<ClockConfiguration> {
  readonly revision: number;
  readonly tickCount: number;
  /** Actual native onStop invocations,including multiple wraps in one tick;main feedback never replays a callback backlog. */
  readonly stopCount: number;
}

/**
 * Validate external Clock configuration at the API or authoritative owner ingress.
 * @param value Eight supported optional native fields; date values use TAI components.
 * @returns The admitted configuration; the owner checks the effective interval against current state.
 * @throws TypeError for unknown fields, malformed dates, nonfinite values or unsupported modes.
 */
export function readClockConfiguration(value: unknown): ClockConfiguration {
  _readFields(value, false);
  return value as ClockConfiguration;
}

/**
 * Validate full received Clock state at the main-thread wire boundary.
 * @param value Required native fields plus nonnegative configuration/tick counters.
 * @returns The received independent state record.
 * @throws TypeError for an incomplete/malformed state.
 */
export function readClockState(value: unknown): ClockState {
  const record = _readFields(value, true);
  if (!_counter(record.revision) || !_counter(record.tickCount) || !_counter(record.stopCount)) {
    throw new TypeError('Invalid Clock counters');
  }
  // Wire-owned facts are exposed to callbacks. Capture their immutability here,
  // rather than cloning or revalidating them during every feedback delivery.
  Object.freeze(record.startTime);
  Object.freeze(record.stopTime);
  Object.freeze(record.currentTime);
  return Object.freeze(value) as ClockState;
}

/**
 * @private Decode the same fixed native schema at configuration/query ingress, never in tick.
 */
function _readFields(value: unknown, complete: boolean): Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('Clock configuration must be an object');
  }
  const record = value as Record<string, unknown>;
  for (const field of Object.keys(record)) {
    switch (field) {
      case 'startTime':
      case 'stopTime':
      case 'currentTime':
      case 'multiplier':
      case 'clockStep':
      case 'clockRange':
      case 'canAnimate':
      case 'shouldAnimate':
        break;
      case 'revision':
      case 'tickCount':
      case 'stopCount':
        if (complete) {
          break;
        } else {
          throw new TypeError(`Unsupported Clock field: ${field}`);
        }
      default:
        throw new TypeError(`Unsupported Clock field: ${field}`);
    }
  }
  if (complete || record.startTime !== undefined) {
    _date(record.startTime);
  }
  if (complete || record.stopTime !== undefined) {
    _date(record.stopTime);
  }
  if (complete || record.currentTime !== undefined) {
    _date(record.currentTime);
  }
  if (
    (complete || record.multiplier !== undefined) &&
    (typeof record.multiplier !== 'number' || !Number.isFinite(record.multiplier))
  ) {
    throw new TypeError('Clock multiplier must be finite');
  }
  if (
    (complete || record.clockStep !== undefined) &&
    record.clockStep !== ClockStep.TICK_DEPENDENT &&
    record.clockStep !== ClockStep.SYSTEM_CLOCK_MULTIPLIER &&
    record.clockStep !== ClockStep.SYSTEM_CLOCK
  ) {
    throw new TypeError('Unsupported Clock step');
  }
  if (
    (complete || record.clockRange !== undefined) &&
    record.clockRange !== ClockRange.UNBOUNDED &&
    record.clockRange !== ClockRange.CLAMPED &&
    record.clockRange !== ClockRange.LOOP_STOP
  ) {
    throw new TypeError('Unsupported Clock range');
  }
  if ((complete || record.canAnimate !== undefined) && typeof record.canAnimate !== 'boolean') {
    throw new TypeError('Clock canAnimate must be boolean');
  }
  if ((complete || record.shouldAnimate !== undefined) && typeof record.shouldAnimate !== 'boolean') {
    throw new TypeError('Clock shouldAnimate must be boolean');
  }
  return record;
}

/**
 * @private Dates retain native TAI precision and permit native component storage, without a second conversion.
 */
function _date(value: unknown): void {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('Clock date requires TAI components');
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.dayNumber !== 'number' ||
    !Number.isSafeInteger(record.dayNumber) ||
    typeof record.secondsOfDay !== 'number' ||
    !Number.isFinite(record.secondsOfDay)
  ) {
    throw new TypeError('Clock date requires finite TAI components and an integer dayNumber');
  }
}

/**
 * @private Explicit state counters must remain exact nonnegative integers across the wire.
 */
function _counter(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
