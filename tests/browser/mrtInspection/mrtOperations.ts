// Port of sceneWebGPUMrtOperations.js; Reverse-Z rejection replaces original normal-Z clear0.
import type { MrtFixture, StageAccess } from './materialInspectionGate.js';
import type { ShaderModuleHandle } from '../../../src/render/gpu/shaders/ShaderModuleHandle.js';
import type { PipelineLayoutRecord } from '../../../src/render/gpu/shaders/PipelineLayoutCache.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';

/**
 * @private Original exact native byte comparison on every protected target.
 */
function _assert(value: unknown, message: string): asserts value {
  if (!value) {
    throw new Error(message);
  }
}
/** Validate actual independent per-target blend/masks,load/store,real bundles,depth rejection and four outputs.
 * @param f Same current native Backend,Camera and material-stage fixture.
 * @returns Original four gates plus the production indexed-cache MRT/read-only byte comparison.
 * @throws Any native or numerical mismatch.
 */
export async function testMrtOperations(f: MrtFixture): Promise<string[]> {
  const { stage, backend } = f;
  const snapshot = stage.gBuffer.snapshot!;
  const access = stage as unknown as StageAccess & {
    readonly _modules: ShaderModuleHandle[];
    readonly _geometryLayout: PipelineLayoutRecord;
  };
  const overlay = await backend.pipelineCompiler.acquireRender({
    layout: access._geometryLayout,
    vertex: {
      module: access._modules[0],
      entryPoint: 'vertexMain',
      buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }],
    },
    fragment: {
      module: access._modules[2],
      entryPoint: 'fragmentMain',
      targets: snapshot.layout.colorFormats.map((format, index) =>
        index === 0
          ? {
              format,
              writeMask: GPUColorWrite.RED | GPUColorWrite.GREEN | GPUColorWrite.BLUE,
              blend: {
                color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
                alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'zero' },
              },
            }
          : { format, writeMask: 0 }
      ),
    },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'always' },
  });
  const colors = snapshot.attachments.colors.map((color) => ({
    ...color,
    clearValue: { r: 0.04, g: 0.08, b: 0.12, a: 0.9 },
  }));
  const clear: GPURenderPassDescriptor = {
    colorAttachments: colors,
    depthStencilAttachment: { ...snapshot.attachments.depthStencil, depthClearValue: 0 },
  };
  const load: GPURenderPassDescriptor = {
    colorAttachments: colors.map((color) => ({ ...color, loadOp: 'load' })),
    depthStencilAttachment: { view: snapshot.attachments.depthStencil.view, depthReadOnly: true },
  };
  const rejected: GPURenderPassDescriptor = {
    colorAttachments: colors.map((color) => ({ ...color, loadOp: 'load' })),
    depthStencilAttachment: { ...snapshot.attachments.depthStencil, depthLoadOp: 'load' },
  };
  const original = stage.encode;
  /** Use only the original encoder path; the test replaces the private material graph exactly as its old helper did. */
  async function capture(encode: (encoder: GPUCommandEncoder) => void) {
    stage.encode = encode;
    return await f.capture();
  }
  /** Clear the actual six current targets with the original constant color and a selected Reverse-Z depth. */
  function clearTargets(encoder: GPUCommandEncoder, depth = 0) {
    clear.depthStencilAttachment!.depthClearValue = depth;
    encoder.beginRenderPass(clear).end();
  }
  /** Encode the same actual geometry/pipeline/bindings to a render pass or a real native bundle. */
  function geometry(pass: GPURenderPassEncoder | GPURenderBundleEncoder, pipeline: GPURenderPipeline) {
    pass.setPipeline(pipeline);
    access._geometry.writeUniforms();
    access._geometry.setBindGroups(pass);
    pass.setVertexBuffer(0, access._vertex);
    pass.draw(6);
  }
  let cachedIndices: GPUBuffer | undefined;
  try {
    const baseline = await capture((encoder) => clearTargets(encoder));
    const blended = await capture((encoder) => {
      clearTargets(encoder);
      const pass = encoder.beginRenderPass(load);
      geometry(pass, overlay.pipeline!);
      pass.end();
    });
    _assert(
      overlay.pipeline !== access._mrtPipeline.pipeline,
      'Independent target states reused opaque pipeline'
    );
    const source = [0.18, 0.4, 0.7];
    for (let i = 0; i < 3; i++) {
      const encoded = baseline[0]!.center[i]!;
      const linear = encoded <= 0.04045 ? encoded / 12.92 : ((encoded + 0.055) / 1.055) ** 2.4;
      const mixed = source[i]! * 0.6 + linear * 0.4;
      const expected = 1.055 * mixed ** (1 / 2.4) - 0.055;
      _assert(Math.abs(blended[0]!.center[i]! - expected) < 2 / 255, 'RGB-only blend value mismatch');
    }
    _assert(blended[0]!.center[3] === baseline[0]!.center[3], 'AO was blended');
    for (let i = 1; i < 6; i++) {
      _assert(
        blended[i]!.bytes.every((v, index) => v === baseline[i]!.bytes[index]),
        `Protected target ${i} modified`
      );
    }
    // Keep the original native-bundle oracle before exercising the production cache below.
    const bundleEncoder = backend.device.createRenderBundleEncoder({
      colorFormats: [...snapshot.layout.colorFormats],
      depthStencilFormat: 'depth32float',
      depthReadOnly: true,
    });
    bundleEncoder.setPipeline(overlay.pipeline!);
    access._geometry.setBindGroups(bundleEncoder);
    bundleEncoder.setVertexBuffer(0, access._vertex);
    bundleEncoder.draw(6);
    const bundle = bundleEncoder.finish();
    const bundled = await capture((encoder) => {
      clearTargets(encoder);
      access._geometry.writeUniforms();
      const pass = encoder.beginRenderPass(load);
      pass.executeBundles([bundle]);
      pass.end();
    });
    for (let i = 0; i < 6; i++) {
      _assert(
        bundled[i]!.bytes.every((v, index) => v === blended[i]!.bytes[index]),
        'Direct/bundle byte mismatch'
      );
    }
    cachedIndices = backend.createBufferResource({
      size: 12,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    backend.device.queue.writeBuffer(cachedIndices, 0, new Uint16Array([0, 1, 2, 3, 4, 5]));
    const indexed: IndexedDraw = {
      pipeline: overlay.pipeline!,
      bindings: access._geometry,
      positions: access._vertex,
      indices: cachedIndices,
      indexFormat: 'uint16',
      indexCount: 6,
    };
    const compatibility = {
      colorFormats: snapshot.layout.colorFormats,
      depthStencilFormat: 'depth32float' as const,
      sampleCount: 1,
      depthReadOnly: true,
      stencilReadOnly: false,
    };
    const cached = await capture((encoder) => {
      clearTargets(encoder);
      access._geometry.writeUniforms();
      const cache = backend.renderBundles;
      const before = cache.getStats();
      cache.beginPass(compatibility);
      try {
        cache.add(indexed);
      } finally {
        cache.endPass();
      }
      cache.beginPass(compatibility);
      try {
        cache.add(indexed);
        const pass = encoder.beginRenderPass(load);
        cache.execute(pass);
        pass.end();
      } finally {
        cache.endPass();
      }
      const after = cache.getStats();
      _assert(
        after.recordCount - before.recordCount === 1 && after.hitCount - before.hitCount === 1,
        'Native five-MRT cache did not record once then hit'
      );
    });
    for (let i = 0; i < 6; i++) {
      _assert(
        cached[i]!.bytes.every((v, index) => v === blended[i]!.bytes[index]),
        'Production cached indexed/read-only MRT byte mismatch'
      );
    }
    const rangeKey = {};
    const range: IndexedDraw[] = [{ ...indexed, pipeline: access._mrtPipeline.pipeline! }, indexed];
    const writable = { ...compatibility, depthReadOnly: false };
    const directRange = await capture((encoder) => {
      clearTargets(encoder);
      const pass = encoder.beginRenderPass(rejected);
      geometry(pass, access._mrtPipeline.pipeline!);
      geometry(pass, overlay.pipeline!);
      pass.end();
    });
    const cachedRange = await capture((encoder) => {
      clearTargets(encoder);
      access._geometry.writeUniforms();
      const cache = backend.renderBundles;
      const before = cache.getStats();
      cache.beginPass(writable);
      try {
        cache.addRange(rangeKey, range);
      } finally {
        cache.endPass();
      }
      cache.beginPass(writable);
      try {
        cache.addRange(rangeKey, range);
        const pass = encoder.beginRenderPass(rejected);
        cache.execute(pass);
        pass.end();
      } finally {
        cache.endPass();
      }
      const after = cache.getStats();
      _assert(
        after.recordCount - before.recordCount === 1 &&
          after.recordedDraws - before.recordedDraws === 2 &&
          after.hitCount - before.hitCount === 1,
        'Two native draws did not retain one ordered cached range'
      );
    });
    for (let i = 0; i < 6; i++) {
      _assert(
        cachedRange[i]!.bytes.every((v, index) => v === directRange[i]!.bytes[index]),
        'Cached ordered range differs from actual direct passes'
      );
    }
    const occluded = await capture((encoder) => {
      clearTargets(encoder, 1);
      const pass = encoder.beginRenderPass(rejected);
      geometry(pass, access._mrtPipeline.pipeline!);
      pass.end();
    });
    for (let i = 0; i < 5; i++) {
      _assert(
        occluded[i]!.bytes.every((v, index) => v === baseline[i]!.bytes[index]),
        'Occluded geometry overwrote color'
      );
    }
    const four = await capture((encoder) => {
      encoder.beginRenderPass({ colorAttachments: colors.slice(0, 4) }).end();
    });
    for (let i = 0; i < 4; i++) {
      _assert(
        four[i]!.bytes.every((v, index) => v === baseline[i]!.bytes[index]),
        'Four-target clear failed'
      );
    }
    return [
      'independent-rgb-blend-preserves-ao-material-normal-emissive-motion-depth',
      'load-store-direct-bundle-byte-equivalence',
      'production-indexed-cache-five-mrt-readonly-byte-equivalence',
      'production-cached-two-draw-range-byte-equivalence',
      'depth-rejects-occluded-geometry',
      'four-target-backend-clear-without-implicit-depth',
    ];
  } finally {
    stage.encode = original;
    if (cachedIndices !== undefined) {
      backend.releaseBufferResource(cachedIndices);
    }
    backend.pipelineCompiler.release(overlay);
  }
}
