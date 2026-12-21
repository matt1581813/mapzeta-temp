import type { SceneColorSnapshot } from '../../gpu/SceneColorTarget.js';
import type { PostProcessResource, PostProcessStage } from '../postProcess/PostProcessTypes.js';
import type { TemporalDisplayInput, TemporalCloudDisplayInput } from './TemporalDisplayResolve.js';
import type { TemporalFrameState } from './TemporalFrameState.js';
import type { TemporalGeometry } from './TemporalGeometry.js';
import type { TemporalHistoryFrame } from './TemporalHistory.js';
import type { TemporalResolveConfiguration, TemporalResolveParameters } from './TemporalResolveParameters.js';
import type { TemporalSurfaceRequirements } from './TemporalSignal.js';

/** Selected at record preparation. The current scene TAA can fuse its logical output into the existing display pass.
 * TSR 接入时须提供真实算法、独立 history 和输入/输出分辨率合同；当前 Off/TAA 不接受占位 TSR，也不承诺历史兼容。
 */
export interface TemporalReconstructionStrategy {
  readonly surfaceRequirements: TemporalSurfaceRequirements;
  /** Prepare resource declarations and fixed output roles without allocating a second native owner or submitting. */
  prepare(
    geometry: Pick<TemporalGeometry, 'history'>,
    state: TemporalFrameState,
    configuration: TemporalResolveConfiguration
  ): PreparedTemporalReconstruction;
}

/** Record-local preparation; existing PostProcessStage execution and Backend submission remain authoritative. */
export interface PreparedTemporalReconstruction {
  /** Two immutable role descriptions; imported history is never allocated by the postprocess scratch owner. */
  readonly resources: readonly [readonly PostProcessResource[], readonly PostProcessResource[]];
  /** Output opposite each fixed read role; these targets stay owned by TemporalGeometry. */
  readonly outputs: readonly [TemporalHistoryFrame, TemporalHistoryFrame];
  /** Original retained numeric workspace; configure at mutation and update from the synchronous current raster loan. */
  readonly parameters: TemporalResolveParameters;
  /** Build the original fused stage once during preparation; settlement owns photometric state only. */
  createStage(
    display: 'cesium' | 'unreal',
    encode: PostProcessStage['encode'],
    cloud?: boolean | readonly string[],
    colorInput?: string
  ): PostProcessStage;
  /** Bind once after the existing plan creates commonHdr. No per-frame source arrays or role lookup are needed. */
  bindColor(
    source: Pick<SceneColorSnapshot, 'view'>,
    cloud?: TemporalCloudDisplayInput
  ): readonly [TemporalDisplayInput, TemporalDisplayInput];
}
