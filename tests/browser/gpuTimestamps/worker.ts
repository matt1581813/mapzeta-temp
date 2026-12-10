import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { GpuTimestampCapture } from '../shared/GpuTimestampCapture.js';
import { ComputeSubmissionProbe } from '../shared/ComputeSubmissionProbe.js';

/**
 * @private Fail the real hardware contract without replacing unsupported timing with a successful value.
 */
function _assert(value: unknown, message: string): asserts value {
  if (!value) {
    throw new Error(message);
  }
}

/** Run bounded timestamp queries on actual render/compute work in the original Scene Worker encoder.
 * @returns Hardware feature admission,121 actual Scene submissions,one out-of-window copy/map,real pixels/storage and native resource lifetimes.
 * @throws Unsupported timestamp capability or any actual native validation,resource,submission or readback mismatch.
 */
async function _run() {
  const request = GPUAdapter.prototype.requestDevice;
  let adapterSupported = false;
  let requested = false;
  // Test-only cold native request ingress. Ordinary Backend/create and both formal Worker graphs remain untouched.
  GPUAdapter.prototype.requestDevice = function (descriptor?: GPUDeviceDescriptor) {
    adapterSupported = this.features.has('timestamp-query');
    const required = new Set(descriptor?.requiredFeatures ?? []);
    if (adapterSupported) {
      required.add('timestamp-query');
      requested = true;
    }
    return request.call(this, { ...descriptor, requiredFeatures: [...required] });
  };
  let backend: WebGPUBackend;
  try {
    backend = await WebGPUBackend.create(
      new OffscreenCanvas(4, 4),
      { width: 4, height: 4, clearColor: [0, 0, 0, 1] },
      { r: 0, g: 0, b: 0, a: 1 }
    );
  } finally {
    GPUAdapter.prototype.requestDevice = request;
  }
  const device = backend.device;
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const color = backend.createTextureResource({
    size: [4, 4],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const view = backend.createTextureView(color);
  const storage = backend.createBufferResource({
    size: 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  });
  const pixels = backend.createBufferResource({
    size: 1280,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  device.queue.writeBuffer(storage, 0, new Uint32Array([0]));
  const vertex = device.createShaderModule({
    code: '@vertex fn main(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{let p=array(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);}',
  });
  const fragment = device.createShaderModule({
    code: '@fragment fn main()->@location(0)vec4f{return vec4f(0,1,0,1);}',
  });
  const compute = device.createShaderModule({
    code: '@group(0)@binding(0)var<storage,read_write>data:array<u32>;@compute @workgroup_size(1)fn main(){data[0]+=1;}',
  });
  const renderPipeline = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module: vertex, entryPoint: 'main' },
    fragment: { module: fragment, entryPoint: 'main', targets: [{ format: 'rgba8unorm' }] },
    primitive: { topology: 'triangle-list' },
  });
  const computePipeline = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: compute, entryPoint: 'main' },
  });
  const group = device.createBindGroup({
    layout: computePipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: storage } }],
  });
  const counts = { queries: 0, buffers: 0, queryDestroys: 0, bufferDestroys: 0, queueCompletions: 0 };
  const native = {
    query: device.createQuerySet,
    buffer: device.createBuffer,
    done: device.queue.onSubmittedWorkDone,
  };
  /** Observe actual diagnostic allocations;all resources remain native and are destroyed by the capture owner. */
  device.createQuerySet = function (descriptor) {
    counts.queries++;
    const value = native.query.call(this, descriptor);
    const destroy = value.destroy;
    value.destroy = function () {
      counts.queryDestroys++;
      destroy.call(this);
    };
    return value;
  };
  /** Count only allocations made after the actual fixture owns its ordinary resources. */
  device.createBuffer = function (descriptor) {
    counts.buffers++;
    const value = native.buffer.call(this, descriptor);
    const destroy = value.destroy;
    value.destroy = function () {
      counts.bufferDestroys++;
      destroy.call(this);
    };
    return value;
  };
  /** Any frame queue-completion wait is an actual contract failure. */
  device.queue.onSubmittedWorkDone = function () {
    counts.queueCompletions++;
    return native.done.call(this);
  };
  const capture = new GpuTimestampCapture(device, { enabled: true, adapterSupported });
  const probe = new ComputeSubmissionProbe(backend);
  const renderDescriptor: GPURenderPassDescriptor = {
    label: 'Timestamp actual render',
    colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
  };
  const computeDescriptor: GPUComputePassDescriptor = { label: 'Timestamp actual compute' };
  let scopeOpen = false;
  let copyRecoveredOutput = false;
  let recoveryProbe: ComputeSubmissionProbe | undefined;
  try {
    _assert(
      adapterSupported && requested && capture.capabilities.supported,
      'Hardware timestamp-query is unavailable;no real duration claim can be made'
    );
    device.pushErrorScope('validation');
    scopeOpen = true;
    capture.beginCapture({ maximumPassesPerFrame: 2, maximumCaptureFrames: 121 });
    const measuredEffect = {
      surface: undefined,
      /** The original frame transaction remains the only frame owner. */ beginFrame() {},
      /** Both measured passes and resolves use the real original encoder. */ encode(
        encoder: GPUCommandEncoder
      ) {
        const r = capture.beginPass('render', renderDescriptor.label!)!;
        renderDescriptor.timestampWrites = r.timestampWrites;
        const pass = encoder.beginRenderPass(renderDescriptor);
        pass.setPipeline(renderPipeline);
        pass.draw(3);
        pass.end();
        capture.endPass(encoder, r);
        const c = capture.beginPass('compute', computeDescriptor.label!)!;
        computeDescriptor.timestampWrites = c.timestampWrites;
        const work = encoder.beginComputePass(computeDescriptor);
        work.setPipeline(computePipeline);
        work.setBindGroup(0, group);
        work.dispatchWorkgroups(1);
        work.end();
        capture.endPass(encoder, c);
        if (copyRecoveredOutput) {
          encoder.copyBufferToBuffer(storage, 0, pixels, 1024, 4);
        }
      },
      /** Nothing temporal is published by this fixture. */ endFrame() {},
    };
    backend.setFrameEffect(measuredEffect);
    for (let frame = 0; frame < 121; frame++) {
      await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      capture.beginFrame(frame);
      try {
        backend.draw();
        capture.endFrame();
      } catch (error) {
        capture.abortFrame();
        throw error;
      }
    }
    // The finite native observer exposes live arrays;detach them only at these two post-frame boundaries.
    const beforeBoundary = structuredClone(probe.snapshot);
    const serial = backend.frameSubmissionSerial;
    const result = await capture.endCapture();
    const afterBoundary = structuredClone(probe.snapshot);
    _assert(
      serial === 121 && backend.frameSubmissionSerial === serial,
      'Diagnostic readback changed the Scene submission serial'
    );
    _assert(result.supported && result.frameCount === 121, 'Native frame rows are incomplete');
    _assert(
      result.frames.every(
        (frame) =>
          frame.passes.length === 2 &&
          frame.passes.every(
            (pass) =>
              pass.durationMilliseconds !== null &&
              Number.isFinite(pass.durationMilliseconds) &&
              pass.durationMilliseconds >= 0
          )
      ),
      'Actual GPU timestamps are unavailable or invalid'
    );
    // Copy fixture data on the next normal Scene submission after timing has stopped;the timed result remains detached.
    backend.setFrameEffect({
      surface: undefined,
      /** No second clock/driver. */ beginFrame() {},
      /** The output check stays on the same real Scene path. */ encode(encoder) {
        encoder.copyTextureToBuffer({ texture: color }, { buffer: pixels, bytesPerRow: 256 }, [4, 4]);
        encoder.copyBufferToBuffer(storage, 0, pixels, 1024, 4);
      },
      /** No temporal effect state. */ endFrame() {},
    });
    await new Promise<number>((resolve) => requestAnimationFrame(resolve));
    backend.draw();
    await pixels.mapAsync(GPUMapMode.READ);
    let green: boolean;
    let executions: number;
    try {
      const bytes = new Uint8Array(pixels.getMappedRange());
      green = true;
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const offset = y * 256 + x * 4;
          green &&=
            bytes[offset] === 0 &&
            bytes[offset + 1] === 255 &&
            bytes[offset + 2] === 0 &&
            bytes[offset + 3] === 255;
        }
      }
      executions = new DataView(bytes.buffer).getUint32(1024, true);
    } finally {
      pixels.unmap();
    }
    _assert(
      green && executions === 121,
      'Actual timed render/compute work did not produce the expected native bytes'
    );
    const postWindowSceneSubmissions = backend.frameSubmissionSerial;
    const timedCounts = { ...counts };
    probe.stop();
    recoveryProbe = new ComputeSubmissionProbe(backend, true);
    capture.beginCapture({ maximumPassesPerFrame: 2, maximumCaptureFrames: 3 });
    copyRecoveredOutput = true;
    backend.setFrameEffect(measuredEffect);
    await new Promise<number>((resolve) => requestAnimationFrame(resolve));
    capture.beginFrame(17);
    let rejected: string | undefined;
    try {
      backend.draw();
    } catch (error) {
      rejected = String(error);
      capture.abortFrame();
    }
    _assert(
      rejected?.includes('intentional compute contract submit rejection'),
      'Expected actual submit-boundary rejection was not observed'
    );
    const rejectedSerial = backend.frameSubmissionSerial;
    const indexedAfterAbort = capture.state.indexedSourceCount;
    _assert(
      rejectedSerial === postWindowSceneSubmissions && indexedAfterAbort === 0,
      'Rejected frame published Scene state or retained its timestamp source'
    );
    await new Promise<number>((resolve) => requestAnimationFrame(resolve));
    capture.beginFrame(17);
    backend.draw();
    capture.endFrame();
    const recoveredSerial = backend.frameSubmissionSerial;
    const recovered = await capture.endCapture();
    _assert(
      recovered.frameCount === 1 &&
        recovered.frames[0]!.sourceFrameNumber === 17 &&
        recovered.frames[0]!.captureFrameIndex === 1,
      'Retry joined the aborted timestamp row'
    );
    await pixels.mapAsync(GPUMapMode.READ, 1024, 4);
    let recoveredExecutions: number;
    try {
      recoveredExecutions = new DataView(pixels.getMappedRange(1024, 4)).getUint32(0, true);
    } finally {
      pixels.unmap();
    }
    _assert(recoveredExecutions === 122, 'Rejected GPU commands executed or accepted retry did not execute');
    const recoveryObservation = structuredClone(recoveryProbe.snapshot);
    recoveryProbe.stop();
    recoveryProbe = undefined;
    const validation = await device.popErrorScope();
    scopeOpen = false;
    _assert(validation === null, validation?.message ?? '');
    _assert(errors.length === 0, errors.join('\n'));
    backend.setFrameEffect(undefined);
    backend.releaseBufferResource(pixels);
    backend.releaseBufferResource(storage);
    backend.releaseTextureResource(color);
    const remaining = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      registry: backend.resources.resourceCount,
    };
    _assert(
      Object.values(remaining).every((value) => value === 0),
      'Fixture ownership is still live'
    );
    return {
      adapter: { vendor: backend.adapterInfo.vendor, architecture: backend.adapterInfo.architecture },
      requested,
      adapterSupported,
      restoredRequest: GPUAdapter.prototype.requestDevice === request,
      beforeBoundary,
      afterBoundary,
      timedSceneSubmissions: serial,
      postWindowSceneSubmissions,
      finalSceneSubmissions: backend.frameSubmissionSerial,
      capture: result,
      counts: timedCounts,
      totalCounts: { ...counts },
      pixel: { green, computeExecutions: executions },
      recovery: {
        rejected,
        rejectedSerial,
        recoveredSerial,
        indexedAfterAbort,
        recoveredExecutions,
        capture: recovered,
        observation: recoveryObservation,
      },
      remaining,
      errors,
    };
  } finally {
    recoveryProbe?.stop();
    probe.stop();
    capture.destroy();
    backend.setFrameEffect(undefined);
    if (scopeOpen) {
      await device.popErrorScope();
    }
    device.createQuerySet = native.query;
    device.createBuffer = native.buffer;
    device.queue.onSubmittedWorkDone = native.done;
    backend.destroy();
  }
}

/** Only the explicit native acceptance command starts this real Worker fixture. */
self.onmessage = () => {
  void _run().then(
    (result) => self.postMessage({ type: 'result', result }),
    (error) =>
      self.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) })
  );
};
