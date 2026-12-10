import { Cartesian3, Matrix4 } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { Camera } from '../../../src/render/scene/Camera.js';
import { ImageryTextureArrayPool } from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import { ImagerySurfaceDraw } from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import { TemporalGeometry } from '../../../src/render/features/temporalReconstruction/TemporalGeometry.js';
import { TemporalTileState } from '../../../src/render/features/temporalReconstruction/TemporalSurfaceState.js';
import { encodePositionHighLow } from '../../../src/render/gpu/coordinates/encodePositionHighLow.js';
import { SurfaceReadback } from '../temporalSurface/SurfaceReadback.js';
const scope = self as unknown as DedicatedWorkerGlobalScope;

/** Render a genuine production imagery overlay exactly on the finite orthographic far plane.
 * @param canvas Transferred native presentation surface.
 * @returns Actual motion/surface pixels,three accepted frames and final owned-resource counts.
 * @throws Actual native preparation,render,map or lifetime failure.
 */
async function run(canvas: OffscreenCanvas) {
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 64, height: 64, clearColor: [10 / 255, 20 / 255, 30 / 255, 1] },
    { r: 10 / 255, g: 20 / 255, b: 30 / 255, a: 1 }
  );
  const camera = new Camera(64, 64, {
    view: {
      destination: { x: 6378137 + 1025, y: 0, z: 0 },
      orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    },
    projection: { kind: 'orthographic', width: 4, near: 1, far: 1025 },
  });
  const pool = new ImageryTextureArrayPool({ backend });
  const program = await ImagerySurfaceDraw.create(backend, pool);
  const geometry = await TemporalGeometry.create(backend, camera);
  const errors: string[] = [];
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  backend.device.pushErrorScope('validation');
  const world = Matrix4.fromTranslation(new Cartesian3(6378137, 0, 0));
  const vertices = new Float32Array([0, -1, -1, 0, 0, 0, 1, -1, 1, 0, 0, 1, 1, 1, 1, 0, -1, 1, 0, 1]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const positions = backend.createBufferResource({
    size: vertices.byteLength,
    usage: GPUBufferUsage.VERTEX,
    mappedAtCreation: true,
  });
  const index = backend.createBufferResource({
    size: indices.byteLength,
    usage: GPUBufferUsage.INDEX,
    mappedAtCreation: true,
  });
  const texture = backend.createTextureResource({
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
  });
  const values = {
    mvp: new Float64Array(16),
    color: [0, 0, 0, 0],
    center: [6378137, 0, 0, 0],
    anchorHigh: [0, 0, 0, 0],
    anchorLow: [0, 0, 0, 0],
    cameraHigh: [0, 0, 0, 0],
    cameraLow: [0, 0, 0, 0],
  };
  new Float32Array(positions.getMappedRange()).set(vertices);
  positions.unmap();
  new Uint16Array(index.getMappedRange()).set(indices);
  index.unmap();
  backend.device.queue.writeTexture(
    { texture },
    new Uint8Array([64, 128, 192, 255]),
    { bytesPerRow: 4 },
    [1, 1]
  );
  encodePositionHighLow(6378137, 0, 0, values.anchorHigh, values.anchorLow);
  const source = pool.registerSource({ texture, sampler: { minFilter: 'nearest', magFilter: 'nearest' } });
  const prepared = program.stage({
    command: { positions, indices: index, indexFormat: 'uint16', indexCount: 6 },
    values,
    mesh: { vertices, webMercatorT: undefined },
    images: [
      {
        source,
        layerId: 1,
        alpha: 1,
        mapping: {
          textureCoordinateRectangle: [0, 0, 1, 1],
          translationAndScale: [0, 0, 1, 1],
          useWebMercatorT: false,
        },
      },
    ],
    temporal: { world, tile: new TemporalTileState(), geometryToken: {} },
  });
  let reader: SurfaceReadback | undefined;
  try {
    await program.prepare(prepared);
    await program.prepareTemporal(geometry);
    program.adoptTemporal(geometry);
    backend.setTemporalGeometry(geometry);
    for (let frame = 0; frame < 3; frame++) {
      const timestamp = await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      const base = camera.frameView;
      const view = backend.prepareFrameView(base, timestamp);
      for (let i = 0; i < 16; i++) {
        values.mvp[i] = view.relativeViewProjection[i]!;
      }
      for (let i = 0; i < 3; i++) {
        values.cameraHigh[i] = view.positionHigh[i]!;
        values.cameraLow[i] = view.positionLow[i]!;
      }
      if (frame === 2) {
        reader = new SurfaceReadback(backend.device, geometry.history);
        backend.setFrameInspection({
          /** Read actual geometry outputs after the existing surface pass in the same encoder. */ encode(
            encoder
          ) {
            reader!.encode(encoder);
          },
          /** The geometry owner alone settles its accepted predecessor. */ endFrame() {},
        });
      }
      backend.draw(prepared.commands, view, base);
    }
    const pixels = await reader!.read();
    const center = (32 * 64 + 32) * 2;
    const background = (2 * 64 + 2) * 2;
    const validation = await backend.device.popErrorScope();
    if (validation !== null) {
      throw new Error(validation.message);
    }
    const result = {
      center: { motion: pixels[0]!.slice(center, center + 2), surface: pixels[1]!.slice(center, center + 2) },
      background: {
        motion: pixels[0]!.slice(background, background + 2),
        surface: pixels[1]!.slice(background, background + 2),
      },
      serial: backend.frameSubmissionSerial,
      historySerial: geometry.history.serial,
      errors,
      adapter: {
        vendor: backend.adapterInfo.vendor,
        architecture: backend.adapterInfo.architecture,
        description: backend.adapterInfo.description,
      },
    };
    backend.setFrameInspection(undefined);
    backend.setTemporalGeometry(undefined);
    program.releaseTemporal(geometry);
    program.release(prepared);
    program.destroy();
    geometry.destroy();
    pool.releaseSource(source);
    pool.destroy();
    backend.releaseTextureResource(texture);
    backend.releaseBufferResource(positions);
    backend.releaseBufferResource(index);
    return {
      ...result,
      final: {
        textures: backend.textureCount,
        buffers: backend.bufferCount,
        registry: backend.resources.resourceCount,
      },
    };
  } finally {
    backend.setFrameInspection(undefined);
    reader?.destroy();
    program.destroy();
    geometry.destroy();
    pool.destroy();
    backend.destroy();
  }
}
/** Deliver only plain finite evidence;no native GPU objects cross the Worker boundary. */
scope.onmessage = async (event: MessageEvent<{ canvas: OffscreenCanvas }>) => {
  try {
    scope.postMessage({ type: 'result', result: await run(event.data.canvas) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  }
};
