import assert from 'node:assert/strict';
import { it } from 'node:test';
import './CelestialHaloConfiguration.test.js';
import {
  EnvironmentConfiguration,
  readEnvironmentSnapshot,
} from '../../../src/shared/environment/EnvironmentConfiguration.js';
import {
  readSceneCommand,
  readSceneReply,
  SCENE_PROTOCOL_VERSION,
} from '../../../src/shared/protocol/SceneProtocol.js';

it('environment starts opt-in and preserves explicit zero lux independently of intensity', () => {
  const owner = new EnvironmentConfiguration();
  assert.equal(owner.getSnapshot().atmosphere.enabled, false);
  owner.update({
    atmosphere: { enabled: true },
    light: { kind: 'directional', direction: [-1, -0, 0], intensity: 2, illuminanceLux: 0 },
  });
  assert.equal(owner.getSnapshot().light.illuminanceLux, 0);
  assert.equal(owner.getSnapshot().light.intensity, 2);
  assert.ok(Object.is(owner.getSnapshot().light.direction![1], -0));
  owner.update({
    atmosphere: { enabled: true },
    light: { kind: 'directional', direction: [-1, 0, 0], intensity: 2, illuminanceLux: undefined },
  });
  assert.equal(owner.getSnapshot().light.illuminanceLux, undefined);
});
it('environment replacement captures caller values and publishes physics/exposure atomically', () => {
  const owner = new EnvironmentConfiguration();
  const direction: [number, number, number] = [-1, 0, 0];
  const color: [number, number, number] = [1, 0.5, 0.25];
  owner.update({
    atmosphere: { enabled: true },
    light: { kind: 'directional', direction, color },
    naturalLighting: { exposureEV100: 12 },
  });
  const snapshot = owner.getSnapshot();
  const resolved = owner.getResolved();
  const exposure = owner.exposureMultiplier;
  direction[0] = 0;
  color[0] = 0;
  assert.deepEqual(snapshot.light.direction, [-1, 0, 0]);
  assert.deepEqual(snapshot.light.color, [1, 0.5, 0.25]);
  assert.ok(Object.isFrozen(snapshot.light.color));
  assert.throws(() => owner.update({ light: { kind: 'directional', direction: [0, 0, 0] } }), TypeError);
  assert.equal(owner.getSnapshot(), snapshot);
  assert.equal(owner.getResolved(), resolved);
  assert.equal(owner.exposureMultiplier, exposure);
  assert.equal(owner.revision, 1);
});
it('equivalent environment replacement retains prepared dependency identities; omitted fields restore defaults', () => {
  const owner = new EnvironmentConfiguration();
  const configuration = {
    atmosphere: { enabled: true },
    naturalLighting: { exposureEV100: 12 },
    light: { kind: 'sun' as const, illuminanceLux: 0 },
    sky: false,
  };
  assert.equal(owner.update(configuration), true);
  const snapshot = owner.getSnapshot();
  const resolved = owner.getResolved();
  assert.equal(owner.update(structuredClone(configuration)), false);
  assert.equal(owner.getSnapshot(), snapshot);
  assert.equal(owner.getResolved(), resolved);
  owner.update({});
  assert.equal(owner.getSnapshot().atmosphere.enabled, false);
  assert.equal(owner.getSnapshot().naturalLighting.exposureEV100, 13.8);
  assert.equal(owner.getSnapshot().sky, true);
  assert.equal(owner.getSnapshot().light.intensity, 2);
  assert.equal(owner.getSnapshot().light.illuminanceLux, undefined);
  assert.equal(owner.revision, 2);
});
it('environment does not execute getters at any new light/configuration boundary', () => {
  const owner = new EnvironmentConfiguration();
  const original = owner.getSnapshot();
  let calls = 0;
  for (const invalid of [
    {
      get light() {
        calls++;
        return {};
      },
    },
    {
      light: {
        get color() {
          calls++;
          return [1, 1, 1];
        },
      },
    },
    {
      light: {
        kind: 'directional',
        direction: [-1, 0, 0],
        color: Object.defineProperty([1, 1, 1], 0, {
          get() {
            calls++;
            return 1;
          },
        }),
      },
    },
  ]) {
    assert.throws(() => owner.update(invalid), TypeError);
  }
  assert.equal(calls, 0);
  assert.equal(owner.getSnapshot(), original);
  assert.equal(owner.revision, 0);
});
it('environment rejects unsupported source semantics and unrepresentable physical light before publication', () => {
  for (const value of [
    { sky: 1 },
    { future: true },
    { light: { kind: 'point' } },
    { light: { kind: 'sun', direction: [1, 0, 0] } },
    { light: { kind: 'directional' } },
    { light: { color: [-1, 1, 1] } },
    { light: { intensity: 1e38 } },
    { light: { illuminanceLux: 1e30, color: [1e30, 1, 1] } },
    { light: { illuminanceLux: Infinity } },
    { light: { kind: 'directional', direction: [NaN, 0, 0] } },
  ]) {
    assert.throws(() => EnvironmentConfiguration.normalize(value), TypeError);
  }
});
it('environment ingress and publication retain the distinct owner-scoped error protocol', () => {
  const configuration = EnvironmentConfiguration.normalize({ atmosphere: { enabled: true } });
  const command = {
    version: SCENE_PROTOCOL_VERSION,
    requestId: 4,
    type: 'configureEnvironment',
    configuration,
  };
  assert.equal(readSceneCommand(command), command);
  assert.throws(() => readSceneCommand({ ...command, version: 14 }), TypeError);
  const environment = {
    revision: 2,
    requested: configuration,
    status: 'failed',
    error: 'native preparation failed',
    mediumGeneration: 1,
    activeRevision: 1,
  };
  const reply = readSceneReply({ type: 'environmentState', environment });
  assert.equal(reply.type, 'environmentState');
  if (reply.type === 'environmentState') {
    assert.equal(reply.environment.status, 'failed');
    assert.equal(reply.environment.activeRevision, 1);
    assert.notEqual(reply.environment.requested, configuration);
  }
  assert.throws(
    () => readSceneReply({ type: 'environmentError', requestId: 1, message: 'native preparation failed' }),
    TypeError
  );
  for (const invalid of [
    { ...environment, revision: -1 },
    { ...environment, status: 'rendered' },
    { ...environment, activeRevision: NaN },
    { ...environment, error: 1 },
    { ...environment, unexpected: true },
  ]) {
    assert.throws(() => readEnvironmentSnapshot(invalid), TypeError);
  }
});
