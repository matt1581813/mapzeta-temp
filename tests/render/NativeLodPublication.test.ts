import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeLodPublication } from '../../src/render/features/virtualGeometry/NativeLodPublication.js';

function native(id: string, ready: boolean) {
  return { id, set: { currentGpuLodReady: ready } };
}

test('keeps each block hidden until its own native LOD and glass are ready', () => {
  const upper = { loadingGroup: 'upper' };
  const base = { loadingGroup: 'base' };
  const first = native('upperA', true);
  const second = native('upperB', false);
  const third = native('base', true);
  const publication = new NativeLodPublication<typeof first, string>([upper, upper, base], [base, upper]);

  publication.adoptNative(1, second);
  publication.adoptNative(2, third);
  publication.adoptNative(0, first);
  assert.equal(publication.stage(1), false);
  publication.adoptGlass(0, 'base glass');
  assert.equal(publication.stage(0), false);
  assert.equal(publication.stage(1), true);
  assert.deepEqual(
    publication.nativeDraws.map(({ id }) => id),
    ['base']
  );
  assert.deepEqual(publication.glassDraws, ['base glass']);
  publication.settle(true);
  assert.equal(publication.complete, false);

  publication.adoptGlass(1, 'upper glass');
  assert.equal(publication.stage(2), false);
  second.set.currentGpuLodReady = true;
  assert.equal(publication.stage(2), false);
  assert.equal(publication.stage(3), true);
  assert.deepEqual(
    publication.nativeDraws.map(({ id }) => id),
    ['upperA', 'upperB', 'base']
  );
  assert.deepEqual(publication.glassDraws, ['base glass', 'upper glass']);
  publication.settle(true);
  assert.equal(publication.complete, true);

  second.set.currentGpuLodReady = false;
  assert.equal(publication.stage(4), false);
  assert.equal(publication.nativeDraws.length, 3);
});

test('a rejected submit releases staged geometry and a new view can defer the reveal', () => {
  const row = native('opaque', true);
  const publication = new NativeLodPublication<typeof row, string>([{}], [{}]);
  publication.adoptNative(0, row);
  publication.adoptGlass(0, 'glass');
  assert.equal(publication.stage(1), true);
  assert.equal(publication.settle(false), true);
  assert.equal(publication.nativeDraws.length, 0);
  assert.equal(publication.glassDraws.length, 0);
  row.set.currentGpuLodReady = false;
  assert.equal(publication.stage(0), false);
  assert.equal(publication.stage(2), false);
  row.set.currentGpuLodReady = true;
  assert.equal(publication.stage(3), true);
  publication.settle(true);
  assert.deepEqual(publication.inspect(), [{ key: undefined, nativeCount: 1, glassCount: 1, visible: true }]);
});

test('a frame that exits before the backend settle boundary does not reveal a stale view', () => {
  const row = native('opaque', true);
  const publication = new NativeLodPublication<typeof row, string>([{}], []);
  publication.adoptNative(0, row);
  assert.equal(publication.stage(1), true);
  assert.equal(publication.stage(0), true);
  assert.equal(publication.nativeDraws.length, 0);
  assert.equal(publication.complete, false);
  assert.equal(publication.stage(2), true);
  publication.settle(true);
  assert.equal(publication.complete, true);
});
