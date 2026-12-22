import { BoundingSphere, Matrix4 } from '@cesium/core';
import type { ModelCreateConfiguration, ModelSnapshot } from '../../../shared/protocol/ModelProtocol.js';
import type { ModelDrawData, ModelGeometryData } from '../../../shared/data/ModelAsset.js';
import type {
  NormalizedModelFeatureStyleEntry,
  NormalizedModelStyleTarget,
} from '../../../shared/protocol/ModelStyleProtocol.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { UniformPageSet, UniformPageSlot } from '../../gpu/UniformPageSet.js';
import type { ResourceOperation } from '../../resources/ResourceClient.js';
import type { PreparedDrawBindings } from '../../gpu/shaders/DrawBindingCompiler.js';
import type { TemporalGeometry, TemporalIndexedDraw } from '../temporalReconstruction/TemporalGeometry.js';
import type { OcclusionBatch } from '../occlusion/OcclusionPass.js';
import type { TileGpuResidency } from '../virtualGeometry/mztt/TileGpuResidency.js';
import type { ResolveMztt } from '../virtualGeometry/mztt/MzttPick.js';
import type { MountedNanitePbrModel } from '../virtualGeometry/unified/NaniteUnifiedRuntime.js';
import type { MountedGltfPbrModel } from './GltfPbrModelRuntime.js';
import type { ModelViewUniforms } from './ModelViewUniforms.js';
import type { GltfStyledSubDraw } from './GltfStyleController.js';

export interface ModelGeometry {
  readonly propertyTable?: ModelGeometryData['propertyTable'];
  readonly featureIds?: Uint32Array<ArrayBuffer> | undefined;
  readonly cpuPositions?: Float32Array<ArrayBuffer> | undefined;
  readonly cpuIndices?: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer> | undefined;
  readonly vertexCount: number;
  readonly positions: GPUBuffer;
  readonly indices: GPUBuffer;
  readonly indexFormat: GPUIndexFormat;
  readonly indexCount: number;
  readonly bounds: BoundingSphere;
}

export interface TemporalPreparation {
  promise: Promise<void>;
  record: TemporalIndexedDraw | undefined;
}

export interface ModelDraw {
  readonly data: ModelDrawData;
  readonly geometry: ModelGeometry;
  readonly slot: UniformPageSlot;
  readonly projectionSlot: UniformPageSlot;
  readonly projectionValues: { readonly mvp: Float64Array<ArrayBuffer> };
  readonly projectionRevision: { value: number };
  viewRevision: number;
  readonly command: IndexedDraw;
  readonly instanceBindings: PreparedDrawBindings;
  readonly uniformRevision: { value: number };
  readonly world: Matrix4;
  readonly linearWorld: Matrix4;
  mirrored: boolean;
  retired: boolean;
  materialToken: object;
  readonly geometryToken: object;
  readonly temporals: Map<TemporalGeometry, TemporalPreparation>;
  readonly values: {
    readonly color: number[];
    readonly anchorHigh: number[];
    readonly anchorLow: number[];
  };
  styleHidden?: boolean;
  userStyleHidden?: boolean;
  destructionIndices?: GPUBuffer | undefined;
  styleTranslucent?: boolean;
  styleOutlineGroupId?: number;
  styledBaseRgba?: readonly [number, number, number, number] | undefined;
  styledSubDraws?: GltfStyledSubDraw[] | undefined;
}

export type PendingStyleOp =
  | { readonly kind: 'set'; readonly entries: readonly NormalizedModelFeatureStyleEntry[] }
  | { readonly kind: 'clear'; readonly targets?: readonly NormalizedModelStyleTarget[] | undefined };

export interface MzttInstance {
  pick?: ResolveMztt;
  controller: AbortController;
  work?: Promise<void>;
  residency?: TileGpuResidency;
  unsubscribe?: () => void;
}

export interface NanitePbrInstance {
  controller: AbortController;
  work?: Promise<void> | undefined;
  mounted?: MountedNanitePbrModel | undefined;
}

export interface GltfPbrInstance {
  controller: AbortController;
  work?: Promise<void> | undefined;
  mounted?: MountedGltfPbrModel | undefined;
}

export interface ModelInstance {
  readonly loaderId: number;
  readonly id: number;
  configuration: ModelCreateConfiguration;
  status: ModelSnapshot['status'];
  revision: number;
  error: ModelSnapshot['error'];
  current: ResourceOperation<unknown> | undefined;
  readonly buffers: GPUBuffer[];
  readonly geometry: ModelGeometry[];
  readonly draws: ModelDraw[];
  pages: UniformPageSet | undefined;
  viewUniforms: ModelViewUniforms | undefined;
  readonly viewSlots: UniformPageSlot[];
  bounds: BoundingSphere | undefined;
  primitiveBatch?: OcclusionBatch & { rows: Float32Array<ArrayBuffer> };
  readonly mztt: MzttInstance | undefined;
  readonly nanitePbr?: NanitePbrInstance | undefined;
  readonly gltfPbr?: GltfPbrInstance | undefined;
  pendingStyleOps?: PendingStyleOp[] | undefined;
}

export interface ModelPlacement {
  readonly world: Matrix4;
  readonly mirrored: boolean;
  readonly sphere: BoundingSphere;
}

// Accepted Cesium glTF correction: X -> local north, Y -> up, Z -> east; apply exactly once before node-world.
export const GLTF_TO_LOCAL = Matrix4.fromArray([0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 1]);

/** Copy a low-rate state mirror only for an explicit command or one terminal load event. */
export function createModelSnapshot(entry: ModelInstance): ModelSnapshot {
  const c = entry.configuration;
  const b = entry.bounds;
  return {
    id: entry.id,
    status: entry.status,
    revision: entry.revision,
    modelMatrix: [...c.modelMatrix],
    scale: c.scale,
    show: c.show,
    heightReference: 0,
    boundingSphere:
      b === undefined ? undefined : { center: [b.center.x, b.center.y, b.center.z], radius: b.radius },
    error: entry.error,
  };
}
