import assert from 'node:assert/strict';
import { it } from 'node:test';
import { EnvironmentConfiguration } from '../../../src/shared/environment/EnvironmentConfiguration.js';

it('native solar bloom defaults true without implicitly requesting a Sun instance', () => {
  const configuration = new EnvironmentConfiguration();
  const snapshot = configuration.getSnapshot() as unknown as { sunBloom: boolean; sun: unknown };
  assert.equal(snapshot.sunBloom, true);
  assert.equal(snapshot.sun, undefined);
  assert.equal(configuration.effectEnabled, false);
});
it('explicit solar bloom flag survives actual complete replacement and clone-safe snapshot capture', () => {
  const configuration = new EnvironmentConfiguration();
  configuration.update({ sun: {}, sunBloom: false });
  assert.equal((configuration.getSnapshot() as unknown as { sunBloom: boolean }).sunBloom, false);
  assert.equal(configuration.effectEnabled, true);
  configuration.update({ sun: {} });
  assert.equal((configuration.getSnapshot() as unknown as { sunBloom: boolean }).sunBloom, true);
});
it('solar bloom capture rejects nonboolean/executable input without invoking getters or publishing partial state', () => {
  const configuration = new EnvironmentConfiguration();
  const previous = configuration.getSnapshot();
  for (const value of [1, null, 'true', () => true]) {
    assert.throws(() => configuration.update({ sunBloom: value }), /boolean/);
  }
  let reads = 0;
  assert.throws(
    () =>
      configuration.update({
        get sunBloom() {
          reads++;
          return true;
        },
      }),
    /accessor|data/i
  );
  assert.equal(reads, 0);
  assert.equal(configuration.getSnapshot(), previous);
});
