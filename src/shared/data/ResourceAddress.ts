import { captureResourceFields } from './ResourceRequest.js';

/** Explicit page facts for a single Scene/resource connection; never derived from the Worker script location. */
export interface ResourceEnvironment {
  readonly pageBaseUrl: string;
  readonly pageOrigin: string;
  readonly pageProtocol: string;
}
/** Public initialization data; origin/protocol, when supplied, must agree with the page URL. */
export interface ResourceEnvironmentOptions {
  readonly pageBaseUrl: string;
  readonly pageOrigin?: string;
  readonly pageProtocol?: string;
}
const fields = new Set(['pageBaseUrl', 'pageOrigin', 'pageProtocol']);

/**
 * Capture and normalize the original Worker resource environment at its owner initialization boundary.
 * @param value Page base URL and optional expected origin/protocol; no global or ambient Worker fallback.
 * @returns One frozen facts record owned by this connection.
 * @throws TypeError for malformed data, relative page base or inconsistent URL facts.
 */
export function readResourceEnvironment(value: unknown): ResourceEnvironment {
  const raw = captureResourceFields(value, fields, 'resource environment');
  if (typeof raw.pageBaseUrl !== 'string' || raw.pageBaseUrl.length === 0) {
    throw new TypeError('Resource pageBaseUrl must be a nonempty absolute URL.');
  }
  const page = new URL(raw.pageBaseUrl);
  if (raw.pageOrigin !== undefined && raw.pageOrigin !== page.origin) {
    throw new TypeError('Resource pageOrigin does not match pageBaseUrl.');
  }
  if (raw.pageProtocol !== undefined && raw.pageProtocol !== page.protocol) {
    throw new TypeError('Resource pageProtocol does not match pageBaseUrl.');
  }
  return Object.freeze({ pageBaseUrl: page.href, pageOrigin: page.origin, pageProtocol: page.protocol });
}
/**
 * @internal
 * @param url URL string already admitted by the request entry.
 * @param environment Connection-scoped page facts, required for relative resources.
 * @returns Absolute URL, prepared before sharing/HTTP cache identity.
 * @throws Native TypeError for an unbased relative or invalid address.
 */
export function resolveResourceUrl(url: string, environment?: ResourceEnvironment): string {
  return new URL(url, environment?.pageBaseUrl).href;
}
/**
 * @param url New absolute resource URL, or relative URL with explicit environment.
 * @param environment Optional prepared page facts.
 * @returns Original host:port scheduling key; local data/blob and other non-HTTP schemes have no remote server.
 * @throws Native TypeError for invalid/unbased addresses.
 */
export function getResourceServerKey(url: string, environment?: ResourceEnvironment): string | undefined {
  const address = new URL(url, environment?.pageBaseUrl);
  if (address.protocol !== 'http:' && address.protocol !== 'https:') {
    return undefined;
  }
  return `${address.hostname}:${address.port || (address.protocol === 'https:' ? '443' : '80')}`;
}
