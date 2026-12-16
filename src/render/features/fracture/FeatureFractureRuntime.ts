import { Cartesian3, Matrix4 } from '@cesium/core';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../gpu/buffers/GpuBufferManager.js';
import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { TemporalGeometry } from '../temporalReconstruction/TemporalGeometry.js';
import type { PickDraws } from '../picking/PickPass.js';
import type { ScenePickResult } from '../../../shared/data/ScenePick.js';
import type { NormalizedModelStyleTarget } from '../../../shared/protocol/ModelStyleProtocol.js';
import type {
  FeatureFractureRuntimeSnapshot,
  FracturePackagePayload,
  FracturePhysicsBackendMode,
  FractureSleepState,
} from '../../../shared/protocol/FeatureFractureProtocol.js';
import {
  RB_BODY_DYNAMIC,
  RB_IMPACT_OUT_BYTES,
  RB_POSE_OUT_BYTES,
  RB_SHAPE_BOX,
  RB_SHAPE_CONVEX_HULL,
  RB_STATE_SLEEPING,
  readRigidBodyImpact,
  readRigidBodyPose,
  unpackSlot,
  unpackStateBits,
} from '../../../shared/protocol/RigidBodyProtocol.js';
import type {
  RbBodyDesc,
  RbImpactOut,
  RbMutableQuat,
  RbMutableVec3,
  RbPoseOut,
} from '../../../shared/protocol/RigidBodyProtocol.js';
import {
  createRigidBodyWorldFrame,
  RigidBodyGroupTransform,
} from '../../../shared/rigidBody/RigidBodyFrame.js';
import type { RigidBodyWorldFrame } from '../../../shared/rigidBody/RigidBodyFrame.js';
import type {
  NormalizedPhysicsFieldDesc,
  PhysicsFieldFalloff,
  PhysicsFieldKind,
} from '../../../shared/fields/FieldTypes.js';
import type { ImpactPieceMetadata } from '../../../shared/rigidBody/ImpactDamageRules.js';
import {
  getDestructionMaterialPreset,
  type ResolvedDestructionMaterial,
} from '../../../shared/destruction/DestructionMaterialPresets.js';
import type { ResolvedSliceMaterialParams } from '../../../shared/destruction/DestructionMaterialProtocol.js';
import type { RigidBodySimulationClient } from '../rigidBody/RigidBodySimulationClient.js';
import type { StaticProxyAabb } from '../rigidBody/StaticColliderSync.js';
import highLowCode from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import nativeGlassOitInsertCode from '../../gpu/shaderLibrary/nativeGlassOitInsert.wgsl';
import quaternionCode from '../../gpu/shaderLibrary/quaternion.wgsl';
import glassCollectCode from '../virtualGeometry/shaders/nativeGlassCollect.wgsl';
import physicsCode from './shaders/fracturePhysics.wgsl';
import poseInterpCode from './shaders/fracturePoseInterp.wgsl';
import surfaceCode from './shaders/fractureSurface.wgsl';
import pickCode from './shaders/fracturePick.wgsl';

const FIXED_DT = 1 / 60;
const MAX_SUB_STEPS = 4;
const MAX_DELTA_SECONDS = 0.1;
// Bound initial pre-first-step launch prediction to one 60Hz tick so first Rapier snapshot never rewinds.
const MAX_LAUNCH_PREDICT_SECONDS = FIXED_DT;
const READBACK_SLOTS = 2;

const MAX_GROUPS = 256;
const MAX_PIECES = 4096;
const MAX_VERTICES = 524_288;
const MAX_INDICES = 1_572_864;

const VERTEX_STRIDE_BYTES = 32; // posLocal(12) + normLocal(12) + vertTag(8)
const SIM_PARAMS_BYTES = 96; // 6 x vec4 (stepCfg, layoutInfo, frameInfo, sleepCfg, worldCfg, countsCfg)
const PIECE_INIT_BYTES = 96; // 6 x vec4 (centroidMass, extentsRad, upGround, materialCfg, aeroCfg, ownerInfo)
const PIECE_META_BYTES = 48; // info(vec4u) + exteriorColor(vec4f) + interiorColor(vec4f)
const GROUP_FRAME_BYTES = 96; // linearWorld(mat4x4f) + anchorHigh(vec4f) + anchorLow(vec4f)
const ENV_FIELDS_MAX = 16;
const ENV_FIELD_BYTES = 64; // 4 x vec4f
const ENV_STATIC_BOXES_MAX = 32;
const ENV_STATIC_BOX_BYTES = 32; // 2 x vec4f
const ENV_DATA_BYTES = ENV_FIELDS_MAX * ENV_FIELD_BYTES + ENV_STATIC_BOXES_MAX * ENV_STATIC_BOX_BYTES; // 2048B
const MAX_GPU_IMPACTS = 16;
const STATE_HEADER_BYTES = 16 + MAX_GPU_IMPACTS * RB_IMPACT_OUT_BYTES; // 528B: header(16) + 16 x 32B impacts
const STATE_PER_PIECE_BYTES = 64; // 4 x vec4f
const MAT_PER_PIECE_BYTES = 48; // 3 x vec4f
const GRID_BUCKETS = 4096;
const GRID_BUCKET_CAP = 8;
const GRID_COUNTS_BYTES = GRID_BUCKETS * 4; // 16384B per ping-pong grid slot
const GRID_BUF_BYTES = (2 * GRID_BUCKETS + 2 * GRID_BUCKETS * GRID_BUCKET_CAP) * 4; // 294912B
const GPU_GRID_CELL_SIZE = 2.5;
const GPU_IMPACT_MIN_IMPULSE = 1.2;
const GPU_IMPACT_MIN_SPEED = 3.2;
const POSE_ANCHOR_BYTES = 96; // 6 x vec4f (24 float32 words)
const POSE_ANCHOR_FLOATS = 24;
const POSE_ANCHOR_FLAG_ALIVE = 1;
const POSE_ANCHOR_FLAG_SLEEPING = 2;
const POSE_ANCHOR_FLAG_GRAVITY = 4;

const USAGE_VERTEX = 0x20;
const USAGE_INDEX = 0x10;
const USAGE_UNIFORM = 0x40;
const USAGE_STORAGE = 0x80;
const USAGE_COPY_SRC = 0x04;
const USAGE_COPY_DST = 0x08;
const USAGE_MAP_READ = 0x01;
const STAGE_VERTEX = 0x1;
const STAGE_FRAGMENT = 0x2;
const STAGE_COMPUTE = 0x4;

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

interface PieceCpuRecord {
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

interface FractureGroupRecord {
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

interface FractureUpload {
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

interface FractureBufferHandle {
  readonly buffer: GPUBuffer;
  readonly backing?: ManagedBufferBacking | undefined;
}

interface ReadbackSlot {
  readonly handle: FractureBufferHandle;
  inFlight: boolean;
  encodedThisFrame: boolean;
  wakeRevision: number;
  impactEpoch: number;
}

interface PendingPoseRead {
  readonly pieceIndex: number;
  readonly generation: number;
  readonly resolve: (pose: FracturePoseOverride) => void;
  readonly reject: (err: unknown) => void;
  encodedHandle?: FractureBufferHandle | undefined;
}

interface GpuActiveFieldEntry {
  readonly desc: NormalizedPhysicsFieldDesc;
  elapsedSeconds: number;
}

interface FractureGpuState {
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
  readonly readbackSlots: readonly ReadbackSlot[];
  readonly physicsPipeline: GPUComputePipeline;
  readonly physicsBindGroup: GPUBindGroup;
  readonly interpPipeline: GPUComputePipeline;
  readonly interpBindGroup: GPUBindGroup;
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

/**
 * Compute quadratic aerodynamic drag coefficient k = 0.5 * rho_air * Cd * A_eff / mass (units: 1/m)
 * matching the Rapier3D WASM aerodynamic model so glass sheets experience realistic wind resistance
 * and terminal velocity while dense concrete/metal chunks drop decisively.
 */
function computePieceAeroDragK(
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

function materialCodeForPreset(material: ResolvedDestructionMaterial, explicitSlot?: number): number {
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

function fieldKindCode(kind: PhysicsFieldKind): number {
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

function fieldFalloffCode(falloff: PhysicsFieldFalloff): number {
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

function isPureTranslationWithZUp(worldMatrix: Matrix4, upLocal: readonly [number, number, number]): boolean {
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

function isIdentityMatrix4(m: Matrix4): boolean {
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
function createSharedGpuWorldFrame(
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

function rotateVecByQuat(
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

function writeQuatMatrix3x4(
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
function extractAngularVelocityFromQuats(
  prevQ: readonly [number, number, number, number],
  nextQ: readonly [number, number, number, number],
  invDt: number,
  out: RbMutableVec3
): void {
  // qDelta = nextQ * conj(prevQ)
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
function evaluatePieceDisplayPose(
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

function writePoseAnchorRecord(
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

/**
 * Scene Worker GPU runtime owning the unified bounded fracture pool, transactional stateful rigid-body
 * physics with versioned auto-sleep (0 dispatch when settled), opaque/HDR/TAA rendering, native OIT
 * glass shard collection, and Reverse-Z shard picking with secondary fracture support.
 */
export class FeatureFractureRuntime {
  private _gpu: FractureGpuState | undefined;
  private _closed = false;

  private _capturingMount: FractureMountRollback | undefined;
  private readonly _stagedMounts: FractureMountRollback[] = [];

  private _nextFractureId = 1;
  private readonly _groups: FractureGroupRecord[] = [];
  private readonly _freeGroupSlots: number[] = [];
  private _groupHighWater = 0;

  private readonly _pieces = new Map<number, PieceCpuRecord>();
  private readonly _pieceGenerations = new Uint32Array(MAX_PIECES);
  private readonly _freePieceSlots: number[] = [];
  private _pieceHighWater = 0;

  private _vertexCursor = 0;
  private _opaqueIndexCursor = 0;
  private _glassIndexCursor = 0;

  private _opaqueAlivePieces = 0;
  private _glassAlivePieces = 0;
  private _recycledFractures = 0;

  // Transactional physics state (S3 P0-5 / P0-6 pattern).
  private _stateReadSlot: 0 | 1 = 0;
  private _matCurrSlot: 0 | 1 = 0;
  private _simulationTick = 0;
  private _wakeRevision = 0;
  private _dispatchCount = 0;
  private _activePhysicsPieces = 0;
  private _sleepState: FractureSleepState = 'idle';
  private _consecutiveZeroReads = 0;
  private _accumulatorSeconds = 0;
  private _lastEncodeTimeMs: number | undefined;
  private _gravity = 9.81;
  private _gravityOverride: number | undefined;

  private _pendingCommit:
    | {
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
    | undefined;

  private readonly _pendingPoseReads: PendingPoseRead[] = [];

  // Physics backend selector: GPU Compute (default in ModelCollection for 120-240Hz real-time destruction)
  // or Resource Worker Rapier3D WASM rigid-body simulation (retained switchable high-precision backend).
  private _physicsMode: FracturePhysicsBackendMode;
  private readonly _rigidBody: RigidBodySimulationClient | undefined;
  private _worldFrame: RigidBodyWorldFrame | undefined;
  private _worldFrameNotified = false;
  private _gpuSimTimeSeconds = 0;
  private _gpuHasPrevGrid = false;
  private _gpuTotalImpacts = 0;
  private readonly _gpuFields = new Map<number, GpuActiveFieldEntry>();
  private _gpuStaticBoxes: readonly StaticProxyAabb[] = [];
  private _gpuEnvDirty = true;
  private readonly _gpuEnvBuf = new ArrayBuffer(ENV_DATA_BYTES);
  private readonly _gpuEnvF32 = new Float32Array(this._gpuEnvBuf);
  private _cpuPoseAnchorsBuf: ArrayBuffer | undefined;
  private _cpuPoseAnchorsF32: Float32Array<ArrayBuffer> | undefined;
  private _cpuPoseAnchorsU32: Uint32Array<ArrayBuffer> | undefined;
  private _interpEpochMs: number | undefined;
  private _interpLastNowSec = 0;
  private _rigidBodyUploadSerial = 0;
  private _rigidBodyCommittedUploadSerial = 0;
  private _rigidBodyPendingAlign = false;
  private _rigidBodyLastTick = 0;
  private _rigidBodyImpacts = 0;
  private _rigidBodyLastStepMs = 0;
  private _rigidBodyAccumSeconds = 0;
  private _rigidBodyLastEncodeMs: number | undefined;
  private _onRigidBodyImpacts: ((impacts: readonly RbImpactOut[]) => void) | undefined;
  private _onWorldFrameReady: ((frame: RigidBodyWorldFrame) => void) | undefined;
  private readonly _pendingFields = new Map<number, NormalizedPhysicsFieldDesc>();

  // Reusable scratch for zero-allocation rigid-body pose/impact unpacking.
  private readonly _tmpPoseOut: RbPoseOut = { pos: [0, 0, 0], slotAndState: 0, quat: [0, 0, 0, 1] };
  private readonly _tmpImpactOut: RbImpactOut = {
    slotA: 0,
    slotB: 0,
    impulse: 0,
    closingSpeed: 0,
    point: [0, 0, 0],
    flags: 0,
  };
  private readonly _tmpPosSim: RbMutableVec3 = [0, 0, 0];
  private readonly _tmpVelSim: RbMutableVec3 = [0, 0, 0];
  private readonly _tmpAngSim: RbMutableVec3 = [0, 0, 0];
  private readonly _tmpQuatSim: RbMutableQuat = [0, 0, 0, 1];
  private readonly _tmpPosLocal: RbMutableVec3 = [0, 0, 0];
  private readonly _tmpQuatLocal: RbMutableQuat = [0, 0, 0, 1];
  private readonly _tmpDispPos: RbMutableVec3 = [0, 0, 0];
  private readonly _tmpDispQuat: RbMutableQuat = [0, 0, 0, 1];
  private readonly _tmpPrevQuat: RbMutableQuat = [0, 0, 0, 1];

  // Reusable CPU staging views (zero per-frame allocations).
  private readonly _simParamsBuf = new ArrayBuffer(SIM_PARAMS_BYTES);
  private readonly _simParamsF32 = new Float32Array(this._simParamsBuf);
  private readonly _simParamsU32 = new Uint32Array(this._simParamsBuf);
  private readonly _interpParamsBuf = new ArrayBuffer(32);
  private readonly _interpParamsF32 = new Float32Array(this._interpParamsBuf);
  private readonly _interpParamsU32 = new Uint32Array(this._interpParamsBuf);
  private readonly _frameUniformBuf = new ArrayBuffer(224);
  private readonly _frameUniformF32 = new Float32Array(this._frameUniformBuf);
  private readonly _frameUniformU32 = new Uint32Array(this._frameUniformBuf);
  private readonly _tmpHigh = [0, 0, 0, 0];
  private readonly _tmpLow = [0, 0, 0, 0];
  private _frameSerial = 0;

  constructor(
    private readonly _backend: WebGPUBackend,
    rigidBody?: RigidBodySimulationClient,
    physicsMode?: FracturePhysicsBackendMode
  ) {
    this._rigidBody = rigidBody;
    this._physicsMode = physicsMode ?? (rigidBody !== undefined ? 'wasm-rapier' : 'gpu');
  }

  private get _useRigidBodyBackend(): boolean {
    return this._physicsMode === 'wasm-rapier' && this._rigidBody !== undefined && this._rigidBody.available;
  }

  /** Active physics backend preference (`'gpu'` full GPU Compute or `'wasm-rapier'` Rapier3D WASM). */
  get physicsMode(): FracturePhysicsBackendMode {
    return this._physicsMode;
  }

  /** Switch active fracture physics backend between full GPU Compute and Rapier3D WASM. */
  setPhysicsBackend(mode: FracturePhysicsBackendMode): void {
    if (this._physicsMode === mode) {
      return;
    }
    this._physicsMode = mode;
    this._gpuHasPrevGrid = false;
    this._gpuEnvDirty = true;
    this._lastEncodeTimeMs = undefined;
    this._rigidBodyLastEncodeMs = undefined;
  }

  /** Register inset building-core static AABB proxies evaluated directly inside the GPU Compute solver. */
  setGpuStaticBoxes(boxes: readonly StaticProxyAabb[]): void {
    this._gpuStaticBoxes = boxes.slice(0, ENV_STATIC_BOXES_MAX);
    this._gpuEnvDirty = true;
  }

  /** Number of static building-core AABB proxies currently uploaded to the GPU Compute solver. */
  get gpuStaticBoxCount(): number {
    return this._gpuStaticBoxes.length;
  }

  /** Register an optional listener notified whenever Rapier WASM reports post-solve collisions. */
  setImpactListener(listener: ((impacts: readonly RbImpactOut[]) => void) | undefined): void {
    this._onRigidBodyImpacts = listener;
  }

  /** Register a callback invoked once a shared ENU RigidBodyWorldFrame is initialized. */
  setWorldFrameReadyListener(listener: ((frame: RigidBodyWorldFrame) => void) | undefined): void {
    this._onWorldFrameReady = listener;
  }

  /** Active shared ENU simulation frame (defined once at least one fracture has committed to WASM). */
  get worldFrame(): RigidBodyWorldFrame | undefined {
    return this._worldFrame;
  }

  /** Active world gravity magnitude in m/s² (defaults to strict Earth 9.81 m/s²). */
  get gravity(): number {
    return this._gravityOverride ?? this._gravity;
  }

  /**
   * Override the active downward gravity magnitude in m/s² for both Rapier3D WASM and GPU pose
   * extrapolation. Persists across fractures and clears until changed again.
   */
  setGravity(gravity: number): void {
    const safeGravity = Math.max(0, Math.min(100, Math.abs(gravity)));
    this._gravityOverride = safeGravity;
    this._gravity = safeGravity;
    if (this._useRigidBodyBackend && this._rigidBody !== undefined && this._worldFrame !== undefined) {
      this._rigidBody.setGravity([0, 0, -safeGravity]);
    }
  }

  private _gpuImpactMinImpulse = GPU_IMPACT_MIN_IMPULSE;
  private _gpuImpactMinSpeed = GPU_IMPACT_MIN_SPEED;
  private _impactReadbackEpoch = 0;

  /** Synchronize pre-filter collision thresholds so low-strength materials are never dropped before scheduler evaluation. */
  setImpactPreFilter(minImpulse: number, minSpeed?: number): void {
    this._gpuImpactMinImpulse = Math.max(0.35, Math.min(GPU_IMPACT_MIN_IMPULSE, minImpulse * 0.65));
    if (minSpeed !== undefined && Number.isFinite(minSpeed)) {
      this._gpuImpactMinSpeed = Math.max(0.35, Math.min(GPU_IMPACT_MIN_SPEED, minSpeed * 0.75));
    }
  }

  /** Return lightweight piece metadata for impact-driven auto secondary fracture arbitration. */
  getPieceImpactMetadata(slot: number): ImpactPieceMetadata | undefined {
    const piece = this._pieces.get(slot);
    if (piece === undefined || !piece.alive) {
      return undefined;
    }
    const grp = this._groups.find((g) => g.fractureId === piece.fractureId && !g.retired);
    if (grp === undefined) {
      return undefined;
    }
    return {
      globalPieceIndex: piece.globalPieceIndex,
      modelId: grp.modelId,
      fractureId: piece.fractureId,
      fractureLevel: piece.fractureLevel,
      translucent: piece.translucent,
      material: piece.material,
      ...(piece.resolvedMaterial === undefined ? {} : { resolvedMaterial: piece.resolvedMaterial }),
      allowSecondaryFracture: piece.allowSecondaryFracture,
      bornAtMs: piece.bornAtMs,
    };
  }

  /**
   * Upsert a physics field (radial blast, vortex, wind, gravity well) into the active physics world
   * (GPU Compute or Rapier3D WASM). Automatically converts ECEF or anchor-relative centers into
   * shared ENU simulation meters and wakes sleeping debris so blasts or tornadoes immediately lift
   * settled fragments.
   */
  upsertPhysicsField(field: NormalizedPhysicsFieldDesc): boolean {
    if (this._useRigidBodyBackend && this._rigidBody !== undefined) {
      if (this._worldFrame === undefined) {
        if (!field.oneShot) {
          this._pendingFields.set(field.id, field);
        }
        return true;
      }
      const resolved = this._resolveFieldToSimFrame(field, this._worldFrame);
      const ok = this._rigidBody.upsertField(resolved);
      if (ok && this.hasActiveFractures) {
        this._sleepState = 'active';
        this._rigidBodyPendingAlign = false;
        this._rigidBodyLastEncodeMs = undefined;
        this._wakeRevision = (this._wakeRevision + 1) >>> 0;
      }
      return ok;
    }

    // GPU Compute physics field path.
    if (this._worldFrame === undefined) {
      if (!field.oneShot) {
        this._pendingFields.set(field.id, field);
      }
      return true;
    }
    const hadField = this._gpuFields.has(field.id);
    const resolved = this._resolveFieldToSimFrame(field, this._worldFrame);
    this._gpuFields.set(field.id, { desc: resolved, elapsedSeconds: 0 });
    this._gpuEnvDirty = true;
    if (this.hasActiveFractures && (this._sleepState !== 'active' || !hadField)) {
      if (this._sleepState !== 'active') {
        this._lastEncodeTimeMs = undefined;
      }
      this._sleepState = 'active';
      this._consecutiveZeroReads = 0;
      this._wakeRevision = (this._wakeRevision + 1) >>> 0;
    }
    return true;
  }

  removePhysicsField(fieldId: number): boolean {
    const removedPending = this._pendingFields.delete(fieldId);
    if (this._useRigidBodyBackend && this._rigidBody !== undefined) {
      return this._rigidBody.removeField(fieldId) || removedPending;
    }
    const removedGpu = this._gpuFields.delete(fieldId);
    if (removedGpu) {
      this._gpuEnvDirty = true;
    }
    return removedGpu || removedPending;
  }

  clearPhysicsFields(): void {
    this._pendingFields.clear();
    if (this._gpuFields.size > 0) {
      this._gpuFields.clear();
      this._gpuEnvDirty = true;
    }
    if (this._useRigidBodyBackend && this._rigidBody !== undefined) {
      this._rigidBody.clearFields();
    }
  }

  private _resolveFieldToSimFrame(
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

  get hasActiveFractures(): boolean {
    return this._opaqueAlivePieces > 0 || this._glassAlivePieces > 0;
  }

  get hasOpaquePieces(): boolean {
    return this._opaqueAlivePieces > 0 && this._opaqueIndexCursor > 0;
  }

  get hasGlassPieces(): boolean {
    return this._glassAlivePieces > 0 && this._glassIndexCursor > 0;
  }

  get hasDynamicMotion(): boolean {
    return this._sleepState === 'active' || this._sleepState === 'sleepPending';
  }

  inspect(): FeatureFractureRuntimeSnapshot {
    return {
      activeFractures: this._groups.filter((g) => !g.retired).length,
      totalPieces: this._opaqueAlivePieces + this._glassAlivePieces,
      opaquePieces: this._opaqueAlivePieces,
      glassPieces: this._glassAlivePieces,
      activePhysicsPieces:
        this._sleepState === 'sleeping' || this._sleepState === 'idle' ? 0 : this._activePhysicsPieces,
      sleepState: this._sleepState,
      simulationTick: this._simulationTick,
      wakeRevision: this._wakeRevision,
      dispatchCount: this._dispatchCount,
      vertexCount: this._vertexCursor,
      indexCount: this._opaqueIndexCursor + this._glassIndexCursor,
      recycledFractures: this._recycledFractures,
      physicsBackend: this._useRigidBodyBackend ? 'wasm-rapier' : 'gpu-compute',
      rigidBodyImpacts: this._useRigidBodyBackend ? this._rigidBodyImpacts : this._gpuTotalImpacts,
      rigidBodyStepMs: this._useRigidBodyBackend ? this._rigidBodyLastStepMs : 0,
      activeFields: this._useRigidBodyBackend
        ? (this._rigidBody?.activeFieldCount ?? this._pendingFields.size)
        : this._gpuFields.size + this._pendingFields.size,
      staticProxyCount: this._useRigidBodyBackend ? undefined : this._gpuStaticBoxes.length,
    };
  }

  /** Return source geometry & metadata for secondary fracturing of a live piece. */
  getPieceSecondarySource(globalPieceIndex: number): SecondaryFracturePieceSource | undefined {
    const piece = this._pieces.get(globalPieceIndex);
    if (piece === undefined || !piece.alive) {
      return undefined;
    }
    const group = this._groups.find((g) => g.fractureId === piece.fractureId && !g.retired);
    if (group === undefined) {
      return undefined;
    }
    return {
      globalPieceIndex: piece.globalPieceIndex,
      fractureId: piece.fractureId,
      modelId: group.modelId,
      featureId: group.featureId,
      sourceMesh: group.sourceMesh,
      sourcePrimitive: group.sourcePrimitive,
      component: group.component,
      geometry: group.geometry,
      fractureLevel: piece.fractureLevel,
      translucent: piece.translucent,
      material: piece.material,
      ...(piece.resolvedMaterial === undefined ? {} : { resolvedMaterial: piece.resolvedMaterial }),
      allowSecondaryFracture: piece.allowSecondaryFracture,
      mass: piece.mass,
      exteriorColor: group.exteriorColor,
      interiorColor: group.interiorColor,
      worldMatrix: group.worldMatrix,
      upLocal: group.upLocal,
      groundLevelLocal: group.groundLevelLocal,
      gravity: group.gravity,
      localPositions: piece.localPositions,
      localIndices: piece.localIndices,
    };
  }

  /** Queue a lightweight 64B GPU readback (or instant CPU mirror read in WASM rigid-body mode) for one live piece's pose. */
  readPieceGpuPose(globalPieceIndex: number): Promise<FracturePoseOverride> {
    const piece = this._pieces.get(globalPieceIndex);
    if (piece === undefined || !piece.alive || this._gpu === undefined) {
      return Promise.reject(new Error('Target fracture piece is not active.'));
    }
    if (this._useRigidBodyBackend) {
      evaluatePieceDisplayPose(
        piece,
        this._interpLastNowSec,
        this._gravity,
        MAX_LAUNCH_PREDICT_SECONDS,
        this._tmpDispPos,
        this._tmpDispQuat
      );
      return Promise.resolve({
        pos: [this._tmpDispPos[0], this._tmpDispPos[1], this._tmpDispPos[2]],
        vel: [piece.liveVel[0], piece.liveVel[1], piece.liveVel[2]],
        quat: [this._tmpDispQuat[0], this._tmpDispQuat[1], this._tmpDispQuat[2], this._tmpDispQuat[3]],
        angVel: [piece.liveAngVel[0], piece.liveAngVel[1], piece.liveAngVel[2]],
      });
    }
    const generation = piece.generation;
    return new Promise<FracturePoseOverride>((resolve, reject) => {
      this._pendingPoseReads.push({ pieceIndex: globalPieceIndex, generation, resolve, reject });
    });
  }

  private _allocBuffer(label: string, size: number, usage: GPUBufferUsageFlags): FractureBufferHandle {
    const manager = this._backend.buffers;
    if (manager !== undefined) {
      const res = manager.tryCreateBacking({ label, size, usage });
      if ('reason' in res) {
        throw new RangeError(`Fracture GPU buffer rejected (${label}): ${res.reason}`);
      }
      return { buffer: res.resource.resource!, backing: res };
    }
    const buffer = this._backend.createBufferResource({ label, size, usage });
    return { buffer };
  }

  private _freeBuffer(handle: FractureBufferHandle): void {
    if (handle.backing !== undefined && this._backend.buffers !== undefined) {
      this._backend.buffers.releaseBacking(handle.backing);
      return;
    }
    this._backend.releaseBufferResource(handle.buffer);
  }

  /** Lazily initialize bounded GPU pool & pipelines on the first fracture event. */
  private _ensureGpu(): FractureGpuState {
    if (this._closed) {
      throw new Error('FeatureFractureRuntime is destroyed.');
    }
    if (this._gpu !== undefined) {
      return this._gpu;
    }
    const device = this._backend.device;
    const allocated: FractureBufferHandle[] = [];
    const track = (label: string, size: number, usage: GPUBufferUsageFlags): FractureBufferHandle => {
      const b = this._allocBuffer(label, size, usage);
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
      const opaqueIndex = track('fracture opaque index pool', MAX_INDICES * 4, USAGE_INDEX | USAGE_COPY_DST);
      const glassIndex = track('fracture glass index pool', MAX_INDICES * 4, USAGE_INDEX | USAGE_COPY_DST);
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
        code: `${quaternionCode}\n${physicsCode}`,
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
        code: `${quaternionCode}\n${poseInterpCode}`,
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
        code: `${highLowCode}\n${surfaceCode}`,
      });
      const glassCollectModule = device.createShaderModule({
        label: 'fracture glass collect shader',
        code: `${nativeGlassOitInsertCode}\n${glassCollectCode}`,
      });
      const pickModule = device.createShaderModule({
        label: 'fracture pick shader',
        code: `${highLowCode}\n${surfaceCode}\n${pickCode}`,
      });

      this._gpu = {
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
        readbackSlots,
        physicsPipeline,
        physicsBindGroup,
        interpPipeline,
        interpBindGroup,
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
      return this._gpu;
    } catch (error) {
      for (const b of allocated) {
        this._freeBuffer(b);
      }
      throw error;
    }
  }

  /**
   * Mount a fractured geometry package into the bounded GPU pool, optionally retiring a parent piece
   * (secondary fracture) and recycling oldest fracture groups FIFO if capacity is exceeded.
   */
  mountFracture(desc: FractureMountDescriptor, transactional = false): MountedFracture {
    if (!transactional) {
      return this._mountFractureInternal(desc);
    }

    const handle = this._captureMountState();
    this._capturingMount = handle;

    try {
      const mounted = this._mountFractureInternal(desc);
      this._prepareMountUploads(handle);
      this._stagedMounts.push(handle);
      return { ...mounted, rollbackHandle: handle };
    } catch (error) {
      this.rollbackMountedFracture(handle);
      throw error;
    } finally {
      this._capturingMount = undefined;
    }
  }

  /**
   * Snapshot CPU ownership only. Geometry arrays and immutable package data
   * remain shared. GPU data stays untouched until the frame is submitted.
   */
  private _captureMountState(): FractureMountRollback {
    const hadGpu = this._gpu !== undefined;
    const groups = this._groups.map((group) => ({
      group,
      retired: group.retired,
      slots: group.pieceIndices.slice(),
    }));

    const pieces = new Map(this._pieces);
    const generations = this._pieceGenerations.slice();
    const freeGroups = this._freeGroupSlots.slice();
    const freePieces = this._freePieceSlots.slice();

    const groupHighWater = this._groupHighWater;
    const pieceHighWater = this._pieceHighWater;
    const vertexCursor = this._vertexCursor;
    const opaqueIndexCursor = this._opaqueIndexCursor;
    const glassIndexCursor = this._glassIndexCursor;
    const opaqueAlive = this._opaqueAlivePieces;
    const glassAlive = this._glassAlivePieces;
    const recycled = this._recycledFractures;
    const gravity = this._gravity;
    const wakeRevision = this._wakeRevision;
    const sleepState = this._sleepState;
    const zeroReads = this._consecutiveZeroReads;
    const activePhysics = this._activePhysicsPieces;
    const lastEncode = this._lastEncodeTimeMs;
    const accumulator = this._accumulatorSeconds;
    const savedWorldFrame = this._worldFrame;
    const savedWorldFrameNotified = this._worldFrameNotified;
    const savedGpuSimTime = this._gpuSimTimeSeconds;
    const savedGpuHasPrevGrid = this._gpuHasPrevGrid;
    const savedGpuEnvDirty = this._gpuEnvDirty;
    const savedGpuFields = new Map<number, GpuActiveFieldEntry>();
    for (const [k, v] of this._gpuFields) {
      savedGpuFields.set(k, { desc: v.desc, elapsedSeconds: v.elapsedSeconds });
    }
    const savedPendingFields = new Map(this._pendingFields);

    return {
      uploads: [],
      rbAddedSlots: [],
      rbRemovedSlots: [],
      staging: undefined,
      finished: false,

      restore: () => {
        this._groups.length = 0;

        for (const saved of groups) {
          saved.group.retired = saved.retired;
          saved.group.pieceIndices.length = 0;

          for (const slot of saved.slots) {
            saved.group.pieceIndices.push(slot);
          }

          this._groups.push(saved.group);
        }

        this._pieces.clear();
        if (this._cpuPoseAnchorsF32 !== undefined && this._cpuPoseAnchorsU32 !== undefined) {
          this._cpuPoseAnchorsU32.fill(0);
        }
        for (const [slot, piece] of pieces) {
          piece.alive = true;
          this._pieces.set(slot, piece);
          if (this._cpuPoseAnchorsF32 !== undefined && this._cpuPoseAnchorsU32 !== undefined) {
            writePoseAnchorRecord(
              this._cpuPoseAnchorsF32,
              this._cpuPoseAnchorsU32,
              slot * POSE_ANCHOR_FLOATS,
              piece
            );
          }
        }

        this._pieceGenerations.set(generations);

        this._freeGroupSlots.length = 0;
        for (const slot of freeGroups) {
          this._freeGroupSlots.push(slot);
        }

        this._freePieceSlots.length = 0;
        for (const slot of freePieces) {
          this._freePieceSlots.push(slot);
        }

        this._groupHighWater = groupHighWater;
        this._pieceHighWater = pieceHighWater;
        this._vertexCursor = vertexCursor;
        this._opaqueIndexCursor = opaqueIndexCursor;
        this._glassIndexCursor = glassIndexCursor;
        this._opaqueAlivePieces = opaqueAlive;
        this._glassAlivePieces = glassAlive;
        this._recycledFractures = recycled;
        this._gravity = gravity;
        this._wakeRevision = wakeRevision;
        this._sleepState = sleepState;
        this._consecutiveZeroReads = zeroReads;
        this._activePhysicsPieces = activePhysics;
        this._lastEncodeTimeMs = lastEncode;
        this._accumulatorSeconds = accumulator;
        this._worldFrame = savedWorldFrame;
        this._worldFrameNotified = savedWorldFrameNotified;
        this._gpuSimTimeSeconds = savedGpuSimTime;
        this._gpuHasPrevGrid = savedGpuHasPrevGrid;
        this._gpuEnvDirty = savedGpuEnvDirty;
        this._gpuFields.clear();
        for (const [k, v] of savedGpuFields) {
          this._gpuFields.set(k, v);
        }
        this._pendingFields.clear();
        for (const [k, v] of savedPendingFields) {
          this._pendingFields.set(k, v);
        }

        if (!hadGpu) {
          this._releaseGpuPool();
        }
      },
    };
  }

  /**
   * Capture mutable per-piece scratch immediately. Its contents are reused
   * by the next piece before the frame reaches encodePhysics.
   */
  private _writeMountBuffer(
    destination: GPUBuffer,
    offset: number,
    data: ArrayBuffer | ArrayBufferView<ArrayBuffer>
  ): void {
    const handle = this._capturingMount;
    if (handle === undefined) {
      this._backend.device.queue.writeBuffer(destination, offset, data);
      return;
    }

    const source =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

    handle.uploads.push({ destination, offset, bytes: source.slice() });
  }

  private _prepareMountUploads(handle: FractureMountRollback): void {
    let size = 0;
    for (const upload of handle.uploads) {
      size += upload.bytes.byteLength;
    }

    const staging = this._allocBuffer('fracture transaction upload', size, USAGE_COPY_SRC | USAGE_COPY_DST);

    handle.staging = staging;

    let offset = 0;
    for (const upload of handle.uploads) {
      this._backend.device.queue.writeBuffer(staging.buffer, offset, upload.bytes);
      offset += upload.bytes.byteLength;
    }
  }

  private _encodeMountUploads(encoder: GPUCommandEncoder): void {
    for (let i = 0; i < this._stagedMounts.length; i++) {
      const handle = this._stagedMounts[i]!;
      const staging = handle.staging!;
      let offset = 0;

      for (let j = 0; j < handle.uploads.length; j++) {
        const upload = handle.uploads[j]!;

        encoder.copyBufferToBuffer(
          staging.buffer,
          offset,
          upload.destination,
          upload.offset,
          upload.bytes.byteLength
        );

        offset += upload.bytes.byteLength;
      }
    }
  }

  private _finishMount(handle: FractureMountRollback): void {
    handle.finished = true;

    const index = this._stagedMounts.indexOf(handle);
    if (index >= 0) {
      this._stagedMounts.splice(index, 1);
    }

    if (handle.staging !== undefined) {
      this._freeBuffer(handle.staging);
      handle.staging = undefined;
    }

    handle.uploads.length = 0;
  }

  rollbackMountedFracture(handle: FractureMountRollback): void {
    if (handle.finished) {
      return;
    }

    try {
      handle.restore();
    } finally {
      this._finishMount(handle);
    }
  }

  commitMountedFracture(handle: FractureMountRollback): void {
    if (!handle.finished) {
      const added = handle.rbAddedSlots.slice();
      const removed = handle.rbRemovedSlots.slice();
      this._finishMount(handle);
      if (this._useRigidBodyBackend) {
        this._syncMountedRigidBodies(added, removed);
      } else {
        this._notifyGpuWorldFrameIfReady();
      }
    }
  }

  private _notifyGpuWorldFrameIfReady(): void {
    if (this._worldFrame !== undefined && !this._worldFrameNotified) {
      this._worldFrameNotified = true;
      this._onWorldFrameReady?.(this._worldFrame);
    }
  }

  private _mountFractureInternal(desc: FractureMountDescriptor): MountedFracture {
    const gpu = this._ensureGpu();
    const { pkg } = desc;
    const vCount = pkg.vertexMeta.length;
    const iCount = pkg.indices.length;
    const pCount = pkg.pieceCount;
    if (pCount === 0 || vCount === 0 || iCount === 0) {
      throw new Error('Cannot mount empty fracture package.');
    }
    if (pCount > MAX_PIECES || vCount > MAX_VERTICES || iCount > MAX_INDICES) {
      throw new RangeError('Single fracture package exceeds GPU pool ceiling.');
    }

    const recycledHiddenTargets: NormalizedModelStyleTarget[] = [];
    const removedRigidSlots: number[] = [];

    // Capture parent piece reference BEFORE pool recycling/allocation so secondary fracture never
    // hands the parent slot to a child while old indices are still live, nor kills a reused slot.
    const parentPiece =
      desc.parentPieceGlobalIndex !== undefined ? this._pieces.get(desc.parentPieceGlobalIndex) : undefined;

    // Check pool budget; recycle oldest fracture groups FIFO until space is available.
    const needsGroup = this._freeGroupSlots.length === 0 && this._groupHighWater >= MAX_GROUPS;
    const freePieceCapacity = this._freePieceSlots.length + (MAX_PIECES - this._pieceHighWater);
    const needsPieces = pCount > freePieceCapacity;
    const needsVerts = this._vertexCursor + vCount > MAX_VERTICES;
    const needsIdx = desc.translucent
      ? this._glassIndexCursor + iCount > MAX_INDICES
      : this._opaqueIndexCursor + iCount > MAX_INDICES;

    if (needsGroup || needsPieces || needsVerts || needsIdx) {
      for (const grp of this._groups) {
        if (grp.retired) {
          continue;
        }
        this._retireGroupInternal(grp, gpu, recycledHiddenTargets, removedRigidSlots);
        this._recycledFractures++;
        const hasGroups = this._freeGroupSlots.length > 0 || this._groupHighWater < MAX_GROUPS;
        const hasPieces = pCount <= this._freePieceSlots.length + (MAX_PIECES - this._pieceHighWater);
        if (hasGroups && hasPieces && !needsVerts && !needsIdx) {
          break;
        }
        // If vertex/index pool ran out, reclaim all retired geometry when all active groups are cleared.
        if (this._opaqueAlivePieces === 0 && this._glassAlivePieces === 0) {
          this._vertexCursor = 0;
          this._opaqueIndexCursor = 0;
          this._glassIndexCursor = 0;
          break;
        }
      }
      if (
        this._vertexCursor + vCount > MAX_VERTICES ||
        (desc.translucent
          ? this._glassIndexCursor + iCount > MAX_INDICES
          : this._opaqueIndexCursor + iCount > MAX_INDICES)
      ) {
        // Full compact reset of the oldest remaining groups if still tight.
        for (const grp of this._groups) {
          if (!grp.retired) {
            this._retireGroupInternal(grp, gpu, recycledHiddenTargets, removedRigidSlots);
            this._recycledFractures++;
          }
        }
        this._vertexCursor = 0;
        this._opaqueIndexCursor = 0;
        this._glassIndexCursor = 0;
      }
    }

    // Allocate group slot.
    const groupIndex = this._freeGroupSlots.length > 0 ? this._freeGroupSlots.pop()! : this._groupHighWater++;
    const fractureId = this._nextFractureId++;

    // In GPU Compute mode, unify all building sections & models into one shared double-precision ENU
    // world frame so physics fields, inset building core boxes, and cross-section shard collisions
    // operate in one consistent metric coordinate space while keeping pure-translation anchors exact.
    const useGpuEnu = !this._useRigidBodyBackend;
    let gpuXform: RigidBodyGroupTransform | undefined;
    let gpuXformIsIdentity = true;
    let effectiveWorldMatrix = desc.worldMatrix;
    let effectiveUp: readonly [number, number, number] = desc.upLocal;
    let effectiveGroundLevel = desc.groundLevelLocal;

    if (useGpuEnu) {
      if (this._worldFrame === undefined) {
        const seedLocal: readonly [number, number, number] = [
          pkg.pieceCentroids[0]!,
          pkg.pieceCentroids[1]!,
          pkg.pieceCentroids[2]!,
        ];
        this._worldFrame = createSharedGpuWorldFrame(
          desc.worldMatrix,
          desc.upLocal,
          desc.groundLevelLocal,
          seedLocal
        );
        if (this._pendingFields.size > 0) {
          for (const pendingField of this._pendingFields.values()) {
            const resolvedField = this._resolveFieldToSimFrame(pendingField, this._worldFrame);
            this._gpuFields.set(resolvedField.id, { desc: resolvedField, elapsedSeconds: 0 });
          }
          this._pendingFields.clear();
          this._gpuEnvDirty = true;
        }
      }
      gpuXform = new RigidBodyGroupTransform(this._worldFrame, desc.worldMatrix);
      gpuXformIsIdentity = isIdentityMatrix4(gpuXform.localToSim);
      effectiveWorldMatrix = this._worldFrame.enuToEcef;
      effectiveUp = [0, 0, 1];
      effectiveGroundLevel = this._worldFrame.groundOffset;
    }

    // Upload group world linear transform + Cesium 65536 High/Low ECEF anchor.
    const groupData = new Float32Array(24);
    const m = effectiveWorldMatrix;
    for (let i = 0; i < 16; i++) {
      groupData[i] = m[i]!;
    }
    const tx = m[12]!;
    const ty = m[13]!;
    const tz = m[14]!;
    groupData[12] = 0;
    groupData[13] = 0;
    groupData[14] = 0;
    groupData[15] = 1;
    encodePositionHighLow(tx, ty, tz, this._tmpHigh, this._tmpLow);
    groupData[16] = this._tmpHigh[0]!;
    groupData[17] = this._tmpHigh[1]!;
    groupData[18] = this._tmpHigh[2]!;
    groupData[19] = 0;
    groupData[20] = this._tmpLow[0]!;
    groupData[21] = this._tmpLow[1]!;
    groupData[22] = this._tmpLow[2]!;
    groupData[23] = 0;
    this._writeMountBuffer(gpu.groupFrames.buffer, groupIndex * GROUP_FRAME_BYTES, groupData);

    // Group triangles into contiguous per-piece index spans so individual retired pieces can be
    // zeroed out to degenerate [0,0,0] triangles and secondary fracture preserves exact shared topology.
    const pieceIdxCounts = new Uint32Array(pCount);
    for (let i = 0; i + 2 < iCount; i += 3) {
      const a = pkg.indices[i]!;
      const localPiece = pkg.vertexMeta[a]! & 0xffff;
      if (localPiece < pCount) {
        pieceIdxCounts[localPiece] = pieceIdxCounts[localPiece]! + 3;
      }
    }
    const pieceLocalIdxOffsets = new Uint32Array(pCount);
    let groupedTotalIndices = 0;
    for (let localP = 0; localP < pCount; localP++) {
      pieceLocalIdxOffsets[localP] = groupedTotalIndices;
      groupedTotalIndices += pieceIdxCounts[localP]!;
    }
    const pieceWriteCursor = new Uint32Array(pieceLocalIdxOffsets);
    const baseVertex = this._vertexCursor;
    const baseIndexCursor = desc.translucent ? this._glassIndexCursor : this._opaqueIndexCursor;
    const shiftedIndices = new Uint32Array(groupedTotalIndices);
    const groupedLocalSrcIndices = new Uint32Array(groupedTotalIndices);
    for (let i = 0; i + 2 < iCount; i += 3) {
      const a = pkg.indices[i]!;
      const b = pkg.indices[i + 1]!;
      const c = pkg.indices[i + 2]!;
      const localPiece = pkg.vertexMeta[a]! & 0xffff;
      if (localPiece >= pCount) {
        continue;
      }
      const dst = pieceWriteCursor[localPiece]!;
      shiftedIndices[dst] = baseVertex + a;
      shiftedIndices[dst + 1] = baseVertex + b;
      shiftedIndices[dst + 2] = baseVertex + c;
      groupedLocalSrcIndices[dst] = a;
      groupedLocalSrcIndices[dst + 1] = b;
      groupedLocalSrcIndices[dst + 2] = c;
      pieceWriteCursor[localPiece] = dst + 3;
    }

    // Allocate global piece slots & write per-piece init / state / render meta / initial matrices.
    const globalPieceSlots = new Uint32Array(pCount);
    const initBuf = new ArrayBuffer(PIECE_INIT_BYTES);
    const initF32 = new Float32Array(initBuf);
    const initU32 = new Uint32Array(initBuf);

    const metaBuf = new ArrayBuffer(PIECE_META_BYTES);
    const metaF32 = new Float32Array(metaBuf);
    const metaU32 = new Uint32Array(metaBuf);

    const stateBuf = new Float32Array(16); // 4 x vec4f
    const matBuf = new Float32Array(12); // 3 x vec4f

    const up = effectiveUp;
    const parentPose = desc.parentPose;
    const groupPieceIndices: number[] = [];
    const localVertRemap = new Int32Array(vCount).fill(-1);
    const transformVertsToEnu = useGpuEnu && gpuXform !== undefined && !gpuXformIsIdentity;
    const xfMat = transformVertsToEnu ? gpuXform!.localToSim : undefined;
    const xfM0 = xfMat !== undefined ? xfMat[0]! : 1;
    const xfM1 = xfMat !== undefined ? xfMat[1]! : 0;
    const xfM2 = xfMat !== undefined ? xfMat[2]! : 0;
    const xfM4 = xfMat !== undefined ? xfMat[4]! : 0;
    const xfM5 = xfMat !== undefined ? xfMat[5]! : 1;
    const xfM6 = xfMat !== undefined ? xfMat[6]! : 0;
    const xfM8 = xfMat !== undefined ? xfMat[8]! : 0;
    const xfM9 = xfMat !== undefined ? xfMat[9]! : 0;
    const xfM10 = xfMat !== undefined ? xfMat[10]! : 1;
    const xfSx = transformVertsToEnu ? gpuXform!.scaleLocalToSim[0] : 1;
    const xfSy = transformVertsToEnu ? gpuXform!.scaleLocalToSim[1] : 1;
    const xfSz = transformVertsToEnu ? gpuXform!.scaleLocalToSim[2] : 1;
    const xfMaxScale = Math.max(xfSx, xfSy, xfSz);
    const resolvedMaterial: ResolvedDestructionMaterial =
      desc.resolvedMaterial?.id ?? desc.material ?? (desc.translucent ? 'glass' : 'concrete');
    const inlineMat = desc.resolvedMaterial;
    const matPreset = inlineMat === undefined ? getDestructionMaterialPreset(resolvedMaterial) : undefined;
    const matRestitution = inlineMat?.restitution ?? matPreset!.restitution;
    const matFriction = inlineMat?.friction ?? matPreset!.friction;
    const matLinearDamp = inlineMat?.linearDamping ?? matPreset!.linearDamping;
    const matAngularDamp = inlineMat?.angularDamping ?? matPreset!.angularDamping;
    const matDragScale = inlineMat?.dragScale ?? 1.0;
    const matAllowSecondary =
      desc.allowSecondaryFracture ?? inlineMat?.allowSecondaryFracture ?? true;
    const isThinPhysFlag =
      inlineMat !== undefined
        ? inlineMat.fractureType === 'radial' || inlineMat.fractureType === 'sheet'
        : desc.translucent;
    const matCode = materialCodeForPreset(resolvedMaterial, inlineMat?.slot);

    for (let localP = 0; localP < pCount; localP++) {
      const slot = this._freePieceSlots.length > 0 ? this._freePieceSlots.pop()! : this._pieceHighWater++;
      const generation = this._pieceGenerations[slot]!;
      globalPieceSlots[localP] = slot;
      groupPieceIndices.push(slot);

      const rawCx = pkg.pieceCentroids[localP * 3]!;
      const rawCy = pkg.pieceCentroids[localP * 3 + 1]!;
      const rawCz = pkg.pieceCentroids[localP * 3 + 2]!;
      const hxExt = pkg.pieceExtents[localP * 4]! * xfSx;
      const hyExt = pkg.pieceExtents[localP * 4 + 1]! * xfSy;
      const hzExt = pkg.pieceExtents[localP * 4 + 2]! * xfSz;
      const rad = pkg.pieceExtents[localP * 4 + 3]! * xfMaxScale;
      const rawBurstVx = pkg.pieceVelocities[localP * 4]!;
      const rawBurstVy = pkg.pieceVelocities[localP * 4 + 1]!;
      const rawBurstVz = pkg.pieceVelocities[localP * 4 + 2]!;
      const mass = pkg.pieceVelocities[localP * 4 + 3]!;
      const rawBurstWx = pkg.pieceAngularVelocities[localP * 3]!;
      const rawBurstWy = pkg.pieceAngularVelocities[localP * 3 + 1]!;
      const rawBurstWz = pkg.pieceAngularVelocities[localP * 3 + 2]!;

      let cx = rawCx;
      let cy = rawCy;
      let cz = rawCz;
      let burstVx = rawBurstVx;
      let burstVy = rawBurstVy;
      let burstVz = rawBurstVz;
      let burstWx = rawBurstWx;
      let burstWy = rawBurstWy;
      let burstWz = rawBurstWz;
      if (transformVertsToEnu && parentPose === undefined) {
        gpuXform!.localPointToSim([rawCx, rawCy, rawCz], this._tmpPosSim);
        gpuXform!.localVectorToSim([rawBurstVx, rawBurstVy, rawBurstVz], this._tmpVelSim);
        gpuXform!.localAngularToSim([rawBurstWx, rawBurstWy, rawBurstWz], this._tmpAngSim);
        cx = this._tmpPosSim[0];
        cy = this._tmpPosSim[1];
        cz = this._tmpPosSim[2];
        burstVx = this._tmpVelSim[0];
        burstVy = this._tmpVelSim[1];
        burstVz = this._tmpVelSim[2];
        burstWx = this._tmpAngSim[0];
        burstWy = this._tmpAngSim[1];
        burstWz = this._tmpAngSim[2];
      }

      // Compose initial pose/velocity: either at rest centroid or inheriting a live parent shard's rigid pose.
      let pos: readonly [number, number, number] = [cx, cy, cz];
      let vel: readonly [number, number, number] = [burstVx, burstVy, burstVz];
      let quat: readonly [number, number, number, number] = [0, 0, 0, 1];
      let angVel: readonly [number, number, number] = [burstWx, burstWy, burstWz];
      if (parentPose !== undefined) {
        const rotOffset = rotateVecByQuat(parentPose.quat, [cx, cy, cz]);
        const rotBurstV = rotateVecByQuat(parentPose.quat, [burstVx, burstVy, burstVz]);
        const rotBurstW = rotateVecByQuat(parentPose.quat, [burstWx, burstWy, burstWz]);
        // v_child = v_parent + omega_parent x r_offset + burst_vel
        const pw = parentPose.angVel;
        const wxrX = pw[1] * rotOffset[2] - pw[2] * rotOffset[1];
        const wxrY = pw[2] * rotOffset[0] - pw[0] * rotOffset[2];
        const wxrZ = pw[0] * rotOffset[1] - pw[1] * rotOffset[0];
        pos = [
          parentPose.pos[0] + rotOffset[0],
          parentPose.pos[1] + rotOffset[1],
          parentPose.pos[2] + rotOffset[2],
        ];
        vel = [
          parentPose.vel[0] + wxrX + rotBurstV[0],
          parentPose.vel[1] + wxrY + rotBurstV[1],
          parentPose.vel[2] + wxrZ + rotBurstV[2],
        ];
        quat = parentPose.quat;
        angVel = [pw[0] + rotBurstW[0], pw[1] + rotBurstW[1], pw[2] + rotBurstW[2]];
      }

      // PieceInit (96B)
      initF32[0] = cx;
      initF32[1] = cy;
      initF32[2] = cz;
      initF32[3] = mass;
      initF32[4] = hxExt;
      initF32[5] = hyExt;
      initF32[6] = hzExt;
      initF32[7] = rad;
      initF32[8] = up[0];
      initF32[9] = up[1];
      initF32[10] = up[2];
      initF32[11] = effectiveGroundLevel;
      initF32[12] = matRestitution; // restitution
      initF32[13] = matFriction; // friction
      initF32[14] = 1.0; // gravity scale (matched to Rapier3D world gravity)
      initU32[15] = 1 | (isThinPhysFlag ? 2 : 0);
      initF32[16] = computePieceAeroDragK(hxExt, hyExt, hzExt, mass, matDragScale);
      initF32[17] = matLinearDamp;
      initF32[18] = matAngularDamp;
      initF32[19] = this._gpuSimTimeSeconds;
      initU32[20] = fractureId >>> 0;
      initU32[21] = matCode >>> 0;
      initU32[22] = 0;
      initU32[23] = 0;
      this._writeMountBuffer(gpu.pieceInit.buffer, slot * PIECE_INIT_BYTES, initBuf);

      // PieceRenderMeta (48B)
      metaU32[0] = groupIndex;
      metaU32[1] = 1; // alive
      metaU32[2] = localP;
      metaU32[3] = desc.fractureLevel;
      metaF32[4] = desc.exteriorColor[0];
      metaF32[5] = desc.exteriorColor[1];
      metaF32[6] = desc.exteriorColor[2];
      metaF32[7] = desc.exteriorColor[3];
      metaF32[8] = desc.interiorColor[0];
      metaF32[9] = desc.interiorColor[1];
      metaF32[10] = desc.interiorColor[2];
      metaF32[11] = desc.interiorColor[3];
      this._writeMountBuffer(gpu.pieceMeta.buffer, slot * PIECE_META_BYTES, metaBuf);

      // Write initial physics state into BOTH A and B slots so rollback/ping-pong never reads uninitialized zeros.
      stateBuf[0] = pos[0];
      stateBuf[1] = pos[1];
      stateBuf[2] = pos[2];
      stateBuf[3] = 0; // sleepTimer
      stateBuf[4] = vel[0];
      stateBuf[5] = vel[1];
      stateBuf[6] = vel[2];
      stateBuf[7] = 1; // physState = awake
      stateBuf[8] = quat[0];
      stateBuf[9] = quat[1];
      stateBuf[10] = quat[2];
      stateBuf[11] = quat[3];
      stateBuf[12] = angVel[0];
      stateBuf[13] = angVel[1];
      stateBuf[14] = angVel[2];
      stateBuf[15] = 0;
      for (let s = 0; s < 2; s++) {
        this._writeMountBuffer(
          gpu.state.buffer,
          STATE_HEADER_BYTES + (s * MAX_PIECES + slot) * STATE_PER_PIECE_BYTES,
          stateBuf
        );
      }

      // Write initial rigid matrix into BOTH mat slots so first-frame TAA motion = 0 (no pop).
      writeQuatMatrix3x4(matBuf, 0, quat, pos);
      for (let s = 0; s < 2; s++) {
        this._writeMountBuffer(gpu.pieceMats.buffer, (s * MAX_PIECES + slot) * MAT_PER_PIECE_BYTES, matBuf);
      }

      // Retain compact local geometry copy from this piece's true grouped triangles for secondary fracture.
      const spanOffset = pieceLocalIdxOffsets[localP]!;
      const spanCount = pieceIdxCounts[localP]!;
      const touchedSrcVerts: number[] = [];
      const localIdx = new Uint32Array(new ArrayBuffer(spanCount * 4));
      for (let k = 0; k < spanCount; k++) {
        const srcV = groupedLocalSrcIndices[spanOffset + k]!;
        let remapped = localVertRemap[srcV]!;
        if (remapped < 0) {
          remapped = touchedSrcVerts.length;
          localVertRemap[srcV] = remapped;
          touchedSrcVerts.push(srcV);
        }
        localIdx[k] = remapped;
      }
      const localPos = new Float32Array(new ArrayBuffer(touchedSrcVerts.length * 3 * 4));
      for (let k = 0; k < touchedSrcVerts.length; k++) {
        const srcV = touchedSrcVerts[k]!;
        const px = pkg.positions[srcV * 3]!;
        const py = pkg.positions[srcV * 3 + 1]!;
        const pz = pkg.positions[srcV * 3 + 2]!;
        if (transformVertsToEnu) {
          localPos[k * 3] = xfM0 * px + xfM4 * py + xfM8 * pz;
          localPos[k * 3 + 1] = xfM1 * px + xfM5 * py + xfM9 * pz;
          localPos[k * 3 + 2] = xfM2 * px + xfM6 * py + xfM10 * pz;
        } else {
          localPos[k * 3] = px;
          localPos[k * 3 + 1] = py;
          localPos[k * 3 + 2] = pz;
        }
        localVertRemap[srcV] = -1;
      }

      // Mark arrivalSec = -1 so the very first render encode anchors launch time cleanly to the
      // live monotonic clock instead of inheriting a stale timestamp from an earlier idle period.
      const pieceBornAtMs = performance.now();
      const pieceRec: PieceCpuRecord = {
        globalPieceIndex: slot,
        generation,
        fractureId,
        groupIndex,
        localPieceId: localP,
        fractureLevel: desc.fractureLevel,
        translucent: desc.translucent,
        material: resolvedMaterial,
        ...(inlineMat === undefined ? {} : { resolvedMaterial: inlineMat }),
        allowSecondaryFracture: matAllowSecondary,
        bornAtMs: pieceBornAtMs,
        indexStart: baseIndexCursor + spanOffset,
        indexCount: spanCount,
        alive: true,
        localPositions: localPos,
        localIndices: localIdx,
        centroidLocal: [cx, cy, cz],
        extents: [hxExt, hyExt, hzExt, rad],
        initVel: [burstVx, burstVy, burstVz],
        initAngVel: [burstWx, burstWy, burstWz],
        mass,
        upLocal: [up[0], up[1], up[2]],
        groundLevelLocal: effectiveGroundLevel,
        gravityScale: 1.0,
        livePos: [pos[0], pos[1], pos[2]],
        liveQuat: [quat[0], quat[1], quat[2], quat[3]],
        liveVel: [vel[0], vel[1], vel[2]],
        liveAngVel: [angVel[0], angVel[1], angVel[2]],
        interpStartPos: [pos[0], pos[1], pos[2]],
        interpStartQuat: [quat[0], quat[1], quat[2], quat[3]],
        interpSpanSec: 0,
        interpArrivalSec: -1,
        sleeping: false,
      };
      this._pieces.set(slot, pieceRec);

      // Stage initial GPU pose anchor transactionally so high-refresh GPU interpolation begins smoothly
      // on frame 1 even before the first asynchronous Rapier3D WASM step returns.
      const anchorBuf = new ArrayBuffer(POSE_ANCHOR_BYTES);
      const anchorF32 = new Float32Array(anchorBuf);
      const anchorU32 = new Uint32Array(anchorBuf);
      writePoseAnchorRecord(anchorF32, anchorU32, 0, pieceRec);
      this._writeMountBuffer(gpu.poseAnchors.buffer, slot * POSE_ANCHOR_BYTES, anchorBuf);
      if (this._useRigidBodyBackend) {
        const { f32, u32 } = this._ensureCpuPoseAnchors();
        writePoseAnchorRecord(f32, u32, slot * POSE_ANCHOR_FLOATS, pieceRec);
      }
    }

    // Interleave & upload vertices (32B/vertex: posLocal 12B, normLocal 12B, [globalPieceIdx, surfaceKind] 8B).
    const vertBytes = new ArrayBuffer(vCount * VERTEX_STRIDE_BYTES);
    const vertF32 = new Float32Array(vertBytes);
    const vertU32 = new Uint32Array(vertBytes);
    for (let v = 0; v < vCount; v++) {
      const fBase = v * 8;
      const px = pkg.positions[v * 3]!;
      const py = pkg.positions[v * 3 + 1]!;
      const pz = pkg.positions[v * 3 + 2]!;
      const nx = pkg.normals[v * 3]!;
      const ny = pkg.normals[v * 3 + 1]!;
      const nz = pkg.normals[v * 3 + 2]!;
      if (transformVertsToEnu) {
        vertF32[fBase] = xfM0 * px + xfM4 * py + xfM8 * pz;
        vertF32[fBase + 1] = xfM1 * px + xfM5 * py + xfM9 * pz;
        vertF32[fBase + 2] = xfM2 * px + xfM6 * py + xfM10 * pz;
        gpuXform!.localAngularToSim([nx, ny, nz], this._tmpAngSim);
        const nLen = Math.hypot(this._tmpAngSim[0], this._tmpAngSim[1], this._tmpAngSim[2]);
        if (nLen > 1e-6) {
          const invN = 1 / nLen;
          vertF32[fBase + 3] = this._tmpAngSim[0] * invN;
          vertF32[fBase + 4] = this._tmpAngSim[1] * invN;
          vertF32[fBase + 5] = this._tmpAngSim[2] * invN;
        } else {
          vertF32[fBase + 3] = 0;
          vertF32[fBase + 4] = 0;
          vertF32[fBase + 5] = 1;
        }
      } else {
        vertF32[fBase] = px;
        vertF32[fBase + 1] = py;
        vertF32[fBase + 2] = pz;
        vertF32[fBase + 3] = nx;
        vertF32[fBase + 4] = ny;
        vertF32[fBase + 5] = nz;
      }
      const packed = pkg.vertexMeta[v]!;
      const localP = packed & 0xffff;
      const surfaceKind = (packed >>> 16) & 1;
      vertU32[fBase + 6] = globalPieceSlots[localP]!;
      vertU32[fBase + 7] = surfaceKind;
    }
    this._writeMountBuffer(gpu.vertex.buffer, baseVertex * VERTEX_STRIDE_BYTES, vertBytes);
    this._vertexCursor += vCount;

    // Upload per-piece contiguous offset triangle indices into either the opaque or glass index pool.
    if (desc.translucent) {
      if (groupedTotalIndices > 0) {
        this._writeMountBuffer(gpu.glassIndex.buffer, this._glassIndexCursor * 4, shiftedIndices);
      }
      this._glassIndexCursor += groupedTotalIndices;
      this._glassAlivePieces += pCount;
    } else {
      if (groupedTotalIndices > 0) {
        this._writeMountBuffer(gpu.opaqueIndex.buffer, this._opaqueIndexCursor * 4, shiftedIndices);
      }
      this._opaqueIndexCursor += groupedTotalIndices;
      this._opaqueAlivePieces += pCount;
    }

    // Atomically retire the original parent piece AFTER child slots and buffers are mounted,
    // zeroing its old GPU index span and detaching it from its owning group.
    if (parentPiece !== undefined && parentPiece.alive) {
      removedRigidSlots.push(parentPiece.globalPieceIndex);
      this._retirePieceInternal(parentPiece.globalPieceIndex, gpu, true);
    }

    this._groups.push({
      fractureId,
      groupIndex,
      modelId: desc.modelId,
      hitKind: desc.hitKind,
      ...(desc.hiddenTarget === undefined ? {} : { hiddenTarget: desc.hiddenTarget }),
      ...(desc.featureId === undefined ? {} : { featureId: desc.featureId }),
      ...(desc.sourceMesh === undefined ? {} : { sourceMesh: desc.sourceMesh }),
      ...(desc.sourcePrimitive === undefined ? {} : { sourcePrimitive: desc.sourcePrimitive }),
      ...(desc.component === undefined ? {} : { component: desc.component }),
      ...(desc.geometry === undefined ? {} : { geometry: desc.geometry }),
      translucent: desc.translucent,
      material: resolvedMaterial,
      ...(inlineMat === undefined ? {} : { resolvedMaterial: inlineMat }),
      allowSecondaryFracture: matAllowSecondary,
      exteriorColor: desc.exteriorColor,
      interiorColor: desc.interiorColor,
      worldMatrix: Matrix4.clone(effectiveWorldMatrix),
      upLocal: effectiveUp,
      groundLevelLocal: effectiveGroundLevel,
      gravity: desc.gravity,
      pieceIndices: groupPieceIndices,
      retired: false,
    });

    // Wake physics simulation cleanly while preserving any explicit world-level gravity override
    // and keeping the monotonic frame clock unbroken when already active (no time-ratio drift during
    // continuous multi-wave tornado facade stripping).
    const wasActive = this._sleepState === 'active';
    this._gravity = this._gravityOverride ?? desc.gravity;
    this._wakeRevision = (this._wakeRevision + 1) >>> 0;
    this._sleepState = 'active';
    this._consecutiveZeroReads = 0;
    this._activePhysicsPieces = this._opaqueAlivePieces + this._glassAlivePieces;
    if (!wasActive) {
      this._lastEncodeTimeMs = undefined;
      this._rigidBodyLastEncodeMs = undefined;
    }

    if (this._capturingMount !== undefined) {
      for (let i = 0; i < groupPieceIndices.length; i++) {
        this._capturingMount.rbAddedSlots.push(groupPieceIndices[i]!);
      }
      for (let i = 0; i < removedRigidSlots.length; i++) {
        this._capturingMount.rbRemovedSlots.push(removedRigidSlots[i]!);
      }
    } else if (this._useRigidBodyBackend) {
      this._syncMountedRigidBodies(groupPieceIndices, removedRigidSlots);
    } else {
      this._notifyGpuWorldFrameIfReady();
    }

    return {
      fractureId,
      pieceCount: pCount,
      triangleCount: groupedTotalIndices / 3,
      recycledHiddenTargets,
    };
  }

  /** Clear all fractures (or those owned by one modelId) and return parent targets to unhide. */
  clear(modelId?: number): readonly NormalizedModelStyleTarget[] {
    const restored: NormalizedModelStyleTarget[] = [];
    const removedRigidSlots: number[] = [];
    const gpu = this._gpu;
    for (const grp of this._groups) {
      if (grp.retired) {
        continue;
      }
      if (modelId !== undefined && grp.modelId !== modelId) {
        continue;
      }
      if (gpu !== undefined) {
        this._retireGroupInternal(grp, gpu, restored, removedRigidSlots);
      } else {
        grp.retired = true;
        if (grp.hiddenTarget !== undefined) {
          restored.push(grp.hiddenTarget);
        }
        for (const slot of grp.pieceIndices) {
          removedRigidSlots.push(slot);
        }
      }
    }
    if (this._opaqueAlivePieces === 0 && this._glassAlivePieces === 0) {
      this._impactReadbackEpoch = (this._impactReadbackEpoch + 1) >>> 0;
      this._groups.length = 0;
      this._freeGroupSlots.length = 0;
      this._groupHighWater = 0;
      this._pieces.clear();
      this._freePieceSlots.length = 0;
      this._pieceHighWater = 0;
      this._vertexCursor = 0;
      this._opaqueIndexCursor = 0;
      this._glassIndexCursor = 0;
      this._sleepState = 'idle';
      this._activePhysicsPieces = 0;
      this._consecutiveZeroReads = 0;
      this._accumulatorSeconds = 0;
      this._lastEncodeTimeMs = undefined;
      this._stateReadSlot = 0;
      this._matCurrSlot = 0;
      this._simulationTick = 0;
      this._pendingCommit = undefined;
      this._wakeRevision = (this._wakeRevision + 1) >>> 0;
      this._worldFrame = undefined;
      this._worldFrameNotified = false;
      this._gpuSimTimeSeconds = 0;
      this._gpuHasPrevGrid = false;
      this._gpuTotalImpacts = 0;
      this._gpuFields.clear();
      this._gpuStaticBoxes = [];
      this._gpuEnvDirty = true;
      this._interpEpochMs = undefined;
      this._interpLastNowSec = 0;
      this._rigidBodyUploadSerial = 0;
      this._rigidBodyCommittedUploadSerial = 0;
      this._rigidBodyPendingAlign = false;
      this._rigidBodyLastTick = 0;
      this._rigidBodyImpacts = 0;
      this._rigidBodyLastStepMs = 0;
      this._rigidBodyAccumSeconds = 0;
      this._rigidBodyLastEncodeMs = undefined;
      this._pendingFields.clear();
      this._rigidBody?.reset();
      while (this._stagedMounts.length !== 0) {
        this._finishMount(this._stagedMounts[this._stagedMounts.length - 1]!);
      }
      this._rejectPendingPoseReads('Fracture runtime cleared.');
      this._releaseGpuPool();
    } else if (removedRigidSlots.length > 0 && this._useRigidBodyBackend) {
      this._rigidBody!.removeBodies(removedRigidSlots);
    }
    return restored;
  }

  private _rejectPendingPoseReads(reason: string, onlyPieceIndex?: number): void {
    let write = 0;
    for (let i = 0; i < this._pendingPoseReads.length; i++) {
      const req = this._pendingPoseReads[i]!;
      if (onlyPieceIndex !== undefined && req.pieceIndex !== onlyPieceIndex) {
        this._pendingPoseReads[write++] = req;
        continue;
      }
      if (req.encodedHandle !== undefined) {
        this._freeBuffer(req.encodedHandle);
        req.encodedHandle = undefined;
      }
      req.reject(new Error(reason));
    }
    this._pendingPoseReads.length = write;
  }

  private _releaseGpuPool(): void {
    const gpu = this._gpu;
    this._gpu = undefined;
    this._cpuPoseAnchorsBuf = undefined;
    this._cpuPoseAnchorsF32 = undefined;
    this._cpuPoseAnchorsU32 = undefined;
    if (gpu === undefined) {
      return;
    }
    this._freeBuffer(gpu.simParams);
    this._freeBuffer(gpu.interpParams);
    this._freeBuffer(gpu.poseAnchors);
    this._freeBuffer(gpu.pieceInit);
    this._freeBuffer(gpu.envData);
    this._freeBuffer(gpu.state);
    this._freeBuffer(gpu.pieceMats);
    this._freeBuffer(gpu.gridBuf);
    this._freeBuffer(gpu.pieceMeta);
    this._freeBuffer(gpu.groupFrames);
    this._freeBuffer(gpu.frameUniform);
    this._freeBuffer(gpu.vertex);
    this._freeBuffer(gpu.opaqueIndex);
    this._freeBuffer(gpu.glassIndex);
    for (const slot of gpu.readbackSlots) {
      this._freeBuffer(slot.handle);
    }
    gpu.opaquePipelines.clear();
    gpu.glassPipelines.clear();
  }

  private _retirePieceInternal(slot: number, gpu: FractureGpuState, detachFromGroup: boolean): void {
    const piece = this._pieces.get(slot);
    if (piece === undefined || !piece.alive) {
      return;
    }
    piece.alive = false;
    this._pieces.delete(slot);
    this._pieceGenerations[slot] = ((this._pieceGenerations[slot] ?? 0) + 1) >>> 0;
    this._impactReadbackEpoch = (this._impactReadbackEpoch + 1) >>> 0;
    this._freePieceSlots.push(slot);
    if (piece.translucent) {
      this._glassAlivePieces = Math.max(0, this._glassAlivePieces - 1);
    } else {
      this._opaqueAlivePieces = Math.max(0, this._opaqueAlivePieces - 1);
    }
    if (detachFromGroup) {
      const ownerGroup = this._groups.find((g) => g.fractureId === piece.fractureId);
      if (ownerGroup !== undefined) {
        const idx = ownerGroup.pieceIndices.indexOf(slot);
        if (idx >= 0) {
          ownerGroup.pieceIndices.splice(idx, 1);
        }
      }
    }
    if (this._capturingMount === undefined) {
      this._rejectPendingPoseReads('Target fracture piece was retired.', slot);
    }
    // Zero out the retired piece's contiguous GPU index span to degenerate [0, 0, 0] triangles so
    // future reuse of this piece slot can never resurrect orphaned triangles from the vertex pool.
    if (piece.indexCount > 0) {
      const zeroIndices = new Uint32Array(piece.indexCount);
      const targetIndexBuf = piece.translucent ? gpu.glassIndex.buffer : gpu.opaqueIndex.buffer;
      this._writeMountBuffer(targetIndexBuf, piece.indexStart * 4, zeroIndices);
    }
    const zeroAlive = new Uint32Array(1);
    this._writeMountBuffer(gpu.pieceMeta.buffer, slot * PIECE_META_BYTES + 4, zeroAlive);
    this._writeMountBuffer(gpu.pieceInit.buffer, slot * PIECE_INIT_BYTES + 60, zeroAlive);
    this._writeMountBuffer(gpu.poseAnchors.buffer, slot * POSE_ANCHOR_BYTES + 76, zeroAlive);
    if (this._cpuPoseAnchorsU32 !== undefined) {
      this._cpuPoseAnchorsU32[slot * POSE_ANCHOR_FLOATS + 19] = 0;
    }
  }

  private _retireGroupInternal(
    grp: FractureGroupRecord,
    gpu: FractureGpuState,
    restoredOut: NormalizedModelStyleTarget[],
    removedRigidSlots?: number[]
  ): void {
    if (grp.retired) {
      return;
    }
    grp.retired = true;
    this._freeGroupSlots.push(grp.groupIndex);
    if (grp.hiddenTarget !== undefined) {
      restoredOut.push(grp.hiddenTarget);
    }
    for (const slot of grp.pieceIndices) {
      const piece = this._pieces.get(slot);
      if (piece !== undefined && piece.fractureId === grp.fractureId) {
        removedRigidSlots?.push(slot);
        this._retirePieceInternal(slot, gpu, false);
      }
    }
    grp.pieceIndices.length = 0;
  }

  private _ensureCpuPoseAnchors(): {
    readonly buf: ArrayBuffer;
    readonly f32: Float32Array<ArrayBuffer>;
    readonly u32: Uint32Array<ArrayBuffer>;
  } {
    if (
      this._cpuPoseAnchorsBuf === undefined ||
      this._cpuPoseAnchorsF32 === undefined ||
      this._cpuPoseAnchorsU32 === undefined
    ) {
      this._cpuPoseAnchorsBuf = new ArrayBuffer(MAX_PIECES * POSE_ANCHOR_BYTES);
      this._cpuPoseAnchorsF32 = new Float32Array(this._cpuPoseAnchorsBuf);
      this._cpuPoseAnchorsU32 = new Uint32Array(this._cpuPoseAnchorsBuf);
    }
    return {
      buf: this._cpuPoseAnchorsBuf,
      f32: this._cpuPoseAnchorsF32,
      u32: this._cpuPoseAnchorsU32,
    };
  }

  private _ensureGroupSimTransform(grp: FractureGroupRecord): RigidBodyGroupTransform | undefined {
    if (this._worldFrame === undefined) {
      return undefined;
    }
    if (grp.simTransform === undefined) {
      grp.simTransform = new RigidBodyGroupTransform(this._worldFrame, grp.worldMatrix);
    }
    return grp.simTransform;
  }

  /**
   * Synchronize committed fracture pieces with the Resource Worker Rapier3D WASM world.
   * Called only after frame submission (`commitMountedFracture`) or non-transactional mounts,
   * guaranteeing rejected frames never leak ghost rigid bodies into the physics world.
   */
  private _syncMountedRigidBodies(addedSlots: readonly number[], removedSlots: readonly number[]): void {
    if (!this._useRigidBodyBackend || this._rigidBody === undefined) {
      return;
    }

    if (this._worldFrame === undefined && addedSlots.length > 0) {
      const seedPiece = this._pieces.get(addedSlots[0]!);
      const seedGroup =
        seedPiece === undefined
          ? undefined
          : this._groups.find((g) => g.fractureId === seedPiece.fractureId && !g.retired);
      if (seedPiece !== undefined && seedGroup !== undefined) {
        this._worldFrame = createRigidBodyWorldFrame(
          seedGroup.worldMatrix,
          seedGroup.upLocal,
          seedGroup.groundLevelLocal,
          seedPiece.livePos
        );
        const effectiveGravity = this._gravityOverride ?? Math.abs(seedGroup.gravity);
        this._gravity = effectiveGravity;
        if (
          !this._rigidBody.ensureStarted({
            gravity: [0, 0, -effectiveGravity],
            fixedDt: FIXED_DT,
            minImpulse: 0.4,
            minClosingSpeed: 0.35,
          })
        ) {
          this._worldFrame = undefined;
          return;
        }
        this._rigidBody.setGround([0, 0, 1], this._worldFrame.groundOffset, 0.28, 0.65);
        this._onWorldFrameReady?.(this._worldFrame);
        if (this._pendingFields.size > 0) {
          for (const pendingField of this._pendingFields.values()) {
            this._rigidBody.upsertField(this._resolveFieldToSimFrame(pendingField, this._worldFrame));
          }
          this._pendingFields.clear();
        }
      }
    }

    if (removedSlots.length > 0) {
      this._rigidBody.removeBodies(removedSlots);
    }

    if (addedSlots.length === 0 || this._worldFrame === undefined) {
      return;
    }

    const groupById = new Map<number, FractureGroupRecord>();
    for (let i = 0; i < this._groups.length; i++) {
      const g = this._groups[i]!;
      if (!g.retired) {
        groupById.set(g.fractureId, g);
      }
    }

    const descs: RbBodyDesc[] = [];
    const hullChunks: Float32Array[] = [];
    let hullVertCursor = 0;

    for (let i = 0; i < addedSlots.length; i++) {
      const slot = addedSlots[i]!;
      const piece = this._pieces.get(slot);
      if (piece === undefined || !piece.alive) {
        continue;
      }
      const grp = groupById.get(piece.fractureId);
      if (grp === undefined) {
        continue;
      }
      const xform = this._ensureGroupSimTransform(grp);
      if (xform === undefined) {
        continue;
      }

      xform.localPointToSim(piece.livePos, this._tmpPosSim);
      xform.localQuatToSim(piece.liveQuat, this._tmpQuatSim);
      xform.localVectorToSim(piece.liveVel, this._tmpVelSim);
      xform.localAngularToSim(piece.liveAngVel, this._tmpAngSim);

      const sx = xform.scaleLocalToSim[0];
      const sy = xform.scaleLocalToSim[1];
      const sz = xform.scaleLocalToSim[2];
      // Keep glass box half-thickness >= 3cm so shards collide reliably against the ground without
      // expensive TOI CCD sweeps, while insetting box half-extents (0.62x for radial triangular
      // glass wedges, 0.86x for solid chunks) so newborn siblings do not overlap and self-brake.
      const minHalf = piece.translucent ? 0.03 : 0.025;
      const boxInset = piece.translucent ? 0.62 : 0.86;
      const hx = Math.max(minHalf, piece.extents[0] * sx * boxInset);
      const hy = Math.max(minHalf, piece.extents[1] * sy * boxInset);
      const hz = Math.max(minHalf, piece.extents[2] * sz * boxInset);

      let shapeKind: 0 | 1 = RB_SHAPE_BOX;
      let hullVertOffset = 0;
      let hullVertCount = 0;
      // Use compact <=12-vertex convex hulls only for small single-click solid fractures; dense
      // multi-hundred-piece barrages, glass, and L2+ shards use analytic SAT OBB boxes for 5x faster
      // Rapier narrowphase and steady 60Hz authoritative updates.
      const allowConvexHull =
        !piece.translucent &&
        piece.fractureLevel <= 1 &&
        piece.localPositions.length >= 12 &&
        this._pieces.size <= 96 &&
        addedSlots.length <= 24;
      if (allowConvexHull) {
        const srcVertCount = (piece.localPositions.length / 3) | 0;
        const maxHullVerts = 12;
        const step = srcVertCount > maxHullVerts ? srcVertCount / maxHullVerts : 1;
        const sampledCount = srcVertCount > maxHullVerts ? maxHullVerts : srcVertCount;
        const chunk = new Float32Array(sampledCount * 3);
        for (let k = 0; k < sampledCount; k++) {
          const v = Math.min(srcVertCount - 1, Math.floor(k * step));
          chunk[k * 3] = piece.localPositions[v * 3]! * sx;
          chunk[k * 3 + 1] = piece.localPositions[v * 3 + 1]! * sy;
          chunk[k * 3 + 2] = piece.localPositions[v * 3 + 2]! * sz;
        }
        shapeKind = RB_SHAPE_CONVEX_HULL;
        hullVertOffset = hullVertCursor;
        hullVertCount = sampledCount;
        hullVertCursor += sampledCount;
        hullChunks.push(chunk);
      }

      const inlinePieceMat = piece.resolvedMaterial;
      const matPreset =
        inlinePieceMat === undefined ? getDestructionMaterialPreset(piece.material) : undefined;
      descs.push({
        slot,
        flags: RB_BODY_DYNAMIC,
        shapeKind,
        hullVertOffset,
        hullVertCount,
        mass: Math.max(0.05, piece.mass),
        restitution: inlinePieceMat?.restitution ?? matPreset!.restitution,
        friction: inlinePieceMat?.friction ?? matPreset!.friction,
        pos: [this._tmpPosSim[0], this._tmpPosSim[1], this._tmpPosSim[2]],
        linearDamping: inlinePieceMat?.linearDamping ?? matPreset!.linearDamping,
        quat: [this._tmpQuatSim[0], this._tmpQuatSim[1], this._tmpQuatSim[2], this._tmpQuatSim[3]],
        linVel: [this._tmpVelSim[0], this._tmpVelSim[1], this._tmpVelSim[2]],
        angularDamping: inlinePieceMat?.angularDamping ?? matPreset!.angularDamping,
        angVel: [this._tmpAngSim[0], this._tmpAngSim[1], this._tmpAngSim[2]],
        collisionGroups: 0,
        halfExtents: [hx, hy, hz],
      });
    }

    if (descs.length === 0) {
      return;
    }

    let mergedHull: Float32Array<ArrayBuffer> | undefined;
    if (hullVertCursor > 0) {
      mergedHull = new Float32Array(new ArrayBuffer(hullVertCursor * 3 * 4));
      let floatOffset = 0;
      for (let i = 0; i < hullChunks.length; i++) {
        const c = hullChunks[i]!;
        mergedHull.set(c, floatOffset);
        floatOffset += c.length;
      }
    }

    this._rigidBody.addBodies(descs, mergedHull);
  }

  private _encodeRigidBodyPhysics(encoder: GPUCommandEncoder, gpu: FractureGpuState, nowMs: number): boolean {
    const rb = this._rigidBody!;
    if (this._interpEpochMs === undefined) {
      this._interpEpochMs = nowMs;
    }
    const nowSec = Math.max(0, (nowMs - this._interpEpochMs) * 0.001);
    this._interpLastNowSec = nowSec;
    const anchors = this._ensureCpuPoseAnchors();

    // 0. Anchor any freshly mounted pieces (interpArrivalSec < 0) to the exact live frame clock
    //    so frame-1 takeoff starts at elapsed = 0 without inheriting stale timestamps.
    let syncedNewArrivals = false;
    for (const piece of this._pieces.values()) {
      if (piece.alive && piece.interpArrivalSec < 0) {
        piece.interpArrivalSec = nowSec;
        writePoseAnchorRecord(anchors.f32, anchors.u32, piece.globalPieceIndex * POSE_ANCHOR_FLOATS, piece);
        syncedNewArrivals = true;
      }
    }
    if (syncedNewArrivals) {
      this._rigidBodyUploadSerial++;
    }

    // 1. Consume the newest arrived asynchronous WASM step result (if any) and update GPU pose anchors
    //    with monotonic C0-continuous transitions from the exact current on-screen display pose.
    const stepRes = rb.takeLatestStepResult();
    if (stepRes !== undefined) {
      const deltaTicks = Math.max(1, stepRes.tick - this._rigidBodyLastTick);
      const stepSpanSec = deltaTicks * FIXED_DT;
      const invDt = 1 / stepSpanSec;
      const smoothSpanSec = Math.min(0.036, Math.max(FIXED_DT, stepSpanSec));

      if (stepRes.poseCount > 0) {
        const groupByIndex = new Map<number, FractureGroupRecord>();
        for (let i = 0; i < this._groups.length; i++) {
          const g = this._groups[i]!;
          if (!g.retired) {
            groupByIndex.set(g.groupIndex, g);
          }
        }
        const poseView = new DataView(stepRes.posesBuffer);
        for (let i = 0; i < stepRes.poseCount; i++) {
          readRigidBodyPose(poseView, i * RB_POSE_OUT_BYTES, this._tmpPoseOut);
          const slot = unpackSlot(this._tmpPoseOut.slotAndState);
          const stateBits = unpackStateBits(this._tmpPoseOut.slotAndState);
          const piece = this._pieces.get(slot);
          if (piece === undefined || !piece.alive) {
            continue;
          }
          const grp = groupByIndex.get(piece.groupIndex);
          const xform = grp === undefined ? undefined : this._ensureGroupSimTransform(grp);
          if (xform === undefined) {
            continue;
          }

          // Sample the live on-screen display pose before overwriting authoritative target so the
          // GPU interpolation window transitions C0-continuously without visual pops or rewinds.
          evaluatePieceDisplayPose(
            piece,
            nowSec,
            this._gravity,
            MAX_LAUNCH_PREDICT_SECONDS,
            this._tmpDispPos,
            this._tmpDispQuat
          );

          const prevAuthX = piece.livePos[0];
          const prevAuthY = piece.livePos[1];
          const prevAuthZ = piece.livePos[2];
          this._tmpPrevQuat[0] = piece.liveQuat[0];
          this._tmpPrevQuat[1] = piece.liveQuat[1];
          this._tmpPrevQuat[2] = piece.liveQuat[2];
          this._tmpPrevQuat[3] = piece.liveQuat[3];

          xform.simPoseToLocal(
            this._tmpPoseOut.pos,
            this._tmpPoseOut.quat,
            this._tmpPosLocal,
            this._tmpQuatLocal
          );

          const moveDx = this._tmpPosLocal[0] - prevAuthX;
          const moveDy = this._tmpPosLocal[1] - prevAuthY;
          const moveDz = this._tmpPosLocal[2] - prevAuthZ;
          const remDx = this._tmpPosLocal[0] - this._tmpDispPos[0];
          const remDy = this._tmpPosLocal[1] - this._tmpDispPos[1];
          const remDz = this._tmpPosLocal[2] - this._tmpDispPos[2];
          const jumpDist = Math.hypot(remDx, remDy, remDz);
          // Prevent any visual rewind if a brief frame-1 launch prediction slightly passed the
          // first authoritative Rapier step: never interpolate backwards against the step vector.
          const overshot =
            moveDx * moveDx + moveDy * moveDy + moveDz * moveDz > 1e-6 &&
            remDx * moveDx + remDy * moveDy + remDz * moveDz < 0;
          const snapToGoal = jumpDist > 12 || overshot;
          piece.interpStartPos[0] = snapToGoal ? this._tmpPosLocal[0] : this._tmpDispPos[0];
          piece.interpStartPos[1] = snapToGoal ? this._tmpPosLocal[1] : this._tmpDispPos[1];
          piece.interpStartPos[2] = snapToGoal ? this._tmpPosLocal[2] : this._tmpDispPos[2];
          piece.interpStartQuat[0] = snapToGoal ? this._tmpQuatLocal[0] : this._tmpDispQuat[0];
          piece.interpStartQuat[1] = snapToGoal ? this._tmpQuatLocal[1] : this._tmpDispQuat[1];
          piece.interpStartQuat[2] = snapToGoal ? this._tmpQuatLocal[2] : this._tmpDispQuat[2];
          piece.interpStartQuat[3] = snapToGoal ? this._tmpQuatLocal[3] : this._tmpDispQuat[3];

          piece.livePos[0] = this._tmpPosLocal[0];
          piece.livePos[1] = this._tmpPosLocal[1];
          piece.livePos[2] = this._tmpPosLocal[2];
          piece.liveQuat[0] = this._tmpQuatLocal[0];
          piece.liveQuat[1] = this._tmpQuatLocal[1];
          piece.liveQuat[2] = this._tmpQuatLocal[2];
          piece.liveQuat[3] = this._tmpQuatLocal[3];
          piece.interpArrivalSec = nowSec;
          piece.interpSpanSec = smoothSpanSec;

          const isSleeping = (stateBits & RB_STATE_SLEEPING) !== 0;
          piece.sleeping = isSleeping;
          if (isSleeping) {
            piece.liveVel[0] = 0;
            piece.liveVel[1] = 0;
            piece.liveVel[2] = 0;
            piece.liveAngVel[0] = 0;
            piece.liveAngVel[1] = 0;
            piece.liveAngVel[2] = 0;
            piece.interpStartPos[0] = piece.livePos[0];
            piece.interpStartPos[1] = piece.livePos[1];
            piece.interpStartPos[2] = piece.livePos[2];
            piece.interpStartQuat[0] = piece.liveQuat[0];
            piece.interpStartQuat[1] = piece.liveQuat[1];
            piece.interpStartQuat[2] = piece.liveQuat[2];
            piece.interpStartQuat[3] = piece.liveQuat[3];
          } else {
            piece.liveVel[0] = (piece.livePos[0] - prevAuthX) * invDt;
            piece.liveVel[1] = (piece.livePos[1] - prevAuthY) * invDt;
            piece.liveVel[2] = (piece.livePos[2] - prevAuthZ) * invDt;
            extractAngularVelocityFromQuats(this._tmpPrevQuat, piece.liveQuat, invDt, piece.liveAngVel);
          }

          writePoseAnchorRecord(anchors.f32, anchors.u32, slot * POSE_ANCHOR_FLOATS, piece);
        }
        this._rigidBodyUploadSerial++;
        this._rigidBodyPendingAlign = false;
      }

      if (stepRes.impactCount > 0) {
        this._rigidBodyImpacts += stepRes.impactCount;
        if (this._onRigidBodyImpacts !== undefined) {
          const impactView = new DataView(stepRes.impactsBuffer);
          const list: RbImpactOut[] = new Array(stepRes.impactCount);
          for (let i = 0; i < stepRes.impactCount; i++) {
            readRigidBodyImpact(impactView, i * RB_IMPACT_OUT_BYTES, this._tmpImpactOut);
            list[i] = {
              slotA: this._tmpImpactOut.slotA,
              slotB: this._tmpImpactOut.slotB,
              impulse: this._tmpImpactOut.impulse,
              closingSpeed: this._tmpImpactOut.closingSpeed,
              point: [this._tmpImpactOut.point[0], this._tmpImpactOut.point[1], this._tmpImpactOut.point[2]],
              flags: this._tmpImpactOut.flags,
            };
          }
          this._onRigidBodyImpacts(list);
        }
      }

      this._rigidBodyLastTick = stepRes.tick;
      this._rigidBodyLastStepMs = stepRes.stepMs;
      this._simulationTick = stepRes.tick;
      this._activePhysicsPieces = stepRes.awakeCount;

      const liveFields = stepRes.activeFieldCount ?? rb.activeFieldCount;
      if (liveFields === 0 && stepRes.awakeCount === 0 && stepRes.bodyCount > 0 && this.hasActiveFractures) {
        if (this._sleepState === 'active') {
          this._sleepState = 'sleepPending';
          this._rigidBodyPendingAlign = true;
        } else if (this._sleepState === 'sleepPending' && !this._rigidBodyPendingAlign) {
          this._sleepState = 'sleeping';
        }
      } else if (stepRes.awakeCount > 0 || liveFields > 0) {
        this._sleepState = 'active';
      }
    }

    // 2. Upload updated pose anchors only when a new Rapier3D snapshot arrived (0 bytes/frame otherwise).
    const needsAnchorUpload = this._rigidBodyUploadSerial > this._rigidBodyCommittedUploadSerial;
    if (needsAnchorUpload && this._pieceHighWater > 0) {
      gpu.device.queue.writeBuffer(
        gpu.poseAnchors.buffer,
        0,
        anchors.buf,
        0,
        this._pieceHighWater * POSE_ANCHOR_BYTES
      );
    }

    // 3. Dispatch ultra-light GPU pose interpolation/extrapolation pass every active render frame so
    //    60Hz authoritative Rapier snapshots play back at full 120/144/240Hz smoothness with exact TAA
    //    motion vectors, while settled sleeping scenes execute 0 GPU compute dispatches.
    const shouldInterpolate =
      this._pieceHighWater > 0 &&
      (this._sleepState === 'active' || this._rigidBodyPendingAlign || needsAnchorUpload);
    let dispatchedGpu = false;
    if (shouldInterpolate) {
      const nextMatSlot: 0 | 1 = this._matCurrSlot === 0 ? 1 : 0;
      const alignBoth = this._rigidBodyPendingAlign && !needsAnchorUpload;
      this._interpParamsF32[0] = nowSec;
      this._interpParamsF32[1] = this._gravity;
      this._interpParamsF32[2] = MAX_LAUNCH_PREDICT_SECONDS;
      this._interpParamsF32[3] = alignBoth ? 1 : 0;
      this._interpParamsU32[4] = this._pieceHighWater;
      this._interpParamsU32[5] = MAX_PIECES;
      this._interpParamsU32[6] = nextMatSlot;
      this._interpParamsU32[7] = this._matCurrSlot;
      gpu.device.queue.writeBuffer(gpu.interpParams.buffer, 0, this._interpParamsBuf);

      const pass = encoder.beginComputePass({ label: 'fracture pose interpolation' });
      pass.setPipeline(gpu.interpPipeline);
      pass.setBindGroup(0, gpu.interpBindGroup);
      pass.dispatchWorkgroups(Math.ceil(this._pieceHighWater / 64));
      pass.end();

      this._pendingCommit = {
        nextStateReadSlot: this._stateReadSlot,
        nextMatCurrSlot: nextMatSlot,
        nextTick: this._simulationTick,
        nextAccumulator: this._accumulatorSeconds,
        nextLastTimeMs: nowMs,
        readbackSlotIndex: -1,
        dispatched: 1,
        rigidBodyUploadSerial: this._rigidBodyUploadSerial,
        clearRigidBodyAlign: alignBoth,
      };
      dispatchedGpu = true;
    } else {
      this._pendingCommit = undefined;
    }

    // 4. Schedule next asynchronous fixed-step batch on Resource Worker under single in-flight backpressure.
    //    Cap catch-up substeps to 1..2 so an occasional heavy frame never snowballs into 4-step stalls.
    if (this._sleepState === 'active' && this._worldFrame !== undefined && this.hasActiveFractures) {
      const rawDt =
        this._rigidBodyLastEncodeMs === undefined
          ? FIXED_DT
          : Math.min(MAX_DELTA_SECONDS, Math.max(0, (nowMs - this._rigidBodyLastEncodeMs) * 0.001));
      this._rigidBodyLastEncodeMs = nowMs;
      const maxStepBudget = this._rigidBodyLastStepMs > 8 ? 1 : 2;
      this._rigidBodyAccumSeconds = Math.min(FIXED_DT * maxStepBudget, this._rigidBodyAccumSeconds + rawDt);
      const subSteps = Math.min(maxStepBudget, Math.floor(this._rigidBodyAccumSeconds / FIXED_DT));
      if (subSteps > 0 && rb.canRequestStep) {
        if (rb.requestStep(subSteps, true)) {
          this._rigidBodyAccumSeconds -= subSteps * FIXED_DT;
        }
      }
    }

    this._uploadFrameUniforms(gpu);
    return dispatchedGpu;
  }

  /** Update shared view/projection + temporal history uniforms once per frame before draw encoding. */
  prepareFrame(view: FrameView, hdrScale: number, temporal: TemporalGeometry | undefined): void {
    const gpu = this._gpu;
    if (gpu === undefined || !this.hasActiveFractures) {
      return;
    }
    const f32 = this._frameUniformF32;
    const u32 = this._frameUniformU32;

    for (let i = 0; i < 16; i++) {
      f32[i] = view.relativeViewProjection[i]!;
    }
    if (view.positionHigh !== undefined && view.positionLow !== undefined) {
      f32[16] = view.positionHigh[0]!;
      f32[17] = view.positionHigh[1]!;
      f32[18] = view.positionHigh[2]!;
      f32[19] = 0;
      f32[20] = view.positionLow[0]!;
      f32[21] = view.positionLow[1]!;
      f32[22] = view.positionLow[2]!;
      f32[23] = 0;
    } else {
      encodePositionHighLow(
        view.positionWC.x,
        view.positionWC.y,
        view.positionWC.z,
        this._tmpHigh,
        this._tmpLow
      );
      f32[16] = this._tmpHigh[0]!;
      f32[17] = this._tmpHigh[1]!;
      f32[18] = this._tmpHigh[2]!;
      f32[19] = 0;
      f32[20] = this._tmpLow[0]!;
      f32[21] = this._tmpLow[1]!;
      f32[22] = this._tmpLow[2]!;
      f32[23] = 0;
    }

    const history = temporal?.history;
    const validPrev = history !== undefined && history.valid;
    if (validPrev) {
      f32.set(history.previousRelativeViewProjection, 24);
      f32.set(history.previousCameraHigh, 40);
      f32.set(history.previousCameraLow, 44);
    } else {
      for (let i = 0; i < 16; i++) {
        f32[24 + i] = f32[i]!;
      }
      for (let i = 0; i < 4; i++) {
        f32[40 + i] = f32[16 + i]!;
        f32[44 + i] = f32[20 + i]!;
      }
    }

    const jitter = temporal?.jitter?.uv ?? view.jitterUv;
    f32[48] = jitter !== undefined ? jitter[0]! : 0;
    f32[49] = jitter !== undefined ? jitter[1]! : 0;
    f32[50] = hdrScale;
    f32[51] = validPrev ? 1 : 0;

    // Record view state; actual GPU uniform upload runs at the end of encodePhysics once currMatSlot is known.
    u32[52] = this._matCurrSlot;
    u32[53] = this._matCurrSlot;
    u32[54] = MAX_PIECES;
    u32[55] = ++this._frameSerial;
  }

  /** Flush current frame view + active matrix slot indices into the GPU frame uniform buffer. */
  private _uploadFrameUniforms(gpu: FractureGpuState): void {
    const currMatSlot = this._pendingCommit?.nextMatCurrSlot ?? this._matCurrSlot;
    const prevMatSlot = this._matCurrSlot;
    this._frameUniformU32[52] = currMatSlot;
    this._frameUniformU32[53] = prevMatSlot;
    gpu.device.queue.writeBuffer(gpu.frameUniform.buffer, 0, this._frameUniformBuf);
  }

  private _packGpuEnvData(gpu: FractureGpuState): {
    readonly fieldCount: number;
    readonly staticBoxCount: number;
    readonly oneShotIds: readonly number[];
  } {
    const oneShotIds: number[] = [];
    let fieldCount = 0;
    const f32 = this._gpuEnvF32;

    if (this._gpuEnvDirty) {
      f32.fill(0);
    }

    for (const entry of this._gpuFields.values()) {
      if (fieldCount >= ENV_FIELDS_MAX) {
        break;
      }
      const d = entry.desc;
      if (d.oneShot) {
        oneShotIds.push(d.id);
      }
      if (this._gpuEnvDirty) {
        const base = fieldCount * 16;
        f32[base] = fieldKindCode(d.kind);
        f32[base + 1] = fieldFalloffCode(d.falloff);
        f32[base + 2] = d.oneShot ? 1 : 0;
        f32[base + 3] = d.angularStrength;
        f32[base + 4] = d.center[0];
        f32[base + 5] = d.center[1];
        f32[base + 6] = d.center[2];
        f32[base + 7] = d.radius;
        f32[base + 8] = d.axis[0];
        f32[base + 9] = d.axis[1];
        f32[base + 10] = d.axis[2];
        f32[base + 11] = d.height;
        f32[base + 12] = d.strength;
        f32[base + 13] = d.upwardLift;
        f32[base + 14] = d.inwardPull;
        f32[base + 15] = d.turbulence;
      }
      fieldCount++;
    }

    const staticBoxCount = Math.min(ENV_STATIC_BOXES_MAX, this._gpuStaticBoxes.length);
    if (this._gpuEnvDirty) {
      const boxBaseFloats = ENV_FIELDS_MAX * 16; // 256 floats (byte offset 1024)
      for (let i = 0; i < staticBoxCount; i++) {
        const b = this._gpuStaticBoxes[i]!;
        const base = boxBaseFloats + i * 8;
        f32[base] = b.min[0];
        f32[base + 1] = b.min[1];
        f32[base + 2] = b.min[2];
        f32[base + 3] = b.restitution;
        f32[base + 4] = b.max[0];
        f32[base + 5] = b.max[1];
        f32[base + 6] = b.max[2];
        f32[base + 7] = b.friction;
      }
      gpu.device.queue.writeBuffer(gpu.envData.buffer, 0, this._gpuEnvBuf);
      this._gpuEnvDirty = false;
    }

    return { fieldCount, staticBoxCount, oneShotIds };
  }

  /**
   * Encode real-time GPU Compute (or Rapier3D WASM + GPU pose interpolation) physics passes and
   * optional 528B sleep/impact readback. Returns true if any compute pass ran (0 dispatches when idle/sleeping).
   */
  encodePhysics(encoder: GPUCommandEncoder, nowMs: number): boolean {
    const gpu = this._gpu;
    if (gpu === undefined || this._closed) {
      return false;
    }

    if (this._stagedMounts.length !== 0) {
      this._encodeMountUploads(encoder);
    }

    if (this._useRigidBodyBackend) {
      if (!this.hasActiveFractures || this._pieceHighWater === 0) {
        this._pendingCommit = undefined;
        return false;
      }
      return this._encodeRigidBodyPhysics(encoder, gpu, nowMs);
    }

    // Encode any pending single-piece live pose readbacks (for secondary fracture).
    this._encodePendingPoseReads(encoder, gpu);

    if (
      !this.hasActiveFractures ||
      this._pieceHighWater === 0 ||
      this._sleepState === 'sleeping' ||
      this._sleepState === 'idle'
    ) {
      this._pendingCommit = undefined;
      if (this.hasActiveFractures) {
        this._uploadFrameUniforms(gpu);
      }
      return false;
    }

    // Native refresh-rate adaptive substepping: advances the exact wall-clock delta every frame
    // (120Hz/240Hz = 1 substep @ 4.16-8.33ms, 60Hz = 1 substep @ 16.67ms, hitch = 2..4 substeps)
    // guaranteeing strict 1.00x real-time physics speed with zero interpolation lag or slow-motion.
    const isFirstStep = this._lastEncodeTimeMs === undefined;
    const rawDt = isFirstStep
      ? FIXED_DT
      : Math.min(MAX_DELTA_SECONDS, Math.max(0, (nowMs - this._lastEncodeTimeMs!) * 0.001));
    if (rawDt < 1e-4) {
      this._pendingCommit = {
        nextStateReadSlot: this._stateReadSlot,
        nextMatCurrSlot: this._matCurrSlot,
        nextTick: this._simulationTick,
        nextAccumulator: this._accumulatorSeconds,
        nextLastTimeMs: nowMs,
        readbackSlotIndex: -1,
        dispatched: 0,
      };
      this._uploadFrameUniforms(gpu);
      return false;
    }

    const subSteps = Math.min(MAX_SUB_STEPS, Math.max(1, Math.floor(rawDt / FIXED_DT + 1e-4)));
    const stepDt = rawDt / subSteps;
    const nextGpuSimTimeSeconds = this._gpuSimTimeSeconds + rawDt;
    const tick = Math.max(
      this._simulationTick + (isFirstStep ? 1 : 0),
      Math.floor(nextGpuSimTimeSeconds * 60 + 1e-4)
    );

    const srcSlot: 0 | 1 = this._stateReadSlot;
    const dstSlot: 0 | 1 = srcSlot === 0 ? 1 : 0;
    const prevMatSlot: 0 | 1 = this._matCurrSlot;
    const nextMatSlot: 0 | 1 = prevMatSlot === 0 ? 1 : 0;
    const workgroups = Math.ceil(this._pieceHighWater / 64);

    const { fieldCount, staticBoxCount, oneShotIds } = this._packGpuEnvData(gpu);

    // Clear 16B atomic header (activeCount + impactCount) and destination spatial hash grid bucket counts.
    encoder.clearBuffer(gpu.state.buffer, 0, 16);
    encoder.clearBuffer(gpu.gridBuf.buffer, dstSlot * GRID_COUNTS_BYTES, GRID_COUNTS_BYTES);

    // Pack 96B FractureSimParams and run all subSteps in a single compute dispatch.
    this._simParamsF32[0] = stepDt;
    this._simParamsF32[1] = this._gravity;
    this._simParamsF32[2] = 1.0; // linear damping scale (per-material damping stored in PieceInit)
    this._simParamsF32[3] = 1.0; // angular damping scale
    this._simParamsU32[4] = this._pieceHighWater;
    this._simParamsU32[5] = MAX_PIECES;
    this._simParamsU32[6] = srcSlot;
    this._simParamsU32[7] = dstSlot;
    this._simParamsU32[8] = nextMatSlot;
    this._simParamsU32[9] = prevMatSlot;
    this._simParamsU32[10] = tick;
    this._simParamsU32[11] = (((subSteps & 0xff) << 8) | (this._gpuHasPrevGrid ? 4 : 0)) >>> 0;
    this._simParamsF32[12] = 0.14; // sleepLinearSpeed
    this._simParamsF32[13] = 0.22; // sleepAngularSpeed
    this._simParamsF32[14] = 0.4; // sleepDelaySeconds
    this._simParamsU32[15] = this._wakeRevision;
    this._simParamsF32[16] = this._gpuSimTimeSeconds;
    this._simParamsF32[17] = this._gpuImpactMinImpulse;
    this._simParamsF32[18] = this._gpuImpactMinSpeed;
    this._simParamsF32[19] = GPU_GRID_CELL_SIZE;
    this._simParamsU32[20] = fieldCount;
    this._simParamsU32[21] = staticBoxCount;
    this._simParamsU32[22] = GRID_BUCKETS;
    this._simParamsU32[23] = MAX_GPU_IMPACTS;

    gpu.device.queue.writeBuffer(gpu.simParams.buffer, 0, this._simParamsBuf);
    const pass = encoder.beginComputePass({ label: 'fracture physics step' });
    pass.setPipeline(gpu.physicsPipeline);
    pass.setBindGroup(0, gpu.physicsBindGroup);
    pass.dispatchWorkgroups(workgroups);
    pass.end();

    // Schedule versioned 528B sleep + high-energy impact readback on an available slot.
    let readbackSlotIndex = -1;
    for (let i = 0; i < gpu.readbackSlots.length; i++) {
      const slot = gpu.readbackSlots[i]!;
      if (!slot.inFlight && !slot.encodedThisFrame) {
        encoder.copyBufferToBuffer(gpu.state.buffer, 0, slot.handle.buffer, 0, STATE_HEADER_BYTES);
        slot.encodedThisFrame = true;
        slot.wakeRevision = this._wakeRevision;
        slot.impactEpoch = this._impactReadbackEpoch;
        readbackSlotIndex = i;
        break;
      }
    }

    this._pendingCommit = {
      nextStateReadSlot: dstSlot,
      nextMatCurrSlot: nextMatSlot,
      nextTick: tick,
      nextAccumulator: 0,
      nextLastTimeMs: nowMs,
      readbackSlotIndex,
      dispatched: 1,
      gpuRawDt: rawDt,
      nextGpuSimTimeSeconds,
      gpuAppliedOneShotIds: oneShotIds,
    };
    this._uploadFrameUniforms(gpu);
    return true;
  }

  private _encodePendingPoseReads(encoder: GPUCommandEncoder, gpu: FractureGpuState): void {
    for (const req of this._pendingPoseReads) {
      if (req.encodedHandle !== undefined) {
        continue;
      }
      let handle: FractureBufferHandle;
      try {
        handle = this._allocBuffer(
          'fracture single piece pose readback',
          STATE_PER_PIECE_BYTES,
          USAGE_MAP_READ | USAGE_COPY_DST
        );
      } catch (err) {
        req.reject(err);
        continue;
      }
      const byteOffset =
        STATE_HEADER_BYTES + (this._stateReadSlot * MAX_PIECES + req.pieceIndex) * STATE_PER_PIECE_BYTES;
      encoder.copyBufferToBuffer(gpu.state.buffer, byteOffset, handle.buffer, 0, STATE_PER_PIECE_BYTES);
      req.encodedHandle = handle;
    }
  }

  /** Commit or transactionally roll back this frame's physics step, readbacks, and view history. */
  settle(submitted: boolean): void {
    const gpu = this._gpu;
    const pending = this._pendingCommit;
    this._pendingCommit = undefined;

    if (submitted) {
      if (pending !== undefined) {
        this._stateReadSlot = pending.nextStateReadSlot;
        this._matCurrSlot = pending.nextMatCurrSlot;
        this._simulationTick = pending.nextTick;
        this._accumulatorSeconds = pending.nextAccumulator;
        this._lastEncodeTimeMs = pending.nextLastTimeMs;
        this._dispatchCount += pending.dispatched;
        if (pending.nextGpuSimTimeSeconds !== undefined) {
          this._gpuSimTimeSeconds = pending.nextGpuSimTimeSeconds;
          this._gpuHasPrevGrid = true;
          if (pending.gpuAppliedOneShotIds !== undefined && pending.gpuAppliedOneShotIds.length > 0) {
            for (let i = 0; i < pending.gpuAppliedOneShotIds.length; i++) {
              if (this._gpuFields.delete(pending.gpuAppliedOneShotIds[i]!)) {
                this._gpuEnvDirty = true;
              }
            }
          }
          const dt = pending.gpuRawDt ?? 0;
          if (dt > 0 && this._gpuFields.size > 0) {
            for (const [id, entry] of this._gpuFields) {
              entry.elapsedSeconds += dt;
              if (entry.desc.durationSeconds > 0 && entry.elapsedSeconds >= entry.desc.durationSeconds) {
                this._gpuFields.delete(id);
                this._gpuEnvDirty = true;
              }
            }
          }
        }
        if (pending.rigidBodyUploadSerial !== undefined) {
          this._rigidBodyCommittedUploadSerial = Math.max(
            this._rigidBodyCommittedUploadSerial,
            pending.rigidBodyUploadSerial
          );
        }
        if (pending.clearRigidBodyAlign) {
          this._rigidBodyPendingAlign = false;
          if (this._sleepState === 'sleepPending') {
            this._sleepState = 'sleeping';
          }
        }

        if (pending.readbackSlotIndex >= 0 && gpu !== undefined) {
          const slot = gpu.readbackSlots[pending.readbackSlotIndex]!;
          slot.encodedThisFrame = false;
          slot.inFlight = true;
          const expectedWakeRev = slot.wakeRevision;
          const expectedImpactEpoch = slot.impactEpoch;
          const buf = slot.handle.buffer;
          void buf
            .mapAsync(1 /* GPUMapMode.READ */)
            .then(() => {
              try {
                if (this._closed || this._gpu !== gpu) {
                  buf.unmap();
                  return;
                }
                const rawCopy = buf.getMappedRange().slice(0);
                buf.unmap();
                const words = new Uint32Array(rawCopy);
                const activeCount = words[0]!;
                const rawImpactCount = words[3] ?? 0;

                // Drain GPU-detected high-energy impacts only when no piece slot has been retired/recycled
                // since readback encode, preventing stale collisions from triggering recycled slots (ABA guard).
                if (
                  expectedImpactEpoch === this._impactReadbackEpoch &&
                  rawImpactCount > 0 &&
                  rawCopy.byteLength >= STATE_HEADER_BYTES
                ) {
                  const count = Math.min(MAX_GPU_IMPACTS, rawImpactCount);
                  this._gpuTotalImpacts += count;
                  if (this._onRigidBodyImpacts !== undefined) {
                    const view = new DataView(rawCopy);
                    const list: RbImpactOut[] = new Array(count);
                    for (let i = 0; i < count; i++) {
                      readRigidBodyImpact(view, 16 + i * RB_IMPACT_OUT_BYTES, this._tmpImpactOut);
                      list[i] = {
                        slotA: this._tmpImpactOut.slotA,
                        slotB: this._tmpImpactOut.slotB,
                        impulse: this._tmpImpactOut.impulse,
                        closingSpeed: this._tmpImpactOut.closingSpeed,
                        point: [
                          this._tmpImpactOut.point[0],
                          this._tmpImpactOut.point[1],
                          this._tmpImpactOut.point[2],
                        ],
                        flags: this._tmpImpactOut.flags,
                      };
                    }
                    this._onRigidBodyImpacts(list);
                  }
                }

                if (expectedWakeRev !== this._wakeRevision) {
                  return;
                }
                this._activePhysicsPieces = activeCount;
                if (activeCount === 0 && this._gpuFields.size === 0 && this.hasActiveFractures) {
                  this._consecutiveZeroReads++;
                  if (this._consecutiveZeroReads >= 2) {
                    this._sleepState = 'sleeping';
                  } else {
                    this._sleepState = 'sleepPending';
                  }
                } else if (activeCount > 0 || this._gpuFields.size > 0) {
                  this._consecutiveZeroReads = 0;
                  this._sleepState = 'active';
                }
              } finally {
                slot.inFlight = false;
              }
            })
            .catch(() => {
              slot.inFlight = false;
            });
        }
      }
    } else if (pending !== undefined && pending.readbackSlotIndex >= 0 && gpu !== undefined) {
      // Cancelled frame: roll back slot flags without touching mapAsync or simulation counters.
      gpu.readbackSlots[pending.readbackSlotIndex]!.encodedThisFrame = false;
    }

    // Settle any single-piece pose readbacks.
    if (this._pendingPoseReads.length > 0) {
      const batch = this._pendingPoseReads.splice(0, this._pendingPoseReads.length);
      for (const req of batch) {
        const handle = req.encodedHandle;
        if (handle === undefined) {
          if (!submitted) {
            this._pendingPoseReads.push(req);
          }
          continue;
        }
        if (!submitted) {
          this._freeBuffer(handle);
          req.encodedHandle = undefined;
          this._pendingPoseReads.push(req);
          continue;
        }
        const buf = handle.buffer;
        void buf
          .mapAsync(1 /* GPUMapMode.READ */)
          .then(() => {
            try {
              const f = new Float32Array(buf.getMappedRange()).slice();
              buf.unmap();
              const livePiece = this._pieces.get(req.pieceIndex);
              if (
                this._closed ||
                livePiece === undefined ||
                !livePiece.alive ||
                livePiece.generation !== req.generation
              ) {
                req.reject(new Error('Target fracture piece was retired before pose readback completed.'));
                return;
              }
              req.resolve({
                pos: [f[0]!, f[1]!, f[2]!],
                vel: [f[4]!, f[5]!, f[6]!],
                quat: [f[8]!, f[9]!, f[10]!, f[11]!],
                angVel: [f[12]!, f[13]!, f[14]!],
              });
            } finally {
              this._freeBuffer(handle);
            }
          })
          .catch((err: unknown) => {
            this._freeBuffer(handle);
            req.reject(err);
          });
      }
    }
  }

  private _getOpaquePipeline(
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

  /** Draw all opaque fractured shards in a single draw call inside the main surface RenderPass. */
  encodeOpaque(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    temporal: TemporalGeometry | undefined
  ): void {
    const gpu = this._gpu;
    if (gpu === undefined || !this.hasOpaquePieces) {
      return;
    }
    pass.setPipeline(this._getOpaquePipeline(gpu, colorFormat, temporal !== undefined));
    pass.setBindGroup(0, gpu.surfaceBindGroup);
    pass.setVertexBuffer(0, gpu.vertex.buffer);
    pass.setIndexBuffer(gpu.opaqueIndex.buffer, 'uint32');
    pass.drawIndexed(this._opaqueIndexCursor);
  }

  private _getGlassPipeline(gpu: FractureGpuState, colorFormat: GPUTextureFormat): GPURenderPipeline {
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

  /** Draw all translucent glass shards into the active NativeGlassOit collect pass (1 draw call). */
  encodeGlass(pass: GPURenderPassEncoder, colorFormat: GPUTextureFormat, oitBindGroup: GPUBindGroup): void {
    const gpu = this._gpu;
    if (gpu === undefined || !this.hasGlassPieces) {
      return;
    }
    pass.setPipeline(this._getGlassPipeline(gpu, colorFormat));
    pass.setBindGroup(0, gpu.surfaceBindGroup);
    pass.setBindGroup(1, gpu.emptyBindGroup);
    pass.setBindGroup(2, gpu.emptyBindGroup);
    pass.setBindGroup(3, oitBindGroup);
    pass.setVertexBuffer(0, gpu.vertex.buffer);
    pass.setIndexBuffer(gpu.glassIndex.buffer, 'uint32');
    pass.drawIndexed(this._glassIndexCursor);
  }

  /** Rasterize all live opaque and glass shards into PickPass for exact shard selection and secondary fracture. */
  encodePick(pick: PickDraws): void {
    const gpu = this._gpu;
    if (gpu === undefined || !this.hasActiveFractures) {
      return;
    }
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
    for (const grp of this._groups) {
      if (!grp.retired) {
        groupById.set(grp.fractureId, grp);
      }
    }
    for (const [slot, piece] of this._pieces) {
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
    if (this.hasOpaquePieces) {
      pick.pass.setIndexBuffer(gpu.opaqueIndex.buffer, 'uint32');
      pick.pass.drawIndexed(this._opaqueIndexCursor);
    }
    if (this.hasGlassPieces) {
      pick.pass.setIndexBuffer(gpu.glassIndex.buffer, 'uint32');
      pick.pass.drawIndexed(this._glassIndexCursor);
    }
  }

  /** Release every managed GPU backing cleanly on Scene destruction. */
  destroy(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._pendingCommit = undefined;

    while (this._stagedMounts.length !== 0) {
      this.rollbackMountedFracture(this._stagedMounts[this._stagedMounts.length - 1]!);
    }

    this._rejectPendingPoseReads('FeatureFractureRuntime destroyed.');
    this._worldFrame = undefined;
    this._worldFrameNotified = false;
    this._gpuFields.clear();
    this._gpuStaticBoxes = [];
    this._pendingFields.clear();
    this._rigidBody?.destroy();
    this._releaseGpuPool();
    this._groups.length = 0;
    this._pieces.clear();
    this._freeGroupSlots.length = 0;
    this._freePieceSlots.length = 0;
  }
}
