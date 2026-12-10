import type { GraphResourceInput } from '../../pipeline/frameGraph/FrameGraphTypes.js';
import type { SceneColorOwner } from '../../gpu/SceneColorTarget.js';
import type {
  PostProcessStageContract,
  PostProcessColorDomain,
  PostProcessResolution,
} from './PostProcessStageContract.js';
import type { PostProcessTargetSet } from './PostProcessTargetSet.js';

/** Preparation metadata only; dimensions are physical pixels and formats have explicit storage/byte meaning. */
export interface PostProcessResource extends GraphResourceInput {
  /** Imported/history dependencies include motion and scalar depth;transient allocations still pass through SceneColorTarget's supported-color boundary. */
  readonly descriptor: {
    readonly domain: PostProcessColorDomain;
    readonly resolution: PostProcessResolution;
    readonly width: number;
    readonly height: number;
    readonly format: GPUTextureFormat;
    readonly sampleCount?: number;
  };
}
/** Borrowed caller inputs, reused through this synchronous encoding interval and cleared on settlement. */
export interface PostProcessFrame {
  readonly context: SceneColorOwner;
  targets: PostProcessTargetSet | undefined;
  depth: GPUTextureView | undefined;
}
/** Native commands must already be prepared; only actual accepted Scene submission may advance owned history. */
export interface PostProcessStage {
  readonly contract: PostProcessStageContract;
  /**
   * @param encoder Sole current Scene encoder.
   * @param frame Reused current owner/targets/depth loan.
   * @returns No value; encode prepared work without allocation/submit.
   */
  encode(encoder: GPUCommandEncoder, frame: PostProcessFrame): void;
  /**
   * @param accepted Actual accepted Scene submission after encoding.
   * @returns No value; commit or discard this stage's owned history.
   */
  settleFrame?(accepted: boolean): void;
}
