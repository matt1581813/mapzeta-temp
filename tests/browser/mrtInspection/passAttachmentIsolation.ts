import type { MrtFixture, StageAccess } from './materialInspectionGate.js';
import { MrtReadback } from './MrtReadback.js';
import type { ShaderModuleHandle } from '../../../src/render/gpu/shaders/ShaderModuleHandle.js';
import type { PipelineLayoutRecord } from '../../../src/render/gpu/shaders/PipelineLayoutCache.js';
import type { PipelineHandle } from '../../../src/render/gpu/shaders/PipelineHandle.js';
import type { IndexedBundlePass } from '../../../src/render/gpu/IndexedRenderBundleCache.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
import parametersCode from '../../../src/render/features/gbufferDebug/shaders/parameters.wgsl';
import geometryCode from '../../../src/render/features/gbufferDebug/shaders/geometry.wgsl';
import materialCode from '../../../src/render/features/gbufferDebug/shaders/material.wgsl';
import highLowCode from '../../../src/render/gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';

type Pixels = Awaited<ReturnType<MrtReadback['read']>>;

/**
 * @private Fail this real-GPU fixture without treating native validation or undefined discarded bytes as success.
 */
function _assert(value: unknown, message: string): asserts value {
  if (!value) {
    throw new Error(message);
  }
}

/**
 * @private Hash the actual native readback,after all commands have used the original Scene submission.
 */
async function _hash(bytes: readonly number[]): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)));
  return Array.from(digest, (value) => value.toString(16).padStart(2, '0')).join('');
}

/**
 * @private Compare only actual pixels;the native copy stride's padding is not a viewport sample.
 */
function _changedPixels(
  before: Pixels,
  after: Pixels,
  width: number,
  height: number
): { x: number; y: number }[] {
  const result: { x: number; y: number }[] = [];
  const stride = Math.ceil((width * 4) / 256) * 256;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * stride + x * 4;
      for (let channel = 0; channel < 4; channel++) {
        if (before[0]!.bytes[offset + channel] !== after[0]!.bytes[offset + channel]) {
          result.push({ x, y });
          break;
        }
      }
    }
  }
  return result;
}

/** Validate original Backend13/22 through real prepared resources and the current explicit native-pass contract.
 * @param f Existing material fixture:one Backend/device,real Camera,prepared GBuffer/geometry and original Scene encoder/submit.
 * @returns Two gate names and phase-by-phase byte identities,viewport coverage and cache/submit counts.
 * @throws Native preparation/encoding/validation failure,attachment leakage,unexpected recording or pixel mismatch.
 */
export async function testPassAttachmentIsolation(f: MrtFixture) {
  const { backend, stage } = f;
  const snapshot = stage.gBuffer.snapshot!;
  const cache = backend.renderBundles;
  const access = stage as unknown as StageAccess & {
    readonly _modules: ShaderModuleHandle[];
    readonly _geometryLayout: PipelineLayoutRecord;
  };
  const handles: PipelineHandle<GPURenderPipeline>[] = [];
  const original = stage.encode;
  let swappedModule: ShaderModuleHandle | undefined;
  const seedColor = { r: 0.02, g: 0.04, b: 0.06, a: 0.9 };
  const viewport = { x: 1, y: 2, width: 30, height: 34, minDepth: 0.25, maxDepth: 0.75 };
  const colors = snapshot.attachments.colors.map((attachment, index) => ({
    ...attachment,
    clearValue: index === 0 ? seedColor : { r: (index + 1) / 16, g: (index + 1) / 32, b: 0.125, a: 0.875 },
  }));
  const seed: GPURenderPassDescriptor = {
    colorAttachments: colors.map((attachment) => ({ ...attachment, clearValue: seedColor })),
    depthStencilAttachment: { ...snapshot.attachments.depthStencil, depthClearValue: 0 },
  };
  const five: GPURenderPassDescriptor = {
    colorAttachments: colors.map((attachment, index) => ({
      ...attachment,
      loadOp: index === 1 ? 'load' : 'clear',
      storeOp: index === 3 ? 'discard' : 'store',
    })),
    depthStencilAttachment: { view: snapshot.attachments.depthStencil.view, depthReadOnly: true },
  };
  const single: GPURenderPassDescriptor = {
    colorAttachments: [{ view: colors[0]!.view, loadOp: 'load', storeOp: 'store' }],
  };
  const order = [0, 2, 1, 3, 4];
  const swappedFormats = order.map((index) => snapshot.layout.colorFormats[index]!);
  const swapped: GPURenderPassDescriptor = {
    colorAttachments: order.map((index, slot) => ({
      ...colors[index]!,
      loadOp: 'clear',
      storeOp: 'store',
      clearValue: slot === 0 ? seedColor : { r: (slot + 1) / 16, g: (slot + 1) / 32, b: 0.125, a: 0.875 },
    })),
  };
  const phases: IndexedBundlePass[] = [
    {
      colorFormats: snapshot.layout.colorFormats,
      depthStencilFormat: 'depth32float',
      sampleCount: 1,
      depthReadOnly: true,
      stencilReadOnly: false,
    },
    {
      colorFormats: [snapshot.layout.colorFormats[0]!],
      depthStencilFormat: undefined,
      sampleCount: 1,
      depthReadOnly: false,
      stencilReadOnly: false,
    },
    {
      colorFormats: swappedFormats,
      depthStencilFormat: undefined,
      sampleCount: 1,
      depthReadOnly: false,
      stencilReadOnly: false,
    },
  ];
  let indices: GPUBuffer | undefined;

  /**
   * @private Prepare real pipelines for each actual attachment layout;no capability check is added to a product frame.
   */
  async function _pipeline(
    formats: readonly GPUTextureFormat[],
    fragment: ShaderModuleHandle,
    depth: boolean
  ): Promise<GPURenderPipeline> {
    const handle = await backend.pipelineCompiler.acquireRender({
      layout: access._geometryLayout,
      vertex: {
        module: access._modules[0],
        entryPoint: 'vertexMain',
        buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }],
      },
      fragment: {
        module: fragment,
        entryPoint: 'fragmentMain',
        targets: formats.map((format, index) => ({ format, writeMask: index === 0 ? GPUColorWrite.ALL : 0 })),
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      ...(depth
        ? {
            depthStencil: {
              format: 'depth32float' as const,
              depthWriteEnabled: false,
              depthCompare: 'always' as const,
            },
          }
        : {}),
    });
    handles.push(handle);
    return handle.pipeline!;
  }

  try {
    // The real material shader's vec2 normal must move with its RG target;zero writeMask does not waive native output-component validation.
    const swappedMaterial = materialCode
      .replace('@location(1) normal', '@location(2) normal')
      .replace('@location(2) material', '@location(1) material');
    const source = await createShaderSource({
      id: 'passAttachmentIsolation.reorderedMaterial',
      stage: 'fragment',
      entryPoints: ['fragmentMain'],
      code: parametersCode + highLowCode + geometryCode + swappedMaterial,
    });
    swappedModule = await backend.shaderCompiler.acquireModule({ source });
    const pipelines = [
      await _pipeline(phases[0]!.colorFormats, access._modules[2]!, true),
      await _pipeline(phases[1]!.colorFormats, access._modules[1]!, false),
      await _pipeline(phases[2]!.colorFormats, swappedModule, false),
    ];
    indices = backend.createBufferResource({
      size: 12,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    backend.device.queue.writeBuffer(indices, 0, new Uint16Array([0, 1, 2, 3, 4, 5]));
    const draw: IndexedDraw = {
      pipeline: pipelines[0]!,
      bindings: access._geometry,
      positions: access._vertex,
      indices,
      indexFormat: 'uint16',
      indexCount: 6,
    };
    const serial = backend.frameSubmissionSerial;

    /**
     * @private Each sequence uses one fresh Scene frame;all four readback points share its original encoder and submit.
     */
    async function _sequence(
      cached: boolean
    ): Promise<{ pixels: Pixels[]; records: number; hits: number; executed: number }> {
      const readers = Array.from({ length: 4 }, () => new MrtReadback(backend, snapshot));
      const before = cache.getStats();
      stage.encode = (encoder) => {
        access._geometry.writeUniforms();
        encoder.beginRenderPass(seed).end();
        readers[0]!.encode(encoder);
        for (let index = 0; index < 3; index++) {
          const pass = encoder.beginRenderPass([five, single, swapped][index]!);
          // Bundles inherit viewport state from their actual containing pass;the next new pass starts with its native full-attachment default.
          if (index === 0) {
            pass.setViewport(
              viewport.x,
              viewport.y,
              viewport.width,
              viewport.height,
              viewport.minDepth,
              viewport.maxDepth
            );
          }
          draw.pipeline = pipelines[index]!;
          if (cached) {
            cache.beginPass(phases[index]!);
            try {
              cache.add(draw);
              cache.add(draw);
              cache.execute(pass);
            } finally {
              cache.endPass();
            }
          } else {
            // Independent native oracle encodes the original two draws;it contains no cache lookup,identity or invalidation implementation.
            for (let repeat = 0; repeat < 2; repeat++) {
              pass.setPipeline(draw.pipeline);
              draw.bindings.setBindGroups(pass);
              pass.setVertexBuffer(0, draw.positions);
              pass.setIndexBuffer(draw.indices, draw.indexFormat);
              pass.drawIndexed(draw.indexCount);
            }
          }
          pass.end();
          readers[index + 1]!.encode(encoder);
        }
      };
      try {
        f.render();
        const pixels = await Promise.all(readers.map((reader) => reader.read()));
        const after = cache.getStats();
        return {
          pixels,
          records: after.recordCount - before.recordCount,
          hits: after.hitCount - before.hitCount,
          executed: after.executedBundles - before.executedBundles,
        };
      } finally {
        stage.encode = original;
        for (const reader of readers) {
          reader.destroy();
        }
      }
    }

    const direct = await _sequence(false);
    const cached = await _sequence(true);
    const identities = [];
    let comparedBytes = 0;
    for (let phase = 0; phase < 4; phase++) {
      for (let attachment = 0; attachment < 6; attachment++) {
        // The discarded emissive target is undefined until the final pass clears/stores it again.
        if ((phase === 1 || phase === 2) && attachment === 3) {
          continue;
        }
        const reference = direct.pixels[phase]![attachment]!.bytes;
        const candidate = cached.pixels[phase]![attachment]!.bytes;
        _assert(
          reference.length === candidate.length &&
            reference.every((value, index) => value === candidate[index]),
          `Pass isolation byte mismatch at phase${phase}/attachment${attachment}`
        );
        identities.push({
          phase,
          attachment,
          bytes: reference.length,
          directSha256: await _hash(reference),
          cachedSha256: await _hash(candidate),
        });
        comparedBytes += reference.length;
      }
    }
    const clipped = _changedPixels(cached.pixels[0]!, cached.pixels[1]!, snapshot.width, snapshot.height);
    _assert(clipped.length > 0, 'Partial-viewport bundle drew no actual pixels');
    _assert(
      clipped.every(
        (pixel) =>
          pixel.x >= viewport.x &&
          pixel.x < viewport.x + viewport.width &&
          pixel.y >= viewport.y &&
          pixel.y < viewport.y + viewport.height
      ),
      'Bundle ignored its containing pass viewport'
    );
    const full = _changedPixels(cached.pixels[1]!, cached.pixels[2]!, snapshot.width, snapshot.height);
    const outside = full.filter(
      (pixel) =>
        pixel.x < viewport.x ||
        pixel.x >= viewport.x + viewport.width ||
        pixel.y < viewport.y ||
        pixel.y >= viewport.y + viewport.height
    );
    _assert(outside.length > 0, 'Single-target pass inherited the previous partial viewport');
    _assert(
      cached.pixels[1]![1]!.bytes.every((value, index) => value === cached.pixels[0]![1]!.bytes[index]),
      'Omitted normal clear replaced the requested load'
    );
    _assert(
      Math.abs(cached.pixels[1]![2]!.center[0]! - 3 / 16) <= 1 / 255,
      'MRT explicit clear was not applied'
    );
    _assert(
      Math.abs(cached.pixels[3]![2]!.center[0]! - 2 / 16) <= 1 / 255,
      'Reordered physical material attachment retained its old clear slot'
    );
    for (let attachment = 1; attachment < 6; attachment++) {
      if (attachment !== 3) {
        _assert(
          cached.pixels[1]![attachment]!.bytes.every(
            (value, index) => value === cached.pixels[2]![attachment]!.bytes[index]
          ),
          `Single target modified detached attachment${attachment}`
        );
      }
    }
    _assert(
      cached.records === 3 && cached.hits === 3 && cached.executed === 6,
      'Each of three actual pass contracts must record once and replay two draws'
    );
    _assert(
      backend.frameSubmissionSerial === serial + 2,
      'Direct/cache sequences did not use exactly two original Scene submissions'
    );
    return {
      gates: [
        'cached-bundles-inherit-local-viewport-and-next-pass-defaults-to-full-extent',
        'five-mrt-operations-depth-order-isolated-from-single-target',
      ],
      comparedBytes,
      identities,
      ignored: [
        { phase: 1, attachment: 3, reason: 'discarded' },
        { phase: 2, attachment: 3, reason: 'still-not-restored' },
      ],
      partialViewportChangedPixels: clipped.length,
      defaultViewportAdditionalPixels: outside.length,
      cache: { records: cached.records, hits: cached.hits, executed: cached.executed },
      submissions: backend.frameSubmissionSerial - serial,
    };
  } finally {
    stage.encode = original;
    if (indices !== undefined) {
      backend.releaseBufferResource(indices);
    }
    for (const handle of handles) {
      backend.pipelineCompiler.release(handle);
    }
    if (swappedModule !== undefined) {
      backend.shaderCompiler.release(swappedModule);
    }
  }
}
