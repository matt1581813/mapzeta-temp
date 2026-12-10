import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { assertNativeSharedWorkingSetReport } from './assertNativeSharedWorkingSetReport.mjs';

// Boundary tests use the actual completed native evidence, including its original failed host status.
const original = JSON.parse(
  await readFile('artifacts/migration/naniteSharedWorkingSetRecovery01/results.json', 'utf8')
);
const bytes = 1062144;

test('accepts proven automatic reclaim even when a later explicit eviction has nothing left to release', () => {
  assert.equal(original.runs[0].capacity.phases[4].survivorFreed, 0);
  assert.equal(assertNativeSharedWorkingSetReport(original, bytes).finalZero, true);
});

test('rejects ownership, reclamation, stable-window and cleanup corruption in saved real evidence', () => {
  const mutations = [
    (report) => {
      report.runs[0].capacity.phases[4].snapshot.states[1].residency.pages[1].installed = true;
    },
    (report) => {
      report.runs[0].capacity.phases[4].snapshot.states[0].residency.pages[1].bank = 0;
    },
    (report) => {
      report.runs[0].capacity.phases[4].snapshot.states[0].residency.pages[1].generation = 2;
    },
    (report) => {
      report.runs[0].capacity.phases[4].snapshot.requests++;
    },
    (report) => {
      report.runs[0].capacity.phases[3].stable.after.requests++;
    },
    (report) => {
      report.runs[0].remaining.snapshot.backing.backingBytes = 4;
    },
    (report) => {
      report.runs[0].capacity.phases[1].resource.entries = 0;
    },
    (report) => {
      report.runs[0].capacity.phases[4].roots[0] = 'corrupted';
    },
    (report) => {
      report.runs[0].capacity.phases.splice(4, 1);
    },
    (report) => {
      report.runs[0].capacity.phases[4].survivorFreed = 2;
    },
    (report) => {
      report.runs[0].capacity.phases[4].snapshot.states[1].residency.residentBytes++;
    },
    (report) => {
      report.runs[0].started.adapter.architecture = 'software';
    },
  ];
  for (const mutate of mutations) {
    const report = structuredClone(original);
    mutate(report);
    assert.throws(() => assertNativeSharedWorkingSetReport(report, bytes), mutate.toString());
  }
});

test('does not accept the incomplete first native attempt', async () => {
  const incomplete = JSON.parse(
    await readFile('artifacts/migration/naniteSharedWorkingSet/results.json', 'utf8')
  );
  assert.throws(() => assertNativeSharedWorkingSetReport(incomplete, bytes));
});
