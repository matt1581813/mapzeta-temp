import type { SceneWorkerClient } from './bridge/SceneWorkerClient.js';
import { readCameraControllerPatch } from '../shared/protocol/CameraInputProtocol.js';
import type {
  CameraControllerConfiguration,
  CameraControllerPatch,
} from '../shared/protocol/CameraInputProtocol.js';

/** Main-thread configuration facade; input integration and all movement arithmetic stay with their native owners. */
export class CameraControllerHandle {
  /**
   * @internal
   * @param bridge Initialized Scene channel, with its admitted controller configuration.
   */
  constructor(private readonly bridge: SceneWorkerClient) {}
  /**
   * @returns Latest frozen initialization/configuration result; no implicit query or camera snapshot.
   * @throws Closed/faulted ownership.
   */
  getConfiguration(): CameraControllerConfiguration {
    this.bridge.requireLive();
    return this.bridge.cameraControllerConfiguration;
  }
  /**
   * @param configuration New controller fields.
   * @returns Applied Worker configuration.
   * @throws Invalid input/limits or closed/faulted ownership.
   */
  configure(configuration: CameraControllerPatch): Promise<CameraControllerConfiguration> {
    return this.bridge.configureCameraController(readCameraControllerPatch(configuration));
  }
}
