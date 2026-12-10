import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';

/**
 * @private Native observations must certify actual work,not a supported-status placeholder.
 */
function _assert(value: unknown, message: string): void {
  if (!value) {
    throw new Error(message);
  }
}

/** Validate initialization-only warmup,actual image pixels and continuing native Worker frames on the same device.
 * @returns Native copy/bitmap/texture lifetimes,one cold completion wait,thirteen original Scene submissions and exact uploaded pixel bytes.
 * @throws Native initialization/validation,bitmap/upload,frame-cadence or ownership failure;the parent runner retains the failure.
 */
export async function runExternalImageWarmupContract() {
  const gpu = navigator.gpu;
  const nativeRequestAdapter = gpu.requestAdapter;
  const nativeBitmap = createImageBitmap;
  const counts = {
    warmupCopies: 0,
    actualCopies: 0,
    queueCompletions: 0,
    warmupTextureDestroys: 0,
    bitmapCloses: 0,
    submits: 0,
  };
  const events: string[] = [];
  const errors: string[] = [];
  let adapter: GPUAdapter | undefined;
  let nativeRequestDevice: GPUAdapter['requestDevice'] | undefined;
  let backend: WebGPUBackend | undefined;
  let warmupTexture: GPUTexture | undefined;
  let warmupBitmap: ImageBitmap | undefined;
  let uploaded: GPUTexture | undefined;
  let readback: GPUBuffer | undefined;
  let scopeOpen = false;
  const copyFacts: {
    format: GPUTextureFormat;
    sourceWidth: number;
    sourceHeight: number;
    flipY: boolean | undefined;
    premultipliedAlpha: boolean | undefined;
  }[] = [];

  /** Observe the actual native bitmap object used by the one known initialization call;all work remains native. */
  async function _bitmap(source: ImageBitmapSource, options?: ImageBitmapOptions): Promise<ImageBitmap> {
    const bitmap = await nativeBitmap(source, options);
    const close = bitmap.close;
    warmupBitmap = bitmap;
    bitmap.close = function (this: ImageBitmap) {
      counts.bitmapCloses++;
      events.push('bitmap.close');
      close.call(this);
    };
    return bitmap;
  }
  // This exclusive functional fixture only calls the admitted source/options overload during initialization.
  globalThis.createImageBitmap = _bitmap as typeof createImageBitmap;
  /** Instrument the single actual device returned to the production Backend;no fake adapter/device/copy is supplied. */
  gpu.requestAdapter = async function (this: GPU, options?: GPURequestAdapterOptions) {
    adapter = (await nativeRequestAdapter.call(this, options))!;
    nativeRequestDevice = adapter.requestDevice;
    adapter.requestDevice = async function (this: GPUAdapter, descriptor?: GPUDeviceDescriptor) {
      const device = await nativeRequestDevice!.call(this, descriptor);
      const texture = device.createTexture;
      const copy = device.queue.copyExternalImageToTexture;
      const done = device.queue.onSubmittedWorkDone;
      const submit = device.queue.submit;
      device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
      /** Track only the explicitly labeled transient texture;its owner is the real initialization helper. */
      device.createTexture = function (this: GPUDevice, descriptor: GPUTextureDescriptor) {
        const result = texture.call(this, descriptor);
        if (descriptor.label === 'MapZeta external image copy warmup') {
          warmupTexture = result;
          const destroy = result.destroy;
          result.destroy = function (this: GPUTexture) {
            counts.warmupTextureDestroys++;
            events.push('warmup.destroy');
            destroy.call(this);
          };
        }
        return result;
      };
      /** Forward the real image copy and capture the original native arguments at invocation. */
      device.queue.copyExternalImageToTexture = function (this: GPUQueue, source, destination, size) {
        if (destination.texture === warmupTexture) {
          counts.warmupCopies++;
          events.push('warmup.copy');
          const image = source.source as ImageBitmap;
          copyFacts.push({
            format: destination.texture.format,
            sourceWidth: image.width,
            sourceHeight: image.height,
            flipY: source.flipY,
            premultipliedAlpha: destination.premultipliedAlpha,
          });
        } else {
          counts.actualCopies++;
        }
        copy.call(this, source, destination, size);
      };
      /** Observe actual cold completion requests;later readback uses native mapAsync,not this queue method. */
      device.queue.onSubmittedWorkDone = function (this: GPUQueue) {
        counts.queueCompletions++;
        events.push('queue.done');
        return done.call(this);
      };
      /** Count each actual production submit without changing command order or accepting a synthetic frame. */
      device.queue.submit = function (this: GPUQueue, buffers) {
        counts.submits++;
        events.push('submit');
        submit.call(this, buffers);
      };
      return device;
    };
    return adapter;
  };

  try {
    backend = await WebGPUBackend.create(
      new OffscreenCanvas(4, 4),
      { width: 4, height: 4, clearColor: [0.1, 0.2, 0.3, 1] },
      { r: 0.1, g: 0.2, b: 0.3, a: 1 }
    );
    // Restore browser startup methods before any unrelated feature preparation could use them.
    gpu.requestAdapter = nativeRequestAdapter;
    adapter!.requestDevice = nativeRequestDevice!;
    globalThis.createImageBitmap = nativeBitmap;
    _assert(backend.externalImageCopyWarmup.status === 'complete', 'Real copy warmup did not complete');
    _assert(
      counts.warmupCopies === 1 &&
        counts.queueCompletions === 1 &&
        counts.warmupTextureDestroys === 1 &&
        counts.bitmapCloses === 1,
      'Cold native warmup lifetime counts differ'
    );
    _assert(warmupBitmap!.width === 0 && warmupBitmap!.height === 0, 'Warmup bitmap remains open');
    _assert(
      counts.submits === 0 && backend.frameSubmissionSerial === 0,
      'Warmup created a Scene command submission'
    );
    _assert(
      copyFacts[0]!.format === 'rgba8unorm' &&
        copyFacts[0]!.sourceWidth === 1 &&
        copyFacts[0]!.sourceHeight === 1 &&
        copyFacts[0]!.flipY === false &&
        copyFacts[0]!.premultipliedAlpha === false,
      'Native copy did not use the original prewarm options'
    );
    const coldEvents = events.slice();
    const device = backend.device;
    device.pushErrorScope('validation');
    scopeOpen = true;
    for (let frame = 0; frame < 12; frame++) {
      await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      backend.draw();
    }
    _assert(
      backend.frameSubmissionSerial === 12 && counts.submits === 12,
      'Stable native Worker frames did not submit real new work'
    );
    _assert(
      counts.queueCompletions === 1 && counts.warmupCopies === 1,
      'Stable frames repeated a warmup or completion wait'
    );

    const bitmap = await nativeBitmap(new ImageData(new Uint8ClampedArray([17, 61, 173, 255]), 1, 1));
    try {
      uploaded = backend.createTextureResource({
        size: [1, 1],
        format: 'rgba8unorm',
        usage:
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.RENDER_ATTACHMENT,
      });
      device.queue.copyExternalImageToTexture(
        { source: bitmap, flipY: false },
        { texture: uploaded, premultipliedAlpha: false },
        { width: 1, height: 1 }
      );
    } finally {
      bitmap.close();
    }
    readback = backend.createBufferResource({
      size: 256,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    let encoder: GPUCommandEncoder | undefined;
    const begin = backend.beginFrame;
    const end = backend.endFrame;
    /** Borrow the actual frame encoder for one finite image readback;do not create another submit or scheduling path. */
    backend.beginFrame = function (this: WebGPUBackend) {
      encoder = begin.call(this);
      return encoder;
    };
    /** Add the native pixel copy before the same original FrameTransaction accepts its command buffer. */
    backend.endFrame = function (this: WebGPUBackend) {
      encoder!.copyTextureToBuffer({ texture: uploaded! }, { buffer: readback!, bytesPerRow: 256 }, [1, 1]);
      end.call(this);
    };
    try {
      await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      backend.draw();
    } finally {
      backend.beginFrame = begin;
      backend.endFrame = end;
    }
    await readback.mapAsync(GPUMapMode.READ);
    let pixel: number[];
    try {
      pixel = Array.from(new Uint8Array(readback.getMappedRange(), 0, 4));
    } finally {
      readback.unmap();
    }
    _assert(
      pixel.every((value, index) => value === [17, 61, 173, 255][index]),
      'Actual image upload bytes changed after warmup'
    );
    backend.releaseBufferResource(readback);
    readback = undefined;
    backend.releaseTextureResource(uploaded);
    uploaded = undefined;
    const validation = await device.popErrorScope();
    scopeOpen = false;
    _assert(validation === null, validation?.message ?? '');
    _assert(errors.length === 0, errors.join('\n'));
    _assert(
      counts.queueCompletions === 1 && counts.warmupCopies === 1 && counts.actualCopies === 1,
      'Warmup repeated or hid the real external upload'
    );
    const remaining = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      registry: backend.resources.resourceCount,
    };
    _assert(
      remaining.buffers === 0 && remaining.textures === 0 && remaining.registry === 0,
      'Image warmup/readback left owned GPU resources'
    );
    return {
      adapter: { vendor: backend.adapterInfo.vendor, architecture: backend.adapterInfo.architecture },
      outcome: backend.externalImageCopyWarmup,
      counts,
      coldEvents,
      copyFacts,
      pixel,
      submissions: backend.frameSubmissionSerial,
      remaining,
      errors,
    };
  } finally {
    gpu.requestAdapter = nativeRequestAdapter;
    if (adapter !== undefined && nativeRequestDevice !== undefined) {
      adapter.requestDevice = nativeRequestDevice;
    }
    globalThis.createImageBitmap = nativeBitmap;
    if (backend !== undefined) {
      if (backend.frameActive) {
        backend.abortFrame();
      }
      if (scopeOpen) {
        await backend.device.popErrorScope();
      }
      if (readback !== undefined) {
        backend.releaseBufferResource(readback);
      }
      if (uploaded !== undefined) {
        backend.releaseTextureResource(uploaded);
      }
      backend.destroy();
    }
  }
}

/** Validate the actual native device-loss window while the production factory awaits its initialization copy.
 * @returns Rejected-startup message,real destroyed-device reason,native cleanup/scope counts and zero Scene submits.
 * @throws A factory that publishes a lost device,missing native cleanup or an unexpected uncaptured GPU error.
 */
export async function runExternalImageWarmupLossContract() {
  const gpu = navigator.gpu;
  const requestAdapter = gpu.requestAdapter;
  const bitmapFactory = createImageBitmap;
  const canvas = new OffscreenCanvas(4, 4);
  const context = canvas.getContext('webgpu')!;
  const unconfigure = context.unconfigure;
  const counts = {
    copies: 0,
    completions: 0,
    deviceDestroys: 0,
    textureCreates: 0,
    textureDestroys: 0,
    unconfigures: 0,
    pushes: 0,
    pops: 0,
    scopeAtCompletion: 0,
    submits: 0,
  };
  const errors: string[] = [];
  let adapter: GPUAdapter | undefined;
  let requestDevice: GPUAdapter['requestDevice'] | undefined;
  let bitmap: ImageBitmap | undefined;
  let backend: WebGPUBackend | undefined;
  let lost: GPUDeviceLostInfo | undefined;
  /** Observe the actual native bitmap,which the helper must close even after its device disappears. */
  async function _bitmap(source: ImageBitmapSource, options?: ImageBitmapOptions): Promise<ImageBitmap> {
    bitmap = await bitmapFactory(source, options);
    return bitmap;
  }
  globalThis.createImageBitmap = _bitmap as typeof createImageBitmap;
  /** Observe real context detachment from the failed cold factory. */
  context.unconfigure = function (this: GPUCanvasContext) {
    counts.unconfigures++;
    unconfigure.call(this);
  };
  /** Use a genuine native adapter/device and inject its actual destruction only after the first copy is accepted. */
  gpu.requestAdapter = async function (this: GPU, options?: GPURequestAdapterOptions) {
    adapter = (await requestAdapter.call(this, options))!;
    requestDevice = adapter.requestDevice;
    adapter.requestDevice = async function (this: GPUAdapter, descriptor?: GPUDeviceDescriptor) {
      const device = await requestDevice!.call(this, descriptor);
      const texture = device.createTexture;
      const destroy = device.destroy;
      const push = device.pushErrorScope;
      const pop = device.popErrorScope;
      const copy = device.queue.copyExternalImageToTexture;
      const done = device.queue.onSubmittedWorkDone;
      const submit = device.queue.submit;
      device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
      /** Observe native object creation and real explicit retirement without substituting either operation. */
      device.createTexture = function (this: GPUDevice, descriptor: GPUTextureDescriptor) {
        const result = texture.call(this, descriptor);
        const retire = result.destroy;
        counts.textureCreates++;
        result.destroy = function (this: GPUTexture) {
          counts.textureDestroys++;
          retire.call(this);
        };
        return result;
      };
      /** One injection and one factory-owned release may both call the spec-idempotent native destroy method. */
      device.destroy = function (this: GPUDevice) {
        counts.deviceDestroys++;
        destroy.call(this);
      };
      /** Preserve the genuine validation stack. */
      device.pushErrorScope = function (this: GPUDevice, filter) {
        counts.pushes++;
        push.call(this, filter);
      };
      /** Observe that the cold scope is popped before the original GPU wait. */
      device.popErrorScope = function (this: GPUDevice) {
        counts.pops++;
        return pop.call(this);
      };
      /** Perform the real copy before the injected native loss. */
      device.queue.copyExternalImageToTexture = function (this: GPUQueue, source, destination, size) {
        counts.copies++;
        copy.call(this, source, destination, size);
      };
      /** Hold completion observation until the real device.lost resolves;the product receives the original native completion outcome. */
      device.queue.onSubmittedWorkDone = async function (this: GPUQueue) {
        counts.completions++;
        counts.scopeAtCompletion = counts.pushes - counts.pops;
        const completed = done.call(this).then(
          () => ({ error: undefined as unknown }),
          (error) => ({ error })
        );
        device.destroy();
        lost = await device.lost;
        const outcome = await completed;
        if (outcome.error !== undefined) {
          throw outcome.error;
        }
      };
      /** A failed initialization must never submit a Scene frame. */
      device.queue.submit = function (this: GPUQueue, buffers) {
        counts.submits++;
        submit.call(this, buffers);
      };
      return device;
    };
    return adapter;
  };
  try {
    let message = '';
    try {
      backend = await WebGPUBackend.create(
        canvas,
        { width: 4, height: 4, clearColor: [0, 0, 0, 1] },
        { r: 0, g: 0, b: 0, a: 1 }
      );
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    _assert(
      backend === undefined && message.startsWith('WebGPU device lost during image-copy warmup:'),
      'Lost native device was published by the factory'
    );
    _assert(lost?.reason === 'destroyed', 'Fixture did not receive real native device loss');
    _assert(
      counts.copies === 1 &&
        counts.completions === 1 &&
        counts.textureCreates === 1 &&
        counts.textureDestroys === 1,
      'Lost warmup did not release its one actual temporary texture'
    );
    _assert(
      counts.unconfigures === 1 &&
        counts.deviceDestroys === 2 &&
        counts.scopeAtCompletion === 0 &&
        counts.pushes === counts.pops &&
        counts.submits === 0,
      'Failed native factory stranded context/scope/submit ownership'
    );
    _assert(bitmap!.width === 0 && bitmap!.height === 0, 'Lost warmup retained an open native bitmap');
    _assert(errors.length === 0, errors.join('\n'));
    return {
      initializationRejected: true,
      message,
      nativeLoss: { reason: lost!.reason, message: lost!.message },
      counts,
      bitmapClosed: bitmap!.width === 0,
      errors,
    };
  } finally {
    gpu.requestAdapter = requestAdapter;
    if (adapter !== undefined && requestDevice !== undefined) {
      adapter.requestDevice = requestDevice;
    }
    globalThis.createImageBitmap = bitmapFactory;
    context.unconfigure = unconfigure;
    backend?.destroy();
  }
}
