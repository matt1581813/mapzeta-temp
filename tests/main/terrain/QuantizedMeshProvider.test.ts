import assert from 'node:assert/strict';
import { it } from 'node:test';
import { QuantizedMeshProvider } from '../../../src/main/terrain/QuantizedMeshProvider.js';

it('resolves Cesium ion TERRAIN endpoint with Bearer header and isolated cesium-ion cache partition', async () => {
  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    seenUrls.push(String(input));
    return new Response(
      JSON.stringify({
        type: 'TERRAIN',
        url: 'https://assets.ion.cesium.com/ap-northeast-1/asset_depot/1/CesiumWorldTerrain/v1.2/',
        accessToken: 'asset-short-lived-jwt',
        attributions: [{ html: '<span>© Cesium</span>', collapsible: true }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const provider = await QuantizedMeshProvider.createWorldTerrainAsync({
      accessToken: 'user-ion-token',
      normalMode: 'auto',
      requestWaterMask: true,
    });

    assert.equal(seenUrls.length, 1);
    assert.equal(
      seenUrls[0],
      'https://api.cesium.com/v1/assets/1/endpoint?access_token=user-ion-token'
    );
    assert.equal(provider.ionAssetId, 1);
    assert.equal(provider.attributions.length, 1);
    assert.equal(
      provider.configuration.url,
      'https://assets.ion.cesium.com/ap-northeast-1/asset_depot/1/CesiumWorldTerrain/v1.2/'
    );
    assert.equal(provider.configuration.headers?.Authorization, 'Bearer asset-short-lived-jwt');
    assert.ok(provider.configuration.cache !== false && provider.configuration.cache !== undefined);
    assert.equal(provider.configuration.cache.authPartition, 'cesium-ion');
    assert.equal(provider.configuration.cache.id, 'terrain:ion:1:auto:1:1');

    const bathy = await QuantizedMeshProvider.createWorldBathymetryAsync({
      accessToken: 'user-ion-token',
      normalMode: 'auto',
    });
    assert.equal(
      seenUrls[1],
      'https://api.cesium.com/v1/assets/2426648/endpoint?access_token=user-ion-token'
    );
    assert.equal(bathy.ionAssetId, 2426648);
    assert.ok(bathy.configuration.cache !== false && bathy.configuration.cache !== undefined);
    assert.equal(bathy.configuration.cache.id, 'terrain:ion:2426648:auto:0:1');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

it('rejects non-TERRAIN Cesium ion assets and surfaces HTTP errors clearly', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ type: '3DTILES', url: 'https://example.com/tileset.json' }), {
      status: 200,
    })) as typeof fetch;

  try {
    await assert.rejects(
      () => QuantizedMeshProvider.fromIonAssetId(96188, { accessToken: 'tok' }),
      /not a valid TERRAIN endpoint/i
    );

    globalThis.fetch = (async () => new Response('Unauthorized', { status: 401 })) as typeof fetch;
    await assert.rejects(
      () => QuantizedMeshProvider.fromIonAssetId(1, { accessToken: 'bad-tok' }),
      /HTTP 401/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
