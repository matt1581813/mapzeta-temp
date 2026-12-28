import type { Cartesian3, Matrix4 } from '@cesium/core';
import type { OcclusionPass } from '../../features/occlusion/OcclusionPass.js';
import type { FrameView } from './FrameView.js';
import type { SceneDepthSnapshot } from './SceneDepth.js';
import type { TemporalGeometry } from '../../features/temporalReconstruction/TemporalGeometry.js';

export type NaniteSurfacePhase = 'all' | 'main' | 'post' | 'resolve';

/** Shared History HZB context supplied by WebGPUBackend to all C1 History-pass consumers. */
export interface SharedHzbHistoryContext {
  readonly historyHzbView: GPUTextureView;
  readonly historyValid: boolean;
  readonly prevRelativeViewProjection: Matrix4;
  readonly prevCameraWC: Cartesian3;
}

/** Scene-local geometry producer; the existing Backend remains the sole encoder/submit owner. */
export interface SceneGeometryWork {
  /** Record selection/compaction and optional bounded feedback copies before surface drawing. */
  encode(encoder: GPUCommandEncoder): void;
  /** Draw opaque geometry into the active scene surface pass (`main`, `post`, `resolve`, or `all`). */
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
  /** True when non-VisBuffer forward opaque draws (PBR OPAQUE/MASK, opaque fracture) must run in R1 Forward Main. */
  readonly hasForwardOpaqueMain?: boolean;
  /** True when at least one glass consumer (MZN/glTF/PBR/Fracture/GpuShatter) will run in C3 / OIT this frame. */
  readonly hasGlassDraws?: boolean;
  /** Identifies the same static cluster occluders and cuts. Other producers opt out by omitting it. */
  readonly clusterOcclusionRevision?: number | undefined;
  /** Scene-wide opaque depth content revision aggregating MZN, glTF, PBR opaque, and opaque fracture changes. */
  readonly opaqueDepthRevision?: number | undefined;
  /** True on frames where per-feature GPU transforms or visibility/style mutations moved opaque geometry while the camera stayed still. */
  readonly hasDynamicTransformMotion?: boolean;
  readonly interactiveClusterView?: boolean;
  prepareClusterVisibility?(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    sharedHzb: SharedHzbHistoryContext
  ): boolean;
  buildClusterRecovery?(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    currentHzbView: GPUTextureView,
    currentHzbMipCount: number
  ): void;
  encodeGlassCull?(
    encoder: GPUCommandEncoder,
    finalHzbView: GPUTextureView,
    depth?: SceneDepthSnapshot,
    frameView?: FrameView,
    runNaniteGlass?: boolean,
    occlusion?: OcclusionPass
  ): void;
  encodeVisMain?(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    frameView: FrameView,
    temporal: TemporalGeometry | undefined,
    reusingVisibility: boolean,
    preserveDepth?: boolean
  ): void;
  encodeVisPost?(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void;
  encodeVisClassify?(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void;
  readonly hasNativeSurface?: boolean;
  readonly hasStaticPrimitiveOcclusion?: boolean;
  encodePrimitiveOcclusionMain?(
    encoder: GPUCommandEncoder,
    stage: OcclusionPass,
    rasterView: FrameView,
    depth: SceneDepthSnapshot,
    sharedHzb: SharedHzbHistoryContext
  ): boolean;
  encodePrimitiveOcclusionPost?(
    encoder: GPUCommandEncoder,
    stage: OcclusionPass,
    rasterView: FrameView,
    depth: SceneDepthSnapshot,
    currentHzbView: GPUTextureView
  ): void;
  encodeDrawStatistics?(encoder: GPUCommandEncoder): void;
  readonly hasOcclusionCandidates?: boolean;
  /** Scene-wide glass lists are collected after opaque depth + H2 Final HZB + C3 glass cull and resolved before HDR/TAA. */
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
