import {
  readCachePolicy,
  readCacheSourcePolicy,
  readCachePolicyDefinition,
  readCacheIdentifier,
} from '../shared/data/CacheConfiguration.js';
import type {
  CachePolicy,
  CacheSourcePolicy,
  CacheCategory,
  CachePolicyDefinition,
  BlobCacheControl,
  BlobCacheSource,
  BlobCacheInvalidationResult,
  CacheRevisionResult,
  CacheStatistics,
} from '../shared/data/CacheData.js';
import type { SceneWorkerClient } from './bridge/SceneWorkerClient.js';

/** Public createCachePolicy input; key rules default to the full normalized URL and no headers. */
export type CachePolicyOptions = Omit<CachePolicyDefinition, 'key'> & {
  readonly key?: Partial<CachePolicyDefinition['key']>;
};

/** Frozen policy handle returned by createCachePolicy. Resources reference it as source.cache; only its id crosses threads. */
export class ResourceCachePolicy {
  /**
   * @internal
   * @param id Viewer-unique policy id.
   * @param category Resource family.
   * @param persisted False when the Viewer has no cache partition and the policy is inert.
   */
  constructor(
    readonly id: string,
    readonly category: CacheCategory,
    readonly persisted: boolean
  ) {
    Object.freeze(this);
  }
}

/** Explicit controls for the configured Viewer cache. Storage, byte leases and layer refresh stay in their actual Workers. */
export class ResourceCacheHandle {
  private readonly _policies = new Map<string, ResourceCachePolicy>();
  /**
   * @private Last content revision known for each policy; checkForUpdates compares against it and advances it on change.
   */
  private readonly _revisions = new Map<string, string>();
  /**
   * @internal
   * @param bridge Existing bounded Scene transport; no additional worker or channel.
   */
  constructor(private readonly _bridge: SceneWorkerClient) {}
  /**
   * Create a cache policy once per Viewer. Without a Viewer resourceCache the returned policy is inert (persisted=false) and resources use the network.
   * @param options Policy identity, category, permission partition, content revision, optional enabled/TTL and key rules.
   * @returns Frozen handle for source.cache and the controls below.
   * @throws Invalid definition, duplicate id or native registration failure.
   */
  async createCachePolicy(options: CachePolicyOptions): Promise<ResourceCachePolicy> {
    const definition = readCachePolicyDefinition(options);
    if (this._policies.has(definition.id)) {
      throw new Error(`Cache policy ${definition.id} already exists in this Viewer.`);
    }
    const record = (await this._bridge.requestResourceCache({ action: 'createPolicy', definition })).value;
    const policy = new ResourceCachePolicy(record.id, record.category, record.persisted);
    this._policies.set(policy.id, policy);
    this._revisions.set(policy.id, definition.contentRevision);
    return policy;
  }
  /**
   * @param policy Partition-global encoded-byte persistence settings; capacity is not GPU texture memory.
   * @returns Actual committed policy.
   * @throws Invalid input or unconfigured/native owner failure.
   */
  async configure(policy: CachePolicy): Promise<BlobCacheControl> {
    return (await this._bridge.requestResourceCache({ action: 'configure', policy: readCachePolicy(policy) }))
      .value;
  }
  /**
   * @param policy Handle from createCachePolicy.
   * @param patch Policy enabled/TTL only; byte/entry capacity remains global.
   * @returns Actual committed policy state.
   * @throws Foreign handle, invalid patch or native failure.
   */
  async configurePolicy(policy: ResourceCachePolicy, patch: CacheSourcePolicy): Promise<BlobCacheSource> {
    return (
      await this._bridge.requestResourceCache({
        action: 'configureSource',
        sourceId: this.policyId(policy),
        policy: readCacheSourcePolicy(patch),
      })
    ).value;
  }
  /**
   * @param policy Optional handle; omission invalidates every policy.
   * @returns Native physical completion; resources using the policy reload through the real invalidation event.
   * @throws Foreign handle or native failure.
   */
  async invalidate(policy?: ResourceCachePolicy): Promise<BlobCacheInvalidationResult> {
    return (
      await this._bridge.requestResourceCache({
        action: 'invalidate',
        scope: policy === undefined ? {} : { sourceId: this.policyId(policy) },
      })
    ).value;
  }
  /**
   * @param policy Optional handle; omission clears the partition.
   * @returns Actual physical clear without a resource reload.
   * @throws Foreign handle or native failure.
   */
  async clear(policy?: ResourceCachePolicy): Promise<BlobCacheInvalidationResult> {
    return (
      await this._bridge.requestResourceCache({
        action: 'clear',
        scope: policy === undefined ? {} : { sourceId: this.policyId(policy) },
      })
    ).value;
  }
  /**
   * @param policy Handle from createCachePolicy.
   * @param revision New application content revision.
   * @returns changed (old data invalidated and the revision becomes current), unchanged or superseded.
   * @throws Foreign handle, invalid revision or native failure.
   */
  async checkForUpdates(policy: ResourceCachePolicy, revision: string): Promise<CacheRevisionResult> {
    const sourceId = this.policyId(policy);
    const result = (
      await this._bridge.requestResourceCache({
        action: 'checkUpdates',
        comparison: {
          sourceId,
          knownRevision: this._revisions.get(sourceId)!,
          revision: readCacheIdentifier(revision, 'revision'),
        },
      })
    ).value;
    if (result.status === 'changed') {
      this._revisions.set(sourceId, revision);
    }
    return result;
  }
  /**
   * @param policy Optional handle; omission returns partition totals.
   * @returns Explicit native counters; never called from a frame.
   * @throws Foreign handle or native failure.
   */
  async getStats(policy?: ResourceCachePolicy): Promise<CacheStatistics> {
    return (
      await this._bridge.requestResourceCache(
        policy === undefined ? { action: 'stats' } : { action: 'stats', sourceId: this.policyId(policy) }
      )
    ).value;
  }
  /**
   * @internal
   * @param policy Public source.cache value.
   * @returns Its id when this Viewer created it.
   * @throws TypeError for plain objects or another Viewer's handle.
   */
  policyId(policy: unknown): string {
    if (!(policy instanceof ResourceCachePolicy) || this._policies.get(policy.id) !== policy) {
      throw new TypeError("cache must be a policy created by this Viewer's resourceCache.createCachePolicy.");
    }
    return policy.id;
  }
}
