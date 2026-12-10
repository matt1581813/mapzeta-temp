import { BoundingSphere, Cartesian3, Matrix4 } from '@cesium/core';
import { captureResourceFields } from '../../../shared/data/ResourceRequest.js';
import type { ModelCreateConfiguration } from '../../../shared/protocol/ModelProtocol.js';
import {
  maximumPreparedRoots,
  maximumPreparedRootBatchBytes,
  readNativePreparedRoots,
} from '../../../shared/nanite/NativePreparedRoots.js';
import type { NativePreparedRoots } from '../../../shared/nanite/NativePreparedRoots.js';
import { NATIVE_STREAM_MAXIMUM_PAGES } from '../../../shared/nanite/NativeProfileLimits.js';
import type {
  NativeModelPlacement,
  PreparedNativeGlassInput,
  PreparedNativeModelInput,
} from './NativeModelCollection.js';

export const maximumNativeModelManifestBytes = 8 * 1024 * 1024;
const manifestFields = new Set(['format', 'resources', 'glass', 'preparedRoots', 'bounds']);
const rowFields = new Set(['placement', 'instances', 'key', 'pageCount', 'positions', 'indices']);
const placementFields = new Set(['id', 'matrix', 'color', 'doubleSided']);
const glassBlockFields = new Set(['byteLength', 'crc32']);

export interface NativeModelManifest {
  readonly resources: readonly PreparedNativeModelInput[];
  readonly glass: readonly PreparedNativeGlassInput[];
  readonly preparedRoots: NativePreparedRoots;
  readonly bounds: BoundingSphere;
}

/** Apply a public ECEF pose to authored metre-space placements. Page ranges stay in the binary catalog. */
export function readNativeModelManifest(
  value: unknown,
  manifestUrl: string,
  configuration: ModelCreateConfiguration
): NativeModelManifest {
  const raw = captureResourceFields(value, manifestFields, 'Nanite model manifest');
  if (raw.format !== 'mapzeta-nanite-v1') {
    throw new TypeError('Unsupported Nanite model manifest format.');
  }
  const base = Matrix4.fromArray(configuration.modelMatrix as number[]);
  Matrix4.multiplyByUniformScale(base, configuration.scale, base);
  const ids = new Set<string>();
  const keys = new Set<string>();
  const resources = _rows(raw.resources, 1).map((value) => {
    const { placement, instances, key, pageCount } = captureResourceFields(value, rowFields, 'Nanite entry');
    if (typeof key !== 'string' || !key.length || keys.has(key)) {
      throw new TypeError('Invalid or repeated Nanite geometry ID.');
    }
    keys.add(key);
    return {
      ..._placement(placement, base, ids, false),
      instances: _instances(instances, base, ids, false),
      key,
      pageCount: _integer(pageCount, 1, NATIVE_STREAM_MAXIMUM_PAGES),
    };
  });
  const glass = _rows(raw.glass, 0).map((value) => {
    const { placement, instances, positions, indices } = captureResourceFields(
      value,
      rowFields,
      'Nanite glass'
    );
    return {
      ..._placement(placement, base, ids, true),
      instances: _instances(instances, base, ids, true),
      identity: { positions: _glassBlock(positions, 12), indices: _glassBlock(indices, 4) },
    };
  });
  const preparedRoots = readNativePreparedRoots(
    raw.preparedRoots,
    resources.length,
    glass.length,
    manifestUrl
  );
  const pageCount = resources.reduce((sum, row) => sum + row.pageCount, 0);
  if (
    preparedRoots.storage.pages !== pageCount ||
    (glass.length !== 0 && preparedRoots.glassBatches === undefined)
  ) {
    throw new Error('Nanite model manifest coverage differs from the prepared package.');
  }
  const bounds = _numbers(raw.bounds, 4);
  if (bounds[3]! < 0) {
    throw new TypeError('Nanite bounding sphere radius must be nonnegative.');
  }
  const sphere = BoundingSphere.transform(
    new BoundingSphere(new Cartesian3(bounds[0], bounds[1], bounds[2]), bounds[3]),
    base
  );
  _numbers([sphere.center.x, sphere.center.y, sphere.center.z, sphere.radius], 4);
  return { resources, glass, preparedRoots, bounds: sphere };
}

function _placement(value: unknown, base: Matrix4, ids: Set<string>, glass: boolean): NativeModelPlacement {
  const { id, matrix, color, doubleSided } = captureResourceFields(
    value,
    placementFields,
    'Nanite placement'
  );
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > 256 ||
    ids.has(id) ||
    typeof doubleSided !== 'boolean'
  ) {
    throw new TypeError('Invalid or repeated Nanite placement identity.');
  }
  if (ids.size === maximumPreparedRoots) {
    throw new RangeError('Nanite manifest exceeds the placement limit.');
  }
  const numbers = _numbers(matrix, 16);
  if (numbers[3] !== 0 || numbers[7] !== 0 || numbers[11] !== 0 || numbers[15] !== 1) {
    throw new TypeError('Nanite component matrix must be affine.');
  }
  const world = Matrix4.multiply(base, Matrix4.fromArray(numbers), new Matrix4());
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(world[i])) {
      throw new RangeError('Nanite component placement overflowed.');
    }
  }
  const rgba = _numbers(color, 4);
  if (rgba.some((channel) => channel < 0 || channel > 1) || (!glass && rgba[3] !== 1)) {
    throw new TypeError('Invalid Nanite base color.');
  }
  ids.add(id);
  return { id, matrix: world, color: rgba, doubleSided };
}

function _instances(value: unknown, base: Matrix4, ids: Set<string>, glass: boolean) {
  return value === undefined ? [] : _rows(value, 1).map((row) => _placement(row, base, ids, glass));
}

function _glassBlock(value: unknown, stride: number) {
  const { byteLength } = captureResourceFields(value, glassBlockFields, 'prepared glass fingerprint');
  const size = _integer(byteLength, stride, maximumPreparedRootBatchBytes);
  if (size % stride !== 0) {
    throw new RangeError('Prepared glass has an unaligned stream length.');
  }
  return { byteLength: size };
}

function _rows(value: unknown, minimum: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximumPreparedRoots) {
    throw new RangeError('Invalid Nanite manifest row count.');
  }
  return value;
}

function _numbers(value: unknown, count: number): number[] {
  if (!Array.isArray(value) || value.length !== count || value.some((item) => !Number.isFinite(item))) {
    throw new TypeError('Invalid Nanite matrix, color or bounds.');
  }
  return value;
}

function _integer(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError('Invalid Nanite manifest index or size.');
  }
  return value;
}
