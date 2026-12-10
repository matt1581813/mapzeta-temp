/** Native response representation; empty spelling preserves the original text default. */
export type ResourceResponseType =
  '' | 'arraybuffer' | 'weather-volume' | 'blob' | 'text' | 'json' | 'document';
/** Captured request data, used by actual network owners; no queue, retry or global fetch replacement. */
export interface FetchRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>> | undefined;
  readonly body: BodyInit | null | undefined;
  readonly credentials: RequestCredentials;
  readonly responseType: ResourceResponseType;
  readonly signal: AbortSignal | undefined;
  readonly overrideMimeType: string | undefined;
  readonly cache: RequestCache | undefined;
  readonly includeResponseMetadata: boolean;
}
/** Opt-in metadata envelope; ordinary requests keep their original decoded body result. */
export interface ResponseMetadata<T = unknown> {
  readonly body: T;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
}
/** Immutable facts passed only to a Scene-local retry callback after an actual failed attempt. */
export interface ResourceRetryContext {
  readonly url: string;
  readonly retryCount: number;
  readonly retryAttempts: number;
}
/** Prepared local policy; functions and retry counts never enter the native Resource Worker packet. */
export interface ResourceRetryPolicy {
  readonly retryAttempts: number;
  readonly retryCallback: (context: ResourceRetryContext, error: unknown) => boolean | Promise<boolean>;
}

/**
 * @internal
 * @param a Already-admitted GET Blob transport.
 * @param b Another admitted transport.
 * @returns Exact transport compatibility for an explicit sharing key; no frame serialization or input validation.
 */
export function sameBlobTransport(a: FetchRequest, b: FetchRequest): boolean {
  if (
    a.url !== b.url ||
    a.credentials !== b.credentials ||
    a.cache !== b.cache ||
    a.overrideMimeType !== b.overrideMimeType ||
    a.includeResponseMetadata !== b.includeResponseMetadata
  ) {
    return false;
  }
  if (a.headers === b.headers) {
    return true;
  }
  if (a.headers === undefined || b.headers === undefined) {
    return false;
  }
  const names = Object.keys(a.headers);
  if (names.length !== Object.keys(b.headers).length) {
    return false;
  }
  for (const name of names) {
    if (a.headers[name] !== b.headers[name]) {
      return false;
    }
  }
  return true;
}

/** HTTP/network failure facts preserved independently of the main-thread Cesium compatibility shell. */
export class ResourceRequestError extends Error {
  readonly statusCode: number | undefined;
  readonly response: unknown;
  readonly responseHeaders: Readonly<Record<string, string>> | undefined;
  /**
   * @param statusCode Actual HTTP status, absent on a native network failure.
   * @param response Body decoded with the requested representation.
   * @param responseHeaders Actual server headers.
   * @param cause Optional native network failure retained locally.
   */
  constructor(
    statusCode?: number,
    response?: unknown,
    responseHeaders?: Readonly<Record<string, string>>,
    cause?: unknown
  ) {
    super(
      statusCode === undefined
        ? 'Resource network request failed.'
        : `Resource request failed with HTTP ${statusCode}.`,
      cause === undefined ? undefined : { cause }
    );
    this.name = 'ResourceRequestError';
    this.statusCode = statusCode;
    this.response = response;
    this.responseHeaders = responseHeaders;
  }
}

const fields = new Set([
  'url',
  'method',
  'headers',
  'body',
  'credentials',
  'responseType',
  'signal',
  'overrideMimeType',
  'cache',
  'includeResponseMetadata',
]);
const fetchOperationFields = new Set([...fields, 'shareKey', 'retryAttempts', 'retryCallback']);
const responseTypes = new Set(['', 'arraybuffer', 'weather-volume', 'blob', 'text', 'json', 'document']);
const cacheModes = new Set(['default', 'no-store', 'reload', 'no-cache', 'force-cache', 'only-if-cached']);
const credentialsModes = new Set(['same-origin', 'include', 'omit']);

/**
 * Capture new request configuration at its receiving boundary before a native await.
 * @param value Own data fields url/method/headers/body/credentials/responseType/signal/MIME/cache/metadata.
 * @returns Prepared scalar options and a detached header map. Body/URL admission remains the native Fetch boundary.
 * @throws TypeError for malformed/executable options, unsupported response/cache/credentials or headers.
 */
export function readFetchRequest(value: unknown): FetchRequest {
  return prepareFetchRequest(captureResourceFields(value, fields, 'request'));
}

/**
 * Admit Scene-local sharing/retry metadata without sending it to the native HTTP transport.
 * Modification: Codex, 2026-10-28; finite retry policy is captured once and remains receiver-local.
 * @param value New Fetch fields plus optional shareKey, retryAttempts=0 and synchronous/asynchronous retryCallback.
 * @returns Prepared Fetch configuration, explicit in-flight identity and optional local policy. Sharing is limited to body-free GET Blob work.
 * @throws TypeError for malformed fields/keys or an attempt to share side-effecting/non-Blob work.
 */
export function readFetchOperation(value: unknown): {
  readonly request: FetchRequest;
  readonly shareKey: string | undefined;
  readonly retry: ResourceRetryPolicy | undefined;
} {
  const raw = captureResourceFields(value, fetchOperationFields, 'request');
  const request = prepareFetchRequest(raw);
  const shareKey = _sharingKey(raw.shareKey);
  const retry = _retryPolicy(raw);
  if (shareKey !== undefined) {
    if (
      request.method !== 'GET' ||
      request.responseType !== 'blob' ||
      (request.body !== undefined && request.body !== null)
    ) {
      throw new TypeError('Shared Fetch requires a body-free GET Blob request.');
    }
  }
  return { request, shareKey, retry };
}

/**
 * @internal
 * @param raw Own data fields already captured by this request boundary or the image boundary.
 * @returns Checked request values without repeating record capture.
 * @throws TypeError for invalid new field values.
 */
export function prepareFetchRequest(raw: Readonly<Record<string, unknown>>): FetchRequest {
  if (typeof raw.url !== 'string' || raw.url.length === 0) {
    throw new TypeError('request.url must be a nonempty string.');
  }
  const method = raw.method ?? 'GET';
  const responseType = raw.responseType ?? '';
  const credentials = raw.credentials ?? 'same-origin';
  if (typeof method !== 'string' || method.length === 0) {
    throw new TypeError('request.method must be a nonempty string.');
  }
  if (typeof responseType !== 'string' || !responseTypes.has(responseType)) {
    throw new TypeError('Unsupported Fetch responseType.');
  }
  if (typeof credentials !== 'string' || !credentialsModes.has(credentials)) {
    throw new TypeError('Unsupported Fetch credentials mode.');
  }
  if (raw.cache !== undefined && (typeof raw.cache !== 'string' || !cacheModes.has(raw.cache))) {
    throw new TypeError('Unsupported Fetch cache mode.');
  }
  if (raw.overrideMimeType !== undefined && typeof raw.overrideMimeType !== 'string') {
    throw new TypeError('request.overrideMimeType must be a string.');
  }
  if (raw.includeResponseMetadata !== undefined && typeof raw.includeResponseMetadata !== 'boolean') {
    throw new TypeError('includeResponseMetadata must be boolean.');
  }
  if (raw.signal !== undefined && !(raw.signal instanceof AbortSignal)) {
    throw new TypeError('request.signal must be a local AbortSignal.');
  }
  let headers: Readonly<Record<string, string>> | undefined;
  if (raw.headers instanceof Headers) {
    headers = Object.freeze(Object.fromEntries(raw.headers));
  } else if (raw.headers !== undefined) {
    const input = raw.headers;
    if (input === null || typeof input !== 'object') {
      throw new TypeError('request.headers must be Headers or a string data record.');
    }
    const captured = captureResourceFields(
      input,
      new Set(Object.getOwnPropertyNames(input)),
      'request.headers'
    );
    for (const item of Object.values(captured)) {
      if (typeof item !== 'string') {
        throw new TypeError('request header values must be strings.');
      }
    }
    headers = Object.freeze(captured as Record<string, string>);
  }
  return Object.freeze({
    url: raw.url,
    method: method.toUpperCase(),
    headers,
    body: raw.body as BodyInit | null | undefined,
    credentials: credentials as RequestCredentials,
    responseType: responseType as ResourceResponseType,
    signal: raw.signal as AbortSignal | undefined,
    overrideMimeType: raw.overrideMimeType as string | undefined,
    cache: raw.cache as RequestCache | undefined,
    includeResponseMetadata: raw.includeResponseMetadata === true,
  });
}

/**
 * @internal
 * @param value New unknown request/protocol data.
 * @param allowed Allowed own data fields.
 * @param path Receiving boundary context.
 * @returns Captured primitive/opaque field values without running getters.
 * @throws TypeError for executable/unsupported fields.
 */
export function captureResourceFields(
  value: unknown,
  allowed: ReadonlySet<string>,
  path: string
): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) ||
    Object.getOwnPropertySymbols(value).length !== 0
  ) {
    throw new TypeError(`${path} must be a plain data record.`);
  }
  const result: Record<string, unknown> = {};
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!allowed.has(name) || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`${path}.${name} must be a supported data property.`);
    }
    Object.defineProperty(result, name, { enumerable: true, value: descriptor.value as unknown });
  }
  return result;
}

/** Native image decoder settings prepared once from public Boolean configuration. */
export interface BitmapOptions {
  readonly imageOrientation: 'none' | 'flipY';
  readonly premultiplyAlpha: 'none' | 'premultiply';
  readonly colorSpaceConversion: 'none' | 'default';
}
const decodeFields = new Set(['flipY', 'premultiplyAlpha', 'skipColorSpaceConversion', 'signal', 'shareKey']);
const imageFields = new Set(
  [...fields]
    .filter((field) => field !== 'responseType' && field !== 'includeResponseMetadata')
    .concat([
      'flipY',
      'premultiplyAlpha',
      'skipColorSpaceConversion',
      'shareKey',
      'retryAttempts',
      'retryCallback',
    ])
);
const nativeBitmapFields = new Set(['imageOrientation', 'premultiplyAlpha', 'colorSpaceConversion']);
const modelFields = new Set(
  [...fields]
    .filter((field) => field !== 'responseType' && field !== 'includeResponseMetadata')
    .concat(['shareKey', 'retryAttempts', 'retryCallback'])
);

/**
 * Admit a new model source GET once while retaining receiver-local sharing/retry metadata.
 * @param value URL, optional GET fields/local signal/shareKey/retry settings; HTTP bodies and non-GET methods are outside model loading.
 * @returns Prepared Blob transport and local policies, never an executable native packet.
 * @throws TypeError for malformed fields or a side-effecting model request.
 */
export function readModelRequest(value: unknown): {
  readonly request: FetchRequest;
  readonly shareKey: string | undefined;
  readonly retry: ResourceRetryPolicy | undefined;
} {
  const raw = captureResourceFields(value, modelFields, 'model request');
  const request = prepareFetchRequest({ ...raw, responseType: 'blob', includeResponseMetadata: false });
  if (request.method !== 'GET' || (request.body !== undefined && request.body !== null)) {
    throw new TypeError('Model source loading requires a body-free GET request.');
  }
  return { request, shareKey: _sharingKey(raw.shareKey), retry: _retryPolicy(raw) };
}

/**
 * Capture image network/decode/sharing configuration once at the Scene receiving boundary.
 * Modification: Codex, 2026-10-28; shareKey remains Scene-local and shared remote work is restricted to body-free GET.
 * Modification: Codex, 2026-10-28; retry policy stays Scene-local and covers the remote image operation's native failures.
 * @param value New image URL/request, decode flags and optional content-revision shareKey.
 * @returns Checked Fetch fields, native settings and local sharing identity, captured before native asynchronous work.
 * @throws TypeError for malformed configuration or side-effecting shared image requests.
 */
export function readImageRequest(value: unknown): {
  readonly request: FetchRequest;
  readonly bitmap: BitmapOptions;
  readonly shareKey: string | undefined;
  readonly retry: ResourceRetryPolicy | undefined;
} {
  const raw = captureResourceFields(value, imageFields, 'image request');
  const bitmap = _bitmapFlags(raw);
  const shareKey = _sharingKey(raw.shareKey);
  const retry = _retryPolicy(raw);
  const request = prepareFetchRequest({ ...raw, responseType: 'blob', includeResponseMetadata: false });
  if (
    shareKey !== undefined &&
    (request.method !== 'GET' || (request.body !== undefined && request.body !== null))
  ) {
    throw new TypeError('Shared IMAGE requires a body-free GET request.');
  }
  return Object.freeze({ request, bitmap, shareKey, retry });
}
/**
 * Capture local decoder/cancellation/sharing options without creating a child Worker request.
 * Modification: Codex, 2026-10-28; explicit content identity can share one local canonical decode.
 * @param value New decode flags, local AbortSignal and optional content-revision shareKey.
 * @returns Prepared native settings, local cancellation owner and sharing identity.
 * @throws TypeError for invalid flags/signal/key.
 */
export function readLocalDecodeOptions(value: unknown): {
  readonly bitmap: BitmapOptions;
  readonly signal: AbortSignal | undefined;
  readonly shareKey: string | undefined;
} {
  const raw = captureResourceFields(value, decodeFields, 'image decode');
  if (raw.signal !== undefined && !(raw.signal instanceof AbortSignal)) {
    throw new TypeError('image decode signal must be a local AbortSignal.');
  }
  return {
    bitmap: _bitmapFlags(raw),
    signal: raw.signal as AbortSignal | undefined,
    shareKey: _sharingKey(raw.shareKey),
  };
}
/**
 * @param value Native settings arriving at the actual Resource Worker boundary.
 * @returns The admitted native decoder settings.
 * @throws TypeError for unsupported field values.
 */
export function readBitmapOptions(value: unknown): BitmapOptions {
  const raw = captureResourceFields(value, nativeBitmapFields, 'bitmap options');
  if (
    (raw.imageOrientation !== 'none' && raw.imageOrientation !== 'flipY') ||
    (raw.premultiplyAlpha !== 'none' && raw.premultiplyAlpha !== 'premultiply') ||
    (raw.colorSpaceConversion !== 'none' && raw.colorSpaceConversion !== 'default')
  ) {
    throw new TypeError('Unsupported native bitmap options.');
  }
  return Object.freeze(raw) as unknown as BitmapOptions;
}
/**
 * @private Only newly received decode flags are checked; neither local nor remote decoder repeats this conversion per frame.
 */
function _bitmapFlags(raw: Readonly<Record<string, unknown>>): BitmapOptions {
  for (const name of ['flipY', 'premultiplyAlpha', 'skipColorSpaceConversion'] as const) {
    if (raw[name] !== undefined && typeof raw[name] !== 'boolean') {
      throw new TypeError(`image ${name} must be boolean.`);
    }
  }
  return Object.freeze({
    imageOrientation: raw.flipY === true ? 'flipY' : 'none',
    premultiplyAlpha: raw.premultiplyAlpha === true ? 'premultiply' : 'none',
    colorSpaceConversion: raw.skipColorSpaceConversion === true ? 'none' : 'default',
  });
}
/**
 * @private Decode/content request entries share this input rule, never a frame-time normalization or global implicit URL cache.
 */
function _sharingKey(value: unknown): string | undefined {
  if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
    throw new TypeError('request.shareKey must be a nonempty string.');
  }
  return value as string | undefined;
}
/**
 * @private Capture new local retry settings only at fetch/image ingress; ordinary requests allocate no policy or callback context.
 */
function _retryPolicy(raw: Readonly<Record<string, unknown>>): ResourceRetryPolicy | undefined {
  const attempts = raw.retryAttempts ?? 0;
  const callback = raw.retryCallback;
  if (typeof attempts !== 'number' || !Number.isSafeInteger(attempts) || attempts < 0) {
    throw new TypeError('retryAttempts must be a nonnegative safe integer.');
  }
  if (callback !== undefined && typeof callback !== 'function') {
    throw new TypeError('retryCallback must be a local function.');
  }
  return attempts === 0 || callback === undefined
    ? undefined
    : Object.freeze({
        retryAttempts: attempts,
        retryCallback: callback as ResourceRetryPolicy['retryCallback'],
      });
}
