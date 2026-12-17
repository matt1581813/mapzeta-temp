import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DualSlotCloudStateSource,
  compositeAuthoritativeValidity,
  computeStormRelativeSampleCoords,
  interpolateStormCenterUnitSphere,
  normalizeVerticalVelocityMps,
  omegaPaPerSecToWMps,
} from '../../../../src/render/features/volume/unifiedClouds/weather/CloudStateSource.js';

test('omega (Pa/s) vs geometric w (m/s) conversion preserves meteorological sign convention', () => {
  // Negative omega = upward ascent -> positive w (m/s).
  const wUp = omegaPaPerSecToWMps(-9.80665, 1.0);
  assert.ok(Math.abs(wUp - 1.0) < 1e-12);
  assert.equal(normalizeVerticalVelocityMps(-2.5, 'w_mps'), -2.5);
  assert.ok(normalizeVerticalVelocityMps(-4.0, 'omega_pa_per_s', 0.8) > 0);
});

test('authoritative clear-sky validity strictly overrides underlying global cloud cover', () => {
  // Typhoon eye clear sky (validity = 'clear') must zero out 0.92 global background cloud cover.
  assert.equal(compositeAuthoritativeValidity(0.92, 0.88, 'clear', 1.0), 0.0);
  // Missing region data leaves underlying global value untouched.
  assert.equal(compositeAuthoritativeValidity(0.65, 0.0, 'missing', 1.0), 0.65);
  // Valid nested data blends cleanly by feather weight.
  assert.ok(Math.abs(compositeAuthoritativeValidity(0.2, 0.8, 'valid', 0.5) - 0.5) < 1e-12);
});

test('Storm-Relative sample coordinates preserve 24 km typhoon eye across 28 km translation', () => {
  const rInner = 12000;
  const rOuter = 36000;
  const evalEyeTau = (x: number, y: number, cx: number, cy: number): number => {
    const r = Math.hypot(x - cx, y - cy);
    if (r < rInner) {
      return 0;
    }
    if (r > rOuter) {
      return 0.2;
    }
    const s = Math.sin(((r - rInner) / (rOuter - rInner)) * Math.PI);
    return 18 * s * s;
  };

  // Storm moves 28 km from (-14 km, 0) to (+14 km, 0); at alpha=0.5, true center is (0, 0).
  const pair = computeStormRelativeSampleCoords([0, 0], [-14000, 0], [14000, 0], 0.5);
  assert.deepEqual(pair.center, [0, 0]);
  const tauSr =
    0.5 * evalEyeTau(pair.pos0[0], pair.pos0[1], -14000, 0) +
    0.5 * evalEyeTau(pair.pos1[0], pair.pos1[1], 14000, 0);
  const tauEulerian = 0.5 * evalEyeTau(0, 0, -14000, 0) + 0.5 * evalEyeTau(0, 0, 14000, 0);
  assert.equal(Math.exp(-tauSr), 1.0, 'Storm-Relative interpolation preserves 100% clear eye');
  assert.ok(Math.exp(-tauEulerian) < 0.5, 'Eulerian interpolation erroneously closes the eye');

  // Unit-sphere SLERP midpoint between (1,0,0) and (0,1,0) lies exactly on the unit circle at 45 deg.
  const mid = interpolateStormCenterUnitSphere([1, 0, 0], [0, 1, 0], 0.5);
  assert.ok(Math.abs(Math.hypot(mid[0], mid[1], mid[2]) - 1.0) < 1e-12);
  assert.ok(Math.abs(mid[0] - Math.SQRT1_2) < 1e-12);
  assert.ok(Math.abs(mid[1] - Math.SQRT1_2) < 1e-12);
});

test('DualSlotCloudStateSource tracks requested/display/available clocks and provenance', () => {
  const src = new DualSlotCloudStateSource('gfs-mzwx');
  src.setEndpoints(
    {
      datasetId: 'gfs-20261217',
      validTimeMs: 1000,
      provenance: 'diagnosed',
      sourceKind: 'mzwx_2d',
      validity: 'valid',
      maxAltitudeMetres: 19968,
    },
    {
      datasetId: 'gfs-20261217',
      validTimeMs: 4600,
      provenance: 'diagnosed',
      sourceKind: 'mzwx_2d',
      validity: 'valid',
      maxAltitudeMetres: 19968,
    }
  );
  assert.equal(src.provenance, 'diagnosed');
  const b = src.getBracket(2800, 120);
  assert.equal(b.alpha, 0.5);
  assert.equal(b.displayTimeMs, 2800);
  assert.equal(b.availableTimeMs, 4600);
  assert.equal(b.isPreviewCoarse, true);

  // Requested time beyond available clamps displayTime cleanly without extrapolating past slot1.
  const clamped = src.getBracket(9000, 1);
  assert.equal(clamped.displayTimeMs, 4600);
  assert.equal(clamped.alpha, 1.0);
  assert.equal(clamped.isPreviewCoarse, false);
});
