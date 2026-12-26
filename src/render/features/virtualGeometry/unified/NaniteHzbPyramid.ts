import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import reduceCode from './shaders/naniteHzbReduce.wgsl';
import {
  NANITE_HZB_MAX_DISPATCHES,
  computeHzbPyramidPlan,
  type NaniteHzbPyramidPlan,
} from './NaniteLimits.js';

interface DispatchRecord {
  readonly pipeline: GPUComputePipeline;
  readonly group: GPUBindGroup;
  readonly workgroupsX: number;
  readonly workgroupsY: number;
}

function stripBlock(code: string, name: string): string {
  const startTag = `// @${name}_START`;
  const endTag = `// @${name}_END`;
  const start = code.indexOf(startTag);
  const end = code.indexOf(endTag);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`Missing HZB WGSL marker block ${name}.`);
  }
  return code.slice(0, start) + code.slice(end + endTag.length);
}

function uncommentBlock(code: string, name: string): string {
  const startTag = `// @${name}_START`;
  const endTag = `// @${name}_END`;
  const start = code.indexOf(startTag);
  const end = code.indexOf(endTag);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`Missing HZB WGSL marker block ${name}.`);
  }
  const inner = code.slice(start + startTag.length, end).replace(/^(\s*)\/\/\s?/gm, '$1');
  return code.slice(0, start) + inner + code.slice(end + endTag.length);
}

function buildReduceVariantSource(fromDepth: boolean, mipCount: 1 | 2 | 3 | 4): string {
  let code = reduceCode;
  if (fromDepth) {
    code = stripBlock(code, 'SRC_COLOR');
    code = stripBlock(code, 'LOAD_COLOR');
  } else {
    code = stripBlock(code, 'SRC_DEPTH');
    code = stripBlock(code, 'LOAD_DEPTH');
    code = uncommentBlock(code, 'SRC_COLOR');
    code = uncommentBlock(code, 'LOAD_COLOR');
  }
  for (let mip = mipCount; mip <= 3; mip++) {
    code = stripBlock(code, `MIP${mip}_BIND`);
    code = stripBlock(code, `MIP${mip}_BODY`);
  }
  return code;
}

/**
 * Conservative Reverse-Z HZB pyramid rebuilt in at most 4 shared-memory dispatches (<= 4 mips/dispatch).
 * Depth level 0 uses prevPow2(dim) by default (or prevPow2(floor(dim / 2)) when halfResolution is true).
 */
export class NaniteHzbPyramid {
  private readonly _layouts: readonly BindGroupLayoutRecord[];
  private readonly _modules: readonly ShaderModuleHandle[];
  private readonly _pipelines: readonly PipelineHandle<GPUComputePipeline>[];
  private readonly _halfResolution: boolean;

  private _source: SceneDepthSnapshot | undefined;
  private _texture: GPUTexture | undefined;
  private _pyramidView: GPUTextureView | undefined;
  private _plan: NaniteHzbPyramidPlan | undefined;
  private _dispatches: DispatchRecord[] = [];
  private _destroyed = false;

  private constructor(
    private readonly _backend: WebGPUBackend,
    layouts: readonly BindGroupLayoutRecord[],
    modules: readonly ShaderModuleHandle[],
    pipelines: readonly PipelineHandle<GPUComputePipeline>[],
    halfResolution: boolean
  ) {
    this._layouts = layouts;
    this._modules = modules;
    this._pipelines = pipelines;
    this._halfResolution = halfResolution;
  }

  static async create(
    backend: WebGPUBackend,
    options: { readonly halfResolution?: boolean } = {}
  ): Promise<NaniteHzbPyramid> {
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const layouts: BindGroupLayoutRecord[] = [];
    const modules: ShaderModuleHandle[] = [];
    const pipelines: PipelineHandle<GPUComputePipeline>[] = [];

    try {
      const specs: { readonly fromDepth: boolean; readonly mipCount: 1 | 2 | 3 | 4 }[] = [];
      for (let fromDepthIdx = 0; fromDepthIdx < 2; fromDepthIdx++) {
        const fromDepth = fromDepthIdx === 0;
        for (let mipCount = 1 as 1 | 2 | 3 | 4; mipCount <= 4; mipCount++) {
          specs.push({ fromDepth, mipCount: mipCount as 1 | 2 | 3 | 4 });
        }
      }

      const stage1Settled = await Promise.allSettled(
        specs.map(async ({ fromDepth, mipCount }) => {
          const sampleType: GPUTextureSampleType = fromDepth ? 'depth' : 'unfilterable-float';
          const layout = await backend.bindGroupLayouts.getOrCreate({
            entries: [
              { binding: 0, visibility: 4, texture: { sampleType } },
              ...Array.from({ length: mipCount }, (_, i) => ({
                binding: i + 1,
                visibility: 4,
                storageTexture: { format: 'r32float' as const, access: 'write-only' as const },
              })),
            ],
          });
          const id = `naniteUnified.hzb.${fromDepth ? 'depth' : 'mip'}.m${mipCount}`;
          const [pl, mod] = await Promise.all([
            backend.pipelineLayouts.getOrCreate([layout, empty, empty, empty]),
            createShaderSource({
              id,
              stage: 'compute',
              entryPoints: ['reduceHzb'],
              code: buildReduceVariantSource(fromDepth, mipCount),
            }).then((source) => backend.shaderCompiler.acquireModule({ source })),
          ]);
          return { layout, pl, mod };
        })
      );
      for (const s of stage1Settled) {
        if (s.status === 'fulfilled') {
          modules.push(s.value.mod);
        }
      }
      const stage1Err = stage1Settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (stage1Err !== undefined) {
        throw stage1Err.reason;
      }
      const stage1 = stage1Settled.map(
        (s) =>
          (
            s as PromiseFulfilledResult<{
              layout: BindGroupLayoutRecord;
              pl: Awaited<ReturnType<WebGPUBackend['pipelineLayouts']['getOrCreate']>>;
              mod: ShaderModuleHandle;
            }>
          ).value
      );
      for (const item of stage1) {
        layouts.push(item.layout);
      }

      const pipeSettled = await Promise.allSettled(
        stage1.map((item) =>
          backend.pipelineCompiler.acquireCompute({
            layout: item.pl,
            compute: { module: item.mod, entryPoint: 'reduceHzb' },
          })
        )
      );
      for (const s of pipeSettled) {
        if (s.status === 'fulfilled') {
          pipelines.push(s.value);
        }
      }
      const pipeErr = pipeSettled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (pipeErr !== undefined) {
        throw pipeErr.reason;
      }
      return new NaniteHzbPyramid(backend, layouts, modules, pipelines, options.halfResolution === true);
    } catch (error) {
      for (const p of pipelines) {
        backend.pipelineCompiler.release(p);
      }
      for (const m of modules) {
        backend.shaderCompiler.release(m);
      }
      throw error;
    }
  }

  get source(): SceneDepthSnapshot | undefined {
    return this._source;
  }

  get pyramidView(): GPUTextureView | undefined {
    return this._pyramidView;
  }

  get plan(): NaniteHzbPyramidPlan | undefined {
    return this._plan;
  }

  /**
   * Ensure the HZB texture and cached per-dispatch bind groups match the active scene depth attachment.
   * Returns true if the pyramid was recreated (caller must invalidate HZB history).
   */
  ensureForDepth(depth: SceneDepthSnapshot): boolean {
    if (this._destroyed) {
      throw new Error('NaniteHzbPyramid is destroyed.');
    }
    if (this._source === depth) {
      return false;
    }
    this.releaseScreen();

    const plan = computeHzbPyramidPlan(depth.width, depth.height, this._halfResolution);
    const texture = this._backend.createTextureResource({
      label: 'nanite unified hzb pyramid',
      size: [plan.mip0Width, plan.mip0Height],
      mipLevelCount: plan.mipLevelCount,
      format: 'r32float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });

    try {
      const fullView = this._backend.createTextureView(texture);
      const mipViews: GPUTextureView[] = [];
      for (let mip = 0; mip < plan.mipLevelCount; mip++) {
        mipViews.push(this._backend.getTextureMipView(texture, mip));
      }

      const dispatches: DispatchRecord[] = [];
      const device = this._backend.device;
      for (let i = 0; i < plan.dispatches.length; i++) {
        const level = plan.dispatches[i]!;
        const variantIdx = (i === 0 ? 0 : 4) + (level.mipCount - 1);
        const inputView = i === 0 ? depth.view : mipViews[level.baseMip - 1]!;
        const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: inputView }];
        for (let m = 0; m < level.mipCount; m++) {
          entries.push({ binding: m + 1, resource: mipViews[level.baseMip + m]! });
        }
        const group = device.createBindGroup({
          label: `nanite hzb dispatch ${i}`,
          layout: this._layouts[variantIdx]!.layout,
          entries,
        });
        dispatches.push({
          pipeline: this._pipelines[variantIdx]!.pipeline!,
          group,
          workgroupsX: level.workgroupsX,
          workgroupsY: level.workgroupsY,
        });
      }

      this._texture = texture;
      this._pyramidView = fullView;
      this._plan = plan;
      this._dispatches = dispatches;
      this._source = depth;
      return true;
    } catch (error) {
      this._backend.releaseTextureResource(texture);
      throw error;
    }
  }

  /** Write up to NANITE_HZB_MAX_DISPATCHES vec4u(wgX, wgY, 1, 0) records for indirect history HZB rebuild. */
  writeDispatchDims(outWords: Uint32Array, wordOffset: number): void {
    const dispatches = this._plan?.dispatches;
    for (let i = 0; i < NANITE_HZB_MAX_DISPATCHES; i++) {
      const base = wordOffset + i * 4;
      const item = dispatches?.[i];
      if (item !== undefined) {
        outWords[base] = item.workgroupsX;
        outWords[base + 1] = item.workgroupsY;
        outWords[base + 2] = 1;
        outWords[base + 3] = 0;
      } else {
        outWords[base] = 0;
        outWords[base + 1] = 0;
        outWords[base + 2] = 1;
        outWords[base + 3] = 0;
      }
    }
  }

  encodeBuild(pass: GPUComputePassEncoder): void {
    for (let i = 0; i < this._dispatches.length; i++) {
      const item = this._dispatches[i]!;
      pass.setPipeline(item.pipeline);
      pass.setBindGroup(0, item.group);
      pass.dispatchWorkgroups(item.workgroupsX, item.workgroupsY, 1);
    }
  }

  encodeBuildIndirect(pass: GPUComputePassEncoder, indirectBuffer: GPUBuffer, baseOffsetBytes: number): void {
    for (let i = 0; i < this._dispatches.length; i++) {
      const item = this._dispatches[i]!;
      pass.setPipeline(item.pipeline);
      pass.setBindGroup(0, item.group);
      pass.dispatchWorkgroupsIndirect(indirectBuffer, baseOffsetBytes + i * 16);
    }
  }

  releaseScreen(): void {
    if (this._texture !== undefined) {
      this._backend.releaseTextureResource(this._texture);
    }
    this._texture = undefined;
    this._pyramidView = undefined;
    this._plan = undefined;
    this._dispatches.length = 0;
    this._source = undefined;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.releaseScreen();
    for (const p of this._pipelines) {
      this._backend.pipelineCompiler.release(p);
    }
    for (const m of this._modules) {
      this._backend.shaderCompiler.release(m);
    }
  }
}
