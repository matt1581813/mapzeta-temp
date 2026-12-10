// Adapted from accepted SceneWebGPUTemporalResolveStage/TemporalMotionVectorStage (Cesium,Apache-2.0).
import { Matrix4 } from '@cesium/core';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { TemporalHistory } from './TemporalHistory.js';
import {
  temporalCurrentTranslucency,
  temporalPreviousTranslucency,
} from './shaders/temporalSurfaceEncoding.js';

/** Admitted resolve configuration;the public configuration owner validates these at mutation,never here per frame. */
export interface TemporalResolveConfiguration {
  readonly depthRelativeTolerance: number;
  readonly depthAbsoluteTolerance: number;
  readonly historyClampGamma: number;
}
/** Original192byte resolve ABI;these private containers retain identity for both fixed native roles. */
export const temporalResolveUniforms = Object.freeze({
  members: Object.freeze([
    { name: 'inverseProjection', type: 'mat4x4<f32>' },
    { name: 'reprojection', type: 'mat4x4<f32>' },
    { name: 'jitter', type: 'vec4<f32>' },
    { name: 'viewportWeight', type: 'vec4<f32>' },
    { name: 'rejection', type: 'vec4<f32>' },
    { name: 'options', type: 'vec4<f32>' },
  ]),
});

/** Capture actual raster inverse and Float64 current-view-to-previous-clip data without snapshots or serialized view keys. */
export class TemporalResolveParameters {
  readonly values = {
    inverseProjection: new Float64Array(16),
    reprojection: new Float64Array(16),
    jitter: new Float64Array(4),
    viewportWeight: new Float64Array(4),
    rejection: new Float64Array(4),
    options: new Float64Array(4),
  };
  private readonly _relative = new Matrix4();
  private readonly _reprojection = new Matrix4();
  /**
   * @param history Existing accepted-submit numeric/target owner.
   * @param configuration Already admitted immutable rejection/clipping controls.
   */
  constructor(
    private readonly _history: TemporalHistory,
    private _configuration: TemporalResolveConfiguration
  ) {}
  /**
   * @param configuration New already admitted controls at an actual configuration boundary.
   * @returns No value;storage and native bindings are retained.
   */
  configure(configuration: TemporalResolveConfiguration): void {
    this._configuration = configuration;
  }
  /** Capture inputs for the single selected resolve role in this encoder.
   * @param raster Actual jittered raster FrameView;its inverse projection differs from the unjittered history projection.
   * @param weight Prepared current-color accumulation weight.
   * @param groundScale Prepared previous-to-current ground radiance compensation.
   * @param skyScale Prepared previous-to-current sky radiance compensation.
   * @param flags Original rigid/sky/ground/terrain rejection bits.
   * @returns No value;the original48 scalars are copied into retained writer containers.
   */
  update(raster: FrameView, weight: number, groundScale: number, skyScale: number, flags: number): void {
    const h = this._history;
    const c = this._configuration;
    const v = this.values;
    const priorView = h.valid ? h.previousView : h.currentView;
    const priorProjection = h.valid ? h.previousProjection : h.currentProjection;
    Matrix4.multiplyTransformation(priorView, raster.inverseViewMatrix, this._relative);
    Matrix4.multiply(priorProjection, this._relative, this._reprojection);
    for (let index = 0; index < 16; index++) {
      v.inverseProjection[index] = raster.inverseProjection[index]!;
      v.reprojection[index] = this._reprojection[index]!;
    }
    v.jitter[0] = h.currentJitter[0]!;
    v.jitter[1] = h.currentJitter[1]!;
    v.jitter[2] = h.previousJitter[0]!;
    v.jitter[3] = h.previousJitter[1]!;
    v.viewportWeight[0] = h.width;
    v.viewportWeight[1] = h.height;
    v.viewportWeight[2] = weight;
    v.viewportWeight[3] = h.valid ? 1 : 0;
    v.rejection[0] = c.depthRelativeTolerance;
    v.rejection[1] = c.depthAbsoluteTolerance;
    v.rejection[2] = h.valid ? h.previousNear : h.currentNear;
    v.rejection[3] = h.valid ? h.previousFar : h.currentFar;
    v.options[0] = c.historyClampGamma;
    v.options[1] = groundScale;
    v.options[2] = skyScale;
    v.options[3] =
      flags |
      (h.stationary ? 16 : 0) |
      (h.currentHasTranslucency ? temporalCurrentTranslucency : 0) |
      (h.previousHasTranslucency ? temporalPreviousTranslucency : 0);
  }
}

/** Stable writer storage consumed by both prepared read/write roles. */
export type TemporalResolveValues = TemporalResolveParameters['values'];
