import { Matrix4 } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ImageryTextureArrayPool } from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import { ImagerySurfaceDraw } from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import type {
  ImagerySurfaceImage,
  PreparedImagerySurface,
} from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { PublicationQueue } from '../../../src/render/resources/PublicationQueue.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';

interface Scope {
  onmessage: ((event: MessageEvent<{ canvas?: OffscreenCanvas; type?: string }>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}
const scope = self as unknown as Scope;
let nextPhase: (() => void) | undefined;
/**
 * @private Assertions use real GPU/resource outcomes; this fixture does not implement composition.
 */
function _check(value: unknown, message: string): void {
  if (!value) {
    throw new Error(message);
  }
}
/**
 * Execute real array surface commands and native compositor phases through the production FramePipeline.
 * Modification: Codex,2026-10-31 — preserve all original phases and add shared-mesh consumers with distinct uniforms and selective retirement.
 * @param canvas Actual transferred presentation surface.
 * @returns Actual resource/frame lifecycle evidence.
 * @throws Native GPU, frame or assertion failure.
 */
async function run(canvas: OffscreenCanvas): Promise<unknown> {
  const errors: string[] = [];
  const scene = new Scene([0, 0, 1, 1], {}, {}, 256, 256);
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 256, height: 256, clearColor: [0, 0, 1, 1] },
    scene.backgroundColor
  );
  const pool = new ImageryTextureArrayPool({ backend });
  const draws = await ImagerySurfaceDraw.create(backend, pool);
  const publications = new PublicationQueue();
  const textures: GPUTexture[] = [];
  const sources: ImagerySurfaceImage['source'][] = [];
  const owned: PreparedImagerySurface[] = [];
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  let current: readonly IndexedDraw[] = [];
  let waiter: { remaining: number; resolve: () => void; reject: (error: unknown) => void } | undefined;
  let secondOwner: ImagerySurfaceDraw | undefined;
  const tasks = new FrameTasksRuntime(scene, {
    /** Observe completed native submissions; never produce frames with a timer. */ sendMainFrameSignal() {
      if (waiter !== undefined && --waiter.remaining === 0) {
        const done = waiter;
        waiter = undefined;
        done.resolve();
      }
    },
  });
  tasks.setMainFrameTasks(true, 1);
  const pipeline = new FramePipeline(backend, scene, tasks, publications, {
    /** Supply only the actual prepared surface commands. */ prepareFrame() {
      return current;
    },
  });
  const scheduler = new FrameScheduler(
    pipeline,
    {
      /** Keep actual production frame failures visible to the bounded wait. */ reportFrameError(error) {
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
      color: [0, 0, 1, 1],
      center: [0, 0, 0, 0],
      anchorHigh: [0, 0, 0, 0],
      anchorLow: [0, 0, 0, 0],
      cameraHigh: [0, 0, 0, 0],
      cameraLow: [0, 0, 0, 0],
    },
  };
  const mesh = { vertices, webMercatorT: new Float32Array([1, 1, 0, 0]) };
  const geometryToken = {};
  const coordinateBuffers = new Set<GPUBuffer>();
  const evidence: Record<string, unknown> = {};
  /** Wait for actual autonomous completed frames. */
  async function frames(count: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      waiter = { remaining: count, resolve, reject };
    });
    if (errors.length !== 0) {
      throw new Error(errors.join('\n'));
    }
  }
  /** Pause only the test script at a compositor screenshot milestone; native Scene frames keep running. */
  async function phase(name: string, details: unknown = {}): Promise<void> {
    await frames(3);
    await new Promise<void>((resolve) => {
      nextPhase = resolve;
      scope.postMessage({ type: 'phase', name, details, frames: scene.frameNumber });
    });
  }
  /** Allocate native pixel input; expected rendering is evaluated independently by the host screenshot assertions. */
  function source(size: number, rgba: readonly number[], pattern = false): ImagerySurfaceImage['source'] {
    const texture = backend.createTextureResource({
      size: { width: size, height: size },
      format: 'rgba8unorm',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
    });
    const pixels = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        pixels.set(pattern ? (y < size / 2 ? [255, 0, 0, 255] : [0, 255, 0, 255]) : rgba, (y * size + x) * 4);
      }
    }
    backend.device.queue.writeTexture(
      { texture },
      pixels,
      { bytesPerRow: size * 4 },
      { width: size, height: size }
    );
    const receipt = pool.registerSource({ texture, sampler: { minFilter: 'nearest', magFilter: 'nearest' } });
    textures.push(texture);
    sources.push(receipt);
    return receipt;
  }
  /** Use the production stage/copy/binding pipeline; stable draw calls only reference its final commands. */
  async function prepare(images: readonly ImagerySurfaceImage[]): Promise<PreparedImagerySurface> {
    const prepared = draws.stage({ ...surface, mesh, images, geometryToken });
    owned.push(prepared);
    await draws.prepare(prepared);
    current = prepared.commands;
    coordinateBuffers.add(current[0]!.coordinates!);
    _check(
      coordinateBuffers.size === 1,
      'one unchanged geometry publication allocated multiple UV/T buffers'
    );
    return prepared;
  }
  try {
    scheduler.configure(true, 240);
    await phase('clear');
    const red = source(4, [255, 0, 0, 255]);
    const green = source(8, [0, 255, 0, 255]);
    const blue = source(16, [0, 0, 255, 255]);
    const pattern = source(32, [], true);
    const mapping = {
      textureCoordinateRectangle: [0, 0, 1, 1] as const,
      translationAndScale: [0, 0, 1, 1] as const,
      useWebMercatorT: false,
    };
    const first = await prepare([
      { source: red, layerId: 1, alpha: 0.5, mapping },
      { source: green, layerId: 2, alpha: 0.5, mapping },
    ]);
    await phase('twoLayer');
    const before = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      bindings: backend.bindGroups.getStats().createCount,
      commands: current,
      frame: scene.frameNumber,
    };
    await frames(30);
    _check(
      backend.bufferCount === before.buffers &&
        backend.textureCount === before.textures &&
        backend.bindGroups.getStats().createCount === before.bindings,
      'stable frames created native resources'
    );
    _check(current === before.commands, 'stable frames replaced commands');
    evidence.stable = {
      frames: scene.frameNumber - before.frame,
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      bindings: before.bindings,
    };
    draws.setAlpha(first, 2, 0);
    await phase('alphaUpdated');
    const split = await prepare([
      { source: red, layerId: 1, alpha: 0.5, mapping },
      { source: green, layerId: 2, alpha: 0.5, mapping },
      { source: blue, layerId: 3, alpha: 0.5, mapping },
    ]);
    _check(split.commands.length === 2, 'third physical bank did not split');
    await phase('thirdBank', {
      commands: split.commands.length,
      banks: pool.statistics.banks,
      duplicates: pool.statistics.duplicateLayers,
    });
    await prepare([
      {
        source: red,
        layerId: 1,
        alpha: 1,
        mapping: { ...mapping, textureCoordinateRectangle: [0, 0, 0.5, 1] },
      },
    ]);
    await phase('coverage');
    await prepare([{ source: pattern, layerId: 1, alpha: 1, mapping }]);
    await phase('geographic');
    await prepare([
      { source: pattern, layerId: 1, alpha: 1, mapping: { ...mapping, useWebMercatorT: true } },
    ]);
    await phase('mercatorT');
    await prepare([{ source: red, layerId: 1, alpha: 0, mapping }]);
    await phase('zeroAlpha');
    evidence.coordinateSharing = {
      preparations: owned.length,
      nativeBuffers: coordinateBuffers.size,
      bytes: coordinateBuffers.values().next().value!.size,
    };
    secondOwner = await ImagerySurfaceDraw.create(backend, pool);
    const leftValues = { ...surface.values, mvp: Float64Array.from(Matrix4.IDENTITY) };
    const rightValues = { ...surface.values, mvp: Float64Array.from(Matrix4.IDENTITY) };
    leftValues.mvp[0] = 0.5;
    leftValues.mvp[12] = -0.5;
    rightValues.mvp[0] = 0.5;
    rightValues.mvp[12] = 0.5;
    const left = draws.stage({
      ...surface,
      values: leftValues,
      mesh,
      geometryToken,
      images: [{ source: red, layerId: 1, alpha: 1, mapping }],
    });
    const right = secondOwner.stage({
      ...surface,
      values: rightValues,
      mesh,
      images: [{ source: green, layerId: 2, alpha: 1, mapping }],
    });
    owned.push(left);
    await Promise.all([draws.prepare(left), secondOwner.prepare(right)]);
    const leftCommand = left.commands[0]!;
    const rightCommand = right.commands[0]!;
    const rightUniform = rightCommand.bindings.records[0]!;
    _check(
      leftCommand.positions === rightCommand.positions && leftCommand.indices === rightCommand.indices,
      'shared consumers changed native mesh identity'
    );
    _check(
      leftCommand.bindings.records[0] !== rightUniform,
      'two consumers aliased their spatial uniform binding'
    );
    current = [...left.commands, ...right.commands];
    await phase('sharedOwners');
    const sharedBefore = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      bindings: backend.bindGroups.getStats().createCount,
      frame: scene.frameNumber,
    };
    await frames(30);
    _check(
      backend.bufferCount === sharedBefore.buffers &&
        backend.textureCount === sharedBefore.textures &&
        backend.bindGroups.getStats().createCount === sharedBefore.bindings,
      'stable shared consumers created native resources'
    );
    current = right.commands;
    draws.release(left);
    draws.destroy();
    _check(left.commands.length === 0, 'retired consumer retained old packets');
    _check(
      right.commands[0] === rightCommand && rightUniform.bindGroup !== undefined,
      'retiring one consumer revoked the other'
    );
    _check(
      backend.resources.get(positions)?.live && backend.resources.get(indices)?.live,
      'retiring a consumer destroyed its borrowed shared mesh'
    );
    evidence.sharedOwners = {
      sharedMesh: true,
      distinctUniforms: true,
      stableFrames: scene.frameNumber - sharedBefore.frame,
      leftCommands: left.commands.length,
      rightCommands: right.commands.length,
    };
    await phase('ownerRetired');
    current = [];
    secondOwner.release(right);
    secondOwner.destroy();
    current = [];
    for (const receipt of owned) {
      draws.release(receipt);
    }
    draws.destroy();
    for (const receipt of sources) {
      pool.releaseSource(receipt);
    }
    pool.destroy();
    for (const texture of textures) {
      backend.releaseTextureResource(texture);
    }
    backend.releaseBufferResource(positions);
    backend.releaseBufferResource(indices);
    await phase('removed');
    scheduler.destroy();
    tasks.destroy();
    publications.destroy();
    _check(backend.resources.resourceCount === 0, 'GPU registry did not retire all resources');
    _check(backend.frameSubmissionSerial === scene.frameNumber, 'native submit/frame accounting diverged');
    evidence.end = {
      frames: scene.frameNumber,
      submissions: backend.frameSubmissionSerial,
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      resources: backend.resources.resourceCount,
      errors,
    };
    _check(errors.length === 0, 'actual WebGPU errors');
    return {
      status: 'passed',
      adapter: {
        vendor: backend.adapterInfo.vendor,
        architecture: backend.adapterInfo.architecture,
        device: backend.adapterInfo.device,
        description: backend.adapterInfo.description,
      },
      evidence,
    };
  } finally {
    scheduler.destroy();
    tasks.destroy();
    publications.destroy();
    secondOwner?.destroy();
    draws.destroy();
    pool.destroy();
    backend.destroy();
  }
}
/** Run a finite acceptance script; continuation messages only coordinate screenshot milestones. */
scope.onmessage = (event) => {
  if (event.data.type === 'continue') {
    const done = nextPhase;
    nextPhase = undefined;
    done?.();
    return;
  }
  if (event.data.canvas !== undefined) {
    void run(event.data.canvas).then(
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
