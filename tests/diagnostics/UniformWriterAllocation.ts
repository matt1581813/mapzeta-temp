import assert from 'node:assert/strict';
import { UniformPacker } from '../../src/render/gpu/uniforms/UniformPacker.js';
import type { PreparedUniformWriter } from '../../src/render/gpu/uniforms/createPreparedUniformWriter.js';
import { TemporalRigidState } from '../../src/render/features/temporalReconstruction/TemporalSurfaceState.js';
import { DrawBindingCompiler } from '../../src/render/gpu/shaders/DrawBindingCompiler.js';
import type {
  DrawBindingBackend,
  PreparedDrawBindings,
} from '../../src/render/gpu/shaders/DrawBindingCompiler.js';
import { UniformPageSet } from '../../src/render/gpu/UniformPageSet.js';
import type { UniformPageSlot } from '../../src/render/gpu/UniformPageSet.js';
import { BindGroupCache } from '../../src/render/gpu/shaders/BindGroupCache.js';
import { BindGroupLayoutCache } from '../../src/render/gpu/shaders/BindGroupLayoutCache.js';
import { GpuResourceRegistry } from '../../src/render/gpu/GpuResourceRegistry.js';

/** Independent CPU-only allocation isolation;uses the production packer and actual temporal value storage,not a renderer/FPS surrogate. */
export class UniformWriterAllocation {
  private readonly _packer = new UniformPacker({
    members: [
      { name: 'previousLinearViewProjection', type: 'mat4x4<f32>' },
      { name: 'previousRelativeViewProjection', type: 'mat4x4<f32>' },
      { name: 'previousAnchorHigh', type: 'vec4<f32>' },
      { name: 'previousAnchorLow', type: 'vec4<f32>' },
      { name: 'previousCameraHigh', type: 'vec4<f32>' },
      { name: 'previousCameraLow', type: 'vec4<f32>' },
      { name: 'parameters', type: 'vec4<f32>' },
    ],
  });
  private readonly _records: { state: TemporalRigidState; writer: PreparedUniformWriter }[] = [];
  private readonly _bindings: PreparedDrawBindings[] = [];
  private _pages: UniformPageSet | undefined;
  private _compiler: DrawBindingCompiler | undefined;
  private readonly _slots: UniformPageSlot[] = [];
  private _native: NativeBoundary | undefined;
  /**
   * @param count Fixed admitted diagnostic participant count;the runner owns configuration.
   * @throws Actual production preparation errors;all storage is allocated before sampling.
   */
  constructor(count: number) {
    for (let i = 0; i < count; i++) {
      const state = new TemporalRigidState();
      const values = state.values;
      for (let j = 0; j < 16; j++) {
        values.previousLinearViewProjection[j] = (i + j + 0.25) / 17;
        values.previousRelativeViewProjection[j] = (i - j + 0.125) / 19;
      }
      this._records.push({ state, writer: this._packer.createPreparedWriter(values) });
    }
  }
  /** Include the real compiler/page transaction chain while doubling only opaque native GPU identities/uploads.
   * @returns {Promise<void>} Fixed native-independent bindings for the same actual temporal value containers.
   * @throws Actual compiler/Schema/page admission errors before sampling starts.
   */
  async prepareDrawBindings(): Promise<void> {
    const backend = new NativeBoundary();
    const empty = await backend.layouts.getOrCreate({ entries: [] });
    const layout = await backend.layouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 3,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 208 },
        },
      ],
    });
    this._native = backend;
    this._pages = new UniformPageSet({
      owner: backend,
      blockSize: 208,
      label: 'allocation isolation',
      pageSlots: 128,
    });
    this._compiler = await DrawBindingCompiler.create(backend, {
      groups: [
        { layout: empty, bindings: [] },
        { layout: empty, bindings: [] },
        { layout: empty, bindings: [] },
        { layout, bindings: [{ binding: 0, name: 'temporal', packer: this._packer }] },
      ],
    });
    for (const record of this._records) {
      const slot = this._pages.allocate();
      this._slots.push(slot);
      this._bindings.push(
        await this._compiler.prepare({
          uniforms: { temporal: { pages: this._pages, slot, values: record.state.values } },
        })
      );
    }
  }
  /** Write changed numeric sources repeatedly through the actual prepared production operation.
   * @param frames Fixed diagnostic loop count,unrelated to real renderer cadence.
   * @returns No value;private output bytes remain observable for verification after sampling stops.
   * @throws Actual writer errors;no mock packing or GPU implementation runs here.
   */
  run(frames: number): void {
    for (let frame = 0; frame < frames; frame++) {
      this._pages?.beginFrame();
      for (let i = 0; i < this._records.length; i++) {
        const record = this._records[i]!;
        const values = record.state.values;
        values.parameters[0] = (frame % 8) / 8192;
        values.previousLinearViewProjection[0] = (frame + i + 0.25) / 17;
        values.previousAnchorLow[0] = (frame + i + 0.5) / 65536;
        const binding = this._bindings[i];
        if (binding === undefined) {
          record.writer.write();
        } else {
          binding.writeUniforms();
        }
      }
      this._pages?.flush();
      this._pages?.endFrame(true);
    }
  }
  /**
   * @returns Number of actual final blocks checked against the independent checked public packing path.
   * @throws AssertionError if numeric output or padding changed.
   */
  verify(): number {
    for (let i = 0; i < this._records.length; i++) {
      const record = this._records[i]!;
      const expected = this._packer.pack(record.state.values);
      if (this._native === undefined) {
        assert.deepEqual(record.writer.bytes, expected);
      } else {
        const slot = this._slots[i]!;
        const uploaded = this._native.uploads.get(slot.buffer)!;
        assert.deepEqual(uploaded.subarray(slot.offset, slot.offset + expected.length), expected);
      }
    }
    return this._records.length;
  }
}

/** CPU isolation doubles only native opaque resources;actual production caches,registry,Schema,writer and pages run unchanged. */
class NativeBoundary implements DrawBindingBackend {
  readonly deviceGeneration = 1;
  readonly destroyed = false;
  readonly uploads = new Map<GPUBuffer, Uint8Array>();
  readonly resources = new GpuResourceRegistry(1, (reference) =>
    this.bindGroups.invalidateResource(reference)
  );
  readonly bindGroups = new BindGroupCache({ backend: this });
  readonly layouts = new BindGroupLayoutCache({ backend: this });
  readonly device = {
    limits: {
      minUniformBufferOffsetAlignment: 256,
      minStorageBufferOffsetAlignment: 256,
      maxUniformBufferBindingSize: 65536,
      maxBufferSize: 1048576,
    },
    queue: {
      /** Model only native immediate-copy storage;no temporary subview is allocated during the sampled workload. */ writeBuffer:
        (buffer: GPUBuffer, offset: number, data: Uint8Array, dataOffset: number, size: number): void => {
          const target = this.uploads.get(buffer)!;
          for (let i = 0; i < size; i++) {
            target[offset + i] = data[dataOffset + i]!;
          }
        },
    },
  };
  /**
   * @returns An opaque native layout identity.
   */
  createBindGroupLayout(): GPUBindGroupLayout {
    return {} as GPUBindGroupLayout;
  }
  /**
   * @returns An opaque native pipeline-layout identity.
   */
  createPipelineLayout(): GPUPipelineLayout {
    return {} as GPUPipelineLayout;
  }
  /**
   * @returns An opaque native bind-group identity.
   */
  createBindGroup(): GPUBindGroup {
    return {} as GPUBindGroup;
  }
  /**
   * @param size Admitted native capacity.
   * @returns Native identity registered through the real ownership registry.
   */
  createUniformBuffer(size: number): GPUBuffer {
    const buffer = { size } as GPUBuffer;
    this.uploads.set(buffer, new Uint8Array(size));
    this.resources.registerBuffer(buffer, size, 64 | 8);
    return buffer;
  }
  /**
   * @param buffer Actual fake-native allocation owned by this test boundary.
   */
  releaseUniformBuffer(buffer: GPUBuffer): void {
    this.resources.retireResource(buffer);
    this.uploads.delete(buffer);
  }
  /**
   * @returns Opaque native identity;combined-binding compiler owns actual descriptors.
   */
  createUniformBindGroup(): GPUBindGroup {
    return {} as GPUBindGroup;
  }
}
