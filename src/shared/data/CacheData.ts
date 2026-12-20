/** Resource family; it selects the byte-acceptance moment and an optional per-category capacity. */
export type CacheCategory = 'imagery' | 'terrain' | 'vector' | 'tileset' | 'model';
/** Optional byte budget for one category inside the partition-global budget. */
export interface CacheCategoryLimit {
  readonly maxBytes: number;
}
/** Persisted partition policy; epoch fences writes captured before a policy change. */
export interface BlobCacheControl {
  enabled: boolean;
  epoch: number;
  ttlMs: number;
  maxBytes: number;
  maxEntries: number;
  /** Largest single stored body. */ maxEntryBytes: number;
  /** Categories without an entry are bounded only by the global limits. */ categories: Readonly<
    Partial<Record<CacheCategory, CacheCategoryLimit>>
  >;
}
/** Request-key normalization owned by one policy. Header names are lower-case and sorted; ignored query names are removed from the key only. */
export interface CacheKeyRules {
  readonly ignoreQuery: readonly string[];
  readonly headers: readonly string[];
}
/** Public cache policy definition admitted once at its creating boundary; only its id later crosses threads. */
export interface CachePolicyDefinition {
  readonly id: string;
  readonly category: CacheCategory;
  readonly authPartition: string;
  readonly contentRevision: string;
  readonly enabled?: boolean;
  readonly ttlMs?: number;
  readonly key: CacheKeyRules;
}
/** Public shape of a policy handle as referenced by resource options; main accepts only handles its own resourceCache created. */
export interface CachePolicyReference {
  readonly id: string;
  readonly category: CacheCategory;
  readonly persisted: boolean;
}
/** Scene result for a created policy; persisted is false when the Viewer has no cache partition and the policy is inert. */
export interface CachePolicyRecord {
  readonly id: string;
  readonly category: CacheCategory;
  readonly persisted: boolean;
}
/** Stable source identity and policy; permission identity cannot change under one source id. */
export interface BlobCacheSource {
  sourceId: string;
  authPartition: string;
  contentRevision: string;
  enabled: boolean;
  epoch: number;
  /** Earlier schema-1 records predate this field and have policy epoch zero. */ policyEpoch?: number;
  ttlMs?: number;
  /** Earlier records predate categories and count only against global limits. */ category?: CacheCategory;
}
/** Already-admitted source metadata from the resource-side cache service. */
export type BlobCacheSourceRegistration = Omit<BlobCacheSource, 'epoch' | 'policyEpoch'>;
/** One transactional generation proof; identity is never a successful validity decision cached across transactions. */
export interface BlobCacheTicket {
  sourceId: string;
  key: string;
  controlEpoch: number;
  sourceEpoch: number;
  policyEpoch: number;
  keyEpoch: number;
}
/** Immutable image bytes plus their captured HTTP/access clock facts. */
export interface BlobCacheWrite {
  blob: Blob;
  validatedAt: number;
  expiresAt: number;
  lastAccessAt: number;
  headers?: Readonly<Record<string, string>>;
  etag?: string | null;
  lastModified?: string | null;
}
/** Invalidation scope with an optional compare-and-swap source revision. */
export interface BlobCacheInvalidation {
  sourceId?: string;
  keys?: readonly string[];
  revision?: string;
  expectedEpoch?: number;
}
/** Physical completion is present only when a fence was actually applied and matching bytes removed. */
export interface BlobCacheInvalidationResult {
  applied: boolean;
  deleted: number;
  physicalComplete?: boolean;
}
/** Partition-global persistence settings; omission preserves the committed value. */
export type CachePolicy = Partial<
  Pick<BlobCacheControl, 'enabled' | 'ttlMs' | 'maxBytes' | 'maxEntries' | 'maxEntryBytes' | 'categories'>
>;
/** Per-source settings cannot override global memory/disk capacity. */
export type CacheSourcePolicy = Partial<Pick<BlobCacheSource, 'enabled' | 'ttlMs'>>;
/** Non-secret namespace; raw credentials and URLs are never partition identifiers. */
export interface CachePartition {
  readonly applicationId: string;
  readonly partitionId: string;
}
/** Public registration data; additional provider associations stay local to their Scene caller. */
export interface CacheRegistration {
  readonly sourceId: string;
  readonly authPartition: string;
  readonly contentRevision: string;
  readonly category?: CacheCategory;
  readonly key?: CacheKeyRules;
  readonly policy?: CacheSourcePolicy;
}
/** Application-supplied content revision comparison, committed with a source-epoch CAS. */
export interface CacheRevisionComparison {
  readonly sourceId: string;
  readonly knownRevision: string;
  readonly revision: string;
}
/** Original revision outcome; superseded also includes a lost transactional CAS. */
export type CacheRevisionResult = {
  status: 'changed' | 'unchanged' | 'superseded';
} & Partial<BlobCacheInvalidationResult>;
/** Admitted partition controls; byte access and native partition identity/lifetime stay with their owning resource channel. */
export type CacheControlOperation =
  | { readonly action: 'configure'; readonly policy: CachePolicy }
  | { readonly action: 'configureSource'; readonly sourceId: string; readonly policy: CacheSourcePolicy }
  | { readonly action: 'invalidate'; readonly scope: BlobCacheInvalidation }
  | { readonly action: 'clear'; readonly scope: { readonly sourceId?: string } }
  | { readonly action: 'checkUpdates'; readonly comparison: CacheRevisionComparison }
  | { readonly action: 'stats'; readonly sourceId?: string };
/** Result domain for the corresponding explicit control, after native ingress has checked it. */
export interface CacheControlResultValues {
  configure: BlobCacheControl;
  configureSource: BlobCacheSource;
  invalidate: BlobCacheInvalidationResult;
  clear: BlobCacheInvalidationResult;
  checkUpdates: CacheRevisionResult;
  stats: CacheStatistics;
}
/** Explicit resource-side counters and native usage; never mirrored as frame-time estimates. With sourceId, entries/bytes and hit/miss/expired/revalidated/writes counters belong to that policy only. */
export interface CacheStatistics {
  sourceId?: string;
  hits: number;
  misses: number;
  expired: number;
  revalidated: number;
  writes: number;
  rejectedWrites: number;
  storageErrors: number;
  quotaErrors: number;
  writeAdmissionDropped: number;
  entries: number;
  bytes: number;
  control: BlobCacheControl;
  /** Present for the native channel service, not the standalone storage component. */ outstandingLeases?: number;
  pendingLeaseRequests?: number;
  maximumLeases?: number;
}
/** Realm-local cache identity, exact request hash and its four transactional generations. */
export type CacheTicketIdentity = readonly [number, string, number, number, number, number];
import type { FetchRequest } from './ResourceRequest.js';

/** Prepared GET Blob transport; sharing identity is never part of the HTTP headers or persisted raw request. */
export interface CacheFetchRequest extends FetchRequest {
  readonly shareKey?: string;
  /** Replaces the normalized URL in the policy's persisted key; never sent to the server. */ readonly cacheKey?: string;
}
/** Scene-local connection identity followed by the native ticket; it never substitutes for a fresh current check. */
export type CacheLeaseIdentity = readonly [number, ...CacheTicketIdentity];
/** Owned borrowed bytes; only tracked results carry native receipt identity and need terminal notices. */
export interface CacheBorrowedResult {
  readonly blob: Blob;
  readonly requestId: number;
  readonly tracked: boolean;
  readonly ticketIdentity?: CacheTicketIdentity;
  readonly fromCache?: boolean;
}
