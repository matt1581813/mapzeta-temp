import { readPhysicsFieldDesc } from '../fields/FieldTypes.js';
import type { NormalizedPhysicsFieldDesc } from '../fields/FieldTypes.js';

/**
 * Rigid-body ABI v1.
 *
 * All byte offsets are relative to the supplied DataView.
 * Positions use local ENU meters. Quaternion order is xyzw.
 * Hull offsets and counts are measured in vertices.
 *
 * The caller owns WASM memory and all result storage. Refresh the DataView
 * after a WebAssembly.Memory growth that replaces its ArrayBuffer.
 */
export const RIGID_BODY_ABI_VERSION = 1;

export const RB_BODY_DESC_BYTES = 112;
export const RB_BODY_DESC_ALIGN = 16;
export const RB_POSE_OUT_BYTES = 32;
export const RB_POSE_OUT_ALIGN = 4;
export const RB_IMPACT_OUT_BYTES = 32;
export const RB_IMPACT_OUT_ALIGN = 4;
export const RB_IMPULSE_IN_BYTES = 32;
export const RB_IMPULSE_IN_ALIGN = 4;

export const RB_SLOT_MASK = 0x00ffffff;
export const RB_STATIC_SLOT = 0xffffffff;

export const RB_BODY_DYNAMIC = 1;
export const RB_BODY_CCD = 2;
export const RB_BODY_START_SLEEPING = 4;

export const RB_SHAPE_BOX = 0;
export const RB_SHAPE_CONVEX_HULL = 1;

export const RB_STATE_AWAKE = 1;
export const RB_STATE_SLEEPING = 2;
export const RB_STATE_DIRTY = 4;

export const RB_IMPACT_B_IS_STATIC = 1;
export const RB_IMPACT_HAS_VALID_POINT = 2;

export const RB_IMPULSE_WAKE_UP = 1;
export const RB_IMPULSE_IS_FORCE = 2;

export type RbVec3 = readonly [number, number, number];
export type RbQuat = readonly [number, number, number, number];

export type RbMutableVec3 = [number, number, number];
export type RbMutableQuat = [number, number, number, number];

export interface RbBodyDesc {
  readonly slot: number;
  readonly flags: number;
  readonly shapeKind: 0 | 1;
  readonly hullVertOffset: number;
  readonly hullVertCount: number;
  readonly mass: number;
  readonly restitution: number;
  readonly friction: number;
  readonly pos: RbVec3;
  readonly linearDamping: number;
  readonly quat: RbQuat;
  readonly linVel: RbVec3;
  readonly angularDamping: number;
  readonly angVel: RbVec3;
  /** Upper 16 bits contain memberships, lower 16 bits contain the filter. */
  readonly collisionGroups: number;
  readonly halfExtents: RbVec3;
}

export interface RbPoseOut {
  readonly pos: RbMutableVec3;
  slotAndState: number;
  readonly quat: RbMutableQuat;
}

export interface RbImpactOut {
  slotA: number;
  slotB: number;
  impulse: number;
  closingSpeed: number;
  readonly point: RbMutableVec3;
  flags: number;
}

export interface RbImpulseIn {
  readonly slot: number;
  readonly flags: number;
  readonly linear: RbVec3;
  readonly angular: RbVec3;
}

/** Pack the low 24 slot bits and eight activation-state bits as an unsigned word. */
export function packSlotAndState(slot: number, stateBits: number): number {
  return ((slot & RB_SLOT_MASK) | ((stateBits & 0xff) << 24)) >>> 0;
}

export function unpackSlot(slotAndState: number): number {
  return slotAndState & RB_SLOT_MASK;
}

export function unpackStateBits(slotAndState: number): number {
  return slotAndState >>> 24;
}

function writeVec3(view: DataView, offset: number, value: RbVec3): void {
  view.setFloat32(offset, value[0], true);
  view.setFloat32(offset + 4, value[1], true);
  view.setFloat32(offset + 8, value[2], true);
}

function readVec3(view: DataView, offset: number, result: RbMutableVec3): void {
  result[0] = view.getFloat32(offset, true);
  result[1] = view.getFloat32(offset + 4, true);
  result[2] = view.getFloat32(offset + 8, true);
}

/**
 * Write one complete 112-byte descriptor, including the reserved zero word.
 * The caller supplies an admitted descriptor and a 16-byte-aligned ABI address.
 */
export function writeRigidBodyDesc(view: DataView, byteOffset: number, body: RbBodyDesc): void {
  view.setUint32(byteOffset, body.slot, true);
  view.setUint32(byteOffset + 4, body.flags, true);
  view.setUint32(byteOffset + 8, body.shapeKind, true);
  view.setUint32(byteOffset + 12, body.hullVertOffset, true);
  view.setUint32(byteOffset + 16, body.hullVertCount, true);

  view.setFloat32(byteOffset + 20, body.mass, true);
  view.setFloat32(byteOffset + 24, body.restitution, true);
  view.setFloat32(byteOffset + 28, body.friction, true);

  writeVec3(view, byteOffset + 32, body.pos);
  view.setFloat32(byteOffset + 44, body.linearDamping, true);

  view.setFloat32(byteOffset + 48, body.quat[0], true);
  view.setFloat32(byteOffset + 52, body.quat[1], true);
  view.setFloat32(byteOffset + 56, body.quat[2], true);
  view.setFloat32(byteOffset + 60, body.quat[3], true);

  writeVec3(view, byteOffset + 64, body.linVel);
  view.setFloat32(byteOffset + 76, body.angularDamping, true);

  writeVec3(view, byteOffset + 80, body.angVel);
  view.setUint32(byteOffset + 92, body.collisionGroups, true);

  writeVec3(view, byteOffset + 96, body.halfExtents);
  view.setUint32(byteOffset + 108, 0, true);
}

/** Read one pose into reusable caller-owned storage. */
export function readRigidBodyPose(view: DataView, byteOffset: number, result: RbPoseOut): RbPoseOut {
  readVec3(view, byteOffset, result.pos);
  result.slotAndState = view.getUint32(byteOffset + 12, true);

  result.quat[0] = view.getFloat32(byteOffset + 16, true);
  result.quat[1] = view.getFloat32(byteOffset + 20, true);
  result.quat[2] = view.getFloat32(byteOffset + 24, true);
  result.quat[3] = view.getFloat32(byteOffset + 28, true);

  return result;
}

/** Read one impact. The flags determine whether point contains a valid contact. */
export function readRigidBodyImpact(view: DataView, byteOffset: number, result: RbImpactOut): RbImpactOut {
  result.slotA = view.getUint32(byteOffset, true);
  result.slotB = view.getUint32(byteOffset + 4, true);
  result.impulse = view.getFloat32(byteOffset + 8, true);
  result.closingSpeed = view.getFloat32(byteOffset + 12, true);

  readVec3(view, byteOffset + 16, result.point);
  result.flags = view.getUint32(byteOffset + 28, true);

  return result;
}

/** Write one 32-byte linear and angular impulse or fixed-step force input. */
export function writeRigidBodyImpulse(view: DataView, byteOffset: number, impulse: RbImpulseIn): void {
  view.setUint32(byteOffset, impulse.slot, true);
  view.setUint32(byteOffset + 4, impulse.flags, true);
  writeVec3(view, byteOffset + 8, impulse.linear);
  writeVec3(view, byteOffset + 20, impulse.angular);
}

/**
 * Direct-port rigid-body simulation commands transferred from Scene Worker to Resource Worker.
 * Commands bypass asset download/publication queues so fixed-step simulation runs with low latency.
 */
export type RigidBodyCommand =
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'init';
      readonly sessionId: number;
      readonly gravity: RbVec3;
      readonly fixedDt: number;
      readonly minImpulse?: number | undefined;
      readonly minClosingSpeed?: number | undefined;
      readonly wasmUrl?: string | undefined;
      readonly wasmBytes?: ArrayBuffer | undefined;
    }
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'setGravity';
      readonly sessionId: number;
      readonly gravity: RbVec3;
    }
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'setGround';
      readonly sessionId: number;
      readonly normal: RbVec3;
      readonly offset: number;
      readonly restitution: number;
      readonly friction: number;
    }
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'addStaticTrimesh';
      readonly sessionId: number;
      readonly staticKey: number;
      readonly vertices: Float32Array<ArrayBuffer>;
      readonly indices: Uint32Array<ArrayBuffer>;
      readonly restitution: number;
      readonly friction: number;
    }
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'removeStatic';
      readonly sessionId: number;
      readonly staticKey: number;
    }
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'addBodies';
      readonly sessionId: number;
      readonly bodiesBuffer: ArrayBuffer;
      readonly bodyCount: number;
      readonly hullVertsBuffer?: ArrayBuffer | undefined;
      readonly hullFloats: number;
    }
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'removeBodies';
      readonly sessionId: number;
      readonly slotsBuffer: ArrayBuffer;
      readonly count: number;
    }
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'applyImpulses';
      readonly sessionId: number;
      readonly impulsesBuffer: ArrayBuffer;
      readonly count: number;
    }
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'upsertField';
      readonly sessionId: number;
      readonly field: NormalizedPhysicsFieldDesc;
    }
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'removeField';
      readonly sessionId: number;
      readonly fieldId: number;
    }
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'clearFields';
      readonly sessionId: number;
    }
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'step';
      readonly sessionId: number;
      readonly stepSeq: number;
      readonly subSteps: number;
      readonly onlyAwakeOrDirty: boolean;
    }
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'reset';
      readonly sessionId: number;
    }
  | {
      readonly type: 'rigidBodyCommand';
      readonly action: 'destroy';
      readonly sessionId: number;
    };

/**
 * Direct-port rigid-body simulation events transferred back from Resource Worker to Scene Worker.
 */
export type RigidBodyEvent =
  | {
      readonly type: 'rigidBodyEvent';
      readonly event: 'ready';
      readonly sessionId: number;
      readonly abiVersion: number;
      readonly wasmBytesLength: number;
    }
  | {
      readonly type: 'rigidBodyEvent';
      readonly event: 'stepResult';
      readonly sessionId: number;
      readonly stepSeq: number;
      readonly tick: number;
      readonly awakeCount: number;
      readonly bodyCount: number;
      readonly poseCount: number;
      readonly posesBuffer: ArrayBuffer;
      readonly impactCount: number;
      readonly impactsBuffer: ArrayBuffer;
      readonly activeFieldCount?: number | undefined;
      readonly stepMs: number;
    }
  | {
      readonly type: 'rigidBodyEvent';
      readonly event: 'error';
      readonly sessionId: number;
      readonly message: string;
    };

function _readPositiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return value;
}

function _readNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer.`);
  }
  return value;
}

function _readFinite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number.`);
  }
  return value;
}

function _readVec3Tuple(value: unknown, label: string): RbVec3 {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`${label} must be a 3-element numeric tuple.`);
  }
  return [
    _readFinite(value[0], `${label}[0]`),
    _readFinite(value[1], `${label}[1]`),
    _readFinite(value[2], `${label}[2]`),
  ];
}

/** Validate a direct-port RigidBodyCommand at the Resource Worker receiving boundary. */
export function readRigidBodyCommand(value: unknown): RigidBodyCommand {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('Invalid rigidBodyCommand message.');
  }
  const raw = value as Record<string, unknown>;
  if (raw.type !== 'rigidBodyCommand' || typeof raw.action !== 'string') {
    throw new TypeError('Malformed rigidBodyCommand envelope.');
  }
  const sessionId = _readPositiveInt(raw.sessionId, 'sessionId');

  switch (raw.action) {
    case 'init': {
      const gravity = _readVec3Tuple(raw.gravity, 'gravity');
      const fixedDt = _readFinite(raw.fixedDt, 'fixedDt');
      if (fixedDt <= 0) {
        throw new RangeError('fixedDt must be positive.');
      }
      const minImpulse = raw.minImpulse === undefined ? undefined : _readFinite(raw.minImpulse, 'minImpulse');
      const minClosingSpeed =
        raw.minClosingSpeed === undefined ? undefined : _readFinite(raw.minClosingSpeed, 'minClosingSpeed');
      if (raw.wasmUrl !== undefined && typeof raw.wasmUrl !== 'string') {
        throw new TypeError('wasmUrl must be a string.');
      }
      if (raw.wasmBytes !== undefined && !(raw.wasmBytes instanceof ArrayBuffer)) {
        throw new TypeError('wasmBytes must be an ArrayBuffer.');
      }
      return {
        type: 'rigidBodyCommand',
        action: 'init',
        sessionId,
        gravity,
        fixedDt,
        ...(minImpulse === undefined ? {} : { minImpulse }),
        ...(minClosingSpeed === undefined ? {} : { minClosingSpeed }),
        ...(raw.wasmUrl === undefined ? {} : { wasmUrl: raw.wasmUrl }),
        ...(raw.wasmBytes === undefined ? {} : { wasmBytes: raw.wasmBytes }),
      };
    }
    case 'setGravity':
      return {
        type: 'rigidBodyCommand',
        action: 'setGravity',
        sessionId,
        gravity: _readVec3Tuple(raw.gravity, 'gravity'),
      };
    case 'setGround':
      return {
        type: 'rigidBodyCommand',
        action: 'setGround',
        sessionId,
        normal: _readVec3Tuple(raw.normal, 'normal'),
        offset: _readFinite(raw.offset, 'offset'),
        restitution: _readFinite(raw.restitution, 'restitution'),
        friction: _readFinite(raw.friction, 'friction'),
      };
    case 'addStaticTrimesh': {
      const staticKey = _readNonNegativeInt(raw.staticKey, 'staticKey');
      if (
        !(raw.vertices instanceof Float32Array && raw.vertices.buffer instanceof ArrayBuffer) ||
        raw.vertices.length % 3 !== 0
      ) {
        throw new TypeError('addStaticTrimesh vertices must be a Float32Array with length multiple of 3.');
      }
      if (
        !(raw.indices instanceof Uint32Array && raw.indices.buffer instanceof ArrayBuffer) ||
        raw.indices.length % 3 !== 0
      ) {
        throw new TypeError('addStaticTrimesh indices must be a Uint32Array with length multiple of 3.');
      }
      return {
        type: 'rigidBodyCommand',
        action: 'addStaticTrimesh',
        sessionId,
        staticKey,
        vertices: raw.vertices as Float32Array<ArrayBuffer>,
        indices: raw.indices as Uint32Array<ArrayBuffer>,
        restitution: _readFinite(raw.restitution, 'restitution'),
        friction: _readFinite(raw.friction, 'friction'),
      };
    }
    case 'removeStatic':
      return {
        type: 'rigidBodyCommand',
        action: 'removeStatic',
        sessionId,
        staticKey: _readNonNegativeInt(raw.staticKey, 'staticKey'),
      };
    case 'addBodies': {
      const bodyCount = _readNonNegativeInt(raw.bodyCount, 'bodyCount');
      const hullFloats = _readNonNegativeInt(raw.hullFloats, 'hullFloats');
      if (!(raw.bodiesBuffer instanceof ArrayBuffer)) {
        throw new TypeError('addBodies bodiesBuffer must be an ArrayBuffer.');
      }
      if (raw.bodiesBuffer.byteLength < bodyCount * RB_BODY_DESC_BYTES) {
        throw new RangeError('addBodies bodiesBuffer is smaller than bodyCount * RB_BODY_DESC_BYTES.');
      }
      if (hullFloats % 3 !== 0) {
        throw new RangeError('addBodies hullFloats must be a multiple of 3.');
      }
      if (hullFloats > 0) {
        if (
          !(raw.hullVertsBuffer instanceof ArrayBuffer) ||
          raw.hullVertsBuffer.byteLength < hullFloats * 4
        ) {
          throw new TypeError('addBodies hullVertsBuffer is missing or too small for hullFloats.');
        }
      }
      return {
        type: 'rigidBodyCommand',
        action: 'addBodies',
        sessionId,
        bodiesBuffer: raw.bodiesBuffer,
        bodyCount,
        ...(raw.hullVertsBuffer instanceof ArrayBuffer ? { hullVertsBuffer: raw.hullVertsBuffer } : {}),
        hullFloats,
      };
    }
    case 'removeBodies': {
      const count = _readNonNegativeInt(raw.count, 'count');
      if (!(raw.slotsBuffer instanceof ArrayBuffer) || raw.slotsBuffer.byteLength < count * 4) {
        throw new TypeError('removeBodies slotsBuffer is missing or smaller than count * 4.');
      }
      return {
        type: 'rigidBodyCommand',
        action: 'removeBodies',
        sessionId,
        slotsBuffer: raw.slotsBuffer,
        count,
      };
    }
    case 'applyImpulses': {
      const count = _readNonNegativeInt(raw.count, 'count');
      if (
        !(raw.impulsesBuffer instanceof ArrayBuffer) ||
        raw.impulsesBuffer.byteLength < count * RB_IMPULSE_IN_BYTES
      ) {
        throw new TypeError('applyImpulses impulsesBuffer is missing or smaller than count * 32.');
      }
      return {
        type: 'rigidBodyCommand',
        action: 'applyImpulses',
        sessionId,
        impulsesBuffer: raw.impulsesBuffer,
        count,
      };
    }
    case 'upsertField':
      return {
        type: 'rigidBodyCommand',
        action: 'upsertField',
        sessionId,
        field: readPhysicsFieldDesc(raw.field),
      };
    case 'removeField':
      return {
        type: 'rigidBodyCommand',
        action: 'removeField',
        sessionId,
        fieldId: _readPositiveInt(raw.fieldId, 'fieldId'),
      };
    case 'clearFields':
      return { type: 'rigidBodyCommand', action: 'clearFields', sessionId };
    case 'step': {
      const stepSeq = _readPositiveInt(raw.stepSeq, 'stepSeq');
      const subSteps = _readNonNegativeInt(raw.subSteps, 'subSteps');
      if (typeof raw.onlyAwakeOrDirty !== 'boolean') {
        throw new TypeError('step onlyAwakeOrDirty must be a boolean.');
      }
      return {
        type: 'rigidBodyCommand',
        action: 'step',
        sessionId,
        stepSeq,
        subSteps,
        onlyAwakeOrDirty: raw.onlyAwakeOrDirty,
      };
    }
    case 'reset':
      return { type: 'rigidBodyCommand', action: 'reset', sessionId };
    case 'destroy':
      return { type: 'rigidBodyCommand', action: 'destroy', sessionId };
    default:
      throw new TypeError(`Unsupported rigidBodyCommand action: ${raw.action}.`);
  }
}

/** Validate a direct-port RigidBodyEvent at the Scene Worker receiving boundary. */
export function readRigidBodyEvent(value: unknown): RigidBodyEvent {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('Invalid rigidBodyEvent message.');
  }
  const raw = value as Record<string, unknown>;
  if (raw.type !== 'rigidBodyEvent' || typeof raw.event !== 'string') {
    throw new TypeError('Malformed rigidBodyEvent envelope.');
  }
  const sessionId = _readPositiveInt(raw.sessionId, 'sessionId');

  switch (raw.event) {
    case 'ready':
      return {
        type: 'rigidBodyEvent',
        event: 'ready',
        sessionId,
        abiVersion: _readPositiveInt(raw.abiVersion, 'abiVersion'),
        wasmBytesLength: _readNonNegativeInt(raw.wasmBytesLength, 'wasmBytesLength'),
      };
    case 'stepResult': {
      const stepSeq = _readPositiveInt(raw.stepSeq, 'stepSeq');
      const tick = _readNonNegativeInt(raw.tick, 'tick');
      const awakeCount = _readNonNegativeInt(raw.awakeCount, 'awakeCount');
      const bodyCount = _readNonNegativeInt(raw.bodyCount, 'bodyCount');
      const poseCount = _readNonNegativeInt(raw.poseCount, 'poseCount');
      const impactCount = _readNonNegativeInt(raw.impactCount, 'impactCount');
      const stepMs = _readFinite(raw.stepMs, 'stepMs');
      if (
        !(raw.posesBuffer instanceof ArrayBuffer) ||
        raw.posesBuffer.byteLength < poseCount * RB_POSE_OUT_BYTES
      ) {
        throw new TypeError('stepResult posesBuffer is missing or smaller than poseCount * 32.');
      }
      if (
        !(raw.impactsBuffer instanceof ArrayBuffer) ||
        raw.impactsBuffer.byteLength < impactCount * RB_IMPACT_OUT_BYTES
      ) {
        throw new TypeError('stepResult impactsBuffer is missing or smaller than impactCount * 32.');
      }
      const activeFieldCount =
        raw.activeFieldCount === undefined
          ? undefined
          : _readNonNegativeInt(raw.activeFieldCount, 'activeFieldCount');
      return {
        type: 'rigidBodyEvent',
        event: 'stepResult',
        sessionId,
        stepSeq,
        tick,
        awakeCount,
        bodyCount,
        poseCount,
        posesBuffer: raw.posesBuffer,
        impactCount,
        impactsBuffer: raw.impactsBuffer,
        ...(activeFieldCount === undefined ? {} : { activeFieldCount }),
        stepMs,
      };
    }
    case 'error':
      if (typeof raw.message !== 'string') {
        throw new TypeError('rigidBodyEvent error message must be a string.');
      }
      return {
        type: 'rigidBodyEvent',
        event: 'error',
        sessionId,
        message: raw.message,
      };
    default:
      throw new TypeError(`Unsupported rigidBodyEvent kind: ${raw.event}.`);
  }
}

/** Collect unique ArrayBuffers owned by a RigidBodyCommand for zero-copy MessagePort transfer. */
export function collectRigidBodyCommandTransferables(command: RigidBodyCommand): ArrayBuffer[] {
  const unique = new Set<ArrayBuffer>();
  if (command.action === 'init' && command.wasmBytes !== undefined) {
    unique.add(command.wasmBytes);
  } else if (command.action === 'addStaticTrimesh') {
    unique.add(command.vertices.buffer);
    unique.add(command.indices.buffer);
  } else if (command.action === 'addBodies') {
    unique.add(command.bodiesBuffer);
    if (command.hullVertsBuffer !== undefined) {
      unique.add(command.hullVertsBuffer);
    }
  } else if (command.action === 'removeBodies') {
    unique.add(command.slotsBuffer);
  } else if (command.action === 'applyImpulses') {
    unique.add(command.impulsesBuffer);
  }
  return [...unique];
}

/** Collect unique ArrayBuffers owned by a RigidBodyEvent for zero-copy MessagePort transfer. */
export function collectRigidBodyEventTransferables(event: RigidBodyEvent): ArrayBuffer[] {
  if (event.event !== 'stepResult') {
    return [];
  }
  const unique = new Set<ArrayBuffer>([event.posesBuffer, event.impactsBuffer]);
  return [...unique];
}
