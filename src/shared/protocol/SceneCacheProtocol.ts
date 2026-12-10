import { captureResourceFields } from '../data/ResourceRequest.js';
import {
  readCachePartition,
  readCachePolicy,
  readCacheSourcePolicy,
  readCacheIdentifier,
  readCacheInvalidation,
  readCacheClear,
  readCacheRevision,
  readCacheControl,
  readCacheSource,
  readCachePolicyDefinition,
  readCacheCategory,
} from '../data/CacheConfiguration.js';
import type {
  CachePartition,
  CacheControlOperation,
  CacheControlResultValues,
  BlobCacheControl,
  CachePolicyDefinition,
  CachePolicyRecord,
} from '../data/CacheData.js';
import {
  readCacheStatistics,
  readCacheInvalidationResult,
  readCacheRevisionResult,
} from './CacheProtocol.js';

/** Opt-in native cache partition fixed for one Viewer lifetime. Every startup applies this complete policy; stored settings never re-enable a cache. This budget controls persistent encoded bytes, not GPU imagery banks. */
export interface ResourceCacheConfiguration
  extends CachePartition, Readonly<Omit<BlobCacheControl, 'epoch'>> {}
export type SceneCacheCommand =
  CacheControlOperation | { readonly action: 'createPolicy'; readonly definition: CachePolicyDefinition };
export type SceneCacheAction = keyof SceneCacheResultValues;
interface SceneCacheResultValues extends CacheControlResultValues {
  createPolicy: CachePolicyRecord;
}
/** A response carries its actual control action; main correlates it to the pending explicit operation. */
export type SceneCacheResult<A extends SceneCacheAction = SceneCacheAction> = {
  [K in A]: { readonly action: K; readonly value: SceneCacheResultValues[K] };
}[A];
/** Startup defaults: off, one day, 1 GiB, 65 536 entries, 32 MiB per entry, no category budgets. */
export const RESOURCE_CACHE_DEFAULTS: Readonly<Omit<BlobCacheControl, 'epoch'>> = Object.freeze({
  enabled: false,
  ttlMs: 86_400_000,
  maxBytes: 1 << 30,
  maxEntries: 65_536,
  maxEntryBytes: 32 << 20,
  categories: Object.freeze({}),
});
const configurationFields = new Set([
  'applicationId',
  'partitionId',
  'enabled',
  'ttlMs',
  'maxBytes',
  'maxEntries',
  'maxEntryBytes',
  'categories',
]);
const commandFields = new Set(['action', 'policy', 'sourceId', 'scope', 'comparison', 'definition']);
const replyFields = new Set(['action', 'value']);
const recordFields = new Set(['id', 'category', 'persisted']);

/**
 * @param value Public flat Viewer resourceCache config, or its already complete wire copy.
 * @returns Partition plus complete startup policy with defaults applied.
 * @throws Invalid identity, limits, getters or unsupported fields.
 */
export function readResourceCacheConfiguration(value: unknown): ResourceCacheConfiguration {
  const { applicationId, partitionId, ...policy } = captureResourceFields(
    value,
    configurationFields,
    'Viewer resource cache'
  );
  const partition = readCachePartition({ applicationId, partitionId });
  return Object.freeze({ ...partition, ...RESOURCE_CACHE_DEFAULTS, ...readCachePolicy(policy) });
}
/**
 * @param value Explicit main API or Scene wire control.
 * @returns Admitted payload; internal CacheClient dispatch consumes it without another parameter pass.
 * @throws Malformed fields/action/policy/scope.
 */
export function readSceneCacheCommand(value: unknown): SceneCacheCommand {
  const raw = captureResourceFields(value, commandFields, 'Scene cache control');
  switch (raw.action) {
    case 'configure':
      return { action: 'configure', policy: readCachePolicy(raw.policy) };
    case 'configureSource':
      return {
        action: 'configureSource',
        sourceId: readCacheIdentifier(raw.sourceId, 'sourceId'),
        policy: readCacheSourcePolicy(raw.policy),
      };
    case 'invalidate':
      return { action: 'invalidate', scope: readCacheInvalidation(raw.scope) };
    case 'clear':
      return { action: 'clear', scope: readCacheClear(raw.scope) };
    case 'checkUpdates':
      return { action: 'checkUpdates', comparison: readCacheRevision(raw.comparison) };
    case 'stats':
      return raw.sourceId === undefined
        ? { action: 'stats' }
        : { action: 'stats', sourceId: readCacheIdentifier(raw.sourceId, 'sourceId') };
    case 'createPolicy':
      return { action: 'createPolicy', definition: readCachePolicyDefinition(raw.definition) };
    default:
      throw new TypeError('Unsupported Scene cache control action.');
  }
}
/**
 * @param value Scene reply at the main receiving boundary.
 * @returns The actual action and native-checked scalar/result domain.
 * @throws Malformed action or result facts.
 */
export function readSceneCacheResult(value: unknown): SceneCacheResult {
  const raw = captureResourceFields(value, replyFields, 'Scene cache result');
  switch (raw.action) {
    case 'configure':
      return { action: 'configure', value: readCacheControl(raw.value) };
    case 'configureSource':
      return { action: 'configureSource', value: readCacheSource(raw.value) };
    case 'invalidate':
    case 'clear':
      return { action: raw.action, value: readCacheInvalidationResult(raw.value) };
    case 'checkUpdates':
      return { action: 'checkUpdates', value: readCacheRevisionResult(raw.value) };
    case 'stats':
      return { action: 'stats', value: readCacheStatistics(raw.value) };
    case 'createPolicy': {
      const record = captureResourceFields(raw.value, recordFields, 'cache policy record');
      if (typeof record.persisted !== 'boolean') {
        throw new TypeError('cache policy persisted must be boolean.');
      }
      return {
        action: 'createPolicy',
        value: {
          id: readCacheIdentifier(record.id, 'id'),
          category: readCacheCategory(record.category),
          persisted: record.persisted,
        },
      };
    }
    default:
      throw new TypeError('Unsupported Scene cache result action.');
  }
}
