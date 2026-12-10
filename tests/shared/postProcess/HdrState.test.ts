import assert from 'node:assert/strict';
import { it } from 'node:test';
import { HdrConfiguration } from '../../../src/shared/postProcess/HdrConfiguration.js';
import { readHdrState } from '../../../src/shared/postProcess/HdrState.js';

/** Public state distinguishes received/requested configuration from an older actually accepted frame. */
it('HDR state: retain requested/active controls and real accepted revisions independently', () => {
  const requested = HdrConfiguration.normalize({ enabled: true, cesium: { gamma: 1 } });
  const active = HdrConfiguration.normalize({ enabled: true, cesium: { gamma: 2.2 } });
  const state = readHdrState({
    revision: 3,
    requested,
    status: 'preparing',
    activeRevision: 1,
    active,
    error: undefined,
  });
  assert.equal(state.revision, 3);
  assert.equal(state.activeRevision, 1);
  assert.equal(state.requested.cesium.gamma, 1);
  assert.equal(state.active!.cesium.gamma, 2.2);
  assert.equal(Object.isFrozen(state.requested.cesium), true);
});
/** Unknown data is checked only at the actual message/API ingress. */
it('HDR state: reject invalid status/revisions/configuration and never invent active output', () => {
  const requested = HdrConfiguration.normalize({});
  const state = {
    revision: 1,
    requested,
    status: 'disabled',
    activeRevision: undefined,
    active: undefined,
    error: undefined,
  };
  assert.equal(readHdrState(state).active, undefined);
  for (const patch of [
    { revision: -1 },
    { status: 'presented' },
    { activeRevision: 2 },
    { activeRevision: 1 },
    { requested: { cesium: { gamma: 0 } } },
    { unexpected: true },
  ]) {
    assert.throws(() => readHdrState({ ...state, ...patch }));
  }
});
/** Config data support is separate from the actual migrated display consumer. */
it('HDR entry: both installed real display pipelines use the original configuration boundary', () => {
  assert.equal(HdrConfiguration.normalize({ enabled: true, pipeline: 'cesium' }).pipeline, 'cesium');
  assert.equal(HdrConfiguration.normalize({ enabled: true, pipeline: 'unreal' }).pipeline, 'unreal');
  assert.throws(() => HdrConfiguration.normalize({ enabled: true, pipeline: 'unavailable' }), /pipeline/);
});
