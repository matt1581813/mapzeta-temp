import { readCacheIdentifier } from '../data/CacheConfiguration.js';
import { captureResourceFields, readFetchRequest } from '../data/ResourceRequest.js';
import { readNativeGeometryData } from './NativeGeometry.js';
import type { NativeGeometryData } from './NativeGeometry.js';
import { readNativeRootCatalogBlock } from './NativePreparedRoots.js';
import type { NativePreparedBlock } from './NativePreparedRoots.js';

export const maximumMzttTileBytes = 16 * 1024 * 1024;

export interface MzttPacket {
  readonly url: string;
  readonly byteLength: number;
}

export type MzttGeometry =
  | { readonly kind: 'native'; readonly data: NativeGeometryData }
  | { readonly kind: 'glass'; readonly positions: ArrayBuffer; readonly indices: ArrayBuffer };

/** CPU-only prepared tile whose metadata ends before the inline compressed payload. */
export interface PreparedMzttTile {
  readonly metadata: ArrayBuffer;
  readonly geometries: readonly MzttGeometry[];
  readonly byteLength: number;
}

export interface MzttReadRequest extends MzttPacket {
  readonly policyId?: string;
}

/** Maximum fine detail components opened together in one MZTT directory group request. */
export const maximumMzttOpenGroup = 16;

export interface MzttFineRow {
  readonly row: number;
  readonly key: string;
}

export interface MzttFineRequest extends MzttFineRow {
  readonly tile: MzttReadRequest;
  readonly catalog: NativePreparedBlock;
  readonly additional?: readonly MzttFineRow[];
}

const requestFields = new Set(['url', 'byteLength', 'policyId']);
const resultFields = new Set(['metadata', 'geometries', 'byteLength']);
const geometryFields = new Set(['kind', 'data', 'positions', 'indices']);
const fineFields = new Set(['tile', 'catalog', 'row', 'key', 'additional']);
const fineRowFields = new Set(['row', 'key']);

export function readMzttFineRequest(value: unknown): MzttFineRequest {
  const raw = captureResourceFields(value, fineFields, 'MZTT fine request');
  const first = _readFineRow(raw);
  let additional: MzttFineRow[] | undefined;
  if (raw.additional !== undefined) {
    if (!Array.isArray(raw.additional) || raw.additional.length >= maximumMzttOpenGroup) {
      throw new RangeError('Invalid MZTT directory batch size.');
    }
    const keys = new Set([first.key]);
    additional = raw.additional.map((item: unknown) => {
      const row = _readFineRow(captureResourceFields(item, fineRowFields, 'MZTT directory row'));
      if (keys.has(row.key)) {
        throw new TypeError('Duplicate MZTT directory key.');
      }
      keys.add(row.key);
      return row;
    });
  }
  const tile = readMzttRequest(raw.tile);
  const catalog = readNativeRootCatalogBlock(raw.catalog, tile.url);
  if (new URL(catalog.url).origin !== new URL(tile.url).origin) {
    throw new TypeError('MZTT route catalog must share the tile origin.');
  }
  return {
    tile,
    catalog,
    ...first,
    ...(additional === undefined ? {} : { additional }),
  };
}

function _readFineRow(raw: { readonly [key: string]: unknown }): MzttFineRow {
  const { key, row } = raw;
  if (
    typeof key !== 'string' ||
    !key.length ||
    typeof row !== 'number' ||
    !Number.isInteger(row) ||
    row < 0 ||
    row >= 4096
  ) {
    throw new TypeError('Invalid MZTT fine index identity.');
  }
  return { row, key };
}

export function readMzttByteLength(byteLength: unknown): number {
  if (
    typeof byteLength !== 'number' ||
    !Number.isSafeInteger(byteLength) ||
    byteLength <= 0 ||
    byteLength > maximumMzttTileBytes
  ) {
    throw new TypeError('Invalid MZTT packet byte length.');
  }
  return byteLength;
}

export function readMzttRequest(value: unknown): MzttReadRequest {
  const raw = captureResourceFields(value, requestFields, 'MZTT request');
  const url = readFetchRequest({ url: raw.url }).url;
  return {
    url,
    byteLength: readMzttByteLength(raw.byteLength),
    ...(raw.policyId === undefined
      ? {}
      : { policyId: readCacheIdentifier(raw.policyId, 'MZTT cache policy') }),
  };
}

export function readPreparedMzttTile(value: unknown): PreparedMzttTile {
  const { metadata, geometries, byteLength } = captureResourceFields(
    value,
    resultFields,
    'prepared MZTT tile'
  );
  if (
    !(metadata instanceof ArrayBuffer) ||
    metadata.byteLength < 192 ||
    !Array.isArray(geometries) ||
    typeof byteLength !== 'number' ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < metadata.byteLength
  ) {
    throw new TypeError('Invalid prepared MZTT tile.');
  }
  const parts: MzttGeometry[] = geometries.map((part: unknown) => {
    const raw = captureResourceFields(part, geometryFields, 'prepared MZTT geometry');
    if (raw.kind === 'native') {
      return { kind: 'native', data: readNativeGeometryData(raw.data) };
    }
    if (raw.kind === 'glass' && raw.positions instanceof ArrayBuffer && raw.indices instanceof ArrayBuffer) {
      return { kind: 'glass', positions: raw.positions, indices: raw.indices };
    }
    throw new TypeError('Invalid prepared MZTT geometry.');
  });
  return { metadata, geometries: parts, byteLength };
}
