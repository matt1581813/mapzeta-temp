import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { readFile } from 'node:fs/promises';
import { Iau2006XysData, JulianDate, Matrix3, Quaternion } from '@cesium/core';
import type { AstronomyJsonLoader } from '@cesium/core';
import { SceneEarthOrientation } from '../../../src/render/scene/SceneEarthOrientation.js';
import { readEarthOrientationConfiguration } from '../../../src/shared/astronomy/EarthOrientationConfiguration.js';
import { NaturalCelestialState } from '../../../src/render/features/environment/celestial/NaturalCelestialState.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import { fixtureJsonLoader, pollToPromise } from '../../fixtures/earthOrientation/fixtureJsonLoader.js';

const time = JulianDate.fromIso8601('2011-07-03T12:00:00Z');
const configuration = {
  mode: 'icrf' as const,
  eopUrl: 'EOP-2011-July.json',
  xysFileUrlTemplate: 'IAU2006_XYS_{0}.json',
  addNewLeapSeconds: false,
};
/**
 * @private Controlled real external completion,used only at the IO boundary.
 */
function _deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let done!: (value: T) => void;
  return {
    promise: new Promise<T>((resolve) => {
      done = resolve;
    }),
    resolve: (value) => done(value),
  };
}
/**
 * @private Await actual file IO while advancing the real numerical Scene owner,without a fake calculation or an application frame driver.
 */
async function _ready(owner: SceneEarthOrientation, date = time): Promise<void> {
  await pollToPromise(() => {
    owner.updateFrame(date);
    return owner.snapshot().status === 'ready';
  });
}

it('configuration admission captures closed data and requires an actual deployed XYS address', () => {
  assert.equal(readEarthOrientationConfiguration({}).mode, 'approximate');
  assert.throws(() => readEarthOrientationConfiguration({ mode: 'icrf' }), /XYS|xys/);
  assert.equal(
    readEarthOrientationConfiguration({ mode: 'icrf' }, 'https://assets/IAU2006_XYS_{0}.json')
      .xysFileUrlTemplate,
    'https://assets/IAU2006_XYS_{0}.json'
  );
  assert.throws(() => readEarthOrientationConfiguration({ mode: 'other' }));
  assert.throws(() => readEarthOrientationConfiguration({ mode: 'approximate', eopUrl: 'unused' }));
  assert.throws(() =>
    readEarthOrientationConfiguration({ mode: 'icrf', xysFileUrlTemplate: 'ok', extra: 1 })
  );
  for (const input of [
    { mode: null },
    { addNewLeapSeconds: null },
    { mode: 'icrf', xysFileUrlTemplate: null },
  ]) {
    assert.throws(() => readEarthOrientationConfiguration(input));
  }
});
it('default approximation starts no IO and stable dates produce no new state publications', () => {
  let requests = 0;
  let notifications = 0;
  const owner = new SceneEarthOrientation(
    {
      /** Actual missing dependency must remain unused in the default mode. */ async loadJson() {
        requests++;
        throw new Error('default IO');
      },
    },
    () => {
      notifications++;
    }
  );
  const result = new Matrix3();
  owner.updateFrame(time);
  const count = notifications;
  for (let index = 0; index < 64; index++) {
    assert.equal(owner.computeForFrame(time, result), result);
  }
  assert.equal(requests, 0);
  assert.equal(notifications, count);
  assert.equal(owner.snapshot().quality, 'approximate');
  owner.destroy();
});
it('actual EOP and XYS adopt one original ICRF transform and preserve result identity', async () => {
  const rows = JSON.parse(
    await readFile(
      'artifacts/migration/earthOrientation/reference/fixtures/IcrfToFixedStkComponentsRotationData.json',
      'utf8'
    )
  ) as { date: string; icrfToFixedQuaternion: Quaternion }[];
  const row = rows[10]!;
  const date = JulianDate.fromIso8601(row.date);
  const owner = new SceneEarthOrientation(fixtureJsonLoader);
  const result = new Matrix3();
  try {
    owner.configure(configuration, date);
    assert.equal(owner.snapshot().status, 'preparing');
    await _ready(owner, date);
    assert.equal(owner.computeForFrame(date, result), result);
    assert.equal(owner.snapshot().quality, 'observed-eop');
    assert.equal(owner.snapshot().referenceFrame, 'icrf-fixed');
    assert.ok(
      Matrix3.equalsEpsilon(
        result,
        Matrix3.fromQuaternion(Quaternion.conjugate(row.icrfToFixedQuaternion, new Quaternion())),
        1e-14
      )
    );
  } finally {
    owner.destroy();
  }
});
it('zero EOP and dates outside real EOP coverage retain distinct honest precision labels', async () => {
  const owner = new SceneEarthOrientation(fixtureJsonLoader);
  try {
    owner.configure({ mode: 'icrf', xysFileUrlTemplate: configuration.xysFileUrlTemplate }, time);
    await _ready(owner);
    assert.equal(owner.snapshot().quality, 'zero-eop');
    assert.equal(owner.snapshot().eopCoverage, 'none');
    owner.configure(configuration, time);
    await _ready(owner);
    owner.updateFrame(JulianDate.fromIso8601('2011-12-01T00:00:00Z'));
    assert.equal(owner.snapshot().quality, 'eop-out-of-range');
    assert.equal(owner.snapshot().eopCoverage, 'after');
    assert.equal(owner.snapshot().referenceFrame, 'icrf-fixed');
  } finally {
    owner.destroy();
  }
});
it('XYS out-of-range Scene dates never create a per-frame load/retry loop', async () => {
  let requests = 0;
  const loader: AstronomyJsonLoader = {
    /** Actual fixture loading,with an independent count of native requests. */ loadJson(url) {
      requests++;
      return fixtureJsonLoader.loadJson(url);
    },
  };
  const owner = new SceneEarthOrientation(loader);
  const outside = JulianDate.fromIso8601('1900-01-01T00:00:00Z');
  try {
    owner.configure({ mode: 'icrf', xysFileUrlTemplate: configuration.xysFileUrlTemplate }, outside);
    for (let index = 0; index < 64; index++) {
      owner.updateFrame(outside);
    }
    assert.equal(requests, 0);
    assert.equal(owner.snapshot().status, 'unavailable');
    assert.equal(owner.snapshot().quality, 'xys-out-of-range');
    await _ready(owner, time);
    assert.equal(requests, 1);
  } finally {
    owner.destroy();
  }
});
it('new failed data retains the actual previous active provider and explicit retry is bounded', async () => {
  let failures = 0;
  const owner = new SceneEarthOrientation({
    /** Real good fixture data and one explicit transport failure source. */ async loadJson(url) {
      if (url === 'failed.json') {
        failures++;
        throw new Error('actual EOP failure');
      }
      return fixtureJsonLoader.loadJson(url);
    },
  });
  const result = new Matrix3();
  try {
    owner.configure(configuration, time);
    await _ready(owner);
    const a = Matrix3.clone(owner.computeForFrame(time, result));
    const active = owner.snapshot().activeRevision;
    owner.configure({ ...configuration, eopUrl: 'failed.json' }, time);
    await pollToPromise(() => owner.snapshot().status === 'failed');
    for (let index = 0; index < 32; index++) {
      owner.updateFrame(time);
    }
    assert.equal(failures, 1);
    assert.equal(owner.snapshot().activeRevision, active);
    assert.ok(Matrix3.equals(a, owner.computeForFrame(time, result)));
    owner.configure(configuration, time);
    await _ready(owner);
    assert.equal(owner.snapshot().error, undefined);
  } finally {
    owner.destroy();
  }
});
it('replacement and destruction cancel owned native requests and ignore late data', async () => {
  const gate = _deferred<unknown>();
  let signal: AbortSignal | undefined;
  const owner = new SceneEarthOrientation({
    /** Deliberately late external transport,exercising the real replacement boundary. */ loadJson(
      url,
      actualSignal
    ) {
      if (url === 'late.json') {
        signal = actualSignal;
        return gate.promise;
      }
      return fixtureJsonLoader.loadJson(url);
    },
  });
  owner.configure({ ...configuration, eopUrl: 'late.json' }, time);
  owner.configure({}, time);
  assert.equal(signal!.aborted, true);
  const data = await fixtureJsonLoader.loadJson('EOP-2011-July.json');
  gate.resolve(data);
  await Promise.resolve();
  await Promise.resolve();
  owner.updateFrame(time);
  assert.equal(owner.snapshot().quality, 'approximate');
  assert.equal(owner.snapshot().requested.mode, 'approximate');
  owner.destroy();
});
it('real data arrival at frozen Scene time updates celestial world positions once', async () => {
  const gate = _deferred<unknown>();
  const owner = new SceneEarthOrientation({
    /** Delay only EOP IO; XYS and all mathematics stay production implementations. */ loadJson(url) {
      return url === 'held.json' ? gate.promise : fixtureJsonLoader.loadJson(url);
    },
  });
  const celestial = new NaturalCelestialState(owner.computeForFrame.bind(owner));
  try {
    owner.configure({ ...configuration, eopUrl: 'held.json' }, time);
    celestial.update(time);
    const initial = celestial.revision;
    const sun = celestial.sunPositionWC.clone();
    gate.resolve(await fixtureJsonLoader.loadJson('EOP-2011-July.json'));
    await _ready(owner);
    assert.equal(celestial.update(time), true);
    assert.equal(celestial.revision, initial + 1);
    assert.equal(celestial.sunPositionWC.equals(sun), false);
    for (let index = 0; index < 32; index++) {
      assert.equal(celestial.update(time), false);
    }
  } finally {
    owner.destroy();
  }
});
it('waiting on EOP does not recreate loaded XYS preload Promises as Scene time advances', async () => {
  const gate = _deferred<unknown>();
  const preload = mock.method(Iau2006XysData.prototype, 'preload');
  let loaded = 0;
  const owner = new SceneEarthOrientation({
    /** Delay only the EOP response; actual XYS JSON and production preload remain unchanged. */ async loadJson(
      url
    ) {
      if (url === 'held.json') {
        return gate.promise;
      }
      const data = await fixtureJsonLoader.loadJson(url);
      loaded++;
      return data;
    },
  });
  const date = JulianDate.clone(time);
  try {
    owner.configure({ ...configuration, eopUrl: 'held.json' }, date);
    await pollToPromise(() => loaded > 0);
    await Promise.resolve();
    for (let index = 0; index < 16; index++) {
      JulianDate.addSeconds(date, 1, date);
      owner.updateFrame(date);
      await Promise.resolve();
    }
    assert.equal(preload.mock.callCount(), 1);
  } finally {
    owner.destroy();
    preload.mock.restore();
    gate.resolve({});
  }
});
it('an explicit paused Scene Clock change publishes coverage for that actual date', async () => {
  const scene = new Scene([0, 0, 0, 1], { currentTime: time, shouldAnimate: false });
  const owner = new SceneEarthOrientation(fixtureJsonLoader);
  try {
    scene.setEarthOrientation(owner);
    owner.configure(configuration, scene.clock.currentTime);
    await _ready(owner);
    scene.configureClock({ currentTime: JulianDate.fromIso8601('1900-01-01T00:00:00Z') });
    assert.equal(owner.snapshot().quality, 'xys-out-of-range');
    assert.equal(owner.snapshot().referenceFrame, 'teme-pseudo-fixed');
  } finally {
    scene.setEarthOrientation(undefined);
    owner.destroy();
  }
});
