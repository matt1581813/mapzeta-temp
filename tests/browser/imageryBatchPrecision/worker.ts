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

const scope = self as unknown as DedicatedWorkerGlobalScope;
let continuePhase: (() => void) | undefined;

/** Run the real surface producer with equivalent constant texels and different native page categories.
 * @param canvas Genuine transferred presentation canvas.
 * @returns Original submission/resource facts;the host checks actual compositor pixels after teardown.
 * @throws Native allocation,encoding or lifecycle failure.
 */
async function _run(canvas: OffscreenCanvas, mode: 'gray' | 'color') {
  const scene = new Scene([0, 0, 0, 1], {}, {}, 256, 256);
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 256, height: 256, clearColor: [0, 0, 0, 1] },
    scene.backgroundColor
  );
  const pool = new ImageryTextureArrayPool({ backend });
  const renderer = await ImagerySurfaceDraw.create(backend, pool);
  const publications = new PublicationQueue();
  const errors: string[] = [];
  const textures: GPUTexture[] = [];
  const sources: ImageryArraySource[] = [];
  const prepared: PreparedImagerySurface[] = [];
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  let current: readonly IndexedDraw[] = [];
  let waiter: { left: number; resolve: () => void; reject: (error: unknown) => void } | undefined;
  const tasks = new FrameTasksRuntime(scene, {
    /** Existing afterFrame notifications observe native submits;they never drive rendering. */ sendMainFrameSignal() {
      if (waiter !== undefined && --waiter.left === 0) {
        const done = waiter;
        waiter = undefined;
        done.resolve();
      }
    },
  });
  tasks.setMainFrameTasks(true, 1);
  const pipeline = new FramePipeline(backend, scene, tasks, publications, {
    /** The actual surface commands are the only model provider. */ prepareFrame() {
      return current;
    },
  });
  const scheduler = new FrameScheduler(
    pipeline,
    {
      /** Preserve actual product errors. */ reportFrameError(error) {
        errors.push(String(error));
        waiter?.reject(error);
        waiter = undefined;
      },
    },
    scope,
    240
  );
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
  const surface = {
    command: { positions, indices, indexFormat: 'uint16' as const, indexCount: 6 },
    values: {
      mvp: Float64Array.from(Matrix4.IDENTITY),
      color: [0, 0, 0, 1],
      center: [0, 0, 0, 0],
      anchorHigh: [0, 0, 0, 0],
      anchorLow: [0, 0, 0, 0],
      cameraHigh: [0, 0, 0, 0],
      cameraLow: [0, 0, 0, 0],
    },
    mesh: { vertices, webMercatorT: undefined },
  };
  const mapping = {
    textureCoordinateRectangle: [0, 0, 1, 1] as const,
    translationAndScale: [0, 0, 1, 1] as const,
    useWebMercatorT: false,
  };
  /** Upload identical constant pixels at the declared dimensions;no renderer or color mixing is mocked. */
  function source(size: number, color: readonly number[]): ImageryArraySource {
    const texture = backend.createTextureResource({
      size: [size, size],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
    });
    const rgba = new Uint8Array(size * size * 4);
    for (let pixel = 0; pixel < size * size; pixel++) {
      rgba.set(color, pixel * 4);
    }
    backend.device.queue.writeTexture({ texture }, rgba, { bytesPerRow: size * 4 }, [size, size]);
    const receipt = pool.registerSource({ texture, sampler: { minFilter: 'nearest', magFilter: 'nearest' } });
    textures.push(texture);
    sources.push(receipt);
    return receipt;
  }
  /** Expose a settled native compositor milestone while the original scheduler continues. */
  async function phase(name: string, draw: PreparedImagerySurface) {
    current = draw.commands;
    await new Promise<void>((resolve, reject) => {
      waiter = { left: 3, resolve, reject };
    });
    await new Promise<void>((resolve) => {
      continuePhase = resolve;
      scope.postMessage({ type: 'phase', name, commands: draw.commands.length });
    });
  }
  try {
    const initial = source(4, mode === 'gray' ? [16, 16, 16, 255] : [16, 32, 48, 255]);
    const denseImages: ImagerySurfaceImage[] = [];
    const splitImages: ImagerySurfaceImage[] = [];
    let denseSources: ImageryArraySource[];
    let splitSources: ImageryArraySource[];
    if (mode === 'gray') {
      const gray4 = source(4, [128, 128, 128, 255]);
      denseSources = [gray4, gray4, gray4];
      splitSources = [gray4, source(8, [128, 128, 128, 255]), source(16, [128, 128, 128, 255])];
    } else {
      const red = source(4, [255, 0, 0, 255]);
      denseSources = [red, source(4, [0, 255, 0, 255]), source(4, [0, 0, 255, 255])];
      splitSources = [red, source(8, [0, 255, 0, 255]), source(16, [0, 0, 255, 255])];
    }
    for (let index = 0; index < 100; index++) {
      const alpha = index === 0 ? 1 : 0.08;
      denseImages.push({
        source: index === 0 ? initial : denseSources[(index - 1) % 3]!,
        layerId: index + 1,
        alpha,
        mapping,
      });
      splitImages.push({
        source: index === 0 ? initial : splitSources[(index - 1) % 3]!,
        layerId: index + 1,
        alpha,
        mapping,
      });
    }
    const dense = renderer.stage({ ...surface, images: denseImages });
    const fragmented = renderer.stage({ ...surface, images: splitImages });
    prepared.push(dense, fragmented);
    await renderer.prepare(dense);
    await renderer.prepare(fragmented);
    scheduler.configure(true, 240);
    await phase('dense', dense);
    await phase('split', fragmented);
    await phase('restored', dense);
    const denseCommands = dense.commands.length;
    const fragmentedCommands = fragmented.commands.length;
    scheduler.destroy();
    tasks.destroy();
    publications.destroy();
    current = [];
    for (const record of prepared) {
      renderer.release(record);
    }
    renderer.destroy();
    for (const receipt of sources) {
      pool.releaseSource(receipt);
    }
    pool.destroy();
    for (const texture of textures) {
      backend.releaseTextureResource(texture);
    }
    backend.releaseBufferResource(indices);
    backend.releaseBufferResource(positions);
    return {
      status: 'passed_native_execution',
      mode,
      format: backend.format,
      denseCommands,
      fragmentedCommands,
      frames: scene.frameNumber,
      submits: backend.frameSubmissionSerial,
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
    backend.destroy();
  }
}

/** Only explicit fixture commands start work or acknowledge screenshot milestones. */
scope.onmessage = (event) => {
  if (event.data.type === 'continue') {
    const done = continuePhase;
    continuePhase = undefined;
    done?.();
    return;
  }
  if (event.data.canvas !== undefined) {
    const mode = event.data.mode ?? 'gray';
    if (mode !== 'gray' && mode !== 'color') {
      throw new TypeError('Unsupported fixed precision input mode');
    }
    void _run(event.data.canvas, mode).then(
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
