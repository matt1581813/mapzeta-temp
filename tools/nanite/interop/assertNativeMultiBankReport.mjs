import assert from 'node:assert/strict';

/** Validate persisted two-BANK evidence after the full native geometry/pixel/lifetime driver passed.
 * @param {object} report Actual native driver result,including candidate/oracle and all original stable windows.
 * @param {number} expectedBytes Exact six-parent geometry charge derived from the admitted directory.
 * @returns {object} Managed backing and physical addressing evidence,not a performance result.
 */
export function assertNativeMultiBankReport(report, expectedBytes) {
  assert.equal(report.status, 'passed');
  assert.deepEqual(report.errors, []);
  assert.equal(report.runs.length, 2);
  const candidate = report.runs.find((row) => row.reference === false);
  const oracle = report.runs.find((row) => row.reference === true);
  assert.ok(candidate && oracle);
  assert.ok(Number.isSafeInteger(expectedBytes) && expectedBytes > 0 && expectedBytes <= 2 * 1024 * 1024);
  for (const row of report.runs) {
    assert.equal(row.started.adapter.vendor, 'nvidia');
    assert.equal(row.started.adapter.architecture, 'lovelace');
  }
  const windows = [
    candidate.started,
    candidate.loaded,
    candidate.stable,
    candidate.residency,
    candidate.residency.stable,
    oracle.started,
  ];
  for (let index = 0; index < windows.length; index++) {
    const row = windows[index];
    const before = row.before.backing;
    const after = row.after.backing;
    const bytes = index === 5 ? 0 : expectedBytes;
    const count = index === 5 ? 0 : 6;
    assert.equal(row.after.serial - row.before.serial, 32);
    assert.deepEqual(after, before, 'Manager drift in stable window ' + index);
    assert.equal(after.backingBytes, bytes);
    assert.equal(after.budgetChargedBytes, bytes);
    assert.equal(after.backingCount, count);
    for (const field of [
      'retiringBackingBytes',
      'retiringBackingCount',
      'pendingCreateReservedBytes',
      'pendingCreateCount',
    ]) {
      assert.equal(after[field], 0, field);
    }
    assert.equal(after.active, true);
    for (const key of ['bufferCreates', 'computes', 'completions', 'bundleCreates']) {
      assert.equal(row.after[key] - row.before[key], 0, key);
    }
    assert.equal(row.after.submits - row.before.submits, 32);
  }
  const pages = candidate.loaded.after.physicalLayout.pages;
  assert.equal(pages.length, 2);
  assert.deepEqual(
    pages.map((page) => page.bank),
    [0, 1]
  );
  for (const page of pages) {
    assert.equal(page.installed, true);
    assert.equal(page.vertexBase, 17);
    assert.equal(page.indexBase, 21);
  }
  assert.ok(candidate.loaded.after.crossReferenceRows > 0);
  assert.equal(
    candidate.loaded.after.dispatches.at(-1),
    Math.ceil(candidate.loaded.after.crossReferenceRows / 256)
  );
  assert.ok(
    candidate.loaded.drawRanges.some(
      (draw) =>
        draw.vertexBank === 1 && draw.indexBank === 1 && draw.count === 10500 && draw.firstIndex === 6264
    )
  );
  for (const draw of candidate.loaded.drawRanges) {
    assert.ok(draw.vertexBank === 0 || draw.vertexBank === 1);
    assert.equal(draw.vertexBank, draw.indexBank);
  }
  for (const kind of ['positions', 'normals', 'indices']) {
    assert.equal(candidate.historicalDifference[kind].different, 0, kind);
  }
  assert.deepEqual(
    report.pixels.map((pixel) => pixel.pose),
    ['front', 'side', 'restored']
  );
  for (const pixel of report.pixels) {
    assert.equal(pixel.maximum, 0, pixel.pose);
    assert.ok(pixel.foreground > 1000);
  }
  for (const row of report.runs) {
    for (const field of [
      'backingBytes',
      'budgetChargedBytes',
      'backingCount',
      'retiringBackingBytes',
      'retiringBackingCount',
      'pendingCreateReservedBytes',
      'pendingCreateCount',
    ]) {
      assert.equal(row.remaining.backing[field], 0, field);
    }
    assert.equal(row.remaining.backing.active, false);
  }
  return {
    stableWindows: 6,
    physicalBanks: 2,
    managedBackings: 6,
    managedBytes: expectedBytes,
    crossReferenceRows: candidate.loaded.after.crossReferenceRows,
    physicalPages: pages,
    finalZero: true,
  };
}
