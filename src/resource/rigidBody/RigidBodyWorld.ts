import {
  RB_BODY_DESC_ALIGN,
  RB_BODY_DESC_BYTES,
  RB_IMPACT_OUT_ALIGN,
  RB_IMPACT_OUT_BYTES,
  RB_IMPULSE_IN_ALIGN,
  RB_IMPULSE_IN_BYTES,
  RB_IMPULSE_IS_FORCE,
  RB_IMPULSE_WAKE_UP,
  RB_POSE_OUT_ALIGN,
  RB_POSE_OUT_BYTES,
  readRigidBodyPose,
  unpackSlot,
  writeRigidBodyImpulse,
} from '../../shared/protocol/RigidBodyProtocol.js';
import type {
  RbMutableVec3,
  RbPoseOut,
  RbVec3,
  RigidBodyCommand,
  RigidBodyEvent,
} from '../../shared/protocol/RigidBodyProtocol.js';
import type { NormalizedPhysicsFieldDesc } from '../../shared/fields/FieldTypes.js';
import { evaluateFieldOnBody } from '../../shared/fields/evaluateField.js';
import { loadRigidBodyWasm } from './RigidBodyWasmLoader.js';
import type { RigidBodyWasmExports } from './RigidBodyWasmLoader.js';

interface LinearStagingBuffer {
  ptr: number;
  byteLen: number;
  readonly align: number;
}

export interface RigidBodyStepOutput {
  readonly tick: number;
  readonly awakeCount: number;
  readonly bodyCount: number;
  readonly poseCount: number;
  readonly posesBuffer: ArrayBuffer;
  readonly impactCount: number;
  readonly impactsBuffer: ArrayBuffer;
  readonly activeFieldCount: number;
  readonly stepMs: number;
}

export interface RigidBodyWorldCreateOptions {
  readonly gravity: RbVec3;
  readonly fixedDt: number;
  readonly minImpulse?: number | undefined;
  readonly minClosingSpeed?: number | undefined;
  readonly maxImpactsPerStep?: number | undefined;
}

const DEFAULT_MAX_IMPACTS = 2048;

/**
 * Resource Worker owner of one live Rapier3D WASM rigid-body world and its reusable linear-memory
 * staging buffers. Staging buffers grow monotonically and are released in `destroy()`, avoiding
 * per-frame allocator churn.
 */
export class RigidBodyWorld {
  private readonly _wasm: RigidBodyWasmExports;
  private readonly _worldId: number;
  private readonly _fixedDt: number;
  private readonly _maxImpacts: number;
  private _destroyed = false;
  private _simTimeSeconds = 0;

  private readonly _bodyMasses = new Map<number, number>();
  private readonly _fields = new Map<
    number,
    { readonly desc: NormalizedPhysicsFieldDesc; elapsedSeconds: number }
  >();
  private _fieldImpulseCpuBuf = new ArrayBuffer(0);
  private _mergedImpactsBuf: Uint8Array<ArrayBuffer> | undefined;
  private readonly _tmpPose: RbPoseOut = { pos: [0, 0, 0], slotAndState: 0, quat: [0, 0, 0, 1] };
  private readonly _tmpFieldLin: RbMutableVec3 = [0, 0, 0];
  private readonly _tmpFieldAng: RbMutableVec3 = [0, 0, 0];

  private readonly _descStaging: LinearStagingBuffer = { ptr: 0, byteLen: 0, align: RB_BODY_DESC_ALIGN };
  private readonly _hullStaging: LinearStagingBuffer = { ptr: 0, byteLen: 0, align: 4 };
  private readonly _slotStaging: LinearStagingBuffer = { ptr: 0, byteLen: 0, align: 4 };
  private readonly _impulseStaging: LinearStagingBuffer = { ptr: 0, byteLen: 0, align: RB_IMPULSE_IN_ALIGN };
  private readonly _staticVertStaging: LinearStagingBuffer = { ptr: 0, byteLen: 0, align: 4 };
  private readonly _staticIdxStaging: LinearStagingBuffer = { ptr: 0, byteLen: 0, align: 4 };
  private readonly _poseOutStaging: LinearStagingBuffer = { ptr: 0, byteLen: 0, align: RB_POSE_OUT_ALIGN };
  private readonly _impactOutStaging: LinearStagingBuffer = {
    ptr: 0,
    byteLen: 0,
    align: RB_IMPACT_OUT_ALIGN,
  };

  constructor(wasm: RigidBodyWasmExports, options: RigidBodyWorldCreateOptions) {
    this._wasm = wasm;
    this._fixedDt = options.fixedDt;
    this._maxImpacts = Math.max(16, options.maxImpactsPerStep ?? DEFAULT_MAX_IMPACTS);
    const id = wasm.rb_world_create(
      options.gravity[0],
      options.gravity[1],
      options.gravity[2],
      options.fixedDt
    );
    if (id === 0) {
      throw new Error('Failed to create rigid-body WASM world (invalid gravity or fixedDt).');
    }
    this._worldId = id;
    if (options.minImpulse !== undefined || options.minClosingSpeed !== undefined) {
      const ok = wasm.rb_world_set_impact_thresholds(
        id,
        options.minImpulse ?? 0.5,
        options.minClosingSpeed ?? 0.35
      );
      if (ok === 0) {
        wasm.rb_world_destroy(id);
        throw new Error('Failed to apply rigid-body impact thresholds.');
      }
    }
  }

  get destroyed(): boolean {
    return this._destroyed;
  }

  get tick(): number {
    return this._destroyed ? 0 : this._wasm.rb_world_tick(this._worldId);
  }

  get bodyCount(): number {
    return this._destroyed ? 0 : this._wasm.rb_world_body_count(this._worldId);
  }

  get activeFieldCount(): number {
    return this._fields.size;
  }

  upsertField(field: NormalizedPhysicsFieldDesc): void {
    if (this._destroyed) {
      return;
    }
    this._fields.set(field.id, { desc: field, elapsedSeconds: 0 });
  }

  removeField(fieldId: number): boolean {
    return this._fields.delete(fieldId);
  }

  clearFields(): void {
    this._fields.clear();
  }

  setGravity(gravity: RbVec3): boolean {
    if (this._destroyed) {
      return false;
    }
    return this._wasm.rb_world_set_gravity(this._worldId, gravity[0], gravity[1], gravity[2]) !== 0;
  }

  setGround(normal: RbVec3, offset: number, restitution: number, friction: number): boolean {
    if (this._destroyed) {
      return false;
    }
    return (
      this._wasm.rb_static_set_ground(
        this._worldId,
        normal[0],
        normal[1],
        normal[2],
        offset,
        restitution,
        friction
      ) !== 0
    );
  }

  addStaticTrimesh(
    staticKey: number,
    vertices: Float32Array<ArrayBuffer>,
    indices: Uint32Array<ArrayBuffer>,
    restitution: number,
    friction: number
  ): boolean {
    if (this._destroyed || vertices.length === 0 || indices.length === 0) {
      return false;
    }
    const vertBytes = vertices.byteLength;
    const idxBytes = indices.byteLength;
    const vertPtr = this._ensureStaging(this._staticVertStaging, vertBytes);
    const idxPtr = this._ensureStaging(this._staticIdxStaging, idxBytes);
    const mem = new Uint8Array(this._wasm.memory.buffer);
    mem.set(new Uint8Array(vertices.buffer, vertices.byteOffset, vertBytes), vertPtr);
    mem.set(new Uint8Array(indices.buffer, indices.byteOffset, idxBytes), idxPtr);
    return (
      this._wasm.rb_static_add_trimesh(
        this._worldId,
        staticKey >>> 0,
        vertPtr,
        (vertices.length / 3) | 0,
        idxPtr,
        indices.length,
        restitution,
        friction
      ) !== 0
    );
  }

  removeStatic(staticKey: number): boolean {
    if (this._destroyed) {
      return false;
    }
    return this._wasm.rb_static_remove(this._worldId, staticKey >>> 0) !== 0;
  }

  addBodies(
    bodiesBuffer: ArrayBuffer,
    bodyCount: number,
    hullVertsBuffer: ArrayBuffer | undefined,
    hullFloats: number
  ): number {
    if (this._destroyed || bodyCount === 0) {
      return 0;
    }
    const descBytes = bodyCount * RB_BODY_DESC_BYTES;
    const descPtr = this._ensureStaging(this._descStaging, descBytes);
    let hullPtr = 0;
    const hullBytes = hullFloats * 4;
    if (hullFloats > 0 && hullVertsBuffer !== undefined) {
      hullPtr = this._ensureStaging(this._hullStaging, hullBytes);
    }
    const mem = new Uint8Array(this._wasm.memory.buffer);
    mem.set(new Uint8Array(bodiesBuffer, 0, descBytes), descPtr);
    if (hullPtr !== 0 && hullVertsBuffer !== undefined) {
      mem.set(new Uint8Array(hullVertsBuffer, 0, hullBytes), hullPtr);
    }
    const added = this._wasm.rb_body_add_batch(this._worldId, descPtr, bodyCount, hullPtr, hullFloats);
    if (added > 0) {
      const descView = new DataView(bodiesBuffer);
      for (let i = 0; i < bodyCount; i++) {
        const base = i * RB_BODY_DESC_BYTES;
        const slot = descView.getUint32(base, true);
        const mass = descView.getFloat32(base + 20, true);
        if (Number.isFinite(mass) && mass > 0) {
          this._bodyMasses.set(slot, mass);
        }
      }
    }
    return added;
  }

  removeBodies(slotsBuffer: ArrayBuffer, count: number): number {
    if (this._destroyed || count === 0) {
      return 0;
    }
    const slotBytes = count * 4;
    const slotPtr = this._ensureStaging(this._slotStaging, slotBytes);
    new Uint8Array(this._wasm.memory.buffer).set(new Uint8Array(slotsBuffer, 0, slotBytes), slotPtr);
    const removed = this._wasm.rb_body_remove_batch(this._worldId, slotPtr, count);
    const slots = new Uint32Array(slotsBuffer, 0, count);
    for (let i = 0; i < count; i++) {
      this._bodyMasses.delete(slots[i]!);
    }
    return removed;
  }

  applyImpulses(impulsesBuffer: ArrayBuffer, count: number): number {
    if (this._destroyed || count === 0) {
      return 0;
    }
    const bytes = count * RB_IMPULSE_IN_BYTES;
    const ptr = this._ensureStaging(this._impulseStaging, bytes);
    new Uint8Array(this._wasm.memory.buffer).set(new Uint8Array(impulsesBuffer, 0, bytes), ptr);
    return this._wasm.rb_apply_impulse_batch(this._worldId, ptr, count);
  }

  step(subSteps: number, onlyAwakeOrDirty: boolean): RigidBodyStepOutput {
    if (this._destroyed) {
      return {
        tick: 0,
        awakeCount: 0,
        bodyCount: 0,
        poseCount: 0,
        posesBuffer: new ArrayBuffer(0),
        impactCount: 0,
        impactsBuffer: new ArrayBuffer(0),
        activeFieldCount: 0,
        stepMs: 0,
      };
    }

    const startMs = performance.now();
    const clampedSteps = Math.max(0, Math.min(16, subSteps | 0));
    let awakeCount = 0;
    let bodyCount = this._wasm.rb_world_body_count(this._worldId);
    let impactCount = 0;
    let impactsBuffer: ArrayBuffer;

    if (this._fields.size === 0 || clampedSteps === 0 || bodyCount === 0) {
      awakeCount = this._wasm.rb_step_fixed(this._worldId, clampedSteps);
      this._simTimeSeconds += clampedSteps * this._fixedDt;
      bodyCount = this._wasm.rb_world_body_count(this._worldId);
      const impactCapBytes = this._maxImpacts * RB_IMPACT_OUT_BYTES;
      const impactPtr = this._ensureStaging(this._impactOutStaging, impactCapBytes);
      impactCount = this._wasm.rb_export_impacts(this._worldId, impactPtr, this._maxImpacts);
      impactsBuffer =
        impactCount > 0
          ? this._wasm.memory.buffer.slice(impactPtr, impactPtr + impactCount * RB_IMPACT_OUT_BYTES)
          : new ArrayBuffer(0);
    } else {
      // Evaluate active physics fields before every fixed substep so vortices/blasts remain stable
      // and can wake resting bodies without extra Worker round-trips.
      const impactCapBytes = this._maxImpacts * RB_IMPACT_OUT_BYTES;
      if (this._mergedImpactsBuf === undefined || this._mergedImpactsBuf.byteLength < impactCapBytes) {
        this._mergedImpactsBuf = new Uint8Array(new ArrayBuffer(impactCapBytes));
      }
      const mergedImpacts = this._mergedImpactsBuf;
      let mergedImpactCount = 0;
      const impactPtr = this._ensureStaging(this._impactOutStaging, impactCapBytes);

      for (let s = 0; s < clampedSteps; s++) {
        if (this._fields.size > 0 && bodyCount > 0) {
          this._applyActiveFieldsForSubstep(bodyCount);
        }
        awakeCount = this._wasm.rb_step_fixed(this._worldId, 1);
        this._simTimeSeconds += this._fixedDt;
        bodyCount = this._wasm.rb_world_body_count(this._worldId);

        const stepImpacts = this._wasm.rb_export_impacts(this._worldId, impactPtr, this._maxImpacts);
        if (stepImpacts > 0 && mergedImpactCount < this._maxImpacts) {
          const take = Math.min(stepImpacts, this._maxImpacts - mergedImpactCount);
          const src = new Uint8Array(this._wasm.memory.buffer, impactPtr, take * RB_IMPACT_OUT_BYTES);
          mergedImpacts.set(src, mergedImpactCount * RB_IMPACT_OUT_BYTES);
          mergedImpactCount += take;
        }

        // Advance durations and retire oneShot / expired fields.
        for (const [id, entry] of this._fields) {
          entry.elapsedSeconds += this._fixedDt;
          if (
            entry.desc.oneShot ||
            (entry.desc.durationSeconds > 0 && entry.elapsedSeconds >= entry.desc.durationSeconds)
          ) {
            this._fields.delete(id);
          }
        }
      }

      impactCount = mergedImpactCount;
      impactsBuffer =
        impactCount > 0
          ? mergedImpacts.buffer.slice(0, impactCount * RB_IMPACT_OUT_BYTES)
          : new ArrayBuffer(0);
    }

    const tick = this._wasm.rb_world_tick(this._worldId);
    let poseCount = 0;
    let posesBuffer: ArrayBuffer;
    if (bodyCount > 0) {
      const poseCapBytes = bodyCount * RB_POSE_OUT_BYTES;
      const posePtr = this._ensureStaging(this._poseOutStaging, poseCapBytes);
      poseCount = this._wasm.rb_export_poses(this._worldId, posePtr, bodyCount, onlyAwakeOrDirty ? 1 : 0);
      if (poseCount > 0) {
        const bytes = poseCount * RB_POSE_OUT_BYTES;
        posesBuffer = this._wasm.memory.buffer.slice(posePtr, posePtr + bytes);
      } else {
        posesBuffer = new ArrayBuffer(0);
      }
    } else {
      posesBuffer = new ArrayBuffer(0);
    }

    const stepMs = performance.now() - startMs;
    return {
      tick,
      awakeCount,
      bodyCount,
      poseCount,
      posesBuffer,
      impactCount,
      impactsBuffer,
      activeFieldCount: this._fields.size,
      stepMs,
    };
  }

  private _applyActiveFieldsForSubstep(bodyCount: number): void {
    const poseCapBytes = bodyCount * RB_POSE_OUT_BYTES;
    const posePtr = this._ensureStaging(this._poseOutStaging, poseCapBytes);
    // Export ALL bodies (including sleeping) so blasts/vortices can lift resting debris.
    const total = this._wasm.rb_export_poses(this._worldId, posePtr, bodyCount, 0);
    if (total === 0) {
      return;
    }

    const maxImpulseRecords = total * 2;
    const neededBytes = maxImpulseRecords * RB_IMPULSE_IN_BYTES;
    if (this._fieldImpulseCpuBuf.byteLength < neededBytes) {
      this._fieldImpulseCpuBuf = new ArrayBuffer(Math.max(neededBytes, 4096));
    }

    const poseView = new DataView(this._wasm.memory.buffer);
    const impView = new DataView(this._fieldImpulseCpuBuf);
    let impCount = 0;

    for (let i = 0; i < total; i++) {
      readRigidBodyPose(poseView, posePtr + i * RB_POSE_OUT_BYTES, this._tmpPose);
      const slot = unpackSlot(this._tmpPose.slotAndState);
      const mass = this._bodyMasses.get(slot) ?? 1.0;

      let forceLinX = 0;
      let forceLinY = 0;
      let forceLinZ = 0;
      let forceAngX = 0;
      let forceAngY = 0;
      let forceAngZ = 0;
      let hasForce = false;

      let blastLinX = 0;
      let blastLinY = 0;
      let blastLinZ = 0;
      let blastAngX = 0;
      let blastAngY = 0;
      let blastAngZ = 0;
      let hasBlast = false;

      for (const entry of this._fields.values()) {
        if (
          !evaluateFieldOnBody(
            entry.desc,
            slot,
            this._tmpPose.pos,
            mass,
            this._simTimeSeconds,
            this._tmpFieldLin,
            this._tmpFieldAng
          )
        ) {
          continue;
        }
        if (entry.desc.oneShot) {
          blastLinX += this._tmpFieldLin[0];
          blastLinY += this._tmpFieldLin[1];
          blastLinZ += this._tmpFieldLin[2];
          blastAngX += this._tmpFieldAng[0];
          blastAngY += this._tmpFieldAng[1];
          blastAngZ += this._tmpFieldAng[2];
          hasBlast = true;
        } else {
          forceLinX += this._tmpFieldLin[0];
          forceLinY += this._tmpFieldLin[1];
          forceLinZ += this._tmpFieldLin[2];
          forceAngX += this._tmpFieldAng[0];
          forceAngY += this._tmpFieldAng[1];
          forceAngZ += this._tmpFieldAng[2];
          hasForce = true;
        }
      }

      if (hasForce) {
        writeRigidBodyImpulse(impView, impCount * RB_IMPULSE_IN_BYTES, {
          slot,
          flags: RB_IMPULSE_WAKE_UP | RB_IMPULSE_IS_FORCE,
          linear: [forceLinX, forceLinY, forceLinZ],
          angular: [forceAngX, forceAngY, forceAngZ],
        });
        impCount++;
      }
      if (hasBlast) {
        writeRigidBodyImpulse(impView, impCount * RB_IMPULSE_IN_BYTES, {
          slot,
          flags: RB_IMPULSE_WAKE_UP,
          linear: [blastLinX, blastLinY, blastLinZ],
          angular: [blastAngX, blastAngY, blastAngZ],
        });
        impCount++;
      }
    }

    if (impCount > 0) {
      this.applyImpulses(this._fieldImpulseCpuBuf, impCount);
    }
  }

  reset(): boolean {
    if (this._destroyed) {
      return false;
    }
    this._bodyMasses.clear();
    this._fields.clear();
    this._simTimeSeconds = 0;
    return this._wasm.rb_world_reset(this._worldId) !== 0;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._bodyMasses.clear();
    this._fields.clear();
    this._freeStaging(this._descStaging);
    this._freeStaging(this._hullStaging);
    this._freeStaging(this._slotStaging);
    this._freeStaging(this._impulseStaging);
    this._freeStaging(this._staticVertStaging);
    this._freeStaging(this._staticIdxStaging);
    this._freeStaging(this._poseOutStaging);
    this._freeStaging(this._impactOutStaging);
    this._wasm.rb_world_destroy(this._worldId);
  }

  private _ensureStaging(slot: LinearStagingBuffer, minBytes: number): number {
    if (minBytes <= 0) {
      return slot.ptr;
    }
    if (slot.ptr !== 0 && slot.byteLen >= minBytes) {
      return slot.ptr;
    }
    const nextBytes = Math.max(minBytes, slot.byteLen * 2, 256);
    const nextPtr = this._wasm.rb_alloc(nextBytes, slot.align);
    if (nextPtr === 0) {
      throw new Error(
        `Rigid-body WASM linear-memory allocation failed (${nextBytes} bytes, align ${slot.align}).`
      );
    }
    if (slot.ptr !== 0) {
      this._wasm.rb_free(slot.ptr, slot.byteLen, slot.align);
    }
    slot.ptr = nextPtr;
    slot.byteLen = nextBytes;
    return nextPtr;
  }

  private _freeStaging(slot: LinearStagingBuffer): void {
    if (slot.ptr !== 0) {
      this._wasm.rb_free(slot.ptr, slot.byteLen, slot.align);
      slot.ptr = 0;
      slot.byteLen = 0;
    }
  }
}

/**
 * Coordinates one active rigid-body WASM session inside `ResourceWorkerRuntime`, queueing early
 * commands while `init` loads/compiles the WASM binary and emitting zero-copy step results.
 */
export class RigidBodySessionManager {
  private _sessionId = 0;
  private _world: RigidBodyWorld | undefined;
  private _initializingSessionId = 0;
  private readonly _queued: RigidBodyCommand[] = [];
  private _destroyed = false;

  constructor(private readonly _emit: (event: RigidBodyEvent) => void) {}

  handleCommand(command: RigidBodyCommand): void {
    if (this._destroyed) {
      return;
    }
    if (command.action === 'init') {
      this._disposeActiveWorld();
      this._queued.length = 0;
      this._sessionId = command.sessionId;
      this._initializingSessionId = command.sessionId;
      void this._initAsync(command);
      return;
    }
    if (command.action === 'destroy') {
      if (command.sessionId === this._sessionId || command.sessionId === this._initializingSessionId) {
        this._disposeActiveWorld();
        this._queued.length = 0;
        this._sessionId = 0;
        this._initializingSessionId = 0;
      }
      return;
    }
    if (command.sessionId !== this._sessionId) {
      return;
    }
    if (this._world === undefined) {
      if (this._initializingSessionId === command.sessionId) {
        this._queued.push(command);
      }
      return;
    }
    this._applyCommand(this._world, command);
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._disposeActiveWorld();
    this._queued.length = 0;
    this._sessionId = 0;
    this._initializingSessionId = 0;
  }

  private async _initAsync(command: Extract<RigidBodyCommand, { action: 'init' }>): Promise<void> {
    try {
      const loaded = await loadRigidBodyWasm({
        wasmUrl: command.wasmUrl,
        wasmBytes: command.wasmBytes,
      });
      if (this._destroyed || this._initializingSessionId !== command.sessionId) {
        return;
      }
      const world = new RigidBodyWorld(loaded.exports, {
        gravity: command.gravity,
        fixedDt: command.fixedDt,
        minImpulse: command.minImpulse,
        minClosingSpeed: command.minClosingSpeed,
      });
      this._world = world;
      this._initializingSessionId = 0;
      this._emit({
        type: 'rigidBodyEvent',
        event: 'ready',
        sessionId: command.sessionId,
        abiVersion: loaded.abiVersion,
        wasmBytesLength: loaded.byteLength,
      });
      const pending = this._queued.splice(0, this._queued.length);
      for (let i = 0; i < pending.length; i++) {
        if (this._destroyed || this._world !== world) {
          return;
        }
        this._applyCommand(world, pending[i]!);
      }
    } catch (error) {
      if (this._destroyed || this._initializingSessionId !== command.sessionId) {
        return;
      }
      this._initializingSessionId = 0;
      this._queued.length = 0;
      this._emit({
        type: 'rigidBodyEvent',
        event: 'error',
        sessionId: command.sessionId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private _applyCommand(world: RigidBodyWorld, command: RigidBodyCommand): void {
    try {
      switch (command.action) {
        case 'setGravity':
          world.setGravity(command.gravity);
          break;
        case 'setGround':
          world.setGround(command.normal, command.offset, command.restitution, command.friction);
          break;
        case 'addStaticTrimesh':
          world.addStaticTrimesh(
            command.staticKey,
            command.vertices,
            command.indices,
            command.restitution,
            command.friction
          );
          break;
        case 'removeStatic':
          world.removeStatic(command.staticKey);
          break;
        case 'addBodies':
          world.addBodies(
            command.bodiesBuffer,
            command.bodyCount,
            command.hullVertsBuffer,
            command.hullFloats
          );
          break;
        case 'removeBodies':
          world.removeBodies(command.slotsBuffer, command.count);
          break;
        case 'applyImpulses':
          world.applyImpulses(command.impulsesBuffer, command.count);
          break;
        case 'upsertField':
          world.upsertField(command.field);
          break;
        case 'removeField':
          world.removeField(command.fieldId);
          break;
        case 'clearFields':
          world.clearFields();
          break;
        case 'step': {
          const out = world.step(command.subSteps, command.onlyAwakeOrDirty);
          this._emit({
            type: 'rigidBodyEvent',
            event: 'stepResult',
            sessionId: command.sessionId,
            stepSeq: command.stepSeq,
            tick: out.tick,
            awakeCount: out.awakeCount,
            bodyCount: out.bodyCount,
            poseCount: out.poseCount,
            posesBuffer: out.posesBuffer,
            impactCount: out.impactCount,
            impactsBuffer: out.impactsBuffer,
            activeFieldCount: out.activeFieldCount,
            stepMs: out.stepMs,
          });
          break;
        }
        case 'reset':
          world.reset();
          break;
        default:
          break;
      }
    } catch (error) {
      this._emit({
        type: 'rigidBodyEvent',
        event: 'error',
        sessionId: command.sessionId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private _disposeActiveWorld(): void {
    if (this._world !== undefined) {
      this._world.destroy();
      this._world = undefined;
    }
  }
}
