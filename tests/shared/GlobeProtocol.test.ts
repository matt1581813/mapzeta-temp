import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  readGlobeConfiguration,
  readGlobePatch,
  readGlobeSnapshot,
} from '../../src/shared/protocol/GlobeProtocol.js';

it('captures globe configuration and prevents caller mutation from changing prepared geometry', () => {
  const radii = [3, 2, 1];
  const baseColor = [0.1, 0.2, 0.3, 1];
  const c = readGlobeConfiguration({ radii, baseColor });
  radii[0] = 9;
  baseColor[0] = 1;
  assert.deepEqual(c.radii, [3, 2, 1]);
  assert.deepEqual(c.baseColor, [0.1, 0.2, 0.3, 1]);
  assert.equal(c.show, true);
});
it('preserves omitted globe patch fields instead of resetting visibility or color', () => {
  assert.deepEqual(readGlobePatch({ show: false }), { show: false });
  assert.deepEqual(readGlobePatch({ baseColor: [1, 0, 0, 1] }), { baseColor: [1, 0, 0, 1] });
  assert.throws(() => readGlobePatch({}));
  assert.throws(() => readGlobePatch({ radii: [1, 1, 1] }));
});
it('rejects unsupported transparency and invalid external globe coordinates/counts', () => {
  assert.throws(() => readGlobeConfiguration({ baseColor: [0, 0, 1, 0.5] }));
  assert.throws(() => readGlobeConfiguration({ radii: [Infinity, 1, 1] }));
  assert.throws(() => readGlobeConfiguration({ unknown: true }));
  const state = {
    ...readGlobeConfiguration({}),
    tiles: 2,
    renderedTiles: 2,
    maximumRenderedLevel: 0,
    loadingTiles: 0,
    queuedTiles: 0,
    cancelledLoads: 0,
    releasedTiles: 0,
    tilesLoaded: true,
    activeLighting: false,
  };
  assert.throws(() => readGlobeSnapshot({ ...state, tiles: -1 }));
  assert.equal(readGlobeSnapshot(state).tiles, 2);
});
it('preserves original SSE and soft cache defaults and validates only explicit changes', () => {
  const c = readGlobeConfiguration({});
  assert.equal(c.maximumScreenSpaceError, 2);
  assert.equal(c.tileCacheSize, 100);
  assert.deepEqual(readGlobePatch({ maximumScreenSpaceError: 3, tileCacheSize: 0 }), {
    maximumScreenSpaceError: 3,
    tileCacheSize: 0,
  });
  for (const patch of [
    { maximumScreenSpaceError: 0 },
    { maximumScreenSpaceError: NaN },
    { tileCacheSize: -1 },
    { tileCacheSize: 1.5 },
  ]) {
    assert.throws(() => readGlobePatch(patch));
  }
});
/** Original Globe defaults to unlit; explicit lighting must survive the same closed public/Worker data boundary. */
it('preserves original default-off lighting and explicit true/false patches', () => {
  assert.equal(readGlobeConfiguration({}).enableLighting, false);
  assert.equal(readGlobeConfiguration({ enableLighting: true }).enableLighting, true);
  assert.deepEqual(readGlobePatch({ enableLighting: true }), { enableLighting: true });
  assert.deepEqual(readGlobePatch({ enableLighting: false }), { enableLighting: false });
  for (const value of [0, 1, 'true', null, () => true]) {
    assert.throws(() => readGlobePatch({ enableLighting: value }));
  }
});
