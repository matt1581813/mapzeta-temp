/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../src/render/gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../src/render/gpu/shaders/PipelineHandle.js';
import {
  originalStorageFormats,
  originalUnsupportedStorageFormats,
} from '../../fixtures/shaderContract/storageFormats.js';

interface FormatOutcome {
  index: number;
  format: string;
  outcome: 'ready' | 'rejected';
  message?: string;
  descriptor?: GPUBindGroupLayoutDescriptor;
  bytes?: number[];
}
interface PreparedWrite {
  fixture: (typeof originalStorageFormats)[number];
  texture: GPUTexture;
  group: GPUBindGroup;
  pipeline: PipelineHandle<GPURenderPipeline>;
}
const scope = self as unknown as {
  onmessage: (() => Promise<void>) | null;
  postMessage(value: unknown): void;
  close(): void;
};

/** Exercise original format declarations on the existing real default-feature Backend.
 * @returns Actual23layout outcomes,successful textureStore bytes,scope/submit and final native-owner counters.
 * @throws Unexpected shader,pipeline,texture,encoding or mapping failures;only layout admission rejection is an observed case.
 */
async function _run() {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(8, 8),
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  const push = device.pushErrorScope;
  const pop = device.popErrorScope;
  const modules: ShaderModuleHandle[] = [];
  const pipelines: PipelineHandle<GPURenderPipeline>[] = [];
  const textures: GPUTexture[] = [];
  const writes: PreparedWrite[] = [];
  const cases: FormatOutcome[] = [];
  let pushes = 0;
  let pops = 0;
  let outer = false;
  let readback: GPUBuffer | undefined;
  /** Observe real scope pushes without changing native validation. */
  device.pushErrorScope = function (filter: GPUErrorFilter): undefined {
    pushes++;
    push.call(device, filter);
  };
  /** Observe actual pop invocation before its asynchronous settlement. */
  device.popErrorScope = function (): Promise<GPUError | null> {
    pops++;
    return pop.call(device);
  };
  /** Deliberate layout failures must stay in scopes;other native errors fail this test. */
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  try {
    device.pushErrorScope('validation');
    outer = true;
    const info = backend.adapterInfo;
    const adapter = { vendor: info.vendor, architecture: info.architecture, description: info.description };
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const vertex = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'formats.vertex',
        stage: 'vertex',
        entryPoints: ['main'],
        code: '@vertex fn main(@builtin(vertex_index) i:u32)->@builtin(position) vec4f{var p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);}',
      }),
    });
    modules.push(vertex);
    for (const fixture of [...originalStorageFormats, ...originalUnsupportedStorageFormats]) {
      let record;
      try {
        record = await backend.bindGroupLayouts.getOrCreate({
          entries: [
            {
              binding: 0,
              visibility: 2,
              storageTexture: {
                access: 'write-only',
                format: fixture.format as GPUTextureFormat,
                viewDimension: '2d',
              },
            },
          ],
        });
      } catch (error) {
        cases.push({
          index: fixture.index,
          format: fixture.format,
          outcome: 'rejected',
          message: String(error),
        });
        continue;
      }
      const outcome: FormatOutcome = {
        index: fixture.index,
        format: fixture.format,
        outcome: 'ready',
        descriptor: record.descriptor,
      };
      cases.push(outcome);
      // An unexpectedly accepted former non-baseline input remains observable;the host's declared expectation must reject a changed contract.
      const baseline = originalStorageFormats.find((value) => value.index === fixture.index);
      if (baseline === undefined) {
        continue;
      }
      const fragment = await backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: `formats.${baseline.format}`,
          stage: 'fragment',
          entryPoints: ['main'],
          code: `@group(0) @binding(0) var image:texture_storage_2d<${baseline.format},write>;@fragment fn main()->@location(0) vec4f{textureStore(image,vec2i(0),${baseline.value});return vec4f(0,0,0,1);}`,
        }),
      });
      modules.push(fragment);
      const layout = await backend.pipelineLayouts.getOrCreate([record, empty, empty, empty]);
      const pipeline = await backend.pipelineCompiler.acquireRender({
        layout,
        vertex: { module: vertex, entryPoint: 'main' },
        fragment: { module: fragment, entryPoint: 'main', targets: [{ format: 'rgba8unorm' }] },
      });
      pipelines.push(pipeline);
      const texture = backend.createTextureResource({
        size: [1, 1],
        format: baseline.format,
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
      });
      textures.push(texture);
      const group = await backend.createBindGroup({
        layout: record.layout,
        entries: [{ binding: 0, resource: backend.createTextureView(texture) }],
      });
      writes.push({ fixture: baseline, texture, group, pipeline });
    }
    const target = backend.createTextureResource({
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    textures.push(target);
    const targetView = backend.createTextureView(target);
    readback = backend.createBufferResource({
      size: writes.length * 256,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = backend.beginFrame();
    // One fragment per format avoids write races;all copies share one real command buffer and submit.
    for (let index = 0; index < writes.length; index++) {
      const write = writes[index]!;
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: targetView, loadOp: 'clear', storeOp: 'store' }],
      });
      pass.setPipeline(write.pipeline.pipeline!);
      pass.setBindGroup(0, write.group);
      pass.draw(3);
      pass.end();
      encoder.copyTextureToBuffer(
        { texture: write.texture },
        { buffer: readback, offset: index * 256, bytesPerRow: 256 },
        { width: 1, height: 1 }
      );
    }
    backend.endFrame();
    await readback.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(readback.getMappedRange());
    for (let index = 0; index < writes.length; index++) {
      const fixture = writes[index]!.fixture;
      cases.find((row) => row.index === fixture.index)!.bytes = Array.from(
        bytes.subarray(index * 256, index * 256 + fixture.expectedBytes.length)
      );
    }
    readback.unmap();
    backend.releaseBufferResource(readback);
    readback = undefined;
    for (const texture of textures) {
      backend.releaseTextureResource(texture);
    }
    textures.length = 0;
    for (const pipeline of pipelines) {
      backend.pipelineCompiler.release(pipeline);
    }
    pipelines.length = 0;
    for (const module of modules) {
      backend.shaderCompiler.release(module);
    }
    modules.length = 0;
    const recovered = await backend.createBindGroupLayout({ entries: [] });
    const validation = await device.popErrorScope();
    outer = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter,
      deviceFeatures: Array.from(device.features),
      cases,
      recovered: recovered !== undefined,
      submits: backend.frameSubmissionSerial,
      scopes: { pushes, pops, balance: pushes - pops },
      remaining: {
        buffers: backend.bufferCount,
        textures: backend.textureCount,
        registry: backend.resources.resourceCount,
      },
      errors,
    };
  } finally {
    if (backend.frameActive) {
      backend.abortFrame();
    }
    if (readback !== undefined) {
      backend.releaseBufferResource(readback);
    }
    for (const texture of textures) {
      backend.releaseTextureResource(texture);
    }
    for (const pipeline of pipelines) {
      backend.pipelineCompiler.release(pipeline);
    }
    for (const module of modules) {
      backend.shaderCompiler.release(module);
    }
    if (outer) {
      await device.popErrorScope();
    }
    device.pushErrorScope = push;
    device.popErrorScope = pop;
    backend.destroy();
  }
}

/** Deliver the actual native observation or original failure;no retry or fallback render path. */
scope.onmessage = async () => {
  try {
    scope.postMessage({ type: 'result', result: await _run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
