import { captureResourceFields } from './ResourceRequest.js';
import type { ModelAssetData } from './ModelAsset.js';

/** Immutable encoded inputs; external buffers use their original glTF indices. */
export interface ModelPreparationRequest {
  readonly source: Blob;
  readonly buffers?: readonly (Blob | undefined)[] | undefined;
}
/** A real missing external glTF buffer. The Scene schedules this URI against the root document URL. */
export interface ModelBufferDependency {
  readonly index: number;
  readonly uri: string;
}
/** Native preparation is finite: either return actual geometry or the external work still required. */
export type ModelPreparationResult =
  | { readonly kind: 'asset'; readonly asset: ModelAssetData }
  | { readonly kind: 'dependencies'; readonly dependencies: readonly ModelBufferDependency[] };
const requestFields = new Set(['source', 'buffers']);
const resultFields = new Set(['kind', 'asset', 'dependencies']);
const dependencyFields = new Set(['index', 'uri']);
const assetFields = new Set(['geometries', 'draws']);
const geometryFields = new Set(['positions', 'indices', 'featureIds', 'propertyTable', 'minimum', 'maximum']);
const drawFields = new Set([
  'geometry',
  'matrix',
  'color',
  'doubleSided',
  'sourceNode',
  'sourceMesh',
  'sourcePrimitive',
  'nullFeatureId',
  'metadata',
]);

/**
 * Capture new immutable encoded input at a receiving API/port boundary.
 * @param value Own data {source: Blob, buffers?: (Blob | undefined)[]} with indexed external bytes.
 * @returns Stable request data; Blob bytes are immutable and the caller's mutable array is captured once.
 * @throws TypeError for unsupported fields or non-Blob source/dependencies.
 */
export function readModelPreparationRequest(value: unknown): ModelPreparationRequest {
  const raw = captureResourceFields(value, requestFields, 'model preparation');
  if (!(raw.source instanceof Blob)) {
    throw new TypeError('Model preparation source must be a Blob.');
  }
  const buffers = raw.buffers ?? [];
  if (!Array.isArray(buffers) || buffers.some((value) => value !== undefined && !(value instanceof Blob))) {
    throw new TypeError('Model external buffers must be indexed Blobs.');
  }
  return Object.freeze({
    source: raw.source,
    buffers: Object.freeze([...buffers]) as readonly (Blob | undefined)[],
  });
}

/**
 * Admit a fresh native result's layout/ownership once; the resource producer validates actual vertex values and indices.
 * @param value Native dependencies or packed numeric asset. No GPU object or executable callback is accepted.
 * @returns The admitted result, without copying large typed arrays or rescanning every vertex.
 * @throws TypeError for invalid kinds, references, storage types or material/matrix metadata.
 */
export function readModelPreparationResult(value: unknown): ModelPreparationResult {
  const raw = captureResourceFields(value, resultFields, 'model preparation result');
  if (raw.kind === 'dependencies') {
    if (!Array.isArray(raw.dependencies) || raw.dependencies.length === 0) {
      throw new TypeError('Model dependencies must be a nonempty array.');
    }
    const seen = new Set<number>();
    for (const value of raw.dependencies) {
      const dependency = captureResourceFields(value, dependencyFields, 'model dependency');
      if (
        typeof dependency.index !== 'number' ||
        !Number.isSafeInteger(dependency.index) ||
        dependency.index < 0 ||
        dependency.index > 0xfffffffe ||
        seen.has(dependency.index) ||
        typeof dependency.uri !== 'string' ||
        dependency.uri.length === 0
      ) {
        throw new TypeError('Invalid model dependency index/URI.');
      }
      seen.add(dependency.index);
    }
    return raw as unknown as ModelPreparationResult;
  }
  if (raw.kind !== 'asset') {
    throw new TypeError('Unsupported model preparation result kind.');
  }
  const asset = captureResourceFields(raw.asset, assetFields, 'model asset');
  if (!Array.isArray(asset.geometries) || !Array.isArray(asset.draws)) {
    throw new TypeError('Model geometry/draw arrays are required.');
  }
  for (const value of asset.geometries) {
    const geometry = captureResourceFields(value, geometryFields, 'model geometry');
    if (
      !(geometry.positions instanceof Float32Array) ||
      !(geometry.positions.buffer instanceof ArrayBuffer) ||
      geometry.positions.length === 0 ||
      geometry.positions.length % 3 !== 0
    ) {
      throw new TypeError('Model geometry positions must be owned Float32 VEC3 data.');
    }
    if (
      (!(geometry.indices instanceof Uint16Array) && !(geometry.indices instanceof Uint32Array)) ||
      !(geometry.indices.buffer instanceof ArrayBuffer) ||
      geometry.indices.length === 0 ||
      geometry.indices.length % 3 !== 0
    ) {
      throw new TypeError('Model geometry indices must be owned uint16/uint32 triangle data.');
    }
    if (geometry.propertyTable !== undefined) {
      const table = geometry.propertyTable as Partial<import('./GltfProperties.js').GltfPropertyTable>;
      if (
        !table ||
        !Number.isSafeInteger(table.count) ||
        !Array.isArray(table.columns) ||
        table.columns.some(
          (c) =>
            !(c.values instanceof Uint8Array) ||
            (c.offsets !== undefined && !(c.offsets instanceof Uint8Array))
        )
      )
        throw new TypeError('Invalid prepared glTF property table.');
    }
    if (
      geometry.featureIds !== undefined &&
      (!(geometry.featureIds instanceof Uint32Array) ||
        geometry.featureIds.length !== geometry.positions.length / 3)
    ) {
      throw new TypeError('Invalid model vertex Feature ID stream.');
    }
    _vector(geometry.minimum, 3, 'minimum bounds');
    _vector(geometry.maximum, 3, 'maximum bounds');
  }
  for (const value of asset.draws) {
    const draw = captureResourceFields(value, drawFields, 'model draw');
    if (
      typeof draw.geometry !== 'number' ||
      !Number.isSafeInteger(draw.geometry) ||
      draw.geometry < 0 ||
      draw.geometry >= asset.geometries.length ||
      typeof draw.doubleSided !== 'boolean'
    ) {
      throw new TypeError('Invalid model draw geometry/material reference.');
    }
    if (
      !(draw.matrix instanceof Float64Array) ||
      !(draw.matrix.buffer instanceof ArrayBuffer) ||
      draw.matrix.length !== 16 ||
      !draw.matrix.every(Number.isFinite)
    ) {
      throw new TypeError('Model draw matrix must contain sixteen finite Float64 values.');
    }
    _vector(draw.color, 4, 'base color');
  }
  return raw as unknown as ModelPreparationResult;
}
/**
 * @private Only fresh scalar metadata is validated here; raw geometry was already checked by its real preparation owner.
 */
function _vector(value: unknown, length: number, path: string): void {
  if (
    !Array.isArray(value) ||
    value.length !== length ||
    value.some((item) => typeof item !== 'number' || !Number.isFinite(item))
  ) {
    throw new TypeError(`Model ${path} requires ${length} finite numbers.`);
  }
}
