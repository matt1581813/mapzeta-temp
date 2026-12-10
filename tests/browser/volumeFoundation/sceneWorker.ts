import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { HomogeneousVolumePass } from '../../../src/render/features/volume/HomogeneousVolumePass.js';
import type { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
const create = WebGPUBackend.create;
const render = FramePipeline.prototype.render;
let backend: WebGPUBackend;
let failVolume = false;
let holdVolume = false;
let releaseVolume: (() => void) | undefined;
const prepareVolume = HomogeneousVolumePass.prototype.prepare;
/** Fail one completed native preparation to exercise real consumer/parent cleanup. */
HomogeneousVolumePass.prototype.prepare = function () {
  const prepared = prepareVolume.call(this);
  if (failVolume) {
    failVolume = false;
    return prepared.then(() => {
      throw new Error('Injected volume preparation failure after native creation');
    });
  }
  if (holdVolume) {
    holdVolume = false;
    return prepared.then(
      () =>
        new Promise<void>((resolve) => {
          releaseVolume = resolve;
        })
    );
  }
  return prepared;
};
const errors: string[] = [];
const counts = { textures: 0, views: 0, groups: 0, writes: 0, submits: 0, passes: 0 };
let pendingFrames: { remaining: number; resolve: (value: unknown) => void } | undefined;
interface Access {
  readonly _environment: Pick<NaturalEnvironment, 'snapshot'> & {
    readonly _current?: {
      readonly depth?: { readonly texture: GPUTexture };
      readonly hdr: { readonly _target: SceneColorSnapshot; readonly _volumeTarget?: SceneColorSnapshot };
    };
  };
}

/** Observe production native factories;all commands and submissions remain with the real runtime. */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  backend = await create.apply(this, args);
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const device = backend.device;
  const texture = device.createTexture.bind(device);
  const group = device.createBindGroup.bind(device);
  const write = device.queue.writeBuffer.bind(device.queue);
  const submit = device.queue.submit.bind(device.queue);
  const encoder = device.createCommandEncoder.bind(device);
  device.createTexture = (...args: Parameters<typeof texture>) => {
    counts.textures++;
    const result = texture(...args);
    const view = result.createView.bind(result);
    result.createView = (...values: Parameters<typeof view>) => {
      counts.views++;
      return view(...values);
    };
    return result;
  };
  device.createBindGroup = (...args: Parameters<typeof group>) => {
    counts.groups++;
    return group(...args);
  };
  device.queue.writeBuffer = (...args: Parameters<typeof write>) => {
    counts.writes++;
    return write(...args);
  };
  device.queue.submit = (...args: Parameters<typeof submit>) => {
    counts.submits++;
    return submit(...args);
  };
  device.createCommandEncoder = (...args: Parameters<typeof encoder>) => {
    const result = encoder(...args);
    const pass = result.beginRenderPass.bind(result);
    result.beginRenderPass = (...values: Parameters<typeof pass>) => {
      counts.passes++;
      return pass(...values);
    };
    return result;
  };
  const destroy = backend.destroy.bind(backend);
  backend.destroy = () => {
    destroy();
    scope.postMessage({
      __volumeFinal: true,
      state: {
        textures: backend.textureCount,
        buffers: backend.bufferCount,
        registry: backend.resources.resourceCount,
        errors,
      },
    });
  };
  return backend;
};

/** Count actual accepted frames without polling or replacing the native rAF schedule. */
FramePipeline.prototype.render = function (timestamp) {
  const serial = backend.frameSubmissionSerial;
  render.call(this, timestamp);
  if (
    pendingFrames !== undefined &&
    backend.frameSubmissionSerial > serial &&
    --pendingFrames.remaining === 0
  ) {
    const complete = pendingFrames.resolve;
    pendingFrames = undefined;
    complete(_state());
  }
};

/**
 * @private Snapshot native counters only in response to an explicit bounded test request.
 */
function _state() {
  return {
    held: releaseVolume !== undefined,
    serial: backend.frameSubmissionSerial,
    counts: { ...counts },
    resources: {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    },
    textureList: Array.from((backend as unknown as { _textures: Set<GPUTexture> })._textures, (texture) => ({
      label: texture.label,
      format: texture.format,
      width: texture.width,
    })),
    depthOwners: Array.from(
      (backend as unknown as { _indexedDepthOwners: Set<object> })._indexedDepthOwners,
      (owner) => owner.constructor.name
    ),
    recordDepth:
      (runtime as unknown as { _environment: { _current: { depth?: unknown } } })._environment._current
        .depth !== undefined,
    errors: [...errors],
    environment: (runtime as unknown as Access)._environment.snapshot(),
    adapter: {
      vendor: backend.device.adapterInfo.vendor,
      architecture: backend.device.adapterInfo.architecture,
      device: backend.device.adapterInfo.device,
      description: backend.device.adapterInfo.description,
    },
  };
}

/**
 * @private Copy the real centre pixel in the existing Scene encoder;map only after its original submission.
 */
function _capture(): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const target = (runtime as unknown as Access)._environment._current!.hdr._target;
    const depthRow = Math.ceil((target.width * 4) / 256) * 256;
    const buffer = backend.device.createBuffer({
      size: 512 + depthRow * target.height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const inspection = {
      /** Native FP32 product result and its common-HDR input,without a substitute rendering pass. */
      encode(encoder: GPUCommandEncoder) {
        const record = (runtime as unknown as Access)._environment._current!;
        const hdr = record.hdr;
        const target = hdr._volumeTarget ?? hdr._target;
        encoder.copyTextureToBuffer(
          { texture: target.texture, origin: [Math.floor(target.width / 2), Math.floor(target.height / 2)] },
          { buffer, offset: 0, bytesPerRow: 256 },
          [1, 1]
        );
        encoder.copyTextureToBuffer(
          {
            texture: hdr._target.texture,
            origin: [Math.floor(target.width / 2), Math.floor(target.height / 2)],
          },
          { buffer, offset: 256, bytesPerRow: 256 },
          [1, 1]
        );
        if (record.depth !== undefined) {
          encoder.copyTextureToBuffer(
            { texture: record.depth.texture, aspect: 'depth-only' },
            { buffer, offset: 512, bytesPerRow: depthRow },
            [target.width, target.height]
          );
        }
      },
      /** Remove only this inspection and asynchronously read its bounded buffer after acceptance. */
      endFrame(accepted: boolean) {
        backend.clearFrameInspection(inspection);
        void (async () => {
          try {
            if (!accepted) {
              throw new Error('Capture frame was discarded');
            }
            await buffer.mapAsync(GPUMapMode.READ);
            const bytes = buffer.getMappedRange();
            const result = Array.from(new Float32Array(bytes, 0, 4));
            const base = Array.from(new Float32Array(bytes, 256, 4));
            const rawDepth = new Float32Array(
              bytes,
              512 + Math.floor(target.height / 2) * depthRow + Math.floor(target.width / 2) * 4,
              1
            )[0];
            buffer.unmap();
            resolve({ ..._state(), result, base, rawDepth });
          } catch (error) {
            reject(error);
          } finally {
            buffer.destroy();
          }
        })();
      },
    };
    backend.setFrameInspection(inspection);
  });
}

/** Dispatch only test observations;forward all product messages unchanged. */
scope.onmessage = (event) => {
  const request = event.data;
  if (request.__volumeProbe) {
    void (async () => {
      try {
        if (request.operation === 'failVolume') {
          failVolume = true;
        }
        if (request.operation === 'holdVolume') {
          holdVolume = true;
        }
        if (request.operation === 'releaseVolume') {
          const complete = releaseVolume;
          releaseVolume = undefined;
          complete!();
        }
        const result =
          request.operation === 'capture'
            ? await _capture()
            : request.operation === 'frames'
              ? await new Promise((resolve) => {
                  pendingFrames = { remaining: request.count, resolve };
                })
              : _state();
        scope.postMessage({ __volumeReply: request.id, result });
      } catch (error) {
        scope.postMessage({ __volumeReply: request.id, error: String(error) });
      }
    })();
  } else {
    void runtime.handleMessage(request);
  }
};
