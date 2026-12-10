import { Matrix4 } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import {
  ImageryTextureArrayPool,
  type ImageryArraySource,
} from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import {
  ImagerySurfaceDraw,
  type ImagerySurfaceImage,
  type PreparedImagerySurface,
} from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { PublicationQueue } from '../../../src/render/resources/PublicationQueue.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';

interface Configuration {
  width: number;
  height: number;
  probeExtent: number;
  minimumSubmits: number;
}
interface Fixture {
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
const scope = self as unknown as DedicatedWorkerGlobalScope;
let continuePhase: (() => void) | undefined;

/** Exercise the production array consumer on archived real GPU input bytes,changing only requested sublist partition boundaries.
 * @param canvas Actual transferred presentation surface.
 * @param configuration Host-admitted physical extent and finite successful-submit milestones.
 * @returns Real production commands/array resources/frame counts and normal teardown;no CPU shader simulation.
 * @throws Native/input/producer/lifecycle failure,retaining the ordinary frame error boundary.
 */
async function _run(canvas: OffscreenCanvas, configuration: Configuration) {
  const fixture = (await (
    await fetch('/testAssets/imageryBatchReplay/inputs/fixture.json')
  ).json()) as Fixture;
  const bytes = new Uint8Array(
    await (await fetch('/testAssets/imageryBatchReplay/inputs/sources.bin')).arrayBuffer()
  );
  const { width, height, probeExtent } = configuration;
  const scene = new Scene([0, 0, 0, 1], {}, {}, width, height);
  const backend = await WebGPUBackend.create(
    canvas,
    { width, height, clearColor: [0, 0, 0, 1] },
    scene.backgroundColor
  );
  const pool = new ImageryTextureArrayPool({ backend });
  const renderer = await ImagerySurfaceDraw.create(backend, pool);
  const publications = new PublicationQueue();
  const textures: GPUTexture[] = [];
  const sources = new Map<string, ImageryArraySource>();
  const prepared: PreparedImagerySurface[] = [];
  const errors: string[] = [];
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  let current: readonly IndexedDraw[] = [];
  let waiter: { remaining: number; resolve: () => void; reject: (error: unknown) => void } | undefined;
  const tasks = new FrameTasksRuntime(scene, {
    /** No main task pipeline is needed;native frame milestones are observed locally below. */ sendMainFrameSignal() {},
  });
  const pipeline = new FramePipeline(backend, scene, tasks, publications, {
    /** Return actual producer commands in original sample order. */ prepareFrame() {
      return current;
    },
  });
  const scheduler = new FrameScheduler(
    pipeline,
    {
      /** Retain real native errors and reject the pending explicit milestone. */ reportFrameError(error) {
        errors.push(String(error));
        waiter?.reject(error);
        waiter = undefined;
      },
    },
    scope,
    240
  );
  const end = backend.endNativeFrame;
  /** Observe accepted original submits;never schedule a frame or wait for GPU idle. */
  backend.endNativeFrame = function () {
    end.call(this);
    if (waiter !== undefined && --waiter.remaining === 0) {
      const done = waiter;
      waiter = undefined;
      done.resolve();
    }
  };
  const vertices = new Float32Array([-1, -1, 0.5, 0, 0, 1, -1, 0.5, 1, 0, 1, 1, 0.5, 1, 1, -1, 1, 0.5, 0, 1]);
  const positions = backend.createBufferResource({
    size: vertices.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  const indices = backend.createBufferResource({
    size: 12,
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
  });
  backend.device.queue.writeBuffer(positions, 0, vertices);
  backend.device.queue.writeBuffer(indices, 0, new Uint16Array([0, 1, 2, 0, 2, 3]));
  const mvp = Float64Array.from(Matrix4.IDENTITY);
  mvp[0] = probeExtent / width;
  mvp[5] = probeExtent / height;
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
  try {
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
      sources.set(source.key, pool.registerSource({ texture, sampler: source.sampler }));
    }
    const images: ImagerySurfaceImage[] = fixture.samples.map((sample) => ({
      source: sources.get(sample.sourceKey)!,
      layerId: sample.layerId,
      alpha: sample.alpha,
      mapping: {
        translationAndScale: sample.transform,
        textureCoordinateRectangle: sample.rectangle,
        useWebMercatorT: sample.useMercatorT,
      },
    }));
    const variants = new Map<string, IndexedDraw[]>();
    const boundaries: unknown[] = [];
    for (const partition of fixture.partitions) {
      const commands: IndexedDraw[] = [];
      let cursor = 0;
      for (const count of partition.sizes) {
        const record = renderer.stage({ ...surface, images: images.slice(cursor, cursor + count) });
        prepared.push(record);
        await renderer.prepare(record);
        for (const command of record.commands) {
          commands.push(command);
        }
        cursor += count;
      }
      if (cursor !== images.length) {
        throw new Error('Replay partition does not contain the complete real ordered input');
      }
      variants.set(partition.name, commands);
      boundaries.push({
        name: partition.name,
        requestedBatches: partition.sizes.length,
        actualDraws: commands.length,
        associations: cursor,
      });
    }
    const phases = [];
    scheduler.configure(true, 240);
    for (const name of ['initial', 'restored', 'reference', 'initialAgain']) {
      current = variants.get(name === 'initialAgain' ? 'initial' : name)!;
      const before = backend.frameSubmissionSerial;
      await new Promise<void>((resolve, reject) => {
        waiter = { remaining: configuration.minimumSubmits, resolve, reject };
      });
      const serial = backend.frameSubmissionSerial;
      phases.push({ name, commands: current.length, before, serial });
      await new Promise<void>((resolve) => {
        continuePhase = resolve;
        scope.postMessage({ type: 'phase', name, commands: current.length, before, serial });
      });
    }
    scheduler.destroy();
    tasks.destroy();
    publications.destroy();
    current = [];
    for (const record of prepared) {
      renderer.release(record);
    }
    renderer.destroy();
    for (const source of sources.values()) {
      pool.releaseSource(source);
    }
    pool.destroy();
    for (const texture of textures) {
      backend.releaseTextureResource(texture);
    }
    backend.releaseBufferResource(indices);
    backend.releaseBufferResource(positions);
    return {
      status: 'passed_native_execution',
      boundaries,
      phases,
      frames: scene.frameNumber,
      submits: backend.frameSubmissionSerial,
      format: backend.format,
      resources: {
        buffers: backend.bufferCount,
        textures: backend.textureCount,
        registry: backend.resources.resourceCount,
      },
      errors,
    };
  } finally {
    scheduler.destroy();
    tasks.destroy();
    publications.destroy();
    renderer.destroy();
    pool.destroy();
    backend.endNativeFrame = end;
    backend.destroy();
  }
}

/** Explicit fixture ingress and screenshot acknowledgements are the only host messages;native Worker rAF remains the sole driver. */
scope.onmessage = (event) => {
  if (event.data.type === 'continue') {
    const done = continuePhase;
    continuePhase = undefined;
    done?.();
    return;
  }
  if (event.data.canvas !== undefined) {
    void _run(event.data.canvas, event.data.configuration).then(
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
