import { Matrix4 } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ModelCollection } from '../../../src/render/features/model/ModelCollection.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { readModelOptions } from '../../../src/shared/protocol/ModelProtocol.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';

/**
 * @private Build a fixed actual glTF input;the production Resource Worker owns parsing and typed geometry.
 */
function _triangle(): string {
  const bytes = new Uint8Array(48);
  new Float32Array(bytes.buffer, 0, 10).set([99, -1, -1, 0, 1, -1, 0, 0, 1, 0]);
  new Uint16Array(bytes.buffer, 40, 4).set([99, 0, 1, 2]);
  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } }],
    buffers: [
      { byteLength: 48, uri: 'data:application/octet-stream;base64,' + btoa(String.fromCharCode(...bytes)) },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 4, byteLength: 36 },
      { buffer: 0, byteOffset: 40, byteLength: 8 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [-1, -1, 0], max: [1, 1, 0] },
      { bufferView: 1, byteOffset: 2, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
  };
  return 'data:model/gltf+json;base64,' + btoa(JSON.stringify(gltf));
}

/** Verify the actual model owner uploads mapped geometry,then retains it across real Worker-rAF indexed frames.
 * @returns Native mapped bytes/allocations,32 completed-frame facts,aligned write readback and final resource ledgers.
 * @throws Real Resource Worker/model/native/scheduling errors;all hooks only observe external native API boundaries.
 */
export async function runModelUploadContract() {
  const child = new Worker('/dist/workers/resourceWorker.js', {
    type: 'module',
    name: 'MapZeta mapped model resource contract',
  });
  const channel = new MessageChannel();
  const connecting = ResourceClient.connect(channel.port1, { publication: { maxPending: 8 } });
  child.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 2 },
    [channel.port2]
  );
  const client = await connecting;
  const scene = new Scene(
    [0, 0, 0, 1],
    { shouldAnimate: false },
    {
      view: {
        destination: { x: 3, y: 0, z: 0 },
        orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
      },
      projection: { kind: 'orthographic', width: 4, near: 0.1, far: 100 },
    },
    16,
    16
  );
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(16, 16),
    { width: 16, height: 16, clearColor: [0, 0, 0, 1] },
    scene.backgroundColor
  );
  const device = backend.device;
  const info = backend.adapterInfo;
  const adapter = {
    vendor: info.vendor,
    architecture: info.architecture,
    device: info.device,
    description: info.description,
  };
  const errors: string[] = [];
  const mapped: { buffer: GPUBuffer; size: number; usage: number; unmaps: number; bytes: number[] }[] = [];
  const written: GPUBuffer[] = [];
  const indexCounts: number[] = [];
  const depthClears: number[] = [];
  const pipelineDepths: GPUDepthStencilState[] = [];
  const waiters: { frame: number; resolve: () => void; reject: (error: unknown) => void }[] = [];
  let bufferCreates = 0;
  let renderBundles = 0;
  const recordedIndices = new WeakMap<GPURenderBundle, number[]>();
  let ready!: () => void;
  let rejectReady!: (error: unknown) => void;
  const loaded = new Promise<void>((resolve, reject) => {
    ready = resolve;
    rejectReady = reject;
  });
  const nativeCreate = device.createBuffer;
  const nativeWrite = device.queue.writeBuffer;
  const nativeBegin = backend.beginFrame;
  const nativeEnd = backend.endNativeFrame;
  const nativePipeline = device.createRenderPipelineAsync;
  const nativeBundle = device.createRenderBundleEncoder;
  /** Observe the bytes written by ModelCollection before its real native unmap;no product upload algorithm is replaced. */
  device.createBuffer = function (this: GPUDevice, descriptor: GPUBufferDescriptor): GPUBuffer {
    bufferCreates++;
    const buffer = nativeCreate.call(this, descriptor);
    if (descriptor.mappedAtCreation) {
      const row = {
        buffer,
        size: descriptor.size,
        usage: descriptor.usage,
        unmaps: 0,
        bytes: [] as number[],
      };
      const unmap = buffer.unmap;
      const getRange = buffer.getMappedRange;
      let actualRange: ArrayBuffer | undefined;
      mapped.push(row);
      /** Observe the exact mapping acquired by the product;WebGPU forbids acquiring that same range twice. */ buffer.getMappedRange =
        function (this: GPUBuffer, ...args: Parameters<GPUBuffer['getMappedRange']>) {
          actualRange = getRange.apply(this, args);
          return actualRange;
        };
      /** Read that existing mapping before its native unmap detaches it. */ buffer.unmap = function (
        this: GPUBuffer
      ) {
        row.bytes = Array.from(new Uint8Array(actualRange!));
        row.unmaps++;
        unmap.call(this);
      };
    }
    return buffer;
  };
  /** Observe native depth contracts compiled by the actual StaticModelProgram. */
  device.createRenderPipelineAsync = function (this: GPUDevice, descriptor: GPURenderPipelineDescriptor) {
    if (descriptor.depthStencil !== undefined) {
      pipelineDepths.push({ ...descriptor.depthStencil });
    }
    return nativePipeline.call(this, descriptor);
  };
  /** Count actual native recordings and indexed arguments;stable frames must create zero additional bundles. */
  device.createRenderBundleEncoder = function (
    this: GPUDevice,
    descriptor: GPURenderBundleEncoderDescriptor
  ) {
    renderBundles++;
    const encoder = nativeBundle.call(this, descriptor);
    const draw = encoder.drawIndexed;
    const finish = encoder.finish;
    const indices: number[] = [];
    /** Native recording fixes index arguments once,without executing a Scene frame. */ encoder.drawIndexed =
      function (this: GPURenderBundleEncoder, ...args: Parameters<GPURenderBundleEncoder['drawIndexed']>) {
        draw.apply(this, args);
        indices.push(args[0]);
      };
    /** Retain only scalar metadata under a weak native identity after finish succeeds. */ encoder.finish =
      function (this: GPURenderBundleEncoder, ...args: Parameters<GPURenderBundleEncoder['finish']>) {
        const bundle = finish.apply(this, args);
        recordedIndices.set(bundle, indices);
        return bundle;
      };
    return encoder;
  };
  /** Observe destinations only;native data offsets,sizes and validation execute unchanged. */
  device.queue.writeBuffer = function (this: GPUQueue, ...args: Parameters<GPUQueue['writeBuffer']>) {
    written.push(args[0]);
    nativeWrite.apply(this, args);
  };
  /** Observe real native depth and indexed draw calls in the ordinary FramePipeline. */
  backend.beginFrame = function (this: WebGPUBackend) {
    const encoder = nativeBegin.call(this);
    const begin = encoder.beginRenderPass;
    /** Preserve native pass and attachments. */ encoder.beginRenderPass = function (
      this: GPUCommandEncoder,
      descriptor: GPURenderPassDescriptor
    ) {
      const pass = begin.call(this, descriptor);
      const draw = pass.drawIndexed;
      const execute = pass.executeBundles;
      if (descriptor.depthStencilAttachment?.depthClearValue !== undefined) {
        depthClears.push(descriptor.depthStencilAttachment.depthClearValue);
      }
      /** Observe actual direct draws when used. */ pass.drawIndexed = function (
        this: GPURenderPassEncoder,
        ...args: Parameters<GPURenderPassEncoder['drawIndexed']>
      ) {
        draw.apply(this, args);
        indexCounts.push(args[0]);
      };
      /** Production supplies a retained array;forward native replay unchanged before reading its scalar metadata. */ pass.executeBundles =
        function (this: GPURenderPassEncoder, bundles: Iterable<GPURenderBundle>) {
          execute.call(this, bundles);
          for (const bundle of bundles) {
            for (const count of recordedIndices.get(bundle)!) {
              indexCounts.push(count);
            }
          }
        };
      return pass;
    };
    return encoder;
  };
  const models = new ModelCollection(
    backend,
    client,
    /** Settle readiness only from the real model owner. */ (snapshot) => {
      if (snapshot.status === 'ready') {
        ready();
      } else if (snapshot.status === 'failed') {
        rejectReady(new Error(snapshot.error!.message));
      }
    }
  );
  // The public main task cadence is based on60Hz,not every native240Hz frame.
  // Observe actual accepted native submissions instead of relaxing the exact32-frame assertion.
  backend.endNativeFrame = function (this: WebGPUBackend) {
    nativeEnd.call(this);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (this.frameSubmissionSerial >= waiters[i]!.frame) {
        waiters[i]!.resolve();
        waiters.splice(i, 1);
      }
    }
  };
  const tasks = new FrameTasksRuntime(scene, {
    /** No main-thread notification is needed by this native submission observer. */ sendMainFrameSignal() {},
  });
  const pipeline = new FramePipeline(backend, scene, tasks, client, models);
  const scheduler = new FrameScheduler(
    pipeline,
    {
      /** Propagate the original stopped-frame failure to every finite waiter. */ reportFrameError(error) {
        rejectReady(error);
        for (const waiter of waiters) {
          waiter.reject(error);
        }
        waiters.length = 0;
      },
    },
    self as DedicatedWorkerGlobalScope,
    240
  );
  device.addEventListener(
    'uncapturederror',
    /** Preserve actual asynchronous device validation. */ (event) => errors.push(event.error.message)
  );
  device.pushErrorScope('validation');
  let scopeOpen = true;
  const extra: GPUBuffer[] = [];
  try {
    models.create(1, readModelOptions({ url: _triangle(), modelMatrix: Matrix4.IDENTITY }).configuration);
    scheduler.start();
    await loaded;
    // Warmup ends only after a future real submission draws the ready model;the exact32-frame stable interval follows it.
    await new Promise<void>((resolve, reject) =>
      waiters.push({ frame: backend.frameSubmissionSerial + 1, resolve, reject })
    );
    const first = backend.frameSubmissionSerial;
    const creates = mapped.length;
    const buffersBefore = bufferCreates;
    const pipelinesBefore = pipelineDepths.length;
    const bundlesBefore = renderBundles;
    const groups = backend.bindGroups.getStats().createCount;
    const commands = models.prepareFrame(scene.camera);
    const command = commands[0]!;
    await new Promise<void>((resolve, reject) => waiters.push({ frame: first + 32, resolve, reject }));
    scheduler.stop();
    const stable = {
      submissions: backend.frameSubmissionSerial - first,
      mappedCreates: mapped.length - creates,
      bufferCreates: bufferCreates - buffersBefore,
      pipelineCreates: pipelineDepths.length - pipelinesBefore,
      renderBundles,
      newRenderBundles: renderBundles - bundlesBefore,
      bindGroupCreates: backend.bindGroups.getStats().createCount - groups,
      sameCommand: models.prepareFrame(scene.camera)[0] === command,
      indexCounts: indexCounts.slice(-32),
      geometryQueueWrites: written.filter((buffer) => mapped.some((row) => row.buffer === buffer)).length,
      depthClears: depthClears.slice(-32),
    };
    models.destroy();
    const afterModel = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      registry: backend.resources.resourceCount,
      requests: client.diagnostics.pending,
    };
    const cacheAfterModel = backend.renderBundles.getStats();
    // Old Backend.writeBuffer padded arbitrary data. Current callers use native alignment;
    // ModelCollection's six-byte index upload above owns its separate eight-byte mapped allocation.
    const destination = backend.createBufferResource({
      size: 24,
      usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    const readback = backend.createBufferResource({
      size: 24,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    extra.push(destination, readback);
    device.pushErrorScope('validation');
    let unalignedError: string | undefined;
    try {
      device.queue.writeBuffer(destination, 8, new Uint8Array([1, 2, 3]));
    } catch (error) {
      unalignedError = error instanceof Error ? error.name : String(error);
    }
    const invalid = await device.popErrorScope();
    if (invalid !== null) {
      unalignedError = invalid.constructor.name;
    }
    device.queue.writeBuffer(destination, 8, new Uint8Array([1, 2, 3, 0]));
    const words = new Float32Array([99, 1, 2]);
    device.queue.writeBuffer(destination, 16, words.subarray(1));
    const encoder = backend.beginFrame();
    encoder.copyBufferToBuffer(destination, 0, readback, 0, 24);
    backend.endFrame();
    await readback.mapAsync(GPUMapMode.READ);
    const writtenBytes = Array.from(new Uint8Array(readback.getMappedRange()));
    readback.unmap();
    for (const buffer of extra) {
      backend.releaseBufferResource(buffer);
    }
    extra.length = 0;
    const validation = await device.popErrorScope();
    scopeOpen = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter,
      mapped: mapped.map((row) => ({
        size: row.size,
        usage: row.usage,
        unmaps: row.unmaps,
        bytes: row.bytes,
      })),
      pipelineDepths,
      stable,
      afterModel,
      cacheAfterModel,
      bufferWrite: { unalignedError, bytes: writtenBytes },
      remaining: {
        buffers: backend.bufferCount,
        textures: backend.textureCount,
        registry: backend.resources.resourceCount,
      },
      errors,
    };
  } finally {
    scheduler.destroy();
    tasks.destroy();
    models.destroy();
    scene.destroy();
    client.destroy();
    child.terminate();
    if (backend.frameActive) {
      backend.abortFrame();
    }
    for (const buffer of extra) {
      backend.releaseBufferResource(buffer);
    }
    if (scopeOpen) {
      await device.popErrorScope();
    }
    device.createBuffer = nativeCreate;
    device.queue.writeBuffer = nativeWrite;
    device.createRenderPipelineAsync = nativePipeline;
    device.createRenderBundleEncoder = nativeBundle;
    backend.beginFrame = nativeBegin;
    backend.endNativeFrame = nativeEnd;
    backend.destroy();
  }
}
