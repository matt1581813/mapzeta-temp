import type { Cartesian3, Matrix4 } from '@cesium/core';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { SceneDepthSnapshot } from './SceneDepth.js';

export type MainViewDepthConvention = 'reverse-z-infinite-perspective' | 'reverse-z-finite-orthographic';
/** Borrowed current Camera containers. Synchronous frame consumers read directly; asynchronous preparation must capture only its actual changed inputs. */
export interface FrameView {
  /** Authoritative same-Camera ECEF metres, borrowed directly; inverse-view round trips can perturb an unchanged observer during rotation. */
  readonly positionWC: Readonly<Cartesian3>;
  /** Stable Cesium fixed-point ECEF halves; update only on an actual Camera position revision. */
  readonly positionHigh: readonly number[];
  readonly positionLow: readonly number[];
  readonly viewMatrix: Matrix4;
  readonly inverseViewMatrix: Matrix4;
  readonly relativeViewMatrix: Matrix4;
  readonly projection: Matrix4;
  /** Top-left UV displacement applied to the raster projection by TAA. */
  readonly jitterUv?: Float64Array;
  readonly inverseProjection: Matrix4;
  readonly viewProjection: Matrix4;
  readonly relativeViewProjection: Matrix4;
  readonly inverseViewProjection: Matrix4;
  readonly depthConvention: MainViewDepthConvention;
  readonly projectionRevision: number;
  readonly viewRevision: number;
}
/** One Backend-owned synchronous frame loan. It expires at submit/discard and must not be retained as temporal history. */
export interface SceneFrameInputs {
  readonly draws: readonly IndexedDraw[];
  readonly view: FrameView | undefined;
  readonly depth: SceneDepthSnapshot | undefined;
  /** True only after the actual clear/surface pass using this attachment has been encoded. Coverage remains a separate required consumer input. */
  readonly depthEncoded: boolean;
}
