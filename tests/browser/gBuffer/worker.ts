/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { GBufferManager } from '../../../src/render/gpu/GBufferManager.js';
import type { GBufferSnapshot } from '../../../src/render/gpu/GBufferManager.js';

interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/** Decode original MRT readback half floats, including zero/subnormal/infinite representations. */
function _half(word: number): number {
  const sign = word & 32768 ? -1 : 1;
  const exponent = (word >> 10) & 31;
  const fraction = word & 1023;
  return exponent === 0
    ? sign * 2 ** -14 * (fraction / 1024)
    : exponent === 31
      ? fraction
        ? NaN
        : sign * Infinity
      : sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

/** Preserve original target value assertions using the real six-target manager, without a legacy Scene execution backend. */
async function run(): Promise<unknown> {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(16, 8),
    { width: 16, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  /** Retain uncaptured native validation errors. */
  device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
  });
  device.pushErrorScope('validation');
  let errorScopeActive = true;
  let frameActive = false;
  const target = new GBufferManager(backend);
  const buffers: GPUBuffer[] = [];
  try {
    const info = backend.adapterInfo;
    const adapter = {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    };
    // The fragment values are ported from createGBufferDebugShaderArtifact's original hardware fixture.
    const module = device.createShaderModule({
      code: `
struct MaterialOutput {
 @location(0) baseAO: vec4f, @location(1) normal: vec2f, @location(2) material: vec4f,
 @location(3) emissive: vec4f, @location(4) motion: vec2f,
};
@vertex fn vertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
 let p = array<vec2f, 3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3)); return vec4f(p[index],.5,1);
}
@fragment fn fragmentMain() -> MaterialOutput {
 var out: MaterialOutput; out.baseAO=vec4f(.18,.4,.7,.6); out.normal=vec2f(1.0/3.0);
 out.material=vec4f(.25,.5,.04,7.0/255.0); out.emissive=vec4f(.1,.2,.3,0); out.motion=vec2f(0); return out;
}`,
    });
    const pipeline = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module, entryPoint: 'vertexMain' },
      fragment: {
        module,
        entryPoint: 'fragmentMain',
        targets: target.layout.colorFormats.map((format) => ({ format })),
      },
      primitive: { topology: 'triangle-list' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
    });
    const current = target.prepare({ width: 16, height: 8 });
    target.publish(current);
    const stableViews = current.textures.map((entry) => entry.view);
    let stableResources = true;
    for (let i = 0; i < 12; i++) {
      stableResources &&= target.prepare({ width: 16, height: 8 }) === current;
      for (let j = 0; j < 6; j++) {
        stableResources &&= target.snapshot!.textures[j]!.view === stableViews[j];
      }
    }
    const stableTextureCount = backend.textureCount;
    const originalAllocate = backend.createTextureResource;
    let allocations = 0;
    let failedResizePreserved = false;
    /** Inject the original third-parent allocation failure at the actual native boundary. */
    backend.createTextureResource = function (descriptor: GPUTextureDescriptor): GPUTexture {
      if (++allocations === 3) {
        throw new Error('intentional partial GBuffer allocation failure');
      }
      return originalAllocate.call(this, descriptor);
    };
    try {
      target.prepare({ width: 17, height: 9 });
    } catch (error) {
      failedResizePreserved =
        error instanceof Error &&
        /intentional partial/.test(error.message) &&
        target.snapshot === current &&
        target.prepared === undefined &&
        backend.textureCount === 6;
    } finally {
      backend.createTextureResource = originalAllocate;
    }

    const rounds: {
      width: number;
      height: number;
      pixels: { format: GPUTextureFormat; center: number[] }[];
    }[] = [];
    let atomicResize = false;
    let beforeSettle = 0;
    for (let round = 0; round < 2; round++) {
      let snapshot: GBufferSnapshot = current;
      if (round === 1) {
        const candidate = target.prepare({ width: 32, height: 16 });
        atomicResize = target.snapshot === current && backend.textureCount === 12;
        target.publish(candidate);
        atomicResize &&= backend.textureCount === 6;
        snapshot = candidate;
      }
      backend.beginTextureFrame();
      frameActive = true;
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass(snapshot.renderPass);
      pass.setPipeline(pipeline);
      pass.draw(3);
      pass.end();
      const reads: { buffer: GPUBuffer; format: GPUTextureFormat; stride: number; texelBytes: number }[] = [];
      for (const entry of snapshot.textures) {
        const texelBytes = entry.format === 'rgba16float' ? 8 : 4;
        const stride = Math.ceil((snapshot.width * texelBytes) / 256) * 256;
        const buffer = device.createBuffer({
          size: stride * snapshot.height,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        buffers.push(buffer);
        encoder.copyTextureToBuffer(
          { texture: entry.texture, aspect: entry.format === 'depth32float' ? 'depth-only' : 'all' },
          { buffer, bytesPerRow: stride },
          [snapshot.width, snapshot.height]
        );
        reads.push({ buffer, format: entry.format, stride, texelBytes });
      }
      if (round === 1) {
        target.destroy();
        beforeSettle = backend.textureCount;
      }
      device.queue.submit([encoder.finish()]);
      backend.endTextureFrame();
      frameActive = false;
      const pixels: { format: GPUTextureFormat; center: number[] }[] = [];
      for (const item of reads) {
        await item.buffer.mapAsync(GPUMapMode.READ);
        const view = new DataView(item.buffer.getMappedRange());
        const base =
          Math.floor(snapshot.height / 2) * item.stride + Math.floor(snapshot.width / 2) * item.texelBytes;
        const count = item.format === 'rg16float' ? 2 : item.format === 'depth32float' ? 1 : 4;
        const center: number[] = [];
        for (let channel = 0; channel < count; channel++) {
          center.push(
            item.format === 'depth32float'
              ? view.getFloat32(base, true)
              : item.format.includes('16float')
                ? _half(view.getUint16(base + channel * 2, true))
                : view.getUint8(base + channel) / 255
          );
        }
        pixels.push({ format: item.format, center });
        item.buffer.unmap();
      }
      rounds.push({ width: snapshot.width, height: snapshot.height, pixels });
    }
    const validation = await device.popErrorScope();
    errorScopeActive = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter,
      limits: {
        maxColorAttachments: device.limits.maxColorAttachments,
        maxColorAttachmentBytesPerSample: device.limits.maxColorAttachmentBytesPerSample,
      },
      bytesPerSample: target.layout.bytesPerSample,
      byteLength: current.byteLength,
      stableResources,
      stableTextureCount,
      failedResizePreserved,
      atomicResize,
      beforeSettle,
      remainingTextures: backend.textureCount,
      destroyed: target.isDestroyed(),
      rounds,
      errors,
    };
  } finally {
    if (frameActive) {
      backend.endTextureFrame();
    }
    target.destroy();
    for (const buffer of buffers) {
      buffer.destroy();
    }
    if (errorScopeActive) {
      const error = await device.popErrorScope();
      if (error !== null) {
        errors.push(error.message);
      }
    }
    backend.destroy();
  }
}

/** Deliver actual hardware checks without a ready/success placeholder. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
