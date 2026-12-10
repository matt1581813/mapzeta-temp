/// <reference types="@webgpu/types" />
import { Cartesian3 } from '@cesium/core';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { SceneResourceCache } from '../../../src/render/resources/SceneResourceCache.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { readGlobeConfiguration } from '../../../src/shared/protocol/GlobeProtocol.js';
import { readImageryLayerConfiguration } from '../../../src/shared/protocol/ImageryProtocol.js';
import type { CacheStatistics } from '../../../src/shared/data/CacheData.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ImageryTileDiscardPolicy } from '../../../src/render/globe/imagery/ImageryTileDiscardPolicy.js';
import { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import { ImageryLayerCollection } from '../../../src/render/features/imagery/ImageryLayerCollection.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { Scene } from '../../../src/render/scene/Scene.js';

interface Scope {
  onmessage:
    | ((
        event: MessageEvent<{
          canvas?: OffscreenCanvas;
          origin?: string;
          partition?: string;
          moduleUrl?: string;
          scheme?: 'geographic' | 'web-mercator';
          type?: string;
        }>
      ) => void)
    | null;
  postMessage(value: unknown): void;
  close(): void;
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}
interface PolicyModule {
  releaseReady(key: string): void;
  inspectPolicy(key: string): {
    calls: number;
    discarded: number;
    destroyed: number;
    bitmapWidth: number | undefined;
  };
}
const scope = self as unknown as Scope;
let resume: (() => void) | undefined;
/**
 * @private Assert actual production/native facts without manufacturing results.
 */
function _check(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

/** Verify actual decoded bitmap/cache ownership while a genuine application policy waits, cancels and recovers.
 * @param canvas Real transferred surface.
 * @param origin Actual PNG service.
 * @param partition Isolated retained IDB identity.
 * @param moduleUrl Actual receiver-local policy module.
 * @param scheme Real source coordinate system.
 * @returns GPU-before-ready counts, actual bitmap close, byte leases, compositor phases and final ownership evidence.
 * @throws Native startup failure before the retained result boundary.
 */
async function run(
  canvas: OffscreenCanvas,
  origin: string,
  partition: string,
  moduleUrl: string,
  scheme: 'geographic' | 'web-mercator'
): Promise<unknown> {
  const resource = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const opening = ResourceClient.connect(channel.port1, { publication: { maxPending: 1 } });
  resource.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 1 },
    [channel.port2]
  );
  const client = await opening;
  const cache = await SceneResourceCache.create(client, {
    applicationId: 'discard-ready-acceptance',
    partitionId: partition,
    enabled: true,
    ttlMs: 3600000,
    maxBytes: 8388608,
    maxEntries: 64,
    maxEntryBytes: 8388608,
    categories: {},
  });
  const scene = new Scene(
    [0, 0, 0, 1],
    {},
    {
      view: {
        destination: Cartesian3.fromDegrees(60, 20, 200000),
        orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
      },
    },
    512,
    384
  );
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 512, height: 384, clearColor: [0, 0, 0, 1] },
    scene.backgroundColor
  );
  const errors: string[] = [];
  const evidence: Record<string, unknown> = {};
  const globe = await GlobeSurface.create(
    backend,
    client,
    readGlobeConfiguration({ maximumScreenSpaceError: 100000 })
  );
  const ready = new Map<number, () => void>();
  const imagery = new ImageryLayerCollection(
    backend,
    client,
    /** Observe real source state; readiness is distinct from policy/image completion. */ (state) => {
      if (state.status === 'ready') {
        ready.get(state.id)?.();
      }
      if (state.status === 'failed') {
        errors.push(state.error!.message);
      }
    },
    cache
  );
  globe.setImagery(imagery);
  scene.setSurface(globe);
  const module = (await import(moduleUrl)) as PolicyModule;
  const policies = new Set<string>();
  let waiter: { resolve: () => void; reject: (error: unknown) => void } | undefined;
  let activeKey = '';
  let enteredBitmap: ImageBitmap | undefined;
  let textureCreates = 0;
  const originalEvaluate = ImageryTileDiscardPolicy.prototype.evaluate;
  const originalTexture = backend.createTextureResource.bind(backend);
  // Observe the real decoded input at the actual policy call; the original Promise and predicate remain unchanged.
  ImageryTileDiscardPolicy.prototype.evaluate = function (image, signal) {
    enteredBitmap = image;
    return originalEvaluate.call(this, image, signal);
  };
  backend.createTextureResource = function (options) {
    textureCreates++;
    return originalTexture(options);
  };
  const tasks = new FrameTasksRuntime(scene, {
    /** Native completed-frame notification; it never injects a frame. */ sendMainFrameSignal() {
      const current = waiter;
      waiter = undefined;
      current?.resolve();
    },
  });
  tasks.setMainFrameTasks(true, 1);
  const pipeline = new FramePipeline(backend, scene, tasks, client, undefined, globe);
  const scheduler = new FrameScheduler(
    pipeline,
    {
      /** Preserve actual frame/native failure and unblock the functional wait. */ reportFrameError(error) {
        errors.push(String(error));
        waiter?.reject(error);
        waiter = undefined;
      },
    },
    scope,
    240
  );
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  /** Await a genuine Scene submission. */
  async function frame(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      waiter = { resolve, reject };
    });
    if (errors.length !== 0) {
      throw new Error(errors.join('\n'));
    }
  }
  /** Bound a real owner transition, without timer-completed frames. */
  async function until(condition: () => boolean, label: string): Promise<void> {
    for (let turn = 0; turn < 900; turn++) {
      await frame();
      if (condition()) {
        return;
      }
    }
    throw new Error(
      label + ': ' + JSON.stringify({ imagery: imagery.snapshot(), resources: client.diagnostics })
    );
  }
  /** Read actual native counters through the original bounded protocol. */
  async function stats(): Promise<CacheStatistics> {
    const result = await cache.execute({ action: 'stats' });
    _check(result.action === 'stats', 'Actual statistics action must remain correlated.');
    return result.value;
  }
  /** Create an actual source/program while its separate policy readiness may remain pending. */
  async function add(id: number, key: string, name: string, hold: boolean): Promise<void> {
    activeKey = key;
    await policy(name);
    enteredBitmap = undefined;
    const prepared = new Promise<void>((resolve) => ready.set(id, resolve));
    imagery.create(
      id,
      readImageryLayerConfiguration({
        source: {
          type: 'url-template',
          url: origin + '/' + name + '/' + scheme + '/{z}/{x}/{y}.png',
          tilingScheme: scheme,
          maximumLevel: 0,
          httpCache: 'no-store',
          cache: name,
          tileDiscardPolicyModule: { url: moduleUrl, options: { key, mode: 'none', hold } },
        },
      })
    );
    await prepared;
    ready.delete(id);
  }
  /** Create each named imagery policy once, through the same Scene registry the Viewer uses. */
  async function policy(name: string): Promise<void> {
    if (policies.has(name)) {
      return;
    }
    policies.add(name);
    await cache.execute({
      action: 'createPolicy',
      definition: {
        id: name,
        category: 'imagery',
        authPartition: 'public',
        contentRevision: '1',
        key: { ignoreQuery: [], headers: [] },
      },
    });
  }
  /** Let the host capture actual compositor output. */
  async function phase(name: string): Promise<void> {
    scope.postMessage({ phase: name, evidence });
    await new Promise<void>((resolve) => {
      resume = resolve;
    });
  }
  try {
    scheduler.start();
    await until(
      () => globe.snapshot().tilesLoaded,
      'Initial native terrain must complete before image-allocation observation'
    );
    textureCreates = 0;
    await add(1, 'first', 'first', true);
    await until(() => enteredBitmap !== undefined, 'Real decoded bitmap must reach waiting policy');
    const firstBitmap = enteredBitmap!;
    const before = await stats();
    const frameBefore = scene.frameNumber;
    _check(
      before.writes === 0 && before.outstandingLeases === 1,
      'Waiting decoded bytes must not be accepted or released early.'
    );
    _check(
      textureCreates === 0 && module.inspectPolicy(activeKey).calls === 0,
      'An unready policy must not create textures, mipmaps or evaluate its predicate.'
    );
    for (let turn = 0; turn < 15; turn++) {
      await frame();
    }
    _check(
      scene.frameNumber > frameBefore && firstBitmap.width > 0 && textureCreates === 0,
      'Real new frames continue while the original decoded bitmap is owned and GPU preparation waits.'
    );
    evidence.firstHeld = {
      stats: before,
      textureCreates,
      bitmapWidth: firstBitmap.width,
      frameBefore,
      frameAfter: scene.frameNumber,
      policy: module.inspectPolicy(activeKey),
    };
    module.releaseReady('first');
    await until(
      () => imagery.snapshot().tilesLoaded && globe.snapshot().tilesLoaded,
      'Actual readiness must release original image preparation'
    );
    const firstStats = await stats();
    _check(
      firstStats.writes > 0 && firstStats.outstandingLeases === 0,
      'Real valid GPU-consumed bytes must persist after readiness.'
    );
    evidence.firstReady = { stats: firstStats, textureCreates, imagery: imagery.snapshot() };
    await phase('first-ready');
    imagery.remove(1);
    await until(
      () => imagery.snapshot().pendingImages === 0 && client.diagnostics.pending === 0,
      'First source must really retire before cancellation test'
    );
    const texturesBefore = textureCreates;
    await add(2, 'cancel', 'cancel', true);
    await until(() => enteredBitmap !== undefined, 'Actual cancellation bitmap must enter unready policy');
    const cancelledBitmap = enteredBitmap!;
    const cancelBefore = await stats();
    _check(
      cancelBefore.outstandingLeases === 1 && textureCreates === texturesBefore,
      'Pending policy must retain actual bytes without allocating image GPU resources.'
    );
    imagery.remove(2);
    await until(
      () => imagery.snapshot().pendingImages === 0 && client.diagnostics.pending === 0,
      'Cancellation cannot wait for unresolved application readiness'
    );
    const cancelAfter = await stats();
    _check(
      cancelAfter.outstandingLeases === 0 && cancelledBitmap.width === 0,
      'Cancellation must release actual bytes and close the actual decoded bitmap before readiness.'
    );
    _check(
      cancelAfter.writes === firstStats.writes && textureCreates === texturesBefore,
      'Cancelled missing consumer must never persist or upload.'
    );
    evidence.cancelled = {
      before: cancelBefore,
      after: cancelAfter,
      bitmapWidth: cancelledBitmap.width,
      textureCreates,
      textureCreatesBefore: texturesBefore,
      policy: module.inspectPolicy('cancel'),
    };
    module.releaseReady('cancel');
    for (let turn = 0; turn < 6; turn++) {
      await frame();
    }
    _check(
      module.inspectPolicy('cancel').calls === 0 &&
        module.inspectPolicy('cancel').destroyed === 1 &&
        textureCreates === texturesBefore,
      'Late application readiness must not resurrect its retired source.'
    );
    await add(3, 'recovery', 'cancel', false);
    await until(
      () => imagery.snapshot().tilesLoaded && globe.snapshot().tilesLoaded,
      'Same-device recreation must recover'
    );
    evidence.recovered = {
      stats: await stats(),
      imagery: imagery.snapshot(),
      policy: module.inspectPolicy('recovery'),
    };
    await phase('recovered');
    imagery.destroy();
    globe.setImagery(undefined);
    globe.destroy();
    pipeline.setGlobe(undefined);
    await until(() => client.diagnostics.pending === 0, 'Actual late resource tails must finish');
    for (let turn = 0; turn < 3; turn++) {
      await frame();
    }
    const finalStats = await stats();
    const resources = client.diagnostics;
    evidence.end = {
      stats: finalStats,
      resources,
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      registry: backend.resources.resourceCount,
      frames: scene.frameNumber,
      submissions: backend.frameSubmissionSerial,
      errors,
    };
    _check(
      finalStats.outstandingLeases === 0 &&
        finalStats.pendingLeaseRequests === 0 &&
        backend.bufferCount === 0 &&
        backend.textureCount === 0 &&
        backend.resources.resourceCount === 0,
      'All actual GPU/byte owners must retire.'
    );
    for (const value of [
      resources.pending,
      resources.remoteInFlight,
      resources.localInFlight,
      resources.ownedRequests,
      resources.admissionOutstanding,
    ]) {
      _check(value === 0, 'Request/publication accounting must settle.');
    }
    _check(errors.length === 0, 'No unexpected native/frame failure.');
    return { status: 'passed', scheme, evidence };
  } catch (error) {
    return {
      status: 'failed',
      scheme,
      failure: error instanceof Error ? error.stack : String(error),
      evidence,
      current: { globe: globe.snapshot(), imagery: imagery.snapshot(), resources: client.diagnostics },
      errors,
    };
  } finally {
    ImageryTileDiscardPolicy.prototype.evaluate = originalEvaluate;
    scheduler.destroy();
    tasks.destroy();
    imagery.destroy();
    globe.destroy();
    await cache.destroy();
    client.destroy();
    resource.terminate();
    backend.destroy();
  }
}
/** One actual run and explicit compositor acknowledgements; all engine scheduling remains production code. */
scope.onmessage = async (event) => {
  if (event.data.type === 'continue') {
    const done = resume;
    resume = undefined;
    done?.();
    return;
  }
  try {
    scope.postMessage(
      await run(
        event.data.canvas!,
        event.data.origin!,
        event.data.partition!,
        event.data.moduleUrl!,
        event.data.scheme!
      )
    );
  } catch (error) {
    scope.postMessage({ status: 'failed', failure: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
