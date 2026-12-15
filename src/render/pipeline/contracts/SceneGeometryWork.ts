import type { OcclusionPass } from '../../features/occlusion/OcclusionPass.js';
import type { FrameView } from './FrameView.js';
import type { SceneDepthSnapshot } from './SceneDepth.js';
import type { TemporalGeometry } from '../../features/temporalReconstruction/TemporalGeometry.js';

export type NaniteSurfacePhase = 'all' | 'main' | 'post' | 'resolve';

/** Scene-local geometry producer; the existing Backend remains the sole encoder/submit owner. */
export interface SceneGeometryWork {
  /** Record selection/compaction and optional bounded feedback copies before surface drawing. */
  encode(encoder: GPUCommandEncoder): void;
  /** Draw opaque clusters into the actual scene surface attachments before the glass draws. */
  encodeSurface?(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    temporal: TemporalGeometry | undefined,
    phase?: NaniteSurfacePhase
  ): void;
  readonly primitiveOccluder?: import('../../gpu/IndexedDraw.js').IndexedDraw | undefined;
  readonly hasClusterOcclusion?: boolean;
  readonly ownsClusterHzb?: boolean;
  readonly ownsClusterVisBuffer?: boolean;
  /** Identifies the same static cluster occluders and cuts. Other producers opt out by omitting it. */
  readonly clusterOcclusionRevision?: number | undefined;
  /** True on frames where per-feature GPU transforms or visibility/style mutations moved geometry while the camera stayed still. */
  readonly hasDynamicTransformMotion?: boolean;
  readonly interactiveClusterView?: boolean;
  prepareClusterVisibility?(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView
  ): boolean;
  buildClusterRecovery?(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot, frameView: FrameView): void;
  encodeVisMain?(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    temporal: TemporalGeometry | undefined,
    reusingVisibility: boolean
  ): void;
  encodeVisPost?(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void;
  encodeVisClassify?(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void;
  captureClusterHistoryHzb?(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    force: boolean
  ): void;
  readonly hasNativeSurface?: boolean;
  encodePrimitiveOcclusion?(pass: GPUComputePassEncoder, stage: OcclusionPass, rasterView: FrameView): void;
  encodeDrawStatistics?(encoder: GPUCommandEncoder): void;
  readonly hasOcclusionCandidates?: boolean;
  /** Scene-wide glass lists are collected after opaque depth and resolved before HDR/TAA. */
  encodeGlass?(
    encoder: GPUCommandEncoder,
    view: GPURenderPassColorAttachment['view'],
    format: GPUTextureFormat,
    depth: SceneDepthSnapshot,
    temporal: TemporalGeometry | undefined
  ): void;
  /** Optional post-tonemap / post-TAA overlay (such as selection outlines) composited onto presentation view. */
  encodeOverlay?(
    encoder: GPUCommandEncoder,
    view: GPURenderPassColorAttachment['view'],
    format: GPUTextureFormat,
    depth: SceneDepthSnapshot
  ): void;
  /** Start asynchronous feedback only after the original submit was accepted; discard leaves it retryable. */
  settle(submitted: boolean): void;
}
