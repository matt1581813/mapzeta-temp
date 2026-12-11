import { Cartesian3, Matrix4, ProjectionJitter } from '@cesium/core';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
type MutableFrameView = { -readonly [Key in keyof FrameView]: FrameView[Key] };
const noPosition: readonly number[] = Object.freeze([0, 0, 0, 0]);

/** Scene-local synchronous frame assembly. Projection/sequence mathematics live in the independent calculation package. */
export class TemporalJitter {
  private readonly _math: ProjectionJitter;
  private readonly _frame: MutableFrameView;
  /**
   * @param extent Actual temporal record's fixed physical width/height; the calculation package admits it once.
   * @throws Its creation-time dimension error.
   */
  constructor(extent: { readonly width: number; readonly height: number }) {
    this._math = new ProjectionJitter(extent);
    this._frame = {
      positionWC: Cartesian3.ZERO,
      positionHigh: noPosition,
      positionLow: noPosition,
      viewMatrix: Matrix4.IDENTITY,
      inverseViewMatrix: Matrix4.IDENTITY,
      relativeViewMatrix: Matrix4.IDENTITY,
      projection: this._math.projection,
      jitterUv: this._math.uv,
      inverseProjection: this._math.inverseProjection,
      viewProjection: new Matrix4(),
      relativeViewProjection: new Matrix4(),
      inverseViewProjection: new Matrix4(),
      depthConvention: 'reverse-z-infinite-perspective',
      projectionRevision: 0,
      viewRevision: 0,
    };
  }
  /** Current fixed sample; only successful submission settlement should call commit. */
  get index(): number {
    return this._math.index;
  }
  /** Owner-held top-left normalized UV sample,not a newly captured vector. */
  get uv(): Float64Array {
    return this._math.uv;
  }
  /** Owner-held physical pixel offset. */
  get pixels(): Float64Array {
    return this._math.pixels;
  }
  /** Assemble this frame's jittered raster matrices while public Camera/culling/picking keep their base state.
   * @param base Current actual unjittered Camera containers,borrowed synchronously.
   * @returns Same current FrameView workspace; consumers must not retain it as accepted history.
   * @throws No parameter/shape error; only already prepared Camera numeric data reaches this internal frame path.
   */
  prepare(base: FrameView): FrameView {
    const math = this._math;
    const frame = this._frame;
    math.prepare(base.projection, base.inverseProjection);
    frame.positionWC = base.positionWC;
    frame.positionHigh = base.positionHigh;
    frame.positionLow = base.positionLow;
    frame.viewMatrix = base.viewMatrix;
    frame.inverseViewMatrix = base.inverseViewMatrix;
    frame.relativeViewMatrix = base.relativeViewMatrix;
    math.applyToClipMatrix(base.viewProjection, frame.viewProjection);
    math.applyToClipMatrix(base.relativeViewProjection, frame.relativeViewProjection);
    math.applyToInverseClipMatrix(base.inverseViewProjection, frame.inverseViewProjection);
    frame.depthConvention = base.depthConvention;
    frame.projectionRevision = math.revision;
    frame.viewRevision = base.viewRevision;
    return frame;
  }
  /**
   * @returns No value; called only by the original accepted-submit owner,so rejected frames repeat the sample.
   */
  commit(): void {
    this._math.advance();
  }
  /**
   * @returns No value; explicit history invalidation restarts the original eight-phase pattern.
   */
  reset(): void {
    this._math.reset();
  }
}
