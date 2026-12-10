import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  EarthOrientationParameters,
  EarthOrientationParametersSample,
  Iau2006XysData,
  JulianDate,
  TimeStandard,
} from '@cesium/core';
import { fixtureJsonLoader } from '../../fixtures/earthOrientation/fixtureJsonLoader.js';

const columns = [
  'modifiedJulianDateUtc',
  'xPoleWanderRadians',
  'yPoleWanderRadians',
  'ut1MinusUtcSeconds',
  'xCelestialPoleOffsetRadians',
  'yCelestialPoleOffsetRadians',
  'taiMinusUtcSeconds',
];
const start = new JulianDate(2460000.5, 37, TimeStandard.TAI);
const end = JulianDate.addDays(start, 1, new JulianDate());
/**
 * @private Real finite two-row EOP table used by production parsing and coverage classification.
 */
function _eop(): EarthOrientationParameters {
  return new EarthOrientationParameters({
    data: {
      columnNames: columns,
      samples: [60000, 0.1, 0.2, 0.3, 0.4, 0.5, 37, 60001, 0.2, 0.3, 0.4, 0.5, 0.6, 37],
    },
    addNewLeapSeconds: false,
  });
}
it('EOP reports actual observed coverage separately from its original numerical fallback', () => {
  const owner = _eop();
  assert.equal(owner.coverageAt(JulianDate.addDays(start, -1, new JulianDate())), 'before');
  assert.equal(owner.coverageAt(start), 'inside');
  assert.equal(owner.coverageAt(end), 'inside');
  assert.equal(owner.coverageAt(JulianDate.addSeconds(end, 1, new JulianDate())), 'after');
  assert.equal(new EarthOrientationParameters().coverageAt(start), 'none');
});
it('repeated queries at the exact final EOP observation retain that observation', () => {
  const owner = _eop();
  const result = new EarthOrientationParametersSample();
  for (let index = 0; index < 8; index++) {
    assert.equal(owner.compute(end, result), result);
    assert.equal(result.xPoleWander, 0.2);
    assert.equal(result.ut1MinusUtc, 0.4);
  }
  owner.compute(JulianDate.addSeconds(end, 1, new JulianDate()), result);
  assert.equal(result.xPoleWander, 0);
  owner.compute(end, result);
  assert.equal(result.xPoleWander, 0.2);
});
it('XYS coverage is finite TT coverage and never starts a request', () => {
  let requests = 0;
  const owner = new Iau2006XysData(
    {},
    {
      /** External transport must not be invoked for a pure mathematical range query. */ async loadJson() {
        requests++;
        throw new Error('unexpected range IO');
      },
    }
  );
  assert.equal(owner.containsDate(2442396, 43199), false);
  assert.equal(owner.containsDate(2442396, 43200), true);
  assert.equal(owner.containsDate(2442396 + 27426, 43199), true);
  assert.equal(owner.containsDate(2442396 + 27426, 43200), false);
  assert.equal(requests, 0);
  owner.destroy();
});
it('native URL-encoded XYS template tokens resolve the actual chunk index once admitted', async () => {
  const url = new URL('https://assets.example/IAU2006_XYS_{0}.json').href;
  const owner = new Iau2006XysData({ xysFileUrlTemplate: url }, fixtureJsonLoader);
  try {
    await owner.preload(2442399, 777.77, 2442399, 777.77);
    assert.equal(owner.computeXysRadians(2442399, 777.77)!.x, -0.0024019733101066816);
  } finally {
    owner.destroy();
  }
});
