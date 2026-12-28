import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { PickDraws } from '../../picking/PickPass.js';
import type { ScenePickResult } from '../../../../shared/data/ScenePick.js';
import highLowCode from '../../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import nativeGlassOitInsertCode from '../../../gpu/shaderLibrary/nativeGlassOitInsert.wgsl';
import quaternionCode from '../../../gpu/shaderLibrary/quaternion.wgsl';
import glassCollectCode from '../../virtualGeometry/shaders/nativeGlassCollect.wgsl';
import archLightingCode from '../../virtualGeometry/unified/shaders/common/naniteArchLighting.wgsl';
import fractureCommonCode from '../shaders/fractureCommon.wgsl';
import physicsCode from '../shaders/fracturePhysics.wgsl';
import poseInterpCode from '../shaders/fracturePoseInterp.wgsl';
import surfaceCode from '../shaders/fractureSurface.wgsl';
import pickCode from '../shaders/fracturePick.wgsl';
import fullyOccludedCode from '../../occlusion/shaders/fullyOccluded.wgsl';
import cullCompactCode from '../shaders/fractureCullCompact.wgsl';
import {
  CULL_INDIRECT_ARGS_BYTES,
  CULL_UNIFORM_BYTES,
  ENV_DATA_BYTES,
  GRID_BUF_BYTES,
  GROUP_FRAME_BYTES,
  MAT_PER_PIECE_BYTES,
  MAX_GROUPS,
  MAX_INDICES,
  MAX_PIECES,
  MAX_VERTICES,
  PIECE_BOUNDS_SPAN_BYTES,
  PIECE_INIT_BYTES,
  PIECE_META_BYTES,
  POSE_ANCHOR_BYTES,
  READBACK_SLOTS,
  SIM_PARAMS_BYTES,
  STAGE_COMPUTE,
  STAGE_FRAGMENT,
  STAGE_VERTEX,
  STATE_HEADER_BYTES,
  STATE_PER_PIECE_BYTES,
  USAGE_COPY_DST,
  USAGE_COPY_SRC,
  USAGE_INDEX,
  USAGE_INDIRECT,
  USAGE_MAP_READ,
  USAGE_STORAGE,
  USAGE_UNIFORM,
  USAGE_VERTEX,
  VERTEX_STRIDE_BYTES,
  type FractureBufferHandle,
  type FractureGpuState,
  type FractureGroupRecord,
  type FractureRuntimeState,
  type PieceCpuRecord,
  type ReadbackSlot,
} from './FractureRuntimeTypes.js';

export function allocFractureBuffer(
  backend: WebGPUBackend,
  label: string,
  size: number,
  usage: GPUBufferUsageFlags
): FractureBufferHandle {
  const manager = backend.buffers;
  if (manager !== undefined) {
    const res = manager.tryCreateBacking({ label, size, usage });
    if ('reason' in res) {
      throw new RangeError(`Fracture GPU buffer rejected (${label}): ${res.reason}`);
    }
    return { buffer: res.resource.resource!, backing: res };
  }
  const buffer = backend.createBufferResource({ label, size, usage });
  return { buffer };
}

export function freeFractureBuffer(backend: WebGPUBackend, handle: FractureBufferHandle): void {
  if (handle.backing !== undefined && backend.buffers !== undefined) {
    backend.buffers.releaseBacking(handle.backing);
    return;
  }
  backend.releaseBufferResource(handle.buffer);
}

/** Lazily initialize bounded GPU pool & pipelines on the first fracture event. */
export function ensureFractureGpuState(s: FractureRuntimeState): FractureGpuState {
  if (s.closed) {
    throw new Error('FeatureFractureRuntime is destroyed.');
  }
  if (s.gpu !== undefined) {
    return s.gpu;
  }
  const device = s.backend.device;
  const allocated: FractureBufferHandle[] = [];
  const track = (label: string, size: number, usage: GPUBufferUsageFlags): FractureBufferHandle => {
    const b = allocFractureBuffer(s.backend, label, size, usage);
    allocated.push(b);
    return b;
  };

  try {
    const simParams = track('fracture sim params', SIM_PARAMS_BYTES, USAGE_UNIFORM | USAGE_COPY_DST);
    const interpParams = track('fracture pose interp params', 32, USAGE_UNIFORM | USAGE_COPY_DST);
    const poseAnchors = track(
      'fracture pose anchors',
      MAX_PIECES * POSE_ANCHOR_BYTES,
      USAGE_STORAGE | USAGE_COPY_DST
    );
    const pieceInit = track(
      'fracture piece init',
      MAX_PIECES * PIECE_INIT_BYTES,
      USAGE_STORAGE | USAGE_COPY_DST
    );
    const envData = track('fracture physics env data', ENV_DATA_BYTES, USAGE_STORAGE | USAGE_COPY_DST);
    const stateBytes = STATE_HEADER_BYTES + 2 * MAX_PIECES * STATE_PER_PIECE_BYTES;
    const state = track(
      'fracture physics state A/B',
      stateBytes,
      USAGE_STORAGE | USAGE_COPY_DST | USAGE_COPY_SRC
    );
    const pieceMats = track(
      'fracture piece mats A/B',
      2 * MAX_PIECES * MAT_PER_PIECE_BYTES,
      USAGE_STORAGE | USAGE_COPY_DST
    );
    const gridBuf = track('fracture spatial hash grid A/B', GRID_BUF_BYTES, USAGE_STORAGE | USAGE_COPY_DST);
    const pieceMeta = track(
      'fracture piece render meta',
      MAX_PIECES * PIECE_META_BYTES,
      USAGE_STORAGE | USAGE_COPY_DST
    );
    const groupFrames = track(
      'fracture group frames',
      MAX_GROUPS * GROUP_FRAME_BYTES,
      USAGE_STORAGE | USAGE_COPY_DST
    );
    const frameUniform = track('fracture frame uniforms', 224, USAGE_UNIFORM | USAGE_COPY_DST);
    const vertex = track(
      'fracture vertex pool',
      MAX_VERTICES * VERTEX_STRIDE_BYTES,
      USAGE_VERTEX | USAGE_COPY_DST
    );
    const opaqueIndex = track(
      'fracture opaque index pool',
      MAX_INDICES * 4,
      USAGE_INDEX | USAGE_STORAGE | USAGE_COPY_DST
    );
    const glassIndex = track(
      'fracture glass index pool',
      MAX_INDICES * 4,
      USAGE_INDEX | USAGE_STORAGE | USAGE_COPY_DST
    );
    const pieceBoundsSpan = track(
      'fracture piece bounds spans',
      MAX_PIECES * PIECE_BOUNDS_SPAN_BYTES,
      USAGE_STORAGE | USAGE_COPY_DST
    );
    const compactedIndex = track(
      'fracture compacted index pool',
      MAX_INDICES * 4,
      USAGE_INDEX | USAGE_STORAGE | USAGE_COPY_DST
    );
    const cullIndirectArgs = track(
      'fracture cull indirect args',
      CULL_INDIRECT_ARGS_BYTES,
      USAGE_STORAGE | USAGE_INDIRECT | USAGE_COPY_DST
    );
    const cullInitArgs = track(
      'fracture cull init args',
      20,
      USAGE_COPY_SRC | USAGE_COPY_DST
    );
    device.queue.writeBuffer(cullInitArgs.buffer, 0, new Uint32Array([0, 1, 0, 0, 0]));
    const piecePhase = track(
      'fracture piece phase flags',
      MAX_PIECES * 4,
      USAGE_STORAGE | USAGE_COPY_DST
    );
    const cullUniform = track(
      'fracture cull uniforms',
      CULL_UNIFORM_BYTES,
      USAGE_UNIFORM | USAGE_COPY_DST
    );
    const readbackSlots: ReadbackSlot[] = Array.from({ length: READBACK_SLOTS }, (_, i) => ({
      handle: track(`fracture sleep readback ${i}`, STATE_HEADER_BYTES, USAGE_MAP_READ | USAGE_COPY_DST),
      inFlight: false,
      encodedThisFrame: false,
      wakeRevision: 0,
      impactEpoch: 0,
    }));

    const physicsLayout = device.createBindGroupLayout({
      label: 'fracture physics layout',
      entries: [
        { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 5, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const physicsModule = device.createShaderModule({
      label: 'fracture physics shader',
      code: `${quaternionCode}\n${fractureCommonCode}\n${physicsCode}`,
    });
    const physicsPipeline = device.createComputePipeline({
      label: 'fracture physics pipeline',
      layout: device.createPipelineLayout({ bindGroupLayouts: [physicsLayout] }),
      compute: { module: physicsModule, entryPoint: 'stepFracturePhysics' },
    });
    const physicsBindGroup = device.createBindGroup({
      label: 'fracture physics bind group',
      layout: physicsLayout,
      entries: [
        { binding: 0, resource: { buffer: simParams.buffer } },
        { binding: 1, resource: { buffer: pieceInit.buffer } },
        { binding: 2, resource: { buffer: envData.buffer } },
        { binding: 3, resource: { buffer: state.buffer } },
        { binding: 4, resource: { buffer: pieceMats.buffer } },
        { binding: 5, resource: { buffer: gridBuf.buffer } },
      ],
    });

    const interpLayout = device.createBindGroupLayout({
      label: 'fracture pose interp layout',
      entries: [
        { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const interpModule = device.createShaderModule({
      label: 'fracture pose interp shader',
      code: `${quaternionCode}\n${fractureCommonCode}\n${poseInterpCode}`,
    });
    const interpPipeline = device.createComputePipeline({
      label: 'fracture pose interp pipeline',
      layout: device.createPipelineLayout({ bindGroupLayouts: [interpLayout] }),
      compute: { module: interpModule, entryPoint: 'interpolateFracturePoses' },
    });
    const interpBindGroup = device.createBindGroup({
      label: 'fracture pose interp bind group',
      layout: interpLayout,
      entries: [
        { binding: 0, resource: { buffer: interpParams.buffer } },
        { binding: 1, resource: { buffer: poseAnchors.buffer } },
        { binding: 2, resource: { buffer: pieceInit.buffer } },
        { binding: 3, resource: { buffer: pieceMats.buffer } },
      ],
    });

    const surfaceBindGroupLayout = device.createBindGroupLayout({
      label: 'fracture surface layout',
      entries: [
        {
          binding: 0,
          visibility: STAGE_VERTEX | STAGE_FRAGMENT,
          buffer: { type: 'uniform' },
        },
        { binding: 1, visibility: STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
      ],
    });
    const surfaceBindGroup = device.createBindGroup({
      label: 'fracture surface bind group',
      layout: surfaceBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: frameUniform.buffer } },
        { binding: 1, resource: { buffer: pieceMats.buffer } },
        { binding: 2, resource: { buffer: pieceMeta.buffer } },
        { binding: 3, resource: { buffer: groupFrames.buffer } },
      ],
    });
    const emptyBindGroupLayout = device.createBindGroupLayout({
      label: 'fracture empty layout',
      entries: [],
    });
    const emptyBindGroup = device.createBindGroup({
      label: 'fracture empty bind group',
      layout: emptyBindGroupLayout,
      entries: [],
    });

    const surfaceModule = device.createShaderModule({
      label: 'fracture surface shader',
      code: `${highLowCode}\n${archLightingCode}\n${surfaceCode}`,
    });
    const glassCollectModule = device.createShaderModule({
      label: 'fracture glass collect shader',
      code: `${nativeGlassOitInsertCode}\n${glassCollectCode}`,
    });
    const pickModule = device.createShaderModule({
      label: 'fracture pick shader',
      code: `${highLowCode}\n${archLightingCode}\n${surfaceCode}\n${pickCode}`,
    });

    const cullLayout = device.createBindGroupLayout({
      label: 'fracture cull compact layout',
      entries: [
        { binding: 0, visibility: STAGE_COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
        { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 6, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 7, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 8, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 9, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const cullModule = device.createShaderModule({
      label: 'fracture cull compact shader',
      code: `${highLowCode}\n${fullyOccludedCode}\n${cullCompactCode}`,
    });
    const cullPipeline = device.createComputePipeline({
      label: 'fracture cull compact pipeline',
      layout: device.createPipelineLayout({ bindGroupLayouts: [cullLayout] }),
      compute: { module: cullModule, entryPoint: 'cullAndCompactFracturePieces' },
    });

    s.gpu = {
      device,
      simParams,
      interpParams,
      poseAnchors,
      pieceInit,
      envData,
      state,
      pieceMats,
      gridBuf,
      pieceMeta,
      groupFrames,
      frameUniform,
      vertex,
      opaqueIndex,
      glassIndex,
      pieceBoundsSpan,
      compactedIndex,
      cullIndirectArgs,
      cullInitArgs,
      piecePhase,
      cullUniform,
      readbackSlots,
      physicsPipeline,
      physicsBindGroup,
      interpPipeline,
      interpBindGroup,
      cullLayout,
      cullPipeline,
      cullOpaqueBindGroups: new Map(),
      cullGlassBindGroups: new Map(),
      surfaceBindGroupLayout,
      surfaceBindGroup,
      emptyBindGroupLayout,
      emptyBindGroup,
      surfaceModule,
      glassCollectModule,
      pickModule,
      opaquePipelines: new Map(),
      glassPipelines: new Map(),
      pickPipeline: undefined,
    };
    return s.gpu;
  } catch (error) {
    for (const b of allocated) {
      freeFractureBuffer(s.backend, b);
    }
    throw error;
  }
}

export function releaseFractureGpuPool(s: FractureRuntimeState): void {
  const gpu = s.gpu;
  s.gpu = undefined;
  s.cpuPoseAnchorsBuf = undefined;
  s.cpuPoseAnchorsF32 = undefined;
  s.cpuPoseAnchorsU32 = undefined;
  if (gpu === undefined) {
    return;
  }
  freeFractureBuffer(s.backend, gpu.simParams);
  freeFractureBuffer(s.backend, gpu.interpParams);
  freeFractureBuffer(s.backend, gpu.poseAnchors);
  freeFractureBuffer(s.backend, gpu.pieceInit);
  freeFractureBuffer(s.backend, gpu.envData);
  freeFractureBuffer(s.backend, gpu.state);
  freeFractureBuffer(s.backend, gpu.pieceMats);
  freeFractureBuffer(s.backend, gpu.gridBuf);
  freeFractureBuffer(s.backend, gpu.pieceMeta);
  freeFractureBuffer(s.backend, gpu.groupFrames);
  freeFractureBuffer(s.backend, gpu.frameUniform);
  freeFractureBuffer(s.backend, gpu.vertex);
  freeFractureBuffer(s.backend, gpu.opaqueIndex);
  freeFractureBuffer(s.backend, gpu.glassIndex);
  freeFractureBuffer(s.backend, gpu.pieceBoundsSpan);
  freeFractureBuffer(s.backend, gpu.compactedIndex);
  freeFractureBuffer(s.backend, gpu.cullIndirectArgs);
  freeFractureBuffer(s.backend, gpu.cullInitArgs);
  freeFractureBuffer(s.backend, gpu.piecePhase);
  freeFractureBuffer(s.backend, gpu.cullUniform);
  gpu.cullOpaqueBindGroups.clear();
  gpu.cullGlassBindGroups.clear();
  for (const slot of gpu.readbackSlots) {
    freeFractureBuffer(s.backend, slot.handle);
  }
  gpu.opaquePipelines.clear();
  gpu.glassPipelines.clear();
}

export function getFractureOpaquePipeline(
  gpu: FractureGpuState,
  colorFormat: GPUTextureFormat,
  temporal: boolean
): GPURenderPipeline {
  const key = `${colorFormat}:${temporal ? 1 : 0}`;
  let pipeline = gpu.opaquePipelines.get(key);
  if (pipeline !== undefined) {
    return pipeline;
  }
  const targets: GPUColorTargetState[] = temporal
    ? [{ format: colorFormat }, { format: 'rg16float' }, { format: 'rg32float' }]
    : [{ format: colorFormat }];
  pipeline = gpu.device.createRenderPipeline({
    label: `fracture opaque ${key}`,
    layout: gpu.device.createPipelineLayout({ bindGroupLayouts: [gpu.surfaceBindGroupLayout] }),
    vertex: {
      module: gpu.surfaceModule,
      entryPoint: temporal ? 'vsFractureTemporal' : 'vsFractureOpaque',
      buffers: [
        {
          arrayStride: VERTEX_STRIDE_BYTES,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x3' },
            { shaderLocation: 1, offset: 12, format: 'float32x3' },
            { shaderLocation: 2, offset: 24, format: 'uint32x2' },
          ],
        },
      ],
    },
    fragment: {
      module: gpu.surfaceModule,
      entryPoint: temporal ? 'fsFractureTemporal' : 'fsFractureOpaque',
      targets,
    },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater-equal' },
  });
  gpu.opaquePipelines.set(key, pipeline);
  return pipeline;
}

export function getFractureGlassPipeline(
  gpu: FractureGpuState,
  colorFormat: GPUTextureFormat
): GPURenderPipeline {
  let pipeline = gpu.glassPipelines.get(colorFormat);
  if (pipeline !== undefined) {
    return pipeline;
  }
  const collectLayout = gpu.device.createBindGroupLayout({
    label: 'fracture glass oit collect layout',
    entries: [
      { binding: 0, visibility: STAGE_FRAGMENT, buffer: { type: 'storage' } },
      { binding: 1, visibility: STAGE_FRAGMENT, buffer: { type: 'storage' } },
      { binding: 2, visibility: STAGE_FRAGMENT, buffer: { type: 'storage' } },
      { binding: 3, visibility: STAGE_FRAGMENT, buffer: { type: 'storage' } },
      { binding: 4, visibility: STAGE_FRAGMENT, texture: { sampleType: 'depth' } },
    ],
  });
  pipeline = gpu.device.createRenderPipeline({
    label: `fracture glass oit ${colorFormat}`,
    layout: gpu.device.createPipelineLayout({
      bindGroupLayouts: [
        gpu.surfaceBindGroupLayout,
        gpu.emptyBindGroupLayout,
        gpu.emptyBindGroupLayout,
        collectLayout,
      ],
    }),
    vertex: {
      module: gpu.surfaceModule,
      entryPoint: 'vsFractureGlass',
      buffers: [
        {
          arrayStride: VERTEX_STRIDE_BYTES,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x3' },
            { shaderLocation: 1, offset: 12, format: 'float32x3' },
            { shaderLocation: 2, offset: 24, format: 'uint32x2' },
          ],
        },
      ],
    },
    fragment: {
      module: gpu.glassCollectModule,
      entryPoint: 'collectDynamicCluster',
      targets: [{ format: colorFormat, writeMask: 0 }],
    },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
  });
  gpu.glassPipelines.set(colorFormat, pipeline);
  return pipeline;
}

/** Rasterize all live opaque and glass shards into PickPass for exact shard selection and secondary fracture. */
export function encodeFracturePick(
  gpu: FractureGpuState,
  pick: PickDraws,
  groups: readonly FractureGroupRecord[],
  pieces: ReadonlyMap<number, PieceCpuRecord>,
  hasOpaquePieces: boolean,
  opaqueIndexCursor: number,
  hasGlassPieces: boolean,
  glassIndexCursor: number
): void {
  if (gpu.pickPipeline === undefined) {
    gpu.pickPipeline = gpu.device.createRenderPipeline({
      label: 'fracture pick pipeline',
      layout: gpu.device.createPipelineLayout({
        bindGroupLayouts: [
          gpu.surfaceBindGroupLayout,
          gpu.emptyBindGroupLayout,
          gpu.emptyBindGroupLayout,
          pick.owner.tokenLayout,
        ],
      }),
      vertex: {
        module: gpu.pickModule,
        entryPoint: 'vsFracturePick',
        buffers: [
          {
            arrayStride: VERTEX_STRIDE_BYTES,
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x3' },
              { shaderLocation: 1, offset: 12, format: 'float32x3' },
              { shaderLocation: 2, offset: 24, format: 'uint32x2' },
            ],
          },
        ],
      },
      fragment: {
        module: gpu.pickModule,
        entryPoint: 'fsFracturePick',
        targets: [{ format: 'rgba32uint' }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater-equal' },
    });
  }

  // Snapshot piece & group lookup metadata so async pick resolution remains race-free.
  const pieceSnap = new Map<
    number,
    {
      readonly modelId: number;
      readonly fractureId: number;
      readonly localPieceId: number;
      readonly fractureLevel: number;
      readonly featureId?: number | bigint | undefined;
      readonly sourceMesh?: number | undefined;
      readonly sourcePrimitive?: number | undefined;
      readonly component?: number | undefined;
      readonly geometry?: number | undefined;
    }
  >();
  const groupById = new Map<number, FractureGroupRecord>();
  for (const grp of groups) {
    if (!grp.retired) {
      groupById.set(grp.fractureId, grp);
    }
  }
  for (const [slot, piece] of pieces) {
    if (!piece.alive) {
      continue;
    }
    const grp = groupById.get(piece.fractureId);
    if (grp === undefined) {
      continue;
    }
    pieceSnap.set(slot, {
      modelId: grp.modelId,
      fractureId: grp.fractureId,
      localPieceId: piece.localPieceId,
      fractureLevel: piece.fractureLevel,
      featureId: grp.featureId,
      sourceMesh: grp.sourceMesh,
      sourcePrimitive: grp.sourcePrimitive,
      component: grp.component,
      geometry: grp.geometry,
    });
  }

  pick.clusterToken((globalPieceIndex, surfaceKindBit, _level): ScenePickResult => {
    const info = pieceSnap.get(globalPieceIndex);
    if (info === undefined) {
      throw new Error('Picked fracture shard is no longer active.');
    }
    return {
      kind: 'fracture',
      modelId: info.modelId,
      fractureId: info.fractureId,
      pieceId: globalPieceIndex,
      fractureLevel: info.fractureLevel,
      surfaceKind: surfaceKindBit === 1 ? 'interior' : 'exterior',
      ...(info.featureId === undefined ? {} : { featureId: info.featureId }),
      ...(info.sourceMesh === undefined ? {} : { sourceMesh: info.sourceMesh }),
      ...(info.sourcePrimitive === undefined ? {} : { sourcePrimitive: info.sourcePrimitive }),
      ...(info.component === undefined ? {} : { component: info.component }),
      ...(info.geometry === undefined ? {} : { geometry: info.geometry }),
    };
  });

  pick.pass.setPipeline(gpu.pickPipeline);
  pick.pass.setBindGroup(0, gpu.surfaceBindGroup);
  pick.pass.setBindGroup(1, gpu.emptyBindGroup);
  pick.pass.setBindGroup(2, gpu.emptyBindGroup);
  pick.pass.setVertexBuffer(0, gpu.vertex.buffer);
  if (hasOpaquePieces) {
    pick.pass.setIndexBuffer(gpu.opaqueIndex.buffer, 'uint32');
    pick.pass.drawIndexed(opaqueIndexCursor);
  }
  if (hasGlassPieces) {
    pick.pass.setIndexBuffer(gpu.glassIndex.buffer, 'uint32');
    pick.pass.drawIndexed(glassIndexCursor);
  }
}
