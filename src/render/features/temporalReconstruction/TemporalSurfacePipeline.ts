import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import { TemporalSurfaceShaders } from './TemporalSurfaceShaders.js';

/** One feature's actual current-color geometry/material semantics,with only the extra group and outputs changed. */
export interface TemporalSurfacePipelineOptions {
  readonly id: string;
  readonly vertexCode: string;
  readonly fragmentCode: string;
  readonly output: 'output' | 'out';
  readonly position: 'position' | 'relativePosition';
  readonly groups: readonly BindGroupLayoutRecord[];
  readonly drawLayout: BindGroupLayoutRecord;
  readonly buffers: readonly (GPUVertexBufferLayout | null)[];
  readonly color: GPUColorTargetState;
  readonly primitive: GPUPrimitiveState;
  readonly depth: GPUDepthStencilState;
  /** Blend color and mark translucent coverage; retain the underlying opaque depth. */
  readonly colorOnly?: boolean;
}
/** Native prepared three-output variant. It adds attachments to the original surface pass,never another geometry traversal or submission. */
export class TemporalSurfacePipeline {
  private _destroyed = false;
  /**
   * @private Own only this native variant's retained module/pipeline leases.
   */
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _modules: readonly ShaderModuleHandle[],
    private readonly _handle: PipelineHandle<GPURenderPipeline>
  ) {}
  /** Actual ready variant while its owning feature remains alive. */
  get pipeline(): GPURenderPipeline {
    return this._handle.pipeline!;
  }
  /**
   * @param backend Sole Scene device/compiler owner.
   * @param options Prepared feature ABI/color/blend/depth and explicit shader template slots.
   * @returns Complete unpublished variant.
   * @throws Native preparation error after every partial lease is released.
   */
  static async create(
    backend: WebGPUBackend,
    options: TemporalSurfacePipelineOptions
  ): Promise<TemporalSurfacePipeline> {
    const modules: ShaderModuleHandle[] = [];
    let pipeline: PipelineHandle<GPURenderPipeline> | undefined;
    try {
      const vertex = await createShaderSource({
        id: options.id + '.temporal.vertex',
        stage: 'vertex',
        entryPoints: ['main'],
        code: options.colorOnly
          ? options.vertexCode
          : TemporalSurfaceShaders.vertex(options.vertexCode, options.output, options.position),
      });
      modules.push(await backend.shaderCompiler.acquireModule({ source: vertex }));
      const fragment = await createShaderSource({
        id: options.id + '.temporal.fragment',
        stage: 'fragment',
        entryPoints: ['main'],
        code: options.colorOnly
          ? TemporalSurfaceShaders.translucentFragment(options.fragmentCode)
          : TemporalSurfaceShaders.fragment(options.fragmentCode),
      });
      modules.push(await backend.shaderCompiler.acquireModule({ source: fragment }));
      const layout = await backend.pipelineLayouts.getOrCreate([
        options.groups[0]!,
        options.groups[1]!,
        options.groups[2]!,
        options.colorOnly ? options.groups[3]! : options.drawLayout,
      ]);
      pipeline = await backend.pipelineCompiler.acquireRender({
        layout,
        vertex: { module: modules[0], entryPoint: 'main', buffers: options.buffers },
        fragment: {
          module: modules[1],
          entryPoint: 'main',
          targets: [
            options.color,
            { format: 'rg16float' },
            { format: 'rg32float', ...(options.colorOnly ? { writeMask: 0 } : {}) },
          ],
        },
        primitive: options.primitive,
        depthStencil: options.depth,
      });
      return new TemporalSurfacePipeline(backend, modules, pipeline);
    } catch (error) {
      if (pipeline !== undefined) {
        backend.pipelineCompiler.release(pipeline);
      }
      for (const module of modules) {
        backend.shaderCompiler.release(module);
      }
      throw error;
    }
  }
  /**
   * @returns No value; feature retirement releases the variant independently of unchanged base geometry/material resources.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._backend.pipelineCompiler.release(this._handle);
    for (const module of this._modules) {
      this._backend.shaderCompiler.release(module);
    }
  }
}
