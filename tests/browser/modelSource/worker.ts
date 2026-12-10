/// <reference types="@webgpu/types" />
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourceOperation } from '../../../src/render/resources/ResourceClient.js';
import { ModelSourceLoader } from '../../../src/render/resources/ModelSourceLoader.js';
import type { ModelAssetData } from '../../../src/shared/data/ModelAsset.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { Scene } from '../../../src/render/scene/Scene.js';
interface Input {
  readonly canvas: OffscreenCanvas;
  readonly origin: string;
}
interface TestScope {
  onmessage: ((event: MessageEvent<Input | { type: 'cancelSlow' }>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}
const scope = self as unknown as TestScope;
let slow: ResourceOperation<ModelAssetData> | undefined;
/** Observe the actual numerical geometry produced on the resource owner and transferred through the normal client. */
function summarize(asset: ModelAssetData) {
  const geometry = asset.geometries[0]!;
  const draw = asset.draws[0]!;
  return {
    geometries: asset.geometries.length,
    draws: asset.draws.length,
    positions: geometry.positions.length,
    indices: geometry.indices.length,
    positionType: geometry.positions.constructor.name,
    indexType: geometry.indices.constructor.name,
    matrixType: draw.matrix.constructor.name,
    color: draw.color,
    matrix: [...draw.matrix],
  };
}
/** Run scheduled real HTTP and model preparation while the ordinary Scene frame components submit to the transferred canvas. */
async function run(data: Input) {
  const resource = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const connecting = ResourceClient.connect(channel.port1, { publication: { maxPending: 2 } });
  resource.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 1 },
    [channel.port2]
  );
  const client = await connecting;
  const models = new ModelSourceLoader(client);
  const scene = new Scene([0, 0, 0, 1]);
  const backend = await WebGPUBackend.create(
    data.canvas,
    { width: 32, height: 32, clearColor: [0, 0, 0, 1] },
    scene.backgroundColor
  );
  const errors: string[] = [];
  const waiters: { target: number; resolve: () => void }[] = [];
  const tasks = new FrameTasksRuntime(scene, {
    /** Observe real submitted-frame completion without querying the tested Worker. */
    sendMainFrameSignal() {
      for (let index = waiters.length - 1; index >= 0; index--) {
        if (scene.frameNumber >= waiters[index]!.target) {
          waiters[index]!.resolve();
          waiters.splice(index, 1);
        }
      }
    },
  });
  tasks.setMainFrameTasks(true, 1);
  const scheduler = new FrameScheduler(
    new FramePipeline(backend, scene, tasks, client),
    {
      /** Actual stopped-frame failure is surfaced through the native Worker error channel. */
      reportFrameError(error) {
        throw error;
      },
    },
    scope,
    240
  );
  /** Await actual post-submit events, not a synthetic timer-driven frame. */
  async function frames(target: number): Promise<void> {
    if (scene.frameNumber >= target) {
      return;
    }
    await new Promise<void>((resolve) => {
      waiters.push({ target, resolve });
    });
  }
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  backend.device.pushErrorScope('validation');
  let scopeActive = true;
  try {
    scheduler.start();
    await frames(3);
    const startFrame = scene.frameNumber;
    const inline = summarize(await models.load({ url: data.origin + '/inline/Box.gltf' }).promise);
    const external = summarize(await models.load({ url: data.origin + '/external/Box.gltf' }).promise);
    const glb = summarize(await models.load({ url: data.origin + '/binary/Box.glb' }).promise);
    const unused = summarize(await models.load({ url: data.origin + '/unused.gltf' }).promise);
    let unsupported = 'unexpected success';
    try {
      await models.load({ url: data.origin + '/unsupported.gltf' }).promise;
    } catch (error) {
      unsupported = error instanceof Error ? error.message : String(error);
    }
    let retryCalls = 0;
    const retry = summarize(
      await models.load({
        url: data.origin + '/retry.gltf',
        retryAttempts: 1,
        /** The application's finite retry policy remains a Scene-local function. */
        retryCallback(_context: unknown, error: { statusCode?: number }) {
          retryCalls++;
          return error.statusCode === 503;
        },
      }).promise
    );
    const options = { url: data.origin + '/shared.gltf', shareKey: 'revision' };
    const a = models.load(options);
    const b = models.load(options);
    const shared = await Promise.all([a.promise, b.promise]);
    slow = models.load({ url: data.origin + '/slow.gltf' });
    let cancelled = 'unexpected success';
    scope.postMessage({ type: 'slowPending' });
    try {
      await slow.promise;
    } catch (error) {
      cancelled = error instanceof Error ? error.name : String(error);
    } finally {
      slow = undefined;
    }
    const recovered = summarize(await models.load({ url: data.origin + '/inline/Box.gltf' }).promise);
    await frames(startFrame + 3);
    models.destroy();
    const health = await client.fetch({ url: data.origin + '/health' }).promise;
    scheduler.stop();
    const validation = await backend.device.popErrorScope();
    scopeActive = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      inline,
      external,
      glb,
      unused,
      unsupported,
      retry,
      retryCalls,
      shared: shared.map(summarize),
      sharedIndependent: shared[0]!.geometries[0]!.positions !== shared[1]!.geometries[0]!.positions,
      cancelled,
      recovered,
      health,
      models: models.diagnostics,
      resources: client.diagnostics,
      submissions: backend.frameSubmissionSerial,
      startFrame,
      endFrame: scene.frameNumber,
      errors,
    };
  } finally {
    scheduler.destroy();
    tasks.destroy();
    models.destroy();
    client.destroy();
    resource.terminate();
    if (scopeActive) {
      const error = await backend.device.popErrorScope();
      if (error !== null) {
        errors.push(error.message);
      }
    }
    backend.destroy();
  }
}
/** Host cancellation is one test user action, sent only after its actual HTTP request starts. */
scope.onmessage = async (event): Promise<void> => {
  if ('type' in event.data) {
    slow?.cancel();
    return;
  }
  try {
    scope.postMessage({ type: 'result', result: await run(event.data) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
