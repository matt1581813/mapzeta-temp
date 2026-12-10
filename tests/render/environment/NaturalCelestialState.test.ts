import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it, mock } from 'node:test';
import { Cartesian3, JulianDate, Matrix3 } from '@cesium/core';
import { computeTemeToPseudoFixedMatrix } from '@cesium/core';
import { Simon1994PlanetaryPositions as PlanetaryPositions } from '@cesium/core';
import { IauOrientationAxes } from '@cesium/core';
import { NaturalCelestialState } from '../../../src/render/features/environment/celestial/NaturalCelestialState.js';

it('retains all frozen upstream TEME values including the actual leap second', () => {
  const fixture = JSON.parse(readFileSync('tests/fixtures/astronomy/teme.json', 'utf8')) as {
    samples: { utc: string; matrix: number[] }[];
  };
  assert.equal(fixture.samples.length, 6);
  const result = new Matrix3();
  for (const sample of fixture.samples) {
    assert.equal(computeTemeToPseudoFixedMatrix(JulianDate.fromIso8601(sample.utc), result), result);
    for (let index = 0; index < 9; index++) {
      assert.equal(result[index], sample.matrix[index]);
    }
  }
});
it('retains original caller-owned Sun/Moon output objects', () => {
  const time = JulianDate.fromIso8601('2026-10-29T00:00:00Z');
  const sun = new Cartesian3();
  const moon = new Cartesian3();
  assert.equal(PlanetaryPositions.computeSunPositionInEarthInertialFrame(time, sun), sun);
  assert.equal(PlanetaryPositions.computeMoonPositionInEarthInertialFrame(time, moon), moon);
  assert.ok(Cartesian3.magnitude(sun) > 1.4e11 && Cartesian3.magnitude(sun) < 1.6e11);
  assert.ok(Cartesian3.magnitude(moon) > 3e8 && Cartesian3.magnitude(moon) < 4.1e8);
});
it('stable Scene time retains vectors and performs no repeated ephemeris evaluation across240frames', () => {
  const time = JulianDate.fromIso8601('2026-10-29T00:00:00Z');
  const state = new NaturalCelestialState();
  const sun = mock.method(PlanetaryPositions, 'computeSunPositionInEarthInertialFrame');
  const moon = mock.method(PlanetaryPositions, 'computeMoonPositionInEarthInertialFrame');
  try {
    assert.equal(state.update(time), true);
    const position = state.sunPositionWC;
    const direction = state.sunDirectionWC;
    for (let index = 0; index < 240; index++) {
      assert.equal(state.update(time), false);
    }
    assert.equal(state.sunPositionWC, position);
    assert.equal(state.sunDirectionWC, direction);
    assert.equal(state.revision, 1);
    assert.equal(sun.mock.callCount(), 1);
    assert.equal(moon.mock.callCount(), 1);
  } finally {
    sun.mock.restore();
    moon.mock.restore();
  }
});
it('a changed precision provider at frozen time rotates physical sources without recomputing inertial ephemeris', () => {
  const time = JulianDate.fromIso8601('2026-10-29T00:00:00Z');
  let angle = 0;
  const state = new NaturalCelestialState((_time, result) => Matrix3.fromRotationZ(angle, result));
  const sun = mock.method(PlanetaryPositions, 'computeSunPositionInEarthInertialFrame');
  try {
    state.update(time);
    const previous = Cartesian3.clone(state.sunPositionWC);
    angle = 0.1;
    assert.equal(state.update(time), true);
    assert.equal(state.revision, 2);
    assert.equal(sun.mock.callCount(), 1);
    assert.equal(Cartesian3.equals(previous, state.sunPositionWC), false);
    assert.ok(Math.abs(Cartesian3.magnitude(state.sunDirectionWC) - 1) < 1e-15);
  } finally {
    sun.mock.restore();
  }
});
it('Scene time mutation causes a real celestial revision while retaining output storage', () => {
  const time = JulianDate.fromIso8601('2026-10-29T00:00:00Z');
  const state = new NaturalCelestialState();
  state.update(time);
  const position = state.moonPositionWC;
  const previous = Cartesian3.clone(position);
  JulianDate.addSeconds(time, 3600, time);
  assert.equal(state.update(time), true);
  assert.equal(state.moonPositionWC, position);
  assert.equal(Cartesian3.equals(previous, position), false);
  assert.equal(state.revision, 2);
});
it('lunar orientation remains lazy and stable within the actual celestial revision', () => {
  const state = new NaturalCelestialState();
  const time = JulianDate.fromIso8601('2026-10-29T00:00:00Z');
  const evaluate = mock.method(IauOrientationAxes.prototype, 'evaluate');
  try {
    assert.throws(() => state.moonFixedToWorld, /Update celestial/);
    state.update(time);
    assert.equal(evaluate.mock.callCount(), 0);
    const first = state.moonFixedToWorld;
    assert.equal(state.moonFixedToWorld, first);
    assert.equal(evaluate.mock.callCount(), 1);
    JulianDate.addSeconds(time, 100, time);
    state.update(time);
    assert.equal(evaluate.mock.callCount(), 1);
    assert.equal(state.moonFixedToWorld, first);
    assert.equal(evaluate.mock.callCount(), 2);
  } finally {
    evaluate.mock.restore();
  }
});
