/// <reference types="@webgpu/types" />
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { DelayedTerrainPort } from './DelayedTerrainPort.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { readGlobeConfiguration } from '../../../src/shared/protocol/GlobeProtocol.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import { Cartesian3, Ray } from '@cesium/core';

interface NativePick {
  tile: { x: number; y: number; level: number };
  origin: [number, number, number];
  direction: [number, number, number];
  point: [number, number, number];
}
interface Scope {
  onmessage:
    | ((event: MessageEvent<{ canvas?: OffscreenCanvas; type?: string; nativeFill?: NativePick[] }>) => void)
    | null;
  postMessage(value: unknown): void;
  close(): void;
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}
const scope = self as unknown as Scope;
let continuePhase: (() => void) | undefined;
/**
 * @private Keep functional failures in the actual native test report.
 */
function _check(value: unknown, message: string): void {
  if (!value) {
    throw new Error(message);
  }
}

/** Exercise ordinary GlobeSurface drawing with a delayed real terrain result and native GPU preparation. */
async function run(canvas: OffscreenCanvas, nativeFill: readonly NativePick[]): Promise<unknown> {
  const resource = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const relay = new DelayedTerrainPort(channel.port1);
  const errors: string[] = [];
  const evidence: Record<string, unknown> = {};
  const opening = ResourceClient.connect(relay, { publication: { maxPending: 4 }, maximumRequests: 16 });
  resource.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 4 },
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
  let captureSubmission = false;
  let submittedCommands: IndexedDraw[] = [];
  const nativeDraw = backend.draw;
  /** Capture a finite requested submission after its real queue.submit; stable functional frames allocate no command copies. */
  backend.draw = (draws) => {
    nativeDraw.call(backend, draws);
    if (captureSubmission) {
      submittedCommands = Array.from(draws ?? []);
      captureSubmission = false;
    }
  };
  let waiter: { remaining: number; resolve: () => void; reject: (error: unknown) => void } | undefined;
  let globe: GlobeSurface | undefined;
  let releaseBinding: (() => void) | undefined;
  const tasks = new FrameTasksRuntime(scene, {
    /** Observe only actual submitted frames. */ sendMainFrameSignal() {
      if (waiter !== undefined && --waiter.remaining === 0) {
        const done = waiter;
        waiter = undefined;
        done.resolve();
      }
    },
  });
  tasks.setMainFrameTasks(true, 1);
  const pipeline = new FramePipeline(backend, scene, tasks, client);
  const scheduler = new FrameScheduler(
    pipeline,
    {
      /** Preserve real Scene failures and release the functional wait. */ reportFrameError(error) {
        errors.push(String(error));
        waiter?.reject(error);
        waiter = undefined;
      },
    },
    scope,
    240
  );
  /** Await actual new frames, without timer-generated rendering. */
  async function frames(count: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      waiter = { remaining: count, resolve, reject };
    });
  }
  /** Finite native-frame wait for a functional state transition. */
  async function until(condition: () => boolean, label: string): Promise<void> {
    for (let i = 0; i < 600; i++) {
      if (errors.length > 0) {
        throw new Error(errors[0]);
      }
      if (condition()) {
        return;
      }
      await frames(1);
    }
    throw new Error(
      label +
        ': ' +
        JSON.stringify({
          globe: globe?.snapshot(),
          fills: globe?.fillTileCount,
          pending: globe?.fillingTileCount,
          resources: client.diagnostics,
        })
    );
  }
  /** Give the host a real compositor image while the product scheduler keeps submitting new frames. */
  async function phase(name: string): Promise<void> {
    scope.postMessage({
      type: 'phase',
      name,
      evidence: {
        globe: globe!.snapshot(),
        fills: globe!.fillTileCount,
        renderedFills: globe!.renderedFillTileCount,
        resources: client.diagnostics,
        frames: scene.frameNumber,
      },
    });
    await new Promise<void>((resolve) => {
      continuePhase = resolve;
    });
  }
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  backend.device.pushErrorScope('validation');
  let errorScope = true;
  try {
    relay.arm(1, 0);
    globe = await GlobeSurface.create(backend, client, readGlobeConfiguration({ baseColor: [0, 0, 0.8, 1] }));
    pipeline.setGlobe(globe);
    scheduler.start();
    _check(
      typeof globe.renderedFillTileCount === 'number',
      'ordinary GlobeSurface must own actual fill publication and drawing'
    );
    await until(
      () => relay.held.length === 1 && globe!.renderedFillTileCount > 0,
      'a front-facing native tile must draw a real fill while terrain waits'
    );
    _check(!globe.snapshot().tilesLoaded, 'a drawable fill must not report native terrain loaded');
    _check(globe.retainedFillArrayBytes > 0, 'a real fill must retain its actual transferred CPU source');
    captureSubmission = true;
    await frames(1);
    const fillCommands = submittedCommands;
    const target = relay.targetTile!;
    const sample = nativeFill.find(
      (pick) => pick.tile.x === target.x && pick.tile.y === target.y && pick.tile.level === target.level
    )!;
    const expected = new Cartesian3(...sample.point);
    const fillRay = new Ray(new Cartesian3(...sample.origin), new Cartesian3(...sample.direction));
    const fillHit = globe.pick(fillRay, new Cartesian3());
    evidence.fillPick = {
      tile: target,
      expected,
      point: fillHit,
      errorMetres: fillHit === undefined ? undefined : Cartesian3.distance(fillHit, expected),
    };
    _check(
      fillHit !== undefined && Cartesian3.distance(fillHit, expected) < 1e-5,
      'ordinary globe picking must match the independent native curvature-mesh hit while real terrain waits'
    );
    evidence.filled = {
      globe: globe.snapshot(),
      fills: globe.fillTileCount,
      renderedFills: globe.renderedFillTileCount,
      requests: relay.fillRequests,
      fillArrayBytes: globe.retainedFillArrayBytes,
    };
    await phase('filled');
    relay.flush();
    await until(
      () => globe!.snapshot().tilesLoaded && globe!.fillTileCount === 0 && globe!.fillingTileCount === 0,
      'native terrain must atomically replace every temporary fill'
    );
    _check(globe.retainedFillArrayBytes === 0, 'native replacement must release all temporary fill arrays');
    captureSubmission = true;
    await frames(1);
    let replacedGeometry = 0;
    for (const old of fillCommands) {
      const next = submittedCommands.find((command) => command.bindings === old.bindings);
      _check(
        next !== undefined,
        'native replacement must retain the actual prepared uniform binding identity'
      );
      if (next!.positions !== old.positions) {
        replacedGeometry++;
      }
    }
    _check(
      replacedGeometry === 1,
      'one delayed native tile must replace exactly its fill geometry while reusing uniforms'
    );
    evidence.uniformReuse = { stableBindings: fillCommands.length, replacedGeometry };
    evidence.native = {
      globe: globe.snapshot(),
      cpuArrayBytes: globe.retainedTerrainArrayBytes,
      fillArrayBytes: globe.retainedFillArrayBytes,
    };
    await phase('native');
    relay.arm(2, 0);
    scene.camera.setView({
      destination: { x: 6378137 + 200000, y: 0, z: 0 },
      orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    });
    await until(
      () => relay.held.length === 1 && globe!.renderedFillTileCount > 0,
      'zoom loading must prepare another real fill'
    );
    globe.configure({ show: false });
    await frames(3);
    _check(
      globe.fillTileCount === 0 && globe.fillingTileCount === 0 && globe.retainedFillArrayBytes === 0,
      'inactive temporary fills and their preparation must retire'
    );
    const before = backend.bufferCount;
    relay.flush();
    await until(() => client.diagnostics.pending === 0, 'cancelled native/fill tails must settle');
    _check(backend.bufferCount === before, 'late cancellation must not publish new GPU resources');
    evidence.cancelled = { globe: globe.snapshot(), buffers: backend.bufferCount };
    globe.configure({ show: true });
    await until(
      () => globe!.snapshot().tilesLoaded && globe!.fillTileCount === 0,
      'show must recover full native terrain'
    );
    relay.arm(2, Math.PI / 2);
    scene.camera.setView({
      destination: { x: 0, y: 6378137 + 200000, z: 0 },
      orientation: { direction: { x: 0, y: -1, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    });
    await until(
      () => relay.held.length === 1 && globe!.renderedFillTileCount > 0,
      'new region must have real fill work before destruction'
    );
    pipeline.setGlobe(undefined);
    globe.destroy();
    relay.flush();
    await until(
      () => client.diagnostics.pending === 0 && globe!.fillingTileCount === 0,
      'destroyed fill/native work must settle'
    );
    _check(
      backend.bufferCount === 0 &&
        backend.textureCount === 0 &&
        globe.retainedTerrainArrayBytes === 0 &&
        globe.retainedFillArrayBytes === 0,
      'destroyed content must release CPU/GPU ownership'
    );
    evidence.destroyed = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      fillArrayBytes: globe.retainedFillArrayBytes,
    };
    const nativeCreate = backend.createBindGroup;
    let bindingHeld = false;
    /** Delay only return of a real, already created native group to test destruction during binding preparation. */
    backend.createBindGroup = async (descriptor) => {
      const group = await nativeCreate.call(backend, descriptor);
      if (descriptor.entries.length > 0 && !bindingHeld) {
        bindingHeld = true;
        await new Promise<void>((resolve) => {
          releaseBinding = resolve;
        });
      }
      return group;
    };
    globe = await GlobeSurface.create(backend, client, readGlobeConfiguration({}));
    pipeline.setGlobe(globe);
    await until(() => bindingHeld, 'real surface binding preparation must be held');
    pipeline.setGlobe(undefined);
    globe.destroy();
    releaseBinding!();
    releaseBinding = undefined;
    await until(
      () =>
        globe!.snapshot().loadingTiles === 0 &&
        globe!.fillingTileCount === 0 &&
        client.diagnostics.pending === 0,
      'late actual bindings must settle after owner destruction'
    );
    _check(
      backend.bufferCount === 0 && backend.textureCount === 0,
      'pending publication buffers and slots must retire exactly once'
    );
    backend.createBindGroup = nativeCreate;
    globe = await GlobeSurface.create(backend, client, readGlobeConfiguration({}));
    pipeline.setGlobe(globe);
    await until(
      () => globe!.snapshot().tilesLoaded,
      'same device must recreate an ordinary globe after partial publication retirement'
    );
    pipeline.setGlobe(undefined);
    globe.destroy();
    await frames(3);
    scheduler.stop();
    const validation = await backend.device.popErrorScope();
    errorScope = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    _check(errors.length === 0, 'unexpected GPU/Worker errors');
    evidence.end = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      cpuArrayBytes: globe.retainedTerrainArrayBytes,
      fillArrayBytes: globe.retainedFillArrayBytes,
      resources: client.diagnostics,
      frames: scene.frameNumber,
      submissions: backend.frameSubmissionSerial,
      fillRequests: relay.fillRequests,
    };
    return { status: 'passed', evidence, errors };
  } catch (error) {
    return {
      status: 'failed',
      failure: error instanceof Error ? error.stack : String(error),
      evidence,
      current: {
        globe: globe?.snapshot(),
        fills: globe?.fillTileCount,
        pending: globe?.fillingTileCount,
        resources: client.diagnostics,
      },
      errors,
    };
  } finally {
    continuePhase?.();
    releaseBinding?.();
    scheduler.destroy();
    tasks.destroy();
    globe?.destroy();
    client.destroy();
    resource.terminate();
    if (errorScope) {
      await backend.device.popErrorScope();
    }
    backend.destroy();
  }
}
/** Start one real Scene owner; subsequent host controls only advance screenshot phases. */
scope.onmessage = async (event) => {
  scope.onmessage = (message) => {
    if (message.data.type === 'continue') {
      const done = continuePhase;
      continuePhase = undefined;
      done?.();
    }
  };
  try {
    scope.postMessage({ type: 'done', report: await run(event.data.canvas!, event.data.nativeFill!) });
  } catch (error) {
    scope.postMessage({
      type: 'done',
      report: { status: 'failed', failure: error instanceof Error ? error.stack : String(error) },
    });
  } finally {
    scope.close();
  }
};
