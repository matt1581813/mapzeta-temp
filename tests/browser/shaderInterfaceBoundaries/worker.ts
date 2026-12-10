/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../src/render/gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../src/render/gpu/shaders/PipelineHandle.js';
import type { PipelineLayoutRecord } from '../../../src/render/gpu/shaders/PipelineLayoutCache.js';
import type { BindGroupLayoutRecord } from '../../../src/render/gpu/shaders/BindGroupLayoutCache.js';
import { originalInterfaceShaders } from '../../fixtures/shaderContract/interfaceShaders.js';

interface Outcome {
  key: string;
  index: number;
  outcome: 'ready' | 'rejected';
  stage: string;
  message?: string;
  layoutAccepted?: boolean;
}
const scope = self as unknown as {
  onmessage: (() => Promise<void>) | null;
  postMessage(value: unknown): void;
  close(): void;
};

/** Probe only the actual native layout boundary;the host fixes each expected error and rejects unrelated failures.
 * @param backend Existing native owner.
 * @param key Stable observation identity.
 * @param index Original catalog association.
 * @param entries Prepared native entries for this one original semantic violation.
 * @returns Observed layout result and concrete native message.
 */
async function _layout(
  backend: WebGPUBackend,
  key: string,
  index: number,
  entries: GPUBindGroupLayoutEntry[]
): Promise<Outcome> {
  try {
    await backend.bindGroupLayouts.getOrCreate({ entries });
    return { key, index, outcome: 'ready', stage: 'native-layout' };
  } catch (error) {
    return { key, index, outcome: 'rejected', stage: 'native-layout', message: String(error) };
  }
}

/** Compile a real invalid interface and,if necessary,consume it through the production pipeline compiler.
 * @param backend Existing actual owner.
 * @param fixture Original location/name conflict in current WGSL representation.
 * @param layout Actual fixed four-group empty native layout.
 * @param vertex Valid original native vertex module for fragment cases.
 * @param fragment Valid native fragment module for vertex cases.
 * @returns Exact rejecting stage;an accepted module is never mistaken for an accepted pipeline.
 */
async function _shader(
  backend: WebGPUBackend,
  fixture: (typeof originalInterfaceShaders)[number],
  layout: PipelineLayoutRecord,
  vertex: ShaderModuleHandle,
  fragment: ShaderModuleHandle
): Promise<Outcome> {
  let module: ShaderModuleHandle;
  try {
    module = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'interface.' + fixture.key,
        stage: fixture.stage,
        entryPoints: ['main'],
        code: fixture.code,
      }),
    });
  } catch (error) {
    return {
      key: fixture.key,
      index: fixture.index,
      outcome: 'rejected',
      stage: 'native-module',
      message: String(error),
    };
  }
  try {
    const pipeline = await backend.pipelineCompiler.acquireRender({
      layout,
      vertex: { module: fixture.stage === 'vertex' ? module : vertex, entryPoint: 'main' },
      fragment: {
        module: fixture.stage === 'fragment' ? module : fragment,
        entryPoint: 'main',
        targets: [{ format: 'rgba8unorm' }],
      },
    });
    backend.pipelineCompiler.release(pipeline);
    return { key: fixture.key, index: fixture.index, outcome: 'ready', stage: 'pipeline-consumer' };
  } catch (error) {
    return {
      key: fixture.key,
      index: fixture.index,
      outcome: 'rejected',
      stage: 'pipeline-consumer',
      message: String(error),
    };
  } finally {
    backend.shaderCompiler.release(module);
  }
}

/** A zero visibility mask may describe an unused layout,but cannot satisfy an actually used vertex resource.
 * @param backend Existing real owner.
 * @param empty Actual empty record for the other three ABI positions.
 * @param fragment Existing valid fragment module.
 * @returns Actual layout-versus-consumer boundary outcome.
 * @throws Unexpected source/native layout failures before the targeted pipeline validation.
 */
async function _zeroVisibility(
  backend: WebGPUBackend,
  empty: BindGroupLayoutRecord,
  fragment: ShaderModuleHandle
): Promise<Outcome> {
  const record = await backend.bindGroupLayouts.getOrCreate({
    entries: [{ binding: 0, visibility: 0, buffer: { type: 'read-only-storage', minBindingSize: 16 } }],
  });
  const vertex = await backend.shaderCompiler.acquireModule({
    source: await createShaderSource({
      id: 'interface.zeroVisibility',
      stage: 'vertex',
      entryPoints: ['main'],
      code: '@group(0) @binding(0) var<storage,read> value:vec4u;@vertex fn main()->@builtin(position) vec4f{return vec4f(f32(value.x),0,0,1);}',
    }),
  });
  try {
    const layout = await backend.pipelineLayouts.getOrCreate([record, empty, empty, empty]);
    try {
      const pipeline = await backend.pipelineCompiler.acquireRender({
        layout,
        vertex: { module: vertex, entryPoint: 'main' },
        fragment: { module: fragment, entryPoint: 'main', targets: [{ format: 'rgba8unorm' }] },
      });
      backend.pipelineCompiler.release(pipeline);
      return {
        key: 'zeroVisibility',
        index: 82,
        outcome: 'ready',
        stage: 'pipeline-consumer',
        layoutAccepted: true,
      };
    } catch (error) {
      return {
        key: 'zeroVisibility',
        index: 82,
        outcome: 'rejected',
        stage: 'pipeline-consumer',
        layoutAccepted: true,
        message: String(error),
      };
    }
  } finally {
    backend.shaderCompiler.release(vertex);
  }
}

/** Consume the accepted vertex readonly storage and both original multisampled texture kinds on real hardware.
 * @param backend Sole default-feature Backend.
 * @param empty Actual unused group record.
 * @returns One actual new submission and RGBA bytes:storage51,MS-color255,MS-depth64,alpha255.
 * @throws Unexpected native/encoding/mapping failure;all resources retire without an idle wait.
 */
async function _readOnlyMultisample(backend: WebGPUBackend, empty: BindGroupLayoutRecord) {
  const textures: GPUTexture[] = [];
  const buffers: GPUBuffer[] = [];
  const modules: ShaderModuleHandle[] = [];
  let pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  try {
    const groupLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: 1, buffer: { type: 'read-only-storage', minBindingSize: 16 } },
        {
          binding: 1,
          visibility: 2,
          texture: { sampleType: 'depth', viewDimension: '2d', multisampled: true },
        },
        {
          binding: 2,
          visibility: 2,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d', multisampled: true },
        },
      ],
    });
    const vertex = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'interface.readonly.vertex',
        stage: 'vertex',
        entryPoints: ['main'],
        code: '@group(0) @binding(0) var<storage,read> values:vec4u;struct Out{@builtin(position) position:vec4f,@location(0) @interpolate(flat) value:u32};@vertex fn main(@builtin(vertex_index) i:u32)->Out{var p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return Out(vec4f(p[i],0,1),values.x);}',
      }),
    });
    modules.push(vertex);
    const fragment = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'interface.readonly.fragment',
        stage: 'fragment',
        entryPoints: ['main'],
        code: '@group(0) @binding(1) var depth:texture_depth_multisampled_2d;@group(0) @binding(2) var color:texture_multisampled_2d<f32>;@fragment fn main(@location(0) @interpolate(flat) value:u32)->@location(0) vec4f{let z=textureLoad(depth,vec2i(0),0);let c=textureLoad(color,vec2i(0),0);return vec4f(f32(value)/255,c.r,z,1);}',
      }),
    });
    modules.push(fragment);
    const layout = await backend.pipelineLayouts.getOrCreate([groupLayout, empty, empty, empty]);
    pipeline = await backend.pipelineCompiler.acquireRender({
      layout,
      vertex: { module: vertex, entryPoint: 'main' },
      fragment: { module: fragment, entryPoint: 'main', targets: [{ format: 'rgba8unorm' }] },
    });
    const color = backend.createTextureResource({
      size: [1, 1],
      format: 'rgba8unorm',
      sampleCount: 4,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    textures.push(color);
    const depth = backend.createTextureResource({
      size: [1, 1],
      format: 'depth32float',
      sampleCount: 4,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    textures.push(depth);
    const target = backend.createTextureResource({
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    textures.push(target);
    const colorView = backend.createTextureView(color);
    const depthView = backend.createTextureView(depth);
    const targetView = backend.createTextureView(target);
    const input = backend.createBufferResource({
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    buffers.push(input);
    const readback = backend.createBufferResource({
      size: 256,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    buffers.push(readback);
    backend.device.queue.writeBuffer(input, 0, new Uint32Array([51, 0, 0, 0]));
    const group = await backend.createBindGroup({
      layout: groupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: input } },
        { binding: 1, resource: depthView },
        { binding: 2, resource: colorView },
      ],
    });
    const before = backend.frameSubmissionSerial;
    const encoder = backend.beginFrame();
    // Unit color avoids the implementation-dependent half-code tie from a0.5 UNORM clear;the multisampled depth remains independently0.25.
    const clear = encoder.beginRenderPass({
      colorAttachments: [
        { view: colorView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 1, g: 0, b: 0, a: 1 } },
      ],
      depthStencilAttachment: {
        view: depthView,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
        depthClearValue: 0.25,
      },
    });
    clear.end();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: targetView, loadOp: 'clear', storeOp: 'store' }],
    });
    pass.setPipeline(pipeline.pipeline!);
    pass.setBindGroup(0, group);
    pass.draw(3);
    pass.end();
    encoder.copyTextureToBuffer(
      { texture: target },
      { buffer: readback, bytesPerRow: 256 },
      { width: 1, height: 1 }
    );
    backend.endFrame();
    await readback.mapAsync(GPUMapMode.READ);
    const bytes = Array.from(new Uint8Array(readback.getMappedRange()).subarray(0, 4));
    readback.unmap();
    return { bytes, submits: backend.frameSubmissionSerial - before };
  } finally {
    if (backend.frameActive) {
      backend.abortFrame();
    }
    for (const buffer of buffers) {
      backend.releaseBufferResource(buffer);
    }
    for (const texture of textures) {
      backend.releaseTextureResource(texture);
    }
    if (pipeline !== undefined) {
      backend.pipelineCompiler.release(pipeline);
    }
    for (const module of modules) {
      backend.shaderCompiler.release(module);
    }
  }
}

/** Observe exact remaining native interface boundaries with real GPU work and final owner recovery.
 * @returns Native outcomes,one positive pixel proof,scope accounting and final resource counters.
 * @throws Unexpected setup/positive/native failures;the host decides each negative outcome against fixed expectations.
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
  const modules: ShaderModuleHandle[] = [];
  /** Observe actual scope entries while preserving native behavior. */
  device.pushErrorScope = function (filter: GPUErrorFilter): undefined {
    pushes++;
    push.call(device, filter);
  };
  /** Preserve synchronous pop invocation and asynchronous native completion. */
  device.popErrorScope = function (): Promise<GPUError | null> {
    pops++;
    return pop.call(device);
  };
  /** An uncaptured validation failure cannot satisfy any expected negative case. */
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  try {
    device.pushErrorScope('validation');
    outer = true;
    const info = backend.adapterInfo;
    const adapter = { vendor: info.vendor, architecture: info.architecture, description: info.description };
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const layout = await backend.pipelineLayouts.getOrCreate([empty, empty, empty, empty]);
    const vertex = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'interface.valid.vertex',
        stage: 'vertex',
        entryPoints: ['main'],
        code: '@vertex fn main()->@builtin(position) vec4f{return vec4f(0,0,0,1);}',
      }),
    });
    modules.push(vertex);
    const fragment = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'interface.valid.fragment',
        stage: 'fragment',
        entryPoints: ['main'],
        code: '@fragment fn main()->@location(0) vec4f{return vec4f(1);}',
      }),
    });
    modules.push(fragment);
    const cases: Outcome[] = [];
    cases.push(
      await _layout(backend, 'vertexStorageWrite', 63, [
        { binding: 0, visibility: 1, buffer: { type: 'storage', minBindingSize: 16 } },
      ])
    );
    cases.push(
      await _layout(backend, 'vertexTextureWrite', 64, [
        {
          binding: 0,
          visibility: 1,
          storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
        },
      ])
    );
    const positive = await _readOnlyMultisample(backend, empty);
    cases.push({
      key: 'readStorageAndMultisampled',
      index: 65,
      outcome: 'ready',
      stage: 'actual-draw-readback',
    });
    for (const fixture of originalInterfaceShaders) {
      cases.push(await _shader(backend, fixture, layout, vertex, fragment));
    }
    cases.push(
      await _layout(backend, 'duplicateBindings', 78, [
        { binding: 0, visibility: 2, sampler: {} },
        { binding: 0, visibility: 2, sampler: {} },
      ])
    );
    cases.push(await _zeroVisibility(backend, empty, fragment));
    cases.push(
      await _layout(backend, 'bindingOverflow', 82, [{ binding: 4294967296, visibility: 2, sampler: {} }])
    );
    cases.push(await _layout(backend, 'invalidVisibility', 85, [{ binding: 0, visibility: 8, sampler: {} }]));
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
      cases,
      positive,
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

/** Report actual Worker completion or its original error without retries or legacy renderer fallbacks. */
scope.onmessage = async () => {
  try {
    scope.postMessage({ type: 'result', result: await _run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
