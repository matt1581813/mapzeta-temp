/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { DrawBindingCompiler } from '../../../src/render/gpu/shaders/DrawBindingCompiler.js';
import type { BindGroupLayoutRecord } from '../../../src/render/gpu/shaders/BindGroupLayoutCache.js';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
import { originalInvalidResourceLayouts } from '../../fixtures/shaderContract/invalidResourceLayouts.js';

const scope = self as unknown as {
  onmessage: (() => Promise<void>) | null;
  postMessage(value: unknown): void;
  close(): void;
};

/** Inspect one original input through actual native creation and,where relevant,the real Packer association.
 * @param backend Real owned GPU device/cache owner.
 * @param fixture Original case index/native entry and intended uniform/storage semantic.
 * @param empty Existing native empty group for the fixed four-group ABI.
 * @param packer Complete80-byte local frame Schema.
 * @returns Actual preparation outcome and stage;this observation alone is not a passing assertion.
 */
async function _attempt(
  backend: WebGPUBackend,
  fixture: (typeof originalInvalidResourceLayouts)[number],
  empty: BindGroupLayoutRecord,
  packer: UniformPacker
) {
  let record: BindGroupLayoutRecord;
  try {
    record = await backend.bindGroupLayouts.getOrCreate({
      entries: [fixture.entry as GPUBindGroupLayoutEntry],
    });
  } catch (error) {
    return {
      index: fixture.index,
      name: fixture.name,
      outcome: 'rejected',
      stage: 'native-layout',
      error: error instanceof Error ? error.name : 'Error',
      message: String(error),
    };
  }
  if (fixture.index === 34 || fixture.index === 35) {
    return { index: fixture.index, name: fixture.name, ...(await _depthConsumer(backend, record, empty)) };
  }
  if (fixture.intent !== undefined) {
    try {
      const compiler = await DrawBindingCompiler.create(backend, {
        groups: [
          {
            layout: record,
            bindings: [{ binding: 0, name: 'resource', ...(fixture.intent === 'uniform' ? { packer } : {}) }],
          },
          ...Array.from({ length: 3 }, () => ({ layout: empty, bindings: [] })),
        ],
      });
      compiler.destroy();
    } catch (error) {
      return {
        index: fixture.index,
        name: fixture.name,
        outcome: 'rejected',
        stage: 'schema-association',
        error: error instanceof Error ? error.name : 'Error',
        message: String(error),
        descriptor: record.descriptor,
      };
    }
  }
  return {
    index: fixture.index,
    name: fixture.name,
    outcome: 'ready',
    stage: 'prepared',
    descriptor: record.descriptor,
  };
}

/** A valid depth2d Shader must not consume a1d/3d declared layout,even if the native layout dictionary itself was accepted.
 * @param backend Actual sole device owner.
 * @param record Native depth layout carrying the original wrong dimension.
 * @param empty Fixed unused native groups.
 * @returns Actual production PipelineCompiler outcome;shader compilation failures remain unexpected failures.
 * @throws Unexpected module/layout errors before the intended consumer test.
 */
async function _depthConsumer(
  backend: WebGPUBackend,
  record: BindGroupLayoutRecord,
  empty: BindGroupLayoutRecord
) {
  const modules = [];
  try {
    const vertex = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'resource.depth.vertex',
        stage: 'vertex',
        entryPoints: ['main'],
        code: '@vertex fn main(@builtin(vertex_index) i:u32)->@builtin(position) vec4f{var p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);}',
      }),
    });
    modules.push(vertex);
    const fragment = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'resource.depth.fragment',
        stage: 'fragment',
        entryPoints: ['main'],
        code: '@group(0) @binding(0) var image:texture_depth_2d;@fragment fn main()->@location(0) vec4f{let d=textureLoad(image,vec2i(0),0);return vec4f(d,d,d,1);}',
      }),
    });
    modules.push(fragment);
    const layout = await backend.pipelineLayouts.getOrCreate([record, empty, empty, empty]);
    try {
      const pipeline = await backend.pipelineCompiler.acquireRender({
        layout,
        vertex: { module: vertex, entryPoint: 'main' },
        fragment: { module: fragment, entryPoint: 'main', targets: [{ format: 'rgba8unorm' }] },
      });
      backend.pipelineCompiler.release(pipeline);
      return { outcome: 'ready', stage: 'pipeline-consumer', descriptor: record.descriptor };
    } catch (error) {
      return {
        outcome: 'rejected',
        stage: 'pipeline-consumer',
        error: error instanceof Error ? error.name : 'Error',
        message: String(error),
        descriptor: record.descriptor,
      };
    }
  } finally {
    for (const module of modules) {
      backend.shaderCompiler.release(module);
    }
  }
}

/** Consume the original fragment-visible read-only-storage numeric flag on a real1x1 draw;one output pixel avoids storage write races.
 * @param backend Existing real test Backend,not an emulated GPU.
 * @param inputLayout Actual record created from hasDynamicOffset=1 after WebIDL conversion.
 * @param empty Fixed unused native groups.
 * @returns Actual16-byte storage readback proving the dynamic offset was accepted and this new draw executed.
 * @throws Actual compilation/encoding/readback errors;all owned resources retire on exit.
 */
async function _consumeNumericFlag(
  backend: WebGPUBackend,
  inputLayout: BindGroupLayoutRecord,
  empty: BindGroupLayoutRecord
): Promise<number[]> {
  let input: GPUBuffer | undefined;
  let output: GPUBuffer | undefined;
  let target: GPUTexture | undefined;
  let readback: GPUBuffer | undefined;
  const modules = [];
  try {
    const vertex = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'resource.numeric.vertex',
        stage: 'vertex',
        entryPoints: ['main'],
        code: '@vertex fn main(@builtin(vertex_index) i:u32)->@builtin(position) vec4f{var p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);}',
      }),
    });
    modules.push(vertex);
    const fragment = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'resource.numeric.fragment',
        stage: 'fragment',
        entryPoints: ['main'],
        code: '@group(0) @binding(0) var<storage,read> value:vec4u;@group(1) @binding(0) var<storage,read_write> result:vec4u;@fragment fn main()->@location(0) vec4f{result=value;return vec4f(0,0,0,1);}',
      }),
    });
    modules.push(fragment);
    const outputLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [{ binding: 0, visibility: 2, buffer: { type: 'storage', minBindingSize: 16 } }],
    });
    const layout = await backend.pipelineLayouts.getOrCreate([inputLayout, outputLayout, empty, empty]);
    const pipeline = await backend.device.createRenderPipelineAsync({
      layout: layout.layout,
      vertex: { module: vertex.module!, entryPoint: 'main' },
      fragment: { module: fragment.module!, entryPoint: 'main', targets: [{ format: 'rgba8unorm' }] },
    });
    input = backend.createBufferResource({
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    output = backend.createBufferResource({
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    readback = backend.device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    target = backend.createTextureResource({
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    backend.device.queue.writeBuffer(input, 0, new Uint32Array([11, 23, 47, 89]));
    const a = await backend.createBindGroup({
      layout: inputLayout.layout,
      entries: [{ binding: 0, resource: { buffer: input, size: 16 } }],
    });
    const b = await backend.createBindGroup({
      layout: outputLayout.layout,
      entries: [{ binding: 0, resource: { buffer: output, size: 16 } }],
    });
    const encoder = backend.beginFrame();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: backend.createTextureView(target), loadOp: 'clear', storeOp: 'store' }],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, a, [0]);
    pass.setBindGroup(1, b);
    pass.draw(3);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
    backend.endFrame();
    await readback.mapAsync(GPUMapMode.READ);
    const values = Array.from(new Uint32Array(readback.getMappedRange()));
    readback.unmap();
    return values;
  } finally {
    if (backend.frameActive) {
      backend.abortFrame();
    }
    readback?.destroy();
    if (target !== undefined) {
      backend.releaseTextureResource(target);
    }
    if (output !== undefined) {
      backend.releaseBufferResource(output);
    }
    if (input !== undefined) {
      backend.releaseBufferResource(input);
    }
    for (const module of modules) {
      backend.shaderCompiler.release(module);
    }
  }
}

/** Probe original boundaries with the actual GPU;host distinguishes an observation from verified contract assertions.
 * @returns Actual17outcomes,scope accounting,one real readback and final owner counters.
 * @throws Unexpected native/runtime failures;never replaces an error with success or retries a failed sample.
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
  let pushes = 0;
  let pops = 0;
  let outer = false;
  /** Count real native scope entries without replacing their effects. */
  device.pushErrorScope = function (filter: GPUErrorFilter): undefined {
    pushes++;
    push.call(device, filter);
  };
  /** Count scope exits at invocation,matching the real Backend's synchronous-pop-before-await contract. */
  device.popErrorScope = function (): Promise<GPUError | null> {
    pops++;
    return pop.call(device);
  };
  /** Unexpected native errors must not be hidden by the expected-error fixture list. */
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  try {
    device.pushErrorScope('validation');
    outer = true;
    const info = backend.adapterInfo;
    const adapter = { vendor: info.vendor, architecture: info.architecture, description: info.description };
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const packer = new UniformPacker({
      members: [
        { name: 'projection', type: 'mat4x4<f32>' },
        { name: 'viewport', type: 'vec4<f32>' },
      ],
    });
    const cases = [];
    for (const fixture of originalInvalidResourceLayouts) {
      cases.push(await _attempt(backend, fixture, empty, packer));
    }
    const numeric = originalInvalidResourceLayouts.find((row) => row.index === 27)!;
    const numericLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [numeric.entry as GPUBindGroupLayoutEntry],
    });
    const values = await _consumeNumericFlag(backend, numericLayout, empty);
    const sampler = await backend.bindGroupLayouts.getOrCreate({
      entries: [{ binding: 0, visibility: 2, sampler: { type: 'filtering' } }],
    });
    const extra = originalInvalidResourceLayouts.find((row) => row.index === 39)!;
    const extraSampler = await backend.bindGroupLayouts.getOrCreate({
      entries: [extra.entry as GPUBindGroupLayoutEntry],
    });
    // A fresh direct checked factory after every malformed sequence demonstrates subsequent native work remains usable.
    const recovered = await backend.createBindGroupLayout({ entries: [] });
    const validation = await device.popErrorScope();
    outer = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    const remaining = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      registry: backend.resources.resourceCount,
    };
    const submits = backend.frameSubmissionSerial;
    return {
      adapter,
      cases,
      values,
      sameExtraSampler: sampler === extraSampler,
      recovered: recovered !== undefined,
      scopes: { pushes, pops, balance: pushes - pops },
      remaining,
      submits,
      errors,
    };
  } finally {
    if (outer) {
      await device.popErrorScope();
    }
    device.pushErrorScope = push;
    device.popErrorScope = pop;
    backend.destroy();
  }
}

/** Report completed real observations or the original unexpected failure. */
scope.onmessage = async () => {
  try {
    scope.postMessage({ type: 'result', result: await _run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
