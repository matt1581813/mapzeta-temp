import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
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
import { ImageryTextureLoader } from '../../../src/render/features/imagery/ImageryTextureLoader.js';
import { ImageryTextureArrayPool } from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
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
/**
 * @private Keep real native/frame assertion failures explicit.
 */
function _check(value: unknown, message: string): void {
  if (!value) {
    throw new Error(message);
  }
}
/**
 * @param canvas Actual transferred surface.
 * @param origin Real PNG HTTP service.
 * @returns Native/publication/logical one-credit convergence/lifecycle evidence.
 * @throws Actual Scene/resource/GPU or bounded progress failure.
 */
async function run(canvas: OffscreenCanvas, origin: string): Promise<unknown> {
  const resource = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const opening = ResourceClient.connect(channel.port1, {
    publication: { maxPending: 1 },
    maximumRequests: 1,
  });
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
  const layerStates: unknown[] = [];
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const globe = await GlobeSurface.create(
    backend,
    client,
    readGlobeConfiguration({ maximumScreenSpaceError: 100000 })
  );
  const imagery = new ImageryLayerCollection(
    backend,
    client,
    /** Preserve actual source transitions. */ (state) => {
      layerStates.push(state);
    }
  );
  globe.setImagery(imagery);
  scene.setSurface(globe);
  let waiter: { resolve: () => void; reject: (error: unknown) => void } | undefined;
  const tasks = new FrameTasksRuntime(scene, {
    /** Await actual submitted frames. */ sendMainFrameSignal() {
      const done = waiter;
      waiter = undefined;
      done?.resolve();
    },
  });
  tasks.setMainFrameTasks(true, 1);
  const pipeline = new FramePipeline(backend, scene, tasks, client, undefined, globe);
  const scheduler = new FrameScheduler(
    pipeline,
    {
      /** Preserve real production frame failures. */ reportFrameError(error) {
        errors.push(String(error));
        waiter?.reject(error);
        waiter = undefined;
      },
    },
    scope,
    240
  );
  /** Wait for actual native progress; this is a bounded functional check, not a frame producer or performance sample. */
  async function frame(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      waiter = { resolve, reject };
    });
    if (errors.length !== 0) {
      throw new Error(errors.join('\n'));
    }
  }
  try {
    scheduler.configure(true, 240);
    imagery.create(
      1,
      readImageryLayerConfiguration({
        source: {
          type: 'url-template',
          url: origin + '/red/{z}/{x}/{y}.png',
          tilingScheme: 'geographic',
          maximumLevel: 0,
        },
      })
    );
    imagery.create(
      2,
      readImageryLayerConfiguration({
        source: {
          type: 'url-template',
          url: origin + '/green/{z}/{x}/{y}.png',
          tilingScheme: 'geographic',
          maximumLevel: 0,
        },
        alpha: 0.5,
      })
    );
    let converged = false;
    for (let turn = 0; turn < 600; turn++) {
      await frame();
      if (imagery.snapshot().tilesLoaded && globe.snapshot().tilesLoaded) {
        converged = true;
        break;
      }
    }
    _check(
      converged,
      'Single-credit ordinary imagery did not converge: ' +
        JSON.stringify({ imagery: imagery.snapshot(), resources: client.diagnostics, layerStates })
    );
    await frame();
    const loaded = {
      imagery: imagery.snapshot(),
      globe: globe.snapshot(),
      resources: client.diagnostics,
      frames: scene.frameNumber,
    };
    await new Promise<void>((resolve) => {
      resume = resolve;
      scope.postMessage({ type: 'phase', name: 'budgetLoaded', loaded });
    });
    const replacement = await replacementLifecycle(backend, origin);
    imagery.remove(1);
    _check(imagery.snapshot().visibleLayers === 1, 'Removal snapshot retained the old visible cohort count.');
    imagery.remove(2);
    _check(imagery.snapshot().visibleLayers === 0, 'Empty layer snapshot retained stale visibility.');
    scheduler.destroy();
    imagery.destroy();
    globe.setImagery(undefined);
    globe.destroy();
    tasks.destroy();
    client.destroy();
    const end = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      resources: backend.resources.resourceCount,
      submissions: backend.frameSubmissionSerial,
      frames: scene.frameNumber,
      errors,
    };
    _check(
      end.resources === 0 && end.buffers === 0 && end.textures === 0,
      'Single-credit teardown retained GPU ownership.'
    );
    return { status: 'passed', loaded, end, layerStates, replacement };
  } finally {
    scheduler.destroy();
    imagery.destroy();
    globe.setImagery(undefined);
    globe.destroy();
    tasks.destroy();
    client.destroy();
    backend.destroy();
    resource.terminate();
  }
}
/**
 * @private Exercise two real projection jobs cancelling before a replacement demand for the exact same source address.
 */
async function replacementLifecycle(backend: WebGPUBackend, origin: string): Promise<unknown> {
  const resource = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const opening = ResourceClient.connect(channel.port1, {
    publication: { maxPending: 4 },
    maximumRequests: 4,
  });
  resource.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 2 },
    [channel.port2]
  );
  const client = await opening;
  const pool = new ImageryTextureArrayPool({ backend });
  const loader = new ImageryTextureLoader(backend, client, pool);
  const observer = { /** This test inspects identity before any bitmap can publish. */ imageChanged() {} };
  try {
    const handle = await loader.open({
      type: 'url-template',
      url: origin + '/red/{z}/{x}/{y}.png',
      maximumLevel: 0,
    });
    const native = loader.acquire(handle, 0, 0, 0, false, observer);
    const geographic = loader.acquire(handle, 0, 0, 0, true, observer);
    loader.dispatch();
    loader.release(native, observer);
    loader.release(geographic, observer);
    const replacement = loader.acquire(handle, 0, 0, 0, false, observer);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const joined = loader.acquire(handle, 0, 0, 0, false, observer);
    _check(
      joined === replacement,
      'Old cancelled projection continuation erased the replacement image identity.'
    );
    loader.release(joined, observer);
    loader.release(replacement, observer);
    loader.close(handle);
    return { replacementIdentityPreserved: true };
  } finally {
    loader.destroy();
    pool.destroy();
    client.destroy();
    resource.terminate();
  }
}
/** Actual native launch and one screenshot continuation are the only test control messages. */
scope.onmessage = (event) => {
  if (event.data.type === 'continue') {
    const done = resume;
    resume = undefined;
    done?.();
    return;
  }
  if (event.data.canvas !== undefined) {
    void run(event.data.canvas, event.data.origin!).then(
      (report) => {
        scope.postMessage({ type: 'result', report });
        scope.close();
      },
      (error) => {
        scope.postMessage({
          type: 'result',
          report: { status: 'failed', failure: error instanceof Error ? error.stack : String(error) },
        });
        scope.close();
      }
    );
  }
};
