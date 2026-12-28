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
/** Wireframe overlay defaults off and admits only explicit boolean values at creation/patch/snapshot boundaries. */
it('preserves default-off wireframe and validates explicit wireframe toggles', () => {
  assert.equal(readGlobeConfiguration({}).wireframe, false);
  assert.equal(readGlobeConfiguration({ wireframe: true }).wireframe, true);
  assert.deepEqual(readGlobePatch({ wireframe: true }), { wireframe: true });
  assert.deepEqual(readGlobePatch({ wireframe: false }), { wireframe: false });
  for (const value of [0, 1, 'wireframe', null, {}]) {
    assert.throws(() => readGlobePatch({ wireframe: value }));
    assert.throws(() => readGlobeConfiguration({ wireframe: value }));
  }
});
/** Cesium-aligned quadtree preload and loadingDescendantLimit defaults and patch validation. */
it('preserves Cesium preloadAncestors, preloadSiblings and loadingDescendantLimit defaults and validates patches', () => {
  const c = readGlobeConfiguration({});
  assert.equal(c.preloadAncestors, true);
  assert.equal(c.preloadSiblings, false);
  assert.equal(c.loadingDescendantLimit, 20);
  assert.deepEqual(
    readGlobePatch({ preloadAncestors: false, preloadSiblings: true, loadingDescendantLimit: 64 }),
    { preloadAncestors: false, preloadSiblings: true, loadingDescendantLimit: 64 }
  );
  for (const patch of [
    { preloadAncestors: 'true' },
    { preloadSiblings: 1 },
    { loadingDescendantLimit: -1 },
    { loadingDescendantLimit: 2.5 },
  ]) {
    assert.throws(() => readGlobePatch(patch));
  }
});
/** Terrain Nanite defaults absent/off, preserves partial patches, and validates naniteStats snapshots. */
it('validates Terrain Nanite configuration, partial patches, and snapshot statistics', () => {
  assert.equal(readGlobeConfiguration({}).nanite, undefined);
  assert.equal(readGlobeConfiguration({ nanite: true }).nanite?.enabled, true);
  assert.equal(readGlobeConfiguration({ nanite: { debugMode: 'clusters' } }).nanite?.debugMode, 'clusters');
  assert.deepEqual(readGlobePatch({ nanite: { debugMode: 'lod' } }), { nanite: { debugMode: 'lod' } });
  assert.deepEqual(readGlobePatch({ nanite: false }), { nanite: false });
  assert.throws(() => readGlobePatch({ nanite: {} }));
  assert.throws(() => readGlobePatch({ nanite: { debugMode: 'invalid' } }));
  const snap = readGlobeSnapshot({
    ...readGlobeConfiguration({ nanite: true }),
    activeLighting: false,
    tiles: 10,
    renderedTiles: 6,
    maximumRenderedLevel: 12,
    loadingTiles: 0,
    queuedTiles: 0,
    tilesLoaded: true,
    cancelledLoads: 0,
    releasedTiles: 0,
    naniteStats: {
      enabled: true,
      mode: 'nativeTin',
      residentAtlasTiles: 10,
      atlasCapacity: 256,
      atlasTextureSize: 0,
      atlasGpuBytes: 0,
      tinClusterCount: 120,
      tinBankGpuBytes: 24150016,
      activeSeedTiles: 6,
      visibleClusters: 320,
      culledFrustumClusters: 40,
      culledHorizonClusters: 4,
      culledBackfaceClusters: 18,
      culledOcclusionClusters: 95,
      recoveredOcclusionClusters: 6,
      renderedTriangles: 61440,
      maxDepthUsed: 12,
    },
  });
  assert.equal(snap.naniteStats?.visibleClusters, 320);
  assert.equal(snap.naniteStats?.mode, 'nativeTin');
  assert.equal(snap.naniteStats?.culledBackfaceClusters, 18);
  assert.equal(snap.naniteStats?.culledOcclusionClusters, 95);
  assert.equal(snap.naniteStats?.recoveredOcclusionClusters, 6);
  assert.equal(snap.naniteStats?.maxDepthUsed, 12);
});
it('validates verticalExaggeration, terrain modifications, and underwater options across creation, patches, and snapshots', () => {
  const def = readGlobeConfiguration({});
  assert.equal(def.verticalExaggeration, 1);
  assert.equal(def.verticalExaggerationRelativeHeight, 0);
  assert.equal(def.modifications, undefined);
  assert.equal(def.underwater, undefined);

  const patch = readGlobePatch({
    verticalExaggeration: 4.5,
    verticalExaggerationRelativeHeight: -200,
    modifications: {
      inverseClip: true,
      regions: [
        {
          id: 'cut',
          kind: 'clip',
          positionsDegrees: [
            [0, 0],
            [1, 0],
            [1, 1],
          ],
        },
      ],
    },
    underwater: { enabled: true, seaLevel: -50, bathymetricRamp: true, contourInterval: 250 },
  });
  assert.equal(patch.verticalExaggeration, 4.5);
  assert.equal(patch.verticalExaggerationRelativeHeight, -200);
  assert.equal(patch.modifications?.inverseClip, true);
  assert.equal((patch.underwater as { readonly bathymetricRamp?: boolean })?.bathymetricRamp, true);

  assert.throws(() => readGlobePatch({ verticalExaggeration: 0 }));
  assert.throws(() => readGlobePatch({ verticalExaggeration: 200 }));
  assert.throws(() => readGlobePatch({ underwater: { maxDepth: -5 } }));
});
