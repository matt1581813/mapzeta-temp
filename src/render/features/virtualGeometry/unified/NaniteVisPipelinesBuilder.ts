import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { PipelineLayoutRecord } from '../../../gpu/shaders/PipelineLayoutCache.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import highLowCode from '../../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import pbrLightingCode from '../../../gpu/shaderLibrary/pbrLighting.wgsl';
import ntcInferenceCode from '../../../gpu/shaderLibrary/ntcInference.wgsl';
import svtSamplingCode from '../../../gpu/shaderLibrary/svtSampling.wgsl';
import featureStyleCode from './shaders/naniteFeatureStyle.wgsl';
import clusterAbiCode from './shaders/common/naniteClusterAbi.wgsl';
import clusterDecodeCode from './shaders/common/naniteClusterDecode.wgsl';
import archLightingCode from './shaders/common/naniteArchLighting.wgsl';
import barycentricsCode from './shaders/common/naniteBarycentrics.wgsl';
import debugViewCode from './shaders/common/naniteDebugView.wgsl';
import pbrMaterialAbiCode from './shaders/common/nanitePbrMaterialAbi.wgsl';
import visRasterCommonCode from './shaders/common/naniteVisRasterCommon.wgsl';
import visResolveCommonCode from './shaders/common/naniteVisResolveCommon.wgsl';
import visDecodeCode from './shaders/naniteVisDecode.wgsl';
import visRasterCode from './shaders/naniteVisRaster.wgsl';
import visRasterMaskedCode from './shaders/naniteVisRasterMasked.wgsl';
import visClassifyCode from './shaders/naniteVisClassify.wgsl';
import visResolveCode from './shaders/naniteVisResolve.wgsl';
import visResolvePbrCode from './shaders/naniteVisResolvePbr.wgsl';
import visResolveNtcCode from './shaders/naniteVisResolveNtc.wgsl';
import visResolveSvtCode from './textures/svt/shaders/naniteVisResolveSvt.wgsl';
import visPickCode from './shaders/naniteVisPick.wgsl';

const STAGE_VERTEX = 1;
const STAGE_FRAGMENT = 2;
const STAGE_COMPUTE = 4;

export const NANITE_VIS_SURFACE_MODES = [
  { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
  { topology: 'triangle-list', frontFace: 'cw', cullMode: 'back' },
  { topology: 'triangle-list', cullMode: 'none' },
] as const;

export const NANITE_VIS_CLASSIFY_SLICE_BYTES = 16;
export const NANITE_VIS_RESOLVE_SLICE_BYTES = 320;
export const NANITE_VIS_RESOLVE_UNIFORM_STRIDE = 512;

export type NaniteVisMaterialResolveKind = 'pbr' | 'svt' | 'ntc';

export interface NaniteVisBaseCompiledResources {
  readonly emptyLayout: BindGroupLayoutRecord;
  readonly viewLayout: BindGroupLayoutRecord;
  readonly rasterBankLayout: BindGroupLayoutRecord;
  readonly resolveBankLayout: BindGroupLayoutRecord;
  readonly classifyLayout: BindGroupLayoutRecord;
  readonly visResolveLayout: BindGroupLayoutRecord;
  readonly visPickDataLayout: BindGroupLayoutRecord;
  readonly featureStyleLayout: BindGroupLayoutRecord;
  readonly modules: ShaderModuleHandle[];
  readonly visResolveVertMod: ShaderModuleHandle;
  readonly visResolveFragMod: ShaderModuleHandle;
  readonly visResolvePipelineLayout: PipelineLayoutRecord;
  readonly resetTileIndirectPipeline: PipelineHandle<GPUComputePipeline>;
  readonly classifyTilesPipeline: PipelineHandle<GPUComputePipeline>;
  readonly visRasterPipelines: readonly PipelineHandle<GPURenderPipeline>[];
  readonly visResolvePipelines: (PipelineHandle<GPURenderPipeline> | undefined)[];
}

function getResolveFormats(backend: WebGPUBackend): readonly GPUTextureFormat[][] {
  return [[backend.format], ['rgba16float'], ['rgba16float', 'rg16float', 'rg32float']];
}

/**
 * Build all base layouts, shader modules, tile-classification compute pipelines, opaque raster pipelines,
 * and initial untextured resolve pipelines for `NaniteVisibilityPass`.
 */
export async function buildNaniteVisBaseResources(
  backend: WebGPUBackend,
  initialResolveVariant?: 0 | 1 | 2
): Promise<NaniteVisBaseCompiledResources> {
  const modules: ShaderModuleHandle[] = [];
  const computePipelines: PipelineHandle<GPUComputePipeline>[] = [];
  const renderPipelines: PipelineHandle<GPURenderPipeline>[] = [];

  try {
    const storageEntry = (binding: number, vis: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: vis,
      buffer: { type: 'read-only-storage' },
    });

    const emptyLayout = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const viewLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [{ binding: 0, visibility: STAGE_VERTEX, buffer: { type: 'uniform', minBindingSize: 96 } }],
    });
    const rasterBankLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [0, 1, 2, 3, 4, 5].map((binding) => storageEntry(binding, STAGE_VERTEX)),
    });
    const resolveBankLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [0, 1, 2].map((binding) => storageEntry(binding, STAGE_FRAGMENT)),
    });
    const classifyLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: STAGE_COMPUTE,
          buffer: { type: 'uniform', minBindingSize: NANITE_VIS_CLASSIFY_SLICE_BYTES },
        },
        { binding: 1, visibility: STAGE_COMPUTE, texture: { sampleType: 'uint' } },
        { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const visResolveLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: STAGE_VERTEX | STAGE_FRAGMENT,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: NANITE_VIS_RESOLVE_SLICE_BYTES },
        },
        { binding: 1, visibility: STAGE_FRAGMENT, texture: { sampleType: 'uint' } },
        storageEntry(2, STAGE_VERTEX),
        storageEntry(3, STAGE_FRAGMENT),
        storageEntry(4, STAGE_FRAGMENT),
        storageEntry(5, STAGE_FRAGMENT),
        storageEntry(6, STAGE_FRAGMENT),
      ],
    });
    const visPickDataLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: STAGE_FRAGMENT, texture: { sampleType: 'uint' } },
        storageEntry(1, STAGE_FRAGMENT),
        storageEntry(2, STAGE_FRAGMENT),
      ],
    });
    const featureStyleLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [storageEntry(0, STAGE_VERTEX | STAGE_FRAGMENT)],
    });

    const assembledVisRasterCode =
      `${highLowCode}\n${clusterAbiCode}\n${clusterDecodeCode}\n${featureStyleCode}\n` +
      `${visRasterCommonCode}\n${visRasterCode}`;
    const assembledVisResolveCode =
      `${highLowCode}\n${clusterAbiCode}\n${archLightingCode}\n${barycentricsCode}\n${debugViewCode}\n` +
      `${visDecodeCode}\n${featureStyleCode}\n${visResolveCommonCode}\n${visResolveCode}`;

    const modPromises: Promise<ShaderModuleHandle>[] = [
      createShaderSource({
        id: 'naniteUnified.visClassify',
        stage: 'compute',
        entryPoints: ['resetTileIndirect', 'classifyVisTiles'],
        code: visClassifyCode,
      }).then((source) => backend.shaderCompiler.acquireModule({ source })),
      createShaderSource({
        id: 'naniteUnified.visRaster.vertex',
        stage: 'vertex',
        entryPoints: ['drawVisCluster'],
        code: assembledVisRasterCode,
      }).then((source) => backend.shaderCompiler.acquireModule({ source })),
      createShaderSource({
        id: 'naniteUnified.visRaster.fragment',
        stage: 'fragment',
        entryPoints: ['writeVisId'],
        code: assembledVisRasterCode,
      }).then((source) => backend.shaderCompiler.acquireModule({ source })),
      createShaderSource({
        id: 'naniteUnified.visResolve.vertex',
        stage: 'vertex',
        entryPoints: ['drawVisTile'],
        code: assembledVisResolveCode,
      }).then((source) => backend.shaderCompiler.acquireModule({ source })),
      createShaderSource({
        id: 'naniteUnified.visResolve.fragment',
        stage: 'fragment',
        entryPoints: ['resolveVisColor', 'resolveVisTemporal'],
        code: assembledVisResolveCode,
      }).then((source) => backend.shaderCompiler.acquireModule({ source })),
    ];

    const [modSettled, layouts] = await Promise.all([
      Promise.allSettled(modPromises),
      Promise.all([
        backend.pipelineLayouts.getOrCreate([classifyLayout, emptyLayout, emptyLayout, emptyLayout]),
        backend.pipelineLayouts.getOrCreate([rasterBankLayout, viewLayout, featureStyleLayout, emptyLayout]),
        backend.pipelineLayouts.getOrCreate([
          visResolveLayout,
          resolveBankLayout,
          featureStyleLayout,
          emptyLayout,
        ]),
      ]),
    ]);
    for (const s of modSettled) {
      if (s.status === 'fulfilled') {
        modules.push(s.value);
      }
    }
    const modErr = modSettled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (modErr !== undefined) {
      throw modErr.reason;
    }
    const classifyMod = (modSettled[0] as PromiseFulfilledResult<ShaderModuleHandle>).value;
    const visRasterVertMod = (modSettled[1] as PromiseFulfilledResult<ShaderModuleHandle>).value;
    const visRasterFragMod = (modSettled[2] as PromiseFulfilledResult<ShaderModuleHandle>).value;
    const visResolveVertMod = (modSettled[3] as PromiseFulfilledResult<ShaderModuleHandle>).value;
    const visResolveFragMod = (modSettled[4] as PromiseFulfilledResult<ShaderModuleHandle>).value;
    const [classifyPl, visRasterPl, visResolvePl] = layouts;

    const resolveFormats = getResolveFormats(backend);
    const resolveIndices: readonly (0 | 1 | 2)[] =
      initialResolveVariant !== undefined ? [initialResolveVariant] : [0, 1, 2];

    const compPromises: Promise<PipelineHandle<GPUComputePipeline>>[] = [
      backend.pipelineCompiler.acquireCompute({
        layout: classifyPl,
        compute: { module: classifyMod, entryPoint: 'resetTileIndirect' },
      }),
      backend.pipelineCompiler.acquireCompute({
        layout: classifyPl,
        compute: { module: classifyMod, entryPoint: 'classifyVisTiles' },
      }),
    ];
    const rendPromises: Promise<PipelineHandle<GPURenderPipeline>>[] = [];
    for (const primitive of NANITE_VIS_SURFACE_MODES) {
      rendPromises.push(
        backend.pipelineCompiler.acquireRender({
          layout: visRasterPl,
          vertex: { module: visRasterVertMod, entryPoint: 'drawVisCluster' },
          fragment: {
            module: visRasterFragMod,
            entryPoint: 'writeVisId',
            targets: [{ format: 'r32uint' }],
          },
          primitive,
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: true,
            depthCompare: 'greater-equal',
          },
        })
      );
    }
    for (const variantIdx of resolveIndices) {
      const formats = resolveFormats[variantIdx]!;
      const temporal = formats.length === 3;
      rendPromises.push(
        backend.pipelineCompiler.acquireRender({
          layout: visResolvePl,
          vertex: { module: visResolveVertMod, entryPoint: 'drawVisTile' },
          fragment: {
            module: visResolveFragMod,
            entryPoint: temporal ? 'resolveVisTemporal' : 'resolveVisColor',
            targets: formats.map((format) => ({ format })),
          },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: false,
            depthCompare: 'always',
          },
        })
      );
    }

    const [compSettled, rendSettled] = await Promise.all([
      Promise.allSettled(compPromises),
      Promise.allSettled(rendPromises),
    ]);
    for (const s of compSettled) {
      if (s.status === 'fulfilled') {
        computePipelines.push(s.value);
      }
    }
    for (const s of rendSettled) {
      if (s.status === 'fulfilled') {
        renderPipelines.push(s.value);
      }
    }
    const firstErr =
      compSettled.find((s): s is PromiseRejectedResult => s.status === 'rejected') ??
      rendSettled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (firstErr !== undefined) {
      throw firstErr.reason;
    }

    const visRasterPipelines = renderPipelines.slice(0, NANITE_VIS_SURFACE_MODES.length);
    const visResolvePipelines: (PipelineHandle<GPURenderPipeline> | undefined)[] = [
      undefined,
      undefined,
      undefined,
    ];
    for (let i = 0; i < resolveIndices.length; i++) {
      visResolvePipelines[resolveIndices[i]!] = renderPipelines[NANITE_VIS_SURFACE_MODES.length + i]!;
    }

    return {
      emptyLayout,
      viewLayout,
      rasterBankLayout,
      resolveBankLayout,
      classifyLayout,
      visResolveLayout,
      visPickDataLayout,
      featureStyleLayout,
      modules,
      visResolveVertMod,
      visResolveFragMod,
      visResolvePipelineLayout: visResolvePl,
      resetTileIndirectPipeline: computePipelines[0]!,
      classifyTilesPipeline: computePipelines[1]!,
      visRasterPipelines,
      visResolvePipelines,
    };
  } catch (error) {
    for (const p of computePipelines) {
      backend.pipelineCompiler.release(p);
    }
    for (const p of renderPipelines) {
      backend.pipelineCompiler.release(p);
    }
    for (const m of modules) {
      backend.shaderCompiler.release(m);
    }
    throw error;
  }
}

/** Compile one untextured VisBuffer resolve variant (0=presentation, 1=HDR, 2=HDR+TAA). */
export function compileNaniteVisResolveVariant(
  backend: WebGPUBackend,
  pipelineLayout: PipelineLayoutRecord,
  vertMod: ShaderModuleHandle,
  fragMod: ShaderModuleHandle,
  variant: 0 | 1 | 2
): Promise<PipelineHandle<GPURenderPipeline>> {
  const formats: readonly GPUTextureFormat[] =
    variant === 2
      ? ['rgba16float', 'rg16float', 'rg32float']
      : variant === 1
        ? ['rgba16float']
        : [backend.format];
  const temporal = variant === 2;
  return backend.pipelineCompiler.acquireRender({
    layout: pipelineLayout,
    vertex: { module: vertMod, entryPoint: 'drawVisTile' },
    fragment: {
      module: fragMod,
      entryPoint: temporal ? 'resolveVisTemporal' : 'resolveVisColor',
      targets: formats.map((format) => ({ format })),
    },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: false,
      depthCompare: 'always',
    },
  });
}

/** Lazily compile the 3 surface-mode ALPHA_MASK Visibility Buffer rasterizer pipelines. */
export async function compileNaniteVisMaskedRasterPipelines(
  backend: WebGPUBackend,
  layouts: {
    readonly rasterBankLayout: BindGroupLayoutRecord;
    readonly viewLayout: BindGroupLayoutRecord;
    readonly featureStyleLayout: BindGroupLayoutRecord;
    readonly textureBankLayout: BindGroupLayoutRecord;
  }
): Promise<{
  readonly modules: readonly ShaderModuleHandle[];
  readonly pipelines: readonly PipelineHandle<GPURenderPipeline>[];
}> {
  const assembledMaskedCode =
    `${highLowCode}\n${clusterAbiCode}\n${clusterDecodeCode}\n${featureStyleCode}\n` +
    `${visRasterCommonCode}\n${pbrMaterialAbiCode}\n${visRasterMaskedCode}`;
  const acquiredModules: ShaderModuleHandle[] = [];
  const created: PipelineHandle<GPURenderPipeline>[] = [];

  try {
    const [vertRes, fragRes, plRes] = await Promise.allSettled([
      createShaderSource({
        id: 'naniteUnified.visRasterMasked.vertex',
        stage: 'vertex',
        entryPoints: ['drawVisClusterMasked'],
        code: assembledMaskedCode,
      }).then((source) => backend.shaderCompiler.acquireModule({ source })),
      createShaderSource({
        id: 'naniteUnified.visRasterMasked.fragment',
        stage: 'fragment',
        entryPoints: ['writeVisIdMasked'],
        code: assembledMaskedCode,
      }).then((source) => backend.shaderCompiler.acquireModule({ source })),
      backend.pipelineLayouts.getOrCreate([
        layouts.rasterBankLayout,
        layouts.viewLayout,
        layouts.featureStyleLayout,
        layouts.textureBankLayout,
      ]),
    ]);
    if (vertRes.status === 'fulfilled') {
      acquiredModules.push(vertRes.value);
    }
    if (fragRes.status === 'fulfilled') {
      acquiredModules.push(fragRes.value);
    }
    if (vertRes.status === 'rejected') {
      throw vertRes.reason;
    }
    if (fragRes.status === 'rejected') {
      throw fragRes.reason;
    }
    if (plRes.status === 'rejected') {
      throw plRes.reason;
    }

    const settled = await Promise.allSettled(
      NANITE_VIS_SURFACE_MODES.map((primitive) =>
        backend.pipelineCompiler.acquireRender({
          layout: plRes.value,
          vertex: { module: vertRes.value, entryPoint: 'drawVisClusterMasked' },
          fragment: {
            module: fragRes.value,
            entryPoint: 'writeVisIdMasked',
            targets: [{ format: 'r32uint' }],
          },
          primitive,
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: true,
            depthCompare: 'greater-equal',
          },
        })
      )
    );
    for (const s of settled) {
      if (s.status === 'fulfilled') {
        created.push(s.value);
      }
    }
    const err = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (err !== undefined) {
      throw err.reason;
    }
    return { modules: acquiredModules, pipelines: created };
  } catch (error) {
    for (const p of created) {
      backend.pipelineCompiler.release(p);
    }
    for (const m of acquiredModules) {
      backend.shaderCompiler.release(m);
    }
    throw error;
  }
}

/**
 * Lazily compile the 3 target variants (presentation / HDR / HDR+TAA) for one textured VisResolve family
 * (`pbr`, `svt`, or `ntc`), releasing all partial handles automatically on any error.
 */
export async function compileNaniteVisMaterialResolvePipelines(
  backend: WebGPUBackend,
  kind: NaniteVisMaterialResolveKind,
  layouts: {
    readonly visResolveLayout: BindGroupLayoutRecord;
    readonly resolveBankLayout: BindGroupLayoutRecord;
    readonly featureStyleLayout: BindGroupLayoutRecord;
    readonly materialGroup3Layout: BindGroupLayoutRecord;
  },
  visResolveVertMod: ShaderModuleHandle
): Promise<{
  readonly fragMod: ShaderModuleHandle;
  readonly pipelines: readonly PipelineHandle<GPURenderPipeline>[];
}> {
  const basePrefix =
    `${highLowCode}\n${clusterAbiCode}\n${archLightingCode}\n${barycentricsCode}\n${debugViewCode}\n` +
    `${pbrLightingCode}`;

  const spec =
    kind === 'pbr'
      ? {
          id: 'naniteUnified.visResolvePbr.fragment',
          entryColor: 'resolveVisPbrColor',
          entryTemporal: 'resolveVisPbrTemporal',
          code: `${basePrefix}\n${visDecodeCode}\n${featureStyleCode}\n${visResolveCommonCode}\n${pbrMaterialAbiCode}\n${visResolvePbrCode}`,
        }
      : kind === 'svt'
        ? {
            id: 'naniteUnified.visResolveSvt.fragment',
            entryColor: 'resolveVisSvtColor',
            entryTemporal: 'resolveVisSvtTemporal',
            code: `${basePrefix}\n${visDecodeCode}\n${featureStyleCode}\n${visResolveCommonCode}\n${svtSamplingCode}\n${visResolveSvtCode}`,
          }
        : {
            id: 'naniteUnified.visResolveNtc.fragment',
            entryColor: 'resolveVisNtcColor',
            entryTemporal: 'resolveVisNtcTemporal',
            code: `${basePrefix}\n${ntcInferenceCode}\n${visDecodeCode}\n${featureStyleCode}\n${visResolveCommonCode}\n${visResolveNtcCode}`,
          };

  let fragMod: ShaderModuleHandle | undefined;
  const created: PipelineHandle<GPURenderPipeline>[] = [];

  try {
    const [modRes, plRes] = await Promise.allSettled([
      createShaderSource({
        id: spec.id,
        stage: 'fragment',
        entryPoints: [spec.entryColor, spec.entryTemporal],
        code: spec.code,
      }).then((source) => backend.shaderCompiler.acquireModule({ source })),
      backend.pipelineLayouts.getOrCreate([
        layouts.visResolveLayout,
        layouts.resolveBankLayout,
        layouts.featureStyleLayout,
        layouts.materialGroup3Layout,
      ]),
    ]);
    if (modRes.status === 'fulfilled') {
      fragMod = modRes.value;
    }
    if (modRes.status === 'rejected') {
      throw modRes.reason;
    }
    if (plRes.status === 'rejected') {
      throw plRes.reason;
    }

    const resolveFormats = getResolveFormats(backend);
    const settled = await Promise.allSettled(
      resolveFormats.map((formats) => {
        const temporal = formats.length === 3;
        return backend.pipelineCompiler.acquireRender({
          layout: plRes.value,
          vertex: { module: visResolveVertMod, entryPoint: 'drawVisTile' },
          fragment: {
            module: fragMod!,
            entryPoint: temporal ? spec.entryTemporal : spec.entryColor,
            targets: formats.map((format) => ({ format })),
          },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: false,
            depthCompare: 'always',
          },
        });
      })
    );
    for (const s of settled) {
      if (s.status === 'fulfilled') {
        created.push(s.value);
      }
    }
    const err = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (err !== undefined) {
      throw err.reason;
    }
    return { fragMod: fragMod!, pipelines: created };
  } catch (error) {
    for (const p of created) {
      backend.pipelineCompiler.release(p);
    }
    if (fragMod !== undefined) {
      backend.shaderCompiler.release(fragMod);
    }
    throw error;
  }
}

/** Create the 1-pixel r32uint VisBuffer GPU pick pipeline with P1-7 post-depth guard. */
export function createNaniteVisPickPipeline(
  device: GPUDevice,
  layouts: {
    readonly visPickDataLayout: BindGroupLayoutRecord;
    readonly resolveBankLayout: BindGroupLayoutRecord;
    readonly visPickDepthLayout: GPUBindGroupLayout;
    readonly tokenLayout: GPUBindGroupLayout;
  }
): GPURenderPipeline {
  const layout = device.createPipelineLayout({
    bindGroupLayouts: [
      layouts.visPickDataLayout.layout,
      layouts.resolveBankLayout.layout,
      layouts.visPickDepthLayout,
      layouts.tokenLayout,
    ],
  });
  const mod = device.createShaderModule({
    label: 'nanite vis pick',
    code: visDecodeCode + visPickCode,
  });
  return device.createRenderPipeline({
    label: 'nanite vis pick',
    layout,
    vertex: { module: mod, entryPoint: 'pickVisVertex' },
    fragment: {
      module: mod,
      entryPoint: 'pickVisFragment',
      targets: [{ format: 'rgba32uint' }],
    },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: false,
      depthCompare: 'always',
    },
  });
}
