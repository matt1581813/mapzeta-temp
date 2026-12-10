import { it } from 'node:test';
import assert from 'node:assert/strict';
import {
  readResourceCacheConfiguration,
  readSceneCacheCommand,
  readSceneCacheResult,
} from '../../src/shared/protocol/SceneCacheProtocol.js';
import { readImageryLayerOptions } from '../../src/shared/protocol/ImageryProtocol.js';
import { readSceneCommand, SCENE_PROTOCOL_VERSION } from '../../src/shared/protocol/SceneProtocol.js';
import { readCachePolicyDefinition } from '../../src/shared/data/CacheConfiguration.js';

const control = {
  enabled: true,
  epoch: 1,
  ttlMs: 60000,
  maxBytes: 8388608,
  maxEntries: 64,
  maxEntryBytes: 1048576,
  categories: {},
};
it('Viewer cache config is flat, off by default and fills every omitted limit', () => {
  assert.deepEqual(readResourceCacheConfiguration({ applicationId: 'app', partitionId: 'public' }), {
    applicationId: 'app',
    partitionId: 'public',
    enabled: false,
    ttlMs: 86400000,
    maxBytes: 1 << 30,
    maxEntries: 65536,
    maxEntryBytes: 32 << 20,
    categories: {},
  });
  const input = {
    applicationId: 'app',
    partitionId: 'public',
    enabled: true,
    maxBytes: 8388608,
    categories: { imagery: { maxBytes: 4096 } },
  };
  const value = readResourceCacheConfiguration(input);
  input.categories.imagery.maxBytes = 1;
  assert.equal(value.enabled, true);
  assert.equal(value.maxBytes, 8388608);
  assert.equal(value.categories.imagery?.maxBytes, 4096);
  assert.doesNotThrow(() => structuredClone(value));
});
it('Viewer cache config rejects missing identities, unsupported capacity values, getters and extra fields', () => {
  for (const value of [
    {},
    { applicationId: '', partitionId: 'p' },
    { applicationId: 'a', partitionId: 'p', maxBytes: -1 },
    { applicationId: 'a', partitionId: 'p', policy: {} },
    { applicationId: 'a', partitionId: 'p', categories: { texture: { maxBytes: 1 } } },
    { applicationId: 'a', partitionId: 'p', provider: {} },
    {
      applicationId: 'a',
      get partitionId() {
        throw new Error('must not execute');
      },
    },
  ]) {
    assert.throws(() => readResourceCacheConfiguration(value));
  }
});
it('Scene cache controls retain only typed explicit actions and captured nested data', () => {
  assert.deepEqual(readSceneCacheCommand({ action: 'stats' }), { action: 'stats' });
  assert.deepEqual(readSceneCacheCommand({ action: 'configure', policy: { enabled: false } }), {
    action: 'configure',
    policy: { enabled: false },
  });
  const input = { action: 'invalidate', scope: { sourceId: 'map', keys: ['a'.repeat(64)], revision: '2' } };
  const value = readSceneCacheCommand(input);
  input.scope.keys[0] = 'b'.repeat(64);
  assert.deepEqual(value, {
    action: 'invalidate',
    scope: { sourceId: 'map', keys: ['a'.repeat(64)], revision: '2' },
  });
});
it('Scene cache ingress rejects raw data access/native lifetime actions and malformed source policy', () => {
  for (const value of [
    { action: 'request' },
    { action: 'initialize' },
    { action: 'destroy' },
    { action: 'configure', policy: { enabled: 1 } },
    { action: 'configureSource', sourceId: '', policy: {} },
    { action: 'configureSource', sourceId: 'map', policy: { maxBytes: 1 } },
    { action: 'clear', scope: { keys: [] } },
    { action: 'checkUpdates', comparison: { sourceId: 'm', knownRevision: '1' } },
  ]) {
    assert.throws(() => readSceneCacheCommand(value));
  }
});
it('Scene cache reply reuses actual native result validation and does not invent a cache identity', () => {
  const result = readSceneCacheResult({ action: 'configure', value: control });
  assert.deepEqual(result, { action: 'configure', value: control });
  assert.deepEqual(
    readSceneCacheResult({ action: 'clear', value: { applied: true, deleted: 2, physicalComplete: true } }),
    { action: 'clear', value: { applied: true, deleted: 2, physicalComplete: true } }
  );
  for (const value of [
    { action: 'configure', value: { ...control, epoch: -1 } },
    { action: 'stats', value: {} },
    { action: 'clear', value: { applied: true, deleted: -1 } },
    { action: 'unknown', value: {} },
  ]) {
    assert.throws(() => readSceneCacheResult(value));
  }
});
it('Scene cache revision replies preserve unchanged, changed and superseded outcomes', () => {
  for (const status of ['unchanged', 'changed', 'superseded']) {
    const reply = readSceneCacheResult({ action: 'checkUpdates', value: { status } });
    assert.equal(reply.action, 'checkUpdates');
    if (reply.action === 'checkUpdates') {
      assert.equal(reply.value.status, status);
    }
  }
  assert.throws(() => readSceneCacheResult({ action: 'checkUpdates', value: { status: 'success' } }));
});
it('imagery source carries only the policy id and keeps the browser HTTP cache mode separately', () => {
  const value = readImageryLayerOptions({
    source: { type: 'url-template', url: '/tiles', httpCache: 'no-store', cache: 'map' },
  });
  assert.equal(value.configuration.source.cache, 'map');
  assert.equal(value.configuration.source.httpCache, 'no-store');
  for (const source of [
    { type: 'url-template', url: '/tiles', cache: '' },
    { type: 'url-template', url: '/tiles', cache: { id: 'map' } },
    { type: 'url-template', url: '/tiles', persistentCache: { sourceId: 'map' } },
  ]) {
    assert.throws(() => readImageryLayerOptions({ source }));
  }
});
it('Scene cache controls require the new endpoint version and validate wire input', () => {
  const message = {
    version: SCENE_PROTOCOL_VERSION,
    requestId: 1,
    type: 'resourceCache',
    command: { action: 'configure', policy: { enabled: true } },
  };
  assert.equal(readSceneCommand(message).type, 'resourceCache');
  assert.throws(() => readSceneCommand({ ...message, version: 12 }));
  assert.throws(() => readSceneCommand({ ...message, command: { action: 'request' } }));
});
it('both source coordinate systems retain the same policy id without conflating their projection', () => {
  for (const tilingScheme of ['geographic', 'web-mercator']) {
    const value = readImageryLayerOptions({
      source: { type: 'url-template', url: '/tiles', tilingScheme, cache: 'map-' + tilingScheme },
    });
    assert.equal(value.configuration.source.tilingScheme, tilingScheme);
    assert.equal(value.configuration.source.cache, 'map-' + tilingScheme);
  }
});
it('policy definitions normalize key rules once and reject malformed identities', () => {
  const value = readCachePolicyDefinition({
    id: 'esri',
    category: 'imagery',
    authPartition: 'public',
    contentRevision: '1',
    key: { ignoreQuery: ['token', 'token', '_t'], headers: ['X-Version', 'Accept'] },
  });
  assert.deepEqual(value.key, { ignoreQuery: ['token', '_t'], headers: ['accept', 'x-version'] });
  assert.deepEqual(
    readCachePolicyDefinition({ id: 'm', category: 'model', authPartition: 'p', contentRevision: '1' }).key,
    { ignoreQuery: [], headers: [] }
  );
  for (const definition of [
    { id: '', category: 'imagery', authPartition: 'p', contentRevision: '1' },
    { id: 'a', category: 'texture', authPartition: 'p', contentRevision: '1' },
    { id: 'a', category: 'imagery', authPartition: 'p' },
    { id: 'a', category: 'imagery', authPartition: 'p', contentRevision: '1', enabled: 1 },
    {
      id: 'a',
      category: 'imagery',
      authPartition: 'p',
      contentRevision: '1',
      key: { headers: ['bad header'] },
    },
  ]) {
    assert.throws(() => readCachePolicyDefinition(definition));
  }
});
it('createPolicy round-trips through Scene cache command and result readers', () => {
  const command = readSceneCacheCommand({
    action: 'createPolicy',
    definition: {
      id: 'esri',
      category: 'imagery',
      authPartition: 'public',
      contentRevision: '1',
      ttlMs: 1000,
    },
  });
  assert.equal(command.action, 'createPolicy');
  assert.deepEqual(
    readSceneCacheResult({
      action: 'createPolicy',
      value: { id: 'esri', category: 'imagery', persisted: false },
    }),
    { action: 'createPolicy', value: { id: 'esri', category: 'imagery', persisted: false } }
  );
  assert.throws(() =>
    readSceneCacheResult({ action: 'createPolicy', value: { id: 'esri', category: 'imagery' } })
  );
  assert.deepEqual(readSceneCacheCommand({ action: 'stats', sourceId: 'esri' }), {
    action: 'stats',
    sourceId: 'esri',
  });
});
