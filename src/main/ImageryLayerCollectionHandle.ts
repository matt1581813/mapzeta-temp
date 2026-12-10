import { readImageryLayerOptions } from '../shared/protocol/ImageryProtocol.js';
import type {
  ImageryLayerOptions,
  ImageryLayerSnapshot,
  ImageryTileError,
} from '../shared/protocol/ImageryProtocol.js';
import type { SceneWorkerClient } from './bridge/SceneWorkerClient.js';
import type { ResourceCacheHandle } from './ResourceCacheHandle.js';
import { ImageryLayerHandle } from './ImageryLayerHandle.js';
import { GeographicTilingScheme } from '../shared/tiling/GeographicTilingScheme.js';
import { WebMercatorTilingScheme } from '../shared/tiling/WebMercatorTilingScheme.js';

/** Public imagery identities; no raster bytes, resource work or rendering execute on main. */
export class ImageryLayerCollectionHandle {
  private readonly _layers = new Map<number, ImageryLayerHandle>();
  private _nextId = 1;
  /**
   * @internal
   * @param bridge This Viewer's existing channel.
   * @param cache Same Viewer's policy owner, which converts source.cache handles to ids.
   */
  constructor(
    private readonly _bridge: SceneWorkerClient,
    private readonly _cache: ResourceCacheHandle
  ) {
    _bridge.addEventListener('imageryLayerState', this._onState);
    _bridge.addEventListener('imageryTileErrors', this._onTileErrors);
    _bridge.addEventListener('error', this._onError);
  }
  /**
   * @param options Source descriptor, optional show/alpha/insertion and creation-only local signal.
   * @returns Loading handle after short ACK; readyPromise is source/program readiness, not tile convergence.
   * @throws Invalid descriptor/cancellation/closed owner or actual creation failure.
   */
  async add(options: ImageryLayerOptions): Promise<ImageryLayerHandle> {
    this._bridge.requireLive();
    const { configuration, index, signal } = readImageryLayerOptions(this._wireOptions(options));
    if (signal?.aborted) {
      throw new DOMException('Imagery layer creation was aborted.', 'AbortError');
    }
    const id = this._nextId++;
    const handle = new ImageryLayerHandle(
      this._bridge,
      {
        id,
        status: 'loading',
        revision: 0,
        index: index ?? this._layers.size,
        show: configuration.show,
        alpha: configuration.alpha,
      },
      signal,
      this._removed
    );
    this._layers.set(id, handle);
    try {
      handle.adopt(
        await this._bridge.requestImagery({ type: 'createImageryLayer', id, configuration, index })
      );
      return handle;
    } catch (error) {
      this._layers.delete(id);
      handle.close(error);
      throw error;
    }
  }
  /** Count of current main-local identities, with readiness on individual handles. */
  get length(): number {
    return this._layers.size;
  }
  /**
   * @param layer Actual handle.
   * @returns Whether this same Viewer owns it.
   */
  contains(layer: ImageryLayerHandle): boolean {
    return this._layers.get(layer.id) === layer;
  }
  /** Release local readiness/listeners once; Viewer shutdown does not send one removal RPC per layer.
   * @returns No value.
   */
  destroy(): void {
    this._bridge.removeEventListener('imageryLayerState', this._onState);
    this._bridge.removeEventListener('imageryTileErrors', this._onTileErrors);
    this._bridge.removeEventListener('error', this._onError);
    for (const layer of this._layers.values()) {
      layer.close(new Error('Viewer was destroyed.'));
    }
    this._layers.clear();
  }
  /**
   * @private Only current identities consume actual source transitions.
   */
  private readonly _onState = (event: Event): void => {
    const state = (event as CustomEvent<ImageryLayerSnapshot>).detail;
    this._layers.get(state.id)?.adopt(state);
    if (state.status === 'destroyed') {
      this._layers.delete(state.id);
    }
  };
  /**
   * @private One coalesced Worker batch; records for already-removed identities are dropped.
   */
  private readonly _onTileErrors = (event: Event): void => {
    for (const record of (event as CustomEvent<readonly ImageryTileError[]>).detail) {
      this._layers.get(record.layer)?.dispatchTileError(record);
    }
  };
  /**
   * @private Real channel faults settle pending local readiness.
   */
  private readonly _onError = (event: Event): void => {
    for (const layer of this._layers.values()) {
      layer.close((event as ErrorEvent).error);
    }
  };
  /**
   * @private Replace policy handles and tiling entities by their complete wire data only at source creation. Modification: Codex, 2026-11-10; preserve custom tiling roots, ellipsoid and extent without sending class methods.
   */
  private _wireOptions(options: ImageryLayerOptions): unknown {
    const source = options?.source;
    const cache = source?.cache;
    const scheme = source?.tilingScheme;
    if (scheme === undefined && cache === undefined) {
      return options;
    }
    if (
      scheme !== undefined &&
      typeof scheme !== 'string' &&
      !(scheme instanceof GeographicTilingScheme) &&
      !(scheme instanceof WebMercatorTilingScheme)
    ) {
      throw new TypeError(
        'Imagery tilingScheme must be a GeographicTilingScheme or WebMercatorTilingScheme instance.'
      );
    }
    return {
      ...options,
      source: {
        ...source,
        ...(cache === undefined ? {} : { cache: this._cache.policyId(cache) }),
        ...(scheme instanceof GeographicTilingScheme || scheme instanceof WebMercatorTilingScheme
          ? { tilingScheme: scheme.configuration }
          : {}),
      },
    };
  }
  /**
   * @private Called after real removal acknowledgement.
   */
  private readonly _removed = (id: number): void => {
    this._layers.delete(id);
  };
}
