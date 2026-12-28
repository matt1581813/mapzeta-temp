import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { GpuBufferManager, ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import transformUpdateCode from './shaders/naniteTransformUpdate.wgsl';

const UNIFORM_SLICE_BYTES = 256;
const UNIFORM_TOTAL_BYTES = UNIFORM_SLICE_BYTES * 2;
const UNIFORM_DATA_WORDS = 52; // 3 x mat4x4f (48) + vec4u (4) = 208 bytes

/**
 * GPU Compute updater for `NaniteSceneTable`'s 3-slice (`curr`, `prev`, `hzb`) transform table.
 * Eliminates per-frame CPU O(uniqueTransforms) matrix multiplications and multi-megabyte PCIe uploads
 * on high-instancing scenes (10k–100k+ instances) while keeping downstream storage bindings unchanged.
 */
export class NaniteTransformUpdater {
  private readonly _uniformBacking: ManagedBufferBacking;
  private readonly _uniformBytes = new ArrayBuffer(UNIFORM_DATA_WORDS * 4);
  private readonly _uniformFloats = new Float32Array(this._uniformBytes);
  private readonly _uniformWords = new Uint32Array(this._uniformBytes);
  private _cachedBindGroup: GPUBindGroup | undefined;
  private _cachedLinearBuf: GPUBuffer | undefined;
  private _cachedDstBuf: GPUBuffer | undefined;
  private _destroyed = false;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _manager: GpuBufferManager,
    private readonly _layout: BindGroupLayoutRecord,
    private readonly _module: ShaderModuleHandle,
    private readonly _pipeline: PipelineHandle<GPUComputePipeline>,
    uniformBacking: ManagedBufferBacking
  ) {
    this._uniformBacking = uniformBacking;
  }

  static async create(backend: WebGPUBackend): Promise<NaniteTransformUpdater> {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('NaniteTransformUpdater requires an initialized Backend buffer manager.');
    }
    const layout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 4,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: UNIFORM_DATA_WORDS * 4 },
        },
        { binding: 1, visibility: 4, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: 4, buffer: { type: 'storage' } },
      ],
    });
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const pipelineLayout = await backend.pipelineLayouts.getOrCreate([layout, empty, empty, empty]);
    const module = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'naniteUnified.transformUpdate',
        stage: 'compute',
        entryPoints: ['updateNaniteTransforms'],
        code: transformUpdateCode,
      }),
    });
    let pipeline: PipelineHandle<GPUComputePipeline>;
    try {
      pipeline = await backend.pipelineCompiler.acquireCompute({
        layout: pipelineLayout,
        compute: { module, entryPoint: 'updateNaniteTransforms' },
      });
    } catch (error) {
      backend.shaderCompiler.release(module);
      throw error;
    }
    const uniformRes = manager.tryCreateBacking({
      label: 'nanite transform update uniform',
      size: UNIFORM_TOTAL_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    if ('reason' in uniformRes) {
      backend.pipelineCompiler.release(pipeline);
      backend.shaderCompiler.release(module);
      throw new RangeError(`NaniteTransformUpdater uniform rejected: ${uniformRes.reason}`, {
        cause: uniformRes,
      });
    }
    return new NaniteTransformUpdater(backend, manager, layout, module, pipeline, uniformRes);
  }

  /**
   * Dispatch GPU compute multiplication for dirty slices (`bit0=curr`, `bit1=prev`, `bit2=hzb`).
   * `uniformSliceIndex` (`0` for `flush`, `1` for `encodePreviousViewTransform`) isolates concurrent
   * dispatches recorded into the same `GPUCommandEncoder`.
   */
  encode(
    encoder: GPUCommandEncoder,
    linearColsBuffer: GPUBuffer,
    dstTransformsBuffer: GPUBuffer,
    stride: number,
    slotCount: number,
    dirtyMask: number,
    currVp: ArrayLike<number> | undefined,
    prevVp: ArrayLike<number> | undefined,
    hzbVp: ArrayLike<number> | undefined,
    uniformSliceIndex: 0 | 1
  ): void {
    if (this._destroyed || dirtyMask === 0 || slotCount <= 0) {
      return;
    }
    const f = this._uniformFloats;
    if ((dirtyMask & 1) !== 0 && currVp !== undefined) {
      for (let i = 0; i < 16; i++) {
        f[i] = currVp[i]!;
      }
    }
    if ((dirtyMask & 2) !== 0 && prevVp !== undefined) {
      for (let i = 0; i < 16; i++) {
        f[16 + i] = prevVp[i]!;
      }
    }
    if ((dirtyMask & 4) !== 0 && hzbVp !== undefined) {
      for (let i = 0; i < 16; i++) {
        f[32 + i] = hzbVp[i]!;
      }
    }
    const w = this._uniformWords;
    w[48] = stride >>> 0;
    w[49] = dirtyMask >>> 0;
    w[50] = slotCount >>> 0;
    w[51] = 0;

    const uniformOffset = uniformSliceIndex * UNIFORM_SLICE_BYTES;
    this._backend.device.queue.writeBuffer(
      this._uniformBacking.resource.resource!,
      uniformOffset,
      this._uniformBytes
    );

    if (
      this._cachedBindGroup === undefined ||
      this._cachedLinearBuf !== linearColsBuffer ||
      this._cachedDstBuf !== dstTransformsBuffer
    ) {
      this._cachedBindGroup = this._backend.device.createBindGroup({
        label: 'nanite.transformUpdate.bg',
        layout: this._layout.layout,
        entries: [
          {
            binding: 0,
            resource: {
              buffer: this._uniformBacking.resource.resource!,
              offset: 0,
              size: UNIFORM_DATA_WORDS * 4,
            },
          },
          { binding: 1, resource: { buffer: linearColsBuffer } },
          { binding: 2, resource: { buffer: dstTransformsBuffer } },
        ],
      });
      this._cachedLinearBuf = linearColsBuffer;
      this._cachedDstBuf = dstTransformsBuffer;
    }

    const pass = encoder.beginComputePass({ label: 'nanite.transformUpdate' });
    pass.setPipeline(this._pipeline.pipeline!);
    pass.setBindGroup(0, this._cachedBindGroup, [uniformOffset]);
    pass.dispatchWorkgroups(Math.ceil(slotCount / 64));
    pass.end();
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._cachedBindGroup = undefined;
    this._cachedLinearBuf = undefined;
    this._cachedDstBuf = undefined;
    this._manager.releaseBacking(this._uniformBacking);
    this._backend.pipelineCompiler.release(this._pipeline);
    this._backend.shaderCompiler.release(this._module);
  }
}
