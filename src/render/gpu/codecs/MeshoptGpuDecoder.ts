import type { WebGPUBackend } from '../WebGPUBackend.js';
import type { ManagedBufferBacking } from '../buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../shaders/BindGroupLayoutCache.js';
import type { ShaderModuleHandle } from '../shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../shaders/PipelineHandle.js';
import { createShaderSource } from '../shaders/ShaderSource.js';
import { scenePassDefinitions } from '../../pipeline/scenePassDefinitions.js';
import code from './shaders/meshoptDecode.wgsl';

export const maximumMeshoptGpuBytes = 8 * 1024 * 1024;
export const maximumMeshoptGpuChunks = 2048;

/** One independently compressed native/position/index block. */
export interface MeshoptGpuInput {
  readonly source: Uint8Array<ArrayBuffer>;
  readonly mode: 'vertex' | 'indexSequence';
  readonly stride: 4 | 12;
  readonly byteLength: number;
  readonly paddedByteLength?: number;
}
export interface DecodedMeshoptGpuBlock {
  readonly buffer: GPUBuffer;
  readonly byteLength: number;
  /** The installer releases this finite source after recording its own accepted work. */
  release(): void;
}
export interface DecodedMeshoptGpuBatch {
  readonly buffer: GPUBuffer;
  /** One storage binding range per input block. Offsets satisfy this device's binding alignment. */
  readonly ranges: readonly { readonly offset: number; readonly size: number }[];
  /** Release the common decoded backing after all consumers have submitted their work. */
  release(): void;
}
interface DecodeSizes {
  readonly decodedBytes: number;
  readonly encodedBytes: number;
  readonly rawBytes: number;
}

/** Resource-stage GPU codec on the sole Scene device. Only the decoder status is read back. */
export class MeshoptGpuDecoder {
  private _destroyed = false;
  private _closing: Promise<void> | undefined;
  private readonly _jobs = new Set<Promise<DecodedMeshoptGpuBlock>>();
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _layout: BindGroupLayoutRecord,
    private readonly _module: ShaderModuleHandle,
    private readonly _pipeline: PipelineHandle<GPUComputePipeline>
  ) {}

  static async create(backend: WebGPUBackend): Promise<MeshoptGpuDecoder> {
    if (backend.buffers === undefined) {
      throw new Error('GPU meshopt requires the existing buffer manager.');
    }
    let module: ShaderModuleHandle | undefined;
    try {
      const layout = await backend.bindGroupLayouts.getOrCreate({
        entries: [0, 1, 2, 3].map((binding) => ({
          binding,
          visibility: 4,
          buffer: { type: binding < 2 ? 'read-only-storage' : 'storage' },
        })),
      });
      const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
      const pipelineLayout = await backend.pipelineLayouts.getOrCreate([layout, empty, empty, empty]);
      module = await backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: 'meshopt.gpuDecode',
          stage: 'compute',
          entryPoints: ['decode'],
          code,
        }),
      });
      const pipeline = await backend.pipelineCompiler.acquireCompute({
        layout: pipelineLayout,
        compute: { module, entryPoint: 'decode' },
      });
      return new MeshoptGpuDecoder(backend, layout, module, pipeline);
    } catch (error) {
      if (module !== undefined) {
        backend.shaderCompiler.release(module);
      }
      throw error;
    }
  }

  /** The loading owner bounds concurrency before fetching bodies; this method creates no queue or frame-time work. */
  decode(input: MeshoptGpuInput, signal?: AbortSignal): Promise<DecodedMeshoptGpuBlock> {
    return this.decodeChunks([input], signal);
  }

  /** Consecutive independent chunks share one upload/submit/status map; only the final chunk may contain padding. */
  decodeChunks(inputs: readonly MeshoptGpuInput[], signal?: AbortSignal): Promise<DecodedMeshoptGpuBlock> {
    if (this._destroyed) {
      throw new Error('GPU meshopt decoder is closed.');
    }
    return this._startDecode(inputs, this._measureBlock(inputs), signal);
  }

  /** Decode independent blocks into aligned ranges with one submission and one per-chunk status readback. */
  async decodeBlocks(
    blocks: readonly (readonly MeshoptGpuInput[])[],
    signal?: AbortSignal
  ): Promise<DecodedMeshoptGpuBatch> {
    if (this._destroyed) {
      throw new Error('GPU meshopt decoder is closed.');
    }
    const alignment = this._backend.device.limits.minStorageBufferOffsetAlignment;
    const inputs: MeshoptGpuInput[] = [];
    const ranges: { offset: number; size: number }[] = [];
    const offsets: number[] = [];
    let encodedBytes = 0;
    let decodedBytes = 0;
    let rawBytes = 0;
    for (const block of blocks) {
      const size = this._measureBlock(block);
      const offset = Math.ceil(decodedBytes / alignment) * alignment;
      ranges.push({ offset, size: size.decodedBytes });
      decodedBytes = offset + size.decodedBytes;
      encodedBytes += size.encodedBytes;
      rawBytes += size.rawBytes;
      let cursor = offset;
      for (const input of block) {
        inputs.push(input);
        offsets.push(cursor);
        cursor += input.paddedByteLength ?? input.byteLength;
      }
    }
    const decoded = await this._startDecode(
      inputs,
      { decodedBytes, encodedBytes, rawBytes },
      signal,
      offsets
    );
    return { buffer: decoded.buffer, ranges, release: decoded.release };
  }

  private _measureBlock(inputs: readonly MeshoptGpuInput[]): DecodeSizes {
    if (inputs.length < 1 || inputs.length > maximumMeshoptGpuChunks) {
      throw new RangeError('Invalid GPU meshopt chunk count.');
    }
    let decodedBytes = 0;
    let encodedBytes = 0;
    let rawBytes = 0;
    for (let index = 0; index < inputs.length; index++) {
      const input = inputs[index]!;
      const padded = input.paddedByteLength ?? input.byteLength;
      if (
        !Number.isSafeInteger(input.byteLength) ||
        input.byteLength < 1 ||
        input.byteLength > maximumMeshoptGpuBytes ||
        !Number.isSafeInteger(padded) ||
        padded < input.byteLength ||
        padded % input.stride !== 0 ||
        input.source.byteLength < 5 ||
        input.source.byteLength > maximumMeshoptGpuBytes ||
        (input.stride !== 4 && input.stride !== 12) ||
        (input.mode !== 'vertex' && input.mode !== 'indexSequence') ||
        (input.mode === 'indexSequence' && input.stride !== 4)
      ) {
        throw new TypeError('Invalid GPU meshopt block.');
      }
      if (index + 1 < inputs.length && padded !== input.byteLength) {
        throw new TypeError('Only the final GPU meshopt chunk may be padded.');
      }
      decodedBytes += padded;
      encodedBytes += Math.ceil(input.source.byteLength / 4) * 4;
      rawBytes += input.byteLength;
    }
    return { decodedBytes, encodedBytes, rawBytes };
  }

  private _startDecode(
    inputs: readonly MeshoptGpuInput[],
    sizes: DecodeSizes,
    signal?: AbortSignal,
    offsets?: readonly number[]
  ): Promise<DecodedMeshoptGpuBlock> {
    if (
      inputs.length < 1 ||
      inputs.length > maximumMeshoptGpuChunks ||
      sizes.decodedBytes > maximumMeshoptGpuBytes ||
      sizes.encodedBytes > maximumMeshoptGpuBytes
    ) {
      throw new RangeError('GPU meshopt batch exceeds the admitted finite block budget.');
    }
    const job = this._decode(inputs, sizes, signal, offsets);
    this._jobs.add(job);
    void job.then(
      () => this._jobs.delete(job),
      () => this._jobs.delete(job)
    );
    return job;
  }

  destroy(): Promise<void> {
    this._destroyed = true;
    this._closing ??= this._close();
    return this._closing;
  }

  private async _decode(
    inputs: readonly MeshoptGpuInput[],
    { decodedBytes, encodedBytes, rawBytes }: DecodeSizes,
    signal?: AbortSignal,
    offsets?: readonly number[]
  ): Promise<DecodedMeshoptGpuBlock> {
    signal?.throwIfAborted();
    const manager = this._backend.buffers!;
    const buffers: ManagedBufferBacking[] = [];
    let adopted: ManagedBufferBacking | undefined;
    function allocate(label: string, size: number, usage: GPUBufferUsageFlags): ManagedBufferBacking {
      const result = manager.tryCreateBacking({ label: 'meshopt ' + label, size, usage });
      if ('reason' in result) {
        throw new RangeError('GPU meshopt backing rejected: ' + result.reason, { cause: result });
      }
      buffers.push(result);
      return result;
    }
    try {
      const source = allocate('encoded', encodedBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      const tasks = allocate('task', inputs.length * 32, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      const output = allocate(
        'decoded',
        decodedBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX | GPUBufferUsage.COPY_SRC
      );
      const status = allocate('status', inputs.length * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      const readback = allocate(
        'decode status readback',
        inputs.length * 4,
        GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      );
      const encoded = new Uint8Array(encodedBytes);
      const taskWords = new Uint32Array(inputs.length * 8);
      let sourceOffset = 0;
      let destinationOffset = 0;
      for (let index = 0; index < inputs.length; index++) {
        const input = inputs[index]!;
        const padded = input.paddedByteLength ?? input.byteLength;
        encoded.set(input.source, sourceOffset);
        taskWords.set(
          [
            sourceOffset,
            input.source.byteLength,
            offsets?.[index] ?? destinationOffset,
            padded / input.stride,
            input.stride,
            input.mode === 'vertex' ? 0 : 2,
            input.byteLength,
            0,
          ],
          index * 8
        );
        sourceOffset += Math.ceil(input.source.byteLength / 4) * 4;
        destinationOffset += padded;
      }
      this._backend.device.queue.writeBuffer(source.resource.resource!, 0, encoded);
      this._backend.device.queue.writeBuffer(tasks.resource.resource!, 0, taskWords);
      const group = await this._backend.createBindGroup({
        label: 'GPU meshopt decode',
        layout: this._layout.layout,
        entries: [source, tasks, output, status].map((buffer, binding) => ({
          binding,
          resource: { buffer: buffer.resource.resource! },
        })),
      });
      if (this._destroyed) {
        throw new Error('GPU meshopt decoder closed during preparation.');
      }
      signal?.throwIfAborted();
      const encoder = this._backend.createTextureWorkEncoder();
      const pass = encoder.beginComputePass({
        label: scenePassDefinitions.resourceUpload.label + ' / meshopt decode',
      });
      pass.setPipeline(this._pipeline.pipeline!);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(inputs.length);
      pass.end();
      encoder.copyBufferToBuffer(
        status.resource.resource!,
        0,
        readback.resource.resource!,
        0,
        inputs.length * 4
      );
      this._backend.submitTextureWork(encoder);
      const native = readback.resource.resource!;
      await native.mapAsync(GPUMapMode.READ);
      try {
        const words = new Uint32Array(native.getMappedRange());
        for (const statusCode of words) {
          if (statusCode !== 0) {
            throw new Error('GPU meshopt stream rejected: ' + statusCode);
          }
        }
      } finally {
        native.unmap();
      }
      if (this._destroyed) {
        throw new Error('GPU meshopt decoder closed during decoding.');
      }
      signal?.throwIfAborted();
      adopted = output;
      let released = false;
      return {
        buffer: output.resource.resource!,
        byteLength: rawBytes,
        release() {
          if (!released) {
            released = true;
            manager.releaseBacking(output);
          }
        },
      };
    } finally {
      for (const buffer of buffers) {
        if (buffer !== adopted) {
          manager.releaseBacking(buffer);
        }
      }
    }
  }

  private async _close(): Promise<void> {
    await Promise.allSettled(this._jobs);
    this._backend.pipelineCompiler.release(this._pipeline);
    this._backend.shaderCompiler.release(this._module);
  }
}
