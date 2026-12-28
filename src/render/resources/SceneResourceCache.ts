import { Event as CacheEvent } from '@cesium/core';
import type {
  ResourceCacheConfiguration,
  SceneCacheCommand,
  SceneCacheResult,
} from '../../shared/protocol/SceneCacheProtocol.js';
import type { CacheCategory, CachePolicyDefinition, CachePolicyRecord } from '../../shared/data/CacheData.js';
import type { ResourceClient } from './ResourceClient.js';
import type { CacheClient } from './CacheClient.js';
import type { CacheBinding } from './CacheByteClient.js';

/** A resource reading bytes under one policy; invalidation cancels its in-flight cached requests. */
export interface CachePolicyConsumer {
  invalidateCache(): void;
}
interface PolicyEntry {
  readonly category: CacheCategory;
  readonly binding: CacheBinding;
  readonly consumers: Set<CachePolicyConsumer>;
}

/**
 * Viewer-lifetime Scene policy registry. The Resource Worker owns storage, keys and fences; this owner maps
 * policy ids to byte bindings and forwards committed invalidations to the resources currently using each policy.
 */
export class SceneResourceCache {
  readonly invalidated = new CacheEvent<(policyId: string | undefined) => void>();
  private readonly _policies = new Map<string, PolicyEntry>();
  private readonly _removeInvalidated: () => void;
  /**
   * @private Register the invalidation listener once, before any policy can commit.
   */
  private constructor(private readonly _cache: CacheClient) {
    this._removeInvalidated = _cache.invalidated.addEventListener(this._invalidated);
  }
  /**
   * @param resources Existing direct resource owner.
   * @param configuration Complete Viewer startup policy; it always overrides the stored global settings, including enabled.
   * @returns Actually initialized and configured partition.
   * @throws Native configuration/open failure after owned cleanup.
   */
  static async create(
    resources: ResourceClient,
    configuration: ResourceCacheConfiguration
  ): Promise<SceneResourceCache> {
    const { applicationId, partitionId, ...policy } = configuration;
    const cache = await resources.openCache({ applicationId, partitionId });
    const owner = new SceneResourceCache(cache);
    try {
      await cache.configure(policy);
      return owner;
    } catch (error) {
      await owner.destroy();
      throw error;
    }
  }
  /**
   * Register one policy for this Viewer lifetime. Its enabled/TTL values are authoritative for this startup; omission enables it with the global TTL.
   * @param definition Policy admitted at the Scene command boundary.
   * @returns Committed record; persisted is always true for a configured partition.
   * @throws Duplicate id, permission-partition conflict or native storage failure.
   */
  async createPolicy(definition: CachePolicyDefinition): Promise<CachePolicyRecord> {
    const { id, category, authPartition, contentRevision, key } = definition;
    if (this._policies.has(id)) {
      throw new Error(`Cache policy ${id} already exists in this Viewer.`);
    }
    // Reserve the id before the native await so a concurrent duplicate cannot register twice.
    const entry: PolicyEntry = {
      category,
      binding: this._cache.createSourceBinding(id),
      consumers: new Set(),
    };
    this._policies.set(id, entry);
    try {
      await this._cache.registerSourcePrepared({
        sourceId: id,
        authPartition,
        contentRevision,
        category,
        key,
        policy: {
          enabled: definition.enabled ?? true,
          ...(definition.ttlMs === undefined ? {} : { ttlMs: definition.ttlMs }),
        },
      });
    } catch (error) {
      this._policies.delete(id);
      throw error;
    }
    return { id, category, persisted: true };
  }
  /**
   * Ensure an internal resource policy (such as automatic `'terrain'` caching) is registered once without throwing on re-attach.
   */
  async ensurePolicy(definition: CachePolicyDefinition): Promise<CachePolicyRecord> {
    const existing = this._policies.get(definition.id);
    if (existing !== undefined) {
      return { id: definition.id, category: existing.category, persisted: true };
    }
    return this.createPolicy(definition);
  }
  /**
   * @param id Policy id received from main.
   * @returns Its byte binding for one-off loads such as models.
   * @throws Unknown policy id.
   */
  binding(id: string): CacheBinding {
    return this._entry(id).binding;
  }
  /**
   * @param id Policy id received from main.
   * @param consumer Resource that must be refreshed on invalidation.
   * @returns The policy's byte binding.
   * @throws Unknown policy id.
   */
  attach(id: string, consumer: CachePolicyConsumer): CacheBinding {
    const entry = this._entry(id);
    entry.consumers.add(consumer);
    return entry.binding;
  }
  /**
   * @param id Previously attached policy.
   * @param consumer Retiring resource.
   * @returns No value.
   */
  detach(id: string, consumer: CachePolicyConsumer): void {
    this._policies.get(id)?.consumers.delete(consumer);
  }
  /**
   * @param command Admitted explicit Scene control other than createPolicy.
   * @returns Corresponding native-checked result, retaining the actual action.
   * @throws Actual native/partition failure.
   */
  async execute(command: SceneCacheCommand): Promise<SceneCacheResult> {
    if (command.action === 'createPolicy') {
      return { action: 'createPolicy', value: await this.createPolicy(command.definition) };
    }
    const value = await this._cache.executePrepared(command);
    return { action: command.action, value } as SceneCacheResult;
  }
  /**
   * @returns Native close completion after removing listeners. GPU/image owners retire their leases first.
   * @throws Actual native close failure.
   */
  async destroy(): Promise<void> {
    this._removeInvalidated();
    this._policies.clear();
    await this._cache.destroy();
  }
  /**
   * @private Resources only receive ids main obtained from createPolicy, so an unknown id is a caller error.
   */
  private _entry(id: string): PolicyEntry {
    const entry = this._policies.get(id);
    if (entry === undefined) {
      throw new Error(`Unknown cache policy ${id}; create it with resourceCache.createCachePolicy first.`);
    }
    return entry;
  }
  /**
   * @private Cancel matching consumers' cached request generations, then notify GPU owners once per native invalidation.
   */
  private readonly _invalidated = (policyId: string | undefined): void => {
    for (const [id, entry] of this._policies) {
      if (policyId === undefined || policyId === id) {
        for (const consumer of entry.consumers) {
          consumer.invalidateCache();
        }
      }
    }
    this.invalidated.raiseEvent(policyId);
  };
}
