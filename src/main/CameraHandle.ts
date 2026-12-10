import { readCameraMotion, readCameraProjection, readCameraView } from '../shared/protocol/CameraProtocol.js';
import type {
  CameraMotion,
  CameraProjection,
  CameraSnapshot,
  CameraView,
  Vector3Data,
} from '../shared/protocol/CameraProtocol.js';
import type { SceneWorkerClient } from './bridge/SceneWorkerClient.js';

/** Main-thread identity for one authoritative Worker Camera, with explicit asynchronous commands. */
export class CameraHandle {
  private readonly _bridge: SceneWorkerClient;
  /**
   * @internal
   * @param bridge Dedicated Viewer transport; this handle cannot move to another owner.
   */
  constructor(bridge: SceneWorkerClient) {
    this._bridge = bridge;
  }
  /**
   * @returns Most recent numerical mirror; no main-thread matrix calculation or implicit RPC.
   * @throws Error for closed/faulted ownership.
   */
  getSnapshot(): CameraSnapshot {
    this._bridge.requireLive();
    return this._bridge.snapshot.camera;
  }
  /**
   * @param view ECEF destination and geographic HPR or world direction/up.
   * @returns State after remote application, not a presented-frame acknowledgement.
   * @throws Error for invalid pose/owner.
   */
  async setView(view: CameraView): Promise<CameraSnapshot> {
    return (await this._bridge.request({ type: 'setCameraView', view: readCameraView(view) })).camera;
  }
  /**
   * @param projection Explicit native-frustum fields.
   * @returns State after remote preparation.
   * @throws Error without replacing a rejected projection.
   */
  async setProjection(projection: CameraProjection): Promise<CameraSnapshot> {
    return (
      await this._bridge.request({
        type: 'setCameraProjection',
        projection: readCameraProjection(projection),
      })
    ).camera;
  }
  /**
   * @param direction World displacement direction, preserving scale.
   * @param amount Metres along it.
   * @returns Worker state after the explicit translation.
   * @throws Invalid input/ownership or remote preparation failure.
   */
  move(direction: Vector3Data, amount: number): Promise<CameraSnapshot> {
    return this._sendMotion({ kind: 'move', direction, amount });
  }
  /**
   * @param amount Forward metres, default 100000.
   * @returns Applied Worker pose.
   * @throws Input/owner/preparation errors.
   */
  moveForward(amount = 100000): Promise<CameraSnapshot> {
    return this._sendMotion({ kind: 'forward', amount });
  }
  /**
   * @param amount Backward metres, default 100000.
   * @returns Applied Worker pose.
   * @throws Input/owner/preparation errors.
   */
  moveBackward(amount = 100000): Promise<CameraSnapshot> {
    return this._sendMotion({ kind: 'backward', amount });
  }
  /**
   * @param amount Upward metres, default 100000.
   * @returns Applied Worker pose.
   * @throws Input/owner/preparation errors.
   */
  moveUp(amount = 100000): Promise<CameraSnapshot> {
    return this._sendMotion({ kind: 'up', amount });
  }
  /**
   * @param amount Downward metres, default 100000.
   * @returns Applied Worker pose.
   * @throws Input/owner/preparation errors.
   */
  moveDown(amount = 100000): Promise<CameraSnapshot> {
    return this._sendMotion({ kind: 'down', amount });
  }
  /**
   * @param amount Rightward metres, default 100000.
   * @returns Applied Worker pose.
   * @throws Input/owner/preparation errors.
   */
  moveRight(amount = 100000): Promise<CameraSnapshot> {
    return this._sendMotion({ kind: 'right', amount });
  }
  /**
   * @param amount Leftward metres, default 100000.
   * @returns Applied Worker pose.
   * @throws Input/owner/preparation errors.
   */
  moveLeft(amount = 100000): Promise<CameraSnapshot> {
    return this._sendMotion({ kind: 'left', amount });
  }
  /**
   * @param amount View-direction metres, default 100000.
   * @returns Applied Worker pose; zoom changes position rather than FOV.
   * @throws Input/owner/preparation errors.
   */
  zoomIn(amount = 100000): Promise<CameraSnapshot> {
    return this._sendMotion({ kind: 'zoomIn', amount });
  }
  /**
   * @param amount Opposite-view-direction metres, default 100000.
   * @returns Applied Worker pose.
   * @throws Input/owner/preparation errors.
   */
  zoomOut(amount = 100000): Promise<CameraSnapshot> {
    return this._sendMotion({ kind: 'zoomOut', amount });
  }
  /**
   * @private All explicit motion commands share one API validation/transport boundary; this is never invoked by the render loop.
   */
  private async _sendMotion(motion: CameraMotion): Promise<CameraSnapshot> {
    return (await this._bridge.request({ type: 'moveCamera', motion: readCameraMotion(motion) })).camera;
  }
}
