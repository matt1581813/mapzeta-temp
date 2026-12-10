import { captureResourceFields, prepareFetchRequest } from './ResourceRequest.js';
import type {
  BlobCacheControl,
  BlobCacheInvalidation,
  BlobCacheSource,
  CacheCategory,
  CacheCategoryLimit,
  CacheFetchRequest,
  CacheKeyRules,
  CachePartition,
  CachePolicy,
  CachePolicyDefinition,
  CacheRegistration,
  CacheRevisionComparison,
  CacheSourcePolicy,
} from './CacheData.js';

const partitionFields = new Set(['applicationId', 'partitionId']);
const policyFields = new Set(['enabled', 'ttlMs', 'maxBytes', 'maxEntries', 'maxEntryBytes', 'categories']);
const registrationFields = new Set([
  'sourceId',
  'authPartition',
  'contentRevision',
  'category',
  'key',
  'policy',
]);
const invalidationFields = new Set(['sourceId', 'keys', 'revision', 'expectedEpoch']);
const clearFields = new Set(['sourceId']);
const comparisonFields = new Set(['sourceId', 'knownRevision', 'revision']);
const sourceFields = new Set([
  'sourceId',
  'authPartition',
  'contentRevision',
  'enabled',
  'epoch',
  'policyEpoch',
  'ttlMs',
  'category',
]);
const controlFields = new Set([...policyFields, 'epoch']);
const requestFields = new Set([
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
  'shareKey',
  'cacheKey',
]);
const categories = new Set<CacheCategory>(['imagery', 'terrain', 'vector', 'tileset', 'model']);
const limitFields = new Set(['maxBytes']);
const keyFields = new Set(['ignoreQuery', 'headers']);
const definitionFields = new Set([
  'id',
  'category',
  'authPartition',
  'contentRevision',
  'enabled',
  'ttlMs',
  'key',
]);
const headerName = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;
const maximumKeyRules = 64;

/**
 * @param value New cache download input.
 * @returns Prepared body-free GET Blob fields and optional shareKey.
 * @throws TypeError for invalid/executable request data or unsupported methods.
 */
export function readBlobCacheRequest(value: unknown): CacheFetchRequest {
  const raw = captureResourceFields(value, requestFields, 'cache request');
  const shareKey = raw.shareKey;
  const cacheKey = raw.cacheKey === undefined ? undefined : readCacheIdentifier(raw.cacheKey, 'cacheKey');
  if (shareKey !== undefined && (typeof shareKey !== 'string' || shareKey.length === 0)) {
    throw new TypeError('cache shareKey must be a nonempty string.');
  }
  if (raw.responseType !== undefined && raw.responseType !== 'blob') {
    throw new TypeError('Blob cache requires Blob responses.');
  }
  const request = prepareFetchRequest({ ...raw, responseType: 'blob', includeResponseMetadata: false });
  if (request.method !== 'GET' || (request.body !== undefined && request.body !== null)) {
    throw new TypeError('Blob cache requires a body-free GET.');
  }
  return Object.freeze({
    ...request,
    ...(shareKey === undefined ? {} : { shareKey: shareKey as string }),
    ...(cacheKey === undefined ? {} : { cacheKey }),
  });
}

/**
 * @param value New external identity.
 * @param name Diagnostic field.
 * @returns Admitted string.
 * @throws TypeError for empty/oversized identities.
 */
export function readCacheIdentifier(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    throw new TypeError(`${name} must be a nonempty identifier of at most 256 characters.`);
  }
  return value;
}
/**
 * @param value Public namespace input.
 * @returns Detached application/permission partition.
 * @throws TypeError for invalid/executable data.
 */
export function readCachePartition(value: unknown): CachePartition {
  const raw = captureResourceFields(value, partitionFields, 'cache');
  return {
    applicationId: readCacheIdentifier(raw.applicationId, 'applicationId'),
    partitionId: readCacheIdentifier(raw.partitionId, 'partitionId'),
  };
}
/**
 * @param value New public global settings.
 * @returns Prepared scalar patch.
 * @throws TypeError for unsupported keys or negative/noninteger limits.
 */
export function readCachePolicy(value: unknown): CachePolicy {
  const raw = captureResourceFields(value, policyFields, 'cache policy');
  const result: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(raw)) {
    if (name === 'categories') {
      result.categories = readCacheCategoryLimits(item);
      continue;
    }
    if (
      name === 'enabled'
        ? typeof item !== 'boolean'
        : typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0
    ) {
      throw new TypeError(`Invalid cache policy field: ${name}.`);
    }
    result[name] = item;
  }
  return result as CachePolicy;
}
/**
 * @param value New category budget table.
 * @returns Frozen known-category byte limits.
 * @throws TypeError for unknown categories or invalid limits.
 */
export function readCacheCategoryLimits(
  value: unknown
): Readonly<Partial<Record<CacheCategory, CacheCategoryLimit>>> {
  const raw = captureResourceFields(value, categories as Set<string>, 'cache categories');
  const result: Partial<Record<CacheCategory, CacheCategoryLimit>> = {};
  for (const [name, item] of Object.entries(raw)) {
    const limit = captureResourceFields(item, limitFields, `cache category ${name}`);
    result[name as CacheCategory] = Object.freeze({
      maxBytes: readCacheCounter(limit.maxBytes, `${name}.maxBytes`),
    });
  }
  return Object.freeze(result);
}
/**
 * @param value New resource category.
 * @returns Admitted category.
 * @throws TypeError for an unknown family.
 */
export function readCacheCategory(value: unknown): CacheCategory {
  if (typeof value !== 'string' || !categories.has(value as CacheCategory)) {
    throw new TypeError('cache category must be imagery, terrain, vector, tileset or model.');
  }
  return value as CacheCategory;
}
/**
 * @param value Optional key rules.
 * @returns Deduplicated query names and sorted lower-case header names.
 * @throws TypeError for malformed names or more than 64 rules per list.
 */
export function readCacheKeyRules(value: unknown): CacheKeyRules {
  const raw = value === undefined ? {} : captureResourceFields(value, keyFields, 'cache key');
  const ignoreQuery = _names(raw.ignoreQuery, 'ignoreQuery');
  const headers = _names(raw.headers, 'headers').map((name) => name.toLowerCase());
  for (const name of headers) {
    if (!headerName.test(name)) {
      throw new TypeError(`Invalid cache key header name: ${name}.`);
    }
  }
  return Object.freeze({
    ignoreQuery: Object.freeze([...new Set(ignoreQuery)]),
    headers: Object.freeze([...new Set(headers)].sort()),
  });
}
/**
 * @param value New public createCachePolicy input.
 * @returns Frozen definition with normalized key rules.
 * @throws TypeError for missing identity, unknown category or malformed policy.
 */
export function readCachePolicyDefinition(value: unknown): CachePolicyDefinition {
  const raw = captureResourceFields(value, definitionFields, 'cache policy definition');
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new TypeError('cache policy enabled must be boolean.');
  }
  return Object.freeze({
    id: readCacheIdentifier(raw.id, 'id'),
    category: readCacheCategory(raw.category),
    authPartition: readCacheIdentifier(raw.authPartition, 'authPartition'),
    contentRevision: readCacheIdentifier(raw.contentRevision, 'contentRevision'),
    ...(raw.enabled === undefined ? {} : { enabled: raw.enabled }),
    ...(raw.ttlMs === undefined ? {} : { ttlMs: readCacheCounter(raw.ttlMs, 'ttlMs') }),
    key: readCacheKeyRules(raw.key),
  });
}
/**
 * @param policy Prepared patch.
 * @returns No value.
 * @throws TypeError for the actual domain error of assigning partition capacity to one source.
 */
export function assertCacheSourcePolicy(policy: CachePolicy): asserts policy is CacheSourcePolicy {
  if (
    policy.maxBytes !== undefined ||
    policy.maxEntries !== undefined ||
    policy.maxEntryBytes !== undefined ||
    policy.categories !== undefined
  ) {
    throw new TypeError('Capacity is partition-global, not a per-source option.');
  }
}
/**
 * @param value New source policy input.
 * @returns Prepared source patch.
 * @throws TypeError for unsupported source settings.
 */
export function readCacheSourcePolicy(value: unknown): CacheSourcePolicy {
  const policy = readCachePolicy(value);
  assertCacheSourcePolicy(policy);
  return policy;
}
/**
 * Capture only the wire-relevant fields of a Scene registration before any native wait.
 * @param value Original caller data, possibly containing local Provider/functions that must never be cloned.
 * @returns Detached identity/policy. The original object remains the local sourceRegistered argument.
 * @throws TypeError if a required wire field is absent, executable or malformed.
 */
export function readLocalCacheRegistration(value: unknown): CacheRegistration {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('cache source must be a data record.');
  }
  const raw: Record<string, unknown> = {};
  for (const name of registrationFields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (descriptor === undefined) {
      continue;
    }
    if (!Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`cache source.${name} must be a data property.`);
    }
    raw[name] = descriptor.value as unknown;
  }
  const sourceId = readCacheIdentifier(raw.sourceId, 'sourceId');
  const authPartition = readCacheIdentifier(raw.authPartition, 'authPartition');
  const contentRevision = readCacheIdentifier(raw.contentRevision, 'contentRevision');
  const category = raw.category === undefined ? undefined : readCacheCategory(raw.category);
  const key = raw.key === undefined ? undefined : readCacheKeyRules(raw.key);
  const policy = raw.policy === undefined ? undefined : readCacheSourcePolicy(raw.policy);
  return {
    sourceId,
    authPartition,
    contentRevision,
    ...(category === undefined ? {} : { category }),
    ...(key === undefined ? {} : { key }),
    ...(policy === undefined ? {} : { policy }),
  };
}
/**
 * @param value New logical invalidation command.
 * @returns Snapshot of source/key/revision scope.
 * @throws TypeError for malformed or unscoped keys/CAS.
 */
export function readCacheInvalidation(value: unknown): BlobCacheInvalidation {
  const raw = captureResourceFields(value, invalidationFields, 'cache invalidation');
  const sourceId = raw.sourceId === undefined ? undefined : readCacheIdentifier(raw.sourceId, 'sourceId');
  const revision = raw.revision === undefined ? undefined : readCacheIdentifier(raw.revision, 'revision');
  let keys: readonly string[] | undefined;
  if (raw.keys !== undefined) {
    if (sourceId === undefined || !Array.isArray(raw.keys)) {
      throw new TypeError('Key invalidation requires sourceId and an array.');
    }
    for (const key of raw.keys) {
      if (typeof key !== 'string') {
        throw new TypeError('Invalid cache key list.');
      }
    }
    keys = Object.freeze([...raw.keys] as string[]);
  }
  if (raw.expectedEpoch !== undefined) {
    readCacheCounter(raw.expectedEpoch, 'expectedEpoch');
  }
  return {
    ...(sourceId === undefined ? {} : { sourceId }),
    ...(revision === undefined ? {} : { revision }),
    ...(keys === undefined ? {} : { keys }),
    ...(raw.expectedEpoch === undefined ? {} : { expectedEpoch: raw.expectedEpoch as number }),
  };
}
/**
 * @param value Optional source-only clear scope.
 * @returns Detached admitted scope.
 * @throws TypeError for invalid/executable fields.
 */
export function readCacheClear(value: unknown): { sourceId?: string } {
  const raw = captureResourceFields(value, clearFields, 'cache clear');
  return raw.sourceId === undefined ? {} : { sourceId: readCacheIdentifier(raw.sourceId, 'sourceId') };
}
/**
 * @param value Application revision comparison.
 * @returns Detached CAS identity.
 * @throws TypeError for malformed/executable fields.
 */
export function readCacheRevision(value: unknown): CacheRevisionComparison {
  const raw = captureResourceFields(value, comparisonFields, 'cache revision');
  return {
    sourceId: readCacheIdentifier(raw.sourceId, 'sourceId'),
    knownRevision: readCacheIdentifier(raw.knownRevision, 'knownRevision'),
    revision: readCacheIdentifier(raw.revision, 'revision'),
  };
}
/**
 * @param value Received epoch/count/byte fact.
 * @param name Field context.
 * @returns Admitted nonnegative integer.
 * @throws TypeError for invalid native/wire facts.
 */
export function readCacheCounter(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`cache ${name} must be a nonnegative safe integer.`);
  }
  return value;
}
/**
 * @param value Received source record, not a new registration.
 * @returns Checked committed identity/policy/epochs.
 * @throws TypeError for malformed child data.
 */
export function readCacheSource(value: unknown): BlobCacheSource {
  const raw = captureResourceFields(value, sourceFields, 'cache source result');
  readCacheIdentifier(raw.sourceId, 'sourceId');
  readCacheIdentifier(raw.authPartition, 'authPartition');
  readCacheIdentifier(raw.contentRevision, 'contentRevision');
  if (typeof raw.enabled !== 'boolean') {
    throw new TypeError('cache source enabled must be boolean.');
  }
  readCacheCounter(raw.epoch, 'epoch');
  if (raw.policyEpoch !== undefined) {
    readCacheCounter(raw.policyEpoch, 'policyEpoch');
  }
  if (raw.ttlMs !== undefined) {
    readCacheCounter(raw.ttlMs, 'ttlMs');
  }
  if (raw.category !== undefined) {
    readCacheCategory(raw.category);
  }
  return raw as unknown as BlobCacheSource;
}
/**
 * @param value Received complete partition policy.
 * @returns Checked committed limits/epoch.
 * @throws TypeError for malformed child data.
 */
export function readCacheControl(value: unknown): BlobCacheControl {
  const raw = captureResourceFields(value, controlFields, 'cache control result');
  if (typeof raw.enabled !== 'boolean') {
    throw new TypeError('cache control enabled must be boolean.');
  }
  readCacheCounter(raw.epoch, 'epoch');
  readCacheCounter(raw.ttlMs, 'ttlMs');
  readCacheCounter(raw.maxBytes, 'maxBytes');
  readCacheCounter(raw.maxEntries, 'maxEntries');
  readCacheCounter(raw.maxEntryBytes, 'maxEntryBytes');
  return { ...raw, categories: readCacheCategoryLimits(raw.categories) } as unknown as BlobCacheControl;
}
/**
 * @private Optional rule lists are short configuration data, checked once at policy creation.
 */
function _names(value: unknown, name: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > maximumKeyRules) {
    throw new TypeError(`cache key ${name} must be an array of at most ${maximumKeyRules} names.`);
  }
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > 256) {
      throw new TypeError(`cache key ${name} entries must be nonempty strings.`);
    }
  }
  return value as string[];
}
