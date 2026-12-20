import { captureResourceFields } from '../data/ResourceRequest.js';
import {
  readCacheControl,
  readCacheCounter,
  readCacheIdentifier,
  readCacheSource,
} from '../data/CacheConfiguration.js';
import type {
  CacheBorrowedResult,
  CacheTicketIdentity,
  CacheStatistics,
  BlobCacheInvalidationResult,
  CacheRevisionResult,
} from '../data/CacheData.js';

/** Borrowed result ledger remains bounded even after native downloads finish. Mirrors the existing default logical request budget. */
export const MAXIMUM_CACHE_LEASES = 4096;

/** Clone-safe control work. Payload validation belongs to the actual native cache entry, after envelope admission. */
export type CacheCommand =
  | { readonly action: 'initialize'; readonly options: unknown }
  | { readonly action: 'configure'; readonly cacheId: number; readonly policy: unknown }
  | { readonly action: 'register'; readonly cacheId: number; readonly registration: unknown }
  | {
      readonly action: 'configureSource';
      readonly cacheId: number;
      readonly sourceId: string;
      readonly policy: unknown;
    }
  | { readonly action: 'invalidate' | 'clear'; readonly cacheId: number; readonly scope: unknown }
  | { readonly action: 'checkUpdates'; readonly cacheId: number; readonly comparison: unknown }
  | {
      readonly action: 'request';
      readonly cacheId: number;
      readonly sourceId: string;
      readonly request: unknown;
    }
  | {
      readonly action: 'current';
      readonly cacheId: number;
      readonly sourceId: string;
      readonly requestId: number;
    }
  | { readonly action: 'stats'; readonly cacheId: number; readonly sourceId?: string }
  | { readonly action: 'destroy'; readonly cacheId: number };
/** Acceptance/release have no reply, request Promise or native task slot; each is a short lifetime transition. */
export type CacheNotice =
  | {
      readonly type: 'cacheNotice';
      readonly notice: 'accept';
      readonly cacheId: number;
      readonly sourceId: string;
      readonly requestId: number;
    }
  | {
      readonly type: 'cacheNotice';
      readonly notice: 'release';
      readonly cacheId: number;
      readonly sourceId: string;
      readonly requestId: number;
      readonly cancelled: boolean;
    };
/** Only real committed source/invalidation notifications cross this control channel. */
export type CacheNotification =
  | {
      readonly type: 'cacheEvent';
      readonly event: 'registered';
      readonly cacheId: number;
      readonly requestId: number;
      readonly record: ReturnType<typeof readCacheSource>;
    }
  | {
      readonly type: 'cacheEvent';
      readonly event: 'invalidated';
      readonly cacheId: number;
      readonly sourceId: string | undefined;
    };
const commandFields = new Set([
  'action',
  'cacheId',
  'options',
  'policy',
  'registration',
  'sourceId',
  'scope',
  'comparison',
  'request',
  'requestId',
]);
const initializationFields = new Set(['cacheId', 'stats']);
const statFields = new Set([
  'hits',
  'misses',
  'expired',
  'revalidated',
  'writes',
  'rejectedWrites',
  'storageErrors',
  'quotaErrors',
  'writeAdmissionDropped',
  'entries',
  'bytes',
  'control',
]);
const serviceStatFields = new Set(['outstandingLeases', 'pendingLeaseRequests', 'maximumLeases']);
const scopeStatFields = new Set(['sourceId']);
const invalidationFields = new Set(['applied', 'deleted', 'physicalComplete']);
const revisionFields = new Set([...invalidationFields, 'status']);
const borrowedFields = new Set(['blob', 'requestId', 'tracked', 'ticketIdentity', 'fromCache']);
const allStatFields = new Set([...statFields, ...serviceStatFields, ...scopeStatFields]);
const identityEpochFields = [0, 2, 3, 4, 5] as const;

/**
 * @param value New direct-port control data.
 * @returns Fixed action and live partition identity; native owner checks nested cache input once.
 * @throws TypeError for unsupported actions or malformed IDs.
 */
export function readCacheCommand(value: unknown): CacheCommand {
  const raw = captureResourceFields(value, commandFields, 'cache command');
  switch (raw.action) {
    case 'initialize':
      return raw as unknown as CacheCommand;
    case 'current':
      _positive(raw.requestId, 'requestId');
      readCacheIdentifier(raw.sourceId, 'sourceId');
      _positive(raw.cacheId, 'cacheId');
      return raw as unknown as CacheCommand;
    case 'stats':
      if (raw.sourceId !== undefined) {
        readCacheIdentifier(raw.sourceId, 'sourceId');
      }
      _positive(raw.cacheId, 'cacheId');
      return raw as unknown as CacheCommand;
    case 'configure':
    case 'register':
    case 'configureSource':
    case 'invalidate':
    case 'clear':
    case 'checkUpdates':
    case 'destroy':
    case 'request':
      _positive(raw.cacheId, 'cacheId');
      return raw as unknown as CacheCommand;
    default:
      throw new TypeError('Unsupported cache control action.');
  }
}
/**
 * @internal
 * @param raw Notice envelope already captured once at ResourceProtocol ingress.
 * @returns Checked terminal notice.
 * @throws TypeError for malformed receipt ownership.
 */
export function readCacheNotice(raw: Readonly<Record<string, unknown>>): CacheNotice {
  _positive(raw.cacheId, 'cacheId');
  _positive(raw.requestId, 'requestId');
  readCacheIdentifier(raw.sourceId, 'sourceId');
  if (
    (raw.notice !== 'accept' && raw.notice !== 'release') ||
    (raw.notice === 'release' && typeof raw.cancelled !== 'boolean')
  ) {
    throw new TypeError('Invalid cache lease notice.');
  }
  return raw as unknown as CacheNotice;
}
/**
 * @internal
 * @param raw Envelope already captured once by ResourceProtocol's receiving boundary.
 * @returns Checked cache event identity/data.
 * @throws TypeError for malformed child facts.
 */
export function readCacheNotification(raw: Readonly<Record<string, unknown>>): CacheNotification {
  _positive(raw.cacheId, 'cacheId');
  if (raw.event === 'registered') {
    _positive(raw.requestId, 'registration requestId');
    return {
      type: 'cacheEvent',
      event: 'registered',
      cacheId: raw.cacheId as number,
      requestId: raw.requestId as number,
      record: readCacheSource(raw.record),
    };
  }
  if (raw.event === 'invalidated') {
    return {
      type: 'cacheEvent',
      event: 'invalidated',
      cacheId: raw.cacheId as number,
      sourceId: raw.sourceId === undefined ? undefined : readCacheIdentifier(raw.sourceId, 'sourceId'),
    };
  }
  throw new TypeError('Unsupported cache event.');
}
/**
 * Check a control result against the operation that actually owns its native request ID.
 * @param command Already-admitted local operation; not inspected from a frame hook.
 * @param id Owning ResourceClient request ID, also the new partition identity for initialize.
 * @param value Unknown child result. Stats are checked only when explicitly requested.
 * @returns Admitted result data, preserving domain fields.
 * @throws TypeError for malformed results, including mismatched initialization identity.
 */
export function readCacheResult(command: CacheCommand, id: number, value: unknown): unknown {
  switch (command.action) {
    case 'initialize': {
      const raw = captureResourceFields(value, initializationFields, 'cache initialization result');
      if (raw.cacheId !== id) {
        throw new TypeError('Cache initialization identity does not match its request.');
      }
      return { cacheId: id, stats: readCacheStatistics(raw.stats) };
    }
    case 'configure':
      return readCacheControl(value);
    case 'register':
    case 'configureSource':
      return readCacheSource(value);
    case 'invalidate':
    case 'clear':
      return readCacheInvalidationResult(value);
    case 'checkUpdates':
      return readCacheRevisionResult(value);
    case 'stats':
      return readCacheStatistics(value);
    case 'request':
      return _borrowed(id, value);
    case 'current':
      if (typeof value !== 'boolean') {
        throw new TypeError('Cache current result must be boolean.');
      }
      return value;
    case 'destroy':
      if (value !== undefined) {
        throw new TypeError('Cache destroy must not return invented state.');
      }
      return undefined;
  }
}
/**
 * @param value Explicit received native statistics.
 * @returns Checked counters/policy, shared by the Resource and main receiving boundaries.
 * @throws Malformed counters or policy.
 */
export function readCacheStatistics(value: unknown): CacheStatistics {
  const raw = captureResourceFields(value, allStatFields, 'cache statistics');
  for (const name of statFields) {
    if (name !== 'control') {
      readCacheCounter(raw[name], name);
    }
  }
  for (const name of serviceStatFields) {
    if (raw[name] !== undefined) {
      readCacheCounter(raw[name], name);
    }
  }
  if (raw.sourceId !== undefined) {
    readCacheIdentifier(raw.sourceId, 'sourceId');
  }
  return { ...raw, control: readCacheControl(raw.control) } as unknown as CacheStatistics;
}
/**
 * @param value Received revision/CAS outcome.
 * @returns Checked unchanged/changed/superseded result.
 * @throws Malformed status or physical completion facts.
 */
export function readCacheRevisionResult(value: unknown): CacheRevisionResult {
  const raw = captureResourceFields(value, revisionFields, 'cache revision result');
  if (raw.status !== 'changed' && raw.status !== 'unchanged' && raw.status !== 'superseded') {
    throw new TypeError('Invalid cache revision status.');
  }
  if (raw.applied !== undefined) {
    readCacheInvalidationResult({
      applied: raw.applied,
      deleted: raw.deleted,
      ...(raw.physicalComplete === undefined ? {} : { physicalComplete: raw.physicalComplete }),
    });
  }
  return raw as unknown as CacheRevisionResult;
}
/**
 * @private Correlate the native Blob receipt with its actual wire request, without mirroring native validity decisions.
 */
function _borrowed(id: number, value: unknown): CacheBorrowedResult {
  const raw = captureResourceFields(value, borrowedFields, 'cache result lease');
  if (!(raw.blob instanceof Blob) || raw.requestId !== id || typeof raw.tracked !== 'boolean') {
    throw new TypeError('Invalid resource cache result lease.');
  }
  if (raw.fromCache !== undefined && typeof raw.fromCache !== 'boolean') {
    throw new TypeError('Invalid resource cache hit flag.');
  }
  if (raw.tracked) {
    const identity = raw.ticketIdentity;
    if (
      !Array.isArray(identity) ||
      identity.length !== 6 ||
      typeof identity[1] !== 'string' ||
      identity[1].length === 0
    ) {
      throw new TypeError('Invalid cache ticket identity.');
    }
    for (const index of identityEpochFields) {
      readCacheCounter(identity[index], 'ticket identity epoch');
    }
    return {
      blob: raw.blob,
      requestId: id,
      tracked: true,
      ticketIdentity: Object.freeze(identity) as unknown as CacheTicketIdentity,
      ...(raw.fromCache === undefined ? {} : { fromCache: raw.fromCache }),
    };
  }
  if (raw.ticketIdentity !== undefined) {
    throw new TypeError('Untracked cache response cannot claim a ticket identity.');
  }
  return {
    blob: raw.blob,
    requestId: id,
    tracked: false,
    ...(raw.fromCache === undefined ? {} : { fromCache: raw.fromCache }),
  };
}
/**
 * @param value Received native fence outcome.
 * @returns Explicit physical-deletion facts without invented success.
 * @throws Malformed application/deletion/completion values.
 */
export function readCacheInvalidationResult(value: unknown): BlobCacheInvalidationResult {
  const raw = captureResourceFields(value, invalidationFields, 'cache invalidation result');
  if (
    typeof raw.applied !== 'boolean' ||
    (raw.physicalComplete !== undefined && typeof raw.physicalComplete !== 'boolean')
  ) {
    throw new TypeError('Invalid cache invalidation result.');
  }
  readCacheCounter(raw.deleted, 'deleted');
  return raw as unknown as BlobCacheInvalidationResult;
}
/**
 * @private Partition/request IDs are checked only at their external wire boundary.
 */
function _positive(value: unknown, name: string): void {
  if (readCacheCounter(value, name) === 0) {
    throw new TypeError(`cache ${name} must be positive.`);
  }
}
