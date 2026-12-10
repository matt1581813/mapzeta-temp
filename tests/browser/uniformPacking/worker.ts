/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/** Independent WGSL struct declarations consume the actual product layout/packing through real uniform pages and bindings. */
async function run(): Promise<unknown> {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(8, 8),
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  /** Preserve unexpected native validation independently of scoped failures. */
  device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
  });
  device.pushErrorScope('validation');
  let scopeActive = true;
  let readback: GPUBuffer | undefined;
  try {
    const info = backend.adapterInfo;
    const adapter = {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    };
    const packer = new UniformPacker({
      members: [
        { name: 'head', type: 'f32' },
        { name: 'matrix2', type: 'mat2x2<f32>' },
        { name: 'tail', type: 'f32' },
        { name: 'position', type: 'vec3<f32>' },
        { name: 'factor', type: 'f32' },
        { name: 'matrix3', type: 'mat3x3<f32>' },
        { name: 'unsigned', type: 'vec4<u32>' },
        { name: 'signed', type: 'vec2<i32>' },
        { name: 'flag', type: 'bool' },
        { name: 'scalars', type: { kind: 'array', elementType: 'f32', length: 2 } },
        {
          name: 'items',
          type: {
            kind: 'array',
            elementType: { kind: 'struct', members: [{ name: 'value', type: 'f32' }] },
            length: 2,
          },
        },
      ],
    });
    const values = {
      head: 1.5,
      matrix2: new Float64Array([1, 2, 3, 4]),
      tail: 6,
      position: [7, 8, 9],
      factor: 10,
      matrix3: new Float64Array([11, 12, 13, 14, 15, 16, 17, 18, 19]),
      unsigned: new Uint32Array([0, 1, 0xffffffff, 0x80000000]),
      signed: new Int32Array([-2147483648, 2147483647]),
      flag: true,
      scalars: [20, 21],
      items: [{ value: 22 }, { value: 23 }],
    };
    const writer = packer.createIncrementalWriter();
    const prepared = packer.createPreparedWriter(values);
    const initialBytes = writer.update(values);
    const sameInitialBytes = prepared.bytes.every((byte, index) => byte === initialBytes[index]);
    const layout = packer.getLayout();
    const pages = backend.createUniformPageSet({
      blockSize: layout.blockSize,
      pageSlots: 1,
      label: 'packed ABI',
    });
    const slot = pages.allocate();
    const output = backend.createBufferResource({
      size: 96,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    readback = device.createBuffer({ size: 96, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const groupLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: 4, buffer: { type: 'uniform', minBindingSize: layout.blockSize } },
        { binding: 1, visibility: 4, buffer: { type: 'storage', minBindingSize: 96 } },
      ],
    });
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const pipelineLayout = await backend.pipelineLayouts.getOrCreate([groupLayout, empty, empty, empty]);
    const source = await createShaderSource({
      id: 'uniform ABI',
      stage: 'compute',
      entryPoints: ['main'],
      code: `struct Scalar16 { @size(16) value:f32 }
struct Input { head:f32, matrix2:mat2x2f, tail:f32, position:vec3f, factor:f32, matrix3:mat3x3f, unsigned:vec4u, signed:vec2i, flag:u32, @align(16) scalars:array<Scalar16,2>, @align(16) items:array<Scalar16,2> }
@group(0) @binding(0) var<uniform> input:Input;
@group(0) @binding(1) var<storage,read_write> result:array<u32,24>;
@compute @workgroup_size(1) fn main(){
let floats=array<f32,17>(input.head,input.matrix2[0][0],input.matrix2[0][1],input.matrix2[1][0],input.matrix2[1][1],input.tail,input.position.x,input.position.y,input.position.z,input.factor,input.matrix3[0][0],input.matrix3[1][1],input.matrix3[2][2],input.scalars[0].value,input.scalars[1].value,input.items[0].value,input.items[1].value);
for(var i=0u;i<17u;i++){result[i]=bitcast<u32>(floats[i]);}
for(var i=0u;i<4u;i++){result[17u+i]=input.unsigned[i];} result[21]=bitcast<u32>(input.signed.x);result[22]=bitcast<u32>(input.signed.y);result[23]=input.flag;}`,
    });
    const module = await backend.shaderCompiler.acquireModule({ source });
    const pipeline = await backend.pipelineCompiler.acquireCompute({
      layout: pipelineLayout,
      compute: { module, entryPoint: 'main' },
    });
    const group = await backend.bindGroups.getOrCreate({
      layout: groupLayout,
      bindings: [
        { binding: 0, resource: backend.resources.get(slot.buffer)!, staticSize: layout.blockSize },
        { binding: 1, resource: backend.resources.get(output)!, staticSize: 96 },
      ],
    });
    const results: { floats: number[]; unsigned: number[]; signed: number[]; flag: number }[] = [];
    const stableBytes = prepared.bytes;
    for (let frame = 0; frame < 2; frame++) {
      if (frame === 1) {
        for (let i = 0; i < 9; i++) {
          values.matrix3[i] = 31 + i;
        }
        values.flag = false;
      }
      const encoder = backend.beginFrame();
      pages.write(slot, prepared.write());
      pages.markUsed(slot);
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline.pipeline!);
      pass.setBindGroup(0, group.bindGroup!);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, 96);
      backend.endFrame();
      await readback.mapAsync(GPUMapMode.READ);
      const bytes = readback.getMappedRange();
      results.push({
        floats: Array.from(new Float32Array(bytes, 0, 17)),
        unsigned: Array.from(new Uint32Array(bytes, 68, 4)),
        signed: Array.from(new Int32Array(bytes, 84, 2)),
        flag: new Uint32Array(bytes, 92, 1)[0]!,
      });
      readback.unmap();
    }
    backend.bindGroups.release(group);
    backend.releaseUniformPageSet(pages);
    backend.releaseBufferResource(output);
    backend.pipelineCompiler.release(pipeline);
    backend.shaderCompiler.release(module);
    const validation = await device.popErrorScope();
    scopeActive = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter,
      blockSize: layout.blockSize,
      offsets: layout.members.map((member) => member.offset),
      sameInitialBytes,
      stablePreparedBytes: prepared.bytes === stableBytes,
      results,
      remaining: {
        buffers: backend.bufferCount,
        resources: backend.resources.resourceCount,
        bindings: backend.bindGroups.getStats().size,
      },
      errors,
    };
  } finally {
    if (backend.frameActive) {
      backend.abortFrame();
    }
    readback?.destroy();
    if (scopeActive) {
      const error = await device.popErrorScope();
      if (error !== null) {
        errors.push(error.message);
      }
    }
    backend.destroy();
  }
}
/** Report native numeric evidence or the actual failure. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
