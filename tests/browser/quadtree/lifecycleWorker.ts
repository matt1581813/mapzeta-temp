/// <reference types="@webgpu/types" />
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { readGlobeConfiguration } from '../../../src/shared/protocol/GlobeProtocol.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { Scene } from '../../../src/render/scene/Scene.js';

interface Scope {
  onmessage: ((event: MessageEvent<{ canvas: OffscreenCanvas }>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}
const scope = self as unknown as Scope;
/** Native transport seam only: computation/transfer use the formal Resource Worker, and rendering uses the real product implementation. */
class DelayedPort implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  holding = false;
  readonly held: MessageEvent<unknown>[] = [];
  constructor(private readonly native: MessagePort) {}
  /** Pass all actual commands/transfers to the native port without changing resource operations. */
  postMessage(value: unknown, transfer: Transferable[] = []): void {
    this.native.postMessage(value, transfer);
  }
  /** Hold only already-transferred ellipsoid results when the test explicitly requests it. */
  start(): void {
    this.native.onmessage = (event) => {
      const value = event.data as { type: string; operation?: string };
      if (this.holding && value.type === 'result' && value.operation === 'ellipsoid') {
        this.held.push(event);
      } else {
        this.onmessage?.(event);
      }
    };
    this.native.onmessageerror = (event) => this.onmessageerror?.(event);
    this.native.start();
  }
  /** Deliver retained real messages after cancellation/destruction, without fabricating a resource result. */
  flush(): void {
    this.holding = false;
    for (const event of this.held) {
      this.onmessage?.(event);
    }
    this.held.length = 0;
  }
  /** Actual owner teardown closes the native port. */
  close(): void {
    this.native.close();
  }
}
/** Test assertion only; product code is not replaced by this helper. */
function check(value: unknown, message: string): asserts value {
  if (!value) {
    throw new Error(message);
  }
}
/** Exercise the ordinary production owners with one native request, one publication reservation and one logical request. */
async function run(canvas: OffscreenCanvas) {
  const resource = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const relay = new DelayedPort(channel.port1);
  const opening = ResourceClient.connect(relay, { publication: { maxPending: 1 }, maximumRequests: 1 });
  resource.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 1 },
    [channel.port2]
  );
  const client = await opening;
  const scene = new Scene(
    [0, 0, 0, 1],
    {},
    {
      view: {
        destination: { x: 3 * 6378137, y: 0, z: 0 },
        orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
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
  let waiter: { remaining: number; resolve: () => void; reject: (error: unknown) => void } | undefined;
  let globe: GlobeSurface | undefined;
  let openingGlobe: Promise<GlobeSurface> | undefined;
  let creationResolved = false;
  let creationError: unknown;
  const tasks = new FrameTasksRuntime(scene, {
    /** Resolve waits only after actual native submit. */ sendMainFrameSignal() {
      if (waiter !== undefined && --waiter.remaining === 0) {
        const ready = waiter;
        waiter = undefined;
        ready.resolve();
      }
    },
  });
  tasks.setMainFrameTasks(true, 1);
  const pipeline = new FramePipeline(backend, scene, tasks, client);
  const scheduler = new FrameScheduler(
    pipeline,
    {
      /** Surface the original stopped-frame error and unblock this test's waiter. */ reportFrameError(
        error
      ) {
        errors.push(String(error));
        waiter?.reject(error);
        waiter = undefined;
      },
    },
    scope,
    240
  );
  /** Await real frame completions; no timer renders or polls the Scene. */
  async function frames(count: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      waiter = { remaining: count, resolve, reject };
    });
  }
  /** A finite functional condition wait, always allowing the current pose/configuration to run through two real frames first. */
  async function until(condition: () => boolean, label: string): Promise<void> {
    await frames(2);
    for (let i = 0; i < 240; i++) {
      if (creationError !== undefined) {
        throw creationError;
      }
      if (condition()) {
        return;
      }
      await frames(1);
    }
    throw new Error(
      label + ': ' + JSON.stringify({ globe: globe?.snapshot(), resources: client.diagnostics })
    );
  }
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  backend.device.pushErrorScope('validation');
  let errorScope = true;
  try {
    relay.holding = true;
    openingGlobe = GlobeSurface.create(backend, client, readGlobeConfiguration({}));
    void openingGlobe.then(
      (value) => {
        creationResolved = true;
        pipeline.setGlobe(value);
      },
      (error) => {
        creationError = error;
      }
    );
    scheduler.start();
    await until(() => relay.held.length > 0, 'initial real terrain result must be held');
    check(creationResolved, 'surface creation must not await its root terrain results');
    globe = await openingGlobe;
    check(!globe.snapshot().tilesLoaded, 'startup must not claim loaded before actual root publication');
    evidence.asyncStartup = {
      created: creationResolved,
      held: relay.held.length,
      globe: globe.snapshot(),
      frames: scene.frameNumber,
    };
    relay.flush();
    await until(
      () => globe!.snapshot().tilesLoaded && globe!.snapshot().maximumRenderedLevel > 0,
      'one-credit LOD must make progress'
    );
    evidence.far = globe.snapshot();
    evidence.capacity = {
      native: client.maximumNativeRequests,
      available: client.availablePreparationRequests,
    };
    const cpuBytes = globe.retainedTerrainArrayBytes;
    check(
      cpuBytes === globe.snapshot().tiles * 8960 + 3548,
      'resident CPU arrays must retain exactly XYZ/UV, height, Mercator and shared topology'
    );
    await frames(10);
    check(globe.retainedTerrainArrayBytes === cpuBytes, 'stable frames must retain the same CPU storage');
    evidence.farCpuArrayBytes = cpuBytes;
    relay.holding = true;
    scene.camera.setView({
      destination: { x: 6378137 + 200000, y: 0, z: 0 },
      orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    });
    await until(() => relay.held.length > 0, 'a real terrain result must be held');
    const beforeBuffers = backend.bufferCount;
    evidence.held = {
      count: relay.held.length,
      globe: globe.snapshot(),
      resources: client.diagnostics,
      buffers: beforeBuffers,
    };
    globe.configure({ show: false });
    await frames(3);
    check(globe.snapshot().cancelledLoads > 0, 'hiding must cancel actual tile demand');
    check(client.diagnostics.remoteInFlight === 1, 'cancel cannot release the delayed native credit early');
    check(
      backend.bufferCount === beforeBuffers,
      'unpublished cancelled geometry must not allocate GPU resources'
    );
    evidence.cancelled = { globe: globe.snapshot(), resources: client.diagnostics };
    relay.flush();
    await until(() => client.diagnostics.pending === 0, 'cancelled native tails must retire');
    check(backend.bufferCount === beforeBuffers, 'late cancelled results must not publish geometry');
    globe.configure({ show: true });
    await until(
      () => globe!.snapshot().tilesLoaded && globe!.snapshot().maximumRenderedLevel >= 7,
      'show must resume original demand'
    );
    evidence.recovered = globe.snapshot();
    const releasedBefore = globe.snapshot().releasedTiles;
    globe.configure({ tileCacheSize: 0 });
    relay.holding = true;
    scene.camera.setView({
      destination: { x: 0, y: 6378137 + 200000, z: 0 },
      orientation: { direction: { x: 0, y: -1, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    });
    await until(() => relay.held.length > 0, 'new region must start real work before destruction');
    await until(
      () => globe!.snapshot().releasedTiles > releasedBefore,
      'zero soft cache must actually retire departed tiles'
    );
    check(
      globe.retainedTerrainArrayBytes === globe.snapshot().tiles * 8960 + 3548,
      'LRU retirement must also release exact per-tile CPU arrays'
    );
    evidence.afterLru = { globe: globe.snapshot(), cpuArrayBytes: globe.retainedTerrainArrayBytes };
    pipeline.setGlobe(undefined);
    globe.destroy();
    relay.flush();
    await until(() => client.diagnostics.pending === 0, 'destroyed surface tails must settle');
    check(
      backend.bufferCount === 0 && backend.textureCount === 0,
      'destroyed content must release buffers and shared depth'
    );
    check(globe.retainedTerrainArrayBytes === 0, 'destroyed tile owner must release its CPU source arrays');
    evidence.destroyed = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      cpuArrayBytes: globe.retainedTerrainArrayBytes,
      resources: client.diagnostics,
    };
    globe = await GlobeSurface.create(backend, client, readGlobeConfiguration({}));
    pipeline.setGlobe(globe);
    await until(
      () => globe!.snapshot().tilesLoaded && globe!.snapshot().maximumRenderedLevel >= 7,
      'same device must recover with a new surface'
    );
    evidence.recreated = globe.snapshot();
    pipeline.setGlobe(undefined);
    globe.destroy();
    await frames(3);
    check(
      backend.bufferCount === 0 && backend.textureCount === 0,
      'recreated surface must retire independently'
    );
    check(globe.retainedTerrainArrayBytes === 0, 'recreated CPU source owner must also retire independently');
    scheduler.stop();
    const validation = await backend.device.popErrorScope();
    errorScope = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    check(errors.length === 0, 'no unexpected GPU/frame errors');
    evidence.end = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      resources: client.diagnostics,
      frames: scene.frameNumber,
      submissions: backend.frameSubmissionSerial,
    };
    return { status: 'passed', evidence, errors };
  } catch (error) {
    return {
      status: 'failed',
      failure: error instanceof Error ? error.stack : String(error),
      evidence,
      current: { globe: globe?.snapshot(), resources: client.diagnostics, frames: scene.frameNumber },
      errors,
    };
  } finally {
    scheduler.destroy();
    tasks.destroy();
    globe?.destroy();
    client.destroy();
    resource.terminate();
    if (globe === undefined && openingGlobe !== undefined) {
      try {
        (await openingGlobe).destroy();
      } catch {
        /* The original startup failure is already in the test result; rejected creation owns its partial cleanup. */
      }
    }
    if (errorScope) {
      await backend.device.popErrorScope();
    }
    backend.destroy();
  }
}
/** Accept one transferred real OffscreenCanvas and return retained functional evidence. */
scope.onmessage = async (event) => {
  try {
    scope.postMessage(await run(event.data.canvas));
  } catch (error) {
    scope.postMessage({ status: 'failed', failure: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
