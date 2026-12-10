// Extend the existing real Scene/Resource fixture,not its rendering or frame driver.
export * from '../temporalEnvironment/sceneWorker.js';
import * as environmentFixture from '../temporalEnvironment/sceneWorker.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
import type { AtmosphereViewRenderer } from '../../../src/render/features/environment/atmosphere/AtmosphereViewRenderer.js';
import type { TemporalSceneHistoryEntry } from '../../../src/render/features/temporalReconstruction/TemporalSceneHistory.js';
import type { Scene } from '../../../src/render/scene/Scene.js';

interface Access {
  readonly _scene: Scene;
  readonly _backend: WebGPUBackend;
  readonly _current: { readonly view: AtmosphereViewRenderer; readonly temporal: TemporalSceneHistoryEntry };
}
interface PixelFrame {
  readonly phase: number;
  readonly serial: number;
  readonly bytes: number[];
}
interface PendingPixels {
  readonly buffers: GPUBuffer[];
  readonly phases: number[];
  readonly serials: number[];
  readonly complete: (frames: PixelFrame[]) => void;
  readonly reject: (error: unknown) => void;
  index: number;
}
let backend: WebGPUBackend;
let owner: NaturalEnvironment | undefined;
let pending: PendingPixels | undefined;
const create = WebGPUBackend.create;
const render = FramePipeline.prototype.render;
const end = NaturalEnvironment.prototype.endFrame;

/** Admit diagnostic canvas copying once;all real canvas/device ownership stays in Backend.
 * @param args Original native Backend factory arguments.
 * @returns Same production Backend.
 * @throws Original factory/native failure after restoring the cold wrapper.
 */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  const configure = GPUCanvasContext.prototype.configure;
  GPUCanvasContext.prototype.configure = function (descriptor) {
    configure.call(this, {
      ...descriptor,
      usage: (descriptor.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC,
    });
  };
  try {
    backend = await create.apply(this, args);
    return backend;
  } finally {
    GPUCanvasContext.prototype.configure = configure;
  }
};
/** Capture the actual retained environment,without per-frame snapshots or main notifications. */
NaturalEnvironment.prototype.endFrame = function () {
  owner = this;
  end.call(this);
};

/** Inspect only an explicitly armed eight-frame window,using the existing submit boundary. */
FramePipeline.prototype.render = function (timestamp) {
  const request = pending;
  if (request !== undefined) {
    backend.setFrameInspection({
      /** Copy the actual already-borrowed presentation image after its real display pass. */
      encode(encoder) {
        const access = owner as unknown as Access;
        const texture = (backend as unknown as { _presentationTexture: GPUTexture })._presentationTexture;
        request.phases.push(access._current.temporal.geometry.jitter.index);
        request.serials.push(backend.frameSubmissionSerial + 1);
        encoder.copyTextureToBuffer(
          { texture },
          { buffer: request.buffers[request.index]!, bytesPerRow: 1280 },
          [320, 240]
        );
      },
      /** Successful original submission alone consumes a capture slot. */
      endFrame(accepted) {
        if (accepted) {
          request.index++;
        }
      },
    });
  }
  try {
    render.call(this, timestamp);
    if (request !== undefined && request.index === 8) {
      pending = undefined;
      void _readPixels(request).then(request.complete, request.reject);
    }
  } catch (error) {
    if (request !== undefined) {
      pending = undefined;
      for (const buffer of request.buffers) {
        buffer.destroy();
      }
      request.reject(error);
    }
    throw error;
  } finally {
    if (request !== undefined) {
      backend.setFrameInspection(undefined);
    }
  }
};

/** Read the finite completed batch;normal Worker rAF continues while mappings settle.
 * @param request Eight buffers and the actual accepted phase/serial for each copy.
 * @returns All native UNORM bytes,without a substitute renderer or color algorithm.
 * @throws Original mapping error;all eight buffers retire in every case.
 */
async function _readPixels(request: PendingPixels): Promise<PixelFrame[]> {
  try {
    await Promise.all(request.buffers.map((buffer) => buffer.mapAsync(GPUMapMode.READ)));
    return request.buffers.map((buffer, index) => ({
      phase: request.phases[index]!,
      serial: request.serials[index]!,
      bytes: Array.from(new Uint8Array(buffer.getMappedRange())),
    }));
  } finally {
    for (const buffer of request.buffers) {
      buffer.destroy();
    }
  }
}

/** Arm the next original eight-phase sequence;no manual render or timer produces frames.
 * @returns Eight exact same-encoder canvas copies with successful native phase/serial.
 * @throws Overlapping milestone or actual native buffer/setup/mapping failure.
 */
export function captureRasterPhases(): Promise<PixelFrame[]> {
  if (pending !== undefined) {
    throw new Error('An explicit eight-phase capture is already active');
  }
  const buffers: GPUBuffer[] = [];
  try {
    for (let index = 0; index < 8; index++) {
      buffers.push(
        backend.device.createBuffer({
          label: 'Bounded native atmosphere output',
          size: 1280 * 240,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        })
      );
    }
    (owner as unknown as Access)._current.temporal.geometry.history.invalidate('atmosphere-sampling-probe');
    (owner as unknown as Access)._current.temporal.geometry.jitter.reset();
    return new Promise((complete, reject) => {
      pending = { buffers, phases: [], serials: [], index: 0, complete, reject };
    });
  } catch (error) {
    for (const buffer of buffers) {
      buffer.destroy();
    }
    throw error;
  }
}

/** Snapshot actual counters only at host milestones,not in the product loop.
 * @returns Original renderer dispatch totals and current sampling/raster inverse matrices.
 * @throws Before a real environment exists;the host waits for its normal readiness.
 */
export function inspectSampling() {
  const access = owner as unknown as Access;
  const current = access._current;
  const view = current.view as unknown as { _capture: { inverseProjection: readonly number[] } };
  const camera = access._scene.camera;
  return {
    serial: backend.frameSubmissionSerial,
    statistics: { ...current.view.statistics },
    inverseProjection: Array.from(view._capture.inverseProjection),
    baseInverse: Array.from(camera.frameView.inverseProjection),
    position: [camera.positionWC.x, camera.positionWC.y, camera.positionWC.z],
  };
}

/** Observe the original finite motion/current-camera helper and its counters in one Worker milestone.
 * @param count Actual accepted frames,32 for static or8 for moving in the frozen host plan.
 * @param moving Enable the existing original0.01metre camera action for these frames.
 * @returns Exact before/after counters and original same-frame camera/error samples.
 * @throws The existing native frame/runtime error;host watchdog bounds missing progress.
 */
export async function observeSampling(count: number, moving = false) {
  const before = inspectSampling();
  const samples = await environmentFixture.observeTemporalEnvironment(count, moving);
  return { before, after: inspectSampling(), samples };
}
