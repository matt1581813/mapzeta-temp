import { captureResourceFields } from '../data/ResourceRequest.js';
import { readEllipsoidRadii } from '../data/EllipsoidTile.js';
import { readCacheIdentifier } from '../data/CacheConfiguration.js';
import type { TileDiscardPolicyModule } from '../imagery/TileDiscardPolicy.js';
import type { CachePolicyReference } from '../data/CacheData.js';
import { readTilingSchemeDescriptor } from '../tiling/TilingSchemeDescriptor.js';
import type { TilingSchemeDescriptor } from '../tiling/TilingSchemeDescriptor.js';
import type { GeographicTilingScheme } from '../tiling/GeographicTilingScheme.js';
import type { WebMercatorTilingScheme } from '../tiling/WebMercatorTilingScheme.js';

/** Clone-safe URL source; only customTagsModule creates receiver-local executable callbacks. Angles are radians. */
export interface ImagerySourceConfiguration {
  readonly type: 'url-template';
  readonly url: string;
  readonly tilingScheme?: 'geographic' | 'web-mercator' | TilingSchemeDescriptor;
  readonly rectangle?: readonly [number, number, number, number];
  readonly ellipsoid?: readonly [number, number, number];
  readonly tileWidth?: number;
  readonly tileHeight?: number;
  readonly minimumLevel?: number;
  readonly maximumLevel?: number;
  readonly hasAlphaChannel?: boolean;
  readonly credit?: string;
  readonly subdomains?: string | readonly string[];
  readonly urlSchemeZeroPadding?: Readonly<Record<string, string>>;
  readonly queryParameters?: Readonly<
    Record<string, string | number | boolean | null | readonly (string | number | boolean | null)[]>
  >;
  readonly templateValues?: Readonly<Record<string, string | number>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly credentials?: RequestCredentials;
  /** Browser HTTP cache mode (RequestCache) for tile requests. */ readonly httpCache?: RequestCache;
  readonly overrideMimeType?: string;
  readonly flipY?: boolean;
  readonly premultiplyAlpha?: boolean;
  readonly skipColorSpaceConversion?: boolean;
  readonly retryAttempts?: number;
  readonly customTagsModule?: {
    readonly url: string;
    readonly exportName?: string;
    readonly options?: unknown;
  };
  /** Scene-local missing-image policy factory. Its separate readyPromise defers upload, never stable frame submission. */
  readonly tileDiscardPolicyModule?: TileDiscardPolicyModule;
  /** Persistent cache policy id. Main accepts only a policy handle from resourceCache.createCachePolicy and sends its id. */
  readonly cache?: string;
}
/** Public source input: identical to the wire configuration except cache is a policy handle. */
export type ImagerySourceOptions = Omit<ImagerySourceConfiguration, 'cache' | 'tilingScheme'> & {
  readonly cache?: CachePolicyReference;
  readonly tilingScheme?: GeographicTilingScheme | WebMercatorTilingScheme | 'geographic' | 'web-mercator';
};
/** reportTileErrors: when true, each source tile whose request/decode/preparation fails is reported once as a "tileerror" event on the layer handle (original Cesium errorEvent). Default false: Scene Worker sends nothing for tile failures. */
export interface ImageryLayerOptions {
  readonly source: ImagerySourceOptions;
  readonly show?: boolean;
  readonly alpha?: number;
  readonly reportTileErrors?: boolean;
  readonly index?: number;
  readonly signal?: AbortSignal;
}
export interface ImageryLayerConfiguration {
  readonly source: ImagerySourceConfiguration;
  readonly show: boolean;
  readonly alpha: number;
  readonly reportTileErrors: boolean;
}
export interface ImageryLayerPatch {
  readonly show?: boolean;
  readonly alpha?: number;
  readonly reportTileErrors?: boolean;
}
/** One failed source tile of one layer. x/y/level are source tiling-scheme coordinates; the tile is not retried and its area uses the closest usable ancestor. */
export interface ImageryTileError {
  readonly layer: number;
  readonly x: number;
  readonly y: number;
  readonly level: number;
  readonly name: string;
  readonly message: string;
}
/** ready means source/program prepared; actual tile convergence is the separate collection tilesLoaded flag. */
export interface ImageryLayerSnapshot {
  readonly id: number;
  readonly status: 'loading' | 'ready' | 'failed' | 'destroyed';
  readonly revision: number;
  readonly index: number;
  readonly show: boolean;
  readonly alpha: number;
  readonly error?: { readonly name: string; readonly message: string } | undefined;
}
export interface ImagerySnapshot {
  readonly layers: number;
  readonly visibleLayers: number;
  readonly pendingImages: number;
  readonly readyImages: number;
  readonly cancelledImages: number;
  /** Source tiles whose request or decode failed; each falls back to its closest usable ancestor like original Cesium. */ readonly failedImages: number;
  readonly reprojectedImages: number;
  /** Layer textures drawn across active globe tiles after fully covered lower layers are skipped. */ readonly drawnTileLayers: number;
  /** Lower layer textures skipped because upper layers on the same tile cover them. */ readonly occludedTileLayers: number;
  readonly tilesLoaded: boolean;
}
const layerFields = new Set(['source', 'show', 'alpha', 'reportTileErrors']);
const optionsFields = new Set([...layerFields, 'index', 'signal']);
const patchFields = new Set(['show', 'alpha', 'reportTileErrors']);
const tileErrorFields = new Set(['layer', 'x', 'y', 'level', 'name', 'message']);
const sourceFields = new Set([
  'type',
  'url',
  'tilingScheme',
  'rectangle',
  'ellipsoid',
  'tileWidth',
  'tileHeight',
  'minimumLevel',
  'maximumLevel',
  'hasAlphaChannel',
  'credit',
  'subdomains',
  'urlSchemeZeroPadding',
  'queryParameters',
  'templateValues',
  'headers',
  'credentials',
  'httpCache',
  'cache',
  'overrideMimeType',
  'flipY',
  'premultiplyAlpha',
  'skipColorSpaceConversion',
  'retryAttempts',
  'customTagsModule',
  'tileDiscardPolicyModule',
]);
const snapshotFields = new Set(['id', 'status', 'revision', 'index', 'show', 'alpha', 'error']);
const collectionCounts = [
  'layers',
  'visibleLayers',
  'pendingImages',
  'readyImages',
  'cancelledImages',
  'failedImages',
  'reprojectedImages',
  'drawnTileLayers',
  'occludedTileLayers',
] as const;
const collectionFields = new Set([...collectionCounts, 'tilesLoaded']);

/**
 * @param value New public layer descriptor.
 * @returns Captured wire configuration plus local-only signal and optional insertion index.
 * @throws Invalid fields, values or non-cloneable source data.
 */
export function readImageryLayerOptions(value: unknown): {
  configuration: ImageryLayerConfiguration;
  signal: AbortSignal | undefined;
  index: number | undefined;
} {
  const raw = captureResourceFields(value, optionsFields, 'imagery layer');
  const signal = raw.signal;
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new TypeError('Imagery signal must be local AbortSignal.');
  }
  return {
    configuration: _configuration(raw),
    signal: signal as AbortSignal | undefined,
    index: raw.index === undefined ? undefined : _count(raw.index),
  };
}
/**
 * @param value New command payload.
 * @returns Captured source/layer fields; source owner performs its transport/module preparation.
 * @throws Invalid new wire data.
 */
export function readImageryLayerConfiguration(value: unknown): ImageryLayerConfiguration {
  return _configuration(captureResourceFields(value, layerFields, 'imagery configuration'));
}
/**
 * @param value New partial attribute update.
 * @returns Only supplied fields.
 * @throws Invalid or empty patches.
 */
export function readImageryLayerPatch(value: unknown): ImageryLayerPatch {
  const raw = captureResourceFields(value, patchFields, 'imagery patch');
  const result: { show?: boolean; alpha?: number; reportTileErrors?: boolean } = {};
  if (raw.show !== undefined) {
    result.show = _show(raw.show);
  }
  if (raw.alpha !== undefined) {
    result.alpha = _alpha(raw.alpha);
  }
  if (raw.reportTileErrors !== undefined) {
    result.reportTileErrors = _flag(raw.reportTileErrors, 'reportTileErrors');
  }
  if (Object.keys(result).length === 0) {
    throw new TypeError('Imagery patch must provide a field.');
  }
  return result;
}
/**
 * @param value Explicit layer reply/state event.
 * @returns Checked scalar mirror.
 * @throws Malformed status, identity, attributes or error.
 */
export function readImageryLayerSnapshot(value: unknown): ImageryLayerSnapshot {
  const raw = captureResourceFields(value, snapshotFields, 'imagery state');
  const id = _count(raw.id);
  const revision = _count(raw.revision);
  const index = raw.index;
  if (id === 0 || typeof index !== 'number' || !Number.isSafeInteger(index) || index < -1) {
    throw new TypeError('Invalid imagery identity/index.');
  }
  if (
    raw.status !== 'loading' &&
    raw.status !== 'ready' &&
    raw.status !== 'failed' &&
    raw.status !== 'destroyed'
  ) {
    throw new TypeError('Invalid imagery status.');
  }
  let error: ImageryLayerSnapshot['error'];
  if (raw.error !== undefined) {
    const fields = captureResourceFields(raw.error, new Set(['name', 'message']), 'imagery error');
    if (typeof fields.name !== 'string' || typeof fields.message !== 'string') {
      throw new TypeError('Invalid imagery error.');
    }
    error = { name: fields.name, message: fields.message };
  }
  if (raw.status === 'failed' && error === undefined) {
    throw new TypeError('Failed imagery requires its actual error.');
  }
  return {
    id,
    revision,
    index,
    status: raw.status,
    show: _show(raw.show),
    alpha: _alpha(raw.alpha),
    ...(error === undefined ? {} : { error }),
  };
}
/**
 * @param value Explicit/subscribed collection scalar state.
 * @returns Checked counts and true convergence flag, never a tile-list clone.
 * @throws Malformed counters/state.
 */
export function readImagerySnapshot(value: unknown): ImagerySnapshot {
  const raw = captureResourceFields(value, collectionFields, 'imagery collection state');
  for (const name of collectionCounts) {
    _count(raw[name]);
  }
  _show(raw.tilesLoaded);
  return raw as unknown as ImagerySnapshot;
}
/**
 * @param value Scene Worker batch for subscribed layers.
 * @returns Checked per-tile failures in arrival order.
 * @throws Malformed batch.
 */
export function readImageryTileErrors(value: unknown): ImageryTileError[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError('Imagery tile errors must be a nonempty array.');
  }
  return value.map((item) => {
    const raw = captureResourceFields(item, tileErrorFields, 'imagery tile error');
    if (typeof raw.name !== 'string' || typeof raw.message !== 'string') {
      throw new TypeError('Invalid imagery tile error.');
    }
    return {
      layer: _count(raw.layer),
      x: _count(raw.x),
      y: _count(raw.y),
      level: _count(raw.level),
      name: raw.name,
      message: raw.message,
    };
  });
}
/**
 * @private Capture source identity and defaults only at layer ingress. Transport/decoder semantics stay with the existing URL source owner.
 */
function _configuration(raw: Record<string, unknown>): ImageryLayerConfiguration {
  const source = captureResourceFields(raw.source, sourceFields, 'imagery source');
  if (source.type !== 'url-template' || typeof source.url !== 'string' || source.url.length === 0) {
    throw new TypeError('Imagery source requires type=url-template and a URL.');
  }
  let descriptor: TilingSchemeDescriptor | undefined;
  if (
    source.tilingScheme !== undefined &&
    source.tilingScheme !== 'geographic' &&
    source.tilingScheme !== 'web-mercator'
  ) {
    descriptor = readTilingSchemeDescriptor(source.tilingScheme);
    if (source.ellipsoid !== undefined) {
      throw new TypeError('The tilingScheme instance owns its ellipsoid; omit source.ellipsoid.');
    }
  }
  const prepared = {
    ...source,
    ...(descriptor === undefined ? {} : { tilingScheme: descriptor }),
    ...(source.cache === undefined
      ? {}
      : { cache: readCacheIdentifier(source.cache, 'imagery source cache policy id') }),
    ...(source.rectangle === undefined ? {} : { rectangle: _rectangle(source.rectangle) }),
    ...(source.ellipsoid === undefined ? {} : { ellipsoid: readEllipsoidRadii(source.ellipsoid) }),
  };
  return {
    source: structuredClone(prepared) as unknown as ImagerySourceConfiguration,
    show: _show(raw.show ?? true),
    alpha: _alpha(raw.alpha ?? 1),
    reportTileErrors: _flag(raw.reportTileErrors ?? false, 'reportTileErrors'),
  };
}
/**
 * @private Converting wire arrays to native Rectangle must not invoke native default arguments for missing coordinates.
 */
function _rectangle(value: unknown): readonly [number, number, number, number] {
  if (
    !Array.isArray(value) ||
    value.length !== 4 ||
    value.some((item) => typeof item !== 'number' || !Number.isFinite(item)) ||
    Math.abs(value[0]) > Math.PI ||
    Math.abs(value[2]) > Math.PI ||
    Math.abs(value[1]) > Math.PI / 2 ||
    Math.abs(value[3]) > Math.PI / 2 ||
    value[1] >= value[3]
  ) {
    throw new TypeError('Imagery rectangle requires four valid radians.');
  }
  return [value[0], value[1], value[2], value[3]];
}
/**
 * @private Visibility is admitted at new configuration boundaries.
 */
function _show(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new TypeError('Imagery show must be boolean.');
  }
  return value;
}
/**
 * @private Boolean layer switches are admitted at configuration boundaries.
 */
function _flag(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw new TypeError('Imagery ' + name + ' must be boolean.');
  }
  return value;
}
/**
 * @private Layer opacity is checked once per user update, not while packing or drawing.
 */
function _alpha(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError('Imagery alpha must be between 0 and 1.');
  }
  return value;
}
/**
 * @private IDs/indices/counters enter through explicit commands or replies.
 */
function _count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('Imagery counts must be nonnegative safe integers.');
  }
  return value;
}
