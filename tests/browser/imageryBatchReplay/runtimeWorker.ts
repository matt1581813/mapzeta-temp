import { Matrix4 } from '@cesium/core';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ImageryLayerCollection } from '../../../src/render/features/imagery/ImageryLayerCollection.js';
import type {
  ImageryArraySource,
  ImageryTextureArrayPool,
} from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import type {
  ImagerySurfaceDraw,
  ImagerySurfaceImage,
  PreparedImagerySurface,
} from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import type { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { SceneResourceCache } from '../../../src/render/resources/SceneResourceCache.js';
import type { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import type { ImageryLayerSnapshot } from '../../../src/shared/protocol/ImageryProtocol.js';

interface Fixture {
  sourceTile: string;
  sources: {
    key: string;
    width: number;
    height: number;
    mips: { mip: number; width: number; height: number; offset: number; bytes: number }[];
    sampler: GPUSamplerDescriptor;
  }[];
  samples: {
    sourceKey: string;
    layerId: number;
    alpha: number;
    rectangle: [number, number, number, number];
    transform: [number, number, number, number];
    useMercatorT: boolean;
  }[];
  partitions: { name: string; sizes: number[] }[];
}
interface Access {
  _resources: ResourceClient;
  _resourceCache: SceneResourceCache | undefined;
  _globe: GlobeSurface;
  _imagery: ImageryLayerCollection | undefined;
  _imageryReady: Promise<void> | undefined;
  _pipeline: FramePipeline;
  _scene: Scene;
  _environment: NaturalEnvironment;
  _attachImagery(imagery: ImageryLayerCollection): Promise<void>;
  _onImageryState(snapshot: ImageryLayerSnapshot): void;
}
interface ImageAccess {
  _program: ImagerySurfaceDraw;
  _pool: ImageryTextureArrayPool;
}
const scope = self as unknown as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as Access;
const create = WebGPUBackend.create;
const render = FramePipeline.prototype.render;
const native = {
  pass: GPUCommandEncoder.prototype.beginRenderPass,
  encoder: GPUDevice.prototype.createCommandEncoder,
  submit: GPUQueue.prototype.submit,
};
let observing = false;
let framePasses = 0;
let frameEncoders = 0;
let frameSubmits = 0;
/** Count actual required passes only during an explicit functional milestone. */
GPUCommandEncoder.prototype.beginRenderPass = function (descriptor: GPURenderPassDescriptor) {
  if (observing) {
    framePasses++;
  }
  return native.pass.call(this, descriptor);
};
/** Observe original encoder creation without adding another encoder. */
GPUDevice.prototype.createCommandEncoder = function (descriptor?: GPUCommandEncoderDescriptor) {
  if (observing) {
    frameEncoders++;
  }
  return native.encoder.call(this, descriptor);
};
/** Observe original accepted submit calls without waiting or consuming its command iterable. */
GPUQueue.prototype.submit = function (commands: Iterable<GPUCommandBuffer>) {
  native.submit.call(this, commands);
  if (observing) {
    frameSubmits++;
  }
};
const errors: string[] = [];
const textures: GPUTexture[] = [];
const receipts: ImageryArraySource[] = [];
const prepared: PreparedImagerySurface[] = [];
const variants = new Map<string, IndexedDraw[]>();
let backend: WebGPUBackend;
let renderer: ImagerySurfaceDraw;
let pool: ImageryTextureArrayPool;
let positions: GPUBuffer;
let indices: GPUBuffer;
let current: readonly IndexedDraw[] = [];
let minimumSubmits = 3;
let waiter:
  | {
      before: number;
      floating: boolean;
      resolve: (value: ReturnType<typeof inspectState>) => void;
      reject: (error: unknown) => void;
    }
  | undefined;
/** Capture the same actual Backend created by the normal Scene runtime;add no device,frame driver or submit path. */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  backend = await create.apply(this, args);
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const destroy = backend.destroy.bind(backend);
  /** Publish only after ordinary owned resources retire. */ backend.destroy = () => {
    destroy();
    scope.postMessage({
      __performanceFinal: true,
      state: {
        textures: backend.textureCount,
        buffers: backend.bufferCount,
        registry: backend.resources.resourceCount,
        requests: access._resources.diagnostics.pending,
        errors: [...errors],
      },
    });
  };
  return backend;
};
/** Observe successful original Scene frames only while an explicit functional milestone waits. */
FramePipeline.prototype.render = function (timestamp: number) {
  if (waiter !== undefined) {
    observing = true;
    framePasses = 0;
    frameEncoders = 0;
    frameSubmits = 0;
  }
  try {
    render.call(this, timestamp);
    if (waiter !== undefined) {
      const state = access._environment as unknown as {
        _current: { source: { format: string } } | undefined;
      };
      const format = state._current?.source.format;
      if (
        (waiter.floating ? format === 'rgba16float' : format === undefined) &&
        backend.frameSubmissionSerial >= waiter.before + minimumSubmits
      ) {
        const done = waiter;
        waiter = undefined;
        done.resolve(inspectState());
      }
    }
  } catch (error) {
    waiter?.reject(error);
    waiter = undefined;
    throw error;
  } finally {
    observing = false;
  }
};

/** Install actual archived inputs into a real production imagery owner,using its normal private attachment boundary.
 * @param options Fixed component quad extent and successful-submit milestone count.
 * @returns Actual producer command counts;the normal environment independently prepares/adopts its floating source.
 * @throws Real fetch/native/preparation failure;no product input or renderer is mocked.
 */
export async function prepareFixture(options: { probeExtent: number; minimumSubmits: number }) {
  minimumSubmits = options.minimumSubmits;
  const fixture = (await (
    await fetch('/testAssets/imageryBatchReplay/inputs/fixture.json')
  ).json()) as Fixture;
  const bytes = new Uint8Array(
    await (await fetch('/testAssets/imageryBatchReplay/inputs/sources.bin')).arrayBuffer()
  );
  const imagery = new ImageryLayerCollection(
    backend,
    access._resources,
    access._onImageryState,
    access._resourceCache
  );
  access._imagery = imagery;
  access._globe.setImagery(imagery);
  access._imageryReady = access._attachImagery(imagery);
  await access._imageryReady;
  const warm = await imagery.prepareColor('presentation');
  imagery.releaseColor(warm);
  const owners = imagery as unknown as ImageAccess;
  renderer = owners._program;
  pool = owners._pool;
  const byKey = new Map<string, ImageryArraySource>();
  for (const source of fixture.sources) {
    const texture = backend.createTextureResource({
      size: [source.width, source.height],
      mipLevelCount: source.mips.length,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
    });
    textures.push(texture);
    for (const mip of source.mips) {
      backend.device.queue.writeTexture(
        { texture, mipLevel: mip.mip },
        bytes.subarray(mip.offset, mip.offset + mip.bytes),
        { bytesPerRow: mip.width * 4 },
        [mip.width, mip.height]
      );
    }
    const receipt = pool.registerSource({ texture, sampler: source.sampler });
    byKey.set(source.key, receipt);
    receipts.push(receipt);
  }
  const vertices = new Float32Array([-1, -1, 0.5, 0, 0, 1, -1, 0.5, 1, 0, 1, 1, 0.5, 1, 1, -1, 1, 0.5, 0, 1]);
  positions = backend.createBufferResource({
    size: vertices.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  indices = backend.createBufferResource({ size: 12, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
  backend.device.queue.writeBuffer(positions, 0, vertices);
  backend.device.queue.writeBuffer(indices, 0, new Uint16Array([0, 1, 2, 0, 2, 3]));
  const mvp = Float64Array.from(Matrix4.IDENTITY);
  mvp[0] = options.probeExtent / backend.width;
  mvp[5] = options.probeExtent / backend.height;
  const surface = {
    command: { positions, indices, indexFormat: 'uint16' as const, indexCount: 6 },
    values: {
      mvp,
      color: [0, 0, 0, 1],
      center: [0, 0, 0, 0],
      anchorHigh: [0, 0, 0, 0],
      anchorLow: [0, 0, 0, 0],
      cameraHigh: [0, 0, 0, 0],
      cameraLow: [0, 0, 0, 0],
    },
    mesh: { vertices, webMercatorT: undefined },
  };
  const images: ImagerySurfaceImage[] = fixture.samples.map((sample) => ({
    source: byKey.get(sample.sourceKey)!,
    layerId: sample.layerId,
    alpha: sample.alpha,
    mapping: {
      translationAndScale: sample.transform,
      textureCoordinateRectangle: sample.rectangle,
      useWebMercatorT: sample.useMercatorT,
    },
  }));
  const boundaries = [];
  for (const partition of fixture.partitions) {
    let cursor = 0;
    const commands: IndexedDraw[] = [];
    for (const count of partition.sizes) {
      const record = renderer.stage({ ...surface, images: images.slice(cursor, cursor + count) });
      prepared.push(record);
      await renderer.prepare(record);
      for (const command of record.commands) {
        commands.push(command);
      }
      cursor += count;
    }
    variants.set(partition.name, commands);
    boundaries.push({ name: partition.name, associations: cursor, commands: commands.length });
  }
  access._pipeline.setGlobe({
    /** Only the compositor geometry input is controlled;Scene/Camera/GPU/environment remain production. */ prepareFrame() {
      return current;
    },
  });
  return { boundaries, sources: receipts.length, sourceTile: fixture.sourceTile, state: inspectState() };
}
/** Select one already prepared real producer list and observe at least three actual accepted frames on the floating surface.
 * @param name Initial/restored/reference/initialAgain or the existing current list for a resize milestone.
 * @returns Current actual Scene state after successful native submissions;no frame is driven by the host.
 * @throws Unknown external phase or concurrent explicit milestones;native errors reject.
 */
export function selectPhase(name: string): Promise<ReturnType<typeof inspectState>> {
  if (waiter !== undefined) {
    throw new Error('A native milestone is already pending');
  }
  if (name !== 'current' && name !== 'direct') {
    const commands = variants.get(name === 'initialAgain' ? 'initial' : name);
    if (commands === undefined) {
      throw new Error('Unknown fixed replay phase');
    }
    current = commands;
  }
  return new Promise((resolve, reject) => {
    waiter = { before: backend.frameSubmissionSerial, floating: name !== 'direct', resolve, reject };
  });
}
/** Inspect actual adopted storage/profile/native serial only at explicit host boundaries. */
export function inspectState() {
  const state = access._environment as unknown as {
    _current:
      | {
          source: { format: string; width: number; height: number; byteLength: number };
          color: { format: string };
          hdr: unknown;
        }
      | undefined;
    _imageryComposition: boolean;
  };
  const source = state._current?.source;
  return {
    source:
      source === undefined
        ? undefined
        : {
            format: source.format,
            width: source.width,
            height: source.height,
            byteLength: source.byteLength,
          },
    profile: state._current?.color.format,
    hasHdrConsumer: state._current?.hdr !== undefined,
    effectPresent: (backend as unknown as { _effect: unknown })._effect !== undefined,
    requiresComposition: state._imageryComposition,
    frames: access._scene.frameNumber,
    serial: backend.frameSubmissionSerial,
    commands: current.length,
    framePasses,
    frameEncoders,
    frameSubmits,
    errors: [...errors],
  };
}
/** Release fixture-owned input buffers/receipts before normal Viewer teardown;the actual imagery/environment owners retire themselves.
 * @returns Actual Scene counters/source mode and native errors,not a pre-destruction resource-zero claim.
 * @throws Real producer/lifetime error;borrowed product owners are not destroyed here.
 */
export function releaseFixture() {
  current = [];
  access._pipeline.setGlobe(access._globe);
  for (const record of prepared) {
    renderer.release(record);
  }
  prepared.length = 0;
  for (const source of receipts) {
    pool.releaseSource(source);
  }
  receipts.length = 0;
  for (const texture of textures) {
    backend.releaseTextureResource(texture);
  }
  textures.length = 0;
  backend.releaseBufferResource(indices);
  backend.releaseBufferResource(positions);
  return { status: 'passed_native_execution', ...inspectState() };
}
/** Restore test observation after all native milestones,before ordinary Viewer destruction. */
export function finishDiagnostics() {
  FramePipeline.prototype.render = render;
  WebGPUBackend.create = create;
  GPUCommandEncoder.prototype.beginRenderPass = native.pass;
  GPUDevice.prototype.createCommandEncoder = native.encoder;
  GPUQueue.prototype.submit = native.submit;
  return inspectState();
}
/** Preserve the complete actual product protocol and normal two-Worker lifecycle. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
