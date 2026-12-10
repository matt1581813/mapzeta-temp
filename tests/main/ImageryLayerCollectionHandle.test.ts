import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ImageryLayerCollectionHandle } from '../../src/main/ImageryLayerCollectionHandle.js';
import type { ImageryTileErrorDetail } from '../../src/main/ImageryLayerHandle.js';
import type { SceneWorkerClient } from '../../src/main/bridge/SceneWorkerClient.js';
import type { ResourceCacheHandle } from '../../src/main/ResourceCacheHandle.js';
import { GeographicTilingScheme } from '../../src/shared/tiling/GeographicTilingScheme.js';
import { WebMercatorTilingScheme } from '../../src/shared/tiling/WebMercatorTilingScheme.js';
import type { ImageryLayerConfiguration } from '../../src/shared/protocol/ImageryProtocol.js';

/**
 * @private Transport-only double: answers layer creation like the Worker; event routing is production code.
 */
class Bridge extends EventTarget {
  lastConfiguration: ImageryLayerConfiguration | undefined;
  /** The channel stays live for the test. */
  requireLive(): void {}
  /** Acknowledge creation with a ready layer state. */
  async requestImagery(operation: {
    id: number;
    configuration: ImageryLayerConfiguration;
  }): Promise<unknown> {
    this.lastConfiguration = operation.configuration;
    return { id: operation.id, status: 'ready', revision: 1, index: 0, show: true, alpha: 1 };
  }
}

it('tile error batch: each record reaches only its own layer handle, and nothing is routed after destroy', async () => {
  const bridge = new Bridge();
  const layers = new ImageryLayerCollectionHandle(
    bridge as unknown as SceneWorkerClient,
    {} as ResourceCacheHandle
  );
  const source = { type: 'url-template', url: '/{z}/{x}/{y}.png' } as const;
  const first = await layers.add({ source, reportTileErrors: true });
  const second = await layers.add({ source });
  const seen: ImageryTileErrorDetail[] = [];
  let other = 0;
  first.addEventListener('tileerror', (event) => {
    seen.push((event as CustomEvent<ImageryTileErrorDetail>).detail);
  });
  second.addEventListener('tileerror', () => {
    other++;
  });
  const batch = [
    { layer: first.id, x: 3, y: 1, level: 4, name: 'ResourceRequestError', message: 'closed' },
    { layer: 99, x: 0, y: 0, level: 0, name: 'Error', message: 'removed layer' },
  ];
  bridge.dispatchEvent(new CustomEvent('imageryTileErrors', { detail: batch }));
  assert.equal(seen.length, 1);
  assert.equal(other, 0);
  assert.deepEqual({ x: seen[0]!.x, y: seen[0]!.y, level: seen[0]!.level }, { x: 3, y: 1, level: 4 });
  assert.ok(seen[0]!.error instanceof Error);
  assert.equal(seen[0]!.error.name, 'ResourceRequestError');
  assert.equal(seen[0]!.error.message, 'closed');
  layers.destroy();
  bridge.dispatchEvent(new CustomEvent('imageryTileErrors', { detail: batch }));
  assert.equal(seen.length, 1);
});

/** The real main collection converts each entity into a complete source identity at creation only. */
it('loads both tiling-scheme entity classes through the actual public collection', async () => {
  const bridge = new Bridge();
  const layers = new ImageryLayerCollectionHandle(
    bridge as unknown as SceneWorkerClient,
    {} as ResourceCacheHandle
  );
  for (const tilingScheme of [
    new GeographicTilingScheme({ numberOfLevelZeroTilesX: 4 }),
    new WebMercatorTilingScheme({ numberOfLevelZeroTilesY: 2 }),
  ]) {
    await layers.add({ source: { type: 'url-template', url: '/{z}/{x}/{y}.png', tilingScheme } });
    assert.deepEqual(bridge.lastConfiguration!.source.tilingScheme, tilingScheme.configuration);
    assert.doesNotThrow(() => structuredClone(bridge.lastConfiguration));
  }
  layers.destroy();
});
