import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { NaniteDrawSample } from '../../../shared/protocol/SceneProtocol.js';
import code from './shaders/nativeDrawStatistics.wgsl';

export interface DrawCounterBinding {
  group?: GPUBindGroup;
  opaque?: GPUBuffer;
  glass?: GPUBuffer;
}

/** An inspect request arms a single subsequent submitted frame. Readback never holds up drawing. */
export class NaniteDrawStatistics {
  sample: NaniteDrawSample | undefined;
  requested = false;
  private _recorded = false;
  private _reading: Promise<void> | undefined;
  private _error: unknown;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _pipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _totals: GPUBuffer,
    private readonly _read: GPUBuffer,
    private readonly _strides: GPUBuffer[]
  ) {}

  static async create(backend: WebGPUBackend): Promise<NaniteDrawStatistics> {
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const layout = await backend.bindGroupLayouts.getOrCreate({
      entries: Array.from({ length: 8 }, (_, binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: binding === 7 ? 'uniform' : binding === 6 ? 'storage' : 'read-only-storage' },
      })),
    });
    const pl = await backend.pipelineLayouts.getOrCreate([layout, empty, empty, empty]);
    const module = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'native.drawStatistics',
        stage: 'compute',
        entryPoints: ['countDrawn'],
        code,
      }),
    });
    let program: PipelineHandle<GPUComputePipeline> | undefined;
    const owned: GPUBuffer[] = [];
    function buffer(size: number, usage: GPUBufferUsageFlags, label: string) {
      const value = backend.createBufferResource({ size, usage, label });
      owned.push(value);
      return value;
    }
    try {
      program = await backend.pipelineCompiler.acquireCompute({
        layout: pl,
        compute: { module, entryPoint: 'countDrawn' },
      });
      const totals = buffer(
        64,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
        'Nanite draw totals'
      );
      const read = buffer(64, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST, 'Nanite sampled totals');
      const strides = [15, 30].map((n) => {
        const gpu = buffer(
          16,
          GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          'Nanite statistics bin stride'
        );
        backend.device.queue.writeBuffer(gpu, 0, new Uint32Array([n]));
        return gpu;
      });
      return new NaniteDrawStatistics(backend, program, totals, read, strides);
    } catch (error) {
      for (const b of owned) {
        backend.releaseBufferResource(b);
      }
      if (program) {
        backend.pipelineCompiler.release(program);
      }
      throw error;
    } finally {
      backend.shaderCompiler.release(module);
    }
  }
  request(): void {
    if (this._error) {
      throw this._error;
    }
    if (!this._reading) {
      this.requested = true;
    }
  }
  begin(encoder: GPUCommandEncoder): GPUComputePassEncoder {
    encoder.clearBuffer(this._totals);
    const pass = encoder.beginComputePass({ label: 'Sample Nanite indirect draw totals' });
    pass.setPipeline(this._pipeline.pipeline!);
    return pass;
  }
  count(
    pass: GPUComputePassEncoder,
    binding: DrawCounterBinding,
    bins: GPUBuffer,
    raw: GPUBuffer,
    refs: GPUBuffer,
    opaque: GPUBuffer,
    opaqueRefs: GPUBuffer,
    glass: GPUBuffer,
    stride: number,
    binCount: number
  ): void {
    if (!binding.group || binding.opaque !== opaque || binding.glass !== glass) {
      const buffers = [
        bins,
        raw,
        refs,
        opaque,
        opaqueRefs,
        glass,
        this._totals,
        this._strides[stride === 15 ? 0 : 1]!,
      ];
      binding.group = this._backend.device.createBindGroup({
        layout: this._pipeline.pipeline!.getBindGroupLayout(0),
        entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      binding.opaque = opaque;
      binding.glass = glass;
    }
    pass.setBindGroup(0, binding.group);
    pass.dispatchWorkgroups(binCount);
  }
  finish(encoder: GPUCommandEncoder, pass: GPUComputePassEncoder): void {
    pass.end();
    encoder.copyBufferToBuffer(this._totals, 0, this._read, 0, 64);
    this._recorded = true;
  }
  settle(submitted: boolean): void {
    if (!this._recorded) {
      return;
    }
    this._recorded = false;
    if (!submitted) {
      return;
    }
    this.requested = false;
    const frameSerial = this._backend.frameSubmissionSerial;
    this._reading = this._read
      .mapAsync(GPUMapMode.READ)
      .then(() => {
        const words = new Uint32Array(this._read.getMappedRange());
        const n = (i: number) => words[2 * i]! + words[2 * i + 1]! * 4294967296;
        this.sample = {
          frameSerial,
          opaqueCandidateClusters: n(0),
          opaqueCandidateTriangles: n(1),
          opaqueDrawnClusters: n(2),
          opaqueDrawnTriangles: n(3),
          glassCandidateClusters: n(4),
          glassCandidateTriangles: n(5),
          glassDrawnClusters: n(6),
          glassDrawnTriangles: n(7),
        };
        this._read.unmap();
      })
      .catch((error: unknown) => {
        this._error = error;
      })
      .finally(() => {
        this._reading = undefined;
      });
  }
  async destroy(): Promise<void> {
    await this._reading;
    for (const b of [this._totals, this._read, ...this._strides]) {
      this._backend.releaseBufferResource(b);
    }
    this._backend.pipelineCompiler.release(this._pipeline);
  }
}
