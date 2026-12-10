import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { TemporalResolvePass } from '../../../src/render/features/temporalReconstruction/TemporalResolvePass.js';
import type { TemporalResolvePassOptions } from '../../../src/render/features/temporalReconstruction/TemporalResolvePass.js';
import type { TemporalHistoryFrame } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';

/**
 * @private Snapshot only explicit native ownership at finite test boundaries.
 */
function _state(backend: WebGPUBackend) {
  return {
    textures: backend.textureCount,
    buffers: backend.bufferCount,
    registry: backend.resources.resourceCount,
  };
}
/**
 * @private Both synchronous attachment loans must clear after successful and failed native encoding.
 */
function _borrowed(pass: TemporalResolvePass): boolean {
  const native = pass as unknown as {
    readonly _attachment: { view: GPUTextureView | undefined };
    readonly _secondary: { view: GPUTextureView | undefined };
  };
  return native._attachment.view === undefined && native._secondary.view === undefined;
}

/** Check actual native submit/dual-attachment failure recovery and bounded asynchronous cancellation.
 * @param backend Existing sole Scene native owner.
 * @param pass Actual prepared two-output production consumer.
 * @param options Matching fixed inputs,outputs and private parameter storage;no product behavior is mocked.
 * @param output Actual registered parent textures behind that consumer's borrowed output views.
 * @returns Per-fault acceptance,real restored pixels and native-owner counts before/after rollback.
 * @throws Actual restoration,mapping or unmatched native transaction error.
 */
export async function verifyResolveLifetime(
  backend: WebGPUBackend,
  pass: TemporalResolvePass,
  options: TemporalResolvePassOptions,
  output: TemporalHistoryFrame
) {
  const device = backend.device;
  const read = backend.createBufferResource({
    size: 512,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const faults = [];
  options.values.options[3] = 0;
  try {
    for (const fault of ['pass', 'beforeSubmit', 'afterSubmit'] as const) {
      const serial = backend.frameSubmissionSerial;
      const nativeSubmit = device.queue.submit;
      const nativeEnd = backend.endNativeFrame.bind(backend);
      const encoder = backend.beginFrame();
      let failure;
      if (fault === 'beforeSubmit') {
        device.queue.submit = () => {
          throw new Error('Intentional temporal native submit rejection');
        };
      }
      if (fault === 'afterSubmit') {
        backend.endNativeFrame = () => {
          nativeEnd();
          throw new Error('Intentional temporal accepted observer failure');
        };
      }
      if (fault === 'pass') {
        const begin = encoder.beginRenderPass.bind(encoder);
        encoder.beginRenderPass = (descriptor) => {
          const native = begin(descriptor);
          native.setPipeline = () => {
            throw new Error('Intentional temporal dual-output native pass failure');
          };
          return native;
        };
      }
      try {
        pass.encode(encoder);
        backend.endFrame();
      } catch (error) {
        failure = String(error);
        if (backend.frameActive) {
          backend.abortFrame();
        }
      } finally {
        device.queue.submit = nativeSubmit;
        backend.endNativeFrame = nativeEnd;
      }
      const accepted = backend.frameSubmissionSerial - serial;
      const borrowed = _borrowed(pass);
      const recover = backend.beginFrame();
      pass.encode(recover);
      recover.copyTextureToBuffer(
        { texture: output.color.texture, origin: { x: 2, y: 2 } },
        { buffer: read, bytesPerRow: 256 },
        [1, 1]
      );
      recover.copyTextureToBuffer(
        { texture: output.depth.texture, origin: { x: 2, y: 2 } },
        { buffer: read, bytesPerRow: 256, offset: 256 },
        [1, 1]
      );
      backend.endFrame();
      await read.mapAsync(GPUMapMode.READ);
      const values = new Float32Array(read.getMappedRange());
      const color = values[0]!;
      const depth = values[64]!;
      read.unmap();
      faults.push({
        fault,
        failure,
        accepted,
        borrowed,
        color,
        depth,
        recovered: backend.frameSubmissionSerial === serial + accepted + 1,
      });
    }
  } finally {
    if (backend.frameActive) {
      backend.abortFrame();
    }
    backend.releaseBufferResource(read);
  }
  const before = _state(backend);
  const partial = new TemporalResolvePass(backend, options);
  const nativeUniform = backend.createUniformBindGroup.bind(backend);
  let partialError;
  backend.createUniformBindGroup = () => {
    throw new Error('Intentional temporal uniform creation failure');
  };
  try {
    await partial.prepare();
  } catch (error) {
    partialError = String(error);
  } finally {
    backend.createUniformBindGroup = nativeUniform;
    partial.destroy();
  }
  const afterPartial = _state(backend);
  // A distinct real parent forces native material preparation;the original fixed inputs already hit the prepared group cache.
  const lateTexture = backend.createTextureResource({
    size: [1, 1],
    format: 'rgba32float',
    usage: GPUTextureUsage.TEXTURE_BINDING,
  });
  const lateView = backend.createTextureView(lateTexture);
  const controller = new AbortController();
  const late = new TemporalResolvePass(backend, {
    ...options,
    sources: [lateView, options.sources[1], options.sources[2], options.sources[3], options.sources[4]],
    signal: controller.signal,
  });
  const create = backend.createBindGroup.bind(backend);
  let arrived!: () => void;
  let release!: () => void;
  const arrival = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  backend.createBindGroup = async (descriptor) => {
    const group = await create(descriptor);
    if (Array.from(descriptor.entries).length === 5) {
      arrived();
      await gate;
    }
    return group;
  };
  const pending = late.prepare().then(
    () => ({ ok: true, error: '' }),
    (error) => ({ ok: false, error: String(error) })
  );
  let cancellation;
  try {
    await arrival;
    controller.abort();
    late.destroy();
    release();
    cancellation = await pending;
  } finally {
    backend.createBindGroup = create;
    release();
    late.destroy();
    backend.releaseTextureResource(lateTexture);
  }
  return { faults, before, partialError, afterPartial, cancellation, afterCancellation: _state(backend) };
}
