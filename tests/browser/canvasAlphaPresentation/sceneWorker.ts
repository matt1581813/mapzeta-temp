import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';

const scope = self as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as {
  readonly _backend: WebGPUBackend;
  readonly _scheduler: FrameScheduler;
  _destroy(): Promise<void>;
};
let armedSerial: number | undefined;
const failures: string[] = [];
const report = runtime.reportFrameError.bind(runtime);

/** Preserve the production fatal-frame notification after the actual scheduler stops. */
runtime.reportFrameError = (error) => {
  failures.push(error instanceof Error ? error.message : String(error));
  report(error);
};

/** Observe the actual Scene owner at explicit phase boundaries, without polling during rendering.
 * @returns Native context mode, accepted serial, scheduler and transaction state, and real resource counts.
 * @throws A genuine uninitialized-owner error.
 */
export function inspectAlphaPresentation() {
  const backend = access._backend;
  const native = backend as unknown as { readonly _context: GPUCanvasContext };
  const info = backend.adapterInfo;
  return {
    alphaMode: native._context.getConfiguration()?.alphaMode,
    serial: backend.frameSubmissionSerial,
    running: access._scheduler.running,
    frameActive: backend.frameActive,
    width: backend.width,
    height: backend.height,
    armedSerial,
    failures: [...failures],
    adapter: {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    },
    resources: {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    },
  };
}

/** Fail after the production canvas clear was encoded, before its original submit.
 * @returns Serial before the next real Worker-rAF frame; no frame is driven by this command.
 * @throws A genuine owner-state error; the intentional error arrives through FrameScheduler.reportFrameError.
 */
export function armAlphaPresentationFailure(): number {
  armedSerial = access._backend.frameSubmissionSerial;
  access._backend.setFrameInspection({
    /** Discard the whole original transaction, including its alpha=1 clear. */
    encode() {
      throw new Error('Intentional canvas alpha presentation encoding failure');
    },
    /** Native acceptance remains owned by the production Backend. */
    endFrame() {},
  });
  return armedSerial;
}

/** Exercise same-device recovery using the real scheduler after removing the test fault.
 * @returns Current native state before the next real callback; this is diagnostic recovery, not a public faulted-Viewer API.
 * @throws An actual native scheduler/owner error.
 */
export function recoverAlphaPresentation() {
  access._backend.setFrameInspection(undefined);
  access._scheduler.start();
  return inspectAlphaPresentation();
}

/** Retire the real runtime even after its public bridge is faulted.
 * @returns Final native resource counts and settled frame state.
 * @throws An actual runtime-retirement error.
 */
export async function retireAlphaPresentation() {
  await access._destroy();
  return inspectAlphaPresentation();
}

/** Preserve the complete ordinary initialization/resource/configuration protocol. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
