/// <reference types="@webgpu/types" />
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import { createFillCase } from '../../fixtures/terrainFill/meshCases.js';
import type { NativeFillCases } from '../../fixtures/terrainFill/meshCases.js';
import type { TerrainMeshData } from '../../../src/shared/terrain/TerrainMeshData.js';

interface Scope {
  onmessage: ((event: MessageEvent<{ canvas: OffscreenCanvas }>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}
const scope = self as unknown as Scope;
/** Only the native message delivery seam is held; formal CPU computation and actual buffer transfer have already happened. */
class DelayedPort implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  holding = false;
  readonly held: MessageEvent<unknown>[] = [];
  requests = 0;
  constructor(private readonly port: MessagePort) {}
  /** Forward exact real packets without manufacturing a result or transferring Scene-owned source arrays. */
  postMessage(value: unknown, transfer: Transferable[] = []): void {
    if ((value as { type?: string }).type === 'request') {
      this.requests++;
    }
    this.port.postMessage(value, transfer);
  }
  /** Intercept only completed fill results. */
  start(): void {
    this.port.onmessage = (event) => {
      const message = event.data as { type: string; operation?: string };
      if (this.holding && message.type === 'result' && message.operation === 'terrainFill') {
        this.held.push(event);
      } else {
        this.onmessage?.(event);
      }
    };
    this.port.onmessageerror = (event) => this.onmessageerror?.(event);
    this.port.start();
  }
  /** Release actual native messages after controlled cancellation/destruction. */
  flush(): void {
    this.holding = false;
    for (const event of this.held) {
      this.onmessage?.(event);
    }
    this.held.length = 0;
  }
  /** Close only this owned native endpoint. */
  close(): void {
    this.port.close();
  }
}
/**
 * @private Preserve failed native assertions in the actual Worker report.
 */
function _check(value: unknown, message: string): void {
  if (!value) {
    throw new Error(message);
  }
}
/**
 * @private Compare original recorded scalars; no duplicate mesh algorithm executes in the fixture.
 */
function _numbers(
  actual: ArrayLike<number>,
  expected: readonly number[],
  epsilon: number,
  label: string
): void {
  _check(actual.length === expected.length, label + ' length');
  for (let i = 0; i < expected.length; i++) {
    _check(Math.abs(actual[i]! - expected[i]!) <= epsilon, `${label}[${i}] ${actual[i]} != ${expected[i]}`);
  }
}

/** Run real dual-Worker CPU results and GPU upload under native/publication/logical limits of one. */
async function run(canvas: OffscreenCanvas): Promise<unknown> {
  const fixture = (await (
    await fetch('/testAssets/terrainFill/nativeMeshes.json')
  ).json()) as NativeFillCases;
  const resource = new Worker('/tests/browser/terrainFill/resourceProbe.js', { type: 'module' });
  const channel = new MessageChannel();
  const relay = new DelayedPort(channel.port1);
  const errors: string[] = [];
  const transfers: { operation: string; id: number; before: number[]; after: number[] }[] = [];
  resource.onmessage = (event) => {
    if (event.data.type === 'transferred') {
      transfers.push(event.data);
    }
  };
  resource.onerror = (event) => errors.push(event.message);
  const opening = ResourceClient.connect(relay, { publication: { maxPending: 1 }, maximumRequests: 1 });
  resource.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 1 },
    [channel.port2]
  );
  const client = await opening;
  const scene = new Scene([0.03, 0.04, 0.06, 1], {}, {}, 512, 384);
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 512, height: 384, clearColor: [0.03, 0.04, 0.06, 1] },
    scene.backgroundColor
  );
  const evidence: Record<string, unknown> = {};
  const buffers: GPUBuffer[] = [];
  let waiter: { remaining: number; resolve: () => void; reject: (error: unknown) => void } | undefined;
  const tasks = new FrameTasksRuntime(scene, {
    /** Completion notifications observe actual submitted frames. */ sendMainFrameSignal() {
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
      /** Keep native render failures visible and settle the actual functional wait. */ reportFrameError(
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
  /** Await actual completed frames, with no timer-generated render or Worker control polling. */
  async function frames(count: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      waiter = { remaining: count, resolve, reject };
    });
  }
  /** Wait a bounded number of real frames for one externally controlled transport condition. */
  async function until(condition: () => boolean, label: string): Promise<void> {
    for (let i = 0; i < 240; i++) {
      if (condition()) {
        return;
      }
      await frames(1);
    }
    throw new Error(label);
  }
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  backend.device.pushErrorScope('validation');
  let errorScope = true;
  try {
    scheduler.start();
    await frames(3);
    const cases: { name: string; vertices: number; indices: number }[] = [];
    const terrain = await client.prepareEllipsoidTile({ x: 0, y: 0, level: 0 }).promise;
    _check(
      terrain.heights instanceof Float32Array &&
        terrain.heights.length === 320 &&
        terrain.webMercatorT instanceof Float32Array &&
        terrain.webMercatorT.length === 320,
      'actual ellipsoid source channels must transfer with its positions'
    );
    evidence.ellipsoidSource = {
      vertexBytes: terrain.vertices.byteLength,
      heightBytes: terrain.heights.byteLength,
      mercatorBytes: terrain.webMercatorT.byteLength,
    };
    for (const item of fixture.cases) {
      const input = createFillCase(fixture, item);
      const result = await client.requestTerrainFill(input).promise;
      _numbers(result.vertices, item.expected.vertices, 1e-5, item.name + ' XYZ/UV');
      _numbers(result.indices, item.expected.indices, 0, item.name + ' triangles');
      _numbers(result.heights, item.expected.heights, 1e-5, item.name + ' heights');
      _numbers(result.webMercatorT!, item.expected.webMercatorT!, 1e-6, item.name + ' Mercator');
      _check(
        input.west.length === 0 || input.west[0]!.mesh.vertices.byteLength > 0,
        'source ownership must remain with Scene'
      );
      cases.push({ name: item.name, vertices: result.vertices.length / 5, indices: result.indices.length });
    }
    evidence.cases = cases;
    evidence.capacity = { native: client.maximumNativeRequests, publication: 1, logical: 1 };
    const input = createFillCase(
      fixture,
      fixture.cases.find((c) => c.name === 'adjacent-edges')!
    );
    relay.holding = true;
    const operation = client.requestTerrainFill(input);
    const rejection = operation.promise.then(
      () => 'unexpected success',
      (error) => (error as Error).name
    );
    await until(() => relay.held.length === 1, 'real CPU result was not delivered to the hold boundary');
    const before = scene.frameNumber;
    await frames(5);
    _check(scene.frameNumber >= before + 5, 'held resource must not block native new frames');
    let rejected = false;
    try {
      client.requestTerrainFill(input);
    } catch (error) {
      rejected = error instanceof Error && error.name === 'ResourceCapacityError';
    }
    _check(rejected, 'logical owner limit one must remain enforced');
    operation.cancel();
    _check((await rejection) === 'AbortError', 'cancel must reject this owner');
    _check(
      client.diagnostics.remoteInFlight === 1,
      'cancel must retain actual native credit until held result delivery'
    );
    _check(backend.bufferCount === 0, 'cancelled unconsumed fill must not create GPU buffers');
    evidence.cancelled = {
      frames: scene.frameNumber,
      resources: client.diagnostics,
      held: relay.held.length,
    };
    relay.flush();
    await until(() => client.diagnostics.pending === 0, 'cancelled native tail did not retire');
    const mesh: TerrainMeshData = await client.requestTerrainFill(input).promise;
    await client.schedulePreparation({
      /** Actual Scene GPU allocations use the same one-credit publication owner after CPU settlement. */ execute() {
        const vertex = backend.createBufferResource({
          size: mesh.vertices.byteLength,
          usage: GPUBufferUsage.VERTEX,
          mappedAtCreation: true,
        });
        buffers.push(vertex);
        new Float32Array(vertex.getMappedRange()).set(mesh.vertices);
        vertex.unmap();
        const index = backend.createBufferResource({
          size: Math.ceil(mesh.indices.byteLength / 4) * 4,
          usage: GPUBufferUsage.INDEX,
          mappedAtCreation: true,
        });
        buffers.push(index);
        new Uint16Array(index.getMappedRange()).set(mesh.indices);
        index.unmap();
      },
    }).promise;
    _check(backend.bufferCount === 2, 'actual geometry/index upload must own exactly two buffers');
    evidence.uploaded = {
      buffers: backend.bufferCount,
      vertexBytes: mesh.vertices.byteLength,
      indexBytes: mesh.indices.byteLength,
    };
    for (const buffer of buffers) {
      backend.releaseBufferResource(buffer);
    }
    buffers.length = 0;
    await frames(2);
    _check(backend.bufferCount === 0, 'uploaded GPU resources must retire');
    let malformed = false;
    try {
      await client.requestTerrainFill({ ...input, maximumGeometricError: 0 }).promise;
    } catch (error) {
      malformed = error instanceof Error && error.name === 'TypeError';
      evidence.invalidInput =
        error instanceof Error ? { name: error.name, message: error.message } : String(error);
    }
    _check(
      malformed && client.active,
      'bad new input must fail its operation without closing the native connection'
    );
    await client.requestTerrainFill(input).promise;
    await frames(2);
    _check(
      transfers.filter((t) => t.operation === 'terrainFill').length === 25,
      '22 cases, cancelled native result, recovered upload and post-error recovery must actually transfer'
    );
    _check(
      transfers.filter((t) => t.operation === 'ellipsoid').length === 1,
      'actual ellipsoid source transfer must be observed'
    );
    for (const transfer of transfers) {
      _check(
        transfer.before.length === (transfer.operation === 'ellipsoid' ? 3 : 8) &&
          transfer.before.every((n) => n > 0),
        'native geometry must transfer exactly its owned result buffers'
      );
      _check(
        transfer.after.every((n) => n === 0),
        'native transfer must detach every sending buffer'
      );
    }
    evidence.transfers = transfers;
    relay.holding = true;
    const last = client.requestTerrainFill(input);
    const lastRejection = last.promise.then(
      () => 'unexpected success',
      (error) => (error as Error).message
    );
    await until(() => relay.held.length === 1, 'real final result was not held before destruction');
    client.destroy();
    relay.flush();
    _check(
      (await lastRejection) === 'Resource client was destroyed.',
      'destroyed owner must preserve its actual shutdown reason for the late result'
    );
    await frames(2);
    scheduler.stop();
    const validation = await backend.device.popErrorScope();
    errorScope = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    _check(errors.length === 0, 'unexpected native GPU/Worker failure');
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
      current: { resources: client.diagnostics, frames: scene.frameNumber },
      errors,
    };
  } finally {
    scheduler.destroy();
    tasks.destroy();
    client.destroy();
    resource.terminate();
    for (const buffer of buffers) {
      backend.releaseBufferResource(buffer);
    }
    if (errorScope) {
      await backend.device.popErrorScope();
    }
    backend.destroy();
  }
}
/** Accept the real transferred canvas and report actual owner evidence. */
scope.onmessage = async (event) => {
  try {
    scope.postMessage(await run(event.data.canvas));
  } catch (error) {
    scope.postMessage({ status: 'failed', failure: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
