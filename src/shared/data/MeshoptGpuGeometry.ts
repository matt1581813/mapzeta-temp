import { captureResourceFields } from './ResourceRequest.js';
import { readMeshoptGeometryRequest } from './MeshoptGeometry.js';
import type { MeshoptGeometryRequest } from './MeshoptGeometry.js';
import { readMeshoptGpuEncoding, readMeshoptGpuRequest } from './MeshoptGpuData.js';
import type { MeshoptGpuEncoding, MeshoptGpuRequest } from './MeshoptGpuData.js';

export interface MeshoptGpuGeometryRequest {
  readonly original: MeshoptGeometryRequest;
  readonly positions: MeshoptGpuRequest;
  readonly indices: MeshoptGpuRequest;
}
export interface MeshoptGpuGeometryData {
  readonly positions: ArrayBuffer;
  readonly indices: ArrayBuffer;
  readonly positionEncoding: MeshoptGpuEncoding;
  readonly indexEncoding: MeshoptGpuEncoding;
  readonly minimum: readonly number[];
  readonly maximum: readonly number[];
}
export function readMeshoptGpuGeometryRequest(value: unknown): MeshoptGpuGeometryRequest {
  const raw = captureResourceFields(
    value,
    new Set(['original', 'positions', 'indices']),
    'GPU meshopt geometry'
  );
  const original = readMeshoptGeometryRequest(raw.original);
  const positions = readMeshoptGpuRequest(raw.positions);
  const indices = readMeshoptGpuRequest(raw.indices);
  const origin = new URL(original.positions.url).origin;
  if (new URL(positions.source.url).origin !== origin || new URL(indices.source.url).origin !== origin) {
    throw new TypeError('GPU geometry sources must share the original resource origin.');
  }
  return Object.freeze({ original, positions, indices });
}
export function readMeshoptGpuGeometryData(value: unknown): MeshoptGpuGeometryData {
  const raw = captureResourceFields(
    value,
    new Set(['positions', 'indices', 'positionEncoding', 'indexEncoding', 'minimum', 'maximum']),
    'GPU meshopt geometry result'
  );
  if (
    !(raw.positions instanceof ArrayBuffer) ||
    raw.positions.byteLength > 1024 * 1024 ||
    !(raw.indices instanceof ArrayBuffer) ||
    raw.indices.byteLength > 1024 * 1024
  ) {
    throw new TypeError('Invalid GPU geometry encoded storage.');
  }
  const positionEncoding = readMeshoptGpuEncoding(raw.positionEncoding, raw.positions.byteLength);
  const indexEncoding = readMeshoptGpuEncoding(raw.indexEncoding, raw.indices.byteLength);
  if (
    positionEncoding.mode !== 'vertex' ||
    positionEncoding.stride !== 12 ||
    positionEncoding.byteLength % 12 !== 0 ||
    indexEncoding.mode !== 'indexSequence' ||
    indexEncoding.stride !== 4 ||
    indexEncoding.byteLength % 12 !== 0
  ) {
    throw new TypeError('Invalid GPU geometry stream role.');
  }
  if (
    !Array.isArray(raw.minimum) ||
    raw.minimum.length !== 3 ||
    !Array.isArray(raw.maximum) ||
    raw.maximum.length !== 3
  ) {
    throw new TypeError('Invalid GPU geometry bounds.');
  }
  const minimum = raw.minimum as number[];
  const maximum = raw.maximum as number[];
  for (let axis = 0; axis < 3; axis++) {
    if (
      !Number.isFinite(minimum[axis]) ||
      !Number.isFinite(maximum[axis]) ||
      minimum[axis]! > maximum[axis]!
    ) {
      throw new TypeError('Invalid GPU geometry bounds.');
    }
  }
  return {
    positions: raw.positions,
    indices: raw.indices,
    positionEncoding,
    indexEncoding,
    minimum,
    maximum,
  };
}
