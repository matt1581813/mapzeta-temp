import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import type { CloudParameters } from './CloudParameters.js';
import { CloudTextureSet } from './CloudTextureSet.js';
import samplingBase from './shaders/cloudSampling.wgsl';
import jitter from './shaders/cloudJitter.wgsl';
import intersections from './shaders/cloudRayIntersections.wgsl';
import optical from './shaders/cloudOpticalDepth.wgsl';
import world from './shaders/cloudWorldSampling.wgsl';
import type { CloudFrameCoordinates } from './CloudFrameCoordinates.js';
import type { CloudStorageWorkspace } from './CloudStorageWorkspace.js';
const sampling = samplingBase + '\n' + jitter;
/** Consumer-owned batch storage and entry point;only reusable cloud functions live in product WGSL. */
export interface CloudKernelOptions {
  readonly consumerCode: string;
  readonly entryPoint: string;
  readonly storage: CloudStorageWorkspace;
  readonly workgroups: number;
  readonly coordinates?: CloudFrameCoordinates;
  readonly signal?: AbortSignal;
}
/** One feature-native prepared batch consumer;all stable encoding uses retained native objects. */
export class CloudKernel {
  private _module: ShaderModuleHandle | undefined;
  private _pipeline: PipelineHandle<GPUComputePipeline> | undefined;
  private readonly _groups: BindGroupRecord[] = [];
  private _empty: GPUBindGroup | undefined;
  private _uniform: GPUBuffer | undefined;
  private _parameters: CloudParameters | undefined;
  private _destroyed = false;
  private readonly _generation: number;
  private _coordinateBuffer: GPUBuffer | undefined;
  private _coordinateRevision = -1;
  /**
   * @private
   * @param backend Actual Scene owner.
   * @param textures Borrowed same-owner texture set.
   * @param workgroups Prepared dispatch count.
   */
  private constructor(
    readonly backend: WebGPUBackend,
    readonly textures: CloudTextureSet,
    readonly workgroups: number,
    private readonly _storage: CloudStorageWorkspace
  ) {
    this._generation = backend.deviceGeneration;
  }
  /** Prepare the actual source/compiler/layout/pipeline/bind caches outside frame encoding.
   * @param backend Existing native Scene Backend.
   * @param textures Borrowed textures;destroy this consumer before its parent.
   * @param parameters Already captured immutable24-vec4 ABI.
   * @param options Actual consumer WGSL entry and same-owner prepared storage workspace.
   * 修改信息：Codex，2026-11-15；retain工作区覆盖异步准备到最终销毁，使用明确子区间而非隐式绑定整个父Buffer。
   * @returns Prepared consumer;no encoder,finish,submit or wait is created.
   * @throws Native/cancellation/retirement errors with partial ownership cleanup.
   */
  static async prepare(
    backend: WebGPUBackend,
    textures: CloudTextureSet,
    parameters: CloudParameters,
    options: CloudKernelOptions
  ): Promise<CloudKernel> {
    if (textures.backend !== backend || !Number.isInteger(options.workgroups) || options.workgroups < 1) {
      throw new TypeError(
        'Cloud kernel requires same-owner textures and a positive prepared dispatch count.'
      );
    }
    options.storage.retain(backend);
    const kernel = new CloudKernel(backend, textures, options.workgroups, options.storage);
    try {
      kernel._active(options.signal);
      const source = await createShaderSource({
        id: 'mapzeta/cloud/foundation/' + options.entryPoint,
        stage: 'compute',
        code:
          sampling +
          '\n' +
          intersections +
          '\n' +
          optical +
          '\n' +
          (options.coordinates === undefined ? '' : world) +
          '\n' +
          options.consumerCode,
        entryPoints: [options.entryPoint],
        sampledTextures: ['weather', 'turbulence', 'shape', 'detail', 'STBN'],
      });
      kernel._active(options.signal);
      kernel._module = await backend.shaderCompiler.acquireModule({ source });
      kernel._active(options.signal);
      const storage = await backend.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: 4, buffer: { type: 'uniform', minBindingSize: 384 } },
          { binding: 1, visibility: 4, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: 4, buffer: { type: 'storage' } },
        ],
      });
      kernel._active(options.signal);
      const entries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: 4, sampler: { type: 'filtering' } },
        { binding: 1, visibility: 4, sampler: { type: 'non-filtering' } },
      ];
      for (let i = 0; i < 5; i++) {
        entries.push({
          binding: i + 2,
          visibility: 4,
          texture: { sampleType: 'float', viewDimension: i < 2 ? '2d' : '3d' },
        });
      }
      const images = await backend.bindGroupLayouts.getOrCreate({ entries });
      kernel._active(options.signal);
      const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
      kernel._active(options.signal);
      const coordinates =
        options.coordinates === undefined
          ? empty
          : await backend.bindGroupLayouts.getOrCreate({
              entries: [{ binding: 0, visibility: 4, buffer: { type: 'uniform', minBindingSize: 144 } }],
            });
      kernel._active(options.signal);
      const layout = await backend.pipelineLayouts.getOrCreate([empty, storage, images, coordinates]);
      kernel._active(options.signal);
      kernel._empty = await backend.createBindGroup({ layout: empty.layout, entries: [] });
      kernel._active(options.signal);
      kernel._pipeline = await backend.pipelineCompiler.acquireCompute({
        layout,
        compute: { module: kernel._module, entryPoint: options.entryPoint },
      });
      kernel._active(options.signal);
      kernel._uniform = backend.createBufferResource({
        label: 'Cloud parameters',
        size: 384,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      kernel.configure(parameters);
      const input = options.storage.input;
      const output = options.storage.output;
      kernel._groups.push(
        await backend.bindGroups.getOrCreate({
          layout: storage,
          bindings: [
            { binding: 0, resource: backend.resources.get(kernel._uniform) },
            {
              binding: 1,
              resource: input.resource,
              staticOffset: input.offset,
              staticSize: input.byteLength,
            },
            {
              binding: 2,
              resource: output.resource,
              staticOffset: output.offset,
              staticSize: output.byteLength,
            },
          ],
        })
      );
      kernel._active(options.signal);
      const bindings = [
        { binding: 0, resource: backend.resources.get(textures.samplers[0]!) },
        { binding: 1, resource: backend.resources.get(textures.samplers[1]!) },
      ];
      for (let i = 0; i < 5; i++) {
        bindings.push({ binding: i + 2, resource: backend.resources.get(textures.views[i]!) });
      }
      kernel._groups.push(await backend.bindGroups.getOrCreate({ layout: images, bindings }));
      kernel._active(options.signal);
      if (options.coordinates !== undefined) {
        kernel._coordinateBuffer = backend.createBufferResource({
          label: 'Cloud global field coordinates',
          size: 144,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        kernel.configureCoordinates(options.coordinates);
        kernel._groups.push(
          await backend.bindGroups.getOrCreate({
            layout: coordinates,
            bindings: [{ binding: 0, resource: backend.resources.get(kernel._coordinateBuffer) }],
          })
        );
        kernel._active(options.signal);
      }
      return kernel;
    } catch (error) {
      kernel.destroy();
      throw error;
    }
  }
  /** Upload only a newly captured parameter identity at an actual configuration change.
   * @param parameters Immutable receiving-boundary capture,applied between frames before any encode that uses it;one uniform address is not multiple in-frame versions.
   * @returns No value;reusing the capture performs no upload or serialization.
   * @throws Actual owner/native write failure.
   */
  configure(parameters: CloudParameters): void {
    this._active();
    if (parameters === this._parameters) {
      return;
    }
    this.backend.device.queue.writeBuffer(this._uniform!, 0, new Float32Array(parameters.packed));
    this._parameters = parameters;
  }
  /** Upload a real changed position/configuration only; rotation does not move a world field.
   * @param coordinates Prepared workspace owned by this Scene.
   * @returns No value; stable coordinates perform no allocation or native write.
   */
  configureCoordinates(coordinates: CloudFrameCoordinates): void {
    if (this._coordinateRevision === coordinates.positionRevision) {
      return;
    }
    this.backend.device.queue.writeBuffer(this._coordinateBuffer!, 0, coordinates.packed);
    this._coordinateRevision = coordinates.positionRevision;
  }
  /** Encode through the caller's existing Scene encoder using prebuilt native bindings.
   * @param encoder Actual same-frame encoder.
   * @returns No value;no stable allocation,parameter upload,finish,submit or completion wait.
   * @throws Actual retired owner/device/pipeline/bind/native encoding error.
   */
  encode(encoder: GPUCommandEncoder): void {
    this._active();
    const pass = encoder.beginComputePass();
    pass.setPipeline(this._pipeline!.pipeline!);
    pass.setBindGroup(0, this._empty!);
    pass.setBindGroup(1, this._groups[0]!.bindGroup!);
    pass.setBindGroup(2, this._groups[1]!.bindGroup!);
    pass.setBindGroup(3, this._groups[2]?.bindGroup ?? this._empty!);
    pass.dispatchWorkgroups(this.workgroups);
    pass.end();
  }
  /** Retire consumers before buffers/textures;pending creation failure uses the same owned cleanup.
   * @returns No value;duplicate calls are idempotent.
   * @throws Actual cache ownership errors only.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    try {
      for (const group of this._groups) {
        this.backend.bindGroups.release(group);
        if (this.backend.bindGroups.getReferenceCount(group.key) === 0) {
          this.backend.bindGroups.invalidate(group.key);
        }
      }
      this._groups.length = 0;
      if (this._pipeline) {
        this.backend.pipelineCompiler.release(this._pipeline);
      }
      if (this._module) {
        this.backend.shaderCompiler.release(this._module);
      }
      if (!this.backend.destroyed) {
        if (this._uniform) {
          this.backend.releaseBufferResource(this._uniform);
        }
        if (this._coordinateBuffer) {
          this.backend.releaseBufferResource(this._coordinateBuffer);
        }
      }
      this._pipeline = undefined;
      this._module = undefined;
      this._uniform = undefined;
      this._coordinateBuffer = undefined;
      this._empty = undefined;
    } finally {
      this._storage.release();
    }
  }
  /**
   * @private Actual parent/cancellation/device transitions can happen between native awaits or frames;stable payload fields are never revalidated.
   */
  private _active(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Cloud kernel preparation aborted', 'AbortError');
    }
    if (
      this._destroyed ||
      this.textures.isDestroyed() ||
      this.backend.destroyed ||
      this.backend.deviceGeneration !== this._generation
    ) {
      throw new Error('Cloud kernel owner/device retired.');
    }
  }
}
