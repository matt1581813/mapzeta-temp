import assert from 'node:assert/strict';

/** A finite stable window must deliver new frames without allocation, request churn or idle waits.
 * @param {object} row Explicit before/after scalar snapshots from the real Scene.
 * @returns {void}
 * @throws {AssertionError} A stable-state contract was violated.
 */
export function assertStableWorkingSet(row) {
  assert.equal(row.after.serial - row.before.serial, 32);
  assert.equal(row.after.submits - row.before.submits, 32);
  for (const key of ['bufferCreates', 'computes', 'bundles', 'completions', 'requests']) {
    assert.equal(row.after[key] - row.before[key], 0, 'Stable ' + key);
  }
  for (let i = 0; i < row.before.states.length; i++) {
    const before = row.before.states[i];
    const after = row.after.states[i];
    assert.deepEqual(after.state?.errors ?? [], []);
    assert.equal(after.state?.selectionPasses, before.state?.selectionPasses);
    assert.equal(after.residency?.residentBytes, before.residency?.residentBytes);
  }
}

/** Validate the shared-pool phase boundaries without assuming which component wins admission.
 * @param {object} report Native report, including two-resource numeric controls and final ledgers.
 * @param {number} expectedBytes Actual fixed three-BANK allocation derived before launch.
 * @returns {object} Bounded accepted lifecycle facts for the delivery record.
 * @throws {AssertionError} Missing coverage, ownership failure or lifecycle imbalance.
 */
export function assertNativeSharedWorkingSetReport(report, expectedBytes) {
  assert.equal(report.runs.length, 2);
  const candidate = report.runs[0];
  const reference = report.runs[1];
  assert.equal(candidate.reference, false);
  assert.equal(reference.reference, true);
  assert.equal(candidate.started.controls.length, 2);
  assert.equal(new Set(candidate.started.full.after.states.map((row) => row.id)).size, 2);
  for (const run of report.runs) {
    assert.equal(run.started.adapter.vendor, 'nvidia');
    assert.equal(run.started.adapter.architecture, 'lovelace');
    assertStableWorkingSet(run.started.full);
    assert.deepEqual(run.started.errors, []);
    const final = run.remaining;
    for (const key of ['buffers', 'textures', 'registry', 'pending']) {
      assert.equal(final[key], 0, key);
    }
    for (const key of [
      'backingCount',
      'backingBytes',
      'budgetChargedBytes',
      'retiringBackingBytes',
      'pendingCreateReservedBytes',
    ]) {
      assert.equal(final.snapshot.backing[key], 0, key);
    }
    assert.deepEqual(final.resource.metadata, { entries: 0, pages: 0, pending: 0, reservedBytes: 0 });
    assert.ok(final.resource.detached.length > 0);
    assert.ok(final.resource.detached.every((bytes) => bytes === 0));
    assert.deepEqual(final.errors, []);
    assert.equal(final.snapshot.completions, 0);
  }
  const initial = candidate.started.full.after;
  assert.equal(initial.backing.backingCount, 9);
  assert.equal(initial.backing.backingBytes, expectedBytes);
  assert.equal(initial.backing.budgetChargedBytes, expectedBytes);
  for (const row of initial.states) {
    assert.equal(row.residency.residentBytes, row.residency.maximumResidentBytes);
    assert.equal(row.residency.poolCapacityBytes, expectedBytes);
    assert.ok(row.residency.pages.every((page) => page.installed));
  }
  const phases = candidate.capacity.phases;
  assert.deepEqual(
    phases.map((row) => row.phase),
    ['pressure', 'removed', 'reopened-coarse', 'reopened-waiting', 'rotated', 'recovered']
  );
  const [pressure, removed, reopened, waiting, rotated, recovered] = phases;
  const roots = candidate.started.controls.map((row) => row.rootDigest);
  assert.deepEqual(pressure.roots, roots);
  assert.deepEqual(pressure.freed, [1, 1]);
  assert.equal(pressure.winner + pressure.loser, 1);
  assert.equal(pressure.waiting.after.states[pressure.winner].state.waitingForCapacity, 0);
  assert.equal(pressure.waiting.after.states[pressure.loser].state.waitingForCapacity, 1);
  assert.equal(removed.removedResidentBytes, 0);
  assert.equal(removed.resource.entries, 1);
  assert.equal(removed.resource.pending, 0);
  assert.equal(removed.survivorRoot, roots[pressure.loser]);
  assert.ok(removed.snapshot.states[pressure.loser].residency.pages[1].installed);
  assert.equal(reopened.root, roots[pressure.winner]);
  assert.equal(reopened.resource.entries, 2);
  assert.equal(waiting.stable.after.states[pressure.winner].state.waitingForCapacity, 1);
  // Releasing the coarse cut can wake the waiting owner before explicit eviction runs.
  // Prove the actual address handoff and byte ownership instead of requiring one callback order.
  assert.ok(rotated.survivorFreed === 0 || rotated.survivorFreed === 1);
  const beforeRotation = waiting.stable.after;
  const afterRotation = rotated.snapshot;
  const previousOwner = beforeRotation.states[pressure.loser];
  const nextOwner = afterRotation.states[pressure.winner];
  const retired = afterRotation.states[pressure.loser];
  const oldDetail = previousOwner.residency.pages[1];
  const newDetail = nextOwner.residency.pages[1];
  assert.ok(oldDetail.installed && oldDetail.pins >= 1);
  assert.equal(beforeRotation.states[pressure.winner].residency.pages[1].installed, false);
  assert.equal(retired.residency.pages[1].installed, false);
  assert.equal(retired.residency.pages[1].slot, -1);
  assert.ok(newDetail.installed && newDetail.pins >= 1);
  for (const key of ['bank', 'vertexBase', 'indexBase']) {
    assert.equal(newDetail[key], oldDetail[key], 'Transferred physical ' + key);
  }
  if (newDetail.slot === oldDetail.slot) {
    assert.ok(newDetail.generation > oldDetail.generation, 'Transferred slot needs a new generation');
  }
  assert.equal(
    retired.residency.residentBytes,
    pressure.waiting.after.states[pressure.loser].residency.residentBytes
  );
  assert.equal(nextOwner.residency.residentBytes, nextOwner.residency.maximumResidentBytes);
  assert.ok(retired.state.triangles < previousOwner.state.triangles);
  assert.equal(nextOwner.state.waitingForCapacity, 0);
  assert.equal(nextOwner.state.requests, 0);
  assert.equal(afterRotation.requests, beforeRotation.requests, 'Reuse the already downloaded waiting page');
  for (let index = 0; index < beforeRotation.states.length; index++) {
    for (const key of ['slot', 'bank', 'vertexBase', 'indexBase', 'generation']) {
      assert.equal(
        afterRotation.states[index].residency.pages[0][key],
        beforeRotation.states[index].residency.pages[0][key],
        'Root address ' + key
      );
    }
  }
  assert.deepEqual(rotated.roots, roots);
  assert.deepEqual(recovered.roots, roots);
  for (const phase of phases) {
    const stable = phase.stable ?? phase.waiting;
    if (stable) {
      assertStableWorkingSet(stable);
    }
    const snapshot = phase.snapshot ?? stable?.after;
    if (snapshot) {
      assert.equal(snapshot.backing.backingCount, 9);
      assert.equal(snapshot.backing.backingBytes, expectedBytes);
      for (const row of snapshot.states) {
        if (row.state) {
          assert.deepEqual(row.state.errors, []);
          assert.ok(row.residency.pages[0].installed);
          assert.ok(row.residency.pages[0].pins >= 1);
          assert.ok(row.residency.residentBytes <= row.residency.maximumResidentBytes);
        }
      }
    }
  }
  assert.ok(recovered.snapshot.states.every((row) => row.residency.pages[1].installed));
  assert.deepEqual(candidate.capacity.errors, []);
  assert.deepEqual(report.errors, []);
  return {
    components: 2,
    banks: 3,
    parentBuffers: 9,
    parentBytes: expectedBytes,
    pressureWinner: pressure.winner,
    stableWindows: 7,
    rotationReclaim: rotated.survivorFreed === 0 ? 'capacity-event LRU' : 'explicit eviction',
    finalZero: true,
  };
}
