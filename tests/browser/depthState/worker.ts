/// <reference types="@webgpu/types" />
import { Matrix4, OrthographicFrustum, PerspectiveFrustum, PerspectiveOffCenterFrustum } from '@cesium/core';
import { ViewDepthState } from '../../../src/render/scene/ViewDepthState.js';
import type { ViewDepthSnapshot } from '../../../src/render/scene/ViewDepthState.js';

interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/** Test-only WGSL consumes production matrices; it is not shipped as an engine feature or a visual stand-in. */
const code = `
struct Input { projection: mat4x4<f32>, inverseProjection: mat4x4<f32>, point: vec4<f32> };
struct Output { clip: vec4<f32>, reconstructed: vec4<f32> };
@group(0) @binding(0) var<storage, read> inputs: array<Input>;
@group(0) @binding(1) var<storage, read_write> outputs: array<Output>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= arrayLength(&inputs)) { return; }
  let input = inputs[id.x];
  let clip = input.projection * input.point;
  let ndc = clip.xyz / clip.w;
  let position = input.inverseProjection * vec4<f32>(ndc, 1.0);
  outputs[id.x].clip = vec4<f32>(ndc, clip.w);
  outputs[id.x].reconstructed = vec4<f32>(position.xyz / position.w, 1.0);
}`;

/** Run one bounded GPU numerical batch with the real production depth math and native readback completion. */
async function run(): Promise<unknown> {
  const adapter = await navigator.gpu.requestAdapter();
  if (adapter === null) {
    throw new Error('No WebGPU adapter for depth acceptance');
  }
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  /** Record actual uncaptured GPU errors from this hardware fixture. */
  device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
  });
  device.pushErrorScope('validation');
  const viewport = { x: 0, y: 0, width: 800, height: 400 };
  const state = new ViewDepthState();
  const perspective = state.prepare({
    frustum: new PerspectiveFrustum({ fov: 1, aspectRatio: 2, near: 1, far: 1e9 }),
    viewMatrix: Matrix4.IDENTITY,
    viewport,
  });
  const asymmetric = state.prepare({
    frustum: new PerspectiveOffCenterFrustum({ left: -2, right: 3, bottom: -1, top: 4, near: 1, far: 1e9 }),
    viewMatrix: Matrix4.IDENTITY,
    viewport,
  });
  const orthographic = state.prepare({
    frustum: new OrthographicFrustum({ width: 10, aspectRatio: 2, near: 1, far: 1001 }),
    viewMatrix: Matrix4.IDENTITY,
    viewport,
  });
  const cases: {
    snapshot: ViewDepthSnapshot;
    point: readonly [number, number, number, number];
    expectedDepth: number;
    tolerance: number;
  }[] = [];
  for (const [distance, tolerance] of [
    [100, 0.001],
    [1000, 0.005],
    [100000, 0.05],
    [2000000, 1],
  ] as const) {
    cases.push({
      snapshot: perspective,
      point: [0, 0, -distance, 1],
      expectedDepth: 1 / distance,
      tolerance,
    });
  }
  cases.push({ snapshot: asymmetric, point: [13, -7, -100, 1], expectedDepth: 0.01, tolerance: 0.001 });
  for (const distance of [1, 100, 501, 1001]) {
    cases.push({
      snapshot: orthographic,
      point: [0, 0, -distance, 1],
      expectedDepth: (1001 - distance) / 1000,
      tolerance: 0.001,
    });
  }
  const input = new Float32Array(cases.length * 36);
  for (let i = 0; i < cases.length; i++) {
    const item = cases[i]!;
    // Explicit numeric transport also respects core 0.1.0's number[]-only pack declaration.
    for (let j = 0; j < 16; j++) {
      input[i * 36 + j] = item.snapshot.projection[j]!;
      input[i * 36 + 16 + j] = item.snapshot.inverseProjection[j]!;
    }
    input.set(item.point, i * 36 + 32);
  }
  const storage = device.createBuffer({
    size: input.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const output = device.createBuffer({
    size: cases.length * 32,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: cases.length * 32,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    device.queue.writeBuffer(storage, 0, input);
    const module = device.createShaderModule({ code });
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: storage } },
        { binding: 1, resource: { buffer: output } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(cases.length);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, cases.length * 32);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const floats = new Float32Array(readback.getMappedRange());
    const results = cases.map((item, i) => ({
      point: item.point,
      expectedDepth: item.expectedDepth,
      tolerance: item.tolerance,
      depth: floats[i * 8 + 2],
      reconstructed: [floats[i * 8 + 4], floats[i * 8 + 5], floats[i * 8 + 6]],
    }));
    readback.unmap();
    const validation = await device.popErrorScope();
    if (validation !== null) {
      errors.push(validation.message);
    }
    return { cases: results, errors };
  } finally {
    storage.destroy();
    output.destroy();
    readback.destroy();
    device.destroy();
  }
}

/** One test invocation; asynchronous failure is sent to the host instead of leaving an unresolved worker. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
