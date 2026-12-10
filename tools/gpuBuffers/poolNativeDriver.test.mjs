import test from 'node:test';
import assert from 'node:assert/strict';
import { assertNativeResult, assertRunAvailable, main } from './runPoolNativeAcceptance.mjs';

const budget = { devices: 2, scenarios: 10, submitsPerScenario: 8, totalSubmits: 80, cumulativePoolBanks: 8, livePoolBanks: 2, extraBufferBytes: 65536 };

/**
 * @private Create protocol-only records for testing host assertions, never GPU evidence or browser input.
 * @returns Complete reporting schema with fixed expected u32 values, finite counters and lifecycle fields.
 */
function _report() {
  const details = [
    { values: [17, 31, 59], distinctBuffers: true, nonzeroDataOffset: true },
    { pinFreeRejected: true, staleRejected: true, generationChanged: true, sameAddress: true, oldValue: 31, newValue: 77 },
    { value: 0x13579bdf, staticOffset: 256, dynamicOffset: 256, paddingDataBytes: 1, overAllocationRejected: true, overDeviceRejected: true },
    { nativeValidationError: true, errorName: 'GPUValidationError' },
    { oldValue: 123, recoveredValue: 151, retiringCharged: true, logicalRetired: true, settledZero: true, differentParent: true },
    { preSubmitCaught: true, postSubmitCaught: true, abortLedgerZero: true, serialBefore: 6, serialAfterAbort: 6, serialAfterPost: 7, recoveryValue: 177 },
    { values: [178, 179, 180, 181, 182, 183, 184, 185], frames: 8, submitsDelta: 8, serialDelta: 8, encodersDelta: 8,
      newBuffers: 0, newBanks: 0, newGroups: 0, newPipelines: 0, newCompletionWaits: 0 },
    { reason: 'destroyed', actualLost: true, oldCreationRejected: true, oldBindingRejected: true, poolLedgerZero: true, managerLedgerZero: true, registryCount: 0 },
    { value: 200, finalZero: true, renderFrames: 1, vendorNvidia: true },
  ];
  const ids = ['A.cross-bank', 'B.pin-and-reuse', 'C.range-dynamic-padding', 'D.native-validation', 'E.retirement-recovery',
    'F.submit-boundaries', 'G.stable-eight-frames', 'H.actual-device-loss', 'I.second-backend-recovery'];
  return { status: 'passed', errors: [], failure: '', cases: ids.map((id, index) => ({ id, status: 'passed', details: details[index], submits: [1, 2, 1, 0, 2, 2, 8, 0, 1][index] })),
    devices: [{ adapter: { vendor: 'nvidia' }, externalImageCopyWarmup: { status: 'complete' } },
      { adapter: { vendor: 'nvidia' }, externalImageCopyWarmup: { status: 'unsupported' } }], expectedValidation: ['Actual native message is supplied only by a real run'],
    native: { bankCreates: 7, bankPeak: 2, extraBytes: 3072, submits: 17, initializationSubmits: 0, completionWaits: 0, bankLive: 0, extraLiveBytes: 0 },
    maps: 10, raf: 18, losses: [{ expected: true, reason: 'destroyed' }, { expected: true, reason: 'destroyed' }],
    final: { bankLive: 0, extraLiveBytes: 0, devices: 2, cases: 9 }, page: { devicePixelRatio: 1 } };
}

/** Only a not-run or explicit unconsumed waiting state can proceed; terminal/partial launches cannot repeat. */
test('native budget state rejects terminal and already-consumed execution', () => {
  for (const status of ['not-run', 'waiting-for-gpu', 'task-already-running']) assert.doesNotThrow(() => assertRunAvailable({ status, browserLaunches: 0 }));
  for (const status of ['launching', 'running', 'passed', 'failed', 'timeout']) assert.throws(() => assertRunAvailable({ status, browserLaunches: 0 }));
  assert.throws(() => assertRunAvailable({ status: 'waiting-for-gpu', browserLaunches: 1 }));
});

/** A full report is required; missing/failed cases cannot become a passed host result. */
test('native result validator requires every fixed case and exact real-result schema', () => {
  assert.doesNotThrow(() => assertNativeResult(_report(), budget));
  const missing = _report(); missing.cases.pop(); assert.throws(() => assertNativeResult(missing, budget));
  const failed = _report(); failed.cases[3].status = 'failed'; assert.throws(() => assertNativeResult(failed, budget));
  const wrong = _report(); wrong.cases[0].details.values[1] = 0; assert.throws(() => assertNativeResult(wrong, budget));
});

/** All eight distinct frame slots, actual native validation and unknown-error rejection remain required. */
test('stale frame values, JS-only validation and unexpected errors are rejected', () => {
  const stale = _report(); stale.cases[6].details.values.fill(185); assert.throws(() => assertNativeResult(stale, budget));
  const js = _report(); js.cases[3].details.errorName = 'TypeError'; assert.throws(() => assertNativeResult(js, budget));
  const unknown = _report(); unknown.errors.push('Unexpected native validation'); assert.throws(() => assertNativeResult(unknown, budget));
  const warmup = _report(); warmup.devices[0].externalImageCopyWarmup.status = 'failed'; assert.throws(() => assertNativeResult(warmup, budget));
});

/** Native counters and final ledgers are part of the pass gate, not optional metadata. */
test('over-budget submits, extra BANKs, completion waits and nonzero final ledgers fail', () => {
  const submits = _report(); submits.cases[6].submits = 9; assert.throws(() => assertNativeResult(submits, budget));
  const banks = _report(); banks.native.bankCreates = 9; assert.throws(() => assertNativeResult(banks, budget));
  const wait = _report(); wait.native.completionWaits = 1; assert.throws(() => assertNativeResult(wait, budget));
  const live = _report(); live.native.bankLive = 1; assert.throws(() => assertNativeResult(live, budget));
});

/** There is no default run mode; this assertion happens before reading configuration or launching anything. */
test('omitted or unknown CLI mode is rejected before any preparation or native work', async () => {
  await assert.rejects(main('unused-file.json', undefined), /explicitly prepare or run/);
  await assert.rejects(main('unused-file.json', 'auto'), /explicitly prepare or run/);
});
