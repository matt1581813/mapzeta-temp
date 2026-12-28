import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  buildQuantizedMeshAcceptHeader,
  parseQuantizedMeshLayerJson,
  readQuantizedMeshProviderOptions,
  resolveQuantizedMeshCachePolicyDefinition,
  resolveQuantizedMeshTileUrl,
} from '../../../src/shared/terrain/QuantizedMesh.js';

it('parses Swisstopo-style dynamic metadata layer.json and Corsica-style static available layer.json', () => {
  const swiss = parseQuantizedMeshLayerJson(
    {
      attribution: 'swisstopo',
      bounds: [-180, -90, 180, 90],
      extensions: ['metadata', 'octvertexnormals'],
      format: 'quantized-mesh-1.0',
      maxzoom: 18,
      metadataAvailability: 10,
      minzoom: 0,
      projection: 'EPSG:4326',
      scheme: 'tms',
      tiles: ['20250101/{z}/{x}/{y}.terrain?v={version}'],
      version: '1.43646.0',
    },
    'https://3d.geo.admin.ch/ch.swisstopo.terrain.3d/v1/layer.json'
  );
  assert.equal(swiss.scheme, 'tms');
  assert.equal(swiss.maxzoom, 18);
  assert.equal(swiss.metadataAvailability, 10);
  assert.equal(swiss.hasVertexNormals, true);
  assert.equal(swiss.hasMetadata, true);
  assert.equal(swiss.hasWaterMask, false);
  // XYZ level=10, x=1068, y=250 -> TMS y = 1023 - 250 = 773
  assert.equal(
    resolveQuantizedMeshTileUrl(swiss, 10, 1068, 250),
    'https://3d.geo.admin.ch/ch.swisstopo.terrain.3d/v1/20250101/10/1068/773.terrain?v=1.43646.0'
  );

  // CTB-style layer.json uses "schema" instead of "scheme" and embeds static "available" ranges
  const corsica = parseQuantizedMeshLayerJson(
    {
      tilejson: '2.1.0',
      format: 'quantized-mesh-1.0',
      version: '1.1.0',
      schema: 'tms',
      extensions: ['octvertexnormals'],
      tiles: ['{z}/{x}/{y}.terrain?v={version}'],
      projection: 'EPSG:4326',
      bounds: [0, -90, 180, 90],
      available: [
        [{ startX: 0, startY: 0, endX: 1, endY: 0 }],
        [{ startX: 2, startY: 1, endX: 2, endY: 1 }],
      ],
    },
    'https://storage.googleapis.com/ahp-research/maquette/corsica_5m/tiles2/layer.json'
  );
  assert.equal(corsica.scheme, 'tms');
  assert.equal(corsica.maxzoom, 1);
  assert.equal(corsica.available?.length, 2);
  assert.equal(
    resolveQuantizedMeshTileUrl(corsica, 1, 2, 0),
    'https://storage.googleapis.com/ahp-research/maquette/corsica_5m/tiles2/1/2/1.terrain?v=1.1.0'
  );
});

it('builds negotiated Accept headers and deterministic SceneResourceCache policies', () => {
  const cfg = readQuantizedMeshProviderOptions({
    url: 'https://3d.geo.admin.ch/ch.swisstopo.terrain.3d/v1/',
    requestVertexNormals: true,
    requestWaterMask: true,
    requestMetadata: true,
  });
  const meta = parseQuantizedMeshLayerJson(
    {
      format: 'quantized-mesh-1.0',
      extensions: ['octvertexnormals', 'metadata'],
      tiles: ['{z}/{x}/{y}.terrain'],
      version: '1.0.0',
    },
    'https://3d.geo.admin.ch/ch.swisstopo.terrain.3d/v1/layer.json'
  );
  const accept = buildQuantizedMeshAcceptHeader(cfg, meta);
  assert.equal(
    accept,
    'application/vnd.quantized-mesh;extensions=octvertexnormals-metadata,application/octet-stream;q=0.9,*/*;q=0.01'
  );

  const policy = resolveQuantizedMeshCachePolicyDefinition(cfg);
  assert.ok(policy !== undefined);
  assert.equal(policy.category, 'terrain');
  assert.match(policy.id, /^terrain:qm:/);

  const disabled = readQuantizedMeshProviderOptions({
    url: 'https://example.test/terrain/',
    cache: false,
  });
  assert.equal(resolveQuantizedMeshCachePolicyDefinition(disabled), undefined);
});

it('forwards base URL query tokens (such as Mars3D ?key=...) onto resolved .terrain tile URLs without leaking tokens into cache policy id', () => {
  const layerUrl = 'https://demo.example/mars3d-server/terrain/dem12/layer.json?key=TOKEN_A';
  const meta = parseQuantizedMeshLayerJson(
    {
      format: 'quantized-mesh-1.0',
      version: '1.0.0',
      scheme: 'tms',
      tiles: ['{z}/{x}/{y}.terrain?v={version}'],
    },
    layerUrl
  );
  assert.equal(
    resolveQuantizedMeshTileUrl(meta, 0, 1, 0),
    'https://demo.example/mars3d-server/terrain/dem12/0/1/0.terrain?v=1.0.0&key=TOKEN_A'
  );
  const policyA = resolveQuantizedMeshCachePolicyDefinition(
    readQuantizedMeshProviderOptions({ url: 'https://demo.example/mars3d-server/terrain/dem12/?key=TOKEN_A' })
  );
  const policyB = resolveQuantizedMeshCachePolicyDefinition(
    readQuantizedMeshProviderOptions({ url: 'https://demo.example/mars3d-server/terrain/dem12/?key=TOKEN_B' })
  );
  assert.ok(policyA !== undefined && policyB !== undefined);
  assert.equal(policyA.id, policyB.id, 'rotating query token must keep the same canonical cache policy id');
});

it('resolves normalMode defaults and omits octvertexnormals from Accept header for computed/none modes', () => {
  const meta = parseQuantizedMeshLayerJson(
    {
      format: 'quantized-mesh-1.0',
      extensions: ['octvertexnormals', 'metadata'],
      tiles: ['{z}/{x}/{y}.terrain'],
      version: '1.0.0',
    },
    'https://example.test/layer.json'
  );
  const computedCfg = readQuantizedMeshProviderOptions({
    url: 'https://example.test/',
    normalMode: 'computed',
  });
  assert.equal(computedCfg.normalMode, 'computed');
  assert.equal(computedCfg.requestVertexNormals, false);
  assert.equal(
    buildQuantizedMeshAcceptHeader(computedCfg, meta),
    'application/vnd.quantized-mesh;extensions=metadata,application/octet-stream;q=0.9,*/*;q=0.01'
  );

  const noneCfg = readQuantizedMeshProviderOptions({
    url: 'https://example.test/',
    normalMode: 'none',
  });
  assert.equal(noneCfg.normalMode, 'none');
  assert.equal(noneCfg.requestVertexNormals, false);
  assert.equal(
    buildQuantizedMeshAcceptHeader(noneCfg, meta),
    'application/vnd.quantized-mesh;extensions=metadata,application/octet-stream;q=0.9,*/*;q=0.01'
  );

  // Legacy requestVertexNormals: false maps to normalMode: 'computed'
  const legacyFalse = readQuantizedMeshProviderOptions({
    url: 'https://example.test/',
    requestVertexNormals: false,
  });
  assert.equal(legacyFalse.normalMode, 'computed');
});
