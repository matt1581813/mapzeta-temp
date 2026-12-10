import { ResourceBlobCache } from '../../../src/resource/cache/ResourceBlobCache.ts';
import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.ts';
import { TileCache } from '../../../src/resource/loaders/nanite/mztt/TileCache.ts';
import { MeshoptDecoder } from '../../../src/resource/codecs/meshopt/meshopt_decoder.mjs';

const mib = 1024 * 1024;
const policy = 'nanite-tile';
const runtime = new ResourceWorkerRuntime({
  close() {
    renderCache?.destroy();
    renderDisk?.destroy();
    self.postMessage({ type: 'closed', metadata: runtime.nativePageDiagnostics });
    self.close();
  },
  reportError(error) {
    self.postMessage({ type: 'failure', message: String(error) });
  },
});

let renderCache;
let renderDisk;

async function register(disk, revision, sourceId = policy) {
  await disk.registerSource({
    sourceId,
    authPartition: 'public-fixture',
    contentRevision: revision,
    category: 'model',
  });
}

function memory(revision, disk, budgets = {}) {
  return new TileCache({
    revision,
    indexBytes: budgets.indexBytes ?? 8 * mib,
    resourceBytes: budgets.resourceBytes ?? 210000,
    ...(disk === undefined ? {} : { persistence: { cache: disk, sourceId: policy } }),
  });
}

async function openDisk(partitionId, revision) {
  const disk = new ResourceBlobCache({ applicationId: 'mztt-cache-acceptance', partitionId });
  await disk.configure({ enabled: true, ttlMs: 3600000, maxBytes: 8 * mib });
  await register(disk, revision);
  return disk;
}

async function attempt(load) {
  try {
    await load();
    return undefined;
  } catch (error) {
    return { name: error.name, message: error.message };
  }
}

async function run({ mode, packet, probes, nativePage }) {
  const disk =
    mode === 'disabled'
      ? undefined
      : await openDisk(
          ['invalid', 'budget', 'cancel', 'isolated', 'sourceScope'].includes(mode) ? mode : 'cache-acceptance',
          'v1'
        );
  const cache = memory('v1', disk, mode === 'sourceScope' ? { indexBytes: 16 * mib, resourceBytes: mib } : {});
  try {
    if (mode === 'sourceScope') {
      await register(disk, 'v1', 'other');
      const other = disk.createSourceBinding('other');
      const kept = await cache.loadTile(packet);
      const keptIndex = await cache.loadFineIndex(kept, 0);
      const retired = await cache.loadTile(packet, other);
      await cache.loadFineIndex(retired, 0, other);
      await disk.checkForUpdates({ sourceId: 'other', knownRevision: 'v1', revision: 'v2' });
      return {
        keptRoot: kept === await cache.loadTile(packet),
        keptIndex: keptIndex === await cache.loadFineIndex(kept, 0),
        staleRoutes: await attempt(() => cache.loadRouteCatalog(retired, packet, other)),
        replacement: retired !== await cache.loadTile(packet, other),
      };
    }
    if (mode === 'cancel') {
      const slow = { ...packet, url: new URL('/slow/tile.mztt', packet.url).href };
      const tile = await cache.loadTile(slow);
      const pending = attempt(() => cache.loadFineIndex(tile, 0));
      const gate = await fetch(new URL('/wait-for-range', packet.url));
      if (!gate.ok) throw new Error('The delayed Range did not reach the fixture.');
      const update = await disk.checkForUpdates({ sourceId: policy, knownRevision: 'v1', revision: 'v2' });
      return {
        update: update.status,
        pending: await pending,
        stats: cache.stats,
        disk: await disk.getStats(policy),
      };
    }
    if (mode === 'invalid') {
      const failures = [];
      for (const issue of ['status', 'range', 'length', 'codec']) {
        const url = new URL('/' + issue + '/tile.mztt', packet.url).href;
        const tile = await cache.loadTile({ ...packet, url });
        failures.push(await attempt(() => cache.loadFineIndex(tile, 0)));
      }
      return { failures, stats: cache.stats, disk: await disk.getStats(policy) };
    }

    const [first, shared] = await Promise.all([cache.loadTile(packet), cache.loadTile(packet)]);
    const resident = await cache.loadTile(packet);
    const firstRange = await cache.loadFineIndex(first, 0);
    const rangeResident = await cache.loadFineIndex(first, 0);
    const result = {
      metadataBytes: first.metadata.byteLength,
      retainedBytes: first.byteLength,
      geometries: first.geometries.length,
      rootBytes: first.geometries[0].data.source.byteLength,
      firstRangeBytes: firstRange.byteLength,
      sameTile: first === shared && shared === resident,
      sameRange: firstRange === rangeResident,
    };
    if (mode === 'disabled') {
      return { ...result, stats: cache.stats, databases: await indexedDB.databases() };
    }
    if (mode === 'budget') {
      const alternate = { ...packet, url: new URL('/alternate/tile.mztt', packet.url).href };
      await cache.loadTile(alternate);
      const afterIndexEviction = cache.stats;
      await disk.getStats(policy);
      const restored = await cache.loadTile(packet);
      const preserved = await cache.loadFineIndex(restored, 0);
      return {
        ...result,
        afterIndexEviction,
        restoredTile: restored !== first,
        preservedRange: preserved === firstRange,
        stats: cache.stats,
        disk: await disk.getStats(policy),
      };
    }
    if (mode === 'cold') {
      const secondRange = await cache.loadFineIndex(first, 1);
      await disk.getStats(policy);
      const recovered = await cache.loadFineIndex(first, 0);
      result.secondRangeBytes = secondRange.byteLength;
      result.recoveredRangeBytes = recovered.byteLength;
      result.recoveredFromNewBuffer = firstRange !== recovered;
      const assets = [];
      for (const request of probes) {
        const bytes = await cache.loadResource(request);
        assets.push(bytes.byteLength);
      }
      result.assetLengths = assets;
    } else if (mode === 'warm') {
      result.secondRangeBytes = (await cache.loadFineIndex(first, 1)).byteLength;
      result.assetLengths = [];
      for (const request of probes) result.assetLengths.push((await cache.loadResource(request)).byteLength);
    } else if (mode === 'revision') {
      await disk.getStats(policy);
      const update = await disk.checkForUpdates({ sourceId: policy, knownRevision: 'v1', revision: 'v2' });
      result.update = update.status;
      result.afterInvalidation = cache.stats;
      result.staleTile = await attempt(() => cache.loadFineIndex(first, 0));
      const next = memory('v2', disk, { indexBytes: 0, resourceBytes: 0 });
      try {
        const started = await next.loadTile(packet);
        await next.loadFineIndex(started, 0);
        await disk.getStats(policy);
        result.next = next.stats;
      } finally {
        next.destroy();
      }
    }
    if (nativePage !== undefined && (mode === 'cold' || mode === 'warm')) {
      const { resource, paddedByteLength, decodedByteLength } = nativePage;
      const bytes = await cache.loadResource(resource);
      await MeshoptDecoder.ready;
      const decoded = new Uint8Array(paddedByteLength);
      MeshoptDecoder.decodeVertexBuffer(decoded, decoded.length / 4, 4, new Uint8Array(bytes));
      result.realPage = {
        stored: bytes.byteLength,
        decoded: decoded.subarray(0, decodedByteLength).byteLength,
      };
    }
    return { ...result, stats: cache.stats, disk: await disk.getStats(policy) };
  } finally {
    cache.destroy();
    disk?.destroy();
  }
}

async function loadForScene(url, port) {
  renderDisk ??= await openDisk('render-acceptance', 'v1');
  renderCache ??= memory('v1', renderDisk);
  const before = renderCache.stats.index.networkLoads;
  const tile = await renderCache.loadTile({ url, ...__MZTT_PACKET__ });
  const stats = renderCache.stats;
  if (stats.index.networkLoads !== before) {
    await renderDisk.getStats(policy);
  }
  // A borrowed cache entry stays in Resource. Worker serialization gives Scene its own upload bytes.
  port.postMessage({
    type: 'tile',
    buffer: tile.metadata,
    geometries: tile.geometries,
    metrics: stats,
  });
}

self.onmessage = ({ data }) => {
  if (data.type === 'initialize') {
    runtime.initialize(data);
  } else if (data.type === 'loadTile') {
    void loadForScene(data.url, data.port)
      .catch((error) => data.port.postMessage({ type: 'failure', message: String(error.stack ?? error) }))
      .finally(() => data.port.close());
  } else {
    void run(data).then(
      (result) => self.postMessage({ type: 'result', result }),
      (error) => self.postMessage({ type: 'failure', message: String(error.stack ?? error) })
    );
  }
};
