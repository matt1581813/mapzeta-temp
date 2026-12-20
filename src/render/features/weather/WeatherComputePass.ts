import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../gpu/shaders/BindGroupCache.js';

export function releaseWeatherBindings(backend: WebGPUBackend, groups: BindGroupRecord[]): void {
  for (const group of groups) {
    backend.bindGroups.release(group);
    if (backend.bindGroups.getReferenceCount(group.key) === 0) {
      backend.bindGroups.invalidate(group.key);
    }
  }
  groups.length = 0;
}

export interface WeatherBindings {
  readonly layout: BindGroupLayoutRecord;
  readonly group: BindGroupRecord;
}
/** One prepared physical dispatch borrowed by the existing Scene encoder. Output textures belong to its weather generation. */
export class WeatherComputePass {
  private _module: ShaderModuleHandle | undefined;
  private _pipeline: PipelineHandle<GPUComputePipeline> | undefined;
  private readonly _descriptor: GPUComputePassDescriptor;
  constructor(
    private readonly _backend: WebGPUBackend,
    label: string,
    private readonly _state: WeatherBindings,
    private readonly _images: WeatherBindings,
    private readonly _empty: GPUBindGroup
  ) {
    this._descriptor = { label };
  }
  async prepare(code: string, entryPoint: string, signal?: AbortSignal): Promise<void> {
    const b = this._backend;
    const source = await createShaderSource({
      id: 'mapzeta/weather/' + entryPoint,
      stage: 'compute',
      code,
      entryPoints: [entryPoint],
    });
    this._module = await b.shaderCompiler.acquireModule({ source });
    signal?.throwIfAborted();
    const empty = await b.bindGroupLayouts.getOrCreate({ entries: [] });
    const layout = await b.pipelineLayouts.getOrCreate([
      this._state.layout,
      empty,
      this._images.layout,
      empty,
    ]);
    this._pipeline = await b.pipelineCompiler.acquireCompute({
      layout,
      compute: { module: this._module, entryPoint },
    });
    signal?.throwIfAborted();
  }
  dispatch(encoder: GPUCommandEncoder, x: number, y: number, z: number): void {
    const pass = encoder.beginComputePass(this._descriptor);
    try {
      pass.setPipeline(this._pipeline!.pipeline!);
      pass.setBindGroup(0, this._state.group.bindGroup!);
      pass.setBindGroup(1, this._empty);
      pass.setBindGroup(2, this._images.group.bindGroup!);
      pass.setBindGroup(3, this._empty);
      pass.dispatchWorkgroups(x, y, z);
    } finally {
      pass.end();
    }
  }
  destroy(): void {
    releaseWeatherBindings(this._backend, [this._images.group]);
    if (this._pipeline) {
      this._backend.pipelineCompiler.release(this._pipeline);
    }
    if (this._module) {
      this._backend.shaderCompiler.release(this._module);
    }
  }
}
