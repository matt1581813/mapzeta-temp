import type { SceneColorSnapshot } from '../../gpu/SceneColorTarget.js';
import type { TemporalHistory, TemporalTarget } from './TemporalHistory.js';

/** Current TAA requires this complete surface producer. Partial allocation awaits a real independent consumer.
 * GI/SSR 的专用去噪先供场景着色；真实消费者接入时分离表面信号与 TAA 颜色历史，AA Off 不应强制开启 TAA。
 */
export interface TemporalSurfaceRequirements {
  readonly motion: true;
  readonly surfaceDepth: true;
  readonly previousPose: true;
}

/** Fixed scene-linear inputs borrowed by one prepared record; no mutable FrameView is retained as history.
 * All targets share history.width/height in physical pixels, with equal input/output extent.
 * 云继续使用独立体积信号/历史；透明、水面和多层运动不能复用或覆盖此不透明 surface sentinel ABI。
 */
export interface TemporalSceneSignal {
  /** Premultiplied common HDR, with the existing scene scale/pre-exposure; never display encoded. */
  readonly currentColor: Pick<SceneColorSnapshot, 'view'>;
  /** rg16float, previous unjittered top-left UV minus current unjittered UV, sampled on the current raster grid. */
  readonly motion: TemporalTarget;
  /** rg32float: current raw Reverse-Z depth and previous-depth/sentinel ABI (-2 background, -1 invalid, 2 terrain). */
  readonly surface: TemporalTarget;
  /** Existing extent/owner/generation/validity and accepted numeric predecessor, borrowed through reader retirement.
   * Color is unjittered rgba32float; depth is original jittered r32float with negative background.
   * Surface storage remains coupled to these two fixed color/depth roles in this first implementation.
   */
  readonly history: TemporalHistory;
}
