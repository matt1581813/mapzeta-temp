/// <reference types="@webgpu/types" />
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import { SunBloomResources } from '../../../src/render/features/postProcess/bloom/SunBloomResources.js';
import { SunBloomRenderer } from '../../../src/render/features/postProcess/bloom/SunBloomRenderer.js';
import { cases, chain } from './fixtures/originalNumerics.js';

/**
 * @private Fail on the original numerical limits; no relaxed mobile/half-float substitute is used for FP32.
 */
function _pixel(actual: readonly number[], expected: readonly number[], epsilon: number): void {
  for (let channel = 0; channel < 4; channel++) {
    if (!Number.isFinite(actual[channel]) || Math.abs(actual[channel]! - expected[channel]!) >= epsilon) {
      throw new Error(
        'Original solar bloom numerical mismatch: ' + actual + ' vs ' + expected + ' at ' + epsilon
      );
    }
  }
}
/** Five independent GPU shader cases and two production bright/black chain cases on the actual Backend.
 * @param backend Existing Scene native owner, with its ordinary loop explicitly paused by the test.
 * @returns Actual float pixels, original frozen independent expectations, one-submit and final resource ownership evidence.
 * @throws Original1e-5/0.01 numerical, native submission or resource-lifetime failure.
 */
export async function runBloomNumerics(backend: WebGPUBackend) {
  const before = {
    textures: backend.textureCount,
    buffers: backend.bufferCount,
    registry: backend.resources.resourceCount,
  };
  const results = [];
  for (const item of cases) {
    const textures: GPUTexture[] = [];
    let body: SunBloomResources | undefined;
    let readback: GPUBuffer | undefined;
    let active = false;
    try {
      const views = [];
      const splitFootprint = 'splitFootprint' in item.input;
      const outputWidth = splitFootprint ? 2 : 1;
      for (const rgba of [item.input.source, item.input.bloom]) {
        const splitSource = splitFootprint && views.length === 0;
        const texture = backend.createTextureResource({
          size: splitSource ? [9, 7] : [1, 1],
          format: 'rgba32float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        textures.push(texture);
        // At x=4 a single partially covered source texel straddles the two
        // 4.5×7 output footprints and contributes equal energy to both.
        backend.device.queue.writeTexture(
          { texture, origin: splitSource ? [4, 3] : [0, 0] },
          new Float32Array(rgba),
          { bytesPerRow: 16 },
          [1, 1]
        );
        views.push(backend.createTextureView(texture));
      }
      const output = backend.createTextureResource({
        size: [outputWidth, 1],
        format: 'rgba32float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      textures.push(output);
      const outputView = backend.createTextureView(output);
      readback = backend.createBufferResource({
        size: 256,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      body = new SunBloomResources(backend, {
        stage: item.input.stage,
        colorFormat: 'rgba32float',
        source: views[0]!,
        bloom: views[1]!,
      });
      const pending = body.prepare();
      if (body.prepare() !== pending) {
        throw new Error('Original Bloom prepare Promise identity changed.');
      }
      await pending;
      const binding = body.prepareView({
        extentDirection: [1 / outputWidth, 1, 1, 0],
        photometry: [2, 0.5, 0.25, 0.1],
        region: [0.5, 0.5, item.input.radius, 0.5],
      });
      const serial = backend.frameSubmissionSerial;
      const encoder = backend.beginFrame();
      active = true;
      body.encode(encoder, outputView, binding);
      encoder.copyTextureToBuffer({ texture: output }, { buffer: readback, bytesPerRow: 256 }, [
        outputWidth,
        1,
      ]);
      body.destroy();
      backend.endFrame();
      active = false;
      if (backend.frameSubmissionSerial !== serial + 1) {
        throw new Error('Single Bloom stage added an independent submit.');
      }
      await readback.mapAsync(GPUMapMode.READ);
      const floats = new Float32Array(readback.getMappedRange());
      const pixel = Array.from(floats.slice(0, 4));
      const secondPixel = splitFootprint ? Array.from(floats.slice(4, 8)) : undefined;
      readback.unmap();
      _pixel(pixel, item.expected, item.epsilon);
      if (secondPixel) {
        _pixel(secondPixel, item.expected, item.epsilon);
      }
      results.push({
        stage: item.input.stage,
        radius: item.input.radius,
        pixel,
        expected: item.expected,
        epsilon: item.epsilon,
      });
    } finally {
      if (active) {
        backend.abortFrame();
      }
      body?.destroy();
      if (readback !== undefined) {
        backend.releaseBufferResource(readback);
      }
      for (const texture of textures) {
        backend.releaseTextureResource(texture);
      }
    }
  }
  const sourceOwner = new SceneColorTarget(backend);
  const source = sourceOwner.prepare({ width: 16, height: 16, format: 'rgba16float' });
  sourceOwner.publish(source);
  const renderer = new SunBloomRenderer(backend, source);
  const readback = backend.createBufferResource({
    size: 256 * 16,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const chainResults = [];
  let active = false;
  try {
    await renderer.prepare();
    renderer.configureExposure(2);
    const region = { center: [8, 8], radius: 1000 };
    const output = renderer.output!;
    const modes = [
      { item: chain[0] },
      { item: chain[0], halo: { scale: 4, intensity: 0 } },
      { item: chain[0], halo: { scale: 4, intensity: 2 } },
      { item: chain[0], halo: { scale: 1, intensity: 1 } },
      { item: chain[1] },
    ];
    for (const { item, halo } of modes) {
      if (halo !== undefined) {
        renderer.configureHalo(halo.scale, halo.intensity);
        if (renderer.output !== output) {
          throw new Error('Live solar halo edit replaced its native output.');
        }
      }
      const serial = backend.frameSubmissionSerial;
      const encoder = backend.beginFrame();
      active = true;
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: source.view,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: item.black ? { r: 0, g: 0, b: 0, a: 1 } : { r: 4, g: 2, b: 1, a: 1 },
          },
        ],
      });
      pass.end();
      renderer.encode(encoder, region);
      encoder.copyTextureToBuffer(
        { texture: output.texture },
        { buffer: readback, bytesPerRow: 256 },
        [16, 16]
      );
      if (item.black) {
        renderer.destroy();
      }
      backend.endFrame();
      active = false;
      if (backend.frameSubmissionSerial !== serial + 1) {
        throw new Error('Production Bloom chain added an independent submit.');
      }
      await readback.mapAsync(GPUMapMode.READ);
      const words = new Uint16Array(readback.getMappedRange());
      const pixel = [];
      for (let channel = 0; channel < 4; channel++) {
        const bits = words[8 * 128 + 8 * 4 + channel]!;
        const exponent = (bits >> 10) & 31;
        const mantissa = bits & 1023;
        pixel.push(
          (bits & 32768 ? -1 : 1) *
            (exponent === 0 ? mantissa * 2 ** -24 : (1 + mantissa / 1024) * 2 ** (exponent - 15))
        );
      }
      if (item.black) {
        for (let row = 0; row < 16; row++) {
          for (let column = 0; column < 16; column++) {
            for (let channel = 0; channel < 4; channel++) {
              if (words[row * 128 + column * 4 + channel] !== (channel === 3 ? 0x3c00 : 0)) {
                throw new Error('Black frame retained old solar glow.');
              }
            }
          }
        }
      }
      readback.unmap();
      if (halo !== undefined) {
        const sourcePixel = [4, 2, 1, 1];
        const baseline = chainResults[0]!.pixel;
        if (halo.intensity === 1) {
          _pixel(pixel, baseline, 1e-5);
        } else {
          const expected = sourcePixel.map(
            (value, channel) => value + (baseline[channel]! - value) * halo.intensity
          );
          // FP16 storage quantizes the baseline and the scaled result independently.
          _pixel(pixel, expected, halo.intensity === 0 ? 1e-5 : 0.01);
        }
        continue;
      }
      _pixel(pixel, item.expected, item.epsilon);
      chainResults.push({
        black: item.black,
        pixel,
        expected: item.expected,
        epsilon: item.epsilon,
        submitDelta: backend.frameSubmissionSerial - serial,
      });
    }
  } finally {
    if (active) {
      backend.abortFrame();
    }
    renderer.destroy();
    sourceOwner.destroy();
    backend.releaseBufferResource(readback);
  }
  const after = {
    textures: backend.textureCount,
    buffers: backend.bufferCount,
    registry: backend.resources.resourceCount,
  };
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error('Original Bloom numerical fixture leaked native resources.');
  }
  return { before, after, cases: results, chain: chainResults };
}
