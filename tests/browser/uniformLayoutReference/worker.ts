/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import {
  createUniformLayoutReference,
  validateUniformLayoutReference,
} from '../../../src/render/gpu/uniforms/createUniformLayoutReference.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';

interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/**
 * @param values Four diagonal components.
 * @returns Column-major matrix values for the original uniform shapes.
 */
function matrix(values: readonly number[]): number[] {
  return [values[0]!, 0, 0, 0, 0, values[1]!, 0, 0, 0, 0, values[2]!, 0, 0, 0, 0, values[3]!];
}

/**
 * @returns Real GPU outputs from independently declared WGSL frame/pass/draw structures and product references.
 */
async function run(): Promise<unknown> {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(8, 8),
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  /** Preserve unexpected validation; scoped setup validation is also checked below. */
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
    const frame = new UniformPacker({
      members: [
        { name: 'MZ_view', type: 'mat4x4<f32>' },
        { name: 'MZ_ellipsoidInverseRadii', type: 'vec3<f32>' },
      ],
    });
    const pass = new UniformPacker({
      members: [
        { name: 'MZ_projection', type: 'mat4x4<f32>' },
        { name: 'MZ_viewport', type: 'vec4<f32>' },
        { name: 'MZ_frustumPlanes', type: 'vec4<f32>' },
        { name: 'MZ_orthographicIn3D', type: 'f32' },
      ],
    });
    const draw = new UniformPacker({
      members: [
        { name: 'MZ_modelView', type: 'mat4x4<f32>' },
        { name: 'MZ_inverseModelView', type: 'mat4x4<f32>' },
      ],
    });
    const references = await Promise.all([
      createUniformLayoutReference(frame),
      createUniformLayoutReference(pass),
      createUniformLayoutReference(draw),
    ]);
    const clonedReferences = await Promise.all(
      references.map((reference, index) =>
        validateUniformLayoutReference(structuredClone(reference), [frame, pass, draw][index]!)
      )
    );
    const pageSets = references.map((reference, index) =>
      backend.createUniformPageSet({
        blockSize: reference.blockSize,
        pageSlots: 1,
        label: `reference block ${index}`,
      })
    );
    const slots = pageSets.map((pages) => pages.allocate());
    const data = [
      frame.pack({ MZ_view: matrix([1, 2, 3, 4]), MZ_ellipsoidInverseRadii: [5, 6, 7] }),
      pass.pack({
        MZ_projection: matrix([8, 9, 10, 11]),
        MZ_viewport: [12, 13, 14, 15],
        MZ_frustumPlanes: [16, 17, 18, 19],
        MZ_orthographicIn3D: 20,
      }),
      draw.pack({ MZ_modelView: matrix([21, 22, 23, 24]), MZ_inverseModelView: matrix([25, 26, 27, 28]) }),
    ];
    const output = backend.createBufferResource({
      size: 48,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    readback = device.createBuffer({ size: 48, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const groupLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        ...references.map((reference, binding) => ({
          binding,
          visibility: 4,
          buffer: { type: 'uniform' as const, minBindingSize: reference.blockSize },
        })),
        { binding: 3, visibility: 4, buffer: { type: 'storage', minBindingSize: 48 } },
      ],
    });
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const pipelineLayout = await backend.pipelineLayouts.getOrCreate([groupLayout, empty, empty, empty]);
    const source = await createShaderSource({
      id: 'uniform reference ABI',
      stage: 'compute',
      entryPoints: ['main'],
      code: `
struct Frame { view:mat4x4f, radii:vec3f }
struct Pass { projection:mat4x4f, viewport:vec4f, planes:vec4f, orthographic:f32 }
struct Draw { modelView:mat4x4f, inverseModelView:mat4x4f }
@group(0) @binding(0) var<uniform> frame:Frame;
@group(0) @binding(1) var<uniform> passData:Pass;
@group(0) @binding(2) var<uniform> draw:Draw;
@group(0) @binding(3) var<storage,read_write> result:array<f32,12>;
@compute @workgroup_size(1) fn main() {
result=array<f32,12>(frame.view[0][0],frame.view[3][3],frame.radii.x,frame.radii.z,passData.projection[1][1],passData.viewport.x,passData.planes.y,passData.orthographic,draw.modelView[0][0],draw.modelView[3][3],draw.inverseModelView[0][0],draw.inverseModelView[3][3]); }`,
    });
    const module = await backend.shaderCompiler.acquireModule({ source });
    const pipeline = await backend.pipelineCompiler.acquireCompute({
      layout: pipelineLayout,
      compute: { module, entryPoint: 'main' },
    });
    const group = await backend.bindGroups.getOrCreate({
      layout: groupLayout,
      bindings: [
        ...slots.map((slot, binding) => ({
          binding,
          resource: backend.resources.get(slot.buffer)!,
          staticSize: references[binding]!.blockSize,
        })),
        { binding: 3, resource: backend.resources.get(output)!, staticSize: 48 },
      ],
    });
    const encoder = backend.beginFrame();
    for (let i = 0; i < pageSets.length; i++) {
      pageSets[i]!.write(slots[i]!, data[i]!);
      pageSets[i]!.markUsed(slots[i]!);
    }
    const compute = encoder.beginComputePass();
    compute.setPipeline(pipeline.pipeline!);
    compute.setBindGroup(0, group.bindGroup!);
    compute.dispatchWorkgroups(1);
    compute.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 48);
    backend.endFrame();
    await readback.mapAsync(GPUMapMode.READ);
    const actual = Array.from(new Float32Array(readback.getMappedRange()));
    readback.unmap();
    backend.bindGroups.release(group);
    for (const pages of pageSets) {
      backend.releaseUniformPageSet(pages);
    }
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
      references,
      clonedReferences,
      actual,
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

/** Return the actual native result or the concrete setup/execution failure. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
