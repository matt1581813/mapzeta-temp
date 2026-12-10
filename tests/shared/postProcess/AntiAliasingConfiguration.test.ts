import test from 'node:test';
import assert from 'node:assert/strict';
import { AntiAliasingConfiguration } from '../../../src/shared/postProcess/AntiAliasingConfiguration.js';

/** Original configuration spec1:default Off,immutable admitted snapshots and exact no-op equality. */
test('original AA defaults Off and retains admitted immutable snapshots', () => {
  const owner = new AntiAliasingConfiguration();
  assert.equal(owner.getSnapshot().mode, 'off');
  assert.equal(Object.isFrozen(owner.getSnapshot()), true);
  const next = AntiAliasingConfiguration.normalize({ mode: 'taa' }, owner.getSnapshot());
  owner.adopt(next);
  assert.equal(owner.getSnapshot(), next);
  assert.equal(AntiAliasingConfiguration.equals(next, AntiAliasingConfiguration.normalize(next)), true);
  assert.equal(owner.adopt(AntiAliasingConfiguration.normalize(next)), false);
});
/** Original configuration spec2:unsupported modes,fields and scalars fail at the external boundary. */
test('original AA rejects unavailable modes and invalid fields/scalars', () => {
  for (const bad of [
    { mode: 'tsr' },
    { mode: 'fxaa' },
    { mode: 'TAA' },
    { extra: 1 },
    { currentFrameWeight: 0 },
    { currentFrameWeight: NaN },
    { historyClampGamma: Infinity },
    { depthRelativeTolerance: 0.2 },
    { depthAbsoluteTolerance: -1 },
  ]) {
    assert.throws(() => AntiAliasingConfiguration.normalize(bad));
  }
});
/** External descriptors must not execute getters or silently admit explicit undefined;failed edits preserve owned values. */
test('AA ingress owns patches and rejects executable external data without mutation', () => {
  const owner = new AntiAliasingConfiguration({ currentFrameWeight: 0.1 });
  const before = owner.getSnapshot();
  assert.equal(owner.revision, 0);
  assert.throws(() => owner.update({ historyClampGamma: undefined }));
  let called = false;
  assert.throws(() =>
    owner.update({
      get mode() {
        called = true;
        return 'taa';
      },
    })
  );
  assert.equal(called, false);
  assert.equal(owner.getSnapshot(), before);
  assert.equal(owner.update({ mode: 'taa' }), true);
  assert.equal(owner.getSnapshot().currentFrameWeight, 0.1);
  assert.equal(owner.revision, 1);
});
