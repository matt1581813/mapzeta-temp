import assert from 'node:assert/strict';
import { it } from 'node:test';
import { EnvironmentConfiguration } from '../../../src/shared/environment/EnvironmentConfiguration.js';
import { SCENE_PROTOCOL_VERSION, readSceneCommand } from '../../../src/shared/protocol/SceneProtocol.js';

it('explicit Sun/Moon instances retain native defaults while omitted instances remain absent', () => {
  const empty = EnvironmentConfiguration.normalize({});
  assert.equal(empty.sun, undefined);
  assert.equal(empty.moon, undefined);
  const value = EnvironmentConfiguration.normalize({ sun: {}, moon: {} });
  assert.equal(value.sun!.show, true);
  assert.equal(value.moon!.show, true);
  assert.equal(value.moon!.textureUrl, undefined);
  assert.equal(value.moon!.onlySunLighting, true);
  assert.deepEqual(value.moon!.radii, [1737400, 1737400, 1737400]);
});
it('body layout and effect admission derive once on complete replacement, including explicit hidden instances', () => {
  const owner = new EnvironmentConfiguration();
  assert.equal(owner.bodyLayoutKey, 0);
  assert.equal(owner.effectEnabled, false);
  owner.update({ sun: { show: false } });
  assert.equal(owner.bodyLayoutKey, 1);
  assert.equal(owner.effectEnabled, true);
  owner.update({ sun: {}, moon: { show: false } });
  assert.equal(owner.bodyLayoutKey, 3);
  owner.update({});
  assert.equal(owner.bodyLayoutKey, 0);
  assert.equal(owner.effectEnabled, false);
  assert.equal(owner.getSnapshot().sun, undefined);
});
it('lunar source/radii are captured at their receiving boundary without invoking caller accessors', () => {
  const radii = [2, 3, 4];
  const owner = new EnvironmentConfiguration();
  owner.update({ moon: { radii, textureUrl: './moon.jpg', onlySunLighting: false } });
  const before = owner.getSnapshot();
  radii[0] = 8;
  assert.deepEqual(before.moon!.radii, [2, 3, 4]);
  assert.ok(Object.isFrozen(before.moon!.radii));
  assert.equal(before.moon!.textureUrl, './moon.jpg');
  assert.equal(before.moon!.onlySunLighting, false);
  let calls = 0;
  assert.throws(
    () =>
      owner.update({
        moon: {
          get textureUrl() {
            calls++;
            return './other.jpg';
          },
        },
      }),
    TypeError
  );
  assert.equal(calls, 0);
  assert.equal(owner.getSnapshot(), before);
});
it('invalid celestial configuration fails atomically at ingress', () => {
  const owner = new EnvironmentConfiguration();
  owner.update({ sun: {}, moon: {} });
  const before = owner.getSnapshot();
  const revision = owner.revision;
  for (const value of [
    { sun: { show: 1 } },
    { moon: { show: 1 } },
    { moon: { textureUrl: '' } },
    { moon: { radii: [0, 1, 1] } },
    { moon: { onlySunLighting: 1 } },
    { moon: { future: true } },
    { sun: { arbitraryShader: '' } },
  ]) {
    assert.throws(() => owner.update(value), TypeError);
  }
  assert.equal(owner.getSnapshot(), before);
  assert.equal(owner.revision, revision);
});
it('lunar disk visibility and moonlight remain distinct explicit settings', () => {
  let value = EnvironmentConfiguration.normalize({
    moon: { show: false },
    naturalLighting: { moonEnabled: true },
  });
  assert.equal(value.moon!.show, false);
  assert.equal(value.naturalLighting.moonEnabled, true);
  value = EnvironmentConfiguration.normalize({ moon: {}, naturalLighting: { moonEnabled: false } });
  assert.equal(value.moon!.show, true);
  assert.equal(value.naturalLighting.moonEnabled, false);
});
it('ordinary celestial endpoints require matching Scene30 while Resource protocol remains independent', () => {
  assert.equal(SCENE_PROTOCOL_VERSION, 32);
  const command = {
    version: SCENE_PROTOCOL_VERSION,
    requestId: 1,
    type: 'configureEnvironment',
    configuration: { sun: {} },
  };
  assert.equal(readSceneCommand(command), command);
  assert.throws(() => readSceneCommand({ ...command, version: 19 }), TypeError);
  assert.throws(() => readSceneCommand({ ...command, version: 20 }), TypeError);
  assert.throws(() => readSceneCommand({ ...command, version: 21 }), TypeError);
  assert.throws(() => readSceneCommand({ ...command, version: 22 }), TypeError);
  assert.throws(() => readSceneCommand({ ...command, version: 23 }), TypeError);
  assert.throws(() => readSceneCommand({ ...command, version: 24 }), TypeError);
  assert.throws(() => readSceneCommand({ ...command, version: 25 }), TypeError);
  assert.throws(() => readSceneCommand({ ...command, version: 26 }), TypeError);
  for (const version of [27, 28, 29]) {
    assert.throws(() => readSceneCommand({ ...command, version }), TypeError);
  }
});
