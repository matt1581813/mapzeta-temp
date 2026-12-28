import type { BoundingSphere } from '@cesium/core';
import type { PreparedDrawBindings } from './shaders/DrawBindingCompiler.js';
import type { TemporalIndexedDraw } from '../features/temporalReconstruction/TemporalGeometry.js';

/** Stable prepared indexed surface command. Features own the resources and update pipeline only on material/pose changes. */
export interface IndexedDraw {
  pipeline: GPURenderPipeline;
  readonly bindings: PreparedDrawBindings;
  /** Vertex position buffer; mutable so GPU feature-transform passes can swap in transformed positions without changing draw shaders. */
  positions: GPUBuffer;
  readonly indices: GPUBuffer;
  readonly indexFormat: GPUIndexFormat;
  readonly indexCount: number;
  /** Source winding for scene OIT collection (CCW, CW, or two-sided); mutable for dynamic opacity styling. */
  glassWinding?: number | undefined;
  /** Prepared index offset for a contiguous geometry range; omitted means the original zero offset. */
  readonly firstIndex?: number;
  /** GPU-written indexed arguments. The feature retains this registered INDIRECT buffer for the draw lifetime. */
  indirect?: { readonly buffer: GPUBuffer; readonly offset: number } | undefined;
  /** Only regular opaque glTF draws can switch between a direct occluder and a Two-Pass HZB culled draw. */
  primitiveOcclusion?:
    | {
        readonly sphere: BoundingSphere;
        readonly indirect: { readonly buffer: GPUBuffer; readonly offset: number };
        readonly postIndirect?: { readonly buffer: GPUBuffer; readonly offset: number } | undefined;
      }
    | undefined;
  /** Prepared UV/Mercator-T stream for imagery; geometry remains shared with the actual surface publication. */
  readonly coordinates?: GPUBuffer;
  /** Optional ECEF normal stream at vertex slot 2, owned by the geometry publication. */
  readonly normals?: GPUBuffer;
  /** Complete prepared temporal variant,owned by the same actual geometry publication; absent in default Off. */
  temporal?: TemporalIndexedDraw | undefined;
  /** Blended surface variant compatible with the temporal pass's attachments, writing color only. */
  temporalColorOnly?: GPURenderPipeline | undefined;
  /** Only the first packet of a producer-certified,nonempty contiguous range carries this borrowed current list.
   * Publication retains exact list order;the Backend records it once and skips its following packets in the flattened Scene list.
   */
  bundleRange?: readonly IndexedDraw[];
  /** Opt-in command version for an engine-owned range with fixed prepared binding commands.
   * The owner increments it after changing order, geometry, pipelines, offsets or indirect addresses.
   * Uniform values and GPU-written indirect contents do not change recorded native commands.
   * Temporal variants still use full matching; resource retirement always revokes cached recordings.
   */
  bundleRevision?: { readonly value: number };
}
