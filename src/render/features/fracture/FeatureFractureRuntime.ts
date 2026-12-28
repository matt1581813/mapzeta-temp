import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { SceneDepthSnapshot } from '../../pipeline/contracts/SceneDepth.js';
import type { SharedHzbHistoryContext } from '../../pipeline/contracts/SceneGeometryWork.js';
import type { TemporalGeometry } from '../temporalReconstruction/TemporalGeometry.js';
import type { PickDraws } from '../picking/PickPass.js';
import type { NormalizedModelStyleTarget } from '../../../shared/protocol/ModelStyleProtocol.js';
import type {
  FeatureFractureRuntimeSnapshot,
  FracturePhysicsBackendMode,
} from '../../../shared/protocol/FeatureFractureProtocol.js';
import {
  RB_IMPACT_OUT_BYTES,
  readRigidBodyImpact,
} from '../../../shared/protocol/RigidBodyProtocol.js';
import type { RbImpactOut } from '../../../shared/protocol/RigidBodyProtocol.js';
import type { RigidBodyWorldFrame } from '../../../shared/rigidBody/RigidBodyFrame.js';
import type { NormalizedPhysicsFieldDesc } from '../../../shared/fields/FieldTypes.js';
import type { ImpactPieceMetadata } from '../../../shared/rigidBody/ImpactDamageRules.js';
import type { RigidBodySimulationClient } from '../rigidBody/RigidBodySimulationClient.js';
import type { StaticProxyAabb } from '../rigidBody/StaticColliderSync.js';
import {
  ENV_STATIC_BOXES_MAX,
  FIXED_DT,
  GPU_GRID_CELL_SIZE,
  GPU_IMPACT_MIN_IMPULSE,
  GPU_IMPACT_MIN_SPEED,
  GRID_BUCKETS,
  GRID_COUNTS_BYTES,
  MAX_DELTA_SECONDS,
  MAX_GPU_IMPACTS,
  MAX_INDICES,
  MAX_LAUNCH_PREDICT_SECONDS,
  MAX_PIECES,
  MAX_SUB_STEPS,
  STATE_HEADER_BYTES,
  STATE_PER_PIECE_BYTES,
  USAGE_COPY_DST,
  USAGE_MAP_READ,
  createFractureRuntimeState,
  evaluatePieceDisplayPose,
  hasActiveFractures,
  notifyGpuWorldFrameIfReady,
  resolveFieldToSimFrame,
  uploadFrameUniforms,
  useRigidBodyBackend,
  type FractureBufferHandle,
  type FractureGpuState,
  type FractureMountDescriptor,
  type FractureMountRollback,
  type FracturePoseOverride,
  type FractureRuntimeState,
  type MountedFracture,
  type SecondaryFracturePieceSource,
} from './runtime/FractureRuntimeTypes.js';
import {
  allocFractureBuffer,
  encodeFracturePick,
  freeFractureBuffer,
  getFractureGlassPipeline,
  getFractureOpaquePipeline,
  releaseFractureGpuPool,
} from './runtime/FractureGpuResources.js';
import {
  encodeRigidBodyPhysics,
  packGpuEnvData,
  syncMountedRigidBodies,
} from './runtime/FracturePoseSync.js';
import {
  captureMountState,
  clearFracturePool,
  encodeMountUploads,
  finishMount,
  mountFractureInternal,
  prepareMountUploads,
  rejectPendingPoseReads,
} from './runtime/FractureMountPool.js';

export type {
  FractureMountDescriptor,
  FractureMountRollback,
  FracturePoseOverride,
  MountedFracture,
  SecondaryFracturePieceSource,
} from './runtime/FractureRuntimeTypes.js';

/**
 * Scene Worker GPU runtime owning the unified bounded fracture pool, transactional stateful rigid-body
 * physics with versioned auto-sleep (0 dispatch when settled), opaque/HDR/TAA rendering, native OIT
 * glass shard collection, and Reverse-Z shard picking with secondary fracture support.
 */
export class FeatureFractureRuntime {
  private readonly _s: FractureRuntimeState;
  private _opaqueRevision = 0;

  constructor(
    backend: WebGPUBackend,
    rigidBody?: RigidBodySimulationClient,
    physicsMode?: FracturePhysicsBackendMode
  ) {
    this._s = createFractureRuntimeState(backend, rigidBody, physicsMode);
  }

  /** Active physics backend preference (`'gpu'` full GPU Compute or `'wasm-rapier'` Rapier3D WASM). */
  get physicsMode(): FracturePhysicsBackendMode {
    return this._s.physicsMode;
  }

  get opaqueRevision(): number {
    return this._opaqueRevision;
  }

  /** Switch active fracture physics backend between full GPU Compute and Rapier3D WASM. */
  setPhysicsBackend(mode: FracturePhysicsBackendMode): void {
    const s = this._s;
    if (s.physicsMode === mode) {
      return;
    }
    s.physicsMode = mode;
    s.gpuHasPrevGrid = false;
    s.gpuEnvDirty = true;
    s.lastEncodeTimeMs = undefined;
    s.rigidBodyLastEncodeMs = undefined;
  }

  /** Register inset building-core static AABB proxies evaluated directly inside the GPU Compute solver. */
  setGpuStaticBoxes(boxes: readonly StaticProxyAabb[]): void {
    const s = this._s;
    s.gpuStaticBoxes = boxes.slice(0, ENV_STATIC_BOXES_MAX);
    s.gpuEnvDirty = true;
  }

  /** Number of static building-core AABB proxies currently uploaded to the GPU Compute solver. */
  get gpuStaticBoxCount(): number {
    return this._s.gpuStaticBoxes.length;
  }

  /** Register an optional listener notified whenever Rapier WASM reports post-solve collisions. */
  setImpactListener(listener: ((impacts: readonly RbImpactOut[]) => void) | undefined): void {
    this._s.onRigidBodyImpacts = listener;
  }

  /** Register a callback invoked once a shared ENU RigidBodyWorldFrame is initialized. */
  setWorldFrameReadyListener(listener: ((frame: RigidBodyWorldFrame) => void) | undefined): void {
    this._s.onWorldFrameReady = listener;
  }

  /** Active shared ENU simulation frame (defined once at least one fracture has committed to WASM). */
  get worldFrame(): RigidBodyWorldFrame | undefined {
    return this._s.worldFrame;
  }

  /** Active world gravity magnitude in m/s² (defaults to strict Earth 9.81 m/s²). */
  get gravity(): number {
    return this._s.gravityOverride ?? this._s.gravity;
  }

  /**
   * Override the active downward gravity magnitude in m/s² for both Rapier3D WASM and GPU pose
   * extrapolation. Persists across fractures and clears until changed again.
   */
  setGravity(gravity: number): void {
    const s = this._s;
    const safeGravity = Math.max(0, Math.min(100, Math.abs(gravity)));
    s.gravityOverride = safeGravity;
    s.gravity = safeGravity;
    if (useRigidBodyBackend(s) && s.rigidBody !== undefined && s.worldFrame !== undefined) {
      s.rigidBody.setGravity([0, 0, -safeGravity]);
    }
  }

  /** Synchronize pre-filter collision thresholds so low-strength materials are never dropped before scheduler evaluation. */
  setImpactPreFilter(minImpulse: number, minSpeed?: number): void {
    const s = this._s;
    s.gpuImpactMinImpulse = Math.max(0.35, Math.min(GPU_IMPACT_MIN_IMPULSE, minImpulse * 0.65));
    if (minSpeed !== undefined && Number.isFinite(minSpeed)) {
      s.gpuImpactMinSpeed = Math.max(0.35, Math.min(GPU_IMPACT_MIN_SPEED, minSpeed * 0.75));
    }
  }

  /** Return lightweight piece metadata for impact-driven auto secondary fracture arbitration. */
  getPieceImpactMetadata(slot: number): ImpactPieceMetadata | undefined {
    const s = this._s;
    const piece = s.pieces.get(slot);
    if (piece === undefined || !piece.alive) {
      return undefined;
    }
    const grp = s.groups.find((g) => g.fractureId === piece.fractureId && !g.retired);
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
    const s = this._s;
    if (useRigidBodyBackend(s) && s.rigidBody !== undefined) {
      if (s.worldFrame === undefined) {
        if (!field.oneShot) {
          s.pendingFields.set(field.id, field);
        }
        return true;
      }
      const resolved = resolveFieldToSimFrame(field, s.worldFrame);
      const ok = s.rigidBody.upsertField(resolved);
      if (ok && hasActiveFractures(s)) {
        s.sleepState = 'active';
        s.rigidBodyPendingAlign = false;
        s.rigidBodyLastEncodeMs = undefined;
        s.wakeRevision = (s.wakeRevision + 1) >>> 0;
      }
      return ok;
    }

    // GPU Compute physics field path.
    if (s.worldFrame === undefined) {
      if (!field.oneShot) {
        s.pendingFields.set(field.id, field);
      }
      return true;
    }
    const hadField = s.gpuFields.has(field.id);
    const resolved = resolveFieldToSimFrame(field, s.worldFrame);
    s.gpuFields.set(field.id, { desc: resolved, elapsedSeconds: 0 });
    s.gpuEnvDirty = true;
    if (hasActiveFractures(s) && (s.sleepState !== 'active' || !hadField)) {
      if (s.sleepState !== 'active') {
        s.lastEncodeTimeMs = undefined;
      }
      s.sleepState = 'active';
      s.consecutiveZeroReads = 0;
      s.wakeRevision = (s.wakeRevision + 1) >>> 0;
    }
    return true;
  }

  removePhysicsField(fieldId: number): boolean {
    const s = this._s;
    const removedPending = s.pendingFields.delete(fieldId);
    if (useRigidBodyBackend(s) && s.rigidBody !== undefined) {
      return s.rigidBody.removeField(fieldId) || removedPending;
    }
    const removedGpu = s.gpuFields.delete(fieldId);
    if (removedGpu) {
      s.gpuEnvDirty = true;
    }
    return removedGpu || removedPending;
  }

  clearPhysicsFields(): void {
    const s = this._s;
    s.pendingFields.clear();
    if (s.gpuFields.size > 0) {
      s.gpuFields.clear();
      s.gpuEnvDirty = true;
    }
    if (useRigidBodyBackend(s) && s.rigidBody !== undefined) {
      s.rigidBody.clearFields();
    }
  }

  get hasActiveFractures(): boolean {
    return hasActiveFractures(this._s);
  }

  get hasOpaquePieces(): boolean {
    return this._s.opaqueAlivePieces > 0 && this._s.opaqueIndexCursor > 0;
  }

  get hasGlassPieces(): boolean {
    return this._s.glassAlivePieces > 0 && this._s.glassIndexCursor > 0;
  }

  get hasDynamicMotion(): boolean {
    return this._s.sleepState === 'active' || this._s.sleepState === 'sleepPending';
  }

  inspect(): FeatureFractureRuntimeSnapshot {
    const s = this._s;
    const rbActive = useRigidBodyBackend(s);
    return {
      activeFractures: s.groups.filter((g) => !g.retired).length,
      totalPieces: s.opaqueAlivePieces + s.glassAlivePieces,
      opaquePieces: s.opaqueAlivePieces,
      glassPieces: s.glassAlivePieces,
      activePhysicsPieces:
        s.sleepState === 'sleeping' || s.sleepState === 'idle' ? 0 : s.activePhysicsPieces,
      sleepState: s.sleepState,
      simulationTick: s.simulationTick,
      wakeRevision: s.wakeRevision,
      dispatchCount: s.dispatchCount,
      vertexCount: s.vertexCursor,
      indexCount: s.opaqueIndexCursor + s.glassIndexCursor,
      recycledFractures: s.recycledFractures,
      physicsBackend: rbActive ? 'wasm-rapier' : 'gpu-compute',
      rigidBodyImpacts: rbActive ? s.rigidBodyImpacts : s.gpuTotalImpacts,
      rigidBodyStepMs: rbActive ? s.rigidBodyLastStepMs : 0,
      activeFields: rbActive
        ? (s.rigidBody?.activeFieldCount ?? s.pendingFields.size)
        : s.gpuFields.size + s.pendingFields.size,
      staticProxyCount: rbActive ? undefined : s.gpuStaticBoxes.length,
    };
  }

  /** Return source geometry & metadata for secondary fracturing of a live piece. */
  getPieceSecondarySource(globalPieceIndex: number): SecondaryFracturePieceSource | undefined {
    const s = this._s;
    const piece = s.pieces.get(globalPieceIndex);
    if (piece === undefined || !piece.alive) {
      return undefined;
    }
    const group = s.groups.find((g) => g.fractureId === piece.fractureId && !g.retired);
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
    const s = this._s;
    const piece = s.pieces.get(globalPieceIndex);
    if (piece === undefined || !piece.alive || s.gpu === undefined) {
      return Promise.reject(new Error('Target fracture piece is not active.'));
    }
    if (useRigidBodyBackend(s)) {
      evaluatePieceDisplayPose(
        piece,
        s.interpLastNowSec,
        s.gravity,
        MAX_LAUNCH_PREDICT_SECONDS,
        s.tmpDispPos,
        s.tmpDispQuat
      );
      return Promise.resolve({
        pos: [s.tmpDispPos[0], s.tmpDispPos[1], s.tmpDispPos[2]],
        vel: [piece.liveVel[0], piece.liveVel[1], piece.liveVel[2]],
        quat: [s.tmpDispQuat[0], s.tmpDispQuat[1], s.tmpDispQuat[2], s.tmpDispQuat[3]],
        angVel: [piece.liveAngVel[0], piece.liveAngVel[1], piece.liveAngVel[2]],
      });
    }
    const generation = piece.generation;
    return new Promise<FracturePoseOverride>((resolve, reject) => {
      s.pendingPoseReads.push({ pieceIndex: globalPieceIndex, generation, resolve, reject });
    });
  }

  /**
   * Mount a fractured geometry package into the bounded GPU pool, optionally retiring a parent piece
   * (secondary fracture) and recycling oldest fracture groups FIFO if capacity is exceeded.
   */
  mountFracture(desc: FractureMountDescriptor, transactional = false): MountedFracture {
    const s = this._s;
    if (!transactional) {
      return mountFractureInternal(s, desc);
    }

    const handle = captureMountState(s);
    s.capturingMount = handle;

    try {
      const mounted = mountFractureInternal(s, desc);
      prepareMountUploads(s, handle);
      s.stagedMounts.push(handle);
      return { ...mounted, rollbackHandle: handle };
    } catch (error) {
      this.rollbackMountedFracture(handle);
      throw error;
    } finally {
      s.capturingMount = undefined;
    }
  }

  rollbackMountedFracture(handle: FractureMountRollback): void {
    if (handle.finished) {
      return;
    }
    try {
      handle.restore();
    } finally {
      finishMount(this._s, handle);
    }
  }

  commitMountedFracture(handle: FractureMountRollback): void {
    const s = this._s;
    if (!handle.finished) {
      const added = handle.rbAddedSlots.slice();
      const removed = handle.rbRemovedSlots.slice();
      finishMount(s, handle);
      if (useRigidBodyBackend(s)) {
        syncMountedRigidBodies(s, added, removed);
      } else {
        notifyGpuWorldFrameIfReady(s);
      }
    }
  }

  /** Clear all fractures (or those owned by one modelId) and return parent targets to unhide. */
  clear(modelId?: number): readonly NormalizedModelStyleTarget[] {
    return clearFracturePool(this._s, modelId);
  }

  /** Update shared view/projection + temporal history uniforms once per frame before draw encoding. */
  prepareFrame(view: FrameView, hdrScale: number, temporal: TemporalGeometry | undefined): void {
    const s = this._s;
    s.frameOpaqueCulled = false;
    s.frameOpaquePostPending = false;
    s.frameGlassCulled = false;
    const gpu = s.gpu;
    if (gpu === undefined || !hasActiveFractures(s)) {
      return;
    }
    const f32 = s.frameUniformF32;
    const u32 = s.frameUniformU32;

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
      encodePositionHighLow(view.positionWC.x, view.positionWC.y, view.positionWC.z, s.tmpHigh, s.tmpLow);
      f32[16] = s.tmpHigh[0]!;
      f32[17] = s.tmpHigh[1]!;
      f32[18] = s.tmpHigh[2]!;
      f32[19] = 0;
      f32[20] = s.tmpLow[0]!;
      f32[21] = s.tmpLow[1]!;
      f32[22] = s.tmpLow[2]!;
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
    u32[52] = s.matCurrSlot;
    u32[53] = s.matCurrSlot;
    u32[54] = MAX_PIECES;
    u32[55] = ++s.frameSerial;
  }

  /**
   * Encode real-time GPU Compute (or Rapier3D WASM + GPU pose interpolation) physics passes and
   * optional 528B sleep/impact readback. Returns true if any compute pass ran (0 dispatches when idle/sleeping).
   */
  encodePhysics(encoder: GPUCommandEncoder, nowMs: number): boolean {
    const s = this._s;
    const gpu = s.gpu;
    if (gpu === undefined || s.closed) {
      return false;
    }

    if (s.stagedMounts.length !== 0) {
      encodeMountUploads(s, encoder);
    }

    if (useRigidBodyBackend(s)) {
      if (!hasActiveFractures(s) || s.pieceHighWater === 0) {
        s.pendingCommit = undefined;
        return false;
      }
      return encodeRigidBodyPhysics(s, encoder, gpu, nowMs);
    }

    // Encode any pending single-piece live pose readbacks (for secondary fracture).
    this._encodePendingPoseReads(encoder, gpu);

    if (
      !hasActiveFractures(s) ||
      s.pieceHighWater === 0 ||
      s.sleepState === 'sleeping' ||
      s.sleepState === 'idle'
    ) {
      s.pendingCommit = undefined;
      if (hasActiveFractures(s)) {
        uploadFrameUniforms(s, gpu);
      }
      return false;
    }

    // Native refresh-rate adaptive substepping: advances the exact wall-clock delta every frame
    // (120Hz/240Hz = 1 substep @ 4.16-8.33ms, 60Hz = 1 substep @ 16.67ms, hitch = 2..4 substeps)
    // guaranteeing strict 1.00x real-time physics speed with zero interpolation lag or slow-motion.
    const isFirstStep = s.lastEncodeTimeMs === undefined;
    const rawDt = isFirstStep
      ? FIXED_DT
      : Math.min(MAX_DELTA_SECONDS, Math.max(0, (nowMs - s.lastEncodeTimeMs!) * 0.001));
    if (rawDt < 1e-4) {
      s.pendingCommit = {
        nextStateReadSlot: s.stateReadSlot,
        nextMatCurrSlot: s.matCurrSlot,
        nextTick: s.simulationTick,
        nextAccumulator: s.accumulatorSeconds,
        nextLastTimeMs: nowMs,
        readbackSlotIndex: -1,
        dispatched: 0,
      };
      uploadFrameUniforms(s, gpu);
      return false;
    }

    const subSteps = Math.min(MAX_SUB_STEPS, Math.max(1, Math.floor(rawDt / FIXED_DT + 1e-4)));
    const stepDt = rawDt / subSteps;
    const nextGpuSimTimeSeconds = s.gpuSimTimeSeconds + rawDt;
    const tick = Math.max(
      s.simulationTick + (isFirstStep ? 1 : 0),
      Math.floor(nextGpuSimTimeSeconds * 60 + 1e-4)
    );

    const srcSlot: 0 | 1 = s.stateReadSlot;
    const dstSlot: 0 | 1 = srcSlot === 0 ? 1 : 0;
    const prevMatSlot: 0 | 1 = s.matCurrSlot;
    const nextMatSlot: 0 | 1 = prevMatSlot === 0 ? 1 : 0;
    const workgroups = Math.ceil(s.pieceHighWater / 64);

    const { fieldCount, staticBoxCount, oneShotIds } = packGpuEnvData(s, gpu);

    // Clear 16B atomic header (activeCount + impactCount) and destination spatial hash grid bucket counts.
    encoder.clearBuffer(gpu.state.buffer, 0, 16);
    encoder.clearBuffer(gpu.gridBuf.buffer, dstSlot * GRID_COUNTS_BYTES, GRID_COUNTS_BYTES);

    // Pack 96B FractureSimParams and run all subSteps in a single compute dispatch.
    s.simParamsF32[0] = stepDt;
    s.simParamsF32[1] = s.gravity;
    s.simParamsF32[2] = 1.0; // linear damping scale (per-material damping stored in PieceInit)
    s.simParamsF32[3] = 1.0; // angular damping scale
    s.simParamsU32[4] = s.pieceHighWater;
    s.simParamsU32[5] = MAX_PIECES;
    s.simParamsU32[6] = srcSlot;
    s.simParamsU32[7] = dstSlot;
    s.simParamsU32[8] = nextMatSlot;
    s.simParamsU32[9] = prevMatSlot;
    s.simParamsU32[10] = tick;
    s.simParamsU32[11] = (((subSteps & 0xff) << 8) | (s.gpuHasPrevGrid ? 4 : 0)) >>> 0;
    s.simParamsF32[12] = 0.14; // sleepLinearSpeed
    s.simParamsF32[13] = 0.22; // sleepAngularSpeed
    s.simParamsF32[14] = 0.4; // sleepDelaySeconds
    s.simParamsU32[15] = s.wakeRevision;
    s.simParamsF32[16] = s.gpuSimTimeSeconds;
    s.simParamsF32[17] = s.gpuImpactMinImpulse;
    s.simParamsF32[18] = s.gpuImpactMinSpeed;
    s.simParamsF32[19] = GPU_GRID_CELL_SIZE;
    s.simParamsU32[20] = fieldCount;
    s.simParamsU32[21] = staticBoxCount;
    s.simParamsU32[22] = GRID_BUCKETS;
    s.simParamsU32[23] = MAX_GPU_IMPACTS;

    gpu.device.queue.writeBuffer(gpu.simParams.buffer, 0, s.simParamsBuf);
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
        slot.wakeRevision = s.wakeRevision;
        slot.impactEpoch = s.impactReadbackEpoch;
        readbackSlotIndex = i;
        break;
      }
    }

    s.pendingCommit = {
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
    uploadFrameUniforms(s, gpu);
    return true;
  }

  private _encodePendingPoseReads(encoder: GPUCommandEncoder, gpu: FractureGpuState): void {
    const s = this._s;
    for (const req of s.pendingPoseReads) {
      if (req.encodedHandle !== undefined) {
        continue;
      }
      let handle: FractureBufferHandle;
      try {
        handle = allocFractureBuffer(
          s.backend,
          'fracture single piece pose readback',
          STATE_PER_PIECE_BYTES,
          USAGE_MAP_READ | USAGE_COPY_DST
        );
      } catch (err) {
        req.reject(err);
        continue;
      }
      const byteOffset =
        STATE_HEADER_BYTES + (s.stateReadSlot * MAX_PIECES + req.pieceIndex) * STATE_PER_PIECE_BYTES;
      encoder.copyBufferToBuffer(gpu.state.buffer, byteOffset, handle.buffer, 0, STATE_PER_PIECE_BYTES);
      req.encodedHandle = handle;
    }
  }

  /** Commit or transactionally roll back this frame's physics step, readbacks, and view history. */
  settle(submitted: boolean): void {
    const s = this._s;
    const gpu = s.gpu;
    const pending = s.pendingCommit;
    s.pendingCommit = undefined;

    if (submitted) {
      if (pending !== undefined) {
        s.stateReadSlot = pending.nextStateReadSlot;
        s.matCurrSlot = pending.nextMatCurrSlot;
        s.simulationTick = pending.nextTick;
        s.accumulatorSeconds = pending.nextAccumulator;
        s.lastEncodeTimeMs = pending.nextLastTimeMs;
        s.dispatchCount += pending.dispatched;
        if (pending.nextGpuSimTimeSeconds !== undefined) {
          s.gpuSimTimeSeconds = pending.nextGpuSimTimeSeconds;
          s.gpuHasPrevGrid = true;
          if (pending.gpuAppliedOneShotIds !== undefined && pending.gpuAppliedOneShotIds.length > 0) {
            for (let i = 0; i < pending.gpuAppliedOneShotIds.length; i++) {
              if (s.gpuFields.delete(pending.gpuAppliedOneShotIds[i]!)) {
                s.gpuEnvDirty = true;
              }
            }
          }
          const dt = pending.gpuRawDt ?? 0;
          if (dt > 0 && s.gpuFields.size > 0) {
            for (const [id, entry] of s.gpuFields) {
              entry.elapsedSeconds += dt;
              if (entry.desc.durationSeconds > 0 && entry.elapsedSeconds >= entry.desc.durationSeconds) {
                s.gpuFields.delete(id);
                s.gpuEnvDirty = true;
              }
            }
          }
        }
        if (pending.rigidBodyUploadSerial !== undefined) {
          s.rigidBodyCommittedUploadSerial = Math.max(
            s.rigidBodyCommittedUploadSerial,
            pending.rigidBodyUploadSerial
          );
        }
        if (pending.clearRigidBodyAlign) {
          s.rigidBodyPendingAlign = false;
          if (s.sleepState === 'sleepPending') {
            s.sleepState = 'sleeping';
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
                if (s.closed || s.gpu !== gpu) {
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
                  expectedImpactEpoch === s.impactReadbackEpoch &&
                  rawImpactCount > 0 &&
                  rawCopy.byteLength >= STATE_HEADER_BYTES
                ) {
                  const count = Math.min(MAX_GPU_IMPACTS, rawImpactCount);
                  s.gpuTotalImpacts += count;
                  if (s.onRigidBodyImpacts !== undefined) {
                    const view = new DataView(rawCopy);
                    const list: RbImpactOut[] = new Array(count);
                    for (let i = 0; i < count; i++) {
                      readRigidBodyImpact(view, 16 + i * RB_IMPACT_OUT_BYTES, s.tmpImpactOut);
                      list[i] = {
                        slotA: s.tmpImpactOut.slotA,
                        slotB: s.tmpImpactOut.slotB,
                        impulse: s.tmpImpactOut.impulse,
                        closingSpeed: s.tmpImpactOut.closingSpeed,
                        point: [
                          s.tmpImpactOut.point[0],
                          s.tmpImpactOut.point[1],
                          s.tmpImpactOut.point[2],
                        ],
                        flags: s.tmpImpactOut.flags,
                      };
                    }
                    s.onRigidBodyImpacts(list);
                  }
                }

                if (expectedWakeRev !== s.wakeRevision) {
                  return;
                }
                s.activePhysicsPieces = activeCount;
                if (activeCount === 0 && s.gpuFields.size === 0 && hasActiveFractures(s)) {
                  s.consecutiveZeroReads++;
                  if (s.consecutiveZeroReads >= 2) {
                    s.sleepState = 'sleeping';
                  } else {
                    s.sleepState = 'sleepPending';
                  }
                } else if (activeCount > 0 || s.gpuFields.size > 0) {
                  s.consecutiveZeroReads = 0;
                  s.sleepState = 'active';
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
    if (s.pendingPoseReads.length > 0) {
      const batch = s.pendingPoseReads.splice(0, s.pendingPoseReads.length);
      for (const req of batch) {
        const handle = req.encodedHandle;
        if (handle === undefined) {
          if (!submitted) {
            s.pendingPoseReads.push(req);
          }
          continue;
        }
        if (!submitted) {
          freeFractureBuffer(s.backend, handle);
          req.encodedHandle = undefined;
          s.pendingPoseReads.push(req);
          continue;
        }
        const buf = handle.buffer;
        void buf
          .mapAsync(1 /* GPUMapMode.READ */)
          .then(() => {
            try {
              const f = new Float32Array(buf.getMappedRange()).slice();
              buf.unmap();
              const livePiece = s.pieces.get(req.pieceIndex);
              if (
                s.closed ||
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
              freeFractureBuffer(s.backend, handle);
            }
          })
          .catch((err: unknown) => {
            freeFractureBuffer(s.backend, handle);
            req.reject(err);
          });
      }
    }
  }

  /**
   * Phase C1 (Opaque Fracture Main): piece-level frustum + History HZB culling with index compaction.
   * Uses previous frame matrix slot (`s.matCurrSlot`) against History HZB so even flying shards cull accurately.
   */
  encodeOcclusionMain(
    encoder: GPUCommandEncoder,
    view: FrameView,
    depth: SceneDepthSnapshot,
    sharedHzb: SharedHzbHistoryContext
  ): boolean {
    const s = this._s;
    const gpu = s.gpu;
    if (gpu === undefined || !this.hasOpaquePieces || s.pieceHighWater === 0) {
      return false;
    }
    const useHistory = sharedHzb.historyValid;
    const currMatSlot = s.pendingCommit?.nextMatCurrSlot ?? s.matCurrSlot;
    const matSlot = useHistory ? s.matCurrSlot : currMatSlot;
    const relVp = useHistory ? sharedHzb.prevRelativeViewProjection : view.relativeViewProjection;
    const eye = useHistory ? sharedHzb.prevCameraWC : view.positionWC;
    this._encodeCullPass(
      encoder,
      gpu,
      sharedHzb.historyHzbView,
      relVp,
      eye,
      depth.width,
      depth.height,
      matSlot,
      0,
      useHistory,
      0
    );
    s.frameOpaqueCulled = true;
    s.frameOpaquePostPending = useHistory;
    return useHistory;
  }

  /** Phase C2 (Opaque Fracture Post Recovery): re-test History-occluded pieces against Current HZB (H1). */
  encodeOcclusionPost(
    encoder: GPUCommandEncoder,
    view: FrameView,
    depth: SceneDepthSnapshot,
    currentHzbView: GPUTextureView
  ): void {
    const s = this._s;
    const gpu = s.gpu;
    if (gpu === undefined || !s.frameOpaquePostPending || !this.hasOpaquePieces || s.pieceHighWater === 0) {
      return;
    }
    const currMatSlot = s.pendingCommit?.nextMatCurrSlot ?? s.matCurrSlot;
    this._encodeCullPass(
      encoder,
      gpu,
      currentHzbView,
      view.relativeViewProjection,
      view.positionWC,
      depth.width,
      depth.height,
      currMatSlot,
      1,
      true,
      5
    );
  }

  /** Phase C3 (Glass Fracture): piece-level frustum + Final HZB (H2) culling & index compaction before OIT. */
  encodeOcclusionGlass(
    encoder: GPUCommandEncoder,
    view: FrameView,
    depth: SceneDepthSnapshot,
    finalHzbView: GPUTextureView
  ): void {
    const s = this._s;
    const gpu = s.gpu;
    if (gpu === undefined || !this.hasGlassPieces || s.pieceHighWater === 0) {
      return;
    }
    const currMatSlot = s.pendingCommit?.nextMatCurrSlot ?? s.matCurrSlot;
    this._encodeCullPass(
      encoder,
      gpu,
      finalHzbView,
      view.relativeViewProjection,
      view.positionWC,
      depth.width,
      depth.height,
      currMatSlot,
      2,
      true,
      10
    );
    s.frameGlassCulled = true;
  }

  private _encodeCullPass(
    encoder: GPUCommandEncoder,
    gpu: FractureGpuState,
    pyramidView: GPUTextureView,
    relVp: { readonly [i: number]: number },
    eye: { readonly x: number; readonly y: number; readonly z: number },
    depthWidth: number,
    depthHeight: number,
    matSlot: number,
    passKind: 0 | 1 | 2,
    historyValid: boolean,
    argWordOffset: 0 | 5 | 10
  ): void {
    const s = this._s;
    const f = s.cullUniformF32;
    const u = s.cullUniformU32;
    for (let i = 0; i < 16; i++) {
      f[i] = relVp[i]!;
    }
    encodePositionHighLow(eye.x, eye.y, eye.z, s.tmpHigh, s.tmpLow);
    f[16] = s.tmpHigh[0]!;
    f[17] = s.tmpHigh[1]!;
    f[18] = s.tmpHigh[2]!;
    f[19] = 0;
    f[20] = s.tmpLow[0]!;
    f[21] = s.tmpLow[1]!;
    f[22] = s.tmpLow[2]!;
    f[23] = 0;
    f[24] = 1 / Math.max(1, depthWidth);
    f[25] = 1 / Math.max(1, depthHeight);
    f[26] = 0;
    f[27] = 0;
    u[28] = matSlot >>> 0;
    u[29] = s.pieceHighWater >>> 0;
    u[30] = MAX_PIECES >>> 0;
    u[31] = MAX_INDICES >>> 0;
    u[32] = passKind >>> 0;
    u[33] = historyValid ? 1 : 0;
    u[34] = argWordOffset >>> 0;
    u[35] = 0;
    gpu.device.queue.writeBuffer(gpu.cullUniform.buffer, 0, s.cullUniformBuf);

    // Reset target 20B indirect record to [indexCount=0, instanceCount=1, firstIndex=0, baseVertex=0, firstInstance=0].
    encoder.copyBufferToBuffer(gpu.cullInitArgs.buffer, 0, gpu.cullIndirectArgs.buffer, argWordOffset * 4, 20);

    const cache = passKind === 2 ? gpu.cullGlassBindGroups : gpu.cullOpaqueBindGroups;
    let bg = cache.get(pyramidView);
    if (bg === undefined) {
      if (cache.size >= 4) {
        cache.clear();
      }
      bg = gpu.device.createBindGroup({
        label: passKind === 2 ? 'fracture cull glass bg' : 'fracture cull opaque bg',
        layout: gpu.cullLayout,
        entries: [
          { binding: 0, resource: pyramidView },
          { binding: 1, resource: { buffer: gpu.cullUniform.buffer } },
          { binding: 2, resource: { buffer: gpu.pieceMats.buffer } },
          { binding: 3, resource: { buffer: gpu.pieceMeta.buffer } },
          { binding: 4, resource: { buffer: gpu.groupFrames.buffer } },
          { binding: 5, resource: { buffer: gpu.pieceBoundsSpan.buffer } },
          { binding: 6, resource: { buffer: passKind === 2 ? gpu.glassIndex.buffer : gpu.opaqueIndex.buffer } },
          { binding: 7, resource: { buffer: gpu.compactedIndex.buffer } },
          { binding: 8, resource: { buffer: gpu.cullIndirectArgs.buffer } },
          { binding: 9, resource: { buffer: gpu.piecePhase.buffer } },
        ],
      });
      cache.set(pyramidView, bg);
    }

    const pass = encoder.beginComputePass({
      label: passKind === 0 ? 'fracture.cullMain' : passKind === 1 ? 'fracture.cullPost' : 'fracture.cullGlass',
    });
    pass.setPipeline(gpu.cullPipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(s.pieceHighWater, 1, 1);
    pass.end();
  }

  /** Draw all opaque fractured shards in a single draw call inside the main/post surface RenderPass. */
  encodeOpaque(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    temporal: TemporalGeometry | undefined,
    phase: 'all' | 'main' | 'post' = 'all'
  ): void {
    const s = this._s;
    const gpu = s.gpu;
    if (gpu === undefined || !this.hasOpaquePieces) {
      return;
    }
    if (phase === 'post' && !s.frameOpaquePostPending) {
      return;
    }
    if (phase !== 'post' && this.hasOpaquePieces && s.sleepState !== 'sleeping') {
      this._opaqueRevision++;
    }
    pass.setPipeline(getFractureOpaquePipeline(gpu, colorFormat, temporal !== undefined));
    pass.setBindGroup(0, gpu.surfaceBindGroup);
    pass.setVertexBuffer(0, gpu.vertex.buffer);
    if (s.frameOpaqueCulled) {
      pass.setIndexBuffer(gpu.compactedIndex.buffer, 'uint32');
      pass.drawIndexedIndirect(gpu.cullIndirectArgs.buffer, phase === 'post' ? 20 : 0);
    } else {
      pass.setIndexBuffer(gpu.opaqueIndex.buffer, 'uint32');
      pass.drawIndexed(s.opaqueIndexCursor);
    }
  }

  /** Draw all translucent glass shards into the active NativeGlassOit collect pass (1 draw call). */
  encodeGlass(pass: GPURenderPassEncoder, colorFormat: GPUTextureFormat, oitBindGroup: GPUBindGroup): void {
    const s = this._s;
    const gpu = s.gpu;
    if (gpu === undefined || !this.hasGlassPieces) {
      return;
    }
    pass.setPipeline(getFractureGlassPipeline(gpu, colorFormat));
    pass.setBindGroup(0, gpu.surfaceBindGroup);
    pass.setBindGroup(1, gpu.emptyBindGroup);
    pass.setBindGroup(2, gpu.emptyBindGroup);
    pass.setBindGroup(3, oitBindGroup);
    pass.setVertexBuffer(0, gpu.vertex.buffer);
    if (s.frameGlassCulled) {
      pass.setIndexBuffer(gpu.compactedIndex.buffer, 'uint32');
      pass.drawIndexedIndirect(gpu.cullIndirectArgs.buffer, 40);
    } else {
      pass.setIndexBuffer(gpu.glassIndex.buffer, 'uint32');
      pass.drawIndexed(s.glassIndexCursor);
    }
  }

  /** Rasterize all live opaque and glass shards into PickPass for exact shard selection and secondary fracture. */
  encodePick(pick: PickDraws): void {
    const s = this._s;
    const gpu = s.gpu;
    if (gpu === undefined || !hasActiveFractures(s)) {
      return;
    }
    encodeFracturePick(
      gpu,
      pick,
      s.groups,
      s.pieces,
      this.hasOpaquePieces,
      s.opaqueIndexCursor,
      this.hasGlassPieces,
      s.glassIndexCursor
    );
  }

  /** Release every managed GPU backing cleanly on Scene destruction. */
  destroy(): void {
    const s = this._s;
    if (s.closed) {
      return;
    }
    s.closed = true;
    s.pendingCommit = undefined;

    while (s.stagedMounts.length !== 0) {
      this.rollbackMountedFracture(s.stagedMounts[s.stagedMounts.length - 1]!);
    }

    rejectPendingPoseReads(s, 'FeatureFractureRuntime destroyed.');
    s.worldFrame = undefined;
    s.worldFrameNotified = false;
    s.gpuFields.clear();
    s.gpuStaticBoxes = [];
    s.pendingFields.clear();
    s.rigidBody?.destroy();
    releaseFractureGpuPool(s);
    s.groups.length = 0;
    s.pieces.clear();
    s.freeGroupSlots.length = 0;
    s.freePieceSlots.length = 0;
  }
}
