import assert from 'node:assert/strict';
import { it } from 'node:test';
import type {
  CelestialHaloConfiguration,
  CelestialHaloOptions,
  EnvironmentOptions,
} from '../../../src/index.js';
import { EnvironmentConfiguration } from '../../../src/shared/environment/EnvironmentConfiguration.js';

it('omitted multipliers resolve to frozen unit defaults and explicit units retain the revision', () => {
  const configuration = new EnvironmentConfiguration();
  configuration.update({ sun: {}, moon: {} });
  const before = configuration.getSnapshot();
  const defaults: CelestialHaloConfiguration = { scale: 1, intensity: 1 };
  for (const body of [before.sun!, before.moon!]) {
    assert.equal(body.scale, 1);
    assert.deepEqual(body.halo, defaults);
    assert.ok(Object.isFrozen(body));
    assert.ok(Object.isFrozen(body.halo));
  }
  const explicit: EnvironmentOptions = {
    sun: { scale: 1, halo: { scale: 1 } },
    moon: { scale: 1, halo: { intensity: 1 } },
  };
  assert.equal(configuration.update(explicit), false);
  assert.equal(configuration.getSnapshot(), before);
});

it('inclusive endpoints are detached and visual edits retain the native layout and physical medium key', () => {
  const configuration = new EnvironmentConfiguration();
  const base = { atmosphere: { enabled: true }, sun: {}, moon: {}, sunBloom: true };
  configuration.update(base);
  const layout = configuration.bodyLayoutKey;
  const medium = configuration.getResolved().mediumKey;
  const preExposure = configuration.surfacePreExposure;
  const sunHalo = { scale: 0.1, intensity: 0 } satisfies CelestialHaloOptions;
  const moonHalo = { scale: 8, intensity: 8 } satisfies CelestialHaloOptions;
  assert.equal(
    configuration.update({
      ...base,
      sun: { scale: 0.1, halo: sunHalo },
      moon: { scale: 16, halo: moonHalo },
    }),
    true
  );
  sunHalo.scale = 2;
  moonHalo.intensity = 1;
  const { sun, moon } = configuration.getSnapshot();
  assert.equal(sun!.scale, 0.1);
  assert.deepEqual(sun!.halo, { scale: 0.1, intensity: 0 });
  assert.equal(moon!.scale, 16);
  assert.deepEqual(moon!.halo, { scale: 8, intensity: 8 });
  assert.equal(configuration.bodyLayoutKey, layout);
  assert.equal(configuration.getResolved().mediumKey, medium);
  assert.equal(configuration.surfacePreExposure, preExposure);
  assert.equal(configuration.bloomEnabled, true); // Keep the prepared chain available after gain zero.
});

for (const name of ['sun', 'moon']) {
  it(`rejects invalid ${name} multipliers and halo records atomically`, () => {
    const configuration = new EnvironmentConfiguration();
    configuration.update({ sun: { scale: 2 }, moon: { halo: { intensity: 0 } } });
    const before = configuration.getSnapshot();
    const revision = configuration.revision;
    const invalidNumbers = [-0, NaN, Infinity, -Infinity, -1, '1', null, true];
    const invalid = [
      ...[...invalidNumbers, 0, 0.09, 16.01].map((scale) => ({ scale })),
      ...[...invalidNumbers, 0, 0.09, 8.01].map((scale) => ({ halo: { scale } })),
      ...[...invalidNumbers, 8.01].map((intensity) => ({ halo: { intensity } })),
      ...[null, [], 1, { radius: 2 }, { [Symbol('extra')]: 2 }].map((halo) => ({ halo })),
    ];
    for (const body of invalid) {
      assert.throws(() => configuration.update({ [name]: body }), TypeError);
      assert.equal(configuration.getSnapshot(), before);
      assert.equal(configuration.revision, revision);
    }
  });

  it(`captures ${name} and its halo without invoking any getters`, () => {
    const configuration = new EnvironmentConfiguration();
    let calls = 0;
    const getter = () => {
      calls++;
      return 1;
    };
    const accessor = (key: string) => Object.defineProperty({}, key, { enumerable: true, get: getter });
    const before = configuration.getSnapshot();
    for (const body of [
      accessor('scale'),
      accessor('halo'),
      { halo: accessor('scale') },
      { halo: accessor('intensity') },
      { halo: Object.create(accessor('scale')) as object },
    ]) {
      assert.throws(() => configuration.update({ [name]: body }), TypeError);
    }
    assert.equal(calls, 0);
    assert.equal(configuration.getSnapshot(), before);
    assert.equal(configuration.revision, 0);
  });
}
