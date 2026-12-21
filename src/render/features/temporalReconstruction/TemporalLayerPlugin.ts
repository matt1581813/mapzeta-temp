/**
 * Generic independent temporal layer plugin contract (e.g. volumetric clouds, future
 * independent atmospheric/transparent temporal layers).
 *
 * Keeps scene surface TAA (`commonHdr` + `TemporalHistory`) completely unpolluted:
 * each plugin owns its own unexposed `SCENE_COLOR_SCALE` ping-pong history, depth/silhouette
 * completeness mask, and `FrameTransaction`-settled predecessor state, then hands a fixed
 * `TemporalLayerDisplayInput` to either the fused TAA display pass or the AA-off HDR composite.
 */

import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../gpu/SceneColorTarget.js';
import type { SceneDepthSnapshot } from '../../pipeline/contracts/SceneDepth.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { AtmosphereViewFrame } from '../environment/atmosphere/AtmosphereViewRenderer.js';
import type { NaturalLightSnapshot } from '../environment/lighting/NaturalLightingState.js';
import type { PostProcessStageContract } from '../postProcess/PostProcessStageContract.js';
import type { PostProcessResource } from '../postProcess/PostProcessTypes.js';

/** Fixed double-buffered unexposed `SCENE_COLOR_SCALE` layer views shared by display/composite readers. */
export interface TemporalLayerDisplayInput {
  readonly colors: readonly [GPUTextureView, GPUTextureView];
  readonly complete: readonly [GPUTextureView, GPUTextureView];
  /** `[exposureMultiplier, writeIndex, 0, 0]`; updated in place without reallocating bindings. */
  readonly composition: Float64Array;
}

/** FrameGraph resources and stage contract declared once at post-process plan preparation. */
export interface TemporalLayerGraphDeclaration {
  readonly resources: readonly PostProcessResource[];
  readonly stageContract: PostProcessStageContract;
  /** Logical output resource ids that downstream display/composite stages must read. */
  readonly displayReads: readonly string[];
}

/** Synchronous per-frame camera/atmosphere/light loans passed before plan encoding. */
export interface TemporalLayerFrameInputs {
  readonly displayView: FrameView;
  readonly rasterView: FrameView;
  readonly atmosphereFrame: AtmosphereViewFrame | undefined;
  readonly light: NaturalLightSnapshot | undefined;
  readonly jitterUv?: readonly [number, number] | undefined;
}

/** Preparation-time native resources borrowed from the owning HDR scene pass record. */
export interface TemporalLayerPrepareInputs {
  readonly backend: WebGPUBackend;
  readonly coverage: SceneColorSnapshot;
  readonly depth: SceneDepthSnapshot | undefined;
  readonly signal: AbortSignal;
}

/** Prepared GPU instance bound to one viewport extent and one HDR scene record. */
export interface PreparedTemporalLayer {
  readonly displayInput: TemporalLayerDisplayInput;
  /** Update display exposure multiplier without invalidating unexposed temporal history. */
  setExposure(exposureMultiplier: number): void;
  /** Capture per-frame camera/atmosphere/light uniforms before encoding. */
  beginFrame(inputs: TemporalLayerFrameInputs): void;
  /** Encode this layer's independent generation and temporal resolve into Scene Worker's sole encoder. */
  encode(encoder: GPUCommandEncoder): void;
  /** Invalidate temporal history on camera cuts, light/content edits, or structural transitions. */
  invalidate(reason: string): void;
  /** Advance or discard history strictly after native `queue.submit` acceptance. */
  settleFrame(accepted: boolean): void;
  /** Release all layer-owned GPU pipelines, bind groups, and ping-pong history targets. */
  destroy(): void;
}

/** Factory contract registered into `HdrScenePasses` for an independent temporal layer. */
export interface TemporalLayerPlugin {
  readonly id: string;
  declareGraph(extent: {
    readonly width: number;
    readonly height: number;
    readonly coverageFormat: GPUTextureFormat;
  }): TemporalLayerGraphDeclaration;
  prepare(inputs: TemporalLayerPrepareInputs): Promise<PreparedTemporalLayer>;
}
