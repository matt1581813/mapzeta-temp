import { Matrix4 } from '@cesium/core';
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
  FractureSleepState,
} from '../../../shared/protocol/FeatureFractureProtocol.js';
import highLowCode from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import glassCollectCode from '../virtualGeometry/shaders/nativeGlassCollect.wgsl';
import physicsCode from './shaders/fracturePhysics.wgsl';
import surfaceCode from './shaders/fractureSurface.wgsl';
import pickCode from './shaders/fracturePick.wgsl';

const FIXED_DT = 1 / 60;
const MAX_SUB_STEPS = 4;
const MAX_DELTA_SECONDS = 0.1;
const READBACK_SLOTS = 2;

const MAX_GROUPS = 256;
const MAX_PIECES = 4096;
const MAX_VERTICES = 524_288;
const MAX_INDICES = 1_572_864;

const VERTEX_STRIDE_BYTES = 32; // posLocal(12) + normLocal(12) + vertTag(8)
const PIECE_INIT_BYTES = 64; // 4 x vec4f
const PIECE_META_BYTES = 48; // info(vec4u) + exteriorColor(vec4f) + interiorColor(vec4f)
const GROUP_FRAME_BYTES = 96; // linearWorld(mat4x4f) + anchorHigh(vec4f) + anchorLow(vec4f)
const STATE_HEADER_BYTES = 16; // activeCount + wakeRevision + simTick + statusFlags
const STATE_PER_PIECE_BYTES = 64; // 4 x vec4f
const MAT_PER_PIECE_BYTES = 48; // 3 x vec4f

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
  readonly exteriorColor: readonly [number, number, number, number];
  readonly interiorColor: readonly [number, number, number, number];
  readonly worldMatrix: Matrix4;
  readonly upLocal: readonly [number, number, number];
  readonly groundLevelLocal: number;
  readonly gravity: number;
  readonly pieceIndices: number[];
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
  readonly exteriorColor: readonly [number, number, number, number];
  readonly interiorColor: readonly [number, number, number, number];
  readonly worldMatrix: Matrix4;
  readonly upLocal: readonly [number, number, number];
  readonly groundLevelLocal: number;
  readonly gravity: number;
  readonly localPositions: Float32Array<ArrayBuffer>;
  readonly localIndices: Uint32Array<ArrayBuffer>;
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
}

interface PendingPoseRead {
  readonly pieceIndex: number;
  readonly generation: number;
  readonly resolve: (pose: FracturePoseOverride) => void;
  readonly reject: (err: unknown) => void;
  encodedHandle?: FractureBufferHandle | undefined;
}

interface FractureGpuState {
  readonly device: GPUDevice;
  readonly simParams: FractureBufferHandle;
  readonly pieceInit: FractureBufferHandle;
  readonly state: FractureBufferHandle;
  readonly pieceMats: FractureBufferHandle;
  readonly pieceMeta: FractureBufferHandle;
  readonly groupFrames: FractureBufferHandle;
  readonly frameUniform: FractureBufferHandle;
  readonly vertex: FractureBufferHandle;
  readonly opaqueIndex: FractureBufferHandle;
  readonly glassIndex: FractureBufferHandle;
  readonly readbackSlots: readonly ReadbackSlot[];
  readonly physicsPipeline: GPUComputePipeline;
  readonly physicsBindGroup: GPUBindGroup;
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

/**
 * Scene Worker GPU runtime owning the unified bounded fracture pool, transactional stateful rigid-body
 * physics with versioned auto-sleep (0 dispatch when settled), opaque/HDR/TAA rendering, native OIT
 * glass shard collection, and Reverse-Z shard picking with secondary fracture support.
 */
export class FeatureFractureRuntime {
  private _gpu: FractureGpuState | undefined;
  private _closed = false;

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

  private _pendingCommit:
    | {
        readonly nextStateReadSlot: 0 | 1;
        readonly nextMatCurrSlot: 0 | 1;
        readonly nextTick: number;
        readonly nextAccumulator: number;
        readonly nextLastTimeMs: number;
        readonly readbackSlotIndex: number;
        readonly dispatched: number;
      }
    | undefined;

  private readonly _pendingPoseReads: PendingPoseRead[] = [];

  // Reusable CPU staging views (zero per-frame allocations).
  private readonly _simParamsBuf = new ArrayBuffer(64);
  private readonly _simParamsF32 = new Float32Array(this._simParamsBuf);
  private readonly _simParamsU32 = new Uint32Array(this._simParamsBuf);
  private readonly _frameUniformBuf = new ArrayBuffer(224);
  private readonly _frameUniformF32 = new Float32Array(this._frameUniformBuf);
  private readonly _frameUniformU32 = new Uint32Array(this._frameUniformBuf);
  private readonly _tmpHigh = [0, 0, 0, 0];
  private readonly _tmpLow = [0, 0, 0, 0];
  private _frameSerial = 0;

  constructor(private readonly _backend: WebGPUBackend) {}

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

  /** Queue a lightweight 64B GPU readback for one live piece's current rigid-body pose. */
  readPieceGpuPose(globalPieceIndex: number): Promise<FracturePoseOverride> {
    const piece = this._pieces.get(globalPieceIndex);
    if (piece === undefined || !piece.alive || this._gpu === undefined) {
      return Promise.reject(new Error('Target fracture piece is not active.'));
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
      const simParams = track('fracture sim params', 64, USAGE_UNIFORM | USAGE_COPY_DST);
      const pieceInit = track(
        'fracture piece init',
        MAX_PIECES * PIECE_INIT_BYTES,
        USAGE_STORAGE | USAGE_COPY_DST
      );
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
        handle: track(`fracture sleep readback ${i}`, 16, USAGE_MAP_READ | USAGE_COPY_DST),
        inFlight: false,
        encodedThisFrame: false,
        wakeRevision: 0,
      }));

      const physicsLayout = device.createBindGroupLayout({
        label: 'fracture physics layout',
        entries: [
          { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
          { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
          { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        ],
      });
      const physicsModule = device.createShaderModule({
        label: 'fracture physics shader',
        code: physicsCode,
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
          { binding: 2, resource: { buffer: state.buffer } },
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
        code: glassCollectCode,
      });
      const pickModule = device.createShaderModule({
        label: 'fracture pick shader',
        code: `${highLowCode}\n${surfaceCode}\n${pickCode}`,
      });

      this._gpu = {
        device,
        simParams,
        pieceInit,
        state,
        pieceMats,
        pieceMeta,
        groupFrames,
        frameUniform,
        vertex,
        opaqueIndex,
        glassIndex,
        readbackSlots,
        physicsPipeline,
        physicsBindGroup,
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
  mountFracture(desc: FractureMountDescriptor): {
    readonly fractureId: number;
    readonly pieceCount: number;
    readonly triangleCount: number;
    readonly recycledHiddenTargets: readonly NormalizedModelStyleTarget[];
  } {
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
        this._retireGroupInternal(grp, gpu, recycledHiddenTargets);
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
            this._retireGroupInternal(grp, gpu, recycledHiddenTargets);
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

    // Upload group world linear transform + Cesium 65536 High/Low ECEF anchor.
    const groupData = new Float32Array(24);
    const m = desc.worldMatrix;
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
    gpu.device.queue.writeBuffer(gpu.groupFrames.buffer, groupIndex * GROUP_FRAME_BYTES, groupData);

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

    const up = desc.upLocal;
    const parentPose = desc.parentPose;
    const groupPieceIndices: number[] = [];
    const localVertRemap = new Int32Array(vCount).fill(-1);

    for (let localP = 0; localP < pCount; localP++) {
      const slot = this._freePieceSlots.length > 0 ? this._freePieceSlots.pop()! : this._pieceHighWater++;
      const generation = this._pieceGenerations[slot]!;
      globalPieceSlots[localP] = slot;
      groupPieceIndices.push(slot);

      const cx = pkg.pieceCentroids[localP * 3]!;
      const cy = pkg.pieceCentroids[localP * 3 + 1]!;
      const cz = pkg.pieceCentroids[localP * 3 + 2]!;
      const hxExt = pkg.pieceExtents[localP * 4]!;
      const hyExt = pkg.pieceExtents[localP * 4 + 1]!;
      const hzExt = pkg.pieceExtents[localP * 4 + 2]!;
      const rad = pkg.pieceExtents[localP * 4 + 3]!;
      const burstVx = pkg.pieceVelocities[localP * 4]!;
      const burstVy = pkg.pieceVelocities[localP * 4 + 1]!;
      const burstVz = pkg.pieceVelocities[localP * 4 + 2]!;
      const mass = pkg.pieceVelocities[localP * 4 + 3]!;
      const burstWx = pkg.pieceAngularVelocities[localP * 3]!;
      const burstWy = pkg.pieceAngularVelocities[localP * 3 + 1]!;
      const burstWz = pkg.pieceAngularVelocities[localP * 3 + 2]!;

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

      // PieceInit (64B)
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
      initF32[11] = desc.groundLevelLocal;
      initF32[12] = desc.translucent ? 0.32 : 0.24; // restitution
      initF32[13] = desc.translucent ? 0.55 : 0.72; // friction
      initF32[14] = desc.translucent ? 0.85 : 1.0; // gravity scale
      initU32[15] = 1 | (desc.translucent ? 2 : 0);
      gpu.device.queue.writeBuffer(gpu.pieceInit.buffer, slot * PIECE_INIT_BYTES, initBuf);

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
      gpu.device.queue.writeBuffer(gpu.pieceMeta.buffer, slot * PIECE_META_BYTES, metaBuf);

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
        gpu.device.queue.writeBuffer(
          gpu.state.buffer,
          STATE_HEADER_BYTES + (s * MAX_PIECES + slot) * STATE_PER_PIECE_BYTES,
          stateBuf
        );
      }

      // Write initial rigid matrix into BOTH mat slots so first-frame TAA motion = 0 (no pop).
      writeQuatMatrix3x4(matBuf, 0, quat, pos);
      for (let s = 0; s < 2; s++) {
        gpu.device.queue.writeBuffer(
          gpu.pieceMats.buffer,
          (s * MAX_PIECES + slot) * MAT_PER_PIECE_BYTES,
          matBuf
        );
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
        localPos[k * 3] = pkg.positions[srcV * 3]!;
        localPos[k * 3 + 1] = pkg.positions[srcV * 3 + 1]!;
        localPos[k * 3 + 2] = pkg.positions[srcV * 3 + 2]!;
        localVertRemap[srcV] = -1;
      }

      this._pieces.set(slot, {
        globalPieceIndex: slot,
        generation,
        fractureId,
        groupIndex,
        localPieceId: localP,
        fractureLevel: desc.fractureLevel,
        translucent: desc.translucent,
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
      });
    }

    // Interleave & upload vertices (32B/vertex: posLocal 12B, normLocal 12B, [globalPieceIdx, surfaceKind] 8B).
    const vertBytes = new ArrayBuffer(vCount * VERTEX_STRIDE_BYTES);
    const vertF32 = new Float32Array(vertBytes);
    const vertU32 = new Uint32Array(vertBytes);
    for (let v = 0; v < vCount; v++) {
      const fBase = v * 8;
      vertF32[fBase] = pkg.positions[v * 3]!;
      vertF32[fBase + 1] = pkg.positions[v * 3 + 1]!;
      vertF32[fBase + 2] = pkg.positions[v * 3 + 2]!;
      vertF32[fBase + 3] = pkg.normals[v * 3]!;
      vertF32[fBase + 4] = pkg.normals[v * 3 + 1]!;
      vertF32[fBase + 5] = pkg.normals[v * 3 + 2]!;
      const packed = pkg.vertexMeta[v]!;
      const localP = packed & 0xffff;
      const surfaceKind = (packed >>> 16) & 1;
      vertU32[fBase + 6] = globalPieceSlots[localP]!;
      vertU32[fBase + 7] = surfaceKind;
    }
    gpu.device.queue.writeBuffer(gpu.vertex.buffer, baseVertex * VERTEX_STRIDE_BYTES, vertBytes);
    this._vertexCursor += vCount;

    // Upload per-piece contiguous offset triangle indices into either the opaque or glass index pool.
    if (desc.translucent) {
      if (groupedTotalIndices > 0) {
        gpu.device.queue.writeBuffer(gpu.glassIndex.buffer, this._glassIndexCursor * 4, shiftedIndices);
      }
      this._glassIndexCursor += groupedTotalIndices;
      this._glassAlivePieces += pCount;
    } else {
      if (groupedTotalIndices > 0) {
        gpu.device.queue.writeBuffer(gpu.opaqueIndex.buffer, this._opaqueIndexCursor * 4, shiftedIndices);
      }
      this._opaqueIndexCursor += groupedTotalIndices;
      this._opaqueAlivePieces += pCount;
    }

    // Atomically retire the original parent piece AFTER child slots and buffers are mounted,
    // zeroing its old GPU index span and detaching it from its owning group.
    if (parentPiece !== undefined && parentPiece.alive) {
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
      exteriorColor: desc.exteriorColor,
      interiorColor: desc.interiorColor,
      worldMatrix: Matrix4.clone(desc.worldMatrix),
      upLocal: desc.upLocal,
      groundLevelLocal: desc.groundLevelLocal,
      gravity: desc.gravity,
      pieceIndices: groupPieceIndices,
      retired: false,
    });

    // Wake physics simulation cleanly.
    this._gravity = desc.gravity;
    this._wakeRevision = (this._wakeRevision + 1) >>> 0;
    this._sleepState = 'active';
    this._consecutiveZeroReads = 0;
    this._activePhysicsPieces = this._opaqueAlivePieces + this._glassAlivePieces;
    this._lastEncodeTimeMs = undefined;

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
    const gpu = this._gpu;
    for (const grp of this._groups) {
      if (grp.retired) {
        continue;
      }
      if (modelId !== undefined && grp.modelId !== modelId) {
        continue;
      }
      if (gpu !== undefined) {
        this._retireGroupInternal(grp, gpu, restored);
      } else {
        grp.retired = true;
        if (grp.hiddenTarget !== undefined) {
          restored.push(grp.hiddenTarget);
        }
      }
    }
    if (this._opaqueAlivePieces === 0 && this._glassAlivePieces === 0) {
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
      this._pendingCommit = undefined;
      this._wakeRevision = (this._wakeRevision + 1) >>> 0;
      this._rejectPendingPoseReads('Fracture runtime cleared.');
      this._releaseGpuPool();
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
    if (gpu === undefined) {
      return;
    }
    this._freeBuffer(gpu.simParams);
    this._freeBuffer(gpu.pieceInit);
    this._freeBuffer(gpu.state);
    this._freeBuffer(gpu.pieceMats);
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
    this._rejectPendingPoseReads('Target fracture piece was retired.', slot);
    // Zero out the retired piece's contiguous GPU index span to degenerate [0, 0, 0] triangles so
    // future reuse of this piece slot can never resurrect orphaned triangles from the vertex pool.
    if (piece.indexCount > 0) {
      const zeroIndices = new Uint32Array(piece.indexCount);
      const targetIndexBuf = piece.translucent ? gpu.glassIndex.buffer : gpu.opaqueIndex.buffer;
      gpu.device.queue.writeBuffer(targetIndexBuf, piece.indexStart * 4, zeroIndices);
    }
    const zeroAlive = new Uint32Array(1);
    gpu.device.queue.writeBuffer(gpu.pieceMeta.buffer, slot * PIECE_META_BYTES + 4, zeroAlive);
    gpu.device.queue.writeBuffer(gpu.pieceInit.buffer, slot * PIECE_INIT_BYTES + 60, zeroAlive);
  }

  private _retireGroupInternal(
    grp: FractureGroupRecord,
    gpu: FractureGpuState,
    restoredOut: NormalizedModelStyleTarget[]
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
        this._retirePieceInternal(slot, gpu, false);
      }
    }
    grp.pieceIndices.length = 0;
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

  /**
   * Encode fixed-step rigid-body physics compute passes and optional 16B sleep readback.
   * Returns true if any physics step ran (0 compute dispatches when idle or sleeping).
   */
  encodePhysics(encoder: GPUCommandEncoder, nowMs: number): boolean {
    const gpu = this._gpu;
    if (gpu === undefined || this._closed) {
      return false;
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

    const rawDt =
      this._lastEncodeTimeMs === undefined
        ? FIXED_DT
        : Math.min(MAX_DELTA_SECONDS, Math.max(0, (nowMs - this._lastEncodeTimeMs) * 0.001));
    let acc = this._accumulatorSeconds + rawDt;
    let subSteps = 0;
    while (acc >= FIXED_DT && subSteps < MAX_SUB_STEPS) {
      acc -= FIXED_DT;
      subSteps++;
    }
    if (subSteps === 0) {
      // Keep prev=curr aligned on fractional frame without advancing physics.
      this._pendingCommit = {
        nextStateReadSlot: this._stateReadSlot,
        nextMatCurrSlot: this._matCurrSlot,
        nextTick: this._simulationTick,
        nextAccumulator: acc,
        nextLastTimeMs: nowMs,
        readbackSlotIndex: -1,
        dispatched: 0,
      };
      this._uploadFrameUniforms(gpu);
      return false;
    }

    const srcSlot: 0 | 1 = this._stateReadSlot;
    const dstSlot: 0 | 1 = srcSlot === 0 ? 1 : 0;
    const prevMatSlot: 0 | 1 = this._matCurrSlot;
    const nextMatSlot: 0 | 1 = prevMatSlot === 0 ? 1 : 0;
    const tick = this._simulationTick + subSteps;
    const workgroups = Math.ceil(this._pieceHighWater / 64);

    // Execute all subSteps inside a single compute dispatch with a single simParams upload so
    // WebGPU queue.writeBuffer ordering never overwrites earlier substep uniforms before submit.
    encoder.clearBuffer(gpu.state.buffer, 0, 4);
    this._simParamsF32[0] = FIXED_DT;
    this._simParamsF32[1] = this._gravity;
    this._simParamsF32[2] = 0.06; // linear air drag
    this._simParamsF32[3] = 0.08; // angular air drag
    this._simParamsU32[4] = this._pieceHighWater;
    this._simParamsU32[5] = MAX_PIECES;
    this._simParamsU32[6] = srcSlot;
    this._simParamsU32[7] = dstSlot;
    this._simParamsU32[8] = nextMatSlot;
    this._simParamsU32[9] = prevMatSlot;
    this._simParamsU32[10] = tick;
    this._simParamsU32[11] = (subSteps & 0xff) << 8; // active step + substep count
    this._simParamsF32[12] = 0.14; // sleepLinearSpeed
    this._simParamsF32[13] = 0.22; // sleepAngularSpeed
    this._simParamsF32[14] = 0.4; // sleepDelaySeconds
    this._simParamsU32[15] = this._wakeRevision;

    gpu.device.queue.writeBuffer(gpu.simParams.buffer, 0, this._simParamsBuf);
    const pass = encoder.beginComputePass({ label: 'fracture physics step' });
    pass.setPipeline(gpu.physicsPipeline);
    pass.setBindGroup(0, gpu.physicsBindGroup);
    pass.dispatchWorkgroups(workgroups);
    pass.end();

    // Schedule versioned 16B sleep readback on an available slot.
    let readbackSlotIndex = -1;
    for (let i = 0; i < gpu.readbackSlots.length; i++) {
      const slot = gpu.readbackSlots[i]!;
      if (!slot.inFlight && !slot.encodedThisFrame) {
        encoder.copyBufferToBuffer(gpu.state.buffer, 0, slot.handle.buffer, 0, 16);
        slot.encodedThisFrame = true;
        slot.wakeRevision = this._wakeRevision;
        readbackSlotIndex = i;
        break;
      }
    }

    this._pendingCommit = {
      nextStateReadSlot: dstSlot,
      nextMatCurrSlot: nextMatSlot,
      nextTick: tick,
      nextAccumulator: acc,
      nextLastTimeMs: nowMs,
      readbackSlotIndex,
      dispatched: 1,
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

        if (pending.readbackSlotIndex >= 0 && gpu !== undefined) {
          const slot = gpu.readbackSlots[pending.readbackSlotIndex]!;
          slot.encodedThisFrame = false;
          slot.inFlight = true;
          const expectedWakeRev = slot.wakeRevision;
          const buf = slot.handle.buffer;
          void buf
            .mapAsync(1 /* GPUMapMode.READ */)
            .then(() => {
              try {
                if (this._closed || this._gpu !== gpu || expectedWakeRev !== this._wakeRevision) {
                  buf.unmap();
                  return;
                }
                const words = new Uint32Array(buf.getMappedRange()).slice();
                buf.unmap();
                const activeCount = words[0]!;
                this._activePhysicsPieces = activeCount;
                if (activeCount === 0 && this.hasActiveFractures) {
                  this._consecutiveZeroReads++;
                  if (this._consecutiveZeroReads >= 2) {
                    this._sleepState = 'sleeping';
                  } else {
                    this._sleepState = 'sleepPending';
                  }
                } else if (activeCount > 0) {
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
        entryPoint: 'collectCluster',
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
    this._rejectPendingPoseReads('FeatureFractureRuntime destroyed.');
    this._releaseGpuPool();
    this._groups.length = 0;
    this._pieces.clear();
    this._freeGroupSlots.length = 0;
    this._freePieceSlots.length = 0;
  }
}
