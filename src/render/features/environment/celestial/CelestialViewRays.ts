import { Cartesian3, Matrix4 } from '@cesium/core';
import type { FrameView, MainViewDepthConvention } from '../../../pipeline/contracts/FrameView.js';

/** Retainable numeric input used by explicit capture; ordinary frames use Camera's original FrameView directly. */
export interface CelestialCaptureView {
  readonly convention: MainViewDepthConvention;
  readonly viewMatrix: Matrix4;
  readonly projection: Matrix4;
}

/** Reusable world-space ray basis shared by the solar and lunar numeric owners; no GPU or temporal history. */
export class CelestialViewRays {
  readonly right = new Cartesian3();
  readonly up = new Cartesian3();
  readonly forward = new Cartesian3();
  readonly observer = new Cartesian3();
  private readonly _inverse = new Matrix4();
  private readonly _input = new Cartesian3();
  /** Capture an explicit retained CPU view outside normal frame execution.
   * @param view Original perspective view/projection matrices.
   * @returns No value; rewrites this owner's existing vectors using the original expressions.
   */
  capture(view: CelestialCaptureView): void {
    Matrix4.inverseTransformation(view.viewMatrix, this._inverse);
    Matrix4.getTranslation(this._inverse, this.observer);
    this._write(this._inverse, view.projection);
  }
  /** Borrow the actual Camera inverse and authoritative ECEF position without matrix inversion or temporary snapshot.
   * @param view Current synchronous Camera FrameView.
   * @returns No value; caller retains the original frame/lifetime contract.
   */
  updateFrame(view: FrameView): void {
    Cartesian3.clone(view.positionWC, this.observer);
    this._write(view.inverseViewMatrix, view.projection);
  }
  /**
   * @private Preserve off-center projection terms and original multiply order in existing result vectors.
   */
  private _write(inverse: Matrix4, projection: Matrix4): void {
    const input = this._input;
    input.x = 1 / projection[0]!;
    input.y = 0;
    input.z = 0;
    Matrix4.multiplyByPointAsVector(inverse, input, this.right);
    input.x = 0;
    input.y = 1 / projection[5]!;
    Matrix4.multiplyByPointAsVector(inverse, input, this.up);
    input.x = projection[8]! / projection[0]!;
    input.y = projection[9]! / projection[5]!;
    input.z = -1;
    Matrix4.multiplyByPointAsVector(inverse, input, this.forward);
  }
}
