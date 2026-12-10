import { decodeWeatherVolume } from '../loaders/WeatherVolume.js';
import { readFetchRequest, ResourceRequestError } from '../../shared/data/ResourceRequest.js';
import type {
  FetchRequest,
  ResponseMetadata,
  ResourceResponseType,
} from '../../shared/data/ResourceRequest.js';
import { parseXml } from '../../shared/data/parseXml.js';

const utf8Decoder = new TextDecoder();

/** Sole native HTTP transport; scheduling, request sharing, retry and cache leases stay with their real owners. */
export class FetchTransport {
  /**
   * Execute one request and preserve its decoded body, HTTP/network failure facts and AbortError.
   * @param options New request data; see readFetchRequest. Headers/configuration are captured before awaiting Fetch.
   * @returns Decoded body, HEAD/OPTIONS header map, undefined for 204, or explicit {body,status,headers} metadata.
   * @throws ResourceRequestError for HTTP/network failure; original AbortError, decoder/parser failures or TypeError for malformed input.
   */
  static async request(options: unknown): Promise<unknown> {
    return await executeFetchRequest(readFetchRequest(options));
  }
  /**
   * @internal
   * @param options Already-admitted resource/cache request with native cancellation ownership.
   * @returns Actual decoded HTTP result without re-reading stable input fields.
   * @throws Actual native transport/decoder failure.
   */
  static async requestPrepared(options: FetchRequest): Promise<unknown> {
    return await executeFetchRequest(options);
  }
}

/**
 * @internal
 * @param options Actual receiving boundary's checked request fields, including its native AbortSignal.
 * @returns Native decoded body/metadata.
 * @throws Actual transport, cancellation or decoding failure; stable fields are not revalidated.
 */
export async function executeFetchRequest(options: FetchRequest): Promise<unknown> {
  const init: RequestInit = { method: options.method, credentials: options.credentials };
  if (options.headers !== undefined) {
    init.headers = options.headers;
  }
  if (options.body !== undefined) {
    init.body = options.body;
  }
  if (options.signal !== undefined) {
    init.signal = options.signal;
  }
  if (options.cache !== undefined) {
    init.cache = options.cache;
  }
  let response: Response;
  try {
    response = await fetch(options.url, init);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw error;
    }
    throw new ResourceRequestError(undefined, undefined, undefined, error);
  }
  const headers = Object.freeze(Object.fromEntries(response.headers));
  const head = options.method === 'HEAD' || options.method === 'OPTIONS';
  const empty = response.status === 204;
  const notModified = response.status === 304 && options.includeResponseMetadata;
  const body =
    head || empty || notModified
      ? undefined
      : await _decode(response, options.responseType, options.overrideMimeType);
  if (!response.ok && !notModified) {
    throw new ResourceRequestError(response.status, body, headers);
  }
  if (options.includeResponseMetadata) {
    const result: ResponseMetadata = { body, status: response.status, headers };
    return result;
  }
  return head ? headers : body;
}

/**
 * @private Read the native body exactly once using the already admitted representation; failed HTTP responses use the same decoder.
 */
async function _decode(
  response: Response,
  type: ResourceResponseType,
  overrideMimeType: string | undefined
): Promise<unknown> {
  const buffer = await response.arrayBuffer();
  if (type === 'weather-volume' && response.ok) {
    return decodeWeatherVolume(buffer);
  }
  if (type === 'arraybuffer' || type === 'weather-volume') {
    return buffer;
  }
  const mime = overrideMimeType ?? response.headers.get('content-type') ?? undefined;
  if (type === 'blob') {
    return new Blob([buffer], {
      type: mime === undefined ? '' : mime.split(';', 1)[0]!.trim().toLowerCase(),
    });
  }
  const text = _decodeText(buffer, mime);
  if (type === 'document') {
    return parseXml(text, mime);
  }
  if (type === 'json') {
    return JSON.parse(text) as unknown;
  }
  return text;
}

/**
 * @private Native headers/admitted MIME determine the charset once; the common UTF-8 decoder is receiver-local and reused synchronously.
 */
function _decodeText(buffer: ArrayBuffer, mimeType: string | undefined): string {
  const match = mimeType === undefined ? null : /(?:^|;)\s*charset\s*=\s*["']?([^;"'\s]+)/i.exec(mimeType);
  const charset = match === null ? 'utf-8' : match[1]!;
  if (charset.toLowerCase() === 'utf-8') {
    return utf8Decoder.decode(buffer);
  }
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset);
  } catch (error) {
    throw new TypeError(`Fetch response charset is not supported: ${charset}.`, { cause: error });
  }
  return decoder.decode(buffer);
}
