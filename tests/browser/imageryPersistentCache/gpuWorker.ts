/// <reference types="@webgpu/types" />
import { Cartesian3 } from '@cesium/core';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { SceneResourceCache } from '../../../src/render/resources/SceneResourceCache.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { readGlobeConfiguration } from '../../../src/shared/protocol/GlobeProtocol.js';
import { readImageryLayerConfiguration } from '../../../src/shared/protocol/ImageryProtocol.js';
import type { CacheStatistics } from '../../../src/shared/data/CacheData.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { TextureMipmapGenerator } from '../../../src/render/gpu/textures/TextureMipmapGenerator.js';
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
const scope = self as unknown as Scope;
let resume: (() => void) | undefined;
/**
 * @private Assert real native/owner state; no rendering or storage result is manufactured.
 */
function _check(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

/** Verify GPU-time byte fencing and cancelled native preparation using real Scene, IDB, HTTP and resource owners.
 * @param canvas Actual transferred surface.
 * @param origin Actual source HTTP service; its first stale image is red and later images are green.
 * @param partition Isolated persistent namespace.
 * @param scheme Explicit source coordinate system, sharing the same production lifecycle.
 * @returns Native pixels, pre-accept lease facts, stale retry and zero-ownership recovery evidence.
 * @throws Actual startup/native failure before the retained result boundary.
 */
async function run(
  canvas: OffscreenCanvas,
  origin: string,
  partition: string,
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
    applicationId: 'gpu-image-cache-acceptance',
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
  const imagery = new ImageryLayerCollection(
    backend,
    client,
    /** Real async layer failures must remain visible. */ (state) => {
      if (state.status === 'failed') {
        errors.push(state.error!.message);
      }
    },
    cache
  );
  globe.setImagery(imagery);
  scene.setSurface(globe);
  const policies = new Set<string>();
  let waiter: { resolve: () => void; reject: (error: unknown) => void } | undefined;
  let hold = true;
  const held: (() => void)[] = [];
  const originalPrepare = TextureMipmapGenerator.prototype.prepare;
  // Hold delivery of an actually prepared GPU/mipmap handle, preserving all original work and its lifetime.
  TextureMipmapGenerator.prototype.prepare = async function (options: Parameters<typeof originalPrepare>[0]) {
    const prepared = await originalPrepare.call(this, options);
    if (hold) {
      await new Promise<void>((resolve) => held.push(resolve));
    }
    return prepared;
  };
  const tasks = new FrameTasksRuntime(scene, {
    /** Resolve after a real committed frame, never a timer or old frame. */ sendMainFrameSignal() {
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
      /** Preserve native failure instead of waiting forever for progress. */ reportFrameError(error) {
        errors.push(String(error));
        waiter?.reject(error);
        waiter = undefined;
      },
    },
    scope,
    240
  );
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  /** Await one genuine Scene submission. */
  async function frame(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      waiter = { resolve, reject };
    });
    if (errors.length !== 0) {
      throw new Error(errors.join('\n'));
    }
  }
  /** Bound a real native lifecycle milestone. */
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
  /** Deliver the original prepared handles to their original consumers. */
  function release(): void {
    hold = false;
    for (const done of held) {
      done();
    }
    held.length = 0;
  }
  /** Read real cache facts through the original bounded direct protocol. */
  async function stats(): Promise<CacheStatistics> {
    const result = await cache.execute({ action: 'stats' });
    _check(result.action === 'stats', 'Actual cache stats action must be retained.');
    return result.value;
  }
  /** Create a new actual source with explicit coordinates and its persistent policy, created once per name. */
  async function add(id: number, name: string): Promise<void> {
    if (!policies.has(name)) {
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
        },
      })
    );
  }
  /** Permit the host to compare real compositor pixels at this lifecycle boundary. */
  async function phase(name: string): Promise<void> {
    scope.postMessage({ phase: name, evidence });
    await new Promise<void>((resolve) => {
      resume = resolve;
    });
  }
  try {
    scheduler.start();
    await add(1, 'stale');
    await until(() => held.length > 0, 'Actual mipmap/native preparation must be reached');
    const before = await stats();
    _check(
      before.writes === 0 && before.outstandingLeases! > 0,
      'Prepared but unconsumed bytes must retain a lease without early acceptance.'
    );
    evidence.held = { count: held.length, stats: before, resources: client.diagnostics };
    evidence.clear = await cache.execute({ action: 'clear', scope: { sourceId: 'stale' } });
    _check((await stats()).writes === 0, 'A physical fence must not accept the old bytes.');
    release();
    await until(
      () => imagery.snapshot().tilesLoaded && globe.snapshot().tilesLoaded,
      'False current must reacquire current bytes and converge without a permanent layer failure'
    );
    evidence.staleReady = { imagery: imagery.snapshot(), stats: await stats(), frames: scene.frameNumber };
    await phase('stale-ready');
    imagery.remove(1);
    hold = true;
    await add(2, 'cancel');
    await until(() => held.length > 0, 'New native work must be reached before cancellation');
    const pending = await stats();
    _check(pending.outstandingLeases! > 0, 'Cancelled case must own real borrowed bytes before removal.');
    imagery.remove(2);
    const cancelled = await stats();
    _check(
      cancelled.outstandingLeases === 0,
      'Removing the actual source must release its bytes before late GPU preparation returns.'
    );
    evidence.cancelled = { held: held.length, stats: cancelled };
    release();
    await until(
      () => imagery.snapshot().pendingImages === 0 && client.diagnostics.pending === 0,
      'Late original native results must retire after cancellation'
    );
    await add(3, 'cancel');
    await until(
      () => imagery.snapshot().tilesLoaded && globe.snapshot().tilesLoaded,
      'Same-device source recreation must recover after cancellation'
    );
    evidence.recovered = { imagery: imagery.snapshot(), stats: await stats() };
    await phase('recovered');
    const stable = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      groups: backend.bindGroups.getStats().createCount,
      frame: scene.frameNumber,
    };
    for (let turn = 0; turn < 30; turn++) {
      await frame();
    }
    _check(
      stable.buffers === backend.bufferCount &&
        stable.textures === backend.textureCount &&
        stable.groups === backend.bindGroups.getStats().createCount,
      'Stable cached frames must reuse GPU resources and bindings.'
    );
    evidence.stable = { ...stable, lastFrame: scene.frameNumber };
    imagery.destroy();
    globe.setImagery(undefined);
    globe.destroy();
    pipeline.setGlobe(undefined);
    await until(() => client.diagnostics.pending === 0, 'All resource/native tails must settle');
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
      finalStats.outstandingLeases === 0 && finalStats.pendingLeaseRequests === 0,
      'Actual cache ownership must reach zero.'
    );
    _check(
      backend.bufferCount === 0 && backend.textureCount === 0 && backend.resources.resourceCount === 0,
      'Actual GPU resources must retire.'
    );
    for (const value of [
      resources.pending,
      resources.remoteInFlight,
      resources.localInFlight,
      resources.ownedRequests,
      resources.admissionOutstanding,
    ]) {
      _check(value === 0, 'Actual request/publication accounting must reach zero.');
    }
    _check(errors.length === 0, 'No unexpected WebGPU or layer failure is allowed.');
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
    release();
    TextureMipmapGenerator.prototype.prepare = originalPrepare;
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
/** One real run plus explicit host pixel acknowledgements; it does not inject Scene commands or replacement frames. */
scope.onmessage = async (event) => {
  if (event.data.type === 'continue') {
    const done = resume;
    resume = undefined;
    done?.();
    return;
  }
  try {
    scope.postMessage(
      await run(event.data.canvas!, event.data.origin!, event.data.partition!, event.data.scheme!)
    );
  } catch (error) {
    scope.postMessage({ status: 'failed', failure: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
