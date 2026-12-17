import { Cartesian3, Matrix3, Matrix4 } from '@cesium/core';
import type {
  FeatureTransformProgramMode,
  FeatureTransformProgramPatch,
  FeatureTransformProgramRuntimeSnapshot,
  FeatureTransformSleepState,
  NormalizedFeatureBoundsPolicy,
  NormalizedFeatureTransformProgramOptions,
  NormalizedFeatureUniformLayout,
} from '../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type {
  ModelExplodeMode,
  NormalizedModelExplodeOptions,
  NormalizedModelFeatureTransform,
} from '../../../shared/protocol/ModelStyleProtocol.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import {
  compileFeatureTransformProgram,
  type CompiledFeatureTransformProgram,
} from './FeatureTransformShaderCompiler.js';

const STAGE_COMPUTE = 4;
export const FEATURE_TRANSFORM_MANUAL_RECORD_WORDS = 16;
export const FEATURE_TRANSFORM_COMP_FRAME_FLOATS = 32;

/** Minimal per-unit (Nanite tile or glTF model) state required by the shared custom transform controller. */
export interface CustomTransformUnitState {
  readonly modelId: number;
  stateVec4s: number;
  stateInitialized: boolean;
  stateReadSlot: 0 | 1;
  stalePrev: boolean;
  needsStatefulRepair: boolean;
  needsCompute: boolean;
  customComputeBindGroup?: GPUBindGroup | undefined;
  cachedCustomStateBuffer?: GPUBuffer | undefined;
}

/** Adapter abstracting GPU buffer ownership differences (GpuBufferManager backing vs direct backend GPUBuffer). */
export interface CustomTransformBufferAdapter<TBuf> {
  readonly labelPrefix: string;
  createBuffer(label: string, size: number, usage: GPUBufferUsageFlags): TBuf;
  unwrapBuffer(handle: TBuf): GPUBuffer;
  queueRelease(handle: TBuf): void;
  releaseImmediate(handle: TBuf): void;
}

export interface ActiveCustomTransformProgram<TBuf> {
  readonly id: string;
  readonly mode: FeatureTransformProgramMode;
  readonly compiled: CompiledFeatureTransformProgram;
  readonly uniformHandle: TBuf;
  readonly uniformBuffer: GPUBuffer;
  readonly uniformLayout: NormalizedFeatureUniformLayout;
  readonly stateVec4s: number;
  readonly fixedStepSeconds: number;
  readonly maxSubSteps: number;
  readonly maxDeltaSeconds: number;
  readonly autoSleep: boolean;
  readonly wakeOnUniformChange: boolean;
  uniformBytes: Uint8Array;
  uniformDirty: boolean;
  enabled: boolean;
  paused: boolean;
  originEcef: readonly [number, number, number] | undefined;
  boundsPolicy: NormalizedFeatureBoundsPolicy;
  readonly modelIds: readonly number[] | undefined;
  timeSeconds: number;
  accumulatorSeconds: number;
  lastEncodeTimeMs: number;
  simulationTick: number;
  wakeRevision: number;
  sleepState: FeatureTransformSleepState;
  activeCount: number;
  dispatchCount: number;
  refitCount: number;
  framesSinceReadback: number;
}

export interface PendingStatefulProgramCommit<TBuf> {
  readonly program: ActiveCustomTransformProgram<TBuf>;
  readonly nextAccumulatorSeconds: number;
  readonly nextLastEncodeTimeMs: number;
  readonly nextTimeSeconds: number;
  readonly nextSimulationTick: number;
  readonly nextSleepState: FeatureTransformSleepState;
  readonly nextFramesSinceReadback: number;
  readonly dispatchDelta: number;
}

interface SleepReadbackSlot<TBuf> {
  handle: TBuf | undefined;
  capacityUnits: number;
  state: 'idle' | 'encoded' | 'mapping';
  unitCount: number;
  pendingWakeRevision: number;
  pendingTick: number;
  programRef: ActiveCustomTransformProgram<TBuf> | undefined;
  deferredRelease: boolean;
}

export function explodeModeIndex(mode: ModelExplodeMode): number {
  return mode === 'layered' ? 1 : mode === 'spiral' ? 2 : 0;
}

/** Shared BindGroupLayout for stateless custom FeatureTransformProgram dispatches (bindings 0..5). */
export function createCustomComputeBindGroupLayout(backend: WebGPUBackend): Promise<BindGroupLayoutRecord> {
  return backend.bindGroupLayouts.getOrCreate({
    entries: [
      {
        binding: 0,
        visibility: STAGE_COMPUTE,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 80 },
      },
      { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
    ],
  });
}

/** Shared BindGroupLayout for stateful custom FeatureTransformProgram dispatches (bindings 0..7). */
export function createCustomStatefulBindGroupLayout(backend: WebGPUBackend): Promise<BindGroupLayoutRecord> {
  return backend.bindGroupLayouts.getOrCreate({
    entries: [
      {
        binding: 0,
        visibility: STAGE_COMPUTE,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 80 },
      },
      { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
      { binding: 6, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
      { binding: 7, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
    ],
  });
}

/** Pack sparse per-feature manual transform overrides (matrix or TRS) into the unified GPU manual table ABI. */
export function packManualFeatureOverrides(
  localCount: number,
  overrides: ReadonlyMap<number, NormalizedModelFeatureTransform>
): Uint32Array {
  const totalWords = localCount + overrides.size * FEATURE_TRANSFORM_MANUAL_RECORD_WORDS;
  const words = new Uint32Array(totalWords);
  const floats = new Float32Array(words.buffer);
  let cursor = localCount;
  for (const [localId, tr] of overrides) {
    if (localId < 0 || localId >= localCount) {
      continue;
    }
    words[localId] = cursor >>> 0;
    if (tr.kind === 'matrix') {
      words[cursor] = 0;
      words[cursor + 1] = 0;
      for (let k = 0; k < 12; k++) {
        floats[cursor + 4 + k] = tr.rows[k]!;
      }
    } else {
      words[cursor] = 1;
      words[cursor + 1] = tr.pivot !== undefined ? 1 : 0;
      floats[cursor + 4] = tr.translation[0];
      floats[cursor + 5] = tr.translation[1];
      floats[cursor + 6] = tr.translation[2];
      floats[cursor + 7] = tr.rotation[0];
      floats[cursor + 8] = tr.rotation[1];
      floats[cursor + 9] = tr.rotation[2];
      floats[cursor + 10] = tr.scale[0];
      floats[cursor + 11] = tr.scale[1];
      floats[cursor + 12] = tr.scale[2];
      if (tr.pivot !== undefined) {
        floats[cursor + 13] = tr.pivot[0];
        floats[cursor + 14] = tr.pivot[1];
        floats[cursor + 15] = tr.pivot[2];
      }
    }
    cursor += FEATURE_TRANSFORM_MANUAL_RECORD_WORDS;
  }
  return words;
}

/** Zero-allocation change detector for GPU explode snapshots shared by Nanite and glTF transform passes. */
export class ExplodeSnapshotTracker {
  private _hasSnapshot = false;
  private _lastEnabled = false;
  private _lastMode = '';
  private _lastProgress = 0;
  private _lastRadius = 0;
  private _lastSpin = 0;
  private _lastScale = 1;
  private _lastLayerScale = 0;
  private _lastOriginX = 0;
  private _lastOriginY = 0;
  private _lastOriginZ = 0;
  private _lastModelIds: readonly number[] | undefined;

  update(
    explode: NormalizedModelExplodeOptions | undefined,
    originEcef: readonly [number, number, number],
    safeLayerScale: number
  ): boolean {
    const enabled = explode !== undefined && explode.enabled;
    const mode = explode?.mode ?? '';
    const progress = enabled ? explode.progress : 0;
    const radius = enabled ? explode.radius : 0;
    const spin = enabled ? explode.spin : 0;
    const scale = enabled ? explode.scale : 1;
    const ids = enabled ? explode.modelIds : undefined;
    let idsEqual = ids === this._lastModelIds;
    if (!idsEqual && ids !== undefined && this._lastModelIds !== undefined && ids.length === this._lastModelIds.length) {
      idsEqual = true;
      for (let i = 0; i < ids.length; i++) {
        if (ids[i] !== this._lastModelIds[i]) {
          idsEqual = false;
          break;
        }
      }
    }
    const changed =
      !this._hasSnapshot ||
      enabled !== this._lastEnabled ||
      mode !== this._lastMode ||
      progress !== this._lastProgress ||
      radius !== this._lastRadius ||
      spin !== this._lastSpin ||
      scale !== this._lastScale ||
      safeLayerScale !== this._lastLayerScale ||
      originEcef[0] !== this._lastOriginX ||
      originEcef[1] !== this._lastOriginY ||
      originEcef[2] !== this._lastOriginZ ||
      !idsEqual;

    if (changed) {
      this._hasSnapshot = true;
      this._lastEnabled = enabled;
      this._lastMode = mode;
      this._lastProgress = progress;
      this._lastRadius = radius;
      this._lastSpin = spin;
      this._lastScale = scale;
      this._lastLayerScale = safeLayerScale;
      this._lastOriginX = originEcef[0];
      this._lastOriginY = originEcef[1];
      this._lastOriginZ = originEcef[2];
      this._lastModelIds = ids === undefined ? undefined : ids.slice();
    }
    return changed;
  }
}

/** Reusable Float64->Float32 component frame packer shared by Nanite components and glTF draws. */
export class ComponentFramePacker {
  private readonly _tmpMat3 = new Matrix3();
  private readonly _tmpInvMat3 = new Matrix3();
  private readonly _tmpDelta = new Cartesian3();
  private readonly _tmpOrigin = new Cartesian3();
  private readonly _tmpAnchor = new Cartesian3();

  /** Allocate and default-initialize a component frame buffer with identity M/invM and normalized world up. */
  allocateDefaultBuffer(
    slotCount: number,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number]
  ): {
    readonly data: Float32Array;
    readonly dataU32: Uint32Array;
    readonly origin: Cartesian3;
    readonly ux: number;
    readonly uy: number;
    readonly uz: number;
  } {
    const slots = Math.max(1, slotCount);
    const data = new Float32Array(slots * FEATURE_TRANSFORM_COMP_FRAME_FLOATS);
    const dataU32 = new Uint32Array(data.buffer);
    const origin = Cartesian3.fromElements(originEcef[0], originEcef[1], originEcef[2], this._tmpOrigin);
    const upLenRaw = Math.hypot(upEcef[0], upEcef[1], upEcef[2]);
    const ux = upLenRaw > 1e-9 ? upEcef[0] / upLenRaw : 0;
    const uy = upLenRaw > 1e-9 ? upEcef[1] / upLenRaw : 0;
    const uz = upLenRaw > 1e-9 ? upEcef[2] / upLenRaw : 1;

    for (let i = 0; i < slots; i++) {
      const b = i * FEATURE_TRANSFORM_COMP_FRAME_FLOATS;
      data[b + 4] = ux;
      data[b + 5] = uy;
      data[b + 6] = uz;
      data[b + 8] = 1;
      data[b + 13] = 1;
      data[b + 18] = 1;
      data[b + 20] = 1;
      data[b + 25] = 1;
      data[b + 30] = 1;
    }
    return { data, dataU32, origin, ux, uy, uz };
  }

  /** Write one component or draw frame slot using Float64 relative-to-origin subtraction before Float32 narrowing. */
  writeSlot(
    data: Float32Array,
    dataU32: Uint32Array,
    slotIndex: number,
    modelMatrix: Matrix4,
    origin: Cartesian3,
    ux: number,
    uy: number,
    uz: number,
    materialClass: number
  ): void {
    Matrix4.getTranslation(modelMatrix, this._tmpAnchor);
    Matrix4.getMatrix3(modelMatrix, this._tmpMat3);
    Cartesian3.subtract(this._tmpAnchor, origin, this._tmpDelta);
    let invOk = true;
    try {
      Matrix3.inverse(this._tmpMat3, this._tmpInvMat3);
    } catch {
      invOk = false;
    }
    const base = slotIndex * FEATURE_TRANSFORM_COMP_FRAME_FLOATS;
    data[base] = this._tmpDelta.x;
    data[base + 1] = this._tmpDelta.y;
    data[base + 2] = this._tmpDelta.z;
    dataU32[base + 3] = materialClass >>> 0;
    data[base + 4] = ux;
    data[base + 5] = uy;
    data[base + 6] = uz;
    data[base + 7] = 0;
    if (invOk) {
      data[base + 8] = this._tmpMat3[0]!;
      data[base + 9] = this._tmpMat3[1]!;
      data[base + 10] = this._tmpMat3[2]!;
      data[base + 11] = 0;
      data[base + 12] = this._tmpMat3[3]!;
      data[base + 13] = this._tmpMat3[4]!;
      data[base + 14] = this._tmpMat3[5]!;
      data[base + 15] = 0;
      data[base + 16] = this._tmpMat3[6]!;
      data[base + 17] = this._tmpMat3[7]!;
      data[base + 18] = this._tmpMat3[8]!;
      data[base + 19] = 0;
      data[base + 20] = this._tmpInvMat3[0]!;
      data[base + 21] = this._tmpInvMat3[3]!;
      data[base + 22] = this._tmpInvMat3[6]!;
      data[base + 23] = 0;
      data[base + 24] = this._tmpInvMat3[1]!;
      data[base + 25] = this._tmpInvMat3[4]!;
      data[base + 26] = this._tmpInvMat3[7]!;
      data[base + 27] = 0;
      data[base + 28] = this._tmpInvMat3[2]!;
      data[base + 29] = this._tmpInvMat3[5]!;
      data[base + 30] = this._tmpInvMat3[8]!;
      data[base + 31] = 0;
    }
  }
}

/**
 * Shared S2/S3 custom FeatureTransformProgram lifecycle & versioned async sleep-readback controller
 * reused identically by NaniteFeatureTransformPass and GltfFeatureTransformPass.
 */
export class CustomTransformProgramController<TBuf, TUnit extends CustomTransformUnitState> {
  private _program: ActiveCustomTransformProgram<TBuf> | undefined;
  private _destroyed = false;
  private readonly _readbackSlots: [SleepReadbackSlot<TBuf>, SleepReadbackSlot<TBuf>] = [
    {
      handle: undefined,
      capacityUnits: 0,
      state: 'idle',
      unitCount: 0,
      pendingWakeRevision: 0,
      pendingTick: 0,
      programRef: undefined,
      deferredRelease: false,
    },
    {
      handle: undefined,
      capacityUnits: 0,
      state: 'idle',
      unitCount: 0,
      pendingWakeRevision: 0,
      pendingTick: 0,
      programRef: undefined,
      deferredRelease: false,
    },
  ];

  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _buffers: CustomTransformBufferAdapter<TBuf>,
    private readonly _passName: string
  ) {}

  get program(): ActiveCustomTransformProgram<TBuf> | undefined {
    return this._program;
  }

  get hasActiveProgram(): boolean {
    return this._program !== undefined && this._program.enabled;
  }

  get boundsPolicy(): NormalizedFeatureBoundsPolicy | undefined {
    return this._program !== undefined && this._program.enabled ? this._program.boundsPolicy : undefined;
  }

  get originEcef(): readonly [number, number, number] | undefined {
    return this._program !== undefined && this._program.enabled ? this._program.originEcef : undefined;
  }

  doesCoverModel(modelId: number): boolean {
    const p = this._program;
    if (p === undefined || !p.enabled) {
      return false;
    }
    return p.modelIds === undefined || p.modelIds.includes(modelId);
  }

  inspect(programId = 0): FeatureTransformProgramRuntimeSnapshot | null {
    const p = this._program;
    if (this._destroyed || p === undefined) {
      return null;
    }
    return Object.freeze({
      id: programId,
      label: p.id,
      mode: p.mode,
      enabled: p.enabled,
      paused: p.paused,
      sleepState: p.sleepState,
      simulationTick: p.simulationTick,
      wakeRevision: p.wakeRevision,
      activeCount: p.activeCount,
      dispatchCount: p.dispatchCount,
      refitCount: p.refitCount,
    });
  }

  async setProgram(
    statelessLayout: BindGroupLayoutRecord,
    statefulLayout: BindGroupLayoutRecord,
    options: NormalizedFeatureTransformProgramOptions,
    units: ReadonlyMap<unknown, TUnit>,
    onResetUnit: (unit: TUnit, isStatefulMode: boolean) => void
  ): Promise<void> {
    if (this._destroyed) {
      throw new Error(`${this._passName} is destroyed.`);
    }
    const targetLayout = options.mode === 'stateful' ? statefulLayout : statelessLayout;
    const compiled = await compileFeatureTransformProgram(this._backend, targetLayout, options);
    if (this._destroyed) {
      return;
    }
    const uniformHandle = this._buffers.createBuffer(
      `${this._buffers.labelPrefix} custom feature uniforms ${options.id}`,
      options.uniformLayout.byteLength,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const uniformBuffer = this._buffers.unwrapBuffer(uniformHandle);
    const uniformBytes = new Uint8Array(options.initialUniformBytes);
    this._backend.device.queue.writeBuffer(
      uniformBuffer,
      0,
      uniformBytes.buffer,
      uniformBytes.byteOffset,
      uniformBytes.byteLength
    );
    if (this._program !== undefined) {
      this._buffers.queueRelease(this._program.uniformHandle);
    }
    this._program = {
      id: options.id,
      mode: options.mode,
      compiled,
      uniformHandle,
      uniformBuffer,
      uniformLayout: options.uniformLayout,
      stateVec4s: options.stateVec4s,
      fixedStepSeconds: options.fixedStepSeconds,
      maxSubSteps: options.maxSubSteps,
      maxDeltaSeconds: options.maxDeltaSeconds,
      autoSleep: options.autoSleep,
      wakeOnUniformChange: options.wakeOnUniformChange,
      uniformBytes,
      uniformDirty: false,
      enabled: options.enabled,
      paused: options.paused,
      originEcef: options.originEcef,
      boundsPolicy: options.boundsPolicy,
      modelIds: options.modelIds,
      timeSeconds: 0,
      accumulatorSeconds: 0,
      lastEncodeTimeMs: -1,
      simulationTick: 0,
      wakeRevision: 1,
      sleepState: options.mode === 'stateful' ? 'preparing' : 'active',
      activeCount: 0,
      dispatchCount: 0,
      refitCount: 0,
      framesSinceReadback: 0,
    };
    const isStateful = options.mode === 'stateful';
    for (const unit of units.values()) {
      onResetUnit(unit, isStateful);
      unit.stateInitialized = false;
      unit.stateReadSlot = 0;
      unit.needsStatefulRepair = false;
      unit.customComputeBindGroup = undefined;
      unit.cachedCustomStateBuffer = undefined;
      unit.needsCompute = true;
    }
  }

  updateProgram(
    patch: FeatureTransformProgramPatch,
    units: ReadonlyMap<unknown, TUnit>,
    hooks?: {
      readonly onDisableStatefulUnit?: (unit: TUnit) => void;
      readonly onResetStatefulUnit?: (unit: TUnit) => void;
    }
  ): boolean {
    const p = this._program;
    if (this._destroyed || p === undefined) {
      return false;
    }
    let changed = false;
    let shouldWake = false;
    if (patch.uniformBytes !== undefined) {
      if (patch.uniformBytes.byteLength !== p.uniformLayout.byteLength) {
        throw new RangeError(
          `Custom program "${p.id}" uniform buffer byteLength mismatch (${patch.uniformBytes.byteLength} !== ${p.uniformLayout.byteLength}).`
        );
      }
      p.uniformBytes.set(patch.uniformBytes);
      p.uniformDirty = true;
      changed = true;
      if (p.mode === 'stateful' && p.wakeOnUniformChange) {
        shouldWake = true;
      }
    }
    if (patch.enabled !== undefined && patch.enabled !== p.enabled) {
      p.enabled = patch.enabled;
      changed = true;
      if (p.mode === 'stateful') {
        if (p.enabled) {
          shouldWake = true;
        } else {
          for (const unit of units.values()) {
            unit.needsCompute = true;
            hooks?.onDisableStatefulUnit?.(unit);
          }
        }
      }
    }
    if (patch.originEcef !== undefined) {
      const nextOrigin = patch.originEcef === null ? undefined : patch.originEcef;
      const sameOrigin =
        nextOrigin === p.originEcef ||
        (nextOrigin !== undefined &&
          p.originEcef !== undefined &&
          nextOrigin[0] === p.originEcef[0] &&
          nextOrigin[1] === p.originEcef[1] &&
          nextOrigin[2] === p.originEcef[2]);
      if (!sameOrigin) {
        p.originEcef = nextOrigin;
        changed = true;
        if (p.mode === 'stateful' && p.wakeOnUniformChange) {
          shouldWake = true;
        }
      }
    }
    if (patch.boundsPolicy !== undefined) {
      p.boundsPolicy = patch.boundsPolicy;
      changed = true;
    }
    if (patch.paused !== undefined && patch.paused !== p.paused) {
      p.paused = patch.paused;
      changed = true;
      if (p.mode === 'stateful') {
        if (p.paused) {
          for (const unit of units.values()) {
            if ((p.modelIds === undefined || p.modelIds.includes(unit.modelId)) && unit.stalePrev) {
              unit.needsStatefulRepair = true;
            }
          }
        } else {
          p.lastEncodeTimeMs = -1;
        }
      }
    }
    if (patch.wake === true && p.mode === 'stateful') {
      shouldWake = true;
      changed = true;
    }
    if (patch.resetState === true && p.mode === 'stateful') {
      p.wakeRevision++;
      p.simulationTick = 0;
      p.timeSeconds = 0;
      p.accumulatorSeconds = 0;
      p.lastEncodeTimeMs = -1;
      p.sleepState = 'preparing';
      p.activeCount = 0;
      p.framesSinceReadback = 0;
      for (const unit of units.values()) {
        if (p.modelIds === undefined || p.modelIds.includes(unit.modelId)) {
          unit.stateInitialized = false;
          unit.stateReadSlot = 0;
          unit.needsStatefulRepair = false;
          unit.needsCompute = true;
          hooks?.onResetStatefulUnit?.(unit);
        }
      }
      changed = true;
      shouldWake = false;
    }
    if (shouldWake && p.mode === 'stateful') {
      p.wakeRevision++;
      if (p.sleepState === 'sleeping' || p.sleepState === 'sleepPending') {
        p.sleepState = 'active';
      }
      p.framesSinceReadback = 0;
      p.lastEncodeTimeMs = -1;
    }
    if (changed && p.mode === 'stateless') {
      for (const unit of units.values()) {
        if (p.modelIds === undefined || p.modelIds.includes(unit.modelId)) {
          unit.needsCompute = true;
        }
      }
    }
    return changed;
  }

  clearProgram(units: ReadonlyMap<unknown, TUnit>, onClearUnit: (unit: TUnit) => void): boolean {
    if (this._program === undefined) {
      return false;
    }
    this._buffers.queueRelease(this._program.uniformHandle);
    this._program = undefined;
    for (const unit of units.values()) {
      onClearUnit(unit);
      unit.stateInitialized = false;
      unit.stateReadSlot = 0;
      unit.needsStatefulRepair = false;
      unit.customComputeBindGroup = undefined;
      unit.cachedCustomStateBuffer = undefined;
      unit.needsCompute = true;
    }
    return true;
  }

  /** Upload dirty user uniform bytes once before compute pass dispatch. */
  flushDirtyUniforms(device: GPUDevice): void {
    const p = this._program;
    if (p !== undefined && p.enabled && p.uniformDirty) {
      device.queue.writeBuffer(
        p.uniformBuffer,
        0,
        p.uniformBytes.buffer,
        p.uniformBytes.byteOffset,
        p.uniformBytes.byteLength
      );
      p.uniformDirty = false;
    }
  }

  /** Encode 16B header copies from each stepped unit's state buffer into an idle staging readback slot. */
  encodeSleepReadback(
    encoder: GPUCommandEncoder,
    program: ActiveCustomTransformProgram<TBuf>,
    steppedUnits: readonly TUnit[],
    getStateBuffer: (unit: TUnit) => GPUBuffer,
    targetTick: number
  ): boolean {
    const slot = this._readbackSlots.find((s) => s.state === 'idle');
    if (slot === undefined || steppedUnits.length === 0) {
      return false;
    }
    const count = steppedUnits.length;
    if (slot.handle === undefined || slot.capacityUnits < count) {
      if (slot.handle !== undefined) {
        this._buffers.queueRelease(slot.handle);
      }
      const nextCap = Math.max(4, count);
      slot.handle = this._buffers.createBuffer(
        `${this._buffers.labelPrefix} stateful sleep readback`,
        nextCap * 16,
        GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      );
      slot.capacityUnits = nextCap;
    }
    const dstBuf = this._buffers.unwrapBuffer(slot.handle);
    for (let i = 0; i < count; i++) {
      encoder.copyBufferToBuffer(getStateBuffer(steppedUnits[i]!), 0, dstBuf, i * 16, 16);
    }
    slot.state = 'encoded';
    slot.unitCount = count;
    slot.pendingWakeRevision = program.wakeRevision;
    slot.pendingTick = targetTick;
    slot.programRef = program;
    return true;
  }

  /** Apply committed stateful program counters and kick off or roll back encoded sleep readback slots. */
  settle(
    submitted: boolean,
    units: ReadonlyMap<unknown, TUnit>,
    statefulCommit: PendingStatefulProgramCommit<TBuf> | undefined,
    statelessDispatchDelta: number,
    refitDispatchDelta = 0
  ): void {
    if (submitted) {
      if (statefulCommit !== undefined && this._program === statefulCommit.program) {
        statefulCommit.program.accumulatorSeconds = statefulCommit.nextAccumulatorSeconds;
        statefulCommit.program.lastEncodeTimeMs = statefulCommit.nextLastEncodeTimeMs;
        statefulCommit.program.timeSeconds = statefulCommit.nextTimeSeconds;
        statefulCommit.program.simulationTick = statefulCommit.nextSimulationTick;
        statefulCommit.program.sleepState = statefulCommit.nextSleepState;
        statefulCommit.program.framesSinceReadback = statefulCommit.nextFramesSinceReadback;
        statefulCommit.program.dispatchCount += statefulCommit.dispatchDelta;
      }
      if (this._program !== undefined && statelessDispatchDelta > 0) {
        this._program.dispatchCount += statelessDispatchDelta;
      }
      if (this._program !== undefined && refitDispatchDelta > 0) {
        this._program.refitCount += refitDispatchDelta;
      }
      for (let i = 0; i < this._readbackSlots.length; i++) {
        const slot = this._readbackSlots[i]!;
        if (slot.state === 'encoded' && slot.handle !== undefined) {
          this._startSleepReadback(slot, units);
        }
      }
    } else {
      for (let i = 0; i < this._readbackSlots.length; i++) {
        const slot = this._readbackSlots[i]!;
        if (slot.state === 'encoded') {
          slot.state = 'idle';
          slot.programRef = undefined;
        }
      }
    }
  }

  destroy(): void {
    this._destroyed = true;
    for (let i = 0; i < this._readbackSlots.length; i++) {
      const slot = this._readbackSlots[i]!;
      if (slot.handle !== undefined) {
        if (slot.state === 'mapping') {
          slot.deferredRelease = true;
        } else {
          this._buffers.queueRelease(slot.handle);
          slot.handle = undefined;
          slot.capacityUnits = 0;
        }
      }
      slot.programRef = undefined;
    }
    if (this._program !== undefined) {
      this._buffers.queueRelease(this._program.uniformHandle);
      this._program = undefined;
    }
  }

  private _startSleepReadback(slot: SleepReadbackSlot<TBuf>, units: ReadonlyMap<unknown, TUnit>): void {
    const handle = slot.handle!;
    const buffer = this._buffers.unwrapBuffer(handle);
    const unitCount = slot.unitCount;
    const expectedWakeRev = slot.pendingWakeRevision;
    const progRef = slot.programRef;
    slot.state = 'mapping';
    const byteLen = unitCount * 16;
    void buffer
      .mapAsync(1 /* GPUMapMode.READ */, 0, byteLen)
      .then(
        () => {
          let totalActive = 0;
          try {
            const words = new Uint32Array(buffer.getMappedRange(0, byteLen));
            for (let k = 0; k < unitCount; k++) {
              totalActive += words[k * 4]!;
            }
          } finally {
            buffer.unmap();
          }
          if (
            this._destroyed ||
            progRef === undefined ||
            this._program !== progRef ||
            progRef.mode !== 'stateful' ||
            !progRef.enabled ||
            progRef.paused ||
            !progRef.autoSleep
          ) {
            return;
          }
          // Version guard (P0-5): discard delayed out-of-order readbacks from an older wakeRevision.
          if (expectedWakeRev !== progRef.wakeRevision) {
            return;
          }
          progRef.activeCount = totalActive;
          let anyUninit = false;
          for (const unit of units.values()) {
            if (
              (progRef.modelIds === undefined || progRef.modelIds.includes(unit.modelId)) &&
              !unit.stateInitialized
            ) {
              anyUninit = true;
              break;
            }
          }
          if (totalActive === 0 && !anyUninit) {
            if (progRef.sleepState === 'active') {
              progRef.sleepState = 'sleepPending';
            } else if (progRef.sleepState === 'sleepPending') {
              progRef.sleepState = 'sleeping';
              for (const unit of units.values()) {
                if (
                  (progRef.modelIds === undefined || progRef.modelIds.includes(unit.modelId)) &&
                  unit.stalePrev
                ) {
                  unit.needsStatefulRepair = true;
                }
              }
            }
          } else if (progRef.sleepState === 'sleepPending') {
            progRef.sleepState = 'active';
          }
        },
        () => {}
      )
      .finally(() => {
        slot.state = 'idle';
        slot.programRef = undefined;
        if (slot.deferredRelease) {
          slot.deferredRelease = false;
          if (slot.handle === handle) {
            slot.handle = undefined;
            slot.capacityUnits = 0;
          }
          this._buffers.releaseImmediate(handle);
        }
      });
  }
}
