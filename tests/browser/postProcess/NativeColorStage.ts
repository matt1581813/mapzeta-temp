/// <reference types="@webgpu/types" />
import type {
  PostProcessStage,
  PostProcessFrame,
} from '../../../src/render/features/postProcess/PostProcessTypes.js';
import type { PostProcessStageContract } from '../../../src/render/features/postProcess/PostProcessStageContract.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../src/render/gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../src/render/gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../src/render/gpu/shaders/BindGroupCache.js';

const code = `@group(0) @binding(0) var source:texture_2d<f32>;
@vertex fn vertexMain(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[index],0,1);}
@fragment fn fragmentMain(@builtin(position) position:vec4f)->@location(0) vec4f {return textureLoad(source,vec2i(position.xy),0);}`;
type Attachment = Omit<GPURenderPassColorAttachment, 'view'> & {
  view: GPURenderPassColorAttachment['view'] | undefined;
};

/** Test-only prepared native copy. Exercises production orchestration/cache/targets; it is not a tone mapper or TAA replacement. */
export class NativeColorStage implements PostProcessStage {
  output: GPURenderPassColorAttachment['view'] | undefined;
  fail = false;
  lastFrame: PostProcessFrame | undefined;
  calls = 0;
  readonly settlements: boolean[] = [];
  private _empty: GPUBindGroup | undefined;
  private readonly _modules: ShaderModuleHandle[] = [];
  private _pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _group: BindGroupRecord | undefined;
  private readonly _attachment: Attachment = {
    view: undefined,
    loadOp: 'clear',
    storeOp: 'store',
    clearValue: { r: 0, g: 0, b: 0, a: 0 },
  };
  private readonly _pass: GPURenderPassDescriptor = {
    label: 'Postprocess native copy fixture',
    colorAttachments: [this._attachment as GPURenderPassColorAttachment],
  };
  /**
   * @param backend Actual Scene native owners.
   * @param contract Production fixed contract, not a test implementation of its validation.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    readonly contract: PostProcessStageContract
  ) {}
  /**
   * @param source Actual registered color parent/view.
   * @param format Real destination format.
   * @param output Fixed scratch destination, or undefined for the current canvas view.
   * @returns Prepared native copy pipeline/group.
   * @throws Original compiler/binding/native errors.
   */
  async prepare(
    source: SceneColorSnapshot,
    format: GPUTextureFormat,
    output?: GPUTextureView
  ): Promise<void> {
    this.output = output;
    const backend = this._backend;
    for (const stage of ['vertex', 'fragment'] as const) {
      this._modules.push(
        await backend.shaderCompiler.acquireModule({
          source: await createShaderSource({
            id: 'test/postProcess/copy/' + stage,
            stage,
            code,
            entryPoints: [stage === 'vertex' ? 'vertexMain' : 'fragmentMain'],
          }),
        })
      );
    }
    const texture = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
      ],
    });
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const layout = await backend.pipelineLayouts.getOrCreate([texture, empty, empty, empty]);
    this._empty = await backend.createBindGroup({ layout: empty.layout, entries: [] });
    this._pipeline = await backend.pipelineCompiler.acquireRender({
      layout,
      vertex: { module: this._modules[0], entryPoint: 'vertexMain' },
      fragment: { module: this._modules[1], entryPoint: 'fragmentMain', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    });
    this._group = await backend.bindGroups.getOrCreate({
      layout: texture,
      bindings: [{ binding: 0, resource: backend.resources.get(source.view) }],
    });
  }
  /**
   * @param encoder Actual original frame encoder.
   * @param frame Production reused frame loan.
   * @returns No value; native attachment borrow always cleared.
   * @throws Injected stage failure or actual WebGPU encoding error.
   */
  encode(encoder: GPUCommandEncoder, frame: PostProcessFrame): void {
    this.lastFrame = frame;
    this.calls++;
    if (this.fail) {
      throw new Error('Intentional postprocess stage failure');
    }
    this._attachment.view = this.output;
    try {
      const pass = encoder.beginRenderPass(this._pass);
      try {
        pass.setPipeline(this._pipeline!.pipeline!);
        pass.setBindGroup(0, this._group!.bindGroup!);
        pass.setBindGroup(1, this._empty!);
        pass.setBindGroup(2, this._empty!);
        pass.setBindGroup(3, this._empty!);
        pass.draw(3);
      } finally {
        pass.end();
      }
    } finally {
      this._attachment.view = undefined;
    }
  }
  /**
   * @param accepted Production pipeline's actual submission outcome.
   * @returns No value; records observation only, with no invented history pixels.
   */
  settleFrame(accepted: boolean): void {
    this.settlements.push(accepted);
  }
  /**
   * @returns Whether synchronous native attachment borrowing ended, including on faults.
   */
  get viewReleased(): boolean {
    return this._attachment.view === undefined;
  }
  /**
   * @returns No value; retire native consumers before the plan's actual target parents.
   */
  destroy(): void {
    this.output = undefined;
    this._empty = undefined;
    if (this._group !== undefined) {
      const group = this._group;
      this._group = undefined;
      this._backend.bindGroups.release(group);
      if (this._backend.bindGroups.getReferenceCount(group.key) === 0) {
        this._backend.bindGroups.invalidate(group.key);
      }
    }
    if (this._pipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._pipeline);
      this._pipeline = undefined;
    }
    for (const module of this._modules) {
      this._backend.shaderCompiler.release(module);
    }
    this._modules.length = 0;
  }
}
