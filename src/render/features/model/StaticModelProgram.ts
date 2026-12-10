import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import { DrawBindingCompiler } from '../../gpu/shaders/DrawBindingCompiler.js';
import { UniformPacker } from '../../gpu/uniforms/UniformPacker.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { PipelineLayoutRecord } from '../../gpu/shaders/PipelineLayoutCache.js';
import type { SurfaceColorFormat } from '../../pipeline/contracts/SurfaceColor.js';
import highLowCode from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import vertexCode from './shaders/staticModelVertex.wgsl';
import fragmentCode from './shaders/staticModelFragment.wgsl';
import { TemporalSurfacePipeline } from '../temporalReconstruction/TemporalSurfacePipeline.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';

/** Scene-local static opaque program; the existing Backend owns all native caches and resources. */
export class StaticModelProgram {
  readonly bindings: DrawBindingCompiler;

  get blended(): boolean {
    return this._blend;
  }
  private readonly _backend: WebGPUBackend;
  private readonly _modules: readonly ShaderModuleHandle[];
  private readonly _pipelines: readonly PipelineHandle<GPURenderPipeline>[];
  private _hdrPipelines: readonly PipelineHandle<GPURenderPipeline>[] | undefined;
  private _hdrPreparing: Promise<void> | undefined;
  private _destroyed = false;
  private _temporalPresentation: readonly TemporalSurfacePipeline[] | undefined;
  private _temporalHdr: readonly TemporalSurfacePipeline[] | undefined;
  private _temporalPreparing: Promise<void> | undefined;

  /**
   * @private Retain prepared program leases; model instances own their own numeric slots and geometry.
   */
  private constructor(
    backend: WebGPUBackend,
    bindings: DrawBindingCompiler,
    modules: readonly ShaderModuleHandle[],
    pipelines: readonly PipelineHandle<GPURenderPipeline>[],
    private readonly _layout: PipelineLayoutRecord,
    private readonly _blend: boolean,
    private readonly _viewLayout: BindGroupLayoutRecord
  ) {
    this._backend = backend;
    this.bindings = bindings;
    this._modules = modules;
    this._pipelines = pipelines;
  }

  /**
   * @param backend Existing device owner.
   * @param blend Prepared ordinary source-over material,defaultfalse;requires caller ordering and writes no depth.
   * @param viewLayout ModelViewUniforms-owned group 1; instance bindings are composed with it before drawing.
   * @returns Ready four-group, Reverse-Z static surface program.
   * @throws Actual source/layout/native compilation failure.
   */
  static async create(
    backend: WebGPUBackend,
    blend: boolean,
    viewLayout: BindGroupLayoutRecord
  ): Promise<StaticModelProgram> {
    const modules: ShaderModuleHandle[] = [];
    const pipelines: PipelineHandle<GPURenderPipeline>[] = [];
    let bindings: DrawBindingCompiler | undefined;
    try {
      const vertexSource = await createShaderSource({
        id: 'staticModel.vertex',
        stage: 'vertex',
        entryPoints: ['main'],
        code: highLowCode + vertexCode,
      });
      modules.push(await backend.shaderCompiler.acquireModule({ source: vertexSource }));
      const fragmentSource = await createShaderSource({
        id: 'staticModel.fragment',
        stage: 'fragment',
        entryPoints: ['main'],
        code: fragmentCode,
      });
      modules.push(await backend.shaderCompiler.acquireModule({ source: fragmentSource }));
      const group = await backend.bindGroupLayouts.getOrCreate({
        entries: [
          {
            binding: 0,
            visibility: 3,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 48 },
          },
          {
            binding: 1,
            visibility: 1,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 64 },
          },
        ],
      });
      const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
      const layout = await backend.pipelineLayouts.getOrCreate([group, viewLayout, empty, empty]);
      const packer = new UniformPacker({
        members: [
          { name: 'color', type: 'vec4<f32>' },
          { name: 'anchorHigh', type: 'vec4<f32>' },
          { name: 'anchorLow', type: 'vec4<f32>' },
        ],
      });
      const projectionPacker = new UniformPacker({ members: [{ name: 'mvp', type: 'mat4x4<f32>' }] });
      bindings = await DrawBindingCompiler.create(backend, {
        groups: [
          {
            layout: group,
            bindings: [
              { binding: 0, name: 'model', packer },
              { binding: 1, name: 'modelProjection', packer: projectionPacker },
            ],
          },
          { layout: empty, bindings: [] },
          { layout: empty, bindings: [] },
          { layout: empty, bindings: [] },
        ],
      });
      pipelines.push(...(await _preparePipelines(backend, modules, layout, backend.format, blend)));
      return new StaticModelProgram(backend, bindings, modules, pipelines, layout, blend, viewLayout);
    } catch (error) {
      bindings?.destroy();
      for (const pipeline of pipelines) {
        backend.pipelineCompiler.release(pipeline);
      }
      for (const module of modules) {
        backend.shaderCompiler.release(module);
      }
      throw error;
    }
  }

  /**
   * @param doubleSided Prepared material flag.
   * @param mirrored World-transform winding sign.
   * @returns Referenced native variant; selection occurs only on instance preparation/configuration.
   */
  pipeline(
    doubleSided: boolean,
    mirrored: boolean,
    format: SurfaceColorFormat = 'presentation'
  ): GPURenderPipeline {
    return (format === 'presentation' ? this._pipelines : this._hdrPipelines!)[
      doubleSided ? 2 : mirrored ? 1 : 0
    ]!.pipeline!;
  }
  /**
   * @param format Requested actual attachment role.
   * @returns Shared preparation; does not modify any current draw, material or geometry.
   * @throws Native failure or destruction during preparation.
   */
  async prepareColorFormat(format: SurfaceColorFormat): Promise<void> {
    if (format === 'presentation') {
      return;
    }
    this._hdrPreparing ??= this._prepareHdr();
    await this._hdrPreparing;
  }
  /**
   * @param drawLayout Actual Scene temporal group-3 ABI.
   * @returns Both real attachment/winding families,prepared once before publication.
   * @throws Actual native preparation or retired program error.
   */
  async prepareTemporal(drawLayout: BindGroupLayoutRecord): Promise<void> {
    this._temporalPreparing ??= this._prepareTemporal(drawLayout);
    await this._temporalPreparing;
  }
  /**
   * @param doubleSided Prepared material.
   * @param mirrored Actual model winding.
   * @param format Published attachment role.
   * @returns Complete native variant;selection happens at publication/pose changes,never by descriptor hashing during a frame.
   */
  temporalPipeline(doubleSided: boolean, mirrored: boolean, format: SurfaceColorFormat): GPURenderPipeline {
    return (format === 'presentation' ? this._temporalPresentation! : this._temporalHdr!)[
      doubleSided ? 2 : mirrored ? 1 : 0
    ]!.pipeline;
  }
  /**
   * @private Prepare both actual color formats with partial/late cleanup; model loads can adopt a new profile while compilation waits.
   */
  private async _prepareTemporal(drawLayout: BindGroupLayoutRecord): Promise<void> {
    const presentation: TemporalSurfacePipeline[] = [];
    const hdr: TemporalSurfacePipeline[] = [];
    try {
      for (const format of [this._backend.format, 'rgba16float'] as const) {
        const variants = format === this._backend.format ? presentation : hdr;
        for (const primitive of [
          { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
          { topology: 'triangle-list', frontFace: 'cw', cullMode: 'back' },
          { topology: 'triangle-list', cullMode: 'none' },
        ] as const) {
          const variant = await TemporalSurfacePipeline.create(this._backend, {
            id: 'staticModel.' + format,
            vertexCode: highLowCode + vertexCode,
            fragmentCode,
            output: 'output',
            position: 'position',
            groups: [
              this.bindings.layouts[0]!,
              this._viewLayout,
              this.bindings.layouts[2]!,
              this.bindings.layouts[3]!,
            ],
            drawLayout,
            buffers: [
              { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
            ],
            color: _colorTarget(format, this._blend),
            primitive,
            depth: {
              format: 'depth32float',
              depthWriteEnabled: !this._blend,
              depthCompare: 'greater-equal',
            },
            colorOnly: this._blend,
          });
          variants.push(variant);
          if (this._destroyed) {
            throw new Error('Model program retired during temporal preparation.');
          }
        }
      }
      this._temporalPresentation = presentation;
      this._temporalHdr = hdr;
    } catch (error) {
      for (const variant of [...presentation, ...hdr]) {
        variant.destroy();
      }
      throw error;
    }
  }
  /**
   * @private The owner can retire during actual native compilation; release every late variant instead of retaining it.
   */
  private async _prepareHdr(): Promise<void> {
    const pipelines = await _preparePipelines(
      this._backend,
      this._modules,
      this._layout,
      'rgba16float',
      this._blend
    );
    if (this._destroyed) {
      for (const pipeline of pipelines) {
        this._backend.pipelineCompiler.release(pipeline);
      }
      throw new Error('Static model program was destroyed during color preparation.');
    }
    this._hdrPipelines = pipelines;
  }
  /**
   * @returns No value; releases compiler/pipeline/module leases after instance bindings retire.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.bindings.destroy();
    for (const variant of this._temporalPresentation ?? []) {
      variant.destroy();
    }
    for (const variant of this._temporalHdr ?? []) {
      variant.destroy();
    }
    for (const pipeline of this._pipelines) {
      this._backend.pipelineCompiler.release(pipeline);
    }
    if (this._hdrPipelines !== undefined) {
      for (const pipeline of this._hdrPipelines) {
        this._backend.pipelineCompiler.release(pipeline);
      }
    }
    for (const module of this._modules) {
      this._backend.shaderCompiler.release(module);
    }
  }
}
/**
 * @private Prepare the original winding/double-sided variants for one real attachment, cleaning partial native success on failure.
 */
async function _preparePipelines(
  backend: WebGPUBackend,
  modules: readonly ShaderModuleHandle[],
  layout: PipelineLayoutRecord,
  format: GPUTextureFormat,
  blend: boolean
): Promise<PipelineHandle<GPURenderPipeline>[]> {
  const pipelines: PipelineHandle<GPURenderPipeline>[] = [];
  try {
    for (const primitive of [
      { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
      { topology: 'triangle-list', frontFace: 'cw', cullMode: 'back' },
      { topology: 'triangle-list', cullMode: 'none' },
    ] as const) {
      pipelines.push(
        await backend.pipelineCompiler.acquireRender({
          layout,
          vertex: {
            module: modules[0],
            entryPoint: 'main',
            buffers: [
              { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
            ],
          },
          fragment: {
            module: modules[1],
            entryPoint: 'main',
            targets: [_colorTarget(format, blend)],
          },
          primitive,
          // UE near-or-equal in Reverse-Z; equal-depth glass blends without changing opaque depth.
          depthStencil: { format: 'depth32float', depthWriteEnabled: !blend, depthCompare: 'greater-equal' },
        })
      );
    }
    return pipelines;
  } catch (error) {
    for (const pipeline of pipelines) {
      backend.pipelineCompiler.release(pipeline);
    }
    throw error;
  }
}

function _colorTarget(format: GPUTextureFormat, blend: boolean): GPUColorTargetState {
  return blend
    ? {
        format,
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
      }
    : { format };
}
