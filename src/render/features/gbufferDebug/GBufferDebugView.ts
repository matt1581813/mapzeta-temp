import { Cartesian3, Matrix4 } from '@cesium/core';
import type { FrameView, MainViewDepthConvention } from '../../pipeline/contracts/FrameView.js';
import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';

/** Stable material-plane current/previous numeric storage. Previous means the last accepted submission,not the last callback. */
export class GBufferDebugView {
  readonly currentMatrix = new Matrix4();
  readonly previousMatrix = new Matrix4();
  readonly values = {
    currentMvp: new Float64Array(16),
    previousMvp: new Float64Array(16),
    currentViewProjection: new Float64Array(16),
    previousViewProjection: new Float64Array(16),
    anchorHigh: [0, 0, 0, 0],
    anchorLow: [0, 0, 0, 0],
    currentCameraHigh: [0, 0, 0, 0],
    currentCameraLow: [0, 0, 0, 0],
    previousCameraHigh: [0, 0, 0, 0],
    previousCameraLow: [0, 0, 0, 0],
    options: [0, 0, 0, 0],
  };
  private readonly _linear: Matrix4;
  private readonly _previousViewProjection = new Float64Array(16);
  readonly committedCameraHigh = [0, 0, 0, 0];
  readonly committedCameraLow = [0, 0, 0, 0];
  private _viewRevision = -1;
  private _projectionRevision = -1;
  private _currentConvention: MainViewDepthConvention | undefined;
  private _committedConvention: MainViewDepthConvention | undefined;
  private _history = false;
  /**
   * @param model Privately captured immutable affine local-plane transform; translation is split once.
   */
  constructor(model: Matrix4) {
    this._linear = Matrix4.setTranslation(model, Cartesian3.ZERO, new Matrix4());
    encodePositionHighLow(model[12]!, model[13]!, model[14]!, this.values.anchorHigh, this.values.anchorLow);
  }
  /**
   * @param view Borrowed current Camera containers; never retained.
   * @param reset Actual path/extent transition.
   * @returns No value; only real Camera revisions recompute current matrices.
   */
  update(view: FrameView, reset: boolean): void {
    const values = this.values;
    if (view.viewRevision !== this._viewRevision || view.projectionRevision !== this._projectionRevision) {
      Matrix4.multiply(view.relativeViewProjection, this._linear, this.currentMatrix);
      for (let i = 0; i < 16; i++) {
        values.currentMvp[i] = this.currentMatrix[i]!;
        values.currentViewProjection[i] = view.relativeViewProjection[i]!;
      }
      for (let axis = 0; axis < 3; axis++) {
        values.currentCameraHigh[axis] = view.positionHigh[axis]!;
        values.currentCameraLow[axis] = view.positionLow[axis]!;
      }
      this._viewRevision = view.viewRevision;
      this._projectionRevision = view.projectionRevision;
    }
    // Original orthographic movement also changes width; this coefficient revision is valid motion,not a projection-type cut.
    this._currentConvention = view.depthConvention;
    const resetPrevious = reset || !this._history || view.depthConvention !== this._committedConvention;
    if (resetPrevious) {
      values.previousMvp.set(values.currentMvp);
      values.previousViewProjection.set(values.currentViewProjection);
    } else {
      for (let i = 0; i < 16; i++) {
        values.previousMvp[i] = this.previousMatrix[i]!;
      }
      values.previousViewProjection.set(this._previousViewProjection);
    }
    for (let axis = 0; axis < 3; axis++) {
      values.previousCameraHigh[axis] = (resetPrevious ? values.currentCameraHigh : this.committedCameraHigh)[
        axis
      ]!;
      values.previousCameraLow[axis] = (resetPrevious ? values.currentCameraLow : this.committedCameraLow)[
        axis
      ]!;
    }
  }
  /**
   * @returns No value; called once only after actual native acceptance.
   */
  commit(): void {
    const v = this.values;
    Matrix4.clone(this.currentMatrix, this.previousMatrix);
    this._previousViewProjection.set(v.currentViewProjection);
    for (let axis = 0; axis < 3; axis++) {
      this.committedCameraHigh[axis] = v.currentCameraHigh[axis]!;
      this.committedCameraLow[axis] = v.currentCameraLow[axis]!;
    }
    this._committedConvention = this._currentConvention;
    this._history = true;
  }
  /**
   * @returns No value; a newly published extent cannot consume history from its previous dimensions.
   */
  invalidate(): void {
    this._history = false;
  }
}
