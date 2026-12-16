import {
  RB_BODY_DESC_BYTES,
  RB_IMPULSE_IN_BYTES,
  writeRigidBodyDesc,
  writeRigidBodyImpulse,
} from '../../../shared/protocol/RigidBodyProtocol.js';
import type {
  RbBodyDesc,
  RbImpulseIn,
  RbVec3,
  RigidBodyCommand,
  RigidBodyEvent,
} from '../../../shared/protocol/RigidBodyProtocol.js';
import type { NormalizedPhysicsFieldDesc } from '../../../shared/fields/FieldTypes.js';

/** Minimal ResourceClient direct-port surface required by RigidBodySimulationClient. */
export interface RigidBodyResourcePort {
  readonly active: boolean;
  setRigidBodyListener(listener: ((event: RigidBodyEvent) => void) | undefined): void;
  sendRigidBodyCommand(command: RigidBodyCommand): boolean;
}

export type RigidBodyStepResultEvent = Extract<RigidBodyEvent, { event: 'stepResult' }>;

export interface RigidBodyStartOptions {
  readonly gravity?: RbVec3 | undefined;
  readonly fixedDt?: number | undefined;
  readonly minImpulse?: number | undefined;
  readonly minClosingSpeed?: number | undefined;
  readonly wasmUrl?: string | undefined;
  readonly wasmBytes?: ArrayBuffer | undefined;
}

export type RigidBodyClientStatus = 'idle' | 'initializing' | 'ready' | 'failed' | 'destroyed';

let _nextSessionId = 1;

/**
 * Scene Worker bridge to the Resource Worker Rapier3D WASM rigid-body simulation.
 * Enforces lazy initialization (zero cost before the first fracture), single in-flight step
 * backpressure, session isolation across resets, and zero-copy ArrayBuffer transfers.
 */
export class RigidBodySimulationClient {
  private readonly _port: RigidBodyResourcePort | undefined;
  private readonly _supported: boolean;
  private _status: RigidBodyClientStatus = 'idle';
  private _sessionId = 0;
  private _stepSeq = 0;
  private _minAcceptedStepSeq = 0;
  private _stepInFlight = false;
  private _lastTick = 0;
  private _lastAwakeCount = 0;
  private _lastBodyCount = 0;
  private _lastStepMs = 0;
  private _totalImpacts = 0;
  private _activeFieldCount = 0;
  private _lastError: string | undefined;

  private _latestStepResult: RigidBodyStepResultEvent | undefined;
  private _onStepResult: ((result: RigidBodyStepResultEvent) => void) | undefined;
  private _onError: ((message: string) => void) | undefined;
  private _defaultOptions: RigidBodyStartOptions | undefined;

  constructor(port: Partial<RigidBodyResourcePort> | undefined, defaultOptions?: RigidBodyStartOptions) {
    this._defaultOptions = defaultOptions;
    if (
      port !== undefined &&
      typeof port.setRigidBodyListener === 'function' &&
      typeof port.sendRigidBodyCommand === 'function'
    ) {
      this._port = port as RigidBodyResourcePort;
      this._supported = true;
      this._port.setRigidBodyListener(this._handleEvent);
    } else {
      this._port = undefined;
      this._supported = false;
    }
  }

  /** Whether a real direct-port ResourceClient rigid-body backend is available and healthy. */
  get available(): boolean {
    return (
      this._supported &&
      this._port !== undefined &&
      this._port.active &&
      this._status !== 'failed' &&
      this._status !== 'destroyed'
    );
  }

  get status(): RigidBodyClientStatus {
    return this._status;
  }

  get sessionId(): number {
    return this._sessionId;
  }

  get canRequestStep(): boolean {
    return (
      this.available && (this._status === 'initializing' || this._status === 'ready') && !this._stepInFlight
    );
  }

  get stepInFlight(): boolean {
    return this._stepInFlight;
  }

  get lastTick(): number {
    return this._lastTick;
  }

  get lastAwakeCount(): number {
    return this._lastAwakeCount;
  }

  get lastBodyCount(): number {
    return this._lastBodyCount;
  }

  get lastStepMs(): number {
    return this._lastStepMs;
  }

  get totalImpacts(): number {
    return this._totalImpacts;
  }

  get activeFieldCount(): number {
    return this._activeFieldCount;
  }

  get lastError(): string | undefined {
    return this._lastError;
  }

  setCallbacks(callbacks: {
    readonly onStepResult?: ((result: RigidBodyStepResultEvent) => void) | undefined;
    readonly onError?: ((message: string) => void) | undefined;
  }): void {
    this._onStepResult = callbacks.onStepResult;
    this._onError = callbacks.onError;
  }

  /** Lazily initialize the Resource Worker WASM world on first demand. */
  ensureStarted(options?: RigidBodyStartOptions): boolean {
    if (!this.available || this._port === undefined) {
      return false;
    }
    if (this._status === 'initializing' || this._status === 'ready') {
      return true;
    }
    const merged = { ...this._defaultOptions, ...options };
    const sessionId = _nextSessionId++;
    this._sessionId = sessionId;
    this._status = 'initializing';
    this._stepSeq = 0;
    this._minAcceptedStepSeq = 0;
    this._stepInFlight = false;
    this._latestStepResult = undefined;

    const ok = this._port.sendRigidBodyCommand({
      type: 'rigidBodyCommand',
      action: 'init',
      sessionId,
      gravity: merged.gravity ?? [0, 0, -9.81],
      fixedDt: merged.fixedDt ?? 1 / 60,
      ...(merged.minImpulse === undefined ? {} : { minImpulse: merged.minImpulse }),
      ...(merged.minClosingSpeed === undefined ? {} : { minClosingSpeed: merged.minClosingSpeed }),
      ...(merged.wasmUrl === undefined ? {} : { wasmUrl: merged.wasmUrl }),
      ...(merged.wasmBytes === undefined ? {} : { wasmBytes: merged.wasmBytes }),
    });
    if (!ok) {
      this._status = 'failed';
      this._lastError = 'ResourceClient channel is inactive during rigid-body initialization.';
    }
    return ok;
  }

  setGravity(gravity: RbVec3): boolean {
    if (!this._isSessionOpen()) {
      return false;
    }
    return this._port!.sendRigidBodyCommand({
      type: 'rigidBodyCommand',
      action: 'setGravity',
      sessionId: this._sessionId,
      gravity,
    });
  }

  setGround(normal: RbVec3, offset: number, restitution = 0.28, friction = 0.65): boolean {
    if (!this._isSessionOpen()) {
      return false;
    }
    return this._port!.sendRigidBodyCommand({
      type: 'rigidBodyCommand',
      action: 'setGround',
      sessionId: this._sessionId,
      normal,
      offset,
      restitution,
      friction,
    });
  }

  addStaticTrimesh(
    staticKey: number,
    vertices: Float32Array<ArrayBuffer>,
    indices: Uint32Array<ArrayBuffer>,
    restitution = 0.28,
    friction = 0.65
  ): boolean {
    if (!this._isSessionOpen() || vertices.length === 0 || indices.length === 0) {
      return false;
    }
    return this._port!.sendRigidBodyCommand({
      type: 'rigidBodyCommand',
      action: 'addStaticTrimesh',
      sessionId: this._sessionId,
      staticKey,
      vertices,
      indices,
      restitution,
      friction,
    });
  }

  removeStatic(staticKey: number): boolean {
    if (!this._isSessionOpen()) {
      return false;
    }
    return this._port!.sendRigidBodyCommand({
      type: 'rigidBodyCommand',
      action: 'removeStatic',
      sessionId: this._sessionId,
      staticKey,
    });
  }

  addBodies(bodies: readonly RbBodyDesc[], hullVerts?: Float32Array<ArrayBuffer>): boolean {
    if (!this._isSessionOpen() || bodies.length === 0) {
      return false;
    }
    const bodiesBuffer = new ArrayBuffer(bodies.length * RB_BODY_DESC_BYTES);
    const view = new DataView(bodiesBuffer);
    for (let i = 0; i < bodies.length; i++) {
      writeRigidBodyDesc(view, i * RB_BODY_DESC_BYTES, bodies[i]!);
    }
    let hullVertsBuffer: ArrayBuffer | undefined;
    let hullFloats = 0;
    if (hullVerts !== undefined && hullVerts.length > 0) {
      hullFloats = hullVerts.length;
      if (hullVerts.byteOffset === 0 && hullVerts.byteLength === hullVerts.buffer.byteLength) {
        hullVertsBuffer = hullVerts.buffer;
      } else {
        hullVertsBuffer = hullVerts.buffer.slice(
          hullVerts.byteOffset,
          hullVerts.byteOffset + hullVerts.byteLength
        );
      }
    }
    return this._port!.sendRigidBodyCommand({
      type: 'rigidBodyCommand',
      action: 'addBodies',
      sessionId: this._sessionId,
      bodiesBuffer,
      bodyCount: bodies.length,
      ...(hullVertsBuffer === undefined ? {} : { hullVertsBuffer }),
      hullFloats,
    });
  }

  removeBodies(slots: readonly number[]): boolean {
    if (!this._isSessionOpen() || slots.length === 0) {
      return false;
    }
    const slotsBuffer = new ArrayBuffer(slots.length * 4);
    const u32 = new Uint32Array(slotsBuffer);
    for (let i = 0; i < slots.length; i++) {
      u32[i] = slots[i]! >>> 0;
    }
    return this._port!.sendRigidBodyCommand({
      type: 'rigidBodyCommand',
      action: 'removeBodies',
      sessionId: this._sessionId,
      slotsBuffer,
      count: slots.length,
    });
  }

  applyImpulses(impulses: readonly RbImpulseIn[]): boolean {
    if (!this._isSessionOpen() || impulses.length === 0) {
      return false;
    }
    const impulsesBuffer = new ArrayBuffer(impulses.length * RB_IMPULSE_IN_BYTES);
    const view = new DataView(impulsesBuffer);
    for (let i = 0; i < impulses.length; i++) {
      writeRigidBodyImpulse(view, i * RB_IMPULSE_IN_BYTES, impulses[i]!);
    }
    return this._port!.sendRigidBodyCommand({
      type: 'rigidBodyCommand',
      action: 'applyImpulses',
      sessionId: this._sessionId,
      impulsesBuffer,
      count: impulses.length,
    });
  }

  upsertField(field: NormalizedPhysicsFieldDesc): boolean {
    if (!this._isSessionOpen()) {
      return false;
    }
    const sent = this._port!.sendRigidBodyCommand({
      type: 'rigidBodyCommand',
      action: 'upsertField',
      sessionId: this._sessionId,
      field,
    });
    if (sent) {
      this._activeFieldCount = Math.max(1, this._activeFieldCount);
    }
    return sent;
  }

  removeField(fieldId: number): boolean {
    if (!this._isSessionOpen()) {
      return false;
    }
    return this._port!.sendRigidBodyCommand({
      type: 'rigidBodyCommand',
      action: 'removeField',
      sessionId: this._sessionId,
      fieldId,
    });
  }

  clearFields(): boolean {
    this._activeFieldCount = 0;
    if (!this._isSessionOpen()) {
      return false;
    }
    return this._port!.sendRigidBodyCommand({
      type: 'rigidBodyCommand',
      action: 'clearFields',
      sessionId: this._sessionId,
    });
  }

  /**
   * Dispatch one asynchronous fixed-step simulation batch if no step is currently in flight.
   * Returns true if a step command was sent to Resource Worker.
   */
  requestStep(subSteps: number, onlyAwakeOrDirty = true): boolean {
    if (!this.canRequestStep || subSteps <= 0) {
      return false;
    }
    const seq = ++this._stepSeq;
    this._stepInFlight = true;
    const sent = this._port!.sendRigidBodyCommand({
      type: 'rigidBodyCommand',
      action: 'step',
      sessionId: this._sessionId,
      stepSeq: seq,
      subSteps: Math.max(1, Math.min(16, subSteps | 0)),
      onlyAwakeOrDirty,
    });
    if (!sent) {
      this._stepInFlight = false;
    }
    return sent;
  }

  /** Consume and clear the newest arrived step result (if any) for the current frame. */
  takeLatestStepResult(): RigidBodyStepResultEvent | undefined {
    const res = this._latestStepResult;
    this._latestStepResult = undefined;
    return res;
  }

  /** Reset all bodies and terrain inside the live world while preserving the compiled WASM session. */
  reset(): void {
    this._latestStepResult = undefined;
    this._stepInFlight = false;
    this._minAcceptedStepSeq = this._stepSeq;
    this._lastTick = 0;
    this._lastAwakeCount = 0;
    this._lastBodyCount = 0;
    this._lastStepMs = 0;
    this._totalImpacts = 0;
    this._activeFieldCount = 0;
    if (this._isSessionOpen()) {
      this._port!.sendRigidBodyCommand({
        type: 'rigidBodyCommand',
        action: 'reset',
        sessionId: this._sessionId,
      });
    }
  }

  destroy(): void {
    if (this._status === 'destroyed') {
      return;
    }
    const prevSession = this._sessionId;
    this._status = 'destroyed';
    this._sessionId = 0;
    this._stepInFlight = false;
    this._latestStepResult = undefined;
    this._onStepResult = undefined;
    this._onError = undefined;
    if (this._port !== undefined) {
      if (prevSession !== 0 && this._port.active) {
        this._port.sendRigidBodyCommand({
          type: 'rigidBodyCommand',
          action: 'destroy',
          sessionId: prevSession,
        });
      }
      this._port.setRigidBodyListener(undefined);
    }
  }

  private _isSessionOpen(): boolean {
    return (
      this.available &&
      this._port !== undefined &&
      this._sessionId !== 0 &&
      (this._status === 'initializing' || this._status === 'ready')
    );
  }

  private readonly _handleEvent = (event: RigidBodyEvent): void => {
    if (this._status === 'destroyed' || event.sessionId !== this._sessionId) {
      return;
    }
    if (event.event === 'ready') {
      if (this._status === 'initializing') {
        this._status = 'ready';
      }
      return;
    }
    if (event.event === 'error') {
      this._status = 'failed';
      this._stepInFlight = false;
      this._lastError = event.message;
      this._onError?.(event.message);
      return;
    }
    if (event.event === 'stepResult') {
      if (event.stepSeq >= this._stepSeq) {
        this._stepInFlight = false;
      }
      if (event.stepSeq <= this._minAcceptedStepSeq) {
        return;
      }
      this._lastTick = event.tick;
      this._lastAwakeCount = event.awakeCount;
      this._lastBodyCount = event.bodyCount;
      this._lastStepMs = event.stepMs;
      this._totalImpacts += event.impactCount;
      if (event.activeFieldCount !== undefined) {
        this._activeFieldCount = event.activeFieldCount;
      }
      this._latestStepResult = event;
      this._onStepResult?.(event);
    }
  };
}
