import { Cartesian3, Matrix4 } from '@cesium/core';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { NormalizedModelStyleTarget } from '../../../../shared/protocol/ModelStyleProtocol.js';
import type {
  FracturePackagePayload,
  FracturePhysicsBackendMode,
  FractureSleepState,
} from '../../../../shared/protocol/FeatureFractureProtocol.js';
import { RB_IMPACT_OUT_BYTES } from '../../../../shared/protocol/RigidBodyProtocol.js';
import type {
  RbImpactOut,
  RbMutableQuat,
  RbMutableVec3,
  RbPoseOut,
} from '../../../../shared/protocol/RigidBodyProtocol.js';
import {
  createRigidBodyWorldFrame,
  RigidBodyGroupTransform,
} from '../../../../shared/rigidBody/RigidBodyFrame.js';
import type { RigidBodyWorldFrame } from '../../../../shared/rigidBody/RigidBodyFrame.js';
import type {
  NormalizedPhysicsFieldDesc,
  PhysicsFieldFalloff,
  PhysicsFieldKind,
} from '../../../../shared/fields/FieldTypes.js';
import type { ResolvedDestructionMaterial } from '../../../../shared/destruction/DestructionMaterialPresets.js';
import type { ResolvedSliceMaterialParams } from '../../../../shared/destruction/DestructionMaterialProtocol.js';
import type { RigidBodySimulationClient } from '../../rigidBody/RigidBodySimulationClient.js';
import type { StaticProxyAabb } from '../../rigidBody/StaticColliderSync.js';

export const FIXED_DT = 1 / 60;
export const MAX_SUB_STEPS = 4;
export const MAX_DELTA_SECONDS = 0.1;
// Bound initial pre-first-step launch prediction to one 60Hz tick so first Rapier snapshot never rewinds.
export const MAX_LAUNCH_PREDICT_SECONDS = FIXED_DT;
export const READBACK_SLOTS = 2;

export const MAX_GROUPS = 256;
export const MAX_PIECES = 4096;
export const MAX_VERTICES = 524_288;
export const MAX_INDICES = 1_572_864;

export const VERTEX_STRIDE_BYTES = 32; // posLocal(12) + normLocal(12) + vertTag(8)
export const SIM_PARAMS_BYTES = 96; // 6 x vec4 (stepCfg, layoutInfo, frameInfo, sleepCfg, worldCfg, countsCfg)
export const PIECE_INIT_BYTES = 96; // 6 x vec4 (centroidMass, extentsRad, upGround, materialCfg, aeroCfg, ownerInfo)
export const PIECE_META_BYTES = 48; // info(vec4u) + exteriorColor(vec4f) + interiorColor(vec4f)
export const PIECE_BOUNDS_SPAN_BYTES = 32; // minAndStart(vec4f) + maxAndCount(vec4f)
export const CULL_UNIFORM_BYTES = 160; // 10 x vec4
export const CULL_INDIRECT_ARGS_BYTES = 64; // 3 x 20B (Main, Post, Glass) padded to 64B
export const GROUP_FRAME_BYTES = 96; // linearWorld(mat4x4f) + anchorHigh(vec4f) + anchorLow(vec4f)
export const ENV_FIELDS_MAX = 16;
export const ENV_FIELD_BYTES = 64; // 4 x vec4f
export const ENV_STATIC_BOXES_MAX = 32;
export const ENV_STATIC_BOX_BYTES = 32; // 2 x vec4f
export const ENV_DATA_BYTES =
  ENV_FIELDS_MAX * ENV_FIELD_BYTES + ENV_STATIC_BOXES_MAX * ENV_STATIC_BOX_BYTES; // 2048B
export const MAX_GPU_IMPACTS = 16;
export const STATE_HEADER_BYTES = 16 + MAX_GPU_IMPACTS * RB_IMPACT_OUT_BYTES; // 528B: header(16) + 16 x 32B impacts
export const STATE_PER_PIECE_BYTES = 64; // 4 x vec4f
export const MAT_PER_PIECE_BYTES = 48; // 3 x vec4f
export const GRID_BUCKETS = 4096;
export const GRID_BUCKET_CAP = 8;
export const GRID_COUNTS_BYTES = GRID_BUCKETS * 4; // 16384B per ping-pong grid slot
export const GRID_BUF_BYTES = (2 * GRID_BUCKETS + 2 * GRID_BUCKETS * GRID_BUCKET_CAP) * 4; // 294912B
export const GPU_GRID_CELL_SIZE = 2.5;
export const GPU_IMPACT_MIN_IMPULSE = 1.2;
export const GPU_IMPACT_MIN_SPEED = 3.2;
export const POSE_ANCHOR_BYTES = 96; // 6 x vec4f (24 float32 words)
export const POSE_ANCHOR_FLOATS = 24;
export const POSE_ANCHOR_FLAG_ALIVE = 1;
export const POSE_ANCHOR_FLAG_SLEEPING = 2;
export const POSE_ANCHOR_FLAG_GRAVITY = 4;

export const USAGE_VERTEX = 0x20;
export const USAGE_INDEX = 0x10;
export const USAGE_UNIFORM = 0x40;
export const USAGE_STORAGE = 0x80;
export const USAGE_INDIRECT = 0x100;
export const USAGE_COPY_SRC = 0x04;
export const USAGE_COPY_DST = 0x08;
export const USAGE_MAP_READ = 0x01;
export const STAGE_VERTEX = 0x1;
export const STAGE_FRAGMENT = 0x2;
export const STAGE_COMPUTE = 0x4;

export interface FracturePoseOverride {
  readonly pos: readonly [number, number, number];
  readonly vel: readonly [number, number, number];
  readonly quat: readonly [number, number, number, number];
  readonly angVel: readonly [number, number, number];
}

export interface FractureMountDescriptor {
  readonly modelId: number;
  readonly hitKind: 'mztt' | 'gltf' | 'fracture';
  readonly hiddenTarget?: NormalizedModelStyleTarget | undefined;
  readonly featureId?: number | bigint | undefined;
  readonly sourceMesh?: number | undefined;
  readonly sourcePrimitive?: number | undefined;
  readonly component?: number | undefined;
  readonly geometry?: number | undefined;
  readonly fractureLevel: number;
  readonly parentPieceGlobalIndex?: number | undefined;
  readonly translucent: boolean;
  readonly material?: ResolvedDestructionMaterial | undefined;
  readonly resolvedMaterial?: ResolvedSliceMaterialParams | undefined;
  readonly allowSecondaryFracture?: boolean | undefined;
  readonly exteriorColor: readonly [number, number, number, number];
  readonly interiorColor: readonly [number, number, number, number];
  /** Full world transform mapping parent-local coordinates to ECEF. */
  readonly worldMatrix: Matrix4;
  /** Local-space ENU up unit vector for gravity and ground-plane collision. */
  readonly upLocal: readonly [number, number, number];
  /** Local-space ground plane offset dot(groundPoint, upLocal). */
  readonly groundLevelLocal: number;
  readonly gravity: number;
  /** Optional parent live rigid-body pose when fracturing an already flying/settled piece. */
  readonly parentPose?: FracturePoseOverride | undefined;
  readonly pkg: FracturePackagePayload;
}

export interface PieceCpuRecord {
  readonly globalPieceIndex: number;
  readonly generation: number;
  readonly fractureId: number;
  readonly groupIndex: number;
  readonly localPieceId: number;
  readonly fractureLevel: number;
  readonly translucent: boolean;
  readonly material: ResolvedDestructionMaterial;
  readonly resolvedMaterial?: ResolvedSliceMaterialParams | undefined;
  readonly allowSecondaryFracture: boolean;
  readonly bornAtMs: number;
  /** Contiguous uint32 index span in opaqueIndex or glassIndex so retirement zeroes out old triangles. */
  readonly indexStart: number;
  readonly indexCount: number;
  alive: boolean;
  /** Piece-local vertex positions relative to piece centroid (for secondary fracturing). */
  readonly localPositions: Float32Array<ArrayBuffer>;
  readonly localIndices: Uint32Array<ArrayBuffer>;
  readonly centroidLocal: readonly [number, number, number];
  readonly extents: readonly [number, number, number, number];
  readonly initVel: readonly [number, number, number];
  readonly initAngVel: readonly [number, number, number];
  readonly mass: number;
  readonly upLocal: readonly [number, number, number];
  readonly groundLevelLocal: number;
  readonly gravityScale: number;
  readonly livePos: RbMutableVec3;
  readonly liveQuat: RbMutableQuat;
  readonly liveVel: RbMutableVec3;
  readonly liveAngVel: RbMutableVec3;
  readonly interpStartPos: RbMutableVec3;
  readonly interpStartQuat: RbMutableQuat;
  interpSpanSec: number;
  interpArrivalSec: number;
  sleeping: boolean;
}

export interface FractureGroupRecord {
  readonly fractureId: number;
  readonly groupIndex: number;
  readonly modelId: number;
  readonly hitKind: 'mztt' | 'gltf' | 'fracture';
  readonly hiddenTarget?: NormalizedModelStyleTarget | undefined;
  readonly featureId?: number | bigint | undefined;
  readonly sourceMesh?: number | undefined;
  readonly sourcePrimitive?: number | undefined;
  readonly component?: number | undefined;
  readonly geometry?: number | undefined;
  readonly translucent: boolean;
  readonly material: ResolvedDestructionMaterial;
  readonly resolvedMaterial?: ResolvedSliceMaterialParams | undefined;
  readonly allowSecondaryFracture: boolean;
  readonly exteriorColor: readonly [number, number, number, number];
  readonly interiorColor: readonly [number, number, number, number];
  readonly worldMatrix: Matrix4;
  readonly upLocal: readonly [number, number, number];
  readonly groundLevelLocal: number;
  readonly gravity: number;
  readonly pieceIndices: number[];
  simTransform?: RigidBodyGroupTransform | undefined;
  retired: boolean;
}

export interface SecondaryFracturePieceSource {
  readonly globalPieceIndex: number;
  readonly fractureId: number;
  readonly modelId: number;
  readonly featureId?: number | bigint | undefined;
  readonly sourceMesh?: number | undefined;
  readonly sourcePrimitive?: number | undefined;
  readonly component?: number | undefined;
  readonly geometry?: number | undefined;
  readonly fractureLevel: number;
  readonly translucent: boolean;
  readonly material: ResolvedDestructionMaterial;
  readonly resolvedMaterial?: ResolvedSliceMaterialParams | undefined;
  readonly allowSecondaryFracture: boolean;
  readonly mass: number;
  readonly exteriorColor: readonly [number, number, number, number];
  readonly interiorColor: readonly [number, number, number, number];
  readonly worldMatrix: Matrix4;
  readonly upLocal: readonly [number, number, number];
  readonly groundLevelLocal: number;
  readonly gravity: number;
  readonly localPositions: Float32Array<ArrayBuffer>;
  readonly localIndices: Uint32Array<ArrayBuffer>;
}

export interface FractureUpload {
  readonly destination: GPUBuffer;
  readonly offset: number;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

export interface FractureMountRollback {
  readonly restore: () => void;
  readonly uploads: FractureUpload[];
  readonly rbAddedSlots: number[];
  readonly rbRemovedSlots: number[];
  staging: FractureBufferHandle | undefined;
  finished: boolean;
}

export interface MountedFracture {
  readonly fractureId: number;
  readonly pieceCount: number;
  readonly triangleCount: number;
  readonly recycledHiddenTargets: readonly NormalizedModelStyleTarget[];
  readonly rollbackHandle?: FractureMountRollback;
}

export interface FractureBufferHandle {
  readonly buffer: GPUBuffer;
  readonly backing?: ManagedBufferBacking | undefined;
}

export interface ReadbackSlot {
  readonly handle: FractureBufferHandle;
  inFlight: boolean;
  encodedThisFrame: boolean;
  wakeRevision: number;
  impactEpoch: number;
}

export interface PendingPoseRead {
  readonly pieceIndex: number;
  readonly generation: number;
  readonly resolve: (pose: FracturePoseOverride) => void;
  readonly reject: (err: unknown) => void;
  encodedHandle?: FractureBufferHandle | undefined;
}

export interface GpuActiveFieldEntry {
  readonly desc: NormalizedPhysicsFieldDesc;
  elapsedSeconds: number;
}

export interface FractureGpuState {
  readonly device: GPUDevice;
  readonly simParams: FractureBufferHandle;
  readonly interpParams: FractureBufferHandle;
  readonly poseAnchors: FractureBufferHandle;
  readonly pieceInit: FractureBufferHandle;
  readonly envData: FractureBufferHandle;
  readonly state: FractureBufferHandle;
  readonly pieceMats: FractureBufferHandle;
  readonly gridBuf: FractureBufferHandle;
  readonly pieceMeta: FractureBufferHandle;
  readonly groupFrames: FractureBufferHandle;
  readonly frameUniform: FractureBufferHandle;
  readonly vertex: FractureBufferHandle;
  readonly opaqueIndex: FractureBufferHandle;
  readonly glassIndex: FractureBufferHandle;
  readonly pieceBoundsSpan: FractureBufferHandle;
  readonly compactedIndex: FractureBufferHandle;
  readonly cullIndirectArgs: FractureBufferHandle;
  readonly cullInitArgs: FractureBufferHandle;
  readonly piecePhase: FractureBufferHandle;
  readonly cullUniform: FractureBufferHandle;
  readonly readbackSlots: readonly ReadbackSlot[];
  readonly physicsPipeline: GPUComputePipeline;
  readonly physicsBindGroup: GPUBindGroup;
  readonly interpPipeline: GPUComputePipeline;
  readonly interpBindGroup: GPUBindGroup;
  readonly cullLayout: GPUBindGroupLayout;
  readonly cullPipeline: GPUComputePipeline;
  readonly cullOpaqueBindGroups: Map<GPUTextureView, GPUBindGroup>;
  readonly cullGlassBindGroups: Map<GPUTextureView, GPUBindGroup>;
  readonly surfaceBindGroupLayout: GPUBindGroupLayout;
  readonly surfaceBindGroup: GPUBindGroup;
  readonly emptyBindGroupLayout: GPUBindGroupLayout;
  readonly emptyBindGroup: GPUBindGroup;
  readonly surfaceModule: GPUShaderModule;
  readonly glassCollectModule: GPUShaderModule;
  readonly pickModule: GPUShaderModule;
  readonly opaquePipelines: Map<string, GPURenderPipeline>;
  readonly glassPipelines: Map<GPUTextureFormat, GPURenderPipeline>;
  pickPipeline: GPURenderPipeline | undefined;
}

export interface FracturePendingCommit {
  readonly nextStateReadSlot: 0 | 1;
  readonly nextMatCurrSlot: 0 | 1;
  readonly nextTick: number;
  readonly nextAccumulator: number;
  readonly nextLastTimeMs: number;
  readonly readbackSlotIndex: number;
  readonly dispatched: number;
  readonly rigidBodyUploadSerial?: number | undefined;
  readonly clearRigidBodyAlign?: boolean | undefined;
  readonly gpuRawDt?: number | undefined;
  readonly nextGpuSimTimeSeconds?: number | undefined;
  readonly gpuAppliedOneShotIds?: readonly number[] | undefined;
}

/** Shared internal state owned by FeatureFractureRuntime and operated on by runtime helper modules. */
export interface FractureRuntimeState {
  readonly backend: WebGPUBackend;
  readonly rigidBody: RigidBodySimulationClient | undefined;
  physicsMode: FracturePhysicsBackendMode;
  gpu: FractureGpuState | undefined;
  closed: boolean;

  capturingMount: FractureMountRollback | undefined;
  readonly stagedMounts: FractureMountRollback[];

  nextFractureId: number;
  readonly groups: FractureGroupRecord[];
  readonly freeGroupSlots: number[];
  groupHighWater: number;

  readonly pieces: Map<number, PieceCpuRecord>;
  readonly pieceGenerations: Uint32Array;
  readonly freePieceSlots: number[];
  pieceHighWater: number;

  vertexCursor: number;
  opaqueIndexCursor: number;
  glassIndexCursor: number;

  opaqueAlivePieces: number;
  glassAlivePieces: number;
  recycledFractures: number;

  stateReadSlot: 0 | 1;
  matCurrSlot: 0 | 1;
  simulationTick: number;
  wakeRevision: number;
  dispatchCount: number;
  activePhysicsPieces: number;
  sleepState: FractureSleepState;
  consecutiveZeroReads: number;
  accumulatorSeconds: number;
  lastEncodeTimeMs: number | undefined;
  gravity: number;
  gravityOverride: number | undefined;
  gpuImpactMinImpulse: number;
  gpuImpactMinSpeed: number;
  impactReadbackEpoch: number;

  pendingCommit: FracturePendingCommit | undefined;
  readonly pendingPoseReads: PendingPoseRead[];

  worldFrame: RigidBodyWorldFrame | undefined;
  worldFrameNotified: boolean;
  gpuSimTimeSeconds: number;
  gpuHasPrevGrid: boolean;
  gpuTotalImpacts: number;
  readonly gpuFields: Map<number, GpuActiveFieldEntry>;
  gpuStaticBoxes: readonly StaticProxyAabb[];
  gpuEnvDirty: boolean;
  readonly gpuEnvBuf: ArrayBuffer;
  readonly gpuEnvF32: Float32Array;
  cpuPoseAnchorsBuf: ArrayBuffer | undefined;
  cpuPoseAnchorsF32: Float32Array<ArrayBuffer> | undefined;
  cpuPoseAnchorsU32: Uint32Array<ArrayBuffer> | undefined;
  interpEpochMs: number | undefined;
  interpLastNowSec: number;
  rigidBodyUploadSerial: number;
  rigidBodyCommittedUploadSerial: number;
  rigidBodyPendingAlign: boolean;
  rigidBodyLastTick: number;
  rigidBodyImpacts: number;
  rigidBodyLastStepMs: number;
  rigidBodyAccumSeconds: number;
  rigidBodyLastEncodeMs: number | undefined;
  onRigidBodyImpacts: ((impacts: readonly RbImpactOut[]) => void) | undefined;
  onWorldFrameReady: ((frame: RigidBodyWorldFrame) => void) | undefined;
  readonly pendingFields: Map<number, NormalizedPhysicsFieldDesc>;

  readonly tmpPoseOut: RbPoseOut;
  readonly tmpImpactOut: RbImpactOut;
  readonly tmpPosSim: RbMutableVec3;
  readonly tmpVelSim: RbMutableVec3;
  readonly tmpAngSim: RbMutableVec3;
  readonly tmpQuatSim: RbMutableQuat;
  readonly tmpPosLocal: RbMutableVec3;
  readonly tmpQuatLocal: RbMutableQuat;
  readonly tmpDispPos: RbMutableVec3;
  readonly tmpDispQuat: RbMutableQuat;
  readonly tmpPrevQuat: RbMutableQuat;

  readonly simParamsBuf: ArrayBuffer;
  readonly simParamsF32: Float32Array;
  readonly simParamsU32: Uint32Array;
  readonly interpParamsBuf: ArrayBuffer;
  readonly interpParamsF32: Float32Array;
  readonly interpParamsU32: Uint32Array;
  readonly frameUniformBuf: ArrayBuffer;
  readonly frameUniformF32: Float32Array;
  readonly frameUniformU32: Uint32Array;
  readonly cullUniformBuf: ArrayBuffer;
  readonly cullUniformF32: Float32Array;
  readonly cullUniformU32: Uint32Array;
  frameOpaqueCulled: boolean;
  frameOpaquePostPending: boolean;
  frameGlassCulled: boolean;
  readonly tmpHigh: number[];
  readonly tmpLow: number[];
  frameSerial: number;
}

export function createFractureRuntimeState(
  backend: WebGPUBackend,
  rigidBody: RigidBodySimulationClient | undefined,
  physicsMode: FracturePhysicsBackendMode | undefined
): FractureRuntimeState {
  const gpuEnvBuf = new ArrayBuffer(ENV_DATA_BYTES);
  const simParamsBuf = new ArrayBuffer(SIM_PARAMS_BYTES);
  const interpParamsBuf = new ArrayBuffer(32);
  const frameUniformBuf = new ArrayBuffer(224);
  const cullUniformBuf = new ArrayBuffer(CULL_UNIFORM_BYTES);
  return {
    backend,
    rigidBody,
    physicsMode: physicsMode ?? (rigidBody !== undefined ? 'wasm-rapier' : 'gpu'),
    gpu: undefined,
    closed: false,
    capturingMount: undefined,
    stagedMounts: [],
    nextFractureId: 1,
    groups: [],
    freeGroupSlots: [],
    groupHighWater: 0,
    pieces: new Map(),
    pieceGenerations: new Uint32Array(MAX_PIECES),
    freePieceSlots: [],
    pieceHighWater: 0,
    vertexCursor: 0,
    opaqueIndexCursor: 0,
    glassIndexCursor: 0,
    opaqueAlivePieces: 0,
    glassAlivePieces: 0,
    recycledFractures: 0,
    stateReadSlot: 0,
    matCurrSlot: 0,
    simulationTick: 0,
    wakeRevision: 0,
    dispatchCount: 0,
    activePhysicsPieces: 0,
    sleepState: 'idle',
    consecutiveZeroReads: 0,
    accumulatorSeconds: 0,
    lastEncodeTimeMs: undefined,
    gravity: 9.81,
    gravityOverride: undefined,
    gpuImpactMinImpulse: GPU_IMPACT_MIN_IMPULSE,
    gpuImpactMinSpeed: GPU_IMPACT_MIN_SPEED,
    impactReadbackEpoch: 0,
    pendingCommit: undefined,
    pendingPoseReads: [],
    worldFrame: undefined,
    worldFrameNotified: false,
    gpuSimTimeSeconds: 0,
    gpuHasPrevGrid: false,
    gpuTotalImpacts: 0,
    gpuFields: new Map(),
    gpuStaticBoxes: [],
    gpuEnvDirty: true,
    gpuEnvBuf,
    gpuEnvF32: new Float32Array(gpuEnvBuf),
    cpuPoseAnchorsBuf: undefined,
    cpuPoseAnchorsF32: undefined,
    cpuPoseAnchorsU32: undefined,
    interpEpochMs: undefined,
    interpLastNowSec: 0,
    rigidBodyUploadSerial: 0,
    rigidBodyCommittedUploadSerial: 0,
    rigidBodyPendingAlign: false,
    rigidBodyLastTick: 0,
    rigidBodyImpacts: 0,
    rigidBodyLastStepMs: 0,
    rigidBodyAccumSeconds: 0,
    rigidBodyLastEncodeMs: undefined,
    onRigidBodyImpacts: undefined,
    onWorldFrameReady: undefined,
    pendingFields: new Map(),
    tmpPoseOut: { pos: [0, 0, 0], slotAndState: 0, quat: [0, 0, 0, 1] },
    tmpImpactOut: {
      slotA: 0,
      slotB: 0,
      impulse: 0,
      closingSpeed: 0,
      point: [0, 0, 0],
      flags: 0,
    },
    tmpPosSim: [0, 0, 0],
    tmpVelSim: [0, 0, 0],
    tmpAngSim: [0, 0, 0],
    tmpQuatSim: [0, 0, 0, 1],
    tmpPosLocal: [0, 0, 0],
    tmpQuatLocal: [0, 0, 0, 1],
    tmpDispPos: [0, 0, 0],
    tmpDispQuat: [0, 0, 0, 1],
    tmpPrevQuat: [0, 0, 0, 1],
    simParamsBuf,
    simParamsF32: new Float32Array(simParamsBuf),
    simParamsU32: new Uint32Array(simParamsBuf),
    interpParamsBuf,
    interpParamsF32: new Float32Array(interpParamsBuf),
    interpParamsU32: new Uint32Array(interpParamsBuf),
    frameUniformBuf,
    frameUniformF32: new Float32Array(frameUniformBuf),
    frameUniformU32: new Uint32Array(frameUniformBuf),
    cullUniformBuf,
    cullUniformF32: new Float32Array(cullUniformBuf),
    cullUniformU32: new Uint32Array(cullUniformBuf),
    frameOpaqueCulled: false,
    frameOpaquePostPending: false,
    frameGlassCulled: false,
    tmpHigh: [0, 0, 0, 0],
    tmpLow: [0, 0, 0, 0],
    frameSerial: 0,
  };
}

export function useRigidBodyBackend(s: FractureRuntimeState): boolean {
  return s.physicsMode === 'wasm-rapier' && s.rigidBody !== undefined && s.rigidBody.available;
}

export function hasActiveFractures(s: FractureRuntimeState): boolean {
  return s.opaqueAlivePieces > 0 || s.glassAlivePieces > 0;
}

export function ensureCpuPoseAnchors(s: FractureRuntimeState): {
  readonly buf: ArrayBuffer;
  readonly f32: Float32Array<ArrayBuffer>;
  readonly u32: Uint32Array<ArrayBuffer>;
} {
  if (
    s.cpuPoseAnchorsBuf === undefined ||
    s.cpuPoseAnchorsF32 === undefined ||
    s.cpuPoseAnchorsU32 === undefined
  ) {
    s.cpuPoseAnchorsBuf = new ArrayBuffer(MAX_PIECES * POSE_ANCHOR_BYTES);
    s.cpuPoseAnchorsF32 = new Float32Array(s.cpuPoseAnchorsBuf);
    s.cpuPoseAnchorsU32 = new Uint32Array(s.cpuPoseAnchorsBuf);
  }
  return {
    buf: s.cpuPoseAnchorsBuf,
    f32: s.cpuPoseAnchorsF32,
    u32: s.cpuPoseAnchorsU32,
  };
}

export function ensureGroupSimTransform(
  s: FractureRuntimeState,
  grp: FractureGroupRecord
): RigidBodyGroupTransform | undefined {
  if (s.worldFrame === undefined) {
    return undefined;
  }
  if (grp.simTransform === undefined) {
    grp.simTransform = new RigidBodyGroupTransform(s.worldFrame, grp.worldMatrix);
  }
  return grp.simTransform;
}

export function notifyGpuWorldFrameIfReady(s: FractureRuntimeState): void {
  if (s.worldFrame !== undefined && !s.worldFrameNotified) {
    s.worldFrameNotified = true;
    s.onWorldFrameReady?.(s.worldFrame);
  }
}

export function uploadFrameUniforms(s: FractureRuntimeState, gpu: FractureGpuState): void {
  const currMatSlot = s.pendingCommit?.nextMatCurrSlot ?? s.matCurrSlot;
  const prevMatSlot = s.matCurrSlot;
  s.frameUniformU32[52] = currMatSlot;
  s.frameUniformU32[53] = prevMatSlot;
  gpu.device.queue.writeBuffer(gpu.frameUniform.buffer, 0, s.frameUniformBuf);
}

export function resolveFieldToSimFrame(
  field: NormalizedPhysicsFieldDesc,
  frame: RigidBodyWorldFrame
): NormalizedPhysicsFieldDesc {
  if (field.centerSpace === 'sim') {
    return field;
  }
  if (field.centerSpace === 'anchorRelative') {
    return {
      ...field,
      centerSpace: 'sim',
      center: [field.center[0], field.center[1], frame.groundOffset + field.center[2]],
    };
  }
  const simPt = Matrix4.multiplyByPoint(
    frame.ecefToEnu,
    new Cartesian3(field.center[0], field.center[1], field.center[2]),
    new Cartesian3()
  );
  return {
    ...field,
    centerSpace: 'sim',
    center: [simPt.x, simPt.y, simPt.z],
  };
}

/**
 * Compute quadratic aerodynamic drag coefficient k = 0.5 * rho_air * Cd * A_eff / mass (units: 1/m)
 * matching the Rapier3D WASM aerodynamic model so glass sheets experience realistic wind resistance
 * and terminal velocity while dense concrete/metal chunks drop decisively.
 */
export function computePieceAeroDragK(
  hx: number,
  hy: number,
  hz: number,
  mass: number,
  dragScale = 1.0
): number {
  const lx = Math.max(0.02, hx * 2);
  const ly = Math.max(0.02, hy * 2);
  const lz = Math.max(0.02, hz * 2);
  const faceXY = lx * ly;
  const faceYZ = ly * lz;
  const faceZX = lz * lx;
  const maxFace = Math.max(faceXY, faceYZ, faceZX);
  const meanFace = (faceXY + faceYZ + faceZX) / 3;
  const effArea = meanFace + 0.35 * maxFace;
  const safeMass = Math.max(0.05, mass);
  return Math.max(0.0004, Math.min(0.032, 0.0018 * (effArea / safeMass) * dragScale));
}

export function materialCodeForPreset(
  material: ResolvedDestructionMaterial,
  explicitSlot?: number
): number {
  if (explicitSlot !== undefined && explicitSlot >= 0 && explicitSlot < 256) {
    return explicitSlot;
  }
  switch (material) {
    case 'glass':
      return 0;
    case 'concrete':
      return 1;
    case 'metal':
      return 2;
    case 'masonry':
      return 3;
    case 'wood':
      return 4;
    default:
      return 1;
  }
}

export function fieldKindCode(kind: PhysicsFieldKind): number {
  switch (kind) {
    case 'radialBlast':
      return 1;
    case 'vortex':
      return 2;
    case 'wind':
      return 3;
    case 'gravityWell':
      return 4;
  }
}

export function fieldFalloffCode(falloff: PhysicsFieldFalloff): number {
  switch (falloff) {
    case 'none':
      return 0;
    case 'linear':
      return 1;
    case 'quadratic':
      return 2;
    case 'smoothstep':
      return 3;
  }
}

export function isPureTranslationWithZUp(
  worldMatrix: Matrix4,
  upLocal: readonly [number, number, number]
): boolean {
  const m = worldMatrix;
  return (
    Math.abs(m[0]! - 1) < 1e-6 &&
    Math.abs(m[1]!) < 1e-6 &&
    Math.abs(m[2]!) < 1e-6 &&
    Math.abs(m[4]!) < 1e-6 &&
    Math.abs(m[5]! - 1) < 1e-6 &&
    Math.abs(m[6]!) < 1e-6 &&
    Math.abs(m[8]!) < 1e-6 &&
    Math.abs(m[9]!) < 1e-6 &&
    Math.abs(m[10]! - 1) < 1e-6 &&
    Math.abs(upLocal[0]) < 1e-5 &&
    Math.abs(upLocal[1]) < 1e-5 &&
    Math.abs(upLocal[2] - 1) < 1e-5
  );
}

export function isIdentityMatrix4(m: Matrix4): boolean {
  return (
    Math.abs(m[0]! - 1) < 1e-6 &&
    Math.abs(m[1]!) < 1e-6 &&
    Math.abs(m[2]!) < 1e-6 &&
    Math.abs(m[4]!) < 1e-6 &&
    Math.abs(m[5]! - 1) < 1e-6 &&
    Math.abs(m[6]!) < 1e-6 &&
    Math.abs(m[8]!) < 1e-6 &&
    Math.abs(m[9]!) < 1e-6 &&
    Math.abs(m[10]! - 1) < 1e-6 &&
    Math.abs(m[12]!) < 1e-6 &&
    Math.abs(m[13]!) < 1e-6 &&
    Math.abs(m[14]!) < 1e-6
  );
}

/**
 * Create a shared ENU simulation frame for GPU Compute mode. Preserves pure-translation +Z-up
 * matrices verbatim (keeping exact Cesium High/Low anchor parity for local/unit fixtures) while
 * unifying rotated multi-section geographic models into one shared WGS84 ENU frame.
 */
export function createSharedGpuWorldFrame(
  groupWorldMatrix: Matrix4,
  upLocal: readonly [number, number, number],
  groundLevelLocal: number,
  seedPointLocal: readonly [number, number, number]
): RigidBodyWorldFrame {
  if (isPureTranslationWithZUp(groupWorldMatrix, upLocal)) {
    const enuToEcef = Matrix4.clone(groupWorldMatrix);
    const ecefToEnu = Matrix4.inverseTransformation(enuToEcef, new Matrix4());
    const originEcef = new Cartesian3(enuToEcef[12]!, enuToEcef[13]!, enuToEcef[14]!);
    return {
      geographic: Cartesian3.magnitude(originEcef) > 1e5,
      originEcef,
      enuToEcef,
      ecefToEnu,
      groundOffset: groundLevelLocal,
    };
  }
  return createRigidBodyWorldFrame(groupWorldMatrix, upLocal, groundLevelLocal, seedPointLocal);
}

export function rotateVecByQuat(
  q: readonly [number, number, number, number],
  v: readonly [number, number, number]
): readonly [number, number, number] {
  const qx = q[0];
  const qy = q[1];
  const qz = q[2];
  const qw = q[3];
  const tx = 2 * (qy * v[2] - qz * v[1]);
  const ty = 2 * (qz * v[0] - qx * v[2]);
  const tz = 2 * (qx * v[1] - qy * v[0]);
  return [
    v[0] + qw * tx + (qy * tz - qz * ty),
    v[1] + qw * ty + (qz * tx - qx * tz),
    v[2] + qw * tz + (qx * ty - qy * tx),
  ];
}

export function writeQuatMatrix3x4(
  out: Float32Array,
  offset: number,
  q: readonly [number, number, number, number],
  pos: readonly [number, number, number]
): void {
  const x = q[0];
  const y = q[1];
  const z = q[2];
  const w = q[3];
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;
  out[offset] = 1 - 2 * (yy + zz);
  out[offset + 1] = 2 * (xy - wz);
  out[offset + 2] = 2 * (xz + wy);
  out[offset + 3] = pos[0];
  out[offset + 4] = 2 * (xy + wz);
  out[offset + 5] = 1 - 2 * (xx + zz);
  out[offset + 6] = 2 * (yz - wx);
  out[offset + 7] = pos[1];
  out[offset + 8] = 2 * (xz - wy);
  out[offset + 9] = 2 * (yz + wx);
  out[offset + 10] = 1 - 2 * (xx + yy);
  out[offset + 11] = pos[2];
}

/** Extract local-frame angular velocity vector from two consecutive unit orientations over `1 / invDt`. */
export function extractAngularVelocityFromQuats(
  prevQ: readonly [number, number, number, number],
  nextQ: readonly [number, number, number, number],
  invDt: number,
  out: RbMutableVec3
): void {
  const px = -prevQ[0];
  const py = -prevQ[1];
  const pz = -prevQ[2];
  const pw = prevQ[3];
  const nx = nextQ[0];
  const ny = nextQ[1];
  const nz = nextQ[2];
  const nw = nextQ[3];
  let dx = nw * px + nx * pw + ny * pz - nz * py;
  let dy = nw * py - nx * pz + ny * pw + nz * px;
  let dz = nw * pz + nx * py - ny * px + nz * pw;
  let dw = nw * pw - nx * px - ny * py - nz * pz;
  if (dw < 0) {
    dx = -dx;
    dy = -dy;
    dz = -dz;
    dw = -dw;
  }
  const sinHalf = Math.hypot(dx, dy, dz);
  if (sinHalf < 1e-5) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    return;
  }
  const angle = 2 * Math.atan2(sinHalf, Math.min(1, dw));
  const speed = Math.min(30, angle * invDt);
  const scale = speed / sinHalf;
  out[0] = dx * scale;
  out[1] = dy * scale;
  out[2] = dz * scale;
}

/**
 * Evaluate the exact same interpolation + bounded ballistic extrapolation formula executed by
 * `fracturePoseInterp.wgsl`, used on CPU only when a new Rapier snapshot arrives (to keep C0
 * continuity from the live on-screen pose) or when a secondary fracture queries a flying shard.
 */
export function evaluatePieceDisplayPose(
  piece: PieceCpuRecord,
  nowSec: number,
  gravity: number,
  maxExtrapSec: number,
  outPos: RbMutableVec3,
  outQuat: RbMutableQuat
): void {
  const gx = piece.livePos[0];
  const gy = piece.livePos[1];
  const gz = piece.livePos[2];
  const gqx = piece.liveQuat[0];
  const gqy = piece.liveQuat[1];
  const gqz = piece.liveQuat[2];
  const gqw = piece.liveQuat[3];

  if (piece.sleeping) {
    outPos[0] = gx;
    outPos[1] = gy;
    outPos[2] = gz;
    outQuat[0] = gqx;
    outQuat[1] = gqy;
    outQuat[2] = gqz;
    outQuat[3] = gqw;
    return;
  }

  const elapsed = piece.interpArrivalSec < 0 ? 0 : Math.max(0, nowSec - piece.interpArrivalSec);
  const span = Math.max(0, piece.interpSpanSec);

  if (span > 1e-4) {
    const alpha = Math.min(1, elapsed / span);
    const sx = piece.interpStartPos[0];
    const sy = piece.interpStartPos[1];
    const sz = piece.interpStartPos[2];
    outPos[0] = sx + (gx - sx) * alpha;
    outPos[1] = sy + (gy - sy) * alpha;
    outPos[2] = sz + (gz - sz) * alpha;

    const sqx = piece.interpStartQuat[0];
    const sqy = piece.interpStartQuat[1];
    const sqz = piece.interpStartQuat[2];
    const sqw = piece.interpStartQuat[3];
    const flip = sqx * gqx + sqy * gqy + sqz * gqz + sqw * gqw < 0 ? -1 : 1;
    const bx = sqx + (gqx * flip - sqx) * alpha;
    const by = sqy + (gqy * flip - sqy) * alpha;
    const bz = sqz + (gqz * flip - sqz) * alpha;
    const bw = sqw + (gqw * flip - sqw) * alpha;
    const len = Math.hypot(bx, by, bz, bw);
    if (len > 1e-6) {
      const inv = 1 / len;
      outQuat[0] = bx * inv;
      outQuat[1] = by * inv;
      outQuat[2] = bz * inv;
      outQuat[3] = bw * inv;
    } else {
      outQuat[0] = gqx;
      outQuat[1] = gqy;
      outQuat[2] = gqz;
      outQuat[3] = gqw;
    }
    return;
  }

  const extraDt = Math.min(elapsed, maxExtrapSec);
  const up = piece.upLocal;
  const halfG = 0.5 * gravity * piece.gravityScale * extraDt * extraDt;
  let px = gx + piece.liveVel[0] * extraDt - up[0] * halfG;
  let py = gy + piece.liveVel[1] * extraDt - up[1] * halfG;
  let pz = gz + piece.liveVel[2] * extraDt - up[2] * halfG;
  const minHalf = Math.max(0.02, Math.min(piece.extents[0], piece.extents[1], piece.extents[2]));
  const heightAbove = px * up[0] + py * up[1] + pz * up[2] - piece.groundLevelLocal;
  if (heightAbove < minHalf) {
    const push = minHalf - heightAbove;
    px += up[0] * push;
    py += up[1] * push;
    pz += up[2] * push;
  }
  outPos[0] = px;
  outPos[1] = py;
  outPos[2] = pz;

  const wx = piece.liveAngVel[0];
  const wy = piece.liveAngVel[1];
  const wz = piece.liveAngVel[2];
  const halfDt = 0.5 * extraDt;
  const dqx = (wx * gqw + wy * gqz - wz * gqy) * halfDt;
  const dqy = (-wx * gqz + wy * gqw + wz * gqx) * halfDt;
  const dqz = (wx * gqy - wy * gqx + wz * gqw) * halfDt;
  const dqw = (-wx * gqx - wy * gqy - wz * gqz) * halfDt;
  const nqx = gqx + dqx;
  const nqy = gqy + dqy;
  const nqz = gqz + dqz;
  const nqw = gqw + dqw;
  const qLen = Math.hypot(nqx, nqy, nqz, nqw);
  if (qLen > 1e-6) {
    const inv = 1 / qLen;
    outQuat[0] = nqx * inv;
    outQuat[1] = nqy * inv;
    outQuat[2] = nqz * inv;
    outQuat[3] = nqw * inv;
  } else {
    outQuat[0] = gqx;
    outQuat[1] = gqy;
    outQuat[2] = gqz;
    outQuat[3] = gqw;
  }
}

export function writePoseAnchorRecord(
  f32: Float32Array,
  u32: Uint32Array,
  offsetFloats: number,
  piece: PieceCpuRecord
): void {
  f32[offsetFloats] = piece.interpStartPos[0];
  f32[offsetFloats + 1] = piece.interpStartPos[1];
  f32[offsetFloats + 2] = piece.interpStartPos[2];
  f32[offsetFloats + 3] = piece.interpSpanSec;
  f32[offsetFloats + 4] = piece.interpStartQuat[0];
  f32[offsetFloats + 5] = piece.interpStartQuat[1];
  f32[offsetFloats + 6] = piece.interpStartQuat[2];
  f32[offsetFloats + 7] = piece.interpStartQuat[3];
  f32[offsetFloats + 8] = piece.livePos[0];
  f32[offsetFloats + 9] = piece.livePos[1];
  f32[offsetFloats + 10] = piece.livePos[2];
  f32[offsetFloats + 11] = piece.interpArrivalSec;
  f32[offsetFloats + 12] = piece.liveQuat[0];
  f32[offsetFloats + 13] = piece.liveQuat[1];
  f32[offsetFloats + 14] = piece.liveQuat[2];
  f32[offsetFloats + 15] = piece.liveQuat[3];
  f32[offsetFloats + 16] = piece.liveVel[0];
  f32[offsetFloats + 17] = piece.liveVel[1];
  f32[offsetFloats + 18] = piece.liveVel[2];
  let flags = piece.alive ? POSE_ANCHOR_FLAG_ALIVE : 0;
  if (piece.sleeping) {
    flags |= POSE_ANCHOR_FLAG_SLEEPING;
  } else if (piece.alive) {
    flags |= POSE_ANCHOR_FLAG_GRAVITY;
  }
  u32[offsetFloats + 19] = flags >>> 0;
  f32[offsetFloats + 20] = piece.liveAngVel[0];
  f32[offsetFloats + 21] = piece.liveAngVel[1];
  f32[offsetFloats + 22] = piece.liveAngVel[2];
  f32[offsetFloats + 23] = 0;
}
