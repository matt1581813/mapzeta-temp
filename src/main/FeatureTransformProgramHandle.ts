import {
  packFeatureTransformUniforms,
  readFeatureBoundsPolicy,
  readOriginEcef,
  type FeatureBoundsPolicy,
  type FeatureTransformProgramMode,
  type FeatureTransformProgramRuntimeSnapshot,
  type FeatureTransformUniformValue,
  type NormalizedFeatureBoundsPolicy,
  type NormalizedFeatureUniformLayout,
} from '../shared/protocol/FeatureTransformProgramProtocol.js';
import type { SceneWorkerClient } from './bridge/SceneWorkerClient.js';

/**
 * Main-thread handle for a compiled stateless or stateful GPU FeatureTransformProgram running inside Scene Worker.
 * Packs uniform updates into std140 bytes locally and transmits only lightweight typed patches over RPC.
 */
export class FeatureTransformProgramHandle {
  readonly id: number;
  readonly label: string;
  readonly mode: FeatureTransformProgramMode;
  private readonly _bridge: SceneWorkerClient;
  private readonly _uniformLayout: NormalizedFeatureUniformLayout;
  private _uniformBytes: Uint8Array;
  private _originEcef: readonly [number, number, number] | undefined;
  private _boundsPolicy: NormalizedFeatureBoundsPolicy;
  private _enabled: boolean;
  private _paused: boolean;
  private _destroyed = false;
  private readonly _onDestroy: (id: number) => void;

  /**
   * @internal
   */
  constructor(
    bridge: SceneWorkerClient,
    id: number,
    label: string,
    mode: FeatureTransformProgramMode,
    uniformLayout: NormalizedFeatureUniformLayout,
    initialUniformBytes: Uint8Array,
    originEcef: readonly [number, number, number] | undefined,
    boundsPolicy: NormalizedFeatureBoundsPolicy,
    enabled: boolean,
    paused: boolean,
    onDestroy: (id: number) => void
  ) {
    this._bridge = bridge;
    this.id = id;
    this.label = label;
    this.mode = mode;
    this._uniformLayout = uniformLayout;
    this._uniformBytes = new Uint8Array(initialUniformBytes);
    this._originEcef = originEcef;
    this._boundsPolicy = boundsPolicy;
    this._enabled = enabled;
    this._paused = paused;
    this._onDestroy = onDestroy;
  }

  get enabled(): boolean {
    return this._enabled;
  }

  get paused(): boolean {
    return this._paused;
  }

  get destroyed(): boolean {
    return this._destroyed;
  }

  get boundsPolicy(): NormalizedFeatureBoundsPolicy {
    return this._boundsPolicy;
  }

  get originEcef(): readonly [number, number, number] | undefined {
    return this._originEcef;
  }

  /**
   * Update one or more declared uniform fields (std140 packed) and optionally move the Float64 ECEF anchor
   * without recompiling WGSL.
   */
  async setUniforms(
    values: Readonly<Record<string, FeatureTransformUniformValue>>,
    options?: { readonly originEcef?: readonly [number, number, number] | null }
  ): Promise<void> {
    this._requireLive();
    const nextBytes = packFeatureTransformUniforms(this._uniformLayout, values, this._uniformBytes);
    const hasOrigin = options?.originEcef !== undefined;
    const nextOrigin = hasOrigin
      ? options!.originEcef === null
        ? null
        : readOriginEcef(options!.originEcef, 'originEcef')!
      : undefined;
    this._uniformBytes = nextBytes;
    if (hasOrigin) {
      this._originEcef = nextOrigin === null ? undefined : nextOrigin;
    }
    await this._bridge.request({
      type: 'updateModelFeatureTransformProgram',
      id: this.id,
      patch: {
        uniformBytes: new Uint8Array(nextBytes),
        ...(nextOrigin !== undefined ? { originEcef: nextOrigin } : {}),
      },
    });
  }

  /** Update or clear the Float64 world ECEF reference anchor (e.g. moving tornado center or shell impact point). */
  async setOriginEcef(originEcef: readonly [number, number, number] | null): Promise<void> {
    this._requireLive();
    const normalized = originEcef === null ? null : readOriginEcef(originEcef, 'originEcef')!;
    this._originEcef = normalized === null ? undefined : normalized;
    await this._bridge.request({
      type: 'updateModelFeatureTransformProgram',
      id: this.id,
      patch: { originEcef: normalized },
    });
  }

  /** Update the visibility, frustum, and CPU residency bounds policy for displaced features. */
  async setBoundsPolicy(policy: FeatureBoundsPolicy): Promise<void> {
    this._requireLive();
    const normalized = readFeatureBoundsPolicy(policy);
    this._boundsPolicy = normalized;
    await this._bridge.request({
      type: 'updateModelFeatureTransformProgram',
      id: this.id,
      patch: { boundsPolicy: normalized },
    });
  }

  /** Enable or disable this program on GPU without releasing its compiled shader pipeline. */
  async setEnabled(enabled: boolean): Promise<void> {
    this._requireLive();
    if (typeof enabled !== 'boolean') {
      throw new TypeError('FeatureTransformProgram enabled must be a boolean.');
    }
    this._enabled = enabled;
    await this._bridge.request({
      type: 'updateModelFeatureTransformProgram',
      id: this.id,
      patch: { enabled },
    });
  }

  /** Pause or resume stateful fixed-step physics integration while retaining current transforms and state buffers. */
  async setPaused(paused: boolean): Promise<void> {
    this._requireLive();
    if (typeof paused !== 'boolean') {
      throw new TypeError('FeatureTransformProgram paused must be a boolean.');
    }
    this._paused = paused;
    await this._bridge.request({
      type: 'updateModelFeatureTransformProgram',
      id: this.id,
      patch: { paused },
    });
  }

  /** Explicitly bump wakeRevision and wake a sleeping stateful simulation without altering uniform values. */
  async wake(): Promise<void> {
    this._requireLive();
    await this._bridge.request({
      type: 'updateModelFeatureTransformProgram',
      id: this.id,
      patch: { wake: true },
    });
  }

  /** Reset all per-feature stateful buffers via initFeatureState and restore initial poses atomically. */
  async resetState(): Promise<void> {
    this._requireLive();
    await this._bridge.request({
      type: 'updateModelFeatureTransformProgram',
      id: this.id,
      patch: { resetState: true },
    });
  }

  /** Inspect live Scene Worker simulation diagnostics (sleep state, ticks, wakeRevision, active count, dispatches). */
  async inspect(): Promise<FeatureTransformProgramRuntimeSnapshot | null> {
    this._requireLive();
    return this._bridge.inspectFeatureTransformProgram(this.id);
  }

  /** Destroy the remote GPU program and release its uniform/pipeline resources. */
  async destroy(): Promise<void> {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._onDestroy(this.id);
    try {
      this._bridge.requireLive();
    } catch {
      return;
    }
    await this._bridge.request({
      type: 'destroyModelFeatureTransformProgram',
      id: this.id,
    });
  }

  /** @internal Mark handle locally closed during Viewer teardown without emitting an RPC storm. */
  close(): void {
    this._destroyed = true;
  }

  private _requireLive(): void {
    if (this._destroyed) {
      throw new Error(`FeatureTransformProgram "${this.label}" is destroyed.`);
    }
    this._bridge.requireLive();
  }
}
