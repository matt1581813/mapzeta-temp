import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { PipelineLayoutRecord } from '../../gpu/shaders/PipelineLayoutCache.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import highLowCode from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import nativeGlassOitInsertCode from '../../gpu/shaderLibrary/nativeGlassOitInsert.wgsl';
import pbrLightingCode from '../../gpu/shaderLibrary/pbrLighting.wgsl';
import ntcInferenceCode from '../../gpu/shaderLibrary/ntcInference.wgsl';
import svtSamplingCode from '../../gpu/shaderLibrary/svtSampling.wgsl';
import commonCode from './shaders/pbrModelCommon.wgsl';
import vertexCode from './shaders/pbrModelVertex.wgsl';
import temporalOutputCode from './shaders/pbrModelTemporalOutput.wgsl';
import oitCollectCode from './shaders/pbrModelOitCollect.wgsl';
import fragmentStandardCode from './shaders/pbrModelFragment.wgsl';
import fragmentNtcCode from './shaders/pbrModelNtcFragment.wgsl';
import fragmentSvtCode from './shaders/pbrModelSvtFragment.wgsl';

export const PBR_MODEL_DRAW_UNIFORM_BYTES = 288;
export const PBR_MODEL_VIEW_UNIFORM_BYTES = 208;

export const PBR_MODEL_FLAG_HAS_ALBEDO = 1;
export const PBR_MODEL_FLAG_HAS_ARM = 2;
export const PBR_MODEL_FLAG_HAS_NORMAL = 4;
export const PBR_MODEL_FLAG_NORMAL_BC5 = 8;
export const PBR_MODEL_FLAG_ARM_BC4 = 16;
export const PBR_MODEL_FLAG_DOUBLE_SIDED = 32;
export const PBR_MODEL_FLAG_PREV_VALID = 64;
export const PBR_MODEL_FLAG_STATIONARY = 128;
export const PBR_MODEL_FLAG_ALPHA_MASK = 256;
export const PBR_MODEL_FLAG_TRANSMISSION = 512;

const STAGE_VERTEX = 1;
const STAGE_FRAGMENT = 2;
const STAGE_BOTH = STAGE_VERTEX | STAGE_FRAGMENT;

export type PbrModelShaderVariant = 'standard' | 'ntcSample' | 'jpegBlock' | 'svt';

const VERTEX_BUFFERS: readonly GPUVertexBufferLayout[] = [
  {
    arrayStride: 12,
    attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
  },
  {
    arrayStride: 8,
    attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x2' }],
  },
  {
    arrayStride: 28,
    attributes: [
      { shaderLocation: 2, offset: 0, format: 'float32x3' },
      { shaderLocation: 3, offset: 12, format: 'float32x4' },
    ],
  },
];

interface VariantResources {
  readonly shaderId: string;
  readonly fragmentCode: string;
  readonly group2Layout: BindGroupLayoutRecord;
  readonly fragmentModule: ShaderModuleHandle;
  readonly pipelineLayout: PipelineLayoutRecord;
  readonly entryNormal: string;
  readonly entryTemporal: string;
  oitFragmentModule?: ShaderModuleHandle | undefined;
  oitPipelineLayout?: PipelineLayoutRecord | undefined;
  oitPreparing?: Promise<void> | undefined;
}

function oitEvalExprForVariant(variant: PbrModelShaderVariant): string {
  switch (variant) {
    case 'standard':
      return 'evalStandardPbrColor(input)';
    case 'ntcSample':
      return 'evalNtcSamplePbrColor(input)';
    case 'jpegBlock':
      return 'evalJpegBlockPbrColor(input)';
    case 'svt':
      return 'evalSvtPbrColor(input).color';
  }
}

/**
 * Shared ordinary-glTF PBR program owning vertex/fragment shaders and cached Reverse-Z render pipelines
 * across standard 2D textures (WebP/DDS/KTX2/NTC-decode), NTC real-time neural sampling, and JPEG block-cache.
 */
export class PbrModelProgram {
  readonly drawLayout: BindGroupLayoutRecord;
  readonly viewLayout: BindGroupLayoutRecord;
  readonly standardMaterialLayout: BindGroupLayoutRecord;
  readonly emptyLayout: BindGroupLayoutRecord;
  readonly emptyBindGroup: GPUBindGroup;

  private readonly _variants = new Map<PbrModelShaderVariant, VariantResources>();
  private readonly _pipelines = new Map<string, PipelineHandle<GPURenderPipeline>>();
  private readonly _ownedModules: ShaderModuleHandle[] = [];
  private _destroyed = false;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _vertexModule: ShaderModuleHandle,
    drawLayout: BindGroupLayoutRecord,
    viewLayout: BindGroupLayoutRecord,
    standardMaterialLayout: BindGroupLayoutRecord,
    emptyLayout: BindGroupLayoutRecord,
    emptyBindGroup: GPUBindGroup
  ) {
    this.drawLayout = drawLayout;
    this.viewLayout = viewLayout;
    this.standardMaterialLayout = standardMaterialLayout;
    this.emptyLayout = emptyLayout;
    this.emptyBindGroup = emptyBindGroup;
    this._ownedModules.push(_vertexModule);
  }

  static async create(
    backend: WebGPUBackend,
    ntcBankLayout?: BindGroupLayoutRecord
  ): Promise<PbrModelProgram> {
    const drawLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: STAGE_BOTH,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: PBR_MODEL_DRAW_UNIFORM_BYTES },
        },
      ],
    });
    const viewLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: STAGE_BOTH,
          buffer: { type: 'uniform', minBindingSize: PBR_MODEL_VIEW_UNIFORM_BYTES },
        },
      ],
    });
    const standardMaterialLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 1, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 2, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 3, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
      ],
    });
    const emptyLayout = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const emptyBindGroup = backend.device.createBindGroup({
      label: 'pbrModel empty group',
      layout: emptyLayout.layout,
      entries: [],
    });

    const vertexModule = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'pbrModel.vertex',
        stage: 'vertex',
        entryPoints: ['vsPbrModel'],
        code: `${highLowCode}\n${commonCode}\n${vertexCode}`,
      }),
    });

    const program = new PbrModelProgram(
      backend,
      vertexModule,
      drawLayout,
      viewLayout,
      standardMaterialLayout,
      emptyLayout,
      emptyBindGroup
    );

    await program.registerVariant(
      'standard',
      standardMaterialLayout,
      'pbrModel.fragment.standard',
      `${pbrLightingCode}\n${fragmentStandardCode}`,
      'fsPbrModel',
      'fsPbrModelTemporal'
    );

    if (ntcBankLayout !== undefined) {
      await program.registerVariant(
        'ntcSample',
        ntcBankLayout,
        'pbrModel.fragment.ntcSample',
        `${pbrLightingCode}\n${ntcInferenceCode}\n${fragmentNtcCode}`,
        'fsPbrModelNtc',
        'fsPbrModelNtcTemporal'
      );
    }

    return program;
  }

  async registerVariant(
    variant: PbrModelShaderVariant,
    group2Layout: BindGroupLayoutRecord,
    shaderId: string,
    fragmentCode: string,
    entryNormal: string,
    entryTemporal: string
  ): Promise<void> {
    if (this._variants.has(variant)) {
      return;
    }
    const fragmentModule = await this._backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: shaderId,
        stage: 'fragment',
        entryPoints: [entryNormal, entryTemporal],
        code: `${commonCode}\n${temporalOutputCode}\n${fragmentCode}`,
      }),
    });
    this._ownedModules.push(fragmentModule);
    const pipelineLayout = await this._backend.pipelineLayouts.getOrCreate([
      this.drawLayout,
      this.viewLayout,
      group2Layout,
      this.emptyLayout,
    ]);
    this._variants.set(variant, {
      shaderId,
      fragmentCode,
      group2Layout,
      fragmentModule,
      pipelineLayout,
      entryNormal,
      entryTemporal,
    });
  }

  async registerSvtVariant(svtForwardLayout: BindGroupLayoutRecord): Promise<void> {
    await this.registerVariant(
      'svt',
      svtForwardLayout,
      'pbrModel.fragment.svt',
      `${pbrLightingCode}\n${svtSamplingCode}\n${fragmentSvtCode}`,
      'fsPbrModelSvt',
      'fsPbrModelSvtTemporal'
    );
  }

  hasVariant(variant: PbrModelShaderVariant): boolean {
    return this._variants.has(variant);
  }

  async ensurePipelinesForFormat(
    variant: PbrModelShaderVariant,
    colorFormat: GPUTextureFormat,
    temporal: boolean
  ): Promise<void> {
    const v = this._variants.get(variant);
    if (v === undefined) {
      throw new Error(`PbrModelProgram variant "${variant}" is not registered.`);
    }
    const modes: readonly {
      readonly id: string;
      readonly frontFace: GPUFrontFace;
      readonly cullMode: GPUCullMode;
    }[] = [
      { id: 'ccw', frontFace: 'ccw', cullMode: 'back' },
      { id: 'cw', frontFace: 'cw', cullMode: 'back' },
      { id: 'ds', frontFace: 'ccw', cullMode: 'none' },
    ];
    const targets: GPUColorTargetState[] = temporal
      ? [{ format: colorFormat }, { format: 'rg16float' }, { format: 'rg32float' }]
      : [{ format: colorFormat }];

    await Promise.all(
      modes.map(async (mode) => {
        const key = `${variant}:${colorFormat}:${temporal ? 1 : 0}:${mode.id}`;
        if (this._pipelines.has(key)) {
          return;
        }
        const handle = await this._backend.pipelineCompiler.acquireRender({
          layout: v.pipelineLayout,
          vertex: {
            module: this._vertexModule,
            entryPoint: 'vsPbrModel',
            buffers: VERTEX_BUFFERS,
          },
          primitive: {
            topology: 'triangle-list',
            frontFace: mode.frontFace,
            cullMode: mode.cullMode,
          },
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: true,
            depthCompare: 'greater-equal',
          },
          fragment: {
            module: v.fragmentModule,
            entryPoint: temporal ? v.entryTemporal : v.entryNormal,
            targets,
          },
        });
        if (this._destroyed) {
          this._backend.pipelineCompiler.release(handle);
          return;
        }
        this._pipelines.set(key, handle);
      })
    );
  }

  getPipeline(
    variant: PbrModelShaderVariant,
    colorFormat: GPUTextureFormat,
    temporal: boolean,
    doubleSided: boolean,
    mirrored: boolean
  ): GPURenderPipeline | undefined {
    const modeId = doubleSided ? 'ds' : mirrored ? 'cw' : 'ccw';
    const key = `${variant}:${colorFormat}:${temporal ? 1 : 0}:${modeId}`;
    return this._pipelines.get(key)?.pipeline;
  }

  /** Lazily compile group-3 OIT collect pipelines for translucent (`BLEND`/`transmission`) PBR materials. */
  async ensureOitPipelinesForFormat(
    variant: PbrModelShaderVariant,
    colorFormat: GPUTextureFormat,
    oitCollectLayout: BindGroupLayoutRecord
  ): Promise<void> {
    const v = this._variants.get(variant);
    if (v === undefined) {
      throw new Error(`PbrModelProgram variant "${variant}" is not registered.`);
    }
    if (v.oitFragmentModule === undefined || v.oitPipelineLayout === undefined) {
      v.oitPreparing ??= (async () => {
        const evalExpr = oitEvalExprForVariant(variant);
        const oitEntry = `\n@fragment\nfn fsPbrModelOit(input: PbrFragInput) -> @location(0) vec4f {\n  return pbrModelCollectOitFragment(input.clipPosition, ${evalExpr});\n}\n`;
        const [mod, layout] = await Promise.all([
          this._backend.shaderCompiler.acquireModule({
            source: await createShaderSource({
              id: `${v.shaderId}.oit`,
              stage: 'fragment',
              entryPoints: ['fsPbrModelOit'],
              code: `${commonCode}\n${temporalOutputCode}\n${nativeGlassOitInsertCode}\n${oitCollectCode}\n${v.fragmentCode}${oitEntry}`,
            }),
          }),
          this._backend.pipelineLayouts.getOrCreate([
            this.drawLayout,
            this.viewLayout,
            v.group2Layout,
            oitCollectLayout,
          ]),
        ]);
        if (this._destroyed) {
          this._backend.shaderCompiler.release(mod);
          return;
        }
        this._ownedModules.push(mod);
        v.oitFragmentModule = mod;
        v.oitPipelineLayout = layout;
      })().catch((err) => {
        v.oitPreparing = undefined;
        throw err;
      });
      await v.oitPreparing;
    }
    if (this._destroyed || v.oitFragmentModule === undefined || v.oitPipelineLayout === undefined) {
      return;
    }
    const modes: readonly {
      readonly id: string;
      readonly frontFace: GPUFrontFace;
      readonly cullMode: GPUCullMode;
    }[] = [
      { id: 'ccw', frontFace: 'ccw', cullMode: 'back' },
      { id: 'cw', frontFace: 'cw', cullMode: 'back' },
      { id: 'ds', frontFace: 'ccw', cullMode: 'none' },
    ];
    await Promise.all(
      modes.map(async (mode) => {
        const key = `${variant}:oit:${colorFormat}:${mode.id}`;
        if (this._pipelines.has(key)) {
          return;
        }
        const handle = await this._backend.pipelineCompiler.acquireRender({
          layout: v.oitPipelineLayout!,
          vertex: {
            module: this._vertexModule,
            entryPoint: 'vsPbrModel',
            buffers: VERTEX_BUFFERS,
          },
          primitive: {
            topology: 'triangle-list',
            frontFace: mode.frontFace,
            cullMode: mode.cullMode,
          },
          fragment: {
            module: v.oitFragmentModule!,
            entryPoint: 'fsPbrModelOit',
            targets: [{ format: colorFormat, writeMask: 0 }],
          },
        });
        if (this._destroyed) {
          this._backend.pipelineCompiler.release(handle);
          return;
        }
        this._pipelines.set(key, handle);
      })
    );
  }

  getOitPipeline(
    variant: PbrModelShaderVariant,
    colorFormat: GPUTextureFormat,
    doubleSided: boolean,
    mirrored: boolean
  ): GPURenderPipeline | undefined {
    const modeId = doubleSided ? 'ds' : mirrored ? 'cw' : 'ccw';
    const key = `${variant}:oit:${colorFormat}:${modeId}`;
    return this._pipelines.get(key)?.pipeline;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const handle of this._pipelines.values()) {
      this._backend.pipelineCompiler.release(handle);
    }
    this._pipelines.clear();
    for (const mod of this._ownedModules) {
      this._backend.shaderCompiler.release(mod);
    }
    this._ownedModules.length = 0;
    this._variants.clear();
  }
}
