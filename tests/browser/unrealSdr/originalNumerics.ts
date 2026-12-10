/// <reference types="@webgpu/types" />
import library from '../../../src/render/features/postProcess/hdr/unreal/shaders/unrealSdr.wgsl';
import {
  UnrealSdrSettings,
  unrealSdrParameterNames,
} from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrSettings.js';
import { referenceConfiguration } from '../../fixtures/unrealSdr/referenceConfiguration.js';
import type { OriginalUnrealOptions } from '../../fixtures/unrealSdr/referenceConfiguration.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';

/** Frozen independent original-HLSL results and its original391+1 test inputs. */
export interface UnrealReference {
  readonly records: readonly { readonly color: readonly number[]; readonly mode: number }[];
  readonly expected: readonly number[];
  readonly lut: readonly number[];
  readonly config: {
    readonly settings: readonly OriginalUnrealOptions[];
    readonly absoluteTolerance: number;
    readonly relativeTolerance: number;
  };
}

/** Execute the retained original33160case numerical body on the actual production WGSL and parameter derivation.
 * @param backend Sole native test Scene owner; allocations and submit use its real frame transaction.
 * @param reference Frozen independent HLSL values, original settings and unchanged tolerances.
 * @returns Actual maximum errors, finite failures and source submission count; no image or expected math is substituted.
 * @throws Actual compilation, GPU, mapping or buffer-owner error.
 */
export async function originalNumerics(backend: WebGPUBackend, reference: UnrealReference) {
  const device = backend.device;
  const buffers: GPUBuffer[] = [];
  const expected = [...reference.expected, ...reference.lut];
  const count = expected.length / 4;
  try {
    const code =
      library +
      `
struct TestInput {color:vec4f,control:vec4f,unused:vec4f};
@group(0) @binding(0) var<storage,read> inputs:array<TestInput>;
@group(0) @binding(1) var<storage,read> settings:array<UnrealSdrParameters>;
@group(0) @binding(2) var<storage,read_write> outputs:array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if(id.x>=arrayLength(&outputs)){return;}
 var color:vec3f;var mode=0u;
 if(id.x<${reference.records.length}u){let p=inputs[id.x];color=p.color.rgb;mode=u32(p.control.x);}
 else {let n=id.x-${reference.records.length}u;let uvw=vec3f(f32(n%32u),f32((n/32u)%32u),f32(n/1024u))/31.0;color=ueLogToLin(uvw)-ueLogToLin(vec3f(0));}
 outputs[id.x]=vec4f(ueCombineSdr(color,settings[mode]),1);
}`;
    const module = device.createShaderModule({ code });
    const compilation = await module.getCompilationInfo();
    if (compilation.messages.length) {
      throw new Error(
        JSON.stringify(
          compilation.messages.map((message) => ({
            type: message.type,
            message: message.message,
            line: message.lineNum,
          }))
        )
      );
    }
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const packed = new Float32Array(reference.records.length * 12);
    for (let index = 0; index < reference.records.length; index++) {
      const row = reference.records[index]!;
      packed.set([...row.color, 1, row.mode, 0, 0, 0, 0, 0, 0, 0], index * 12);
    }
    const settings = new UnrealSdrSettings();
    const parameters = new Float32Array(reference.config.settings.length * 27 * 4);
    for (let index = 0; index < reference.config.settings.length; index++) {
      settings.update(referenceConfiguration(reference.config.settings[index]!));
      for (let field = 0; field < 27; field++) {
        parameters.set(
          settings.snapshot.parameters[unrealSdrParameterNames[field]!],
          (index * 27 + field) * 4
        );
      }
    }
    for (const data of [packed, parameters]) {
      const buffer = backend.createBufferResource({
        size: data.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      buffers.push(buffer);
      device.queue.writeBuffer(buffer, 0, data);
    }
    const output = backend.createBufferResource({
      size: expected.length * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readback = backend.createBufferResource({
      size: expected.length * 4,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    buffers.push(output, readback);
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: buffers[0]! } },
        { binding: 1, resource: { buffer: buffers[1]! } },
        { binding: 2, resource: { buffer: output } },
      ],
    });
    const serial = backend.frameSubmissionSerial;
    const encoder = backend.beginFrame();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(count / 64));
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, expected.length * 4);
    backend.endFrame();
    await readback.mapAsync(GPUMapMode.READ);
    let maxAbsoluteError = 0;
    let maxNormalizedError = 0;
    const failures: {
      sample: number;
      channel: number;
      actual: number;
      expected: number;
      delta: number;
      bound: number;
    }[] = [];
    try {
      const actual = new Float32Array(readback.getMappedRange());
      for (let index = 0; index < actual.length; index++) {
        const value = actual[index]!;
        const target = expected[index]!;
        const delta = Math.abs(value - target);
        const bound =
          reference.config.absoluteTolerance + reference.config.relativeTolerance * Math.abs(target);
        maxAbsoluteError = Math.max(maxAbsoluteError, delta);
        maxNormalizedError = Math.max(maxNormalizedError, delta / bound);
        if ((!Number.isFinite(value) || delta > bound) && failures.length < 12) {
          failures.push({
            sample: Math.floor(index / 4),
            channel: index % 4,
            actual: value,
            expected: target,
            delta,
            bound,
          });
        }
      }
    } finally {
      readback.unmap();
    }
    return {
      count,
      lutNodes: 32768,
      settings: reference.config.settings.length,
      absoluteTolerance: reference.config.absoluteTolerance,
      relativeTolerance: reference.config.relativeTolerance,
      maxAbsoluteError,
      maxNormalizedError,
      failures,
      serialDelta: backend.frameSubmissionSerial - serial,
    };
  } finally {
    if (backend.frameActive) {
      backend.abortFrame();
    }
    for (const buffer of buffers) {
      backend.releaseBufferResource(buffer);
    }
  }
}

export { originalLookup } from '../../fixtures/unrealSdr/originalLookup.js';
