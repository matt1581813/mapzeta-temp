import {
  Cartesian4,
  Matrix4,
  OrthographicFrustum,
  OrthographicOffCenterFrustum,
  PerspectiveFrustum,
  PerspectiveOffCenterFrustum,
} from '@cesium/core';

/** Native CPU frustums retain their public finite near/far and XY behavior. */
export type SceneFrustum =
  PerspectiveFrustum | PerspectiveOffCenterFrustum | OrthographicFrustum | OrthographicOffCenterFrustum;
/** The two accepted main-view conventions; no implicit normal/reverse alias or shadow mode. */
export type { MainViewDepthConvention } from '../pipeline/contracts/FrameView.js';
import type { MainViewDepthConvention } from '../pipeline/contracts/FrameView.js';
/** Top-left physical viewport, prepared on explicit view/size changes. */
export interface PhysicalViewport {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Retainable immutable preparation state; consumers read it directly without per-draw cloning. */
export interface ViewDepthSnapshot {
  readonly convention: MainViewDepthConvention;
  readonly projectionKind: 'perspective' | 'orthographic';
  readonly renderNear: number;
  readonly renderFar: number | undefined;
  readonly projection: Matrix4;
  readonly inverseProjection: Matrix4;
  readonly viewMatrix: Matrix4;
  readonly viewport: PhysicalViewport;
  readonly projectionRevision: number;
  readonly viewRevision: number;
}

/**
 * Configuration-time depth preparation adapted from accepted WebGPUSceneDepthState.js.
 * Call prepare on actual frustum/view/viewport changes; stable frame/draw consumers use getSnapshot.
 * Mutable per-frame camera matrices will have their own owner, rather than invoking ingress validation each frame.
 */
export class ViewDepthState {
  private _snapshot: ViewDepthSnapshot | undefined;
  private readonly _projection = new Matrix4();
  private readonly _inverse = new Matrix4();
  private readonly _depthRow = new Cartesian4();
  private readonly _inverseValues = new Array<number>(16).fill(0);

  /**
   * Prepare a retainable GPU depth state at the view/configuration boundary.
   * @param options Native CPU frustum, source view matrix and physical viewport; source storage is never modified.
   * @returns Published immutable state, retaining identity for unchanged GPU projection/view values.
   * @throws Error for unsupported, invalid or noninvertible inputs before replacing the old publication.
   */
  prepare(options: {
    readonly frustum: SceneFrustum;
    readonly viewMatrix: Matrix4;
    readonly viewport: PhysicalViewport;
  }): ViewDepthSnapshot {
    const { frustum, viewMatrix, viewport } = options;
    const perspective =
      frustum instanceof PerspectiveFrustum || frustum instanceof PerspectiveOffCenterFrustum;
    const orthographic =
      frustum instanceof OrthographicFrustum || frustum instanceof OrthographicOffCenterFrustum;
    if (!perspective && !orthographic) {
      throw new TypeError('Unsupported main-view WebGPU frustum.');
    }
    const near = frustum.near;
    const far = frustum.far;
    if (!Number.isFinite(near) || near <= 0 || !Number.isFinite(far) || far <= near) {
      throw new TypeError('WebGPU scene depth requires finite 0 < near < far.');
    }
    if (
      !Number.isFinite(viewport.x) ||
      !Number.isFinite(viewport.y) ||
      !Number.isFinite(viewport.width) ||
      viewport.width <= 0 ||
      !Number.isFinite(viewport.height) ||
      viewport.height <= 0
    ) {
      throw new TypeError('WebGPU scene depth requires a positive physical viewport.');
    }
    const projection = Matrix4.clone(frustum.projectionMatrix, this._projection);
    const depthRow = this._depthRow;
    depthRow.z = perspective ? 0 : 1 / (far - near);
    depthRow.w = perspective ? near : far / (far - near);
    Matrix4.setRow(projection, 2, depthRow, projection);
    for (let i = 0; i < 16; i++) {
      if (!Number.isFinite(projection[i]) || !Number.isFinite(viewMatrix[i])) {
        throw new TypeError('WebGPU scene depth matrices must be finite.');
      }
    }
    const convention = perspective ? 'reverse-z-infinite-perspective' : 'reverse-z-finite-orthographic';
    const previous = this._snapshot;
    const projectionChanged =
      previous === undefined ||
      previous.convention !== convention ||
      !Matrix4.equals(previous.projection, projection);
    const viewChanged =
      previous === undefined ||
      !Matrix4.equals(previous.viewMatrix, viewMatrix) ||
      previous.viewport.x !== viewport.x ||
      previous.viewport.y !== viewport.y ||
      previous.viewport.width !== viewport.width ||
      previous.viewport.height !== viewport.height;
    if (!projectionChanged && !viewChanged) {
      return previous!;
    }
    if (projectionChanged) {
      // Planetary orthographic matrices can fall below generic inverse's absolute determinant threshold.
      // Invert the known native projection shape analytically, preserving off-center XY terms.
      const inverse = this._inverseValues;
      inverse.fill(0);
      inverse[0] = 1 / projection[0]!;
      inverse[5] = 1 / projection[5]!;
      if (perspective) {
        inverse[12] = projection[8]! / projection[0]!;
        inverse[13] = projection[9]! / projection[5]!;
        inverse[14] = -1;
        inverse[11] = 1 / near;
      } else {
        inverse[10] = far - near;
        inverse[12] = -projection[12]! / projection[0]!;
        inverse[13] = -projection[13]! / projection[5]!;
        inverse[14] = -far;
        inverse[15] = 1;
      }
      for (let i = 0; i < 16; i++) {
        if (!Number.isFinite(inverse[i])) {
          throw new TypeError('WebGPU scene depth projection is not invertible.');
        }
      }
      Matrix4.unpack(inverse, 0, this._inverse);
    }
    this._snapshot = Object.freeze({
      convention,
      projectionKind: perspective ? 'perspective' : 'orthographic',
      renderNear: near,
      renderFar: orthographic ? far : undefined,
      projection: projectionChanged ? Object.freeze(Matrix4.clone(projection)) : previous!.projection,
      inverseProjection: projectionChanged
        ? Object.freeze(Matrix4.clone(this._inverse))
        : previous!.inverseProjection,
      viewMatrix: viewChanged ? Object.freeze(Matrix4.clone(viewMatrix)) : previous!.viewMatrix,
      viewport: Object.freeze({
        x: viewport.x,
        y: viewport.y,
        width: viewport.width,
        height: viewport.height,
      }),
      projectionRevision: (previous?.projectionRevision ?? 0) + Number(projectionChanged),
      viewRevision: (previous?.viewRevision ?? 0) + Number(viewChanged),
    });
    return this._snapshot;
  }

  /**
   * @returns The last prepared state directly; undefined before first preparation, with no copy or validation.
   */
  getSnapshot(): ViewDepthSnapshot | undefined {
    return this._snapshot;
  }
}
