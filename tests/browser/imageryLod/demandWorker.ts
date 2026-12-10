/// <reference types="@webgpu/types" />
import { Cartesian3 } from '@cesium/core';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { readGlobeConfiguration } from '../../../src/shared/protocol/GlobeProtocol.js';
import { readImageryLayerConfiguration } from '../../../src/shared/protocol/ImageryProtocol.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import { ImageryLayerCollection } from '../../../src/render/features/imagery/ImageryLayerCollection.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { Scene } from '../../../src/render/scene/Scene.js';

interface Scope {
  onmessage:
    ((event: MessageEvent<{ canvas?: OffscreenCanvas; origin?: string; type?: string }>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}
const scope = self as unknown as Scope;
let resume: (() => void) | undefined;
/** Test seam holds only actual transferred terrain results; production resource computation and image loading remain unchanged. */
class TerrainRelay implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  holding = false;
  readonly held: MessageEvent<unknown>[] = [];
  /**
   * @param native Real direct Scene/Resource MessagePort.
   */
  constructor(private readonly native: MessagePort) {}
  /**
   * @param value Actual production request.
   * @param transfer Original ownership transfer.
   * @returns No value.
   */
  postMessage(value: unknown, transfer: Transferable[] = []): void {
    this.native.postMessage(value, transfer);
  }
  /**
   * @returns No value; start real delivery, deferring only terrain when explicitly enabled by the test.
   */
  start(): void {
    this.native.onmessage = (event) => {
      const message = event.data as { type: string; operation?: string };
      if (this.holding && message.type === 'result' && message.operation === 'ellipsoid') {
        this.held.push(event);
      } else {
        this.onmessage?.(event);
      }
    };
    this.native.onmessageerror = (event) => this.onmessageerror?.(event);
    this.native.start();
  }
  /**
   * @returns No value; deliver original messages, never manufactured terrain.
   */
  flush(): void {
    this.holding = false;
    for (const event of this.held) {
      this.onmessage?.(event);
    }
    this.held.length = 0;
  }
  /**
   * @returns No value; native port ownership ends here.
   */
  close(): void {
    this.native.close();
  }
}
/**
 * @private Assertion on actual owner state.
 */
function _check(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

/** Verify desired-child demand and native binding publication while retaining real ancestor draws.
 * @param canvas Transferred actual surface.
 * @param origin Real PNG HTTP source.
 * @returns Exact production-owner progress, resource accounting and failure evidence.
 * @throws Actual startup/resource/native failure before the retained test boundary.
 */
async function run(canvas: OffscreenCanvas, origin: string): Promise<unknown> {
  const resource = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const relay = new TerrainRelay(channel.port1);
  const opening = ResourceClient.connect(relay, { publication: { maxPending: 4 } });
  resource.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 2 },
    [channel.port2]
  );
  const client = await opening;
  const scene = new Scene(
    [0, 0, 0, 1],
    {},
    {
      view: {
        destination: Cartesian3.fromDegrees(60, 20, 2 * 6378137),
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
    /** Actual source events remain local to this test owner. */ () => {}
  );
  globe.setImagery(imagery);
  scene.setSurface(globe);
  let waiter: { resolve: () => void; reject: (error: unknown) => void } | undefined;
  let holdBindings = false;
  const heldBindings: (() => void)[] = [];
  const original = backend.bindGroups.getOrCreate.bind(backend.bindGroups);
  backend.bindGroups.getOrCreate = async (options) => {
    const binding = await original(options);
    if (holdBindings && binding.bindings.length === 5) {
      await new Promise<void>((resolve) => heldBindings.push(resolve));
    }
    return binding;
  };
  const tasks = new FrameTasksRuntime(scene, {
    /** Resolve only after actual Scene submit. */ sendMainFrameSignal() {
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
      /** Preserve real frame failure and unblock the bounded functional wait. */ reportFrameError(error) {
        errors.push(String(error));
        waiter?.reject(error);
        waiter = undefined;
      },
    },
    scope,
    240
  );
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  /** Await a real completed frame; never produce one with a timer. */
  async function frame(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      waiter = { resolve, reject };
    });
    if (errors.length !== 0) {
      throw new Error(errors.join('\n'));
    }
  }
  /** Bound a real lifecycle milestone without replacing its implementation. */
  async function until(condition: () => boolean, label: string): Promise<void> {
    for (let turn = 0; turn < 900; turn++) {
      await frame();
      if (condition()) {
        return;
      }
    }
    throw new Error(
      label +
        ': ' +
        JSON.stringify({
          imagery: imagery.snapshot(),
          globe: globe.snapshot(),
          resources: client.diagnostics,
        })
    );
  }
  /** Return all genuine prepared binding results to their waiting original consumer. */
  function releaseBindings(): void {
    holdBindings = false;
    for (const done of heldBindings) {
      done();
    }
    heldBindings.length = 0;
  }
  /** Let the host capture actual compositor pixels at the explicit lifecycle boundary. */
  async function phase(name: string): Promise<void> {
    scope.postMessage({ phase: name, evidence });
    await new Promise<void>((resolve) => {
      resume = resolve;
    });
  }
  try {
    scheduler.start();
    imagery.create(
      1,
      readImageryLayerConfiguration({
        source: {
          type: 'url-template',
          url: origin + '/geographic/{z}/{x}/{y}.png',
          tilingScheme: 'geographic',
          maximumLevel: 10,
        },
      })
    );
    await until(() => imagery.snapshot().tilesLoaded && globe.snapshot().tilesLoaded, 'initial roots');
    relay.holding = true;
    globe.configure({ maximumScreenSpaceError: 8 });
    scene.camera.setView({
      destination: Cartesian3.fromDegrees(60, 20, 200000),
      orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
    });
    await until(
      () => relay.held.length > 0 && imagery.snapshot().pendingImages > 0,
      'desired images must exist before child terrain can publish'
    );
    _check(globe.snapshot().maximumRenderedLevel === 0, 'Unpublished child terrain must keep root coverage.');
    evidence.prefetch = {
      heldTerrain: relay.held.length,
      globe: globe.snapshot(),
      imagery: imagery.snapshot(),
      resources: client.diagnostics,
    };
    holdBindings = true;
    relay.flush();
    await until(
      () => heldBindings.length > 0,
      'actual child imagery binding must be held after native preparation'
    );
    for (let turn = 0; turn < 10; turn++) {
      await frame();
    }
    _check(
      globe.snapshot().maximumRenderedLevel === 0,
      'Native terrain alone cannot replace the ancestor before child imagery bindings.'
    );
    evidence.bindingHeld = {
      count: heldBindings.length,
      globe: globe.snapshot(),
      imagery: imagery.snapshot(),
      frames: scene.frameNumber,
    };
    await phase('binding-held');
    releaseBindings();
    await until(
      () =>
        imagery.snapshot().tilesLoaded &&
        globe.snapshot().tilesLoaded &&
        globe.snapshot().maximumRenderedLevel >= 5,
      'real child bindings must converge after delivery'
    );
    evidence.ready = { globe: globe.snapshot(), imagery: imagery.snapshot() };
    await phase('ready');
    holdBindings = true;
    scene.camera.setView({
      destination: Cartesian3.fromDegrees(-60, -20, 200000),
      orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
    });
    await until(
      () => heldBindings.length > 0,
      'new region must enter real native preparation before destruction'
    );
    evidence.destroyedDuringBinding = { held: heldBindings.length };
    imagery.destroy();
    globe.setImagery(undefined);
    releaseBindings();
    globe.destroy();
    pipeline.setGlobe(undefined);
    await until(
      () => client.diagnostics.pending === 0,
      'destroyed late bindings and native tails must settle'
    );
    for (let turn = 0; turn < 3; turn++) {
      await frame();
    }
    const resources = client.diagnostics;
    evidence.end = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      registry: backend.resources.resourceCount,
      resources,
      frames: scene.frameNumber,
      submissions: backend.frameSubmissionSerial,
      errors,
    };
    _check(
      backend.bufferCount === 0 && backend.textureCount === 0 && backend.resources.resourceCount === 0,
      'All actual surface/image resources must retire.'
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
    _check(errors.length === 0, 'Unexpected native error.');
    return { status: 'passed', evidence };
  } catch (error) {
    return {
      status: 'failed',
      failure: error instanceof Error ? error.stack : String(error),
      evidence,
      current: { globe: globe.snapshot(), imagery: imagery.snapshot(), resources: client.diagnostics },
      errors,
    };
  } finally {
    relay.flush();
    releaseBindings();
    scheduler.destroy();
    tasks.destroy();
    imagery.destroy();
    globe.destroy();
    client.destroy();
    resource.terminate();
    backend.destroy();
  }
}
/** One actual test run plus explicit host pixel-boundary acknowledgements. */
scope.onmessage = async (event) => {
  if (event.data.type === 'continue') {
    const done = resume;
    resume = undefined;
    done?.();
    return;
  }
  try {
    scope.postMessage(await run(event.data.canvas!, event.data.origin!));
  } catch (error) {
    scope.postMessage({ status: 'failed', failure: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
