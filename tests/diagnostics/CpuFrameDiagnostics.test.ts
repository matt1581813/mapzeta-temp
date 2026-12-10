import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CpuFrameDiagnostics } from '../browser/shared/CpuFrameDiagnostics.js';

test('Original90 CPU frame records and nested stage dictionaries retain two identities across32 accepted submissions', () => {
  const owner = new CpuFrameDiagnostics();
  owner.setEnabled(true);
  const records = new Set();
  const timings = new Set();
  const durations = new Set();
  const sources = new Set();
  let retained: ReturnType<CpuFrameDiagnostics['snapshot']> | undefined;
  const access = owner as unknown as {
    _current: {
      frames: number;
      queueSubmits: number;
      submissionSerial: number;
      cpu: { stageMilliseconds: unknown; stageSourceFrameNumbers: unknown };
    };
    _last: unknown;
  };
  for (let frame = 1; frame <= 32; frame++) {
    access._current.frames = 37;
    access._current.queueSubmits = 37;
    access._current.submissionSerial = 37;
    owner.beginFrame(frame);
    const current = access._current;
    records.add(current);
    timings.add(current.cpu);
    durations.add(current.cpu.stageMilliseconds);
    sources.add(current.cpu.stageSourceFrameNumbers);
    assert.equal(current.frames, 0);
    assert.equal(current.queueSubmits, 0);
    assert.equal(current.submissionSerial, 0);
    assert.equal(owner.snapshot().frames, frame === 1 ? 0 : 1);
    owner.recordStage('sceneBatchPrepare', frame, frame);
    owner.commitFrame(frame);
    assert.equal(access._last, current);
    if (frame === 1) {
      retained = owner.snapshot();
    }
  }
  assert.deepEqual([records.size, timings.size, durations.size, sources.size], [2, 2, 2, 2]);
  assert.equal(retained!.cpu.sourceFrameNumber, 1);
  assert.equal(retained!.cpu.stageMilliseconds.sceneBatchPrepare, 1);
  const snapshot = owner.snapshot();
  snapshot.frames = 99;
  snapshot.cpu.stageMilliseconds.sceneBatchPrepare = 99;
  assert.equal(owner.snapshot().frames, 1);
  assert.equal(owner.snapshot().cpu.stageMilliseconds.sceneBatchPrepare, 32);
  assert.equal(owner.snapshot().submissionSerial, 32);
});

test('Original91 aborted and rejected records never replace the last actual accepted submission', () => {
  const owner = new CpuFrameDiagnostics();
  owner.setEnabled(true);
  owner.beginFrame(1);
  owner.recordStage('sceneBatchPrepare', 2, 1);
  owner.commitFrame(11);
  const accepted = owner.snapshot();
  const access = owner as unknown as { _last: unknown };
  const identity = access._last;
  owner.beginFrame(2);
  owner.recordStage('sceneBatchPrepare', 9, 2);
  owner.abortFrame();
  assert.equal(access._last, identity);
  assert.deepEqual(owner.snapshot(), accepted);
  owner.beginFrame(3);
  owner.recordStage('queueSubmitCall', 8, 3);
  owner.abortFrame();
  assert.equal(access._last, identity);
  assert.deepEqual(owner.snapshot(), accepted);
  owner.beginFrame(4);
  assert.equal(
    (owner as unknown as { _current: { cpu: { stageMilliseconds: { sceneBatchPrepare: number | null } } } })
      ._current.cpu.stageMilliseconds.sceneBatchPrepare,
    null
  );
  owner.commitFrame(12);
  assert.equal(owner.snapshot().cpu.sourceFrameNumber, 4);
  assert.equal(accepted.cpu.sourceFrameNumber, 1);
});

test('Original92 pending and in-frame stages accumulate and conflicting source identities remain explicitly unavailable', () => {
  const owner = new CpuFrameDiagnostics();
  owner.setEnabled(true);
  owner.recordStage('sceneBatchPrepare', 1, 7);
  owner.beginFrame(7);
  owner.recordStage('sceneBatchPrepare', 2, 7);
  owner.recordStage('commandEncodeBeforeSubmit', 0, 7);
  owner.recordStage('queueSubmitCall', 0, 7);
  owner.commitFrame(1);
  const actual = owner.snapshot();
  assert.equal(actual.cpu.sourceFrameNumber, 7);
  assert.equal(actual.cpu.stageMilliseconds.sceneBatchPrepare, 3);
  assert.equal(actual.cpu.stageSourceFrameNumbers.sceneBatchPrepare, 7);
  assert.equal(actual.cpu.stageMilliseconds.queueSubmitCall, 0);
  owner.setEnabled(true);
  owner.recordStage('sceneCommandPrepare', 1, 8);
  owner.recordStage('sceneCommandPrepare', 1, 9);
  owner.beginFrame(8);
  owner.recordStage('sceneCommandPrepare', 1, 8);
  owner.commitFrame(2);
  assert.equal(owner.snapshot().cpu.sourceFrameNumber, null);
  assert.equal(owner.snapshot().cpu.stageSourceFrameNumbers.sceneCommandPrepare, null);
  assert.equal(owner.snapshot().cpu.stageMilliseconds.sceneCommandPrepare, 3);
});

test('Disabled diagnostics and explicit mode changes do not publish partial records or fabricate unobserved durations', () => {
  const owner = new CpuFrameDiagnostics();
  owner.recordStage('sceneBatchPrepare', 1, 0);
  owner.beginFrame(0);
  owner.commitFrame(1);
  assert.equal(owner.snapshot().frames, 0);
  assert.equal(owner.snapshot().cpu.enabled, false);
  assert.equal(owner.snapshot().cpu.stageMilliseconds.sceneBatchPrepare, null);
  owner.setEnabled(true);
  owner.beginFrame(0);
  owner.recordStage('sceneBatchPrepare', 0, 0);
  owner.commitFrame(2);
  assert.equal(owner.snapshot().cpu.sourceFrameNumber, 0);
  assert.equal(owner.snapshot().cpu.stageSourceFrameNumbers.sceneBatchPrepare, 0);
  assert.equal(owner.snapshot().cpu.stageMilliseconds.sceneCommandPrepare, null);
  owner.beginFrame(3);
  owner.setEnabled(false);
  owner.commitFrame(3);
  assert.equal(owner.snapshot().frames, 0);
  assert.equal(owner.snapshot().cpu.sourceFrameNumber, null);
  assert.throws(() => owner.setEnabled(1 as unknown as boolean), /boolean/);
});

test('Accepted publication survives a later observer abort and failed pre-frame preparation is not carried into retry', () => {
  const owner = new CpuFrameDiagnostics();
  owner.setEnabled(true);
  owner.beginFrame(9);
  owner.recordStage('queueSubmitCall', 0.125, 9);
  owner.commitFrame(1);
  const accepted = owner.snapshot();
  owner.abortFrame();
  assert.deepEqual(owner.snapshot(), accepted);
  owner.recordStage('sceneCommandPrepare', 99, 10);
  owner.abortFrame();
  owner.recordStage('sceneCommandPrepare', 1, 10);
  owner.beginFrame(10);
  owner.commitFrame(2);
  assert.equal(owner.snapshot().cpu.stageMilliseconds.sceneCommandPrepare, 1);
  assert.equal(owner.snapshot().cpu.sourceFrameNumber, 10);
});

test('Null source metadata never becomes a guessed identity after conflicting observations', () => {
  const owner = new CpuFrameDiagnostics();
  owner.setEnabled(true);
  owner.recordStage('sceneBatchPrepare', 1, null);
  owner.recordStage('sceneBatchPrepare', 2, 7);
  owner.beginFrame(7);
  owner.commitFrame(1);
  assert.equal(owner.snapshot().cpu.sourceFrameNumber, null);
  assert.equal(owner.snapshot().cpu.stageSourceFrameNumbers.sceneBatchPrepare, null);
  assert.equal(owner.snapshot().cpu.stageMilliseconds.sceneBatchPrepare, 3);
  owner.beginFrame(null);
  owner.recordStage('sceneCommandPrepare', 1, null);
  owner.commitFrame(2);
  assert.equal(owner.snapshot().cpu.sourceFrameNumber, null);
  assert.equal(owner.snapshot().cpu.stageMilliseconds.sceneBatchPrepare, null);
});
