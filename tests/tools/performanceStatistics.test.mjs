import assert from "node:assert/strict";
import test from "node:test";
import {summarizePerformance} from '../../tools/performance/summarizePerformance.mjs';
import {
  clipIntervals,
  exactOneSidedSignTest,
  measureGcWindow,
  median,
  mergeIntervals,
  summarizeDifferences,
  totalLength,
} from "../../tools/performance/performanceStatistics.mjs";

/** Builds a marker or complete trace event for the tests.
 * @param {string} name Event name.
 * @param {"I"|"X"} phase Trace phase.
 * @param {number} ms Start time in milliseconds.
 * @param {number} durationMs Duration in milliseconds, ignored for markers.
 * @param {number} [tid] Thread id.
 * @returns {object} Trace event with microsecond fields.
 */
function traceEvent(name, phase, ms, durationMs, tid = 7) {
  return phase === "I"
    ? { name, ph: phase, pid: 1, tid, ts: ms * 1000 }
    : { name, ph: phase, pid: 1, tid, ts: ms * 1000, dur: durationMs * 1000 };
}

test("mergeIntervals joins overlapping and touching ranges and drops empty ones", () => {
  const merged = mergeIntervals([
    { start: 5, end: 8 },
    { start: 0, end: 3 },
    { start: 2, end: 4 },
    { start: 4, end: 4.5 },
    { start: 9, end: 9 },
  ]);
  assert.deepEqual(merged, [
    { start: 0, end: 4.5 },
    { start: 5, end: 8 },
  ]);
  assert.equal(totalLength(merged), 7.5);
});

test("clipIntervals truncates to the window", () => {
  assert.deepEqual(
    clipIntervals([{ start: -2, end: 1 }, { start: 3, end: 12 }, { start: 20, end: 30 }], 0, 10),
    [{ start: 0, end: 1 }, { start: 3, end: 10 }],
  );
});

test("median averages the two middle values", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.throws(() => median([]));
  assert.throws(() => median([1, Number.NaN]));
});

test("exactOneSidedSignTest matches known binomial tails", () => {
  assert.equal(exactOneSidedSignTest(0, 0), 1);
  assert.equal(exactOneSidedSignTest(10, 10), 1 / 1024);
  assert.equal(exactOneSidedSignTest(9, 10), 11 / 1024);
  assert.equal(exactOneSidedSignTest(8, 10), 56 / 1024);
  assert.equal(exactOneSidedSignTest(0, 5), 1);
  assert.throws(() => exactOneSidedSignTest(3, 2));
});

test("summarizeDifferences counts signs and ties", () => {
  const summary = summarizeDifferences([-3, -1, 0, 2, -4, -5]);
  assert.equal(summary.pairs, 6);
  assert.equal(summary.decreases, 4);
  assert.equal(summary.increases, 1);
  assert.equal(summary.ties, 1);
  assert.equal(summary.median, -2);
  assert.equal(summary.signTestDecreaseP, exactOneSidedSignTest(4, 5));
});

test("measureGcWindow clips to the marked window, ignores other threads and does not double count nesting", () => {
  const events = [
    traceEvent("gcTrace:loading:start", "I", 100, 0),
    traceEvent("gcTrace:loading:end", "I", 200, 0),
    traceEvent("V8.GC_SCAVENGER", "X", 90, 15),
    traceEvent("V8.GC_SCAVENGER", "X", 120, 2),
    traceEvent("V8.GC_MARK_COMPACTOR", "X", 150, 10),
    traceEvent("V8.GC_MARK_COMPACTOR", "X", 152, 4),
    traceEvent("V8.GC_SCAVENGER", "X", 195, 20),
    traceEvent("V8.GC_SCAVENGER", "X", 130, 50, 99),
    traceEvent("V8.GC_MC_INCREMENTAL", "X", 110, 3),
    traceEvent("V8.GC_SCAVENGER", "X", 300, 5),
  ];
  const result = measureGcWindow(events, 1, 7, "loading");
  assert.equal(result.windowMs, 100);
  assert.equal(result.minorCount, 3);
  assert.equal(result.minorMs, 5 + 2 + 5);
  assert.equal(result.majorCount, 2);
  assert.equal(result.majorMs, 10);
  assert.equal(result.pauseCount, 5);
  assert.equal(result.pauseMs, 5 + 2 + 10 + 5);
  assert.equal(result.incrementalMs, 3);
});

test("measureGcWindow rejects missing or duplicated markers instead of reporting zero", () => {
  assert.throws(() => measureGcWindow([], 1, 7, "loading"));
  const duplicated = [
    traceEvent("gcTrace:moving:start", "I", 0, 0),
    traceEvent("gcTrace:moving:start", "I", 1, 0),
    traceEvent("gcTrace:moving:end", "I", 5, 0),
  ];
  assert.throws(() => measureGcWindow(duplicated, 1, 7, "moving"));
});

/** Fixed valid frame/submit ordering exposes stalls hidden by the earlier accepted-rAF column. */
test('performance summary uses actual successful-submit timestamps when the native record declares their column',()=>{
  const data={columns:5,submitTimestampColumn:4,frameCount:6,rawCount:6,names:[],counts:[],overflow:false,raw:[0,4,28,52,56,100],frames:[0,1,.1,1,1,4,1,.1,2,5,28,17,.1,3,45,52,1,.1,4,53,56,1,.1,5,57,100,50,.1,6,150]};
  const result=summarizePerformance(data);assert.equal(result.interval.maximum,93);assert.equal(result.fps,5000/149);assert.deepEqual(result.longTails,{atLeast25ms:2,atLeast50ms:1});assert.equal(result.interval.p95,40);assert.equal(result.rawRaf.maximum,44);assert.equal(result.rawRaf.atLeast50ms,0);
});
/** Legacy recordings omit the submit column and must keep their explicitly weaker rAF arithmetic. */
test('performance summary retains the accepted-rAF fallback for original recordings without submit timestamps',()=>{
  const data={columns:4,frameCount:3,rawCount:3,names:[],counts:[],overflow:false,raw:[0,4,28],frames:[0,1,.1,1,4,1,.1,2,28,1,.1,3]};const result=summarizePerformance(data);assert.equal(result.fps,2000/28);assert.equal(result.interval.maximum,24);assert.deepEqual(result.longTails,{atLeast25ms:0,atLeast50ms:0});
});
