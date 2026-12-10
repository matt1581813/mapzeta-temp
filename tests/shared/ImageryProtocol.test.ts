import { it } from 'node:test';
import assert from 'node:assert/strict';
import {
  readImageryLayerOptions,
  readImageryLayerConfiguration,
  readImageryLayerPatch,
  readImageryLayerSnapshot,
  readImagerySnapshot,
  readImageryTileErrors,
} from '../../src/shared/protocol/ImageryProtocol.js';

it('imagery entry: default visible opaque layer retains explicit URL/tiling metadata', () => {
  const result = readImageryLayerOptions({
    source: {
      type: 'url-template',
      url: '../tiles/{z}/{x}/{y}.png',
      tilingScheme: 'geographic',
      maximumLevel: 0,
    },
  });
  assert.equal(result.configuration.show, true);
  assert.equal(result.configuration.alpha, 1);
  assert.equal(result.configuration.source.maximumLevel, 0);
  assert.equal(result.index, undefined);
  assert.equal(result.signal, undefined);
});
it('imagery ingress: capture structured-clone source/module data and keep the local signal off wire', () => {
  const options = {
    source: {
      type: 'url-template',
      url: '/x',
      headers: { X: 'before' },
      customTagsModule: { url: '/tags.js', options: { text: 'before' } },
    },
    alpha: 0.5,
    index: 0,
    signal: new AbortController().signal,
  };
  const result = readImageryLayerOptions(options);
  options.source.headers.X = 'after';
  options.source.customTagsModule.options.text = 'after';
  assert.deepEqual(result.configuration.source.headers, { X: 'before' });
  assert.deepEqual(result.configuration.source.customTagsModule?.options, { text: 'before' });
  assert.equal(result.signal, options.signal);
  assert.equal(result.index, 0);
  assert.equal(Object.hasOwn(result.configuration, 'signal'), false);
  assert.doesNotThrow(() => structuredClone(result.configuration));
});
it('imagery entry: reject unsupported source shape, projection, geographic bounds and clone-unsafe callbacks', () => {
  for (const value of [
    { source: {} },
    { source: { type: 'other', url: '/x' } },
    { source: { type: 'url-template', url: '' } },
    { source: { type: 'url-template', url: '/x', tilingScheme: 'other' } },
    { source: { type: 'url-template', url: '/x', rectangle: [0, 1, 2] } },
    { source: { type: 'url-template', url: '/x', customTags: { a: () => 1 } } },
    {
      source: {
        type: 'url-template',
        url: '/x',
        customTagsModule: { url: '/m', options: { callback: () => 1 } },
      },
    },
  ]) {
    assert.throws(() => readImageryLayerOptions(value));
  }
});
it('imagery wire: source settings and the layer envelope are explicit captured data', () => {
  const input = {
    source: { type: 'url-template', url: '/x', rectangle: [-1, -0.5, 1, 0.5] },
    show: false,
    alpha: 0,
  };
  const result = readImageryLayerConfiguration(input);
  input.source.rectangle[0] = 0;
  assert.equal(result.source.rectangle?.[0], -1);
  assert.equal(result.show, false);
  assert.equal(result.alpha, 0);
});
it('imagery patch: omitted fields retain state and invalid alpha/unknown fields reject', () => {
  assert.deepEqual(readImageryLayerPatch({ show: false }), { show: false });
  assert.deepEqual(readImageryLayerPatch({ alpha: 0 }), { alpha: 0 });
  for (const patch of [{}, { alpha: -1 }, { alpha: NaN }, { alpha: 1.1 }, { show: 1 }, { url: '/x' }]) {
    assert.throws(() => readImageryLayerPatch(patch));
  }
});
it('imagery snapshot: distinguish source readiness from actual tile convergence', () => {
  const layer = readImageryLayerSnapshot({
    id: 1,
    status: 'ready',
    revision: 2,
    index: 0,
    show: true,
    alpha: 0.5,
  });
  assert.equal(layer.status, 'ready');
  const snapshot = readImagerySnapshot({
    layers: 1,
    visibleLayers: 1,
    pendingImages: 3,
    readyImages: 4,
    cancelledImages: 0,
    failedImages: 0,
    reprojectedImages: 1,
    drawnTileLayers: 5,
    occludedTileLayers: 2,
    tilesLoaded: false,
  });
  assert.equal(snapshot.tilesLoaded, false);
  assert.equal(snapshot.pendingImages, 3);
});
it('imagery snapshot errors: terminal state carries the actual reason and removal index', () => {
  const result = readImageryLayerSnapshot({
    id: 1,
    status: 'destroyed',
    revision: 3,
    index: -1,
    show: true,
    alpha: 1,
  });
  assert.equal(result.index, -1);
  assert.throws(() =>
    readImageryLayerSnapshot({ id: 1, status: 'failed', revision: 1, index: 0, show: true, alpha: 1 })
  );
  assert.throws(() =>
    readImagerySnapshot({
      layers: 1,
      visibleLayers: 1,
      pendingImages: -1,
      readyImages: 0,
      cancelledImages: 0,
      failedImages: 0,
      reprojectedImages: 0,
      drawnTileLayers: 0,
      occludedTileLayers: 0,
      tilesLoaded: true,
    })
  );
});
it('imagery tile errors: reportTileErrors defaults off, is patchable, and batches are read as nonempty records', () => {
  assert.equal(
    readImageryLayerOptions({ source: { type: 'url-template', url: '/x' } }).configuration.reportTileErrors,
    false
  );
  assert.equal(
    readImageryLayerOptions({ source: { type: 'url-template', url: '/x' }, reportTileErrors: true })
      .configuration.reportTileErrors,
    true
  );
  assert.deepEqual(readImageryLayerPatch({ reportTileErrors: true }), { reportTileErrors: true });
  assert.throws(() => readImageryLayerPatch({ reportTileErrors: 1 }));
  const errors = [{ layer: 2, x: 3, y: 1, level: 4, name: 'ResourceRequestError', message: 'closed' }];
  assert.deepEqual(readImageryTileErrors(errors), errors);
  assert.throws(() => readImageryTileErrors([]));
  assert.throws(() => readImageryTileErrors([{ layer: 2, x: 3, y: 1, level: 4, name: 'E' }]));
});
