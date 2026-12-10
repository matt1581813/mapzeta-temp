import { readGlobePatch } from '../shared/protocol/GlobeProtocol.js';
import type { GlobePatch, GlobeSnapshot } from '../shared/protocol/GlobeProtocol.js';
import type { SceneWorkerClient } from './bridge/SceneWorkerClient.js';

/** Main-side surface controls; actual quadtree geometry, selection and rendering belong to Scene Worker. */
export class GlobeHandle {
  private readonly _bridge: SceneWorkerClient;
  /**
   * @internal
   * @param bridge This Viewer's sole Scene transport.
   */
  constructor(bridge: SceneWorkerClient) {
    this._bridge = bridge;
  }
  /**
   * @returns Latest explicit surface state or undefined when no globe exists; never sends an RPC.
   * @throws Closed/faulted Viewer.
   */
  getSnapshot(): GlobeSnapshot | undefined {
    this._bridge.requireLive();
    return this._bridge.snapshot.globe;
  }
  /**
   * @param patch New visibility/opaque color.
   * @returns Applied surface mirror.
   * @throws Invalid input or missing/closed surface.
   */
  async configure(patch: GlobePatch): Promise<GlobeSnapshot> {
    const result = await this._bridge.request({ type: 'configureGlobe', patch: readGlobePatch(patch) });
    return result.globe!;
  }
  /**
   * @returns Completion after native surface retirement; other model/depth owners remain live.
   * @throws Channel failure.
   */
  async remove(): Promise<void> {
    await this._bridge.request({ type: 'removeGlobe' });
  }
}
