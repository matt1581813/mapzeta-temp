import assert from 'node:assert/strict';
import test from 'node:test';
import { Matrix4 } from '@cesium/core';
import { NanitePagePool } from '../../../src/render/features/virtualGeometry/unified/NanitePagePool.js';
import { NaniteSceneTable } from '../../../src/render/features/virtualGeometry/unified/NaniteSceneTable.js';
import { MznPageStreamer } from '../../../src/render/features/virtualGeometry/unified/streaming/MznPageStreamer.js';
import { NaniteSvtBank } from '../../../src/render/features/virtualGeometry/unified/textures/svt/NaniteSvtBank.js';
import {
  promoteMaterial,
  type NaniteTexturePromoteContext,
} from '../../../src/render/features/virtualGeometry/unified/textures/NaniteTexturePromoter.js';
import {
  createMaterialEntry,
  resolveMaterialBackendPlan,
} from '../../../src/render/features/virtualGeometry/unified/textures/NaniteTextureRouting.js';
import { fetchCachedBytes } from '../../../src/render/resources/fetchCachedBytes.js';
import type { CacheBinding } from '../../../src/render/resources/CacheByteClient.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { MznAssetStore } from '../../../src/resource/loaders/nanite/mzn/MznAssetStore.js';
import { DEFAULT_TRANSIENT_RETRY_POLICY } from '../../../src/shared/data/RequestRetryPolicy.js';
import { ResourceRequestError } from '../../../src/shared/data/ResourceRequest.js';
import type {
  MznMeshDirectoryView,
  MznPageDirectoryEntry,
  MznPrepackedPage,
} from '../../../src/shared/nanite/MznFormat.js';
import type { MznFetchPagesResult } from '../../../src/shared/nanite/MznProtocol.js';
import { SVT_FB_STRIDE, SVT_TILE_BC_PACKET_BYTES } from '../../../src/shared/textures/SvtTypes.js';
import { createNativeGeometryBackingFixture } from '../nativeGeometryBackingFixture.js';

function makeDummyPrepackedPage(
  globalPageId: number,
  meshIndex: number,
  localPageIndex: number
): MznPrepackedPage {
  const chunkWords = new Uint32Array(new ArrayBuffer(4096 * 4));
  chunkWords[0] = 1;
  return {
    globalPageId,
    meshIndex,
    localPageIndex,
    chunkCount: 1,
    clusterCount: 1,
    totalVertices: 8,
    totalTriangles: 12,
    compressedBytes: 64,
    fromCache: false,
    decodeMs: 0.1,
    chunkWords,
    chunkUsedWords: new Uint32Array(new ArrayBuffer(4)).fill(16),
    clusterChunkIndex: new Uint16Array(new ArrayBuffer(2)),
    clusterWordOffset: new Uint16Array(new ArrayBuffer(2)),
    clusterVertexCount: new Uint16Array(new ArrayBuffer(2)).fill(8),
    clusterTriangleCount: new Uint16Array(new ArrayBuffer(2)).fill(12),
    clusterLodLevel: new Uint8Array(new ArrayBuffer(1)).fill(localPageIndex === 0 ? 1 : 0),
    clusterBounds: new Float32Array([-1, -1, -1, 1, 1, 1]),
  };
}

test('fetchCachedBytes retries transient cache-binding failures up to 2x, fast-fails 404, and passes shared retry policy to direct fetch', async () => {
  // 1. Direct resources.fetch path receives DEFAULT_TRANSIENT_RETRY_POLICY.
  const capturedDirect: Record<string, unknown>[] = [];
  const directResources = {
    fetch(req: Record<string, unknown>) {
      capturedDirect.push(req);
      return {
        id: 1,
        promise: Promise.resolve(new Uint8Array([1, 2, 3, 4]).buffer),
        cancel() {},
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  const directRes = await fetchCachedBytes({
    resources: directResources,
    url: 'https://example.test/direct.bin',
  });
  assert.equal(directRes.buffer.byteLength, 4);
  assert.equal(capturedDirect.length, 1);
  assert.equal(capturedDirect[0]!.retryAttempts, DEFAULT_TRANSIENT_RETRY_POLICY.retryAttempts);
  assert.equal(capturedDirect[0]!.retryCallback, DEFAULT_TRANSIENT_RETRY_POLICY.retryCallback);

  // 2. CacheBinding path retries 503 twice and succeeds on attempt #3.
  let transientAttempts = 0;
  const transientCache: CacheBinding = {
    requestOperation() {
      transientAttempts++;
      if (transientAttempts < 3) {
        return {
          id: transientAttempts,
          promise: Promise.reject(new ResourceRequestError(503)),
          cancel() {},
          setPriority() {},
        };
      }
      return {
        id: transientAttempts,
        promise: Promise.resolve(new Blob([new Uint8Array([9, 8, 7])])),
        cancel() {},
        setPriority() {},
      };
    },
    accept() {},
    reject() {},
    release() {},
  } as unknown as CacheBinding;

  const retried = await fetchCachedBytes({
    resources: directResources,
    cacheBinding: transientCache,
    url: 'https://example.test/transient.bin',
  });
  assert.equal(transientAttempts, 3);
  assert.equal(retried.buffer.byteLength, 3);

  // 3. CacheBinding path fast-fails HTTP 404 without retrying.
  let attempts404 = 0;
  const cache404: CacheBinding = {
    requestOperation() {
      attempts404++;
      return {
        id: attempts404,
        promise: Promise.reject(new ResourceRequestError(404)),
        cancel() {},
        setPriority() {},
      };
    },
    accept() {},
    reject() {},
    release() {},
  } as unknown as CacheBinding;

  await assert.rejects(
    fetchCachedBytes({
      resources: directResources,
      cacheBinding: cache404,
      url: 'https://example.test/missing.bin',
    }),
    (err: unknown) => err instanceof ResourceRequestError && err.statusCode === 404
  );
  assert.equal(attempts404, 1);
});

test('MznAssetStore retries transient 503 up to 2x and fails immediately with ResourceRequestError(404) on 404', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const store = new MznAssetStore();
  t.after(() => store.clear());

  // 1. HTTP 404 on manifest fails on attempt 1 with exact ResourceRequestError(404).
  let calls404 = 0;
  globalThis.fetch = (async () => {
    calls404++;
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;

  await assert.rejects(
    store.execute(
      { action: 'openAsset', manifestUrl: 'https://example.test/missing.mzn.json' },
      undefined,
      new AbortController().signal
    ),
    (err: unknown) => err instanceof ResourceRequestError && err.statusCode === 404
  );
  assert.equal(calls404, 1);

  // 2. Transient 503 retries twice (3 total attempts) before surfacing ResourceRequestError(503).
  let calls503 = 0;
  globalThis.fetch = (async () => {
    calls503++;
    return new Response(null, { status: 503 });
  }) as unknown as typeof fetch;

  await assert.rejects(
    store.execute(
      { action: 'openAsset', manifestUrl: 'https://example.test/flaky.mzn.json' },
      undefined,
      new AbortController().signal
    ),
    (err: unknown) => err instanceof ResourceRequestError && err.statusCode === 503
  );
  assert.equal(calls503, 3);
});

test('MznPageStreamer circuit-breaks 404 pages, isolates partial failures, backs off transient errors, and ignores aborts', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(fixture.close);

  const pool = await NanitePagePool.create(fixture.backend, { maxBytes: 8 * 1024 * 1024, initialBanks: 1 });
  const scene = NaniteSceneTable.create(fixture.backend, { maxBanks: pool.geometry.maxBanks });

  const requestedIds: number[][] = [];
  let mode: '404' | 'partial' | '503' | 'abort' = '404';
  const mockResources = {
    mzn(req: { readonly action: string; readonly globalPageIds?: readonly number[] }) {
      const ids = [...(req.globalPageIds ?? [])];
      requestedIds.push(ids);
      let promise: Promise<unknown>;
      if (mode === '404') {
        promise = Promise.reject(new ResourceRequestError(404));
      } else if (mode === '503') {
        promise = Promise.reject(new ResourceRequestError(503));
      } else if (mode === 'abort') {
        promise = Promise.reject(new DOMException('Cancelled', 'AbortError'));
      } else {
        const res: MznFetchPagesResult = {
          action: 'fetchPages',
          assetId: 'mzn_test',
          pages: [makeDummyPrepackedPage(1, 0, 1)],
          failedPages: [{ globalPageId: 2, permanent: true }],
          networkBytes: 64,
          cacheHitBytes: 0,
          httpRequests: 2,
          coalescedRequests: 0,
        };
        promise = Promise.resolve(res);
      }
      return { id: requestedIds.length, promise, cancel() {}, setPriority() {} };
    },
  } as unknown as ResourceClient;

  let serial = 1;
  const streamer = new MznPageStreamer({
    resources: mockResources,
    pool,
    scene,
    isClosed: () => false,
    nextSubmissionSerial: () => serial++,
    recordPickSlots: () => {},
    clearPickSlots: () => {},
    markReselectAndFeedback: () => {},
  });

  try {
    const rootPage = makeDummyPrepackedPage(0, 0, 0);
    const rootKey = streamer.allocatePageKey();
    const rootHandle = pool.installPrepackedPage(streamer.pageOwner, rootKey, rootPage)!;
    const dirPages: MznPageDirectoryEntry[] = [0, 1, 2, 3].map((p) => ({
      globalPageId: p,
      meshIndex: 0,
      localPageIndex: p,
      packIndex: p === 0 ? 0xffff : p,
      byteOffset: 0,
      compressedBytes: 64,
      uncompressedBytes: 128,
      clusterCount: 1,
      codecId: 0,
      gpuChunkCount: 1,
      lodLevel: p === 0 ? 1 : 0,
      mortonKey24: 0,
    }));
    const nodeBuf = new ArrayBuffer(4 * 16 * 4);
    const clusterLodBuf = new ArrayBuffer(4 * 6 * 4);
    const meshDir: MznMeshDirectoryView = {
      meshIndex: 0,
      nodeCount: 1,
      rootCount: 1,
      clusterCount: 4,
      localPageCount: 4,
      groupCount: 1,
      partCount: 1,
      parentCount: 0,
      groupPageLinkCount: 1,
      locationCount: 0,
      parentClusterCount: 0,
      levelCount: 2,
      nodeWords: new Uint32Array(nodeBuf),
      nodeFloats: new Float32Array(nodeBuf),
      roots: new Uint32Array([0]),
      clusterLodWords: new Uint32Array(clusterLodBuf),
      clusterLodFloats: new Float32Array(clusterLodBuf),
      pageClusterOffsets: new Uint32Array([0, 1, 2, 3, 4]),
      groups: new Uint32Array([0, 1, 0, 1, 0, 0]),
      groupPageList: new Uint32Array([0]),
      parts: new Uint32Array([0, 0, 1, 1, 0, 0]),
      partLocations: new Uint32Array(0),
      parents: new Uint32Array(0),
      parentClusters: new Uint32Array(0),
    };
    const res = scene.registerMznResource(meshDir);
    scene.setPageResidency(res, 0, rootHandle.clusterSlots);
    const inst = scene.addInstance(res, { modelMatrix: Matrix4.IDENTITY });

    streamer.registerMesh({
      modelId: 1,
      assetId: 'mzn_test',
      instanceId: inst.instanceId,
      meshIndex: 0,
      key: 'm0',
      materialName: 'mat0',
      resource: res,
      pages: dirPages,
      rootPageKey: rootKey,
      rootHandle,
      cullMode: 0,
      blend: false,
      coalesceTargetBytes: 256 * 1024,
      sourceTriangles: 48,
      rootTriangles: 12,
      levelCount: 2,
    });

    // 1. HTTP 404 permanently circuit-breaks page 3 immediately.
    mode = '404';
    streamer.recordPageDemand(inst.instanceId, 3, true, false, 100);
    streamer.applyFeedback(serial);
    await new Promise<void>((r) => setTimeout(r, 10));
    assert.equal(requestedIds.length, 1);
    assert.deepEqual(requestedIds[0], [3]);

    const diag404 = streamer.inspectDiagnostics('pages', false);
    assert.equal(diag404.primitives[0]!.pageStates[3], '5');
    assert.equal(diag404.recentTransfers[0]!.ok, false);

    // Demanding page 3 again issues 0 requests.
    streamer.recordPageDemand(inst.instanceId, 3, true, false, 100);
    streamer.applyFeedback(serial + 1);
    await new Promise<void>((r) => setTimeout(r, 10));
    assert.equal(requestedIds.length, 1, '404 circuit-broken page must not re-fetch');

    // 2. Partial batch reply installs valid page 1 while permanently circuit-breaking failed page 2.
    mode = 'partial';
    streamer.recordPageDemand(inst.instanceId, 1, true, false, 90);
    streamer.recordPageDemand(inst.instanceId, 2, true, false, 80);
    streamer.applyFeedback(serial + 2);
    await new Promise<void>((r) => setTimeout(r, 10));
    streamer.drainPendingInstalls();
    assert.equal(requestedIds.length, 2);
    assert.equal(streamer.inspectDiagnostics('pages', false).residentPages, 2, 'Page 1 must install');

    // Demanding page 2 again issues 0 requests because partial failure marked it permanent.
    streamer.recordPageDemand(inst.instanceId, 2, true, false, 80);
    streamer.applyFeedback(serial + 3);
    await new Promise<void>((r) => setTimeout(r, 10));
    assert.equal(requestedIds.length, 2, 'Permanently failed page from partial reply must not re-fetch');

    // 3. evictAllDetailPages resets failure state so page 3 can be retried; AbortError never penalizes; 503 backs off.
    streamer.evictAllDetailPages();
    mode = 'abort';
    streamer.recordPageDemand(inst.instanceId, 3, true, false, 100);
    streamer.applyFeedback(serial + 4);
    await new Promise<void>((r) => setTimeout(r, 10));
    assert.equal(requestedIds.length, 3);

    // Immediately re-demanding after AbortError succeeds in dispatching (not cooled down).
    mode = '503';
    streamer.recordPageDemand(inst.instanceId, 3, true, false, 100);
    streamer.applyFeedback(serial + 5);
    await new Promise<void>((r) => setTimeout(r, 10));
    assert.equal(requestedIds.length, 4);

    // Immediately re-demanding after 503 is suppressed by exponential backoff cooldown.
    streamer.recordPageDemand(inst.instanceId, 3, true, false, 100);
    streamer.applyFeedback(serial + 6);
    await new Promise<void>((r) => setTimeout(r, 10));
    assert.equal(requestedIds.length, 4, '503 transient failure must suppress immediate hot retry');
  } finally {
    streamer.destroy();
    scene.destroy();
    pool.destroy();
  }
});

test('NaniteTexturePromoter circuit-breaks 404 tiers without blocking lower tiers, backs off transient errors, and ignores aborts', async () => {
  const reg = {
    name: 'stone_mat',
    albedoMips: [
      { mip: 1, width: 2048, height: 2048, format: 'bc7-srgb' as const, url: 'https://example.test/2048.dds' },
      { mip: 0, width: 4096, height: 4096, format: 'bc7-srgb' as const, url: 'https://example.test/4096.dds' },
    ],
    preferCompressed: true,
    initialMaxDimension: 512,
    targetMaxDimension: 4096,
  };
  const plan = resolveMaterialBackendPlan(reg, {
    bcSupported: true,
    activeSvtBank: undefined,
    activeSvtCount: 0,
    currentArrayMode: 'bc7-bc5',
    hasStandardPbrMaterials: false,
  });
  const entry = createMaterialEntry(0, reg, plan, 4096);
  entry.loading = false;
  entry.residentDimension = 512;

  const fetchedUrls: string[] = [];
  let behavior: '404' | '503' | 'abort' | 'ok' = '404';
  const makeDds = (dim: number): ArrayBuffer => {
    const blocks = Math.max(1, dim / 4);
    const buf = new ArrayBuffer(148 + blocks * blocks * 16);
    const dv = new DataView(buf);
    dv.setUint32(0, 0x20534444, true);
    dv.setUint32(4, 124, true);
    dv.setUint32(12, dim, true);
    dv.setUint32(16, dim, true);
    dv.setUint32(28, 1, true);
    dv.setUint32(84, 0x30315844, true);
    dv.setUint32(128, 99, true); // DXGI_FORMAT_BC7_UNORM_SRGB
    return buf;
  };

  let activeTracking = 0;
  let completedCount = 0;
  const ctx = {
    array: {
      hasFramePump: false,
      dimension: 2048,
      layers: 1,
      cancelPendingResize() {},
      resizeSync() {},
      uploadBcSlicesSync() {},
      enqueueUpload() {},
    },
    fetcher: {
      async fetchRaw(url: string) {
        fetchedUrls.push(url);
        if (behavior === '404') {
          throw new ResourceRequestError(404);
        }
        if (behavior === '503') {
          throw new ResourceRequestError(503);
        }
        if (behavior === 'abort') {
          throw new DOMException('Cancelled', 'AbortError');
        }
        return {
          fromCache: false,
          toArrayBuffer: async () => makeDds(2048),
          toImageBitmap: async () => ({}) as ImageBitmap,
          release() {},
        };
      },
    },
    isDestroyed: () => false,
    writeAndFlushUniform: () => {},
    onUpgradeSvtNtcHighRes: () => {},
    getNtcDecoder: () => undefined,
    enqueueNtcDecodeJob: () => {},
    onPromotionStarted: () => {
      activeTracking++;
    },
    onPromotionCompleted: () => {
      completedCount++;
    },
    finishPromotionTracking: () => {
      activeTracking--;
    },
  } as unknown as NaniteTexturePromoteContext;

  // 1. 404 at 4096 trips failedPromotionMinDim = 4096; repeat 4096 call is skipped.
  behavior = '404';
  await promoteMaterial(ctx, entry, 4096, 1000);
  assert.equal(entry.failedPromotionMinDim, 4096);
  assert.equal(activeTracking, 0);
  assert.equal(fetchedUrls.length, 1);

  await promoteMaterial(ctx, entry, 4096, 5000);
  assert.equal(fetchedUrls.length, 1, '404 tier must not re-fetch');

  // 2. AbortError at 2048 does NOT penalize failure count or cooldown.
  behavior = 'abort';
  await promoteMaterial(ctx, entry, 2048, 5000);
  assert.equal(entry.promotionFailureCount, 0);
  assert.equal(entry.promotionCooldownUntilMs, 0);
  assert.equal(fetchedUrls.length, 2);

  // 3. Transient 503 at 2048 applies exponential backoff (1500ms, 3000ms) and circuit-breaks on 3rd failure.
  behavior = '503';
  await promoteMaterial(ctx, entry, 2048, 5000);
  assert.equal(entry.promotionFailureCount, 1);
  assert.equal(entry.promotionCooldownUntilMs, 6500);
  assert.equal(fetchedUrls.length, 3);

  // Inside cooldown window -> skipped.
  await promoteMaterial(ctx, entry, 2048, 6000);
  assert.equal(fetchedUrls.length, 3);

  // After cooldown -> 2nd failure sets +3000ms backoff.
  await promoteMaterial(ctx, entry, 2048, 6500);
  assert.equal(entry.promotionFailureCount, 2);
  assert.equal(entry.promotionCooldownUntilMs, 9500);
  assert.equal(fetchedUrls.length, 4);

  // Succeeding at 2048 after cooldown resets promotionFailureCount while keeping failedPromotionMinDim = 4096!
  behavior = 'ok';
  await promoteMaterial(ctx, entry, 2048, 9500);
  assert.equal(completedCount, 1);
  assert.equal(entry.residentDimension, 2048);
  assert.equal(entry.promotionFailureCount, 0);
  assert.equal(entry.promotionCooldownUntilMs, 0);
  assert.equal(entry.failedPromotionMinDim, 4096);
});

test('NaniteSvtBank circuit-breaks 404 and truncated tiles, backs off 503, and resets on clearPhysicalPool', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);

  const origQueue = fixture.backend.device.queue;
  const wrappedDevice = new Proxy(fixture.backend.device, {
    get(target, prop) {
      if (prop === 'createTexture') {
        return (desc: GPUTextureDescriptor) =>
          ({ label: desc.label ?? '', createView: () => ({}), destroy: () => {} }) as unknown as GPUTexture;
      }
      if (prop === 'createSampler') {
        return () => ({}) as unknown as GPUSampler;
      }
      if (prop === 'createCommandEncoder') {
        return () => ({
          copyTextureToTexture: () => {},
          copyBufferToBuffer: () => {},
          clearBuffer: () => {},
          finish: () => ({}),
        });
      }
      if (prop === 'queue') {
        return {
          ...origQueue,
          writeBuffer: origQueue.writeBuffer.bind(origQueue),
          writeTexture: () => {},
          submit: () => {},
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  const backend = new Proxy(fixture.backend, {
    get(target, prop) {
      if (prop === 'device') {
        return wrappedDevice;
      }
      if (prop === 'createTextureResource') {
        return (desc: GPUTextureDescriptor) => wrappedDevice.createTexture(desc);
      }
      if (prop === 'releaseTextureResource') {
        return (tex: GPUTexture) => tex.destroy();
      }
      if (prop === 'supportedTextureCompressions') {
        return { bc: true, astc: false, etc2: false };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  }) as unknown as typeof fixture.backend;

  const fetchedUrls: string[] = [];
  const mockResources = {
    fetch(req: { readonly url: string }) {
      fetchedUrls.push(req.url);
      if (req.url.includes('_0_0.bin')) {
        return { id: 1, promise: Promise.reject(new ResourceRequestError(404)), cancel() {}, setPriority() {} };
      }
      if (req.url.includes('_1_0.bin')) {
        // Truncated payload (< SVT_TILE_BC_PACKET_BYTES) must circuit-break permanently.
        return { id: 2, promise: Promise.resolve(new ArrayBuffer(16)), cancel() {}, setPriority() {} };
      }
      if (req.url.includes('_2_0.bin')) {
        return { id: 3, promise: Promise.reject(new ResourceRequestError(503)), cancel() {}, setPriority() {} };
      }
      return {
        id: 4,
        promise: Promise.resolve(new ArrayBuffer(SVT_TILE_BC_PACKET_BYTES)),
        cancel() {},
        setPriority() {},
      };
    },
  } as unknown as ResourceClient;

  const svt = await NaniteSvtBank.create(backend, mockResources, 'bc7-bc5', undefined, 256);
  try {
    svt.registerMaterial({
      slot: 0,
      name: 'svt_mat',
      sourceFormat: 'bc7-bc5',
      virtualDimension: 4096,
      baseColorFactor: [1, 1, 1, 1],
      roughnessFactor: 0.8,
      metallicFactor: 0,
      doubleSided: false,
      uvScaleOffset: [1, 1, 0, 0],
      tileUrlTemplate: 'https://example.test/t_{mip}_{tx}_{ty}.bin',
      cacheBinding: undefined,
    });
    svt.markMaterialTailReady(0);

    // Request 4K (ptMip 1 => offset 4096) tiles (0,0)[404], (1,0)[truncated], (2,0)[503].
    const fb = new Uint32Array(SVT_FB_STRIDE);
    fb[4096 + 0] = 32;
    fb[4096 + 1] = 32;
    fb[4096 + 2] = 32;
    const invokeFeedback = (
      svt as unknown as { _onFeedbackDataReady: (data: Uint32Array, limit: number) => void }
    )._onFeedbackDataReady.bind(svt);

    invokeFeedback(fb, 1);
    await new Promise<void>((r) => setTimeout(r, 20));
    assert.equal(fetchedUrls.length, 3);

    // Next feedback tick must issue 0 requests: 404 & truncated are permanently fused, 503 is in 1.5s backoff.
    invokeFeedback(fb, 1);
    await new Promise<void>((r) => setTimeout(r, 20));
    assert.equal(fetchedUrls.length, 3, '404, truncated, and cooled-down 503 tiles must not hot-retry');

    // Clearing physical pool resets cooldowns/circuit-breakers so tiles can be re-requested.
    svt.clearPhysicalPool();
    invokeFeedback(fb, 1);
    await new Promise<void>((r) => setTimeout(r, 20));
    assert.equal(fetchedUrls.length, 6, 'clearPhysicalPool must reset tile failure circuit-breakers');
  } finally {
    svt.destroy();
  }
});
