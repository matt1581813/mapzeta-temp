import test from 'node:test';
import assert from 'node:assert/strict';
import { assertNativeMultiBankReport } from './assertNativeMultiBankReport.mjs';

function fixture() {
  const window = (reference = false) => {
    const backing = {
      backingBytes: reference ? 0 : 706032,
      budgetChargedBytes: reference ? 0 : 706032,
      backingCount: reference ? 0 : 6,
      retiringBackingBytes: 0,
      retiringBackingCount: 0,
      pendingCreateReservedBytes: 0,
      pendingCreateCount: 0,
      active: true,
    };
    return {
      adapter: { vendor: 'nvidia', architecture: 'lovelace' },
      before: {
        serial: 1,
        backing,
        bufferCreates: 0,
        computes: 0,
        completions: 0,
        bundleCreates: 0,
        submits: 1,
      },
      after: {
        serial: 33,
        backing: { ...backing },
        bufferCreates: 0,
        computes: 0,
        completions: 0,
        bundleCreates: 0,
        submits: 33,
      },
    };
  };
  const final = () => ({
    backing: {
      backingBytes: 0,
      budgetChargedBytes: 0,
      backingCount: 0,
      retiringBackingBytes: 0,
      retiringBackingCount: 0,
      pendingCreateReservedBytes: 0,
      pendingCreateCount: 0,
      active: false,
    },
  });
  const candidate = {
    reference: false,
    started: window(),
    loaded: window(),
    stable: window(),
    residency: { ...window(), stable: window() },
    remaining: final(),
    historicalDifference: {
      positions: { different: 0 },
      normals: { different: 0 },
      indices: { different: 0 },
    },
  };
  candidate.loaded.after.physicalLayout = {
    pages: [
      { bank: 0, vertexBase: 17, indexBase: 21, installed: true },
      { bank: 1, vertexBase: 17, indexBase: 21, installed: true },
    ],
  };
  candidate.loaded.after.crossReferenceRows = 300;
  candidate.loaded.after.dispatches = [23, 23, 23, 23, 61, 61, 61, 61, 2];
  candidate.loaded.drawRanges = [{ count: 10500, firstIndex: 6264, vertexBank: 1, indexBank: 1 }];
  return {
    status: 'passed',
    errors: [],
    runs: [candidate, { reference: true, started: window(true), remaining: final() }],
    pixels: ['front', 'side', 'restored'].map((pose) => ({ pose, maximum: 0, foreground: 2000 })),
  };
}

test('accepts complete two-BANK backing and actual draw evidence', () => {
  const result = assertNativeMultiBankReport(fixture(), 706032);
  assert.equal(result.physicalBanks, 2);
  assert.equal(result.managedBackings, 6);
  assert.equal(result.finalZero, true);
});

test('rejects false multi-BANK evidence and mismatched actual draw buffers', () => {
  const sameBank = fixture();
  sameBank.runs[0].loaded.after.physicalLayout.pages[1].bank = 0;
  assert.throws(() => assertNativeMultiBankReport(sameBank, 706032));
  const wrongDraw = fixture();
  wrongDraw.runs[0].loaded.drawRanges[0].vertexBank = 0;
  assert.throws(() => assertNativeMultiBankReport(wrongDraw, 706032));
  const emptyCopies = fixture();
  emptyCopies.runs[0].loaded.after.crossReferenceRows = 0;
  assert.throws(() => assertNativeMultiBankReport(emptyCopies, 706032));
});

test('rejects accounting drift, normal differences, pixel differences and nonzero final charge', () => {
  for (const fault of ['drift', 'normal', 'pixel', 'final']) {
    const report = fixture();
    if (fault === 'drift') {
      report.runs[0].loaded.after.backing.backingCount = 7;
    }
    if (fault === 'normal') {
      report.runs[0].historicalDifference.normals.different = 1;
    }
    if (fault === 'pixel') {
      report.pixels[0].maximum = 1;
    }
    if (fault === 'final') {
      report.runs[0].remaining.backing.backingBytes = 1;
    }
    assert.throws(() => assertNativeMultiBankReport(report, 706032));
  }
});
