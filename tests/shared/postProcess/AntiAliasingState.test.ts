import test from 'node:test';
import assert from 'node:assert/strict';
import { readAntiAliasingState } from '../../../src/shared/postProcess/AntiAliasingState.js';
import { AntiAliasingConfiguration } from '../../../src/shared/postProcess/AntiAliasingConfiguration.js';

/** Actual clone-safe boundary preserves received request versus an older accepted frame. */
test('AA state admits independent requested and active revisions without inventing a frame', () => {
  const requested = AntiAliasingConfiguration.normalize({ mode: 'taa' });
  const active = AntiAliasingConfiguration.normalize({ mode: 'off' });
  const state = readAntiAliasingState({
    revision: 2,
    requested,
    status: 'preparing',
    activeRevision: 1,
    active,
    error: undefined,
  });
  assert.equal(state.requested.mode, 'taa');
  assert.equal(state.active!.mode, 'off');
  assert.equal(state.activeRevision, 1);
  assert.equal(Object.isFrozen(state.requested), true);
  assert.equal(
    readAntiAliasingState({
      revision: 0,
      requested: active,
      status: 'disabled',
      activeRevision: undefined,
      active: undefined,
      error: undefined,
    }).active,
    undefined
  );
});
/** New wire data is validated here once,never in frame execution. */
test('AA state rejects impossible metadata and unsupported controls at ingress', () => {
  const valid = {
    revision: 1,
    requested: AntiAliasingConfiguration.normalize({}),
    status: 'disabled',
    activeRevision: undefined,
    active: undefined,
    error: undefined,
  };
  for (const patch of [
    { revision: -1 },
    { status: 'presented' },
    { activeRevision: 2 },
    { activeRevision: 1 },
    { requested: { mode: 'tsr' } },
    { error: 1 },
    { extra: true },
  ]) {
    assert.throws(() => readAntiAliasingState({ ...valid, ...patch }));
  }
});
