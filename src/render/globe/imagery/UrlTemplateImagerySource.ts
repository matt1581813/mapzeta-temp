// URL-template evaluation adapted from Cesium UrlTemplateImageryProvider/Resource (Apache-2.0).
// Exact accepted inputs and independently executed original URLs: artifacts/migration/urlTemplateImagery/reference.
import URI from 'urijs';
import { getResourceServerKey } from '../../../shared/data/ResourceAddress.js';
import { Ellipsoid, Math as CesiumMath, Rectangle } from '@cesium/core';
import { captureResourceFields, readImageRequest } from '../../../shared/data/ResourceRequest.js';
import type {
  BitmapOptions,
  FetchRequest,
  ResourceRetryPolicy,
} from '../../../shared/data/ResourceRequest.js';
import { readRequestPriority } from '../../../shared/data/readRequestPriority.js';
import { GeographicTilingScheme } from '../../../shared/tiling/GeographicTilingScheme.js';
import { WebMercatorTilingScheme } from '../../../shared/tiling/WebMercatorTilingScheme.js';
import type { TilingScheme } from '../../../shared/tiling/TilingScheme.js';
import type { ResourceClient, ResourceOperation } from '../../resources/ResourceClient.js';
import type { CacheBinding } from '../../resources/CacheByteClient.js';
import { SourceImageCache } from './SourceImageCache.js';
import type { CachedImageryBytes } from './SourceImageCache.js';

/** Worker-local callback. Functions are created locally or by a real imported factory, never transferred as text. */
export type UrlTemplateCustomTag = (
  source: UrlTemplateImagerySource,
  x: number,
  y: number,
  level: number
) => string | number;
type Scalar = string | number | boolean | null;
type QueryValue = Scalar | readonly Scalar[];
interface ModuleReference {
  url: string;
  exportName: string;
  options: unknown;
}
interface Configuration {
  url: string;
  tilingScheme: TilingScheme;
  rectangle: Rectangle;
  tileWidth: number;
  tileHeight: number;
  minimumLevel: number;
  maximumLevel: number | undefined;
  hasAlphaChannel: boolean;
  credit: string | undefined;
  subdomains: readonly string[];
  padding: Readonly<Record<string, string>>;
  query: Readonly<Record<string, QueryValue>>;
  values: Readonly<Record<string, string | number>>;
  request: FetchRequest;
  bitmap: BitmapOptions;
  retry: ResourceRetryPolicy | undefined;
  custom: ReadonlyMap<string, UrlTemplateCustomTag>;
  module: ModuleReference | undefined;
}
interface Template {
  text: string;
  parts: (string | number)[];
  occurrences: { key: string; slot: number }[];
  keyCount: number;
}
interface Coordinates {
  x: number;
  y: number;
  level: number;
  degrees: Rectangle | undefined;
  projected: Rectangle | undefined;
}
const builtinTags = new Set([
  'x',
  'y',
  'z',
  's',
  'reverseX',
  'reverseY',
  'reverseZ',
  'westDegrees',
  'southDegrees',
  'eastDegrees',
  'northDegrees',
  'westProjected',
  'southProjected',
  'eastProjected',
  'northProjected',
  'width',
  'height',
]);
const paddingFields = new Set(['{x}', '{y}', '{z}', '{reverseX}', '{reverseY}', '{reverseZ}']);
const imageOptionFields = [
  'headers',
  'credentials',
  'httpCache',
  'overrideMimeType',
  'premultiplyAlpha',
  'skipColorSpaceConversion',
  'retryAttempts',
  'retryCallback',
] as const;
const sourceFields = new Set([
  'url',
  'tileWidth',
  'tileHeight',
  'minimumLevel',
  'maximumLevel',
  'hasAlphaChannel',
  'credit',
  'rectangle',
  'tilingScheme',
  'ellipsoid',
  'subdomains',
  'urlSchemeZeroPadding',
  'queryParameters',
  'templateValues',
  'customTags',
  'customTagsModule',
  'flipY',
  ...imageOptionFields,
]);
const operationFields = new Set(['signal', 'priority']);
const moduleFields = new Set(['url', 'exportName', 'options']);

/**
 * @internal One source-generation request prepared once for actual demand;no native operation exists until admission.
 */
export interface PreparedImageryImageRequest {
  readonly request: FetchRequest;
  readonly serverKey: string | undefined;
  readonly priority: number;
  readonly revision: number;
}

/** Source-owned URL metadata, request cancellation and immutable transport; decoding/cache/admission remain with the existing ResourceClient. */
export class UrlTemplateImagerySource {
  readonly tilingScheme: TilingScheme;
  readonly rectangle: Rectangle;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly minimumLevel: number;
  readonly maximumLevel: number | undefined;
  readonly hasAlphaChannel: boolean;
  readonly credit: string | undefined;
  private readonly _resources: ResourceClient;
  private readonly _configuration: Configuration;
  private readonly _custom: ReadonlyMap<string, UrlTemplateCustomTag>;
  private readonly _pending = new Map<number, ResourceOperation<ImageBitmap>>();
  private _template: Template;
  private _rawUrl: string;
  private _revision = 0;
  private _templateParses = 1;
  private _closed = false;
  private _cache: SourceImageCache | undefined;
  /**
   * @private Configuration/callback output has already passed its receiving boundaries before a source owns requests.
   */
  private constructor(
    resources: ResourceClient,
    configuration: Configuration,
    custom: ReadonlyMap<string, UrlTemplateCustomTag>
  ) {
    this._resources = resources;
    this._configuration = configuration;
    this._custom = custom;
    this._rawUrl = configuration.url;
    this.tilingScheme = configuration.tilingScheme;
    this.rectangle = configuration.rectangle;
    this.tileWidth = configuration.tileWidth;
    this.tileHeight = configuration.tileHeight;
    this.minimumLevel = configuration.minimumLevel;
    this.maximumLevel = configuration.maximumLevel;
    this.hasAlphaChannel = configuration.hasAlphaChannel;
    this.credit = configuration.credit;
    this._template = this._compile(configuration.url);
  }
  /**
   * Prepare one URL source and optional real Worker-local custom-tag module without loading any tile.
   * @param resources Existing same-Scene direct resource client.
   * @param options URL/tiling/range/coverage/dimensions, source attribution, subdomains/padding/query/template data, stable HTTP/decode/retry settings and optional local callbacks or customTagsModule {url,exportName="createTags",options}.
   * @param signal Optional local creation cancellation; source lifetime afterward is controlled by destroy.
   * @returns Ready source with parsed template and captured settings; creation does not mean a map is loaded.
   * @throws Error for invalid input, cancelled/closed ownership, module import/export failure or invalid callback tables.
   */
  static async create(
    resources: ResourceClient,
    options: unknown,
    signal?: AbortSignal
  ): Promise<UrlTemplateImagerySource> {
    if (signal !== undefined && !(signal instanceof AbortSignal)) {
      throw new TypeError('Source creation signal must be an AbortSignal.');
    }
    const configuration = _capture(options);
    _creationActive(resources, signal);
    let tags = configuration.custom;
    if (configuration.module !== undefined) {
      const reference = configuration.module;
      const url = resources.resolveRequest({ ...configuration.request, url: reference.url }).url;
      const namespace: unknown = await import(url);
      _creationActive(resources, signal);
      const factory = (namespace as Record<string, unknown>)[reference.exportName];
      if (typeof factory !== 'function') {
        throw new TypeError('Custom-tag module export must be a factory function.');
      }
      const result: unknown = await factory(reference.options);
      _creationActive(resources, signal);
      tags = _customTags(result);
    }
    return new UrlTemplateImagerySource(resources, configuration, tags);
  }
  /** Public original-style URL text includes captured query/template values; tile-specific values are supplied only by buildImageUrl. */
  get url(): string {
    return this._template.text;
  }
  /** Explicit scalar inspection only; no frame-time source mirror, tile list or remote query. */
  get diagnostics() {
    return {
      pending: this._pending.size,
      closed: this._closed,
      revision: this._revision,
      templateParses: this._templateParses,
    };
  }
  /** Actual source lifetime, read only at explicit preparation/registration boundaries. */
  get closed(): boolean {
    return this._closed;
  }
  /**
   * @internal
   * @param binding Actual same-Scene registered cache source.
   * @returns No value; active sources cannot be rebound to another cache identity.
   * @throws Actual retired/rebound ownership error.
   */
  bindPersistentCache(binding: CacheBinding): void {
    this._active();
    if (this._cache !== undefined) {
      throw new Error('An active imagery source cannot be rebound to a persistent cache.');
    }
    this._cache = new SourceImageCache(this._resources, binding);
  }
  /**
   * @internal
   * @param image Caller-owned bitmap.
   * @returns Its transferred tracked byte lease for GPU publication, or undefined on the uncached/untracked path.
   */
  takeCachedBytes(image: ImageBitmap): CachedImageryBytes | undefined {
    return this._cache?.takeBytes(image);
  }
  /**
   * @internal
   * @returns No value; an actual native source invalidation revokes this request generation while preserving the same source/configuration owner.
   */
  invalidateCache(): void {
    this._revision++;
    for (const operation of this._pending.values()) {
      operation.cancel();
    }
  }
  /**
   * @param x New source tile X.
   * @param y New north-to-south tile Y.
   * @param level New source tile level (0—30).
   * @returns Original-compatible unbased URL, without network I/O; rectangles do not renumber tiles.
   * @throws Error for invalid address or closed ownership.
   */
  buildImageUrl(x: number, y: number, level: number): string {
    this._active();
    this._address(x, y, level);
    return this._format(x, y, level);
  }
  /**
   * Request one independently owned bitmap using the real resource channel and existing sharing/retry/publication.
   * @param x Tile X.
   * @param y Tile Y.
   * @param level Tile depth.
   * @param options Optional local signal and waiting priority; stable source transport/decoder flags are not recaptured here.
   * @returns Existing native operation identity with a source-owned result boundary; caller closes a successfully delivered bitmap.
   * @throws Error for invalid new address/options, closed/capacity failure or actual native loading error via the returned Promise.
   */
  requestImage(x: number, y: number, level: number, options: unknown = {}): ResourceOperation<ImageBitmap> {
    return this.requestPreparedImage(this.prepareImageRequest(x, y, level, options));
  }
  /**
   * @internal Capture a new tile request at its input boundary,once even when native admission must wait.
   * @param x New source tile X.
   * @param y New source tile Y.
   * @param level New source tile level.
   * @param options Local signal and priority;custom URL tags run only at this preparation boundary.
   * @returns Prepared immutable-by-ownership transport,host and source revision;no fetch,clone or native slot starts here.
   * @throws Actual invalid input or retired source failure.
   */
  prepareImageRequest(
    x: number,
    y: number,
    level: number,
    options: unknown = {}
  ): PreparedImageryImageRequest {
    this._active();
    this._address(x, y, level);
    const raw = captureResourceFields(options, operationFields, 'imagery tile request');
    const signal = raw.signal;
    if (signal !== undefined && !(signal instanceof AbortSignal)) {
      throw new TypeError('Image tile signal must be an AbortSignal.');
    }
    const priority = readRequestPriority(raw.priority);
    const revision = this._revision;
    const url = this._format(x, y, level);
    const configuration = this._configuration;
    const request = this._resources.resolveRequest({
      ...configuration.request,
      url,
      signal: signal as AbortSignal | undefined,
    });
    return { request, serverKey: getResourceServerKey(request.url), priority, revision };
  }
  /**
   * @internal Start a prepared same-source request after actual capacity becomes available.
   * @param prepared Source-owned request captured once before waiting;schema/address/URL are not recaptured.
   * @returns Original independent result/cancel/priority operation,including unchanged cache and native sharing semantics.
   * @throws Actual retired or changed source generation,or original transport/native error.
   */
  requestPreparedImage(prepared: PreparedImageryImageRequest): ResourceOperation<ImageBitmap> {
    this._active();
    const { request, priority, revision } = prepared;
    const configuration = this._configuration;
    // A real URL/cache generation may change while content waits outside native admission.
    if (revision !== this._revision) {
      throw new DOMException('Imagery source changed before request admission.', 'AbortError');
    }
    const child =
      this._cache === undefined
        ? this._resources.imagePrepared(
            request,
            configuration.bitmap,
            request.url,
            priority,
            configuration.retry
          )
        : this._cache.requestImage(request, configuration.bitmap, priority, configuration.retry);
    this._pending.set(child.id, child);
    // A URL update/destroy may run after native completion but before this Promise callback. Close that old bitmap at publication; no frame polling or extra message is needed.
    const promise = child.promise.then(
      (bitmap) => {
        this._pending.delete(child.id);
        if (this._closed || this._revision !== revision) {
          this._cache?.takeBytes(bitmap)?.release();
          bitmap.close();
          throw new DOMException('Imagery source changed before bitmap delivery.', 'AbortError');
        }
        return bitmap;
      },
      (error) => {
        this._pending.delete(child.id);
        throw error;
      }
    );
    return Object.freeze({ id: child.id, promise, cancel: child.cancel, setPriority: child.setPriority });
  }
  /**
   * @param url New backing URL; existing source transport/query/template settings remain stable.
   * @returns No value; atomically reparse then cancel only this source's old requests. Equal raw URLs do no work.
   * @throws Error for invalid new URL or closed ownership, leaving the previous URL intact.
   */
  setUrl(url: string): void {
    this._active();
    _url(url);
    if (url === this._rawUrl) {
      return;
    }
    const template = this._compile(url);
    this._template = template;
    this._rawUrl = url;
    this._revision++;
    this._templateParses++;
    for (const operation of this._pending.values()) {
      operation.cancel();
    }
  }
  /** Close only this source's logical requests, retaining the shared client and unrelated source subscribers.
   * @returns No value; late native work keeps its existing real credits.
   */
  destroy(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._revision++;
    for (const operation of this._pending.values()) {
      operation.cancel();
    }
    this._cache?.destroy();
  }
  /**
   * @private Actual source/client lifetime, not a repeated configuration check.
   */
  private _active(): void {
    if (this._closed || !this._resources.active) {
      throw new Error('Imagery source/resource connection was closed.');
    }
  }
  /**
   * @private New direct calls admit one address. Selection consumers must not call this method for already loaded stable tiles each frame.
   */
  private _address(x: number, y: number, level: number): void {
    if (
      !Number.isInteger(level) ||
      level < 0 ||
      level > 30 ||
      !Number.isInteger(x) ||
      x < 0 ||
      x >= this.tilingScheme.getNumberOfXTilesAtLevel(level) ||
      !Number.isInteger(y) ||
      y < 0 ||
      y >= this.tilingScheme.getNumberOfYTilesAtLevel(level)
    ) {
      throw new TypeError("Imagery tile address is outside this source's 0—30 tiling domain.");
    }
  }
  /**
   * @private Parse only at creation/backing-URL changes. Duplicate occurrences share one final replacement value but still evaluate once per occurrence, as the original provider does.
   */
  private _compile(url: string): Template {
    const text = _baseUrl(url, this._configuration.query, this._configuration.values);
    const parts: (string | number)[] = [];
    const occurrences: { key: string; slot: number }[] = [];
    const slots = new Map<string, number>();
    const pattern = /{[^}]+}/g;
    let offset = 0;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      parts.push(text.slice(offset, match.index));
      const key = match[0].slice(1, -1);
      if (builtinTags.has(key) || this._custom.has(key)) {
        let slot = slots.get(key);
        if (slot === undefined) {
          slot = slots.size;
          slots.set(key, slot);
        }
        parts.push(slot);
        occurrences.push({ key, slot });
      } else {
        parts.push(match[0]);
      }
      offset = match.index + match[0].length;
    }
    parts.push(text.slice(offset));
    return { text, parts, occurrences, keyCount: slots.size };
  }
  /**
   * @private Per-request rectangles/values are independent so another request cannot overwrite a callback's coordinate context. This runs only for actual source demand, never stable render frames.
   */
  private _format(x: number, y: number, level: number): string {
    const template = this._template;
    const values: string[] = new Array(template.keyCount);
    const coordinates: Coordinates = { x, y, level, degrees: undefined, projected: undefined };
    for (const occurrence of template.occurrences) {
      values[occurrence.slot] = encodeURIComponent(String(this._evaluate(occurrence.key, coordinates)));
    }
    let result = '';
    for (const part of template.parts) {
      result += typeof part === 'number' ? values[part] : part;
    }
    return result;
  }
  /**
   * @private Evaluate prepared built-in identity or an explicitly local application callback; no dynamic frame configuration dispatch.
   */
  private _evaluate(key: string, coordinates: Coordinates): string | number {
    const { x, y, level } = coordinates;
    switch (key) {
      case 'x':
        return this._pad('{x}', x);
      case 'y':
        return this._pad('{y}', y);
      case 'z':
        return this._pad('{z}', level);
      case 'reverseX':
        return this._pad('{reverseX}', this.tilingScheme.getNumberOfXTilesAtLevel(level) - x - 1);
      case 'reverseY':
        return this._pad('{reverseY}', this.tilingScheme.getNumberOfYTilesAtLevel(level) - y - 1);
      case 'reverseZ':
        return this._pad(
          '{reverseZ}',
          this.maximumLevel !== undefined && level < this.maximumLevel ? this.maximumLevel - level - 1 : level
        );
      case 's':
        return this._configuration.subdomains[(x + y + level) % this._configuration.subdomains.length]!;
      case 'width':
        return this.tileWidth;
      case 'height':
        return this.tileHeight;
      case 'westDegrees':
      case 'southDegrees':
      case 'eastDegrees':
      case 'northDegrees': {
        let rectangle = coordinates.degrees;
        if (rectangle === undefined) {
          rectangle = this.tilingScheme.tileXYToRectangle(x, y, level);
          rectangle.west = CesiumMath.toDegrees(rectangle.west);
          rectangle.south = CesiumMath.toDegrees(rectangle.south);
          rectangle.east = CesiumMath.toDegrees(rectangle.east);
          rectangle.north = CesiumMath.toDegrees(rectangle.north);
          coordinates.degrees = rectangle;
        }
        return key === 'westDegrees'
          ? rectangle.west
          : key === 'southDegrees'
            ? rectangle.south
            : key === 'eastDegrees'
              ? rectangle.east
              : rectangle.north;
      }
      case 'westProjected':
      case 'southProjected':
      case 'eastProjected':
      case 'northProjected': {
        const rectangle =
          coordinates.projected ??
          (coordinates.projected = this.tilingScheme.tileXYToNativeRectangle(x, y, level));
        return key === 'westProjected'
          ? rectangle.west
          : key === 'southProjected'
            ? rectangle.south
            : key === 'eastProjected'
              ? rectangle.east
              : rectangle.north;
      }
      default: {
        const value = this._custom.get(key)!(this, x, y, level);
        if (typeof value !== 'string' && typeof value !== 'number') {
          throw new TypeError(`Custom imagery tag ${key} must return a string or number.`);
        }
        return value;
      }
    }
  }
  /**
   * @private Original zero-padding width is the supplied string length, not a requirement that its contents are zeros.
   */
  private _pad(key: string, value: number): string {
    const text = String(value);
    const padding = this._configuration.padding[key];
    return padding === undefined ? text : text.padStart(padding.length, '0');
  }
}

/**
 * @private Admit source configuration once; factories receive captured values before the first native import await.
 */
function _capture(value: unknown): Configuration {
  const raw = captureResourceFields(value, sourceFields, 'URL imagery source');
  const url = _url(raw.url);
  const tileWidth = _positive(raw.tileWidth ?? 256, 'tileWidth');
  const tileHeight = _positive(raw.tileHeight ?? 256, 'tileHeight');
  const minimumLevel = _level(raw.minimumLevel ?? 0);
  const maximumLevel =
    raw.maximumLevel === undefined || raw.maximumLevel === null ? undefined : _level(raw.maximumLevel);
  if (maximumLevel !== undefined && maximumLevel < minimumLevel) {
    throw new TypeError('maximumLevel must not be below minimumLevel.');
  }
  let tilingScheme: TilingScheme;
  if (raw.tilingScheme === undefined) {
    if (raw.ellipsoid !== undefined && !(raw.ellipsoid instanceof Ellipsoid)) {
      throw new TypeError('Source ellipsoid must be a native core Ellipsoid.');
    }
    tilingScheme = new WebMercatorTilingScheme(
      raw.ellipsoid === undefined ? {} : { ellipsoid: raw.ellipsoid as Ellipsoid }
    );
  } else {
    if (
      !(raw.tilingScheme instanceof GeographicTilingScheme) &&
      !(raw.tilingScheme instanceof WebMercatorTilingScheme)
    ) {
      throw new TypeError('Source tilingScheme must be geographic or Web Mercator.');
    }
    tilingScheme = raw.tilingScheme;
  }
  let rectangle: Rectangle;
  if (raw.rectangle === undefined) {
    rectangle = Rectangle.clone(tilingScheme.rectangle);
  } else {
    const input = raw.rectangle;
    if (
      !(input instanceof Rectangle) ||
      !Number.isFinite(input.west) ||
      !Number.isFinite(input.south) ||
      !Number.isFinite(input.east) ||
      !Number.isFinite(input.north) ||
      Math.abs(input.west) > Math.PI ||
      Math.abs(input.east) > Math.PI ||
      Math.abs(input.south) > Math.PI / 2 ||
      Math.abs(input.north) > Math.PI / 2 ||
      input.width <= 0 ||
      input.height <= 0
    ) {
      throw new TypeError('Source rectangle requires a valid core Rectangle in radians.');
    }
    const intersection = Rectangle.intersection(input, tilingScheme.rectangle);
    if (intersection === undefined) {
      throw new TypeError('Source rectangle has no tiling-scheme coverage.');
    }
    rectangle = intersection;
  }
  const hasAlphaChannel = raw.hasAlphaChannel ?? true;
  if (typeof hasAlphaChannel !== 'boolean') {
    throw new TypeError('hasAlphaChannel must be boolean.');
  }
  if (raw.credit !== undefined && typeof raw.credit !== 'string') {
    throw new TypeError('Source credit must be a string.');
  }
  const subdomainInput = raw.subdomains;
  const subdomains =
    typeof subdomainInput === 'string'
      ? subdomainInput.length === 0
        ? ['a', 'b', 'c']
        : subdomainInput.split('')
      : subdomainInput === undefined
        ? ['a', 'b', 'c']
        : subdomainInput;
  if (
    !Array.isArray(subdomains) ||
    subdomains.length === 0 ||
    subdomains.some((value) => typeof value !== 'string' || value.length === 0)
  ) {
    throw new TypeError('Source subdomains must be a nonempty string or string array.');
  }
  const padding: Record<string, string> = Object.create(null);
  if (raw.urlSchemeZeroPadding !== undefined) {
    const entries = captureResourceFields(raw.urlSchemeZeroPadding, paddingFields, 'source zero padding');
    for (const [key, width] of Object.entries(entries)) {
      if (typeof width !== 'string' || width.length === 0) {
        throw new TypeError('Source zero-padding values must be nonempty strings.');
      }
      padding[key] = width;
    }
  }
  const query = _query(raw.queryParameters);
  const values = _values(raw.templateValues);
  const custom = _customTags(raw.customTags ?? {});
  let module: ModuleReference | undefined;
  if (raw.customTagsModule !== undefined) {
    if (custom.size !== 0) {
      throw new TypeError('Choose local customTags or customTagsModule, not both.');
    }
    const reference = captureResourceFields(raw.customTagsModule, moduleFields, 'custom tag module');
    const name = reference.exportName ?? 'createTags';
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError('Tag module exportName must be nonempty.');
    }
    module = { url: _url(reference.url), exportName: name, options: structuredClone(reference.options) };
  }
  const image: Record<string, unknown> = { url, flipY: raw.flipY ?? true };
  for (const name of imageOptionFields) {
    if (raw[name] !== undefined) {
      image[name === 'httpCache' ? 'cache' : name] = raw[name];
    }
  }
  const prepared = readImageRequest(image);
  return {
    url,
    tilingScheme,
    rectangle: Object.freeze(rectangle),
    tileWidth,
    tileHeight,
    minimumLevel,
    maximumLevel,
    hasAlphaChannel,
    credit: raw.credit as string | undefined,
    subdomains: Object.freeze(subdomains.slice()) as readonly string[],
    padding: Object.freeze(padding),
    query,
    values,
    request: prepared.request,
    bitmap: prepared.bitmap,
    retry: prepared.retry,
    custom,
    module,
  };
}
/**
 * @private Nonempty source/module URL strings are checked at creation/change; actual absolute resolution stays with the connection's page environment.
 */
function _url(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('Source URL must be a nonempty string.');
  }
  return value;
}
/**
 * @private Source dimensions are immutable positive entry values, not frame parameters.
 */
function _positive(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`Source ${name} must be a positive safe integer.`);
  }
  return value;
}
/**
 * @private Match the admitted engine tile-address envelope; an omitted maximum retains the original reverseZ meaning.
 */
function _level(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 30) {
    throw new TypeError('Source levels must be integers from 0 through 30.');
  }
  return value;
}
/**
 * @private Validate application callback tables only at their local/module factory boundary.
 */
function _customTags(value: unknown): ReadonlyMap<string, UrlTemplateCustomTag> {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('Source customTags must be a callback record.');
  }
  const entries = captureResourceFields(
    value,
    new Set(Object.getOwnPropertyNames(value)),
    'source custom tags'
  );
  const tags = new Map<string, UrlTemplateCustomTag>();
  for (const [name, callback] of Object.entries(entries)) {
    if (name.length === 0 || typeof callback !== 'function') {
      throw new TypeError('Custom-tag values must be local functions.');
    }
    tags.set(name, callback as UrlTemplateCustomTag);
  }
  return tags;
}
/**
 * @private Capture scalar query configuration once, retaining original repeated-query values and insertion order.
 */
function _query(value: unknown): Readonly<Record<string, QueryValue>> {
  if (value === undefined) {
    return Object.freeze({});
  }
  if (value === null || typeof value !== 'object') {
    throw new TypeError('Source queryParameters must be a data record.');
  }
  const raw = captureResourceFields(
    value,
    new Set(Object.getOwnPropertyNames(value)),
    'source query parameters'
  );
  const result: Record<string, QueryValue> = Object.create(null);
  for (const [name, input] of Object.entries(raw)) {
    const values = Array.isArray(input) ? input : [input];
    for (const item of values) {
      if (
        item !== null &&
        typeof item !== 'string' &&
        typeof item !== 'boolean' &&
        (typeof item !== 'number' || !Number.isFinite(item))
      ) {
        throw new TypeError('Query parameters must contain finite scalar values.');
      }
    }
    result[name] = Array.isArray(input)
      ? (Object.freeze(input.slice()) as readonly Scalar[])
      : (input as Scalar);
  }
  return Object.freeze(result);
}
/**
 * @private Static template replacements are captured separately from per-tile callbacks and encoded only once.
 */
function _values(value: unknown): Readonly<Record<string, string | number>> {
  if (value === undefined) {
    return Object.freeze({});
  }
  if (value === null || typeof value !== 'object') {
    throw new TypeError('Source templateValues must be a data record.');
  }
  const raw = captureResourceFields(
    value,
    new Set(Object.getOwnPropertyNames(value)),
    'source template values'
  );
  for (const item of Object.values(raw)) {
    if (typeof item !== 'string' && (typeof item !== 'number' || !Number.isFinite(item))) {
      throw new TypeError('Static template values must be strings or finite numbers.');
    }
  }
  return Object.freeze(raw) as Readonly<Record<string, string | number>>;
}
/**
 * @private Original Resource query/static-template normalization runs only when compiling a new source URL. Fragments never identify fetched image bytes.
 */
function _baseUrl(
  url: string,
  query: Readonly<Record<string, QueryValue>>,
  values: Readonly<Record<string, string | number>>
): string {
  const fragment = url.indexOf('#');
  const address = fragment < 0 ? url : url.slice(0, fragment);
  const question = address.indexOf('?');
  const base = question < 0 ? address : address.slice(0, question);
  const parameters: Record<string, unknown> = Object.assign(
    Object.create(null),
    question < 0 ? {} : URI.parseQuery(address.slice(question + 1))
  );
  for (const [name, value] of Object.entries(query)) {
    if (Object.hasOwn(parameters, name)) {
      const previous = parameters[name];
      parameters[name] = [
        ...(Array.isArray(previous) ? previous : [previous]),
        ...(Array.isArray(value) ? value : [value]),
      ];
    } else {
      parameters[name] = value;
    }
  }
  const suffix = URI.buildQuery(parameters);
  const text = (base + (suffix.length === 0 ? '' : '?' + suffix)).replace(/%7B/gi, '{').replace(/%7D/gi, '}');
  return text.replace(/{([^}]+)}/g, (full: string, key: string) =>
    Object.hasOwn(values, key) ? encodeURIComponent(String(values[key])) : full
  );
}
/**
 * @private Native module import/factory awaits may cross actual creation cancellation or shared channel retirement.
 */
function _creationActive(resources: ResourceClient, signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new DOMException('Imagery source creation was aborted.', 'AbortError');
  }
  if (!resources.active) {
    throw new Error('Imagery source resource connection is closed.');
  }
}
