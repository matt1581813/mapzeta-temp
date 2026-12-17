import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import highLowCode from '../../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import clusterAbiCode from './shaders/common/naniteClusterAbi.wgsl';
import cullAbiCode from './shaders/common/naniteCullAbi.wgsl';
import hzbSampleCode from './shaders/naniteHzbSample.wgsl';
import dispatchCode from './shaders/naniteCullDispatch.wgsl';
import instanceCullCode from './shaders/naniteInstanceCull.wgsl';
import nodeCullCode from './shaders/naniteNodeCull.wgsl';
import clusterCullCode from './shaders/naniteClusterCull.wgsl';
import hzbBinCode from './shaders/naniteHzbBin.wgsl';

export const CULL_UNIFORM_SLICE_BYTES = 576;
export const HZB_BIN_UNIFORM_SLICE_BYTES = 96;

export interface NaniteCullCompiledPipelines {
  readonly resetBothQueuesLayout: BindGroupLayoutRecord;
  readonly resetMainLayout: BindGroupLayoutRecord;
  readonly prepDispatchLayout: BindGroupLayoutRecord;
  readonly instCullLayout: BindGroupLayoutRecord;
  readonly nodeCullLayout: BindGroupLayoutRecord;
  readonly clusterCullLayout: BindGroupLayoutRecord;
  readonly hzbBinLayout: BindGroupLayoutRecord;
  readonly allocIndirectLayout: BindGroupLayoutRecord;
  readonly stepLayout: BindGroupLayoutRecord;
  readonly modules: readonly ShaderModuleHandle[];
  readonly resetPostAndPreparePipeline: PipelineHandle<GPUComputePipeline>;
  readonly resetMainPipeline: PipelineHandle<GPUComputePipeline>;
  readonly prepDispatchPipeline: PipelineHandle<GPUComputePipeline>;
  readonly cullInstMainPipeline: PipelineHandle<GPUComputePipeline>;
  readonly seedPostPipeline: PipelineHandle<GPUComputePipeline>;
  readonly nodeCullMainPipeline: PipelineHandle<GPUComputePipeline>;
  readonly nodeCullPostPipeline: PipelineHandle<GPUComputePipeline>;
  readonly clusterCullMainPipeline: PipelineHandle<GPUComputePipeline>;
  readonly postAndGlassCullPipeline: PipelineHandle<GPUComputePipeline>;
  readonly allocPhasePipeline: PipelineHandle<GPUComputePipeline>;
  readonly scatterPhasePipeline: PipelineHandle<GPUComputePipeline>;
  readonly allocPostAndGlassPipeline: PipelineHandle<GPUComputePipeline>;
  readonly scatterPostAndGlassPipeline: PipelineHandle<GPUComputePipeline>;
}

/**
 * Compile all compute shader modules, bind group layouts, and pipelines used by NaniteCullPipeline.
 * Releases partially acquired resources automatically if any compilation step fails.
 */
export async function buildNaniteCullPipelines(
  backend: WebGPUBackend
): Promise<NaniteCullCompiledPipelines> {
  const modules: ShaderModuleHandle[] = [];
  const pipelines: PipelineHandle<GPUComputePipeline>[] = [];

  try {
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const bufEntry = (binding: number, type: GPUBufferBindingType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: 4,
      buffer: { type },
    });

    const resetBothQueuesLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [bufEntry(0, 'storage'), bufEntry(1, 'storage')],
    });
    const stepLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 4,
          buffer: {
            type: 'uniform',
            hasDynamicOffset: true,
            minBindingSize: 16,
          },
        },
      ],
    });
    const resetMainLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [bufEntry(0, 'storage'), bufEntry(1, 'storage')],
    });
    const prepDispatchLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 4,
          buffer: {
            type: 'uniform',
            hasDynamicOffset: true,
            minBindingSize: CULL_UNIFORM_SLICE_BYTES,
          },
        },
        bufEntry(1, 'read-only-storage'),
        bufEntry(2, 'storage'),
        bufEntry(3, 'read-only-storage'),
      ],
    });
    const instCullLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 4,
          buffer: {
            type: 'uniform',
            hasDynamicOffset: true,
            minBindingSize: CULL_UNIFORM_SLICE_BYTES,
          },
        },
        bufEntry(1, 'read-only-storage'),
        bufEntry(2, 'read-only-storage'),
        bufEntry(3, 'read-only-storage'),
        bufEntry(4, 'storage'),
        bufEntry(5, 'storage'),
        bufEntry(6, 'storage'),
        { binding: 7, visibility: 4, texture: { sampleType: 'unfilterable-float' } },
        bufEntry(8, 'read-only-storage'),
      ],
    });
    const nodeCullLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 4,
          buffer: {
            type: 'uniform',
            hasDynamicOffset: true,
            minBindingSize: CULL_UNIFORM_SLICE_BYTES,
          },
        },
        bufEntry(1, 'read-only-storage'),
        bufEntry(2, 'storage'),
        bufEntry(3, 'read-only-storage'),
        bufEntry(4, 'read-only-storage'),
        bufEntry(5, 'read-only-storage'),
        bufEntry(6, 'storage'),
        bufEntry(7, 'storage'),
        { binding: 8, visibility: 4, texture: { sampleType: 'unfilterable-float' } },
        bufEntry(9, 'read-only-storage'),
      ],
    });
    const clusterCullLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 4,
          buffer: {
            type: 'uniform',
            hasDynamicOffset: true,
            minBindingSize: CULL_UNIFORM_SLICE_BYTES,
          },
        },
        bufEntry(1, 'read-only-storage'),
        bufEntry(2, 'read-only-storage'),
        bufEntry(3, 'read-only-storage'),
        bufEntry(4, 'read-only-storage'),
        bufEntry(5, 'storage'),
        bufEntry(6, 'storage'),
        bufEntry(7, 'storage'),
        { binding: 8, visibility: 4, texture: { sampleType: 'unfilterable-float' } },
        bufEntry(9, 'read-only-storage'),
      ],
    });
    const hzbBinLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 4,
          buffer: {
            type: 'uniform',
            hasDynamicOffset: true,
            minBindingSize: HZB_BIN_UNIFORM_SLICE_BYTES,
          },
        },
        bufEntry(1, 'read-only-storage'),
        bufEntry(2, 'read-only-storage'),
        bufEntry(3, 'storage'),
        bufEntry(4, 'read-only-storage'),
        bufEntry(5, 'storage'),
        bufEntry(6, 'storage'),
      ],
    });
    const allocIndirectLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [bufEntry(0, 'storage')],
    });

    const acquireMod = async (
      id: string,
      entryPoints: string[],
      code: string
    ): Promise<ShaderModuleHandle> => {
      const mod = await backend.shaderCompiler.acquireModule({
        source: await createShaderSource({ id, stage: 'compute', entryPoints, code }),
      });
      modules.push(mod);
      return mod;
    };

    const dispatchMod = await acquireMod(
      'naniteUnified.cullDispatch',
      ['resetMainHeaders', 'resetPostAndPrepare', 'prepareStageDispatches'],
      `${cullAbiCode}\n${dispatchCode}`
    );
    const instCullMod = await acquireMod(
      'naniteUnified.instanceCull',
      ['cullInstancesMain', 'seedPostTraversal'],
      `${highLowCode}\n${cullAbiCode}\n${hzbSampleCode}\n${instanceCullCode}`
    );
    const nodeCullMod = await acquireMod(
      'naniteUnified.nodeCull',
      ['nodeCullMain', 'nodeCullPost'],
      `${cullAbiCode}\n${hzbSampleCode}\n${nodeCullCode}`
    );
    const clusterCullMod = await acquireMod(
      'naniteUnified.clusterCull',
      ['cullClustersMain', 'cullPostAndGlass'],
      `${clusterAbiCode}\n${cullAbiCode}\n${hzbSampleCode}\n${clusterCullCode}`
    );
    const hzbBinMod = await acquireMod(
      'naniteUnified.hzbBin',
      ['allocatePhaseBins', 'scatterPhaseBins', 'allocatePostAndGlassBins', 'scatterPostAndGlassBins'],
      `${clusterAbiCode}\n${cullAbiCode}\n${hzbBinCode}`
    );

    const acquireComp = async (
      pl: Awaited<ReturnType<WebGPUBackend['pipelineLayouts']['getOrCreate']>>,
      module: ShaderModuleHandle,
      entryPoint: string
    ): Promise<PipelineHandle<GPUComputePipeline>> => {
      const p = await backend.pipelineCompiler.acquireCompute({
        layout: pl,
        compute: { module, entryPoint },
      });
      pipelines.push(p);
      return p;
    };

    const resetPostAndPreparePl = await backend.pipelineLayouts.getOrCreate([
      prepDispatchLayout,
      resetBothQueuesLayout,
      empty,
      empty,
    ]);
    const resetMainPl = await backend.pipelineLayouts.getOrCreate([
      empty,
      resetBothQueuesLayout,
      resetMainLayout,
      empty,
    ]);
    const prepDispatchPl = await backend.pipelineLayouts.getOrCreate([
      prepDispatchLayout,
      empty,
      empty,
      empty,
    ]);
    const instCullPl = await backend.pipelineLayouts.getOrCreate([instCullLayout, empty, empty, empty]);
    const nodeCullPl = await backend.pipelineLayouts.getOrCreate([
      nodeCullLayout,
      stepLayout,
      empty,
      empty,
    ]);
    const clusterCullPl = await backend.pipelineLayouts.getOrCreate([
      clusterCullLayout,
      empty,
      empty,
      empty,
    ]);
    const allocPhasePl = await backend.pipelineLayouts.getOrCreate([
      hzbBinLayout,
      allocIndirectLayout,
      empty,
      empty,
    ]);
    const scatterPhasePl = await backend.pipelineLayouts.getOrCreate([hzbBinLayout, empty, empty, empty]);

    const resetPostAndPreparePipeline = await acquireComp(
      resetPostAndPreparePl,
      dispatchMod,
      'resetPostAndPrepare'
    );
    const resetMainPipeline = await acquireComp(resetMainPl, dispatchMod, 'resetMainHeaders');
    const prepDispatchPipeline = await acquireComp(prepDispatchPl, dispatchMod, 'prepareStageDispatches');
    const cullInstMainPipeline = await acquireComp(instCullPl, instCullMod, 'cullInstancesMain');
    const seedPostPipeline = await acquireComp(instCullPl, instCullMod, 'seedPostTraversal');
    const nodeCullMainPipeline = await acquireComp(nodeCullPl, nodeCullMod, 'nodeCullMain');
    const nodeCullPostPipeline = await acquireComp(nodeCullPl, nodeCullMod, 'nodeCullPost');
    const clusterCullMainPipeline = await acquireComp(clusterCullPl, clusterCullMod, 'cullClustersMain');
    const postAndGlassCullPipeline = await acquireComp(clusterCullPl, clusterCullMod, 'cullPostAndGlass');
    const allocPhasePipeline = await acquireComp(allocPhasePl, hzbBinMod, 'allocatePhaseBins');
    const scatterPhasePipeline = await acquireComp(scatterPhasePl, hzbBinMod, 'scatterPhaseBins');
    const allocPostAndGlassPipeline = await acquireComp(
      allocPhasePl,
      hzbBinMod,
      'allocatePostAndGlassBins'
    );
    const scatterPostAndGlassPipeline = await acquireComp(
      scatterPhasePl,
      hzbBinMod,
      'scatterPostAndGlassBins'
    );

    return {
      resetBothQueuesLayout,
      resetMainLayout,
      prepDispatchLayout,
      instCullLayout,
      nodeCullLayout,
      clusterCullLayout,
      hzbBinLayout,
      allocIndirectLayout,
      stepLayout,
      modules,
      resetPostAndPreparePipeline,
      resetMainPipeline,
      prepDispatchPipeline,
      cullInstMainPipeline,
      seedPostPipeline,
      nodeCullMainPipeline,
      nodeCullPostPipeline,
      clusterCullMainPipeline,
      postAndGlassCullPipeline,
      allocPhasePipeline,
      scatterPhasePipeline,
      allocPostAndGlassPipeline,
      scatterPostAndGlassPipeline,
    };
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

export function releaseNaniteCullPipelines(
  backend: WebGPUBackend,
  compiled: NaniteCullCompiledPipelines
): void {
  backend.pipelineCompiler.release(compiled.resetPostAndPreparePipeline);
  backend.pipelineCompiler.release(compiled.resetMainPipeline);
  backend.pipelineCompiler.release(compiled.prepDispatchPipeline);
  backend.pipelineCompiler.release(compiled.cullInstMainPipeline);
  backend.pipelineCompiler.release(compiled.seedPostPipeline);
  backend.pipelineCompiler.release(compiled.nodeCullMainPipeline);
  backend.pipelineCompiler.release(compiled.nodeCullPostPipeline);
  backend.pipelineCompiler.release(compiled.clusterCullMainPipeline);
  backend.pipelineCompiler.release(compiled.postAndGlassCullPipeline);
  backend.pipelineCompiler.release(compiled.allocPhasePipeline);
  backend.pipelineCompiler.release(compiled.scatterPhasePipeline);
  backend.pipelineCompiler.release(compiled.allocPostAndGlassPipeline);
  backend.pipelineCompiler.release(compiled.scatterPostAndGlassPipeline);
  for (const m of compiled.modules) {
    backend.shaderCompiler.release(m);
  }
}

export function createNaniteCullBaseBindGroups(
  device: GPUDevice,
  compiled: NaniteCullCompiledPipelines,
  cullUniformEntry: GPUBufferBinding,
  hzbBinUniformBuffer: GPUBuffer,
  workArenaBuffer: GPUBuffer,
  visibleInstancesBuffer: GPUBuffer,
  indirectArgsBuffer: GPUBuffer,
  hzbStateBuffer: GPUBuffer,
  clusterDirectoryBuffer: GPUBuffer,
  instancesBuffer: GPUBuffer,
  binWordsBuffer: GPUBuffer,
  binnedRefsBuffer: GPUBuffer
): {
  readonly resetMainGroup: GPUBindGroup;
  readonly prepDispatchMainGroup: GPUBindGroup;
  readonly hzbBinGroup: GPUBindGroup;
} {
  const resetMainGroup = device.createBindGroup({
    label: 'nanite reset main headers',
    layout: compiled.resetMainLayout.layout,
    entries: [
      { binding: 0, resource: { buffer: workArenaBuffer } },
      { binding: 1, resource: { buffer: visibleInstancesBuffer } },
    ],
  });
  const prepDispatchMainGroup = device.createBindGroup({
    label: 'nanite prep stage dispatch',
    layout: compiled.prepDispatchLayout.layout,
    entries: [
      { binding: 0, resource: cullUniformEntry },
      { binding: 1, resource: { buffer: workArenaBuffer } },
      { binding: 2, resource: { buffer: indirectArgsBuffer } },
      { binding: 3, resource: { buffer: hzbStateBuffer } },
    ],
  });
  const hzbBinGroup = device.createBindGroup({
    label: 'nanite hzb bin scatter group',
    layout: compiled.hzbBinLayout.layout,
    entries: [
      {
        binding: 0,
        resource: {
          buffer: hzbBinUniformBuffer,
          offset: 0,
          size: HZB_BIN_UNIFORM_SLICE_BYTES,
        },
      },
      { binding: 1, resource: { buffer: clusterDirectoryBuffer } },
      { binding: 2, resource: { buffer: instancesBuffer } },
      { binding: 3, resource: { buffer: hzbStateBuffer } },
      { binding: 4, resource: { buffer: workArenaBuffer } },
      { binding: 5, resource: { buffer: binWordsBuffer } },
      { binding: 6, resource: { buffer: binnedRefsBuffer } },
    ],
  });
  return { resetMainGroup, prepDispatchMainGroup, hzbBinGroup };
}

export function createNaniteCullPyramidBindGroups(
  device: GPUDevice,
  compiled: NaniteCullCompiledPipelines,
  cullUniformEntry: GPUBufferBinding,
  instanceCullsBuffer: GPUBuffer,
  staticSceneBuffer: GPUBuffer,
  transformsBuffer: GPUBuffer,
  residencyBuffer: GPUBuffer,
  selectionStateBuffer: GPUBuffer,
  dynNodeBoundsBuffer: GPUBuffer,
  visInstBuf: GPUBuffer,
  qA: GPUBuffer,
  qB: GPUBuffer,
  workArenaBuffer: GPUBuffer,
  pyramidView: GPUTextureView
): {
  readonly instCullGroup: GPUBindGroup;
  readonly nodeCullABGroup: GPUBindGroup;
  readonly nodeCullBAGroup: GPUBindGroup;
} {
  const instCullGroup = device.createBindGroup({
    label: 'nanite instance cull group',
    layout: compiled.instCullLayout.layout,
    entries: [
      { binding: 0, resource: cullUniformEntry },
      { binding: 1, resource: { buffer: instanceCullsBuffer } },
      { binding: 2, resource: { buffer: staticSceneBuffer } },
      { binding: 3, resource: { buffer: transformsBuffer } },
      { binding: 4, resource: { buffer: visInstBuf } },
      { binding: 5, resource: { buffer: qA } },
      { binding: 6, resource: { buffer: workArenaBuffer } },
      { binding: 7, resource: pyramidView },
      { binding: 8, resource: { buffer: dynNodeBoundsBuffer } },
    ],
  });

  const makeNodeGroup = (inQueue: GPUBuffer, outQueue: GPUBuffer, label: string) =>
    device.createBindGroup({
      label,
      layout: compiled.nodeCullLayout.layout,
      entries: [
        { binding: 0, resource: cullUniformEntry },
        { binding: 1, resource: { buffer: inQueue } },
        { binding: 2, resource: { buffer: outQueue } },
        { binding: 3, resource: { buffer: visInstBuf } },
        { binding: 4, resource: { buffer: staticSceneBuffer } },
        { binding: 5, resource: { buffer: residencyBuffer } },
        { binding: 6, resource: { buffer: workArenaBuffer } },
        { binding: 7, resource: { buffer: selectionStateBuffer } },
        { binding: 8, resource: pyramidView },
        { binding: 9, resource: { buffer: dynNodeBoundsBuffer } },
      ],
    });

  return {
    instCullGroup,
    nodeCullABGroup: makeNodeGroup(qA, qB, 'nanite node cull A->B'),
    nodeCullBAGroup: makeNodeGroup(qB, qA, 'nanite node cull B->A'),
  };
}

export function createNaniteClusterCullBindGroup(
  device: GPUDevice,
  compiled: NaniteCullCompiledPipelines,
  cullUniformEntry: GPUBufferBinding,
  visInstBuf: GPUBuffer,
  staticSceneBuffer: GPUBuffer,
  residencyBuffer: GPUBuffer,
  clusterDirectoryBuffer: GPUBuffer,
  workArenaBuffer: GPUBuffer,
  hzbStateBuffer: GPUBuffer,
  selectionStateBuffer: GPUBuffer,
  pyramidView: GPUTextureView,
  styleArena: GPUBuffer
): GPUBindGroup {
  return device.createBindGroup({
    label: 'nanite cluster cull group',
    layout: compiled.clusterCullLayout.layout,
    entries: [
      { binding: 0, resource: cullUniformEntry },
      { binding: 1, resource: { buffer: visInstBuf } },
      { binding: 2, resource: { buffer: staticSceneBuffer } },
      { binding: 3, resource: { buffer: residencyBuffer } },
      { binding: 4, resource: { buffer: clusterDirectoryBuffer } },
      { binding: 5, resource: { buffer: workArenaBuffer } },
      { binding: 6, resource: { buffer: hzbStateBuffer } },
      { binding: 7, resource: { buffer: selectionStateBuffer } },
      { binding: 8, resource: pyramidView },
      { binding: 9, resource: { buffer: styleArena } },
    ],
  });
}
