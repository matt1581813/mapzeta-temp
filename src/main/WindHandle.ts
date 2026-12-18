import type { SceneWorkerClient } from './bridge/SceneWorkerClient.js';
import {
  normalizeWindFieldConfiguration,
  type NormalizedWindFieldConfiguration,
  type SceneWindRuntimeSnapshot,
  type WindFieldConfiguration,
} from '../shared/wind/WindFieldProtocol.js';

/**
 * Main-thread public controller for MapZeta's authoritative `SceneWindHub` channel.
 *
 * All CFD simulation, `@group(1)` GPU binding, 2D diagnostic slices, and 3D streamlines remain
 * strictly inside Scene Worker; this handle only validates configuration patches at the main boundary
 * and provides explicit on-demand telemetry inspection (zero per-frame IPC).
 */
export class WindHandle extends EventTarget {
  private readonly _bridge: SceneWorkerClient;
  private _lastConfig: NormalizedWindFieldConfiguration = normalizeWindFieldConfiguration({});
  private _lastSnapshot: SceneWindRuntimeSnapshot | undefined;

  constructor(bridge: SceneWorkerClient) {
    super();
    this._bridge = bridge;
  }

  /** Most recent authoritative SceneWindHub runtime snapshot returned by `configure()` or `inspect()`. */
  getSnapshot(): SceneWindRuntimeSnapshot | undefined {
    this._bridge.requireLive();
    return this._lastSnapshot;
  }

  /** Latest normalized wind configuration requested through this handle. */
  get configuration(): NormalizedWindFieldConfiguration {
    return this._lastConfig;
  }

  /**
   * Apply a full or partial `WindFieldConfiguration` patch to Scene Worker's `SceneWindHub`.
   * Unspecified top-level fields inherit the previous configuration unless replaced.
   */
  async configure(patch: WindFieldConfiguration): Promise<SceneWindRuntimeSnapshot> {
    this._bridge.requireLive();
    const merged = normalizeWindFieldConfiguration(patch, this._lastConfig);
    this._lastConfig = merged;
    const snap = await this._bridge.configureWind(merged);
    this._lastSnapshot = snap;
    this._lastConfig = snap.configuration;
    this.dispatchEvent(new CustomEvent<SceneWindRuntimeSnapshot>('change', { detail: snap }));
    return snap;
  }

  /** Explicitly inspect live solver readiness, sleep state, time-slice index, and dispatch count. */
  async inspect(): Promise<SceneWindRuntimeSnapshot> {
    this._bridge.requireLive();
    const snap = await this._bridge.inspectWind();
    this._lastSnapshot = snap;
    this._lastConfig = snap.configuration;
    return snap;
  }

  /** Force all 3D wind streamlines to re-seed cleanly without cross-domain streak artifacts. */
  async resetStreamlines(): Promise<void> {
    this._bridge.requireLive();
    await this._bridge.resetWindStreamlines();
  }

  /** @internal Clear local caches on Scene teardown. */
  destroy(): void {
    this._lastSnapshot = undefined;
  }
}
