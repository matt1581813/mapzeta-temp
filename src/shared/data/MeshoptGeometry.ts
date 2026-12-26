import { captureResourceFields } from './ResourceRequest.js';
import { readResourceBlockRequest } from './ResourceBlock.js';
import type { ResourceBlockRequest } from './ResourceBlock.js';
import type { ModelGeometryData } from './ModelAsset.js';
import { readModelPreparationResult } from './ModelPreparation.js';

/** Explicit static XYZ32/uint32 triangle streams;mode/stride are fixed by stream role,not arbitrary decoder selectors. */
export interface MeshoptGeometryRequest {
  readonly positions: ResourceBlockRequest;
  readonly indices: ResourceBlockRequest;
}
/** This codec role always decodes uint32 indices;the ordinary renderer may bind them without another layout decision. */
export type MeshoptGeometryData = ModelGeometryData & { readonly indices: Uint32Array<ArrayBuffer> };
/** Admit two content-identified meshopt blocks before scheduling one bounded Resource operation.
 * @param value Unknown URL/size/hash descriptors for position and index streams.
 * @returns Same-origin vertex-stride12/indexSequence-stride4 input;each stream remains bounded by the existing1MiB block contract.
 * @throws TypeError for malformed or incompatible stream extents/origins.
 */
export function readMeshoptGeometryRequest(value: unknown): MeshoptGeometryRequest {
  const fields = captureResourceFields(value, new Set(['positions', 'indices']), 'meshopt geometry');
  const positions = readResourceBlockRequest(fields.positions);
  const indices = readResourceBlockRequest(fields.indices);
  if (
    positions.byteLength % 12 !== 0 ||
    indices.byteLength % 12 !== 0 ||
    new URL(positions.url).origin !== new URL(indices.url).origin
  ) {
    throw new TypeError('Invalid meshopt triangle stream layout/origin.');
  }
  return Object.freeze({ positions, indices });
}
/** Admit transferred geometry using the existing model ownership/layout contract;the Resource producer checked vertices and index values.
 * @param value Fresh Resource-owned numeric geometry and bounds.
 * @returns Borrowable indexed model geometry;no per-vertex clone/rescan on the Scene side.
 * @throws TypeError for malformed storage or bounds.
 */
export function readMeshoptGeometryResult(value: unknown): MeshoptGeometryData {
  const result = readModelPreparationResult({ kind: 'asset', asset: { geometries: [value], draws: [] } });
  const geometry = (result as Extract<typeof result, { kind: 'asset' }>).asset.geometries[0]!;
  if (!(geometry.indices instanceof Uint32Array)) {
    throw new TypeError('Meshopt indexSequence geometry requires uint32 indices.');
  }
  return geometry as MeshoptGeometryData;
}
