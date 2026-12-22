import assert from 'node:assert/strict';
import { it } from 'node:test';
import { HdrConfiguration } from '../../../src/shared/postProcess/HdrConfiguration.js';
import { Tonemapper } from '../../../src/shared/postProcess/Tonemapper.js';
import { CesiumHdrSettings } from '../../../src/render/features/postProcess/hdr/CesiumHdrSettings.js';

/** Original settings1: all five identities map to their original operator and retain unchanged snapshots. */
it('captures all five original identities without allocating a new stable snapshot', () => {
  const owner = new HdrConfiguration({ enabled: true, pipeline: 'cesium' });
  const settings = new CesiumHdrSettings();
  let index = 0;
  for (const tone of Object.values(Tonemapper)) {
    owner.update({ cesium: { tonemapper: tone } });
    settings.update(owner.getSnapshot());
    const snapshot = settings.getSnapshot();
    assert.equal(snapshot.enabled, true);
    if (!snapshot.enabled) {
      throw new Error('Expected native Cesium HDR settings');
    }
    assert.equal(snapshot.operator, index++);
    assert.equal(snapshot.tonemapper, tone);
    assert.ok(Object.isFrozen(snapshot));
    for (let frame = 0; frame < 240; frame++) {
      settings.update(owner.getSnapshot());
      assert.equal(settings.getSnapshot(), snapshot);
    }
  }
});
/** Original settings2: new fields do not mutate an older captured complete setting. */
it('keeps captured gamma/exposure/white stable until a complete next update', () => {
  const owner = new HdrConfiguration({
    enabled: true,
    pipeline: 'cesium',
    cesium: { tonemapper: Tonemapper.MODIFIED_REINHARD },
  });
  const settings = new CesiumHdrSettings();
  settings.update(owner.getSnapshot());
  const first = settings.getSnapshot();
  owner.update({ cesium: { gamma: 1, exposure: 0, white: [4, 1, 1] } });
  settings.update(owner.getSnapshot());
  assert.equal(first.enabled, true);
  const next = settings.getSnapshot();
  assert.equal(next.enabled, true);
  if (!first.enabled || !next.enabled) {
    throw new Error('Expected native Cesium settings');
  }
  assert.equal(first.gamma, 2.2);
  assert.deepEqual(first.white, [1, 1, 1]);
  assert.deepEqual(next.white, [4, 1, 1]);
  assert.equal(next.exposure, 0);
});
/** Original settings3: invalid input and unsupported automatic exposure leave prior complete settings intact; disabled stays explicit. */
it('rejects invalid native controls before replacing the previous complete snapshot', () => {
  const owner = new HdrConfiguration({ enabled: true, pipeline: 'cesium' });
  const settings = new CesiumHdrSettings();
  settings.update(owner.getSnapshot());
  const first = settings.getSnapshot();
  for (const exposure of [-1, NaN, Infinity]) {
    assert.throws(() => owner.update({ cesium: { exposure } }), RangeError);
    settings.update(owner.getSnapshot());
    assert.equal(settings.getSnapshot(), first);
  }
  assert.throws(() => owner.update({ cesium: { gamma: 0 } }), RangeError);
  assert.throws(() => settings.update(owner.getSnapshot(), true), /automatic exposure reduction/);
  assert.equal(settings.getSnapshot(), first);
  owner.update({ enabled: false });
  settings.update(owner.getSnapshot());
  assert.equal(settings.getSnapshot().enabled, false);
});
/** Original config4: consume the stable authoritative config, without polling legacy public fields. */
it('derives stable GPU settings from config rather than polling public-property copies', () => {
  const owner = new HdrConfiguration({
    enabled: true,
    pipeline: 'cesium',
    cesium: { tonemapper: 'MODIFIED_REINHARD', white: [4, 8, 16] },
  });
  const settings = new CesiumHdrSettings();
  settings.update(owner.getSnapshot());
  const captured = settings.getSnapshot();
  settings.update(owner.getSnapshot());
  assert.equal(settings.getSnapshot(), captured);
  owner.update({ cesium: { exposure: 2 } });
  settings.update(owner.getSnapshot());
  const next = settings.getSnapshot();
  if (!captured.enabled || !next.enabled) {
    throw new Error('Expected native Cesium settings');
  }
  assert.equal(next.exposure, 2);
  assert.equal(captured.exposure, 1);
  assert.deepEqual(next.white, [4, 8, 16]);
});
/** Internal UE selects its own radiance profile and retains independent parameters; no Cesium tone operator is leaked into it. */
it('tags compatibility and internal UE profiles without conflating their display controls', () => {
  const owner = new HdrConfiguration();
  const settings = new CesiumHdrSettings();
  settings.update(owner.getSnapshot());
  assert.equal(settings.getSnapshot().inputProfile, 'compatibility');
  owner.update({ enabled: true, pipeline: 'unreal', unreal: { film: { toe: 0.4 } } });
  settings.update(owner.getSnapshot());
  const ue = settings.getSnapshot();
  assert.equal(ue.enabled, false);
  assert.equal(ue.unreal, true);
  assert.equal(ue.inputProfile, 'unreal');
  assert.equal('operator' in ue, false);
  owner.update({ pipeline: 'cesium' });
  settings.update(owner.getSnapshot());
  assert.equal(settings.getSnapshot().inputProfile, 'cesium');
  assert.equal(owner.getSnapshot().unreal.film.toe, 0.4);
});
