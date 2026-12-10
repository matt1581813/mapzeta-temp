import { Event as CacheEvent } from '@cesium/core';
import {
  readCacheClear,
  readCacheIdentifier,
  readCacheInvalidation,
  readCachePartition,
  readCachePolicy,
  readCacheRevision,
  readCacheSourcePolicy,
  readLocalCacheRegistration,
} from '../../shared/data/CacheConfiguration.js';
import type {
  BlobCacheControl,
  BlobCacheInvalidationResult,
  BlobCacheSource,
  CacheRegistration,
  CacheRevisionResult,
  CacheStatistics,
  CacheControlOperation,
} from '../../shared/data/CacheData.js';
import type { CacheCommand, CacheNotification } from '../../shared/protocol/CacheProtocol.js';
import type { ResourceClient, ResourceOperation } from './ResourceClient.js';
import { CacheByteClient } from './CacheByteClient.js';
import type { CacheBinding } from './CacheByteClient.js';

/** Scene-owned control facade; native storage/HTTP and all validity decisions stay in Resource Worker. */
export class CacheClient {
  readonly id: number;
  readonly ready: Promise<void>;
  readonly sourceRegistered = new CacheEvent<(options: CacheRegistration, record: BlobCacheSource) => void>();
  readonly invalidated = new CacheEvent<(sourceId: string | undefined) => void>();
  private readonly _resources: ResourceClient;
  private readonly _bytes: CacheByteClient;
  private readonly _operations = new Set<ResourceOperation<unknown>>();
  private readonly _registrations = new Map<number, CacheRegistration>();
  private _state: 'opening' | 'ready' | 'closed' = 'opening';
  private _error: unknown;

  /**
   * @internal
   * @param resources Existing bounded direct channel.
   * @param options New application/partition identity.
   * @throws Invalid input or channel/capacity failure.
   */
  constructor(resources: ResourceClient, options: unknown) {
    this._resources = resources;
    const operation = resources.requestCache({ action: 'initialize', options: readCachePartition(options) });
    this.id = operation.id;
    this._bytes = new CacheByteClient(resources, this);
    this._operations.add(operation);
    this.ready = this._initialize(operation);
  }
  /** Whether controls can use this initialized child partition. */
  get active(): boolean {
    return this._state === 'ready' && this._resources.active;
  }
  /** Whether this facade has irreversibly retired, including failed initialization. */
  get closed(): boolean {
    return this._state === 'closed';
  }
  /**
   * @internal
   * @returns No value for ready ownership.
   * @throws Original child/teardown cause for a retired owner.
   */
  requireActive(): void {
    if (!this.active) {
      throw this._error ?? new Error('Resource cache connection is closed.');
    }
  }
  /** Explicit local ledgers only; getStats reads actual native facts separately. */
  get diagnostics() {
    return {
      pending: this._operations.size,
      registrations: this._registrations.size,
      ...this._bytes.diagnostics,
    };
  }
  /**
   * @param sourceId New logical source, checked once before returning stable local methods.
   * @returns Request/current/accept/reject/release seam.
   * @throws Invalid source or closed ownership.
   */
  createSourceBinding(sourceId: string): CacheBinding {
    return this._bytes.createSourceBinding(sourceId);
  }

  /**
   * @param policy New enabled/ttlMs/maxBytes/maxEntries patch.
   * @returns Committed global policy.
   * @throws Input, storage or closed-channel failure.
   */
  async configure(policy: unknown): Promise<BlobCacheControl> {
    return (await this._call({
      action: 'configure',
      cacheId: this.id,
      policy: readCachePolicy(policy),
    })) as BlobCacheControl;
  }
  /**
   * @param options Original source/permission/revision and optional policy; additional local Provider data is never cloned.
   * @returns Committed source, after sourceRegistered.
   * @throws Input, permission, storage or channel failure.
   */
  async registerSource<T extends CacheRegistration>(options: T): Promise<BlobCacheSource> {
    return (await this._call(
      { action: 'register', cacheId: this.id, registration: readLocalCacheRegistration(options) },
      options
    )) as BlobCacheSource;
  }
  /**
   * @internal
   * @param options Source metadata admitted by the imagery receiving boundary; original object identity associates its registration event.
   * @returns Actual committed source record.
   * @throws Native or owner failure without recapturing internal fields.
   */
  async registerSourcePrepared(options: CacheRegistration): Promise<BlobCacheSource> {
    return (await this._call(
      { action: 'register', cacheId: this.id, registration: options },
      options
    )) as BlobCacheSource;
  }
  /**
   * @internal
   * @param command Control admitted at Scene ingress; partition identity is always attached by this actual owner.
   * @returns Result already checked at ResourceClient ingress.
   * @throws Native/closed/capacity failure.
   */
  executePrepared(command: CacheControlOperation): Promise<unknown> {
    return this._call({ ...command, cacheId: this.id });
  }
  /**
   * @param sourceId Logical source.
   * @param policy Source enabled/TTL patch.
   * @returns Committed source/policy generation.
   * @throws Unsupported source capacities, invalid identity, native or channel failure.
   */
  async configureSource(sourceId: string, policy: unknown): Promise<BlobCacheSource> {
    return (await this._call({
      action: 'configureSource',
      cacheId: this.id,
      sourceId: readCacheIdentifier(sourceId, 'sourceId'),
      policy: readCacheSourcePolicy(policy),
    })) as BlobCacheSource;
  }
  /**
   * @param scope Optional source/keys/revision/CAS.
   * @returns Committed physical fence, with a separate logical invalidation event.
   * @throws Input/native/channel failure.
   */
  async invalidate(scope: unknown = {}): Promise<BlobCacheInvalidationResult> {
    return (await this._call({
      action: 'invalidate',
      cacheId: this.id,
      scope: readCacheInvalidation(scope),
    })) as BlobCacheInvalidationResult;
  }
  /**
   * @param scope Optional sourceId only.
   * @returns Native clear/fence with no logical Scene refresh.
   * @throws Input/native/channel failure.
   */
  async clear(scope: unknown = {}): Promise<BlobCacheInvalidationResult> {
    return (await this._call({
      action: 'clear',
      cacheId: this.id,
      scope: readCacheClear(scope),
    })) as BlobCacheInvalidationResult;
  }
  /**
   * @param comparison sourceId/knownRevision/revision.
   * @returns Original unchanged/changed/superseded result.
   * @throws Input/native/channel failure.
   */
  async checkForUpdates(comparison: unknown): Promise<CacheRevisionResult> {
    return (await this._call({
      action: 'checkUpdates',
      cacheId: this.id,
      comparison: readCacheRevision(comparison),
    })) as CacheRevisionResult;
  }
  /**
   * @returns Real native counters, usage and committed policy after accepted writes finish; no per-frame query.
   * @throws Native/channel failure.
   */
  async getStats(): Promise<CacheStatistics> {
    return (await this._call({ action: 'stats', cacheId: this.id })) as CacheStatistics;
  }

  /**
   * @internal
   * @param event Already-admitted actual child notification for this cache id.
   * @returns No value; registration retains its original local argument.
   */
  receive(event: CacheNotification): void {
    if (this.closed) {
      return;
    }
    if (event.event === 'invalidated') {
      this._bytes.invalidate(event.sourceId);
      this.invalidated.raiseEvent(event.sourceId);
      return;
    }
    const options = this._registrations.get(event.requestId);
    if (options !== undefined) {
      this.sourceRegistered.raiseEvent(options, event.record);
    }
  }
  /**
   * @internal
   * @param error Actual teardown/channel cause.
   * @returns No value; settles logical owners, without claiming their native work has ended.
   */
  close(error: unknown): void {
    if (this.closed) {
      return;
    }
    this._state = 'closed';
    this._error = error;
    this._bytes.close(error);
    for (const operation of this._operations) {
      operation.cancel();
    }
    this._operations.clear();
    this._registrations.clear();
  }
  /**
   * @returns Completion of explicit child teardown; persisted bytes and resource channel survive.
   * @throws Actual teardown post/native failure.
   */
  async destroy(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.close(new Error('Resource cache connection was destroyed.'));
    if (this._resources.active) {
      await this._resources.requestCache({ action: 'destroy', cacheId: this.id }).promise;
    }
  }

  /**
   * @private Initialization must wait for a real child getStats/open result, rather than only constructing a native manager.
   */
  private async _initialize(operation: ResourceOperation<unknown>): Promise<void> {
    try {
      await operation.promise;
      if (this.closed) {
        throw this._error;
      }
      this._state = 'ready';
    } catch (error) {
      this.close(error);
      throw error;
    } finally {
      this._operations.delete(operation);
    }
  }
  /**
   * @private Explicit control calls share existing request admission; no new control queue, fallback or result-publication task exists.
   */
  private async _call(
    command: Exclude<CacheCommand, { action: 'request' }>,
    registration?: CacheRegistration
  ): Promise<unknown> {
    this.requireActive();
    const operation = this._resources.requestCache(command);
    this._operations.add(operation);
    if (registration !== undefined) {
      this._registrations.set(operation.id, registration);
    }
    try {
      return await operation.promise;
    } finally {
      this._operations.delete(operation);
      this._registrations.delete(operation.id);
    }
  }
}
