import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { GpuBufferManager, ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import { encodePositionHighLow } from '../../../gpu/coordinates/encodePositionHighLow.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import highLowCode from '../../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import type { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import type { NaniteHzbPyramid } from './NaniteHzbPyramid.js';
import type { NanitePagePool } from './NanitePagePool.js';
import type { NaniteRasterSceneBindings } from './NaniteRasterPass.js';
import type { NaniteSceneTable } from './NaniteSceneTable.js';
import {
  NANITE_BINS_PER_BANK,
  NANITE_DEFAULT_CANDIDATE_CLUSTER_CAPACITY,
  NANITE_DEFAULT_NODE_QUEUE_CAPACITY,
  NANITE_DEFAULT_OCCLUDED_INSTANCE_CAPACITY,
  NANITE_DEFAULT_VISIBLE_CLUSTER_CAPACITY,
  NANITE_DISPATCH_RECORD_COUNT,
  NANITE_HZB_STATE_HEADER_WORDS,
  NANITE_INDIRECT_RECORD_BYTES,
  NANITE_MAX_TRAVERSAL_DISPATCHES,
  NANITE_MAX_VISIBLE_CAPACITY_PER_PHASE,
  NANITE_NODE_CULL_DEFAULT_GROUP_BUDGET,
  NANITE_NODE_QUEUE_PAYLOAD_WORDS,
  NANITE_PHASE_COUNT,
  NANITE_VISIBLE_INSTANCE_WORDS,
} from './NaniteLimits.js';
import hzbSampleCode from './shaders/naniteHzbSample.wgsl';
import dispatchCode from './shaders/naniteCullDispatch.wgsl';
import instanceCullCode from './shaders/naniteInstanceCull.wgsl';
import nodeCullCode from './shaders/naniteNodeCull.wgsl';
import clusterCullCode from './shaders/naniteClusterCull.wgsl';
import hzbBinCode from './shaders/naniteHzbBin.wgsl';

export interface NaniteCullPlane {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;
}

export interface NaniteCullViewInput {
  readonly cameraPositionWC: { readonly x: number; readonly y: number; readonly z: number };
  readonly forwardWC: { readonly x: number; readonly y: number; readonly z: number };
  readonly planes: readonly NaniteCullPlane[];
  readonly near: number;
  readonly projectionY: number;
  readonly physicalHeight: number;
  readonly maximumPixelsPerEdge: number;
  readonly hysteresis: number;
  readonly orthographic?: boolean;
  readonly includeResidentDemand?: boolean;
  readonly commitHistory?: boolean;
  readonly currentRelativeViewProjection?: ArrayLike<number>;
  readonly currentCameraWC?: { readonly x: number; readonly y: number; readonly z: number };
}

export interface NaniteCullPipelineOptions {
  readonly maxBanks: number;
  readonly initialVisibleCapacity?: number;
  readonly initialNodeQueueCapacity?: number;
  readonly initialCandidateCapacity?: number;
  readonly groupBudget?: number;
}

export interface NaniteHzbViewParams {
  readonly relativeViewProjection: ArrayLike<number>;
  readonly cameraWC: { readonly x: number; readonly y: number; readonly z: number };
  readonly depthWidth: number;
  readonly depthHeight: number;
  readonly historyValid: boolean;
}

export interface NaniteExplodeCullParams {
  readonly enabled: boolean;
  readonly mode: 0 | 1 | 2;
  readonly progress: number;
  readonly radius: number;
  readonly spin: number;
  readonly scale: number;
  readonly originEcef: readonly [number, number, number];
  readonly upEcef: readonly [number, number, number];
  readonly layerHeightScale: number;
  readonly manualExpandMeters: number;
  /** True when GPU dynamic node bounds did not move since the previous frame (safe for Main-Pass HZB). */
  readonly dynNodeBoundsPrevSame?: boolean;
  /** True when a custom transform program uses 'refit' or 'unbounded' fallback for non-refit / mixed clusters. */
  readonly customUnboundedFallback?: boolean;
}

const CULL_UNIFORM_STRIDE = 768;
const CULL_UNIFORM_SLICE_BYTES = 576;
const HZB_BIN_UNIFORM_STRIDE = 256;
const HZB_BIN_UNIFORM_SLICE_BYTES = 96;
const WORK_ARENA_HEADER_WORDS = 32;
export const NANITE_MAX_OUTLINE_CLUSTERS = 8192;
const INITIAL_VISIBLE_INSTANCE_CAPACITY = 4096;
const DEPTH_READ_SLOT_COUNT = 3;
const WORK_ARENA_READBACK_WORDS = 24;
const WORK_ARENA_READBACK_BYTES = WORK_ARENA_READBACK_WORDS * 4;
const DEPTH_SHRINK_INITIAL_FRAMES = 8;
const DEPTH_SHRINK_STEADY_FRAMES = 120;

interface DepthReadSlot {
  readonly backing: ManagedBufferBacking;
  encoded: boolean;
  busy: boolean;
  encodedMainSteps: number;
  encodedPostSteps: number;
  encodedNodeQueueCapacity: number;
  encodedCandidateCapacity: number;
  maxMainSteps: number;
  maxPostSteps: number;
  rawDepth: number;
  hasStopDescent: boolean;
  dynamicTraversal: boolean;
}

function writeMat4(floats: Float32Array, wordOffset: number, m: ArrayLike<number>): void {
  for (let i = 0; i < 16; i++) {
    floats[wordOffset + i] = m[i]!;
  }
}

/**
 * UE5.9-style multi-level indirect hierarchy traversal and Two-Pass Reverse-Z HZB pipeline.
 * Runs instance -> adaptive 1..3-level node -> cluster culling and 3-phase indirect bin scatter.
 */
export class NaniteCullPipeline {
  readonly maxBins: number;
  private readonly _groupBudget: number;
  private _visibleCapacity: number;
  private _nodeQueueCapacity: number;
  private _candidateCapacity: number;
  private readonly _occInstCapacity = NANITE_DEFAULT_OCCLUDED_INSTANCE_CAPACITY;
  private _visInstCapacity = INITIAL_VISIBLE_INSTANCE_CAPACITY;
  private _capacityRevision = 0;
  private _historyParity: 0 | 1 = 0;
  private _hasCommittedHistory = false;

  private readonly _cullUniformBacking: ManagedBufferBacking;
  private readonly _hzbBinUniformBacking: ManagedBufferBacking;
  private readonly _stepUniformBacking: ManagedBufferBacking;
  private readonly _hzbStateBacking: ManagedBufferBacking;
  private _nodeQueueABacking: ManagedBufferBacking;
  private _nodeQueueBBacking: ManagedBufferBacking;
  private _visibleInstancesBacking: ManagedBufferBacking;
  private _workArenaBacking: ManagedBufferBacking;
  private readonly _binWordsBacking: ManagedBufferBacking;
  private _binnedRefsBacking: ManagedBufferBacking;
  private readonly _indirectArgsBacking: ManagedBufferBacking;
  private readonly _dummyStyleArenaBacking: ManagedBufferBacking;

  private readonly _cullBytes = new ArrayBuffer(CULL_UNIFORM_SLICE_BYTES);
  private readonly _cullFloats = new Float32Array(this._cullBytes);
  private readonly _cullWords = new Uint32Array(this._cullBytes);
  private readonly _cullBitView = new DataView(this._cullBytes);
  private readonly _binBytes = new ArrayBuffer(HZB_BIN_UNIFORM_SLICE_BYTES);
  private readonly _binWordsArr = new Uint32Array(this._binBytes);
  private readonly _camHigh = [0, 0, 0, 0];
  private readonly _camLow = [0, 0, 0, 0];
  private readonly _hzbStateWords: number;

  private _occInstsWord = 0;
  private _occNodesWord = 0;
  private _mainCandWord = 0;
  private _postCandWord = 0;
  private _acceptedWord = 0;
  private _glassCandWord = 0;
  private _glassAcceptedWord = 0;
  private _outlineRefsWord = 0;

  private readonly _depthReadRing: DepthReadSlot[];
  private _mainStepBudget = NANITE_MAX_TRAVERSAL_DISPATCHES;
  private _postStepBudget = NANITE_MAX_TRAVERSAL_DISPATCHES;
  private _lastRawDepth = 0;
  private _lastHasStopDescent = false;
  private _mainWindowMax = 0;
  private _postWindowMax = 0;
  private _depthWindowFrames = 0;
  private _shrinkThreshold = DEPTH_SHRINK_INITIAL_FRAMES;
  private _pendingMainSteps = 0;
  private _pendingMaxMainSteps = 1;
  private _pendingRawDepth = 1;
  private _pendingHasStopDescent = false;
  private _pendingHistoryValid = false;
  private _pendingDynamicTraversal = false;
  private _lastActiveInstanceRev = -1;
  private _lastResidencyRev = -1;
  private _lastSpatialTransformRev = -1;
  private _traversalRetryNeeded = false;
  private _traversalTruncationCount = 0;

  private _cachedPool: NanitePagePool | undefined;
  private _cachedScene: NaniteSceneTable | undefined;
  private _cachedPoolRev = -1;
  private _cachedSceneRev = -1;
  private _cachedCapRev = -1;
  private _cachedPyramidView: GPUTextureView | undefined;
  private _cachedStyleArena: GPUBuffer | undefined;

  private _resetMainGroup: GPUBindGroup | undefined;
  private _resetBothQueuesGroup: GPUBindGroup;
  private readonly _stepUniformGroup: GPUBindGroup;
  private _prepDispatchMainGroup: GPUBindGroup | undefined;
  private _instCullGroup: GPUBindGroup | undefined;
  private _nodeCullABGroup: GPUBindGroup | undefined;
  private _nodeCullBAGroup: GPUBindGroup | undefined;
  private _clusterCullGroup: GPUBindGroup | undefined;
  private _hzbBinGroup: GPUBindGroup | undefined;
  private readonly _allocIndirectBindGroup: GPUBindGroup;
  private _destroyed = false;

  private constructor(
    readonly backend: WebGPUBackend,
    private readonly _manager: GpuBufferManager,
    maxBanks: number,
    groupBudget: number,
    initialVisibleCapacity: number,
    initialNodeQueueCapacity: number,
    initialCandidateCapacity: number,
    hzbStateWords: number,
    private readonly _resetBothQueuesLayout: BindGroupLayoutRecord,
    private readonly _resetMainLayout: BindGroupLayoutRecord,
    private readonly _prepDispatchLayout: BindGroupLayoutRecord,
    private readonly _instCullLayout: BindGroupLayoutRecord,
    private readonly _nodeCullLayout: BindGroupLayoutRecord,
    private readonly _clusterCullLayout: BindGroupLayoutRecord,
    private readonly _hzbBinLayout: BindGroupLayoutRecord,
    allocIndirectLayout: BindGroupLayoutRecord,
    stepLayout: BindGroupLayoutRecord,
    private readonly _modules: readonly ShaderModuleHandle[],
    private readonly _resetPostAndPreparePipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _resetMainPipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _prepDispatchPipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _cullInstMainPipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _seedPostPipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _nodeCullMainPipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _nodeCullPostPipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _clusterCullMainPipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _postAndGlassCullPipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _allocPhasePipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _scatterPhasePipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _allocPostAndGlassPipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _scatterPostAndGlassPipeline: PipelineHandle<GPUComputePipeline>,
    cullUniformBacking: ManagedBufferBacking,
    hzbBinUniformBacking: ManagedBufferBacking,
    stepUniformBacking: ManagedBufferBacking,
    hzbStateBacking: ManagedBufferBacking,
    nodeQueueABacking: ManagedBufferBacking,
    nodeQueueBBacking: ManagedBufferBacking,
    visibleInstancesBacking: ManagedBufferBacking,
    workArenaBacking: ManagedBufferBacking,
    binWordsBacking: ManagedBufferBacking,
    binnedRefsBacking: ManagedBufferBacking,
    indirectArgsBacking: ManagedBufferBacking,
    dummyStyleArenaBacking: ManagedBufferBacking,
    depthReadBackings: readonly ManagedBufferBacking[]
  ) {
    this.maxBins = maxBanks * NANITE_BINS_PER_BANK;
    this._groupBudget = groupBudget;
    this._visibleCapacity = initialVisibleCapacity;
    this._nodeQueueCapacity = initialNodeQueueCapacity;
    this._candidateCapacity = initialCandidateCapacity;
    this._hzbStateWords = hzbStateWords;
    this._cullUniformBacking = cullUniformBacking;
    this._hzbBinUniformBacking = hzbBinUniformBacking;
    this._stepUniformBacking = stepUniformBacking;
    this._hzbStateBacking = hzbStateBacking;
    this._nodeQueueABacking = nodeQueueABacking;
    this._nodeQueueBBacking = nodeQueueBBacking;
    this._visibleInstancesBacking = visibleInstancesBacking;
    this._workArenaBacking = workArenaBacking;
    this._binWordsBacking = binWordsBacking;
    this._binnedRefsBacking = binnedRefsBacking;
    this._indirectArgsBacking = indirectArgsBacking;
    this._dummyStyleArenaBacking = dummyStyleArenaBacking;
    this._depthReadRing = depthReadBackings.map((backing) => ({
      backing,
      encoded: false,
      busy: false,
      encodedMainSteps: 0,
      encodedPostSteps: 0,
      encodedNodeQueueCapacity: initialNodeQueueCapacity,
      encodedCandidateCapacity: initialCandidateCapacity,
      maxMainSteps: 1,
      maxPostSteps: 1,
      rawDepth: 1,
      hasStopDescent: false,
      dynamicTraversal: false,
    }));
    this._recomputeArenaOffsets();

    const device = backend.device;
    this._allocIndirectBindGroup = device.createBindGroup({
      label: 'nanite bin indirect args group',
      layout: allocIndirectLayout.layout,
      entries: [{ binding: 0, resource: { buffer: indirectArgsBacking.resource.resource! } }],
    });
    this._resetBothQueuesGroup = device.createBindGroup({
      label: 'nanite reset both node queues',
      layout: _resetBothQueuesLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: nodeQueueABacking.resource.resource! } },
        { binding: 1, resource: { buffer: nodeQueueBBacking.resource.resource! } },
      ],
    });
    this._stepUniformGroup = device.createBindGroup({
      label: 'nanite traversal step group',
      layout: stepLayout.layout,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: stepUniformBacking.resource.resource!,
            offset: 0,
            size: 16,
          },
        },
      ],
    });
  }

  static async create(
    backend: WebGPUBackend,
    options: NaniteCullPipelineOptions
  ): Promise<NaniteCullPipeline> {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('NaniteCullPipeline requires an initialized Backend buffer manager.');
    }
    if (!Number.isInteger(options.maxBanks) || options.maxBanks < 1 || options.maxBanks > 255) {
      throw new RangeError('NaniteCullPipeline maxBanks must be an integer in 1..255.');
    }
    const visibleCap = options.initialVisibleCapacity ?? NANITE_DEFAULT_VISIBLE_CLUSTER_CAPACITY;
    const nodeCap = options.initialNodeQueueCapacity ?? NANITE_DEFAULT_NODE_QUEUE_CAPACITY;
    const candCap = options.initialCandidateCapacity ?? NANITE_DEFAULT_CANDIDATE_CLUSTER_CAPACITY;
    const groupBudget = options.groupBudget ?? NANITE_NODE_CULL_DEFAULT_GROUP_BUDGET;
    if (
      !Number.isInteger(visibleCap) ||
      visibleCap < 1 ||
      !Number.isInteger(nodeCap) ||
      nodeCap < 1 ||
      !Number.isInteger(candCap) ||
      candCap < 1 ||
      !Number.isInteger(groupBudget) ||
      groupBudget < 1
    ) {
      throw new RangeError('NaniteCullPipeline capacities and groupBudget must be positive integers.');
    }
    if (visibleCap > NANITE_MAX_VISIBLE_CAPACITY_PER_PHASE) {
      throw new RangeError(
        `NaniteCullPipeline initialVisibleCapacity (${visibleCap}) exceeds 21-bit VisBuffer per-phase limit (${NANITE_MAX_VISIBLE_CAPACITY_PER_PHASE}).`
      );
    }

    const maxBins = options.maxBanks * NANITE_BINS_PER_BANK;
    const modules: ShaderModuleHandle[] = [];
    const pipelines: PipelineHandle<GPUComputePipeline>[] = [];
    const backings: ManagedBufferBacking[] = [];

    const alloc = (label: string, size: number, usage: GPUBufferUsageFlags): ManagedBufferBacking => {
      const res = manager.tryCreateBacking({ label, size, usage });
      if ('reason' in res) {
        throw new RangeError(`NaniteCullPipeline backing rejected (${label}): ${res.reason}`, {
          cause: res,
        });
      }
      backings.push(res);
      return res;
    };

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
      const resetMainGroup2Layout = await backend.bindGroupLayouts.getOrCreate({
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
        dispatchCode
      );
      const instCullMod = await acquireMod(
        'naniteUnified.instanceCull',
        ['cullInstancesMain', 'seedPostTraversal'],
        highLowCode + hzbSampleCode + instanceCullCode
      );
      const nodeCullMod = await acquireMod(
        'naniteUnified.nodeCull',
        ['nodeCullMain', 'nodeCullPost'],
        hzbSampleCode + nodeCullCode
      );
      const clusterCullMod = await acquireMod(
        'naniteUnified.clusterCull',
        ['cullClustersMain', 'cullPostAndGlass'],
        hzbSampleCode + clusterCullCode
      );
      const hzbBinMod = await acquireMod(
        'naniteUnified.hzbBin',
        ['allocatePhaseBins', 'scatterPhaseBins', 'allocatePostAndGlassBins', 'scatterPostAndGlassBins'],
        hzbBinCode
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
        resetMainGroup2Layout,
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

      const hzbStateWords = NANITE_HZB_STATE_HEADER_WORDS + maxBins * NANITE_PHASE_COUNT * 2;
      const arenaWords = _computeArenaWords(
        NANITE_DEFAULT_OCCLUDED_INSTANCE_CAPACITY,
        nodeCap,
        candCap,
        visibleCap
      );
      const queueBytes = (NANITE_NODE_QUEUE_PAYLOAD_WORDS + nodeCap * 2) * 4;

      const cullUniformBacking = alloc(
        'nanite cull uniform',
        CULL_UNIFORM_STRIDE * 2,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      const hzbBinUniformBacking = alloc(
        'nanite hzb bin uniform',
        HZB_BIN_UNIFORM_STRIDE * NANITE_PHASE_COUNT,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      const stepUniformBacking = alloc(
        'nanite traversal step uniforms',
        NANITE_MAX_TRAVERSAL_DISPATCHES * 256,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      const stepWords = new Uint32Array(NANITE_MAX_TRAVERSAL_DISPATCHES * 64);
      for (let level = 0; level < NANITE_MAX_TRAVERSAL_DISPATCHES; level++) {
        stepWords[level * 64] = level * 16;
        stepWords[level * 64 + 1] = (level + 1) * 16;
        stepWords[level * 64 + 2] = level + 1;
      }
      backend.device.queue.writeBuffer(stepUniformBacking.resource.resource!, 0, stepWords);
      const hzbStateBacking = alloc(
        'nanite hzb state',
        hzbStateWords * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      );
      const nodeQueueABacking = alloc(
        'nanite node queue A',
        queueBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      );
      const nodeQueueBBacking = alloc(
        'nanite node queue B',
        queueBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      );
      const visibleInstancesBacking = alloc(
        'nanite visible instances',
        (16 + INITIAL_VISIBLE_INSTANCE_CAPACITY * NANITE_VISIBLE_INSTANCE_WORDS) * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      );
      const workArenaBacking = alloc(
        'nanite work arena',
        arenaWords * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      );
      const binWordsBacking = alloc(
        'nanite bin words',
        maxBins * NANITE_PHASE_COUNT * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      const binnedRefsBacking = alloc(
        'nanite binned refs',
        visibleCap * NANITE_PHASE_COUNT * 8,
        GPUBufferUsage.STORAGE
      );
      const indirectArgsBacking = alloc(
        'nanite indirect args',
        (maxBins * NANITE_PHASE_COUNT + NANITE_DISPATCH_RECORD_COUNT) * NANITE_INDIRECT_RECORD_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      const dummyStyleArenaBacking = alloc(
        'nanite cull dummy style arena',
        16,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      );
      const depthReadBackings = Array.from({ length: DEPTH_READ_SLOT_COUNT }, () =>
        alloc(
          'nanite depth readback',
          WORK_ARENA_READBACK_BYTES,
          GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
        )
      );

      return new NaniteCullPipeline(
        backend,
        manager,
        options.maxBanks,
        groupBudget,
        visibleCap,
        nodeCap,
        candCap,
        hzbStateWords,
        resetBothQueuesLayout,
        resetMainGroup2Layout,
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
        cullUniformBacking,
        hzbBinUniformBacking,
        stepUniformBacking,
        hzbStateBacking,
        nodeQueueABacking,
        nodeQueueBBacking,
        visibleInstancesBacking,
        workArenaBacking,
        binWordsBacking,
        binnedRefsBacking,
        indirectArgsBacking,
        dummyStyleArenaBacking,
        depthReadBackings
      );
    } catch (error) {
      for (const p of pipelines) {
        backend.pipelineCompiler.release(p);
      }
      for (const m of modules) {
        backend.shaderCompiler.release(m);
      }
      for (const b of backings) {
        manager.releaseBacking(b);
      }
      throw error;
    }
  }

  get maxVisibleClusters(): number {
    return this._visibleCapacity;
  }

  get bindingRevision(): number {
    return this._capacityRevision;
  }

  get binWordsBuffer(): GPUBuffer {
    return this._binWordsBacking.resource.resource!;
  }

  get binnedRefsBuffer(): GPUBuffer {
    return this._binnedRefsBacking.resource.resource!;
  }

  get indirectArgsBuffer(): GPUBuffer {
    return this._indirectArgsBacking.resource.resource!;
  }

  get hzbStateBuffer(): GPUBuffer {
    return this._hzbStateBacking.resource.resource!;
  }

  get workArenaBuffer(): GPUBuffer {
    return this._workArenaBacking.resource.resource!;
  }

  get hzbRefreshDispatchOffsetBytes(): number {
    return (this.maxBins * NANITE_PHASE_COUNT + 6) * NANITE_INDIRECT_RECORD_BYTES;
  }

  /** Indirect draw args slot (vertexCount=384, instanceCount=outlineClusters, 0, 0) written by allocatePhaseBins(0). */
  get outlineDrawIndirectOffsetBytes(): number {
    return (this.maxBins * NANITE_PHASE_COUNT + 12) * NANITE_INDIRECT_RECORD_BYTES;
  }

  /** 0-based word offset in workArena.data holding packed (clusterSlot, instanceId) pairs for outlined clusters. */
  get outlineRefsDataWordOffset(): number {
    return this._outlineRefsWord;
  }

  /** Absolute word offset from start of workArenaBuffer (including 32-word header). */
  get outlineRefsBufferWordOffset(): number {
    return WORK_ARENA_HEADER_WORDS + this._outlineRefsWord;
  }

  get mainStepBudget(): number {
    return this._mainStepBudget;
  }

  get postStepBudget(): number {
    return this._postStepBudget;
  }

  get nodeQueueCapacity(): number {
    return this._nodeQueueCapacity;
  }

  get candidateCapacity(): number {
    return this._candidateCapacity;
  }

  get traversalTruncationCount(): number {
    return this._traversalTruncationCount;
  }

  /**
   * Return whether the most recent async traversal watermark detected truncation and clear the flag.
   */
  consumeTraversalRetryNeeded(): boolean {
    const needed = this._traversalRetryNeeded;
    this._traversalRetryNeeded = false;
    return needed;
  }

  /**
   * Kick off or discard the encoded GPU traversal depth watermark readback once frame submission finishes.
   */
  settleDepthReadback(submitted: boolean): void {
    for (const slot of this._depthReadRing) {
      if (!slot.encoded) {
        continue;
      }
      slot.encoded = false;
      if (!submitted || this._destroyed) {
        continue;
      }
      const buf = slot.backing.resource.resource;
      if (buf === undefined) {
        continue;
      }
      slot.busy = true;
      buf.mapAsync(1, 0, WORK_ARENA_READBACK_BYTES).then(
        () => {
          try {
            if (this._destroyed) {
              return;
            }
            const w = new Uint32Array(buf.getMappedRange(0, WORK_ARENA_READBACK_BYTES));
            const mainCandCount = w[3]!;
            const postCandCount = w[7]!;
            const occNodeCount = w[15]!;
            const candOverflow = w[17]!;
            const nodeQueueOverflow = w[18]!;
            const occNodeOverflow = w[19]!;
            if (candOverflow > 0 || nodeQueueOverflow > 0 || occNodeOverflow > 0) {
              const reqCands =
                candOverflow > 0
                  ? Math.max(
                      slot.encodedCandidateCapacity + candOverflow,
                      mainCandCount,
                      postCandCount
                    )
                  : this._candidateCapacity;
              const reqNodes =
                nodeQueueOverflow > 0 || occNodeOverflow > 0
                  ? Math.max(slot.encodedNodeQueueCapacity * 2, occNodeCount + occNodeOverflow)
                  : this._nodeQueueCapacity;
              try {
                if (this.ensureVisibleCapacity(this._visibleCapacity, reqNodes, reqCands)) {
                  this._traversalRetryNeeded = true;
                  this._mainWindowMax = 0;
                  this._postWindowMax = 0;
                  this._depthWindowFrames = 0;
                  this._shrinkThreshold = DEPTH_SHRINK_STEADY_FRAMES;
                }
              } catch {
                // Bound growth gracefully if device storage buffer limits are reached.
              }
            }
            if (slot.rawDepth !== this._lastRawDepth || slot.hasStopDescent !== this._lastHasStopDescent) {
              return;
            }
            const mainOut = w[20]!;
            const postOut = w[21]!;
            const mainTrunc = mainOut >= slot.encodedMainSteps;
            const postTrunc = postOut >= slot.encodedPostSteps;
            if (mainTrunc || postTrunc) {
              if (mainTrunc) {
                this._mainStepBudget = slot.maxMainSteps;
              }
              if (postTrunc) {
                this._postStepBudget = slot.maxPostSteps;
              }
              this._traversalRetryNeeded = true;
              this._traversalTruncationCount++;
              this._mainWindowMax = 0;
              this._postWindowMax = 0;
              this._depthWindowFrames = 0;
              this._shrinkThreshold = DEPTH_SHRINK_STEADY_FRAMES;
              return;
            }
            if (slot.dynamicTraversal) {
              return;
            }
            this._mainWindowMax = Math.max(this._mainWindowMax, mainOut + 1);
            this._postWindowMax = Math.max(this._postWindowMax, postOut + 1);
            this._depthWindowFrames++;
            if (this._depthWindowFrames >= this._shrinkThreshold) {
              this._mainStepBudget = Math.min(slot.maxMainSteps, Math.max(1, this._mainWindowMax));
              this._postStepBudget = Math.min(slot.maxPostSteps, Math.max(1, this._postWindowMax));
              this._mainWindowMax = 0;
              this._postWindowMax = 0;
              this._depthWindowFrames = 0;
            }
          } finally {
            if (!this._destroyed) {
              buf.unmap();
            }
            slot.busy = false;
          }
        },
        () => {
          slot.busy = false;
        }
      );
    }
  }

  settleHistoryCommit(committed: boolean): void {
    if (committed) {
      this._historyParity = this._historyParity === 0 ? 1 : 0;
      this._hasCommittedHistory = true;
    }
  }

  invalidateCommittedHistory(): void {
    this._hasCommittedHistory = false;
  }

  ensureVisibleCapacity(
    requiredVisible: number,
    requiredNodes = this._nodeQueueCapacity,
    requiredCandidates = this._candidateCapacity
  ): boolean {
    this._requireAlive();
    if (!Number.isInteger(requiredVisible) || requiredVisible < 1) {
      throw new RangeError('Required visible capacity must be a positive integer.');
    }
    const growVisible = requiredVisible > this._visibleCapacity;
    const growNodes = requiredNodes > this._nodeQueueCapacity;
    const growCands = requiredCandidates > this._candidateCapacity;
    if (!growVisible && !growNodes && !growCands) {
      return false;
    }

    if (requiredVisible > NANITE_MAX_VISIBLE_CAPACITY_PER_PHASE) {
      throw new RangeError(
        `NaniteCullPipeline visibleCapacity (${requiredVisible}) exceeds 21-bit VisBuffer per-phase limit (${NANITE_MAX_VISIBLE_CAPACITY_PER_PHASE}).`
      );
    }

    let nextVisible = this._visibleCapacity;
    while (nextVisible < requiredVisible) {
      nextVisible = Math.min(nextVisible * 2, NANITE_MAX_VISIBLE_CAPACITY_PER_PHASE);
    }
    let nextNodes = this._nodeQueueCapacity;
    while (nextNodes < requiredNodes) {
      nextNodes *= 2;
    }
    let nextCands = this._candidateCapacity;
    while (nextCands < requiredCandidates) {
      nextCands *= 2;
    }

    const allocated: ManagedBufferBacking[] = [];
    const limits = this.backend.device.limits;
    const maxStorageBytes = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
    const create = (label: string, size: number, usage: GPUBufferUsageFlags): ManagedBufferBacking => {
      if (size > maxStorageBytes) {
        for (const b of allocated) {
          this._manager.releaseBacking(b);
        }
        throw new RangeError(
          `NaniteCullPipeline growth (${label}, ${size} B) exceeds device storage binding limit (${maxStorageBytes} B).`
        );
      }
      const res = this._manager.tryCreateBacking({ label, size, usage });
      if ('reason' in res) {
        for (const b of allocated) {
          this._manager.releaseBacking(b);
        }
        throw new RangeError(`NaniteCullPipeline growth rejected (${label}): ${res.reason}`, { cause: res });
      }
      allocated.push(res);
      return res;
    };

    const nextBinned = growVisible
      ? create('nanite binned refs', nextVisible * NANITE_PHASE_COUNT * 8, GPUBufferUsage.STORAGE)
      : undefined;
    const nextArena = create(
      'nanite work arena',
      _computeArenaWords(this._occInstCapacity, nextNodes, nextCands, nextVisible) * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    const queueBytes = (NANITE_NODE_QUEUE_PAYLOAD_WORDS + nextNodes * 2) * 4;
    const nextQueueA = growNodes
      ? create(
          'nanite node queue A',
          queueBytes,
          GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
        )
      : undefined;
    const nextQueueB = growNodes
      ? create(
          'nanite node queue B',
          queueBytes,
          GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
        )
      : undefined;

    if (nextBinned !== undefined) {
      this._manager.releaseBacking(this._binnedRefsBacking);
      this._binnedRefsBacking = nextBinned;
      this._visibleCapacity = nextVisible;
    }
    if (nextQueueA !== undefined && nextQueueB !== undefined) {
      this._manager.releaseBacking(this._nodeQueueABacking);
      this._manager.releaseBacking(this._nodeQueueBBacking);
      this._nodeQueueABacking = nextQueueA;
      this._nodeQueueBBacking = nextQueueB;
      this._nodeQueueCapacity = nextNodes;
      this._resetBothQueuesGroup = this.backend.device.createBindGroup({
        label: 'nanite reset both node queues',
        layout: this._resetBothQueuesLayout.layout,
        entries: [
          { binding: 0, resource: { buffer: nextQueueA.resource.resource! } },
          { binding: 1, resource: { buffer: nextQueueB.resource.resource! } },
        ],
      });
    }
    this._manager.releaseBacking(this._workArenaBacking);
    this._workArenaBacking = nextArena;
    this._candidateCapacity = nextCands;
    this._recomputeArenaOffsets();
    this._capacityRevision++;
    this._invalidateCachedGroups();
    return true;
  }

  /**
   * Clear selection/bin state and run Instance -> Multi-level Node -> Cluster -> Main Binning.
   */
  encodeMainCullAndBin(
    encoder: GPUCommandEncoder,
    pool: NanitePagePool,
    scene: NaniteSceneTable,
    pyramidView: GPUTextureView,
    view: NaniteCullViewInput,
    hzbParams: NaniteHzbViewParams,
    hasGlass: boolean,
    commitHistory = true,
    hasOutlines = false,
    featureBoundExpandMeters = 0,
    featureStyleArena?: GPUBuffer,
    explodeCull?: NaniteExplodeCullParams,
    spatialTransformRevision = 0
  ): void {
    this._requireAlive();
    if (scene.maxBins !== this.maxBins) {
      throw new RangeError('Scene maxBins disagrees with NaniteCullPipeline maxBins.');
    }
    this._validateCullView(view);

    const activeCount = scene.activeInstanceCount;
    const totalBins = Math.min(this.maxBins, pool.banks.length * NANITE_BINS_PER_BANK);
    encoder.clearBuffer(
      scene.selectionStateBuffer,
      0,
      (scene.requestBaseWord + scene.requestHighWaterWords) * 4
    );
    if (commitHistory && scene.historyHighWaterWords > 0) {
      const currHistBase =
        this._historyParity === 0 ? scene.historyBank0BaseWord : scene.historyBank1BaseWord;
      encoder.clearBuffer(scene.selectionStateBuffer, currHistBase * 4, scene.historyHighWaterWords * 4);
    }

    if (activeCount === 0 || totalBins === 0) {
      encoder.clearBuffer(this.hzbStateBuffer, 0, NANITE_HZB_STATE_HEADER_WORDS * 4);
      encoder.clearBuffer(this.indirectArgsBuffer);
      this._pendingMainSteps = 0;
      return;
    }

    this._ensureVisibleInstanceCapacity(activeCount);
    encoder.clearBuffer(this.hzbStateBuffer);
    this._refreshBindGroups(
      pool,
      scene,
      pyramidView,
      featureStyleArena ?? this._dummyStyleArenaBacking.resource.resource!
    );

    const queue = this.backend.device.queue;
    this._writeCullUniformSlice(
      0,
      false,
      view,
      hzbParams,
      activeCount,
      totalBins,
      scene,
      hasGlass,
      commitHistory,
      queue,
      undefined,
      hasOutlines,
      featureBoundExpandMeters,
      explodeCull
    );
    this._writeHzbBinUniformSlice(0, 0, totalBins, queue);

    const maxWg = this.backend.device.limits.maxComputeWorkgroupsPerDimension;
    const dispatchBase = this.maxBins * NANITE_PHASE_COUNT * NANITE_INDIRECT_RECORD_BYTES;
    const rawDepth = Math.max(1, scene.maxHierarchyDepth);
    const minDepth0 = scene.hasStopDescent
      ? 1
      : scene.activeRootCount <= this._groupBudget
        ? 3
        : scene.activeRootCount <= this._groupBudget * 4
          ? 2
          : 1;
    const maxMainSteps = Math.max(
      1,
      Math.min(NANITE_MAX_TRAVERSAL_DISPATCHES, 1 + Math.max(0, rawDepth - minDepth0))
    );
    const maxPostSteps = Math.max(1, Math.min(NANITE_MAX_TRAVERSAL_DISPATCHES, rawDepth));
    if (rawDepth > this._lastRawDepth || (scene.hasStopDescent && !this._lastHasStopDescent)) {
      this._mainStepBudget = maxMainSteps;
      this._postStepBudget = maxPostSteps;
      this._mainWindowMax = 0;
      this._postWindowMax = 0;
      this._depthWindowFrames = 0;
      this._shrinkThreshold = DEPTH_SHRINK_INITIAL_FRAMES;
    }
    this._lastRawDepth = rawDepth;
    this._lastHasStopDescent = scene.hasStopDescent;

    let cameraChanged = false;
    if (view.currentCameraWC !== undefined) {
      const dx = view.currentCameraWC.x - hzbParams.cameraWC.x;
      const dy = view.currentCameraWC.y - hzbParams.cameraWC.y;
      const dz = view.currentCameraWC.z - hzbParams.cameraWC.z;
      if (dx * dx + dy * dy + dz * dz > 1e-6) {
        cameraChanged = true;
      }
    }
    if (!cameraChanged && view.currentRelativeViewProjection !== undefined) {
      const a = view.currentRelativeViewProjection;
      const b = hzbParams.relativeViewProjection;
      for (let i = 0; i < 16; i++) {
        if (Math.abs(a[i]! - b[i]!) > 1e-6) {
          cameraChanged = true;
          break;
        }
      }
    }
    const topologyChanged =
      this._lastActiveInstanceRev !== -1 &&
      (scene.activeInstanceRevision !== this._lastActiveInstanceRev ||
        scene.residencyRevision !== this._lastResidencyRev);
    const spatialChanged =
      this._lastSpatialTransformRev !== -1 && spatialTransformRevision !== this._lastSpatialTransformRev;
    this._lastActiveInstanceRev = scene.activeInstanceRevision;
    this._lastResidencyRev = scene.residencyRevision;
    this._lastSpatialTransformRev = spatialTransformRevision;
    const dynamicTraversal = cameraChanged || topologyChanged || spatialChanged;

    const mainSteps =
      hzbParams.historyValid && !dynamicTraversal ? Math.min(maxMainSteps, this._mainStepBudget) : maxMainSteps;
    this._pendingMainSteps = mainSteps;
    this._pendingMaxMainSteps = maxMainSteps;
    this._pendingRawDepth = rawDepth;
    this._pendingHasStopDescent = scene.hasStopDescent;
    this._pendingHistoryValid = hzbParams.historyValid;
    this._pendingDynamicTraversal = dynamicTraversal;

    const pass = encoder.beginComputePass({ label: 'nanite.mainCull' });
    pass.setPipeline(this._resetMainPipeline.pipeline!);
    pass.setBindGroup(1, this._resetBothQueuesGroup);
    pass.setBindGroup(2, this._resetMainGroup!);
    pass.dispatchWorkgroups(1);

    pass.setPipeline(this._cullInstMainPipeline.pipeline!);
    pass.setBindGroup(0, this._instCullGroup!, [0]);
    const sx = Math.min(Math.ceil(activeCount / 64), maxWg);
    const sy = Math.ceil(Math.ceil(activeCount / 64) / sx);
    pass.dispatchWorkgroups(sx, sy);

    pass.setPipeline(this._nodeCullMainPipeline.pipeline!);
    for (let level = 0; level < mainSteps; level++) {
      const aToB = (level & 1) === 0;
      const srcBuf = aToB
        ? this._nodeQueueABacking.resource.resource!
        : this._nodeQueueBBacking.resource.resource!;
      const nodeGroup = aToB ? this._nodeCullABGroup! : this._nodeCullBAGroup!;
      pass.setBindGroup(0, nodeGroup, [0]);
      pass.setBindGroup(1, this._stepUniformGroup, [level * 256]);
      pass.dispatchWorkgroupsIndirect(srcBuf, level * 64);
    }

    pass.setPipeline(this._prepDispatchPipeline.pipeline!);
    pass.setBindGroup(0, this._prepDispatchMainGroup!, [0]);
    pass.dispatchWorkgroups(1);

    pass.setPipeline(this._clusterCullMainPipeline.pipeline!);
    pass.setBindGroup(0, this._clusterCullGroup!, [0]);
    pass.dispatchWorkgroupsIndirect(this.indirectArgsBuffer, dispatchBase);

    pass.setPipeline(this._allocPhasePipeline.pipeline!);
    pass.setBindGroup(0, this._hzbBinGroup!, [0]);
    pass.setBindGroup(1, this._allocIndirectBindGroup);
    pass.dispatchWorkgroups(Math.ceil(totalBins / 64));

    pass.setPipeline(this._scatterPhasePipeline.pipeline!);
    pass.setBindGroup(0, this._hzbBinGroup!, [0]);
    pass.dispatchWorkgroupsIndirect(this.indirectArgsBuffer, dispatchBase + NANITE_INDIRECT_RECORD_BYTES);
    pass.end();
  }

  /**
   * Build current-frame HZB pyramid from main depth, then recover occluded instances/nodes/clusters & glass.
   */
  encodePostCullAndGlass(
    encoder: GPUCommandEncoder,
    pool: NanitePagePool,
    scene: NaniteSceneTable,
    hzb: NaniteHzbPyramid,
    view: NaniteCullViewInput,
    hzbParams: NaniteHzbViewParams,
    hasGlass: boolean,
    clearGlassArgs: boolean,
    commitHistory = true,
    featureBoundExpandMeters = 0,
    featureStyleArena?: GPUBuffer,
    explodeCull?: NaniteExplodeCullParams
  ): void {
    this._requireAlive();
    const totalBins = Math.min(this.maxBins, pool.banks.length * NANITE_BINS_PER_BANK);
    if (totalBins === 0) {
      return;
    }
    const pyramidView = hzb.pyramidView;
    if (pyramidView === undefined) {
      throw new Error('NaniteHzbPyramid must be initialized for depth before encoding HZB post pass.');
    }

    this._validateCullView(view);
    this._refreshBindGroups(
      pool,
      scene,
      pyramidView,
      featureStyleArena ?? this._dummyStyleArenaBacking.resource.resource!
    );
    const queue = this.backend.device.queue;
    this._writeCullUniformSlice(
      CULL_UNIFORM_STRIDE,
      true,
      view,
      hzbParams,
      scene.activeInstanceCount,
      totalBins,
      scene,
      hasGlass,
      commitHistory,
      queue,
      hzb,
      false,
      featureBoundExpandMeters,
      explodeCull
    );
    this._writeHzbBinUniformSlice(HZB_BIN_UNIFORM_STRIDE, 1, totalBins, queue, hzb, hasGlass);
    if (!hasGlass && clearGlassArgs) {
      encoder.clearBuffer(
        this.indirectArgsBuffer,
        totalBins * 2 * NANITE_INDIRECT_RECORD_BYTES,
        totalBins * NANITE_INDIRECT_RECORD_BYTES
      );
    }

    const dispatchBase = this.maxBins * NANITE_PHASE_COUNT * NANITE_INDIRECT_RECORD_BYTES;
    const binWg = Math.ceil(totalBins / 64);
    const rawDepth = Math.max(1, scene.maxHierarchyDepth);
    const maxPostSteps = Math.max(1, Math.min(NANITE_MAX_TRAVERSAL_DISPATCHES, rawDepth));
    const postSteps =
      this._pendingHistoryValid && !this._pendingDynamicTraversal
        ? Math.min(maxPostSteps, this._postStepBudget)
        : maxPostSteps;

    const pass = encoder.beginComputePass({ label: 'nanite.postCullAndGlass' });
    hzb.encodeBuild(pass);

    pass.setPipeline(this._resetPostAndPreparePipeline.pipeline!);
    pass.setBindGroup(0, this._prepDispatchMainGroup!, [CULL_UNIFORM_STRIDE]);
    pass.setBindGroup(1, this._resetBothQueuesGroup);
    pass.dispatchWorkgroups(1);

    pass.setPipeline(this._seedPostPipeline.pipeline!);
    pass.setBindGroup(0, this._instCullGroup!, [CULL_UNIFORM_STRIDE]);
    pass.dispatchWorkgroupsIndirect(this.indirectArgsBuffer, dispatchBase + 2 * NANITE_INDIRECT_RECORD_BYTES);

    pass.setPipeline(this._nodeCullPostPipeline.pipeline!);
    for (let level = 0; level < postSteps; level++) {
      const aToB = (level & 1) === 0;
      const srcBuf = aToB
        ? this._nodeQueueABacking.resource.resource!
        : this._nodeQueueBBacking.resource.resource!;
      const nodeGroup = aToB ? this._nodeCullABGroup! : this._nodeCullBAGroup!;
      pass.setBindGroup(0, nodeGroup, [CULL_UNIFORM_STRIDE]);
      pass.setBindGroup(1, this._stepUniformGroup, [level * 256]);
      pass.dispatchWorkgroupsIndirect(srcBuf, level * 64);
    }

    pass.setPipeline(this._prepDispatchPipeline.pipeline!);
    pass.setBindGroup(0, this._prepDispatchMainGroup!, [CULL_UNIFORM_STRIDE]);
    pass.dispatchWorkgroups(1);

    pass.setPipeline(this._postAndGlassCullPipeline.pipeline!);
    pass.setBindGroup(0, this._clusterCullGroup!, [CULL_UNIFORM_STRIDE]);
    pass.dispatchWorkgroupsIndirect(this.indirectArgsBuffer, dispatchBase + 3 * NANITE_INDIRECT_RECORD_BYTES);

    pass.setPipeline(this._allocPostAndGlassPipeline.pipeline!);
    pass.setBindGroup(0, this._hzbBinGroup!, [HZB_BIN_UNIFORM_STRIDE]);
    pass.setBindGroup(1, this._allocIndirectBindGroup);
    pass.dispatchWorkgroups(binWg);

    pass.setPipeline(this._scatterPostAndGlassPipeline.pipeline!);
    pass.setBindGroup(0, this._hzbBinGroup!, [HZB_BIN_UNIFORM_STRIDE]);
    pass.dispatchWorkgroupsIndirect(this.indirectArgsBuffer, dispatchBase + 5 * NANITE_INDIRECT_RECORD_BYTES);
    pass.end();

    if (this._pendingMainSteps > 0) {
      const slot = this._depthReadRing.find((entry) => !entry.encoded && !entry.busy);
      if (slot !== undefined) {
        encoder.copyBufferToBuffer(
          this.workArenaBuffer,
          0,
          slot.backing.resource.resource!,
          0,
          WORK_ARENA_READBACK_BYTES
        );
        slot.encoded = true;
        slot.encodedMainSteps = this._pendingMainSteps;
        slot.encodedPostSteps = postSteps;
        slot.encodedNodeQueueCapacity = this._nodeQueueCapacity;
        slot.encodedCandidateCapacity = this._candidateCapacity;
        slot.maxMainSteps = this._pendingMaxMainSteps;
        slot.maxPostSteps = maxPostSteps;
        slot.rawDepth = this._pendingRawDepth;
        slot.hasStopDescent = this._pendingHasStopDescent;
        slot.dynamicTraversal = this._pendingDynamicTraversal;
      }
      this._pendingMainSteps = 0;
    }
  }

  /** Build scene bindings directly consumable by NaniteRasterPass.bindScene. */
  getRasterBindings(
    pool: NanitePagePool,
    scene: NaniteSceneTable,
    view: ModelViewUniforms,
    featureStyleArena: GPUBuffer
  ): NaniteRasterSceneBindings {
    this._requireAlive();
    return {
      binnedRefs: this.binnedRefsBuffer,
      binWords: this.binWordsBuffer,
      indirectArgs: this.indirectArgsBuffer,
      instances: scene.instancesBuffer,
      transforms: scene.transformsBuffer,
      featureStyleArena,
      view,
      totalBins: Math.min(this.maxBins, pool.banks.length * NANITE_BINS_PER_BANK),
      transformStride: scene.transformStride,
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._invalidateCachedGroups();
    this._manager.releaseBacking(this._cullUniformBacking);
    this._manager.releaseBacking(this._hzbBinUniformBacking);
    this._manager.releaseBacking(this._stepUniformBacking);
    this._manager.releaseBacking(this._hzbStateBacking);
    this._manager.releaseBacking(this._nodeQueueABacking);
    this._manager.releaseBacking(this._nodeQueueBBacking);
    this._manager.releaseBacking(this._visibleInstancesBacking);
    this._manager.releaseBacking(this._workArenaBacking);
    this._manager.releaseBacking(this._binWordsBacking);
    this._manager.releaseBacking(this._binnedRefsBacking);
    this._manager.releaseBacking(this._indirectArgsBacking);
    this._manager.releaseBacking(this._dummyStyleArenaBacking);
    for (const slot of this._depthReadRing) {
      slot.encoded = false;
      this._manager.releaseBacking(slot.backing);
    }
    this.backend.pipelineCompiler.release(this._resetPostAndPreparePipeline);
    this.backend.pipelineCompiler.release(this._resetMainPipeline);
    this.backend.pipelineCompiler.release(this._prepDispatchPipeline);
    this.backend.pipelineCompiler.release(this._cullInstMainPipeline);
    this.backend.pipelineCompiler.release(this._seedPostPipeline);
    this.backend.pipelineCompiler.release(this._nodeCullMainPipeline);
    this.backend.pipelineCompiler.release(this._nodeCullPostPipeline);
    this.backend.pipelineCompiler.release(this._clusterCullMainPipeline);
    this.backend.pipelineCompiler.release(this._postAndGlassCullPipeline);
    this.backend.pipelineCompiler.release(this._allocPhasePipeline);
    this.backend.pipelineCompiler.release(this._scatterPhasePipeline);
    this.backend.pipelineCompiler.release(this._allocPostAndGlassPipeline);
    this.backend.pipelineCompiler.release(this._scatterPostAndGlassPipeline);
    for (const m of this._modules) {
      this.backend.shaderCompiler.release(m);
    }
  }

  private _recomputeArenaOffsets(): void {
    this._occInstsWord = 0;
    this._occNodesWord = this._occInstsWord + this._occInstCapacity;
    this._mainCandWord = this._occNodesWord + this._nodeQueueCapacity * 2;
    this._postCandWord = this._mainCandWord + this._candidateCapacity * 2;
    this._acceptedWord = this._postCandWord + this._candidateCapacity * 2;
    this._glassCandWord = this._acceptedWord + this._visibleCapacity * 2;
    this._glassAcceptedWord = this._glassCandWord + this._visibleCapacity * 2;
    this._outlineRefsWord = this._glassAcceptedWord + this._visibleCapacity * 2;
  }

  private _ensureVisibleInstanceCapacity(requiredInstances: number): void {
    if (requiredInstances <= this._visInstCapacity) {
      return;
    }
    let nextCap = this._visInstCapacity;
    while (nextCap < requiredInstances) {
      nextCap *= 2;
    }
    const nextBytes = (16 + nextCap * NANITE_VISIBLE_INSTANCE_WORDS) * 4;
    const limits = this.backend.device.limits;
    const maxStorageBytes = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
    if (nextBytes > maxStorageBytes) {
      throw new RangeError(
        `Visible instances growth (${nextBytes} B) exceeds device storage binding limit (${maxStorageBytes} B).`
      );
    }
    const nextBacking = this._manager.tryCreateBacking({
      label: 'nanite visible instances',
      size: nextBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    if ('reason' in nextBacking) {
      throw new RangeError(`Visible instances growth rejected: ${nextBacking.reason}`, {
        cause: nextBacking,
      });
    }
    this._manager.releaseBacking(this._visibleInstancesBacking);
    this._visibleInstancesBacking = nextBacking;
    this._visInstCapacity = nextCap;
    this._capacityRevision++;
    this._invalidateCachedGroups();
  }

  private _invalidateCachedGroups(): void {
    this._resetMainGroup = undefined;
    this._prepDispatchMainGroup = undefined;
    this._instCullGroup = undefined;
    this._nodeCullABGroup = undefined;
    this._nodeCullBAGroup = undefined;
    this._clusterCullGroup = undefined;
    this._hzbBinGroup = undefined;
    this._cachedPyramidView = undefined;
    this._cachedStyleArena = undefined;
  }

  private _validateCullView(view: NaniteCullViewInput): void {
    if (
      !Number.isFinite(view.maximumPixelsPerEdge) ||
      view.maximumPixelsPerEdge <= 0 ||
      view.maximumPixelsPerEdge > 64 ||
      !Number.isFinite(view.hysteresis) ||
      view.hysteresis < 0 ||
      view.hysteresis >= 0.5 ||
      !Number.isFinite(view.physicalHeight) ||
      view.physicalHeight <= 0 ||
      !Number.isFinite(view.near) ||
      view.near <= 0 ||
      !Number.isFinite(view.projectionY) ||
      view.planes.length !== 6
    ) {
      throw new RangeError('Invalid NaniteCullViewInput camera/quality parameters.');
    }
  }

  private _writeCullUniformSlice(
    bufferOffset: number,
    isPost: boolean,
    view: NaniteCullViewInput,
    hzbParams: NaniteHzbViewParams,
    activeCount: number,
    totalBins: number,
    scene: NaniteSceneTable,
    hasGlass: boolean,
    commitHistory: boolean,
    queue: GPUQueue,
    hzb?: NaniteHzbPyramid,
    hasOutlines = false,
    featureBoundExpandMeters = 0,
    explodeCull?: NaniteExplodeCullParams
  ): void {
    const cam = view.cameraPositionWC;
    encodePositionHighLow(cam.x, cam.y, cam.z, this._camHigh, this._camLow);
    const projectedScale =
      (0.5 * Math.abs(view.projectionY) * view.physicalHeight) / view.maximumPixelsPerEdge;

    const cf = this._cullFloats;
    const cw = this._cullWords;
    cf[0] = this._camHigh[0]!;
    cf[1] = this._camHigh[1]!;
    cf[2] = this._camHigh[2]!;
    cf[3] = view.near;
    cf[4] = this._camLow[0]!;
    cf[5] = this._camLow[1]!;
    cf[6] = this._camLow[2]!;
    cf[7] = projectedScale;
    cf[8] = view.forwardWC.x;
    cf[9] = view.forwardWC.y;
    cf[10] = view.forwardWC.z;
    this._cullBitView.setUint32(44, this._groupBudget >>> 0, true);

    for (let i = 0; i < 6; i++) {
      const p = view.planes[i]!;
      const base = 12 + i * 4;
      cf[base] = p.x;
      cf[base + 1] = p.y;
      cf[base + 2] = p.z;
      cf[base + 3] = p.x * cam.x + p.y * cam.y + p.z * cam.z + p.w;
    }

    const currCam = view.currentCameraWC ?? hzbParams.cameraWC;
    const currVp = view.currentRelativeViewProjection ?? hzbParams.relativeViewProjection;
    writeMat4(cf, 36, hzbParams.relativeViewProjection);
    encodePositionHighLow(
      hzbParams.cameraWC.x,
      hzbParams.cameraWC.y,
      hzbParams.cameraWC.z,
      this._camHigh,
      this._camLow
    );
    cf[52] = this._camHigh[0]!;
    cf[53] = this._camHigh[1]!;
    cf[54] = this._camHigh[2]!;
    cf[55] = 0;
    cf[56] = this._camLow[0]!;
    cf[57] = this._camLow[1]!;
    cf[58] = this._camLow[2]!;
    cf[59] = 0;

    writeMat4(cf, 60, currVp);
    encodePositionHighLow(currCam.x, currCam.y, currCam.z, this._camHigh, this._camLow);
    cf[76] = this._camHigh[0]!;
    cf[77] = this._camHigh[1]!;
    cf[78] = this._camHigh[2]!;
    cf[79] = 0;
    cf[80] = this._camLow[0]!;
    cf[81] = this._camLow[1]!;
    cf[82] = this._camLow[2]!;
    cf[83] = 0;

    cw[84] = activeCount;
    cw[85] = totalBins;
    cw[86] = this.maxBins;
    cw[87] = this._visibleCapacity;

    cw[88] = this._nodeQueueCapacity;
    cw[89] = this._candidateCapacity;
    cw[90] = this._occInstCapacity;
    cw[91] = this.backend.device.limits.maxComputeWorkgroupsPerDimension;

    const flags =
      (view.orthographic ? 1 : 0) |
      (hzbParams.historyValid ? 2 : 0) |
      (hasGlass ? 4 : 0) |
      (this._hasCommittedHistory ? 8 : 0) |
      (commitHistory ? 16 : 0) |
      (isPost ? 32 : 0) |
      (view.includeResidentDemand !== false ? 64 : 0) |
      (hasOutlines ? 128 : 0);

    cw[92] = scene.hierarchyBaseWord;
    cw[93] = scene.transformStride;
    cw[94] = !isPost && hzbParams.historyValid ? scene.transformStride * 2 : 0;
    cw[95] = flags;

    const prevHistBase = this._historyParity === 0 ? scene.historyBank1BaseWord : scene.historyBank0BaseWord;
    const currHistBase = this._historyParity === 0 ? scene.historyBank0BaseWord : scene.historyBank1BaseWord;
    cw[96] = scene.requestBaseWord;
    cw[97] = prevHistBase;
    cw[98] = currHistBase;
    cw[99] = this._glassAcceptedWord;

    cw[100] = this._mainCandWord;
    cw[101] = this._postCandWord;
    cw[102] = this._occNodesWord;
    cw[103] = this._occInstsWord;

    cw[104] = this._acceptedWord;
    cw[105] = this._glassCandWord;
    cw[106] = this._visInstCapacity;
    cw[107] = hzb?.plan ? hzb.plan.mipLevelCount - 1 : 0;

    if (hzb !== undefined) {
      hzb.writeDispatchDims(cw, 108);
    } else {
      cw.fill(0, 108, 124);
    }
    cw[124] = this._outlineRefsWord;
    cw[125] = NANITE_MAX_OUTLINE_CLUSTERS;
    cf[126] = featureBoundExpandMeters > 0 ? featureBoundExpandMeters : 0;
    cw[127] = 0;

    const dynPrevSameBit = explodeCull?.dynNodeBoundsPrevSame ? 2 : 0;
    const customFallbackBit = explodeCull?.customUnboundedFallback ? 4 : 0;
    if (explodeCull !== undefined && explodeCull.enabled && explodeCull.progress > 0) {
      cf[128] = explodeCull.originEcef[0] - cam.x;
      cf[129] = explodeCull.originEcef[1] - cam.y;
      cf[130] = explodeCull.originEcef[2] - cam.z;
      cf[131] = Math.max(explodeCull.layerHeightScale, 1.0);
      cf[132] = explodeCull.upEcef[0];
      cf[133] = explodeCull.upEcef[1];
      cf[134] = explodeCull.upEcef[2];
      cf[135] = explodeCull.progress;
      cf[136] = Math.max(explodeCull.radius, 0);
      cf[137] = explodeCull.spin;
      cf[138] = explodeCull.scale;
      cf[139] = Math.max(explodeCull.manualExpandMeters, 0);
      cw[140] = 1 | dynPrevSameBit | customFallbackBit;
      cw[141] = explodeCull.mode >>> 0;
      cw[142] = 0;
      cw[143] = 0;
    } else {
      cf.fill(0, 128, 139);
      cf[139] = explodeCull !== undefined ? Math.max(explodeCull.manualExpandMeters, 0) : 0;
      cw[140] = dynPrevSameBit | customFallbackBit;
      cw[141] = 0;
      cw[142] = 0;
      cw[143] = 0;
    }

    queue.writeBuffer(this._cullUniformBacking.resource.resource!, bufferOffset, this._cullBytes);
  }

  private _writeHzbBinUniformSlice(
    bufferOffset: number,
    phase: number,
    totalBins: number,
    queue: GPUQueue,
    hzb?: NaniteHzbPyramid,
    hasGlass = false
  ): void {
    const w = this._binWordsArr;
    w[0] = totalBins;
    w[1] = this.maxBins;
    w[2] = this._visibleCapacity;
    w[3] = phase;
    w[4] = this._acceptedWord;
    w[5] = this.backend.device.limits.maxComputeWorkgroupsPerDimension;
    w[6] = this._glassAcceptedWord;
    w[7] = hasGlass ? 1 : 0;
    if (hzb !== undefined) {
      hzb.writeDispatchDims(w, 8);
    } else {
      w.fill(0, 8, 24);
    }
    queue.writeBuffer(this._hzbBinUniformBacking.resource.resource!, bufferOffset, this._binBytes);
  }

  private _requireAlive(): void {
    if (this._destroyed) {
      throw new Error('NaniteCullPipeline is destroyed.');
    }
  }

  private _refreshBindGroups(
    pool: NanitePagePool,
    scene: NaniteSceneTable,
    pyramidView: GPUTextureView,
    styleArena: GPUBuffer
  ): void {
    const baseSame =
      this._cachedPool === pool &&
      this._cachedScene === scene &&
      this._cachedPoolRev === pool.directoryBackingRevision &&
      this._cachedSceneRev === scene.bindingRevision &&
      this._cachedCapRev === this._capacityRevision;
    const device = this.backend.device;
    const cullUniformEntry: GPUBufferBinding = {
      buffer: this._cullUniformBacking.resource.resource!,
      offset: 0,
      size: CULL_UNIFORM_SLICE_BYTES,
    };

    if (!baseSame || this._resetMainGroup === undefined || this._hzbBinGroup === undefined) {
      this._resetMainGroup = device.createBindGroup({
        label: 'nanite reset main headers',
        layout: this._resetMainLayout.layout,
        entries: [
          { binding: 0, resource: { buffer: this.workArenaBuffer } },
          { binding: 1, resource: { buffer: this._visibleInstancesBacking.resource.resource! } },
        ],
      });
      this._prepDispatchMainGroup = device.createBindGroup({
        label: 'nanite prep stage dispatch',
        layout: this._prepDispatchLayout.layout,
        entries: [
          { binding: 0, resource: cullUniformEntry },
          { binding: 1, resource: { buffer: this.workArenaBuffer } },
          { binding: 2, resource: { buffer: this.indirectArgsBuffer } },
          { binding: 3, resource: { buffer: this.hzbStateBuffer } },
        ],
      });
      this._hzbBinGroup = device.createBindGroup({
        label: 'nanite hzb bin scatter group',
        layout: this._hzbBinLayout.layout,
        entries: [
          {
            binding: 0,
            resource: {
              buffer: this._hzbBinUniformBacking.resource.resource!,
              offset: 0,
              size: HZB_BIN_UNIFORM_SLICE_BYTES,
            },
          },
          { binding: 1, resource: { buffer: pool.clusterDirectoryBuffer } },
          { binding: 2, resource: { buffer: scene.instancesBuffer } },
          { binding: 3, resource: { buffer: this.hzbStateBuffer } },
          { binding: 4, resource: { buffer: this.workArenaBuffer } },
          { binding: 5, resource: { buffer: this.binWordsBuffer } },
          { binding: 6, resource: { buffer: this.binnedRefsBuffer } },
        ],
      });

      this._instCullGroup = undefined;
      this._nodeCullABGroup = undefined;
      this._nodeCullBAGroup = undefined;
      this._clusterCullGroup = undefined;
      this._cachedPyramidView = undefined;
      this._cachedStyleArena = undefined;
      this._cachedPool = pool;
      this._cachedScene = scene;
      this._cachedPoolRev = pool.directoryBackingRevision;
      this._cachedSceneRev = scene.bindingRevision;
      this._cachedCapRev = this._capacityRevision;
    }

    if (
      this._cachedPyramidView !== pyramidView ||
      this._instCullGroup === undefined ||
      this._nodeCullABGroup === undefined ||
      this._nodeCullBAGroup === undefined
    ) {
      const visInstBuf = this._visibleInstancesBacking.resource.resource!;
      const qA = this._nodeQueueABacking.resource.resource!;
      const qB = this._nodeQueueBBacking.resource.resource!;

      this._instCullGroup = device.createBindGroup({
        label: 'nanite instance cull group',
        layout: this._instCullLayout.layout,
        entries: [
          { binding: 0, resource: cullUniformEntry },
          { binding: 1, resource: { buffer: scene.instanceCullsBuffer } },
          { binding: 2, resource: { buffer: scene.staticSceneBuffer } },
          { binding: 3, resource: { buffer: scene.transformsBuffer } },
          { binding: 4, resource: { buffer: visInstBuf } },
          { binding: 5, resource: { buffer: qA } },
          { binding: 6, resource: { buffer: this.workArenaBuffer } },
          { binding: 7, resource: pyramidView },
          { binding: 8, resource: { buffer: scene.dynNodeBoundsBuffer } },
        ],
      });

      const makeNodeGroup = (inQueue: GPUBuffer, outQueue: GPUBuffer, label: string) =>
        device.createBindGroup({
          label,
          layout: this._nodeCullLayout.layout,
          entries: [
            { binding: 0, resource: cullUniformEntry },
            { binding: 1, resource: { buffer: inQueue } },
            { binding: 2, resource: { buffer: outQueue } },
            { binding: 3, resource: { buffer: visInstBuf } },
            { binding: 4, resource: { buffer: scene.staticSceneBuffer } },
            { binding: 5, resource: { buffer: scene.residencyBuffer } },
            { binding: 6, resource: { buffer: this.workArenaBuffer } },
            { binding: 7, resource: { buffer: scene.selectionStateBuffer } },
            { binding: 8, resource: pyramidView },
            { binding: 9, resource: { buffer: scene.dynNodeBoundsBuffer } },
          ],
        });

      this._nodeCullABGroup = makeNodeGroup(qA, qB, 'nanite node cull A->B');
      this._nodeCullBAGroup = makeNodeGroup(qB, qA, 'nanite node cull B->A');
      this._clusterCullGroup = undefined;
      this._cachedPyramidView = pyramidView;
    }

    if (this._clusterCullGroup === undefined || this._cachedStyleArena !== styleArena) {
      const visInstBuf = this._visibleInstancesBacking.resource.resource!;
      this._clusterCullGroup = device.createBindGroup({
        label: 'nanite cluster cull group',
        layout: this._clusterCullLayout.layout,
        entries: [
          { binding: 0, resource: cullUniformEntry },
          { binding: 1, resource: { buffer: visInstBuf } },
          { binding: 2, resource: { buffer: scene.staticSceneBuffer } },
          { binding: 3, resource: { buffer: scene.residencyBuffer } },
          { binding: 4, resource: { buffer: pool.clusterDirectoryBuffer } },
          { binding: 5, resource: { buffer: this.workArenaBuffer } },
          { binding: 6, resource: { buffer: this.hzbStateBuffer } },
          { binding: 7, resource: { buffer: scene.selectionStateBuffer } },
          { binding: 8, resource: pyramidView },
          { binding: 9, resource: { buffer: styleArena } },
        ],
      });
      this._cachedStyleArena = styleArena;
    }
  }
}

function _computeArenaWords(occInstCap: number, nodeCap: number, candCap: number, visCap: number): number {
  return (
    WORK_ARENA_HEADER_WORDS +
    occInstCap +
    nodeCap * 2 +
    candCap * 4 +
    visCap * 6 +
    NANITE_MAX_OUTLINE_CLUSTERS * 2
  );
}
