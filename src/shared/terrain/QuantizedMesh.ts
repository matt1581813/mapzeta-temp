import { captureResourceFields } from '../data/ResourceRequest.js';
import {
  readCacheIdentifier,
  readCacheKeyRules,
  readCachePolicyDefinition,
  readCacheSourcePolicy,
} from '../data/CacheConfiguration.js';
import type { CachePolicyDefinition } from '../data/CacheData.js';
import { readEllipsoidTileRequest } from '../data/EllipsoidTile.js';
import type { EllipsoidTileRequest } from '../data/EllipsoidTile.js';
import { readTerrainHeightGridData } from '../heightfield/HeightfieldContract.js';
import type { TerrainHeightGridData } from '../heightfield/HeightfieldContract.js';
import { readTerrainNormalMode } from './TerrainMeshData.js';
import type { TerrainMeshData, TerrainNormalMode } from './TerrainMeshData.js';
import type { TileAvailabilityRange } from './TileAvailability.js';
import { readTerrainRgbConfiguration } from './TerrainRgb.js';
import type {
  TerrainCacheConfiguration,
  TerrainCacheOptions,
  TerrainRgbConfiguration,
} from './TerrainRgb.js';

/** Cesium Quantized-Mesh 1.0 terrain source options. */
export interface QuantizedMeshOptions {
  /** Quantized-Mesh 1.0 discriminator. */
  readonly kind: 'quantizedMesh';
  /** Base URL of the quantized-mesh tileset directory or explicit `layer.json` URL. */
  readonly url: string;
  /** Request `octvertexnormals` extension when advertised by `layer.json` (default `true`; setting `false` without `normalMode` selects `'computed'`). */
  readonly requestVertexNormals?: boolean;
  /** Explicit vertex normal strategy: `'auto'` (prefer embedded `octvertexnormals`, fallback computed), `'computed'` (force geometric recompute even if static tile embeds extension 1), or `'none'` (no terrain normals). */
  readonly normalMode?: TerrainNormalMode;
  /** Request `watermask` extension when advertised by `layer.json` (default `false`). */
  readonly requestWaterMask?: boolean;
  /** Request `metadata` extension when advertised by `layer.json` (default `true`). */
  readonly requestMetadata?: boolean;
  /** Optional static HTTP headers forwarded with `layer.json` and `.terrain` requests. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional upper level clamp (0..28); omitted uses `layer.json` maxzoom / availability depth. */
  readonly maximumLevel?: number;
  /** Conservative fallback height range in metres before tiles load (default `[-11000, 9000]`). */
  readonly heightRange?: readonly [number, number];
  /** Optional Layer A rasterized height grid size per decoded TIN tile (`0` disables, default `33`). */
  readonly heightGridSize?: 0 | 17 | 33 | 65;
  /** Persistent `ResourceCache` binding options (`false` opts out; default auto-binds `'terrain'` policy). */
  readonly cache?: boolean | TerrainCacheOptions;
}

export interface QuantizedMeshConfiguration extends Omit<QuantizedMeshOptions, 'cache'> {
  readonly requestVertexNormals: boolean;
  readonly normalMode: TerrainNormalMode;
  readonly requestWaterMask: boolean;
  readonly requestMetadata: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly heightRange: readonly [number, number];
  readonly heightGridSize: 0 | 17 | 33 | 65;
  readonly cache?: false | TerrainCacheConfiguration;
}

/** Union of all admitted terrain source descriptors crossing the Main -> Scene Worker boundary. */
export type TerrainSourceConfiguration = TerrainRgbConfiguration | QuantizedMeshConfiguration;

/** Normalized metadata parsed from a Quantized-Mesh `layer.json` manifest. */
export interface QuantizedMeshLayerMetadata {
  readonly layerUrl: string;
  readonly format: string;
  readonly version: string;
  readonly scheme: 'tms' | 'xyz';
  readonly projection: 'EPSG:4326';
  readonly bounds: readonly [number, number, number, number];
  readonly minzoom: number;
  readonly maxzoom: number;
  readonly tiles: readonly string[];
  readonly extensions: readonly string[];
  readonly hasVertexNormals: boolean;
  readonly hasWaterMask: boolean;
  readonly hasMetadata: boolean;
  readonly metadataAvailability?: number;
  readonly available?: readonly (readonly TileAvailabilityRange[])[];
  readonly attribution?: string;
}

/** Parsed JSON metadata carried inside Quantized-Mesh extension ID 4 (`metadata`). */
export interface QuantizedMeshTileMetadata {
  readonly available?: readonly (readonly TileAvailabilityRange[])[];
  readonly geometricError?: number;
}

/** Resource Worker decoding job for one raw Quantized-Mesh `.terrain` Blob. */
export interface QuantizedMeshPreparationRequest extends EllipsoidTileRequest {
  readonly blob: Blob;
  readonly heightGridSize: 0 | 17 | 33 | 65;
  readonly normalMode: TerrainNormalMode;
}

/** Decoded Quantized-Mesh 1.0 tile ready for GPU upload, seam reconciliation and Layer A heightfield ingestion. */
export interface QuantizedMeshResult extends TerrainMeshData {
  readonly normals?: Float32Array<ArrayBuffer>;
  readonly webMercatorT: Float32Array<ArrayBuffer>;
  readonly skirtHeight: number;
  readonly maximumGeometricError: number;
  readonly horizonPoint: readonly [number, number, number] | undefined;
  readonly referenceHeight?: number;
  readonly heightGrid?: TerrainHeightGridData;
  readonly waterMask?: Uint8Array<ArrayBuffer>;
  readonly metadata?: QuantizedMeshTileMetadata;
}

const configFields = new Set([
  'kind',
  'url',
  'requestVertexNormals',
  'normalMode',
  'requestWaterMask',
  'requestMetadata',
  'headers',
  'maximumLevel',
  'heightRange',
  'heightGridSize',
  'cache',
]);
const providerFields = new Set([...configFields].filter((f) => f !== 'kind'));
const cacheOptionFields = new Set(['id', 'authPartition', 'contentRevision', 'enabled', 'ttlMs', 'key']);

/**
 * Admit either a Terrain-RGB or Quantized-Mesh source configuration at the Scene protocol boundary.
 */
export function readTerrainSourceConfiguration(value: unknown): TerrainSourceConfiguration {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('Terrain source configuration must be an object.');
  }
  const kind = (value as Record<string, unknown>).kind;
  if (kind === 'quantizedMesh') {
    return readQuantizedMeshConfiguration(value);
  }
  return readTerrainRgbConfiguration(value);
}

/** Admit a Quantized-Mesh source configuration at API/wire ingress. */
export function readQuantizedMeshConfiguration(value: unknown): QuantizedMeshConfiguration {
  return _normalizeConfig(captureResourceFields(value, configFields, 'Quantized-Mesh source'));
}

/** Admit public QuantizedMeshProvider options without exposing the internal `kind` field. */
export function readQuantizedMeshProviderOptions(value: unknown): QuantizedMeshConfiguration {
  return _normalizeConfig({
    ...captureResourceFields(value, providerFields, 'Quantized-Mesh provider'),
    kind: 'quantizedMesh',
  });
}

function _normalizeConfig(raw: Readonly<Record<string, unknown>>): QuantizedMeshConfiguration {
  if (raw.kind !== 'quantizedMesh' || typeof raw.url !== 'string' || raw.url.trim().length === 0) {
    throw new TypeError('Quantized-Mesh requires a non-empty base or layer.json URL.');
  }
  const rawRequestNormals =
    raw.requestVertexNormals === undefined ? undefined : _bool(raw.requestVertexNormals, 'requestVertexNormals');
  const normalMode: TerrainNormalMode =
    raw.normalMode !== undefined
      ? readTerrainNormalMode(raw.normalMode)
      : rawRequestNormals === false
        ? 'computed'
        : 'auto';
  const requestVertexNormals = normalMode === 'auto' && rawRequestNormals !== false;
  const requestWaterMask = _bool(raw.requestWaterMask ?? false, 'requestWaterMask');
  const requestMetadata = _bool(raw.requestMetadata ?? true, 'requestMetadata');
  if (raw.maximumLevel !== undefined) {
    if (
      typeof raw.maximumLevel !== 'number' ||
      !Number.isInteger(raw.maximumLevel) ||
      raw.maximumLevel < 0 ||
      raw.maximumLevel > 28
    ) {
      throw new TypeError('Quantized-Mesh maximumLevel must be an integer in 0..28.');
    }
  }
  const heightGridSize = raw.heightGridSize ?? 33;
  if (heightGridSize !== 0 && heightGridSize !== 17 && heightGridSize !== 33 && heightGridSize !== 65) {
    throw new TypeError('Quantized-Mesh heightGridSize must be 0, 17, 33 or 65.');
  }
  const heightRange = raw.heightRange ?? [-11000, 9000];
  if (
    !Array.isArray(heightRange) ||
    heightRange.length !== 2 ||
    heightRange.some((v) => typeof v !== 'number' || !Number.isFinite(v)) ||
    heightRange[0] > heightRange[1]
  ) {
    throw new TypeError('Quantized-Mesh heightRange must be an ordered finite [min, max] pair.');
  }
  let headers: Readonly<Record<string, string>> | undefined;
  if (raw.headers !== undefined) {
    if (typeof raw.headers !== 'object' || raw.headers === null || Array.isArray(raw.headers)) {
      throw new TypeError('Quantized-Mesh headers must be a plain string record.');
    }
    const copy: Record<string, string> = {};
    for (const key of Object.getOwnPropertyNames(raw.headers)) {
      const value = (raw.headers as Record<string, unknown>)[key];
      if (typeof value !== 'string') {
        throw new TypeError(`Quantized-Mesh header ${key} must be a string.`);
      }
      copy[key] = value;
    }
    headers = Object.freeze(copy);
  }
  const cache = _readCache(raw.cache);
  return Object.freeze({
    kind: 'quantizedMesh',
    url: raw.url.trim(),
    requestVertexNormals,
    normalMode,
    requestWaterMask,
    requestMetadata,
    ...(headers === undefined ? {} : { headers }),
    ...(raw.maximumLevel === undefined ? {} : { maximumLevel: raw.maximumLevel as number }),
    heightRange: Object.freeze([
      Math.min(heightRange[0], Math.fround(heightRange[0])),
      Math.max(heightRange[1], Math.fround(heightRange[1])),
    ]) as readonly [number, number],
    heightGridSize,
    ...(cache === undefined ? {} : { cache }),
  });
}

/** Resolve the `layer.json` manifest URL from a directory or explicit `layer.json` URL. */
export function resolveQuantizedMeshLayerUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  if (!parsed.pathname.endsWith('layer.json')) {
    if (!parsed.pathname.endsWith('/')) {
      parsed.pathname += '/';
    }
    parsed.pathname += 'layer.json';
  }
  return parsed.href;
}

/**
 * Parse and validate a Quantized-Mesh `layer.json` document into immutable runtime metadata.
 * Accepts both standard `"scheme"` and Cesium Terrain Builder `"schema"` keys.
 */
export function parseQuantizedMeshLayerJson(raw: unknown, layerUrl: string): QuantizedMeshLayerMetadata {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TypeError('Quantized-Mesh layer.json must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  const format = typeof obj.format === 'string' ? obj.format : '';
  if (format !== 'quantized-mesh-1.0') {
    throw new TypeError(`Unsupported Quantized-Mesh layer.json format: ${format || '(missing)'}.`);
  }
  const rawTiles = obj.tiles;
  if (!Array.isArray(rawTiles) || rawTiles.length === 0 || rawTiles.some((t) => typeof t !== 'string' || !t)) {
    throw new TypeError('Quantized-Mesh layer.json must define a non-empty tiles template array.');
  }
  const tiles = Object.freeze(rawTiles.map((template) => _resolveTemplateUrl(template as string, layerUrl)));
  const rawScheme = obj.scheme ?? obj.schema ?? 'tms';
  if (rawScheme !== 'tms' && rawScheme !== 'xyz') {
    throw new TypeError(`Unsupported Quantized-Mesh scheme: ${String(rawScheme)}.`);
  }
  const rawProjection = obj.projection ?? 'EPSG:4326';
  if (rawProjection !== 'EPSG:4326') {
    throw new TypeError(`Unsupported Quantized-Mesh projection: ${String(rawProjection)} (only EPSG:4326 is supported).`);
  }
  const version = typeof obj.version === 'string' && obj.version.length > 0 ? obj.version : '1.0.0';
  const rawBounds = obj.bounds;
  let bounds: readonly [number, number, number, number] = [-180, -90, 180, 90];
  if (
    Array.isArray(rawBounds) &&
    rawBounds.length === 4 &&
    rawBounds.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    rawBounds[0] < rawBounds[2] &&
    rawBounds[1] < rawBounds[3]
  ) {
    bounds = Object.freeze([
      Math.max(-180, rawBounds[0]),
      Math.max(-90, rawBounds[1]),
      Math.min(180, rawBounds[2]),
      Math.min(90, rawBounds[3]),
    ]) as readonly [number, number, number, number];
  }
  const extensions = Object.freeze(
    Array.isArray(obj.extensions)
      ? obj.extensions.filter((e): e is string => typeof e === 'string' && e.length > 0)
      : []
  );
  const available = parseAvailabilityRanges(obj.available);
  const minzoom =
    typeof obj.minzoom === 'number' && Number.isInteger(obj.minzoom) && obj.minzoom >= 0 ? obj.minzoom : 0;
  let maxzoom: number;
  if (typeof obj.maxzoom === 'number' && Number.isInteger(obj.maxzoom) && obj.maxzoom >= minzoom) {
    maxzoom = Math.min(28, obj.maxzoom);
  } else if (available !== undefined && available.length > 0) {
    maxzoom = Math.min(28, available.length - 1);
  } else {
    maxzoom = 20;
  }
  let metadataAvailability: number | undefined;
  if (
    typeof obj.metadataAvailability === 'number' &&
    Number.isInteger(obj.metadataAvailability) &&
    obj.metadataAvailability > 0
  ) {
    metadataAvailability = obj.metadataAvailability;
  }
  const attribution = typeof obj.attribution === 'string' && obj.attribution.length > 0 ? obj.attribution : undefined;
  return Object.freeze({
    layerUrl,
    format,
    version,
    scheme: rawScheme,
    projection: 'EPSG:4326',
    bounds,
    minzoom,
    maxzoom,
    tiles,
    extensions,
    hasVertexNormals: extensions.includes('octvertexnormals'),
    hasWaterMask: extensions.includes('watermask'),
    hasMetadata: extensions.includes('metadata'),
    ...(metadataAvailability === undefined ? {} : { metadataAvailability }),
    ...(available === undefined ? {} : { available }),
    ...(attribution === undefined ? {} : { attribution }),
  });
}

/**
 * Parse a Cesium `available` nested array (`Array<Array<{startX, startY, endX, endY}>>`) defensively.
 */
export function parseAvailabilityRanges(
  raw: unknown
): readonly (readonly TileAvailabilityRange[])[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const levels: (readonly TileAvailabilityRange[])[] = [];
  for (let i = 0; i < raw.length; i++) {
    const levelRanges = raw[i];
    if (!Array.isArray(levelRanges)) {
      levels.push(Object.freeze([]));
      continue;
    }
    const parsed: TileAvailabilityRange[] = [];
    for (let j = 0; j < levelRanges.length; j++) {
      const item = levelRanges[j];
      if (typeof item !== 'object' || item === null) {
        continue;
      }
      const r = item as Record<string, unknown>;
      if (
        typeof r.startX === 'number' &&
        typeof r.startY === 'number' &&
        typeof r.endX === 'number' &&
        typeof r.endY === 'number' &&
        Number.isFinite(r.startX) &&
        Number.isFinite(r.startY) &&
        Number.isFinite(r.endX) &&
        Number.isFinite(r.endY)
      ) {
        parsed.push(
          Object.freeze({
            startX: Math.trunc(r.startX),
            startY: Math.trunc(r.startY),
            endX: Math.trunc(r.endX),
            endY: Math.trunc(r.endY),
          })
        );
      }
    }
    levels.push(Object.freeze(parsed));
  }
  return Object.freeze(levels);
}

/** Resolve one `.terrain` tile URL from `layer.json` metadata and canonical XYZ `(level, x, y)`. */
export function resolveQuantizedMeshTileUrl(
  metadata: QuantizedMeshLayerMetadata,
  level: number,
  x: number,
  y: number
): string {
  const tileY = metadata.scheme === 'tms' ? 2 ** level - 1 - y : y;
  const template = metadata.tiles[(x + tileY + level) % metadata.tiles.length]!;
  return template
    .replaceAll('{z}', String(level))
    .replaceAll('{x}', String(x))
    .replaceAll('{y}', String(tileY))
    .replaceAll('{version}', metadata.version);
}

/** Build the standard Cesium Quantized-Mesh `Accept` header for extensions supported by both config and server. */
export function buildQuantizedMeshAcceptHeader(
  config: QuantizedMeshConfiguration,
  metadata: QuantizedMeshLayerMetadata
): string {
  const extensions: string[] = [];
  if (config.normalMode === 'auto' && config.requestVertexNormals && metadata.hasVertexNormals) {
    extensions.push('octvertexnormals');
  }
  if (config.requestWaterMask && metadata.hasWaterMask) {
    extensions.push('watermask');
  }
  if (config.requestMetadata && metadata.hasMetadata) {
    extensions.push('metadata');
  }
  return extensions.length > 0
    ? `application/vnd.quantized-mesh;extensions=${extensions.join('-')},application/octet-stream;q=0.9,*/*;q=0.01`
    : 'application/vnd.quantized-mesh,application/octet-stream;q=0.9,*/*;q=0.01';
}

/** Derive the deterministic `SceneResourceCache` policy definition (`category: 'terrain'`) for a Quantized-Mesh source. */
export function resolveQuantizedMeshCachePolicyDefinition(
  source: QuantizedMeshConfiguration
): CachePolicyDefinition | undefined {
  if (source.cache === false) {
    return undefined;
  }
  const cfg = source.cache;
  let canonicalUrl = source.url;
  try {
    const parsed = new URL(source.url);
    canonicalUrl = `${parsed.origin}${parsed.pathname}`;
  } catch {
    // Relative URLs fall back to the raw string without query parameters.
    const q = source.url.indexOf('?');
    canonicalUrl = q >= 0 ? source.url.slice(0, q) : source.url;
  }
  const id =
    cfg?.id ??
    `terrain:qm:${_fnv1aHex(
      `${canonicalUrl}|${source.requestVertexNormals ? 1 : 0}|${source.requestWaterMask ? 1 : 0}|${source.requestMetadata ? 1 : 0}`
    )}`;
  return readCachePolicyDefinition({
    id,
    category: 'terrain',
    authPartition: cfg?.authPartition ?? 'public',
    contentRevision: cfg?.contentRevision ?? '1',
    ...(cfg?.enabled === undefined ? {} : { enabled: cfg.enabled }),
    ...(cfg?.ttlMs === undefined ? {} : { ttlMs: cfg.ttlMs }),
    ...(cfg?.key === undefined ? {} : { key: cfg.key }),
  });
}

/** Estimate Quantized-Mesh geometric error using CesiumJS's standard 65-sample geographic root error formula. */
export function estimateQuantizedMeshGeometricError(maximumRadius: number, level: number): number {
  return (maximumRadius * 2 * Math.PI * 0.25) / (65 * 2) / 2 ** level;
}

/** Admit one Quantized-Mesh decode request at the Resource Worker receiving boundary. */
export function readQuantizedMeshPreparation(value: unknown): QuantizedMeshPreparationRequest {
  const raw = captureResourceFields(
    value,
    new Set(['x', 'y', 'level', 'radii', 'blob', 'heightGridSize', 'normalMode']),
    'Quantized-Mesh preparation'
  );
  const tile = readEllipsoidTileRequest({ x: raw.x, y: raw.y, level: raw.level, radii: raw.radii });
  if (!(raw.blob instanceof Blob) || raw.blob.size > 32 * 1024 * 1024) {
    throw new TypeError('Quantized-Mesh job requires a Blob <= 32 MiB.');
  }
  const heightGridSize = raw.heightGridSize;
  if (heightGridSize !== 0 && heightGridSize !== 17 && heightGridSize !== 33 && heightGridSize !== 65) {
    throw new TypeError('Invalid Quantized-Mesh heightGridSize.');
  }
  const normalMode = readTerrainNormalMode(raw.normalMode);
  return { ...tile, blob: raw.blob, heightGridSize, normalMode };
}

/** Receive one decoded Quantized-Mesh tile result across the direct Resource Worker port without copying buffers. */
export function readQuantizedMeshResult(value: unknown): QuantizedMeshResult {
  const r = captureResourceFields(
    value,
    new Set([
      'center',
      'vertices',
      'heights',
      'normals',
      'webMercatorT',
      'indices',
      'edges',
      'surfaceVertexCount',
      'minimumHeight',
      'maximumHeight',
      'skirtHeight',
      'maximumGeometricError',
      'horizonPoint',
      'referenceHeight',
      'heightGrid',
      'waterMask',
      'metadata',
    ]),
    'Quantized-Mesh result'
  );
  const count = (r.heights as Float32Array)?.length;
  if (
    !(r.heights instanceof Float32Array) ||
    !(r.vertices instanceof Float32Array) ||
    (r.normals !== undefined && (!(r.normals instanceof Float32Array) || r.normals.length !== count * 3)) ||
    !(r.webMercatorT instanceof Float32Array) ||
    (!(r.indices instanceof Uint16Array) && !(r.indices instanceof Uint32Array)) ||
    count < 3 ||
    count > 500000 ||
    r.vertices.length !== count * 5 ||
    r.webMercatorT.length !== count
  ) {
    throw new TypeError('Invalid Quantized-Mesh geometry channels.');
  }
  if (
    !Array.isArray(r.center) ||
    r.center.length !== 3 ||
    r.center.some((v) => typeof v !== 'number' || !Number.isFinite(v)) ||
    typeof r.surfaceVertexCount !== 'number' ||
    !Number.isInteger(r.surfaceVertexCount) ||
    r.surfaceVertexCount < 3 ||
    r.surfaceVertexCount > count
  ) {
    throw new TypeError('Invalid Quantized-Mesh placement or surface vertex count.');
  }
  const e = captureResourceFields(r.edges, new Set(['west', 'south', 'east', 'north']), 'Quantized-Mesh edges');
  for (const edge of [e.west, e.south, e.east, e.north]) {
    if ((!(edge instanceof Uint16Array) && !(edge instanceof Uint32Array)) || edge.length < 2) {
      throw new TypeError('Invalid Quantized-Mesh edge index stream.');
    }
  }
  for (const v of [r.minimumHeight, r.maximumHeight, r.skirtHeight, r.maximumGeometricError]) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new TypeError('Invalid Quantized-Mesh numeric metadata.');
    }
  }
  if (
    r.referenceHeight !== undefined &&
    (typeof r.referenceHeight !== 'number' || !Number.isFinite(r.referenceHeight))
  ) {
    throw new TypeError('Invalid Quantized-Mesh referenceHeight.');
  }
  if (r.heightGrid !== undefined) {
    readTerrainHeightGridData(r.heightGrid);
  }
  if (r.waterMask !== undefined && !(r.waterMask instanceof Uint8Array)) {
    throw new TypeError('Invalid Quantized-Mesh waterMask.');
  }
  if (
    r.horizonPoint !== undefined &&
    (!Array.isArray(r.horizonPoint) ||
      r.horizonPoint.length !== 3 ||
      r.horizonPoint.some((v) => typeof v !== 'number' || !Number.isFinite(v)))
  ) {
    throw new TypeError('Invalid Quantized-Mesh horizonPoint.');
  }
  return r as unknown as QuantizedMeshResult;
}

function _resolveTemplateUrl(template: string, layerUrl: string): string {
  // Preserve `{z}`, `{x}`, `{y}`, `{version}` placeholders unencoded when resolving relative paths,
  // and inherit base layer.json query parameters (such as `?key=...` tokens) when absent from the template.
  const sentinelZ = '__MZ_Z__';
  const sentinelX = '__MZ_X__';
  const sentinelY = '__MZ_Y__';
  const sentinelV = '__MZ_V__';
  const masked = template
    .replaceAll('{z}', sentinelZ)
    .replaceAll('{x}', sentinelX)
    .replaceAll('{y}', sentinelY)
    .replaceAll('{version}', sentinelV);
  const resolved = new URL(masked, layerUrl);
  const layerParams = new URL(layerUrl).searchParams;
  for (const [key, value] of layerParams) {
    if (!resolved.searchParams.has(key)) {
      resolved.searchParams.append(key, value);
    }
  }
  return resolved.href
    .replaceAll(sentinelZ, '{z}')
    .replaceAll(sentinelX, '{x}')
    .replaceAll(sentinelY, '{y}')
    .replaceAll(sentinelV, '{version}');
}

function _readCache(value: unknown): false | TerrainCacheConfiguration | undefined {
  if (value === undefined || value === true) {
    return undefined;
  }
  if (value === false) {
    return false;
  }
  const raw = captureResourceFields(value, cacheOptionFields, 'Quantized-Mesh cache');
  const policy = readCacheSourcePolicy({
    ...(raw.enabled === undefined ? {} : { enabled: raw.enabled }),
    ...(raw.ttlMs === undefined ? {} : { ttlMs: raw.ttlMs }),
  });
  return Object.freeze({
    ...(raw.id === undefined ? {} : { id: readCacheIdentifier(raw.id, 'cache.id') }),
    authPartition:
      raw.authPartition === undefined
        ? 'public'
        : readCacheIdentifier(raw.authPartition, 'cache.authPartition'),
    contentRevision:
      raw.contentRevision === undefined
        ? '1'
        : readCacheIdentifier(raw.contentRevision, 'cache.contentRevision'),
    ...(policy.enabled === undefined ? {} : { enabled: policy.enabled }),
    ...(policy.ttlMs === undefined ? {} : { ttlMs: policy.ttlMs }),
    key: readCacheKeyRules(raw.key),
  });
}

function _bool(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw new TypeError(`Quantized-Mesh ${name} must be a boolean.`);
  }
  return value;
}

function _fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}
