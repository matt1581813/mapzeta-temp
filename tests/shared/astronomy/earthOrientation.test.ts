import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  EarthOrientationParameters,
  EarthOrientationParametersSample,
  Iau2006XysData,
  Iau2006XysSample,
  IcrfFixedTransforms,
  JulianDate,
  Matrix3,
  TimeStandard,
} from '@cesium/core';
import type { AstronomyJsonLoader } from '@cesium/core';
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
/**
 * @private Construct an external EOP input; the production constructor owns all parsing/interpolation.
 */
function _table(rows: number[][]): { columnNames: string[]; samples: number[] } {
  return { columnNames: columns.slice(), samples: rows.flat() };
}
/**
 * @private Controlled external IO completion,without a rendering or numerical substitute.
 */
function _deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let done!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    done = resolve;
  });
  return { promise, resolve: done };
}
/**
 * @private Small external linear dataset; exact expected values do not reproduce the production Lagrange routine.
 */
function _chunk(start = 0, count = 4): { startIndex: number; numberOfSamples: number; samples: number[] } {
  const samples = [];
  for (let index = start; index < start + count; index++) {
    samples.push(index + 1, (index + 1) * 2, (index + 1) * 3);
  }
  return { startIndex: start, numberOfSamples: count, samples };
}
const small = {
  interpolationOrder: 1,
  totalSamples: 4,
  samplesPerXysFile: 4,
  sampleZeroJulianEphemerisDate: 1000,
};

it('EOP captures real input once and reuses caller results after caller mutation', () => {
  const data = _table([
    [60000, 0.1, 0.2, 0.3, 0.4, 0.5, 37],
    [60001, 0.2, 0.3, 0.4, 0.5, 0.6, 37],
  ]);
  const owner = new EarthOrientationParameters({ data, addNewLeapSeconds: false });
  const date = new JulianDate(2460000.5, 37, TimeStandard.TAI);
  const result = new EarthOrientationParametersSample();
  data.samples.fill(NaN);
  data.columnNames.length = 0;
  assert.equal(owner.compute(date, result), result);
  assert.equal(result.xPoleWander, 0.1);
  assert.equal(result.ut1MinusUtc, 0.3);
  assert.equal(owner.hasData, true);
  assert.equal(owner.compute(JulianDate.addDays(date, 3, new JulianDate()), result), result);
  assert.deepEqual(result, new EarthOrientationParametersSample());
});
it('rejected EOP table cannot partially modify the realm leap-second authority', () => {
  const original = JulianDate.leapSeconds.slice();
  try {
    assert.throws(
      () =>
        new EarthOrientationParameters({
          data: _table([
            [90000, 0, 0, 0, 0, 0, 37],
            [90001, 0, 0, 0, 0, 0, 38],
            [90002, NaN, 0, 0, 0, 0, 38],
          ]),
        }),
      /finite numbers/
    );
    assert.deepEqual(JulianDate.leapSeconds, original);
  } finally {
    JulianDate.leapSeconds.splice(0, JulianDate.leapSeconds.length, ...original);
  }
});
it('EOP addNewLeapSeconds false keeps global state and malformed input is rejected at ingestion', () => {
  const original = JulianDate.leapSeconds.slice();
  new EarthOrientationParameters({
    data: _table([
      [90000, 0, 0, 0, 0, 0, 37],
      [90001, 0, 0, 0, 0, 0, 38],
    ]),
    addNewLeapSeconds: false,
  });
  assert.deepEqual(JulianDate.leapSeconds, original);
  assert.throws(
    () => new EarthOrientationParameters({ data: { columnNames: columns, samples: [1] } }),
    /samples length/
  );
  assert.throws(
    () =>
      new EarthOrientationParameters({
        data: _table([
          [60001, 0, 0, 0, 0, 0, 37],
          [60000, 0, 0, 0, 0, 0, 37],
        ]),
      }),
    /ordered/
  );
});
it('concurrent real XYS windows share IO and stable interpolation reuses every result', async () => {
  const gate = _deferred<unknown>();
  let requests = 0;
  const loader: AstronomyJsonLoader = {
    /** External controlled JSON response. */ loadJson() {
      requests++;
      return gate.promise;
    },
  };
  const owner = new Iau2006XysData(small, loader);
  const result = new Iau2006XysSample();
  const first = owner.preload(1000, 0, 1001, 0);
  const second = owner.preload(1000, 0, 1001, 0);
  assert.equal(owner.computeXysRadians(1000, 43200, result), undefined);
  assert.equal(requests, 1);
  gate.resolve(_chunk());
  await Promise.all([first, second]);
  for (let index = 0; index < 32; index++) {
    assert.equal(owner.computeXysRadians(1000, 43200, result), result);
    assert.deepEqual(result, new Iau2006XysSample(1.5, 3, 4.5));
  }
  assert.equal(requests, 1);
  assert.equal(owner.revision, 1);
  owner.destroy();
});
it('wide configured XYS windows acquire every intervening chunk,not just two endpoints', async () => {
  const requests: number[] = [];
  const loader: AstronomyJsonLoader = {
    /** External deterministic per-chunk table response. */ async loadJson(url) {
      const index = Number(/_(\d+)\.json$/.exec(url)![1]);
      requests.push(index);
      return _chunk(index * 2, 2);
    },
  };
  const owner = new Iau2006XysData(
    { ...small, interpolationOrder: 5, totalSamples: 8, samplesPerXysFile: 2 },
    loader
  );
  const result = new Iau2006XysSample();
  assert.equal(owner.computeXysRadians(1002, 43200, result), undefined);
  await owner.preload(1002, 43200, 1002, 43200);
  assert.deepEqual(requests, [0, 1, 2]);
  assert.equal(owner.computeXysRadians(1002, 43200, result), result);
  assert.ok(Math.abs(result.x - 3.5) < 1e-12);
  assert.ok(Math.abs(result.y - 7) < 1e-12);
  assert.ok(Math.abs(result.s - 10.5) < 1e-12);
  owner.destroy();
});
it('failed XYS data stays observable without frame retries until explicit retry', async () => {
  const error = new Error('actual transport failure');
  let requests = 0;
  let fail = true;
  const loader: AstronomyJsonLoader = {
    /** External failed/successful transport,switched only by this test owner. */ async loadJson() {
      requests++;
      if (fail) {
        throw error;
      }
      return _chunk();
    },
  };
  const owner = new Iau2006XysData(small, loader);
  const result = new Iau2006XysSample();
  await assert.rejects(owner.preload(1000, 0, 1001, 0), (value) => value === error);
  assert.equal(owner.error, error);
  for (let index = 0; index < 32; index++) {
    assert.equal(owner.computeXysRadians(1000, 0, result), undefined);
  }
  assert.equal(requests, 1);
  fail = false;
  owner.retryFailed();
  await owner.preload(1000, 0, 1001, 0);
  assert.equal(owner.error, undefined);
  assert.equal(requests, 2);
  assert.equal(owner.computeXysRadians(1000, 0, result), result);
  owner.destroy();
});
it('XYS destruction cancels actual IO and a late native completion cannot publish', async () => {
  const gate = _deferred<unknown>();
  let signal: AbortSignal | undefined;
  const loader: AstronomyJsonLoader = {
    /** Deliberately late external transport; production owner must reject its stale result. */ loadJson(
      _url,
      actualSignal
    ) {
      signal = actualSignal;
      return gate.promise;
    },
  };
  const owner = new Iau2006XysData(small, loader);
  const pending = owner.preload(1000, 0, 1001, 0);
  owner.destroy();
  owner.destroy();
  assert.equal(signal!.aborted, true);
  gate.resolve(_chunk());
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(owner.revision, 0);
  assert.equal(owner.error, undefined);
  assert.throws(() => owner.computeXysRadians(1000, 0), /retired/);
});
it('invalid external XYS extents and values never publish a partly accepted chunk', async () => {
  for (const data of [
    { ..._chunk(), startIndex: 2 },
    { ..._chunk(), samples: [1, 2] },
    { ..._chunk(), samples: [NaN, ..._chunk().samples.slice(1)] },
  ]) {
    const owner = new Iau2006XysData(small, {
      /** Return actual malformed external data. */ async loadJson() {
        return data;
      },
    });
    await assert.rejects(owner.preload(1000, 0, 1001, 0));
    assert.equal(owner.revision, 0);
    assert.equal(owner.computeXysRadians(1000, 0), undefined);
    owner.destroy();
  }
});
it('the original last XYS chunk has 426 samples and supports the original coverage boundary', async () => {
  const owner = new Iau2006XysData({}, fixtureJsonLoader);
  const date = JulianDate.addDays(new JulianDate(2442396.5, 0, TimeStandard.TAI), 27425, new JulianDate());
  await owner.preload(date.dayNumber, date.secondsOfDay, date.dayNumber, date.secondsOfDay);
  const result = owner.computeXysRadians(date.dayNumber, date.secondsOfDay)!;
  assert.ok(Math.abs(result.x - 0.004890991351657461) < 1e-18);
  assert.ok(Math.abs(result.y - -0.00005306401912048959) < 1e-18);
  assert.equal(owner.computeXysRadians(date.dayNumber + 1, date.secondsOfDay), undefined);
  owner.destroy();
});
it('ICRF retains the exact supplied Matrix3 and inverse result with explicit unavailable data', async () => {
  const xys = new Iau2006XysData({}, fixtureJsonLoader);
  const owner = new IcrfFixedTransforms({ iau2006XysData: xys });
  const date = JulianDate.fromIso8601('2011-07-01T12:00:00Z');
  const result = new Matrix3();
  const inverse = new Matrix3();
  assert.equal(owner.computeIcrfToFixedMatrix(date, result), undefined);
  await owner.preloadIcrfFixed({ start: date, stop: date });
  assert.equal(owner.computeIcrfToFixedMatrix(date, result), result);
  assert.equal(owner.computeFixedToIcrfMatrix(date, inverse), inverse);
  assert.ok(Matrix3.equalsEpsilon(Matrix3.transpose(result, new Matrix3()), inverse, 1e-14));
  for (let index = 0; index < 32; index++) {
    assert.equal(owner.computeFrameIcrfToFixedMatrix(date, result), result);
  }
  xys.destroy();
});
it('awaited XYS preload covers the actual interpolation window at a real chunk boundary', async () => {
  const owner = new Iau2006XysData({}, fixtureJsonLoader);
  const date = JulianDate.addDays(new JulianDate(2442396.5, 0, TimeStandard.TAI), 995, new JulianDate());
  try {
    await owner.preload(date.dayNumber, date.secondsOfDay, date.dayNumber, date.secondsOfDay);
    assert.notEqual(
      owner.computeXysRadians(date.dayNumber, date.secondsOfDay, new Iau2006XysSample()),
      undefined
    );
    assert.equal(owner.revision, 2);
  } finally {
    owner.destroy();
  }
});
