import assert from "node:assert/strict";

/** @typedef {{start: number, end: number}} Interval Half-open time range in the caller's unit. */

/** Names of V8 main-thread complete events counted as minor collections.
 * @type {readonly string[]} */
export const MINOR_GC_EVENT_NAMES = Object.freeze([
  "V8.GC_SCAVENGER",
  "V8.GC_MINOR_MARK_SWEEPER",
]);

/** Name of the V8 main-thread complete event counted as a major collection.
 * @type {string} */
export const MAJOR_GC_EVENT_NAME = "V8.GC_MARK_COMPACTOR";

/** Name of the incremental-marking event, reported separately from the registered pause metric.
 * @type {string} */
export const INCREMENTAL_GC_EVENT_NAME = "V8.GC_MC_INCREMENTAL";

/** Merges overlapping or touching intervals into a sorted disjoint union.
 * @param {Interval[]} intervals Input ranges; empty or inverted ranges are dropped.
 * @returns {Interval[]} New sorted disjoint intervals.
 */
export function mergeIntervals(intervals) {
  assert.ok(Array.isArray(intervals));
  const sorted = intervals
    .filter((item) => item.end > item.start)
    .map((item) => ({ start: item.start, end: item.end }))
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const merged = [];
  for (const item of sorted) {
    const last = merged.length > 0 ? merged[merged.length - 1] : undefined;
    if (last !== undefined && item.start <= last.end) {
      if (item.end > last.end) {
        last.end = item.end;
      }
    } else {
      merged.push(item);
    }
  }
  return merged;
}

/** Truncates intervals to a window and drops ranges that do not overlap it.
 * @param {Interval[]} intervals Input ranges.
 * @param {number} windowStart Inclusive window start.
 * @param {number} windowEnd Exclusive window end.
 * @returns {Interval[]} Clipped ranges with positive length.
 */
export function clipIntervals(intervals, windowStart, windowEnd) {
  assert.ok(Number.isFinite(windowStart) && Number.isFinite(windowEnd));
  assert.ok(windowEnd > windowStart);
  const clipped = [];
  for (const item of intervals) {
    const start = Math.max(item.start, windowStart);
    const end = Math.min(item.end, windowEnd);
    if (end > start) {
      clipped.push({ start, end });
    }
  }
  return clipped;
}

/** Sums the lengths of already disjoint intervals.
 * @param {Interval[]} intervals Disjoint ranges.
 * @returns {number} Total covered length.
 */
export function totalLength(intervals) {
  let total = 0;
  for (const item of intervals) {
    total += item.end - item.start;
  }
  return total;
}

/** Computes the median; an even count averages the two middle values.
 * @param {number[]} values Finite numbers.
 * @returns {number} Median value.
 * @throws {Error} The array is empty or contains a non-finite value.
 */
export function median(values) {
  assert.ok(Array.isArray(values) && values.length > 0, "Median needs values");
  for (const value of values) {
    assert.ok(Number.isFinite(value), "Median input must be finite");
  }
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Exact one-sided sign test: probability of at least `decreases` decreases among `nonTies` fair coin flips.
 * @param {number} decreases Pairs where candidate minus baseline is negative.
 * @param {number} nonTies Pairs where the difference is not zero.
 * @returns {number} One-sided p-value in [0, 1].
 * @throws {Error} Counts are not consistent non-negative integers.
 */
export function exactOneSidedSignTest(decreases, nonTies) {
  assert.ok(Number.isInteger(decreases) && Number.isInteger(nonTies));
  assert.ok(decreases >= 0 && decreases <= nonTies);
  if (nonTies === 0) {
    return 1;
  }
  let probability = 0;
  let coefficient = 1;
  for (let k = 0; k <= nonTies; ++k) {
    if (k > 0) {
      coefficient = (coefficient * (nonTies - k + 1)) / k;
    }
    if (k >= decreases) {
      probability += coefficient;
    }
  }
  return Math.min(1, probability / 2 ** nonTies);
}

/** Summarises paired candidate-minus-baseline differences.
 * @param {number[]} differences One difference per valid pair.
 * @returns {{pairs: number, median: number, minimum: number, maximum: number, decreases: number, increases: number, ties: number, signTestDecreaseP: number}} Summary.
 */
export function summarizeDifferences(differences) {
  const decreases = differences.filter((value) => value < 0).length;
  const increases = differences.filter((value) => value > 0).length;
  return {
    pairs: differences.length,
    median: median(differences),
    minimum: Math.min(...differences),
    maximum: Math.max(...differences),
    decreases,
    increases,
    ties: differences.length - decreases - increases,
    signTestDecreaseP: exactOneSidedSignTest(decreases, decreases + increases),
  };
}

/** Finds the single instant marker `gcTrace:<window>:<edge>` for one exact thread.
 * @param {object[]} events Chrome trace events.
 * @param {number} pid Scene Worker process id.
 * @param {number} tid Scene Worker thread id.
 * @param {string} name Full marker name.
 * @returns {number} Marker timestamp in microseconds.
 * @throws {Error} The marker is missing or ambiguous.
 */
export function findMarker(events, pid, tid, name) {
  const found = events.filter(
    (event) =>
      event.name === name && event.pid === pid && event.tid === tid && event.ph === "I",
  );
  assert.equal(found.length, 1, `Expected exactly one ${name} marker on ${pid}/${tid}, found ${found.length}`);
  return found[0].ts;
}

/** Converts complete (`X`) trace events of the named kinds on one thread into millisecond intervals.
 * @param {object[]} events Chrome trace events.
 * @param {number} pid Scene Worker process id.
 * @param {number} tid Scene Worker thread id.
 * @param {readonly string[]} names Accepted event names.
 * @returns {Interval[]} Intervals in milliseconds.
 */
export function collectCompleteIntervals(events, pid, tid, names) {
  const intervals = [];
  for (const event of events) {
    if (
      event.ph === "X" &&
      event.pid === pid &&
      event.tid === tid &&
      names.includes(event.name) &&
      Number.isFinite(event.ts) &&
      Number.isFinite(event.dur)
    ) {
      intervals.push({ start: event.ts / 1000, end: (event.ts + event.dur) / 1000 });
    }
  }
  return intervals;
}

/** Measures minor/major collection counts and pause time on the exact Scene Worker thread inside one marked window.
 * Pause time is the union of minor and major intervals clipped to the window, so nested events never double count.
 * Incremental marking is reported separately and never added to the registered pause metric.
 * @param {object[]} events Chrome trace events.
 * @param {number} pid Scene Worker process id.
 * @param {number} tid Scene Worker thread id.
 * @param {"loading"|"stationary"|"moving"} windowName Marker window name.
 * @returns {{windowMs: number, minorCount: number, minorMs: number, majorCount: number, majorMs: number, pauseCount: number, pauseMs: number, incrementalMs: number}} Window metrics.
 * @throws {Error} A marker is missing, ambiguous or the window is empty.
 */
export function measureGcWindow(events, pid, tid, windowName) {
  const startMs = findMarker(events, pid, tid, `gcTrace:${windowName}:start`) / 1000;
  const endMs = findMarker(events, pid, tid, `gcTrace:${windowName}:end`) / 1000;
  assert.ok(endMs > startMs, `${windowName} window must have positive length`);
  const minor = clipIntervals(
    collectCompleteIntervals(events, pid, tid, MINOR_GC_EVENT_NAMES),
    startMs,
    endMs,
  );
  const major = clipIntervals(
    collectCompleteIntervals(events, pid, tid, [MAJOR_GC_EVENT_NAME]),
    startMs,
    endMs,
  );
  const pause = mergeIntervals([...minor, ...major]);
  const incremental = mergeIntervals(
    clipIntervals(
      collectCompleteIntervals(events, pid, tid, [INCREMENTAL_GC_EVENT_NAME]),
      startMs,
      endMs,
    ),
  );
  return {
    windowMs: endMs - startMs,
    minorCount: minor.length,
    minorMs: totalLength(mergeIntervals(minor)),
    majorCount: major.length,
    majorMs: totalLength(mergeIntervals(major)),
    pauseCount: minor.length + major.length,
    pauseMs: totalLength(pause),
    incrementalMs: totalLength(incremental),
  };
}