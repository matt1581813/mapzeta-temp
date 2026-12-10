import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ResourceCacheHandle, ResourceCachePolicy } from '../../src/main/ResourceCacheHandle.js';
import { ImageryLayerCollectionHandle } from '../../src/main/ImageryLayerCollectionHandle.js';
import { ModelCollectionHandle } from '../../src/main/ModelCollectionHandle.js';
import { _policyKey } from '../../src/resource/cache/ResourceBlobCache.js';
import { readCacheKeyRules } from '../../src/shared/data/CacheConfiguration.js';
import type { SceneWorkerClient } from '../../src/main/bridge/SceneWorkerClient.js';

/**
 * @private Transport-only double: records sent commands and answers with Worker-shaped results; validation and conversion are production code.
 */
class Bridge extends EventTarget {
  readonly cache: unknown[] = [];
  readonly imagery: unknown[] = [];
  readonly models: unknown[] = [];
  persisted = true;
  revisionStatus: 'changed' | 'unchanged' = 'changed';
  /** The channel stays live for the test. */
  requireLive(): void {}
  /** Answer createPolicy like the Scene registry; echo other controls with a minimal valid value. */
  async requestResourceCache(command: {
    action: string;
    definition?: { id: string; category: string };
  }): Promise<unknown> {
    this.cache.push(structuredClone(command));
    if (command.action === 'createPolicy') {
      return {
        action: 'createPolicy',
        value: {
          id: command.definition!.id,
          category: command.definition!.category,
          persisted: this.persisted,
        },
      };
    }
    if (command.action === 'checkUpdates') {
      return { action: 'checkUpdates', value: { status: this.revisionStatus } };
    }
    return { action: command.action, value: { applied: true, deleted: 0 } };
  }
  /** Capture the clone-safe layer configuration actually sent to the Worker. */
  async requestImagery(operation: { id: number }): Promise<unknown> {
    this.imagery.push(structuredClone(operation));
    return { id: operation.id, status: 'ready', revision: 1, index: 0, show: true, alpha: 1 };
  }
  /** Capture the clone-safe model configuration actually sent to the Worker. */
  async requestModel(operation: { id: number }): Promise<unknown> {
    this.models.push(structuredClone(operation));
    return {
      id: operation.id,
      status: 'loading',
      revision: 1,
      modelMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      scale: 1,
      show: true,
      heightReference: 0,
    };
  }
}
/**
 * @private One Viewer's cache owner over a transport double.
 */
function _cache(bridge = new Bridge()): { bridge: Bridge; cache: ResourceCacheHandle } {
  return { bridge, cache: new ResourceCacheHandle(bridge as unknown as SceneWorkerClient) };
}
const esri = {
  id: 'esri',
  category: 'imagery',
  authPartition: 'public',
  contentRevision: '1',
  key: { ignoreQuery: ['token'] },
} as const;

it('createCachePolicy returns a frozen handle and sends one normalized definition', async () => {
  const { bridge, cache } = _cache();
  const policy = await cache.createCachePolicy(esri);
  assert.ok(policy instanceof ResourceCachePolicy);
  assert.ok(Object.isFrozen(policy));
  assert.deepEqual(
    { id: policy.id, category: policy.category, persisted: policy.persisted },
    { id: 'esri', category: 'imagery', persisted: true }
  );
  assert.deepEqual(bridge.cache, [
    {
      action: 'createPolicy',
      definition: {
        id: 'esri',
        category: 'imagery',
        authPartition: 'public',
        contentRevision: '1',
        key: { ignoreQuery: ['token'], headers: [] },
      },
    },
  ]);
  await assert.rejects(cache.createCachePolicy(esri), /already exists/);
  assert.equal(bridge.cache.length, 1);
});
it('an unconfigured Viewer returns an inert handle that resources still accept', async () => {
  const bridge = new Bridge();
  bridge.persisted = false;
  const { cache } = _cache(bridge);
  const policy = await cache.createCachePolicy(esri);
  assert.equal(policy.persisted, false);
  assert.equal(cache.policyId(policy), 'esri');
});
it("controls accept only this Viewer's handles and send only the id", async () => {
  const first = _cache();
  const second = _cache();
  const policy = await first.cache.createCachePolicy(esri);
  const foreign = await second.cache.createCachePolicy(esri);
  await first.cache.invalidate(policy);
  await first.cache.clear(policy);
  await first.cache.getStats(policy);
  await first.cache.configurePolicy(policy, { enabled: false });
  assert.deepEqual(first.bridge.cache.slice(1), [
    { action: 'invalidate', scope: { sourceId: 'esri' } },
    { action: 'clear', scope: { sourceId: 'esri' } },
    { action: 'stats', sourceId: 'esri' },
    { action: 'configureSource', sourceId: 'esri', policy: { enabled: false } },
  ]);
  for (const value of [foreign, { id: 'esri', category: 'imagery', persisted: true }]) {
    await assert.rejects(first.cache.invalidate(value as ResourceCachePolicy), TypeError);
  }
  await assert.rejects(first.cache.configurePolicy(policy, { maxBytes: 1 } as never), TypeError);
});
it('checkForUpdates compares against the last known revision and advances only on change', async () => {
  const { bridge, cache } = _cache();
  const policy = await cache.createCachePolicy(esri);
  await cache.checkForUpdates(policy, '2');
  bridge.revisionStatus = 'unchanged';
  await cache.checkForUpdates(policy, '3');
  assert.deepEqual(
    bridge.cache.slice(1).map((command) => (command as { comparison: unknown }).comparison),
    [
      { sourceId: 'esri', knownRevision: '1', revision: '2' },
      { sourceId: 'esri', knownRevision: '2', revision: '3' },
    ]
  );
});
it('imagery and model collections replace a policy handle by its id before the Worker command', async () => {
  const { bridge, cache } = _cache();
  const policy = await cache.createCachePolicy(esri);
  const client = bridge as unknown as SceneWorkerClient;
  const imagery = new ImageryLayerCollectionHandle(client, cache);
  const models = new ModelCollectionHandle(client, cache);
  await imagery.add({
    source: { type: 'url-template', url: '/tiles/{z}/{x}/{y}.png', httpCache: 'no-store', cache: policy },
  });
  await models.add({ url: 'Box.gltf', cache: policy, cacheKey: 'box-v1' });
  const layer = bridge.imagery[0] as { configuration: { source: { cache: string; httpCache: string } } };
  const model = bridge.models[0] as { configuration: { source: { cache: string; cacheKey: string } } };
  assert.equal(layer.configuration.source.cache, 'esri');
  assert.equal(layer.configuration.source.httpCache, 'no-store');
  assert.equal(model.configuration.source.cache, 'esri');
  assert.equal(model.configuration.source.cacheKey, 'box-v1');
  await assert.rejects(
    imagery.add({
      source: {
        type: 'url-template',
        url: '/x',
        cache: { id: 'esri', category: 'imagery', persisted: true },
      },
    }),
    TypeError
  );
  assert.equal(bridge.imagery.length, 1);
  imagery.destroy();
  models.destroy();
});
it('policy cache keys drop fragments and ignored query names, sort the rest and include only declared headers', () => {
  const rules = readCacheKeyRules({ ignoreQuery: ['token'], headers: ['X-Version'] });
  const key = (url: string, headers: Record<string, string> = {}) =>
    _policyKey('esri', { url, headers } as never, undefined, rules);
  assert.equal(key('https://a.test/t?b=2&token=x&a=1#frag'), key('https://a.test/t?a=1&b=2&token=y'));
  assert.notEqual(key('https://a.test/t?a=1'), key('https://a.test/t?a=2'));
  assert.equal(
    key('https://a.test/t', { 'X-Version': '1', Authorization: 'a' }),
    key('https://a.test/t', { 'x-version': '1', Authorization: 'b' })
  );
  assert.notEqual(
    key('https://a.test/t', { 'X-Version': '1' }),
    key('https://a.test/t', { 'X-Version': '2' })
  );
  assert.notEqual(
    _policyKey('esri', { url: 'https://a.test/t' } as never, undefined, rules),
    _policyKey('other', { url: 'https://a.test/t' } as never, undefined, rules)
  );
  assert.equal(
    _policyKey('m', { url: 'https://a.test/a.glb?t=1' } as never, 'tower-v3', rules),
    _policyKey('m', { url: 'https://b.test/b.glb' } as never, 'tower-v3', rules)
  );
});
