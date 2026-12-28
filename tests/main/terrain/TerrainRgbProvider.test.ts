import assert from 'node:assert/strict';
import { it } from 'node:test';
import { TerrainRgbProvider } from '../../../src/main/terrain/TerrainRgbProvider.js';
import type { TerrainRgbProviderOptions } from '../../../src/main/terrain/TerrainRgbProvider.js';
import { prepareViewerGlobe } from '../../../src/main/parseViewerOptions.js';
import { readGlobeConfiguration } from '../../../src/shared/protocol/GlobeProtocol.js';

const options: TerrainRgbProviderOptions = {
  url: 'https://terrain.example/{z}/{x}/{y}.png',
  tileSize: 512,
  maximumLevel: 12,
  heightReference: 'source',
};

/** Construction prepares real source data without depending on a Viewer, DOM or Worker. */
it('creates an independent immutable Terrain-RGB provider with source defaults', () => {
  const provider = new TerrainRgbProvider(options);
  const source = provider.configuration;
  assert.equal(source.kind, 'terrainRgb');
  assert.equal(source.gridSize, 65);
  assert.equal(source.scheme, 'xyz');
  assert.equal(source.url, options.url);
  assert.equal(Object.isFrozen(provider), true);
  assert.equal(Object.isFrozen(source), true);
  assert.equal(Object.isFrozen(source.heightRange), true);
  assert.equal(Object.isFrozen(source.bounds), true);
});

/** Changing the caller's input must never become an implicit terrain replacement. */
it('captures caller-owned source properties and arrays once', () => {
  const bounds: [number, number, number, number] = [11, 47, 12, 48];
  const heightRange: [number, number] = [0, 4000];
  const input = { ...options, bounds, heightRange };
  const provider = new TerrainRgbProvider(input);
  input.url = 'https://changed.example/{z}/{x}/{y}.png';
  bounds[0] = 10;
  heightRange[1] = 8000;
  assert.equal(provider.configuration.url, options.url);
  assert.deepEqual(provider.configuration.bounds, [11, 47, 12, 48]);
  assert.deepEqual(provider.configuration.heightRange, [0, 4000]);
});

/** One provider is immutable source configuration; each Viewer still creates its own actual runtime owner. */
it('loads an existing provider into separate wire-safe Viewer configurations', () => {
  const terrain = new TerrainRgbProvider(options);
  const first = prepareViewerGlobe({ terrain, globe: { enableLighting: true, maximumScreenSpaceError: 4 } })!;
  const second = prepareViewerGlobe({ terrain })!;
  assert.notEqual(first, second);
  assert.equal(first.terrain, terrain.configuration);
  assert.equal(second.terrain, terrain.configuration);
  assert.equal(first.enableLighting, true);
  assert.equal(second.enableLighting, false);
  assert.equal(first.maximumScreenSpaceError, 4);
  const wire = structuredClone(first);
  assert.deepEqual(readGlobeConfiguration(wire), first);
  assert.equal(Object.getPrototypeOf(wire.terrain), Object.prototype);
});

/** Omitting terrain retains the original default globe or explicit disabled-globe behavior. */
it('preserves ellipsoid defaults and globe:false when no terrain is supplied', () => {
  assert.equal(prepareViewerGlobe({})!.terrain, undefined);
  assert.equal(prepareViewerGlobe({})!.show, true);
  assert.equal(prepareViewerGlobe({ globe: false }), undefined);
});

/** A contradictory initialization must fail before canvas, Worker or GPU allocation. */
it('rejects terrain together with globe:false at the Viewer entry', () => {
  assert.throws(
    () => prepareViewerGlobe({ terrain: new TerrainRgbProvider(options), globe: false }),
    /globe:false/
  );
});

/** Raw descriptors cannot stand in for the requested independently created public object. */
it('rejects inline terrain and raw provider descriptors at the public Viewer boundary', () => {
  assert.throws(
    () => prepareViewerGlobe({ terrain: options as unknown as TerrainRgbProvider }),
    /TerrainRgbProvider/
  );
  const inline = { globe: { terrain: { ...options, kind: 'terrainRgb' } } } as unknown as Parameters<
    typeof prepareViewerGlobe
  >[0];
  assert.throws(() => prepareViewerGlobe(inline), /terrain/);
});

/** The provider constructor owns external validation; typed calls cannot bypass URL or source-layout requirements. */
it('rejects invalid provider inputs and unsupported explicit encoding', () => {
  for (const input of [
    null,
    { ...options, url: 'missing-template' },
    { ...options, tileSize: 510 },
    { ...options, kind: 'terrainRgb' },
    { ...options, heightReference: 'unknown' },
    { ...options, unexpected: true },
  ]) {
    assert.throws(() => new TerrainRgbProvider(input as unknown as TerrainRgbProviderOptions), TypeError);
  }
});

/** An executable option is not executed while preparing a source descriptor. */
it('rejects provider option getters without invoking them', () => {
  let calls = 0;
  const input = {
    ...options,
    get url() {
      calls++;
      return options.url;
    },
  };
  assert.throws(() => new TerrainRgbProvider(input), TypeError);
  assert.equal(calls, 0);
});

/** Persistent ResourceCache policy derivation supports default auto-binding, custom policy overrides, and explicit opt-out. */
it('resolves deterministic terrain cache policy definitions and supports cache:false opt-out', async () => {
  const { resolveTerrainCachePolicyDefinition } = await import('../../../src/shared/terrain/TerrainRgb.js');
  const defaultProvider = new TerrainRgbProvider(options);
  const def = resolveTerrainCachePolicyDefinition(defaultProvider.configuration)!;
  assert.equal(def.category, 'terrain');
  assert.equal(def.authPartition, 'public');
  assert.equal(def.contentRevision, '1');
  assert.ok(def.id.startsWith('terrain:'));

  const customProvider = new TerrainRgbProvider({
    ...options,
    cache: { id: 'alps-dem', authPartition: 'tenant-a', contentRevision: 'v2', ttlMs: 60_000 },
  });
  const customDef = resolveTerrainCachePolicyDefinition(customProvider.configuration)!;
  assert.equal(customDef.id, 'alps-dem');
  assert.equal(customDef.category, 'terrain');
  assert.equal(customDef.authPartition, 'tenant-a');
  assert.equal(customDef.contentRevision, 'v2');
  assert.equal(customDef.ttlMs, 60_000);
  assert.deepEqual(
    readGlobeConfiguration(structuredClone(prepareViewerGlobe({ terrain: customProvider })!)),
    prepareViewerGlobe({ terrain: customProvider })!
  );

  const disabledProvider = new TerrainRgbProvider({ ...options, cache: false });
  assert.equal(resolveTerrainCachePolicyDefinition(disabledProvider.configuration), undefined);
});
