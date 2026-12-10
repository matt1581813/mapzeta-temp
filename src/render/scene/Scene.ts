import type { SceneBackgroundColor, WorkerTaskScene } from '../../shared/protocol/FrameTaskProtocol.js';
import type { Clock, JulianDate } from '@cesium/core';
import { Ellipsoid, computeTemeToPseudoFixedMatrix } from '@cesium/core';
import type { Matrix3 } from '@cesium/core';
import type { SceneEarthOrientation } from './SceneEarthOrientation.js';
import type { ClockConfiguration, ClockState } from '../../shared/protocol/ClockProtocol.js';
import { SceneClock } from './SceneClock.js';
import { Camera } from './Camera.js';
import type { CameraSurfacePicker } from './Camera.js';
import { SceneGroundState } from './SceneGroundState.js';
import type { SceneGroundSurface } from './SceneGroundState.js';
import type { CameraConfiguration } from '../../shared/protocol/CameraProtocol.js';

/** Authoritative Scene state in the render Worker; grow this owner as each feature is migrated. */
export class Scene implements WorkerTaskScene {
  readonly backgroundColor: SceneBackgroundColor;
  frameNumber = 0;
  timestamp = 0;
  readonly clock: Clock;
  readonly camera: Camera;
  readonly ground: SceneGroundState;
  private readonly _clockOwner: SceneClock;
  private _earthOrientation: SceneEarthOrientation | undefined;

  /**
   * @param clearColor Admitted linear RGBA values, copied once into stable mutable Scene storage.
   */
  constructor(
    clearColor: readonly [number, number, number, number],
    clockConfiguration: ClockConfiguration = {},
    cameraConfiguration: CameraConfiguration = {},
    width = 1,
    height = 1,
    ellipsoid = Ellipsoid.WGS84
  ) {
    this.backgroundColor = { r: clearColor[0], g: clearColor[1], b: clearColor[2], a: clearColor[3] };
    this._clockOwner = new SceneClock(clockConfiguration);
    this.clock = this._clockOwner.native;
    this.camera = new Camera(width, height, cameraConfiguration, ellipsoid);
    this.ground = new SceneGroundState(this.camera);
  }

  /**
   * @param timestamp Actual Worker rAF time; system preparation updates state without allocating a snapshot.
   */
  prepareFrame(timestamp: number): void {
    this.timestamp = timestamp;
    this.camera.update();
    this.ground.update();
  }

  /**
   * @internal
   * @param surface Actual Scene surface or undefined on removal.
   * @returns No value; ray and height consumers change ownership together.
   */
  setSurface(surface: (CameraSurfacePicker & SceneGroundSurface) | undefined): void {
    this.camera.setSurfacePicker(surface);
    this.ground.setSurface(surface);
  }

  /**
   * @returns Native time for one admitted render or explicit manual clock operation.
   */
  advanceClock(): JulianDate {
    const time = this._clockOwner.tick();
    this._earthOrientation?.updateFrame(time);
    return time;
  }
  /**
   * @internal
   * @param owner Runtime-owned mathematical provider,or undefined before disposal.
   * @returns No value; no Scene-local duplicate dataset is created.
   */
  setEarthOrientation(owner: SceneEarthOrientation | undefined): void {
    this._earthOrientation = owner;
  }
  /** Stable Scene-local callback shared by natural bodies and their real lighting consumers.
   * @param time Admitted Scene TAI date.
   * @param result Existing CPU Matrix3 destination.
   * @returns Original ICRF transform when ready,or the explicitly labelled display approximation; no main RPC.
   * @internal
   */
  readonly computeCelestialRotation = (time: JulianDate, result: Matrix3): Matrix3 =>
    this._earthOrientation === undefined
      ? computeTemeToPseudoFixedMatrix(time, result)
      : this._earthOrientation.computeForFrame(time, result);

  /**
   * @param configuration External command fields, validated by the authoritative Clock owner.
   * @returns Nothing; the runtime captures its response once.
   */
  configureClock(configuration: ClockConfiguration): void {
    this._clockOwner.configure(configuration);
    this._earthOrientation?.updateFrame(this.clock.currentTime);
  }

  /**
   * @returns Independent time state only at an explicit or subscribed Scene snapshot boundary.
   */
  clockSnapshot(): ClockState {
    return this._clockOwner.snapshot();
  }
  /**
   * @internal Release Clock's own observation after the runtime stops native scheduling;no GPU or date algorithm is owned here.
   */
  destroy(): void {
    this._clockOwner.destroy();
  }
}
