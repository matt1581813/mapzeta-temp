import { readQuantizedMeshProviderOptions } from '../../shared/terrain/QuantizedMesh.js';
import type {
  QuantizedMeshConfiguration,
  QuantizedMeshOptions,
} from '../../shared/terrain/QuantizedMesh.js';

/** Source properties for a Cesium Quantized-Mesh 1.0 provider; the provider supplies the fixed kind identity. */
export type QuantizedMeshProviderOptions = Omit<QuantizedMeshOptions, 'kind'>;

/** Attribution record returned by a Cesium ion asset endpoint. */
export interface CesiumIonAttribution {
  readonly html: string;
  readonly collapsible: boolean;
}

/** Options for resolving a Quantized-Mesh 1.0 terrain asset from Cesium ion (such as assetId `1` World Terrain). */
export interface CesiumIonTerrainOptions extends Omit<QuantizedMeshProviderOptions, 'url'> {
  /** Cesium ion access token with `assets:read` scope. */
  readonly accessToken: string;
  /** Optional Cesium ion REST API origin (default `'https://api.cesium.com'`). */
  readonly server?: string;
  /** Optional AbortSignal for cancelling the endpoint discovery request. */
  readonly signal?: AbortSignal;
}

interface CesiumIonEndpointPayload {
  readonly type?: unknown;
  readonly url?: unknown;
  readonly accessToken?: unknown;
  readonly attributions?: unknown;
}

const DEFAULT_CESIUM_ION_SERVER = 'https://api.cesium.com';
const CESIUM_WORLD_TERRAIN_ASSET_ID = 1;
const CESIUM_WORLD_BATHYMETRY_ASSET_ID = 2426648;

/** Independently created immutable Quantized-Mesh 1.0 terrain source. Downloading, decoding and GPU ownership begin only when a Viewer loads it. */
export class QuantizedMeshProvider {
  readonly #configuration: QuantizedMeshConfiguration;
  readonly #ionAssetId: number | undefined;
  readonly #attributions: readonly CesiumIonAttribution[];

  /**
   * Capture the tileset URL and extension preferences without creating a Worker, HTTP request or GPU resource.
   * @param options Base URL (or explicit `layer.json` URL), optional extension flags, headers, level clamp and cache policy.
   * @throws TypeError for unsupported or invalid source properties.
   */
  constructor(
    options: QuantizedMeshProviderOptions,
    metadata?: {
      readonly ionAssetId?: number;
      readonly attributions?: readonly CesiumIonAttribution[];
    }
  ) {
    this.#configuration = readQuantizedMeshProviderOptions(options);
    this.#ionAssetId = metadata?.ionAssetId;
    this.#attributions = Object.freeze([...(metadata?.attributions ?? [])]);
    Object.freeze(this);
  }

  /**
   * Resolve a Cesium ion terrain asset (Quantized-Mesh 1.0) via `/v1/assets/{assetId}/endpoint`
   * and return a frozen `QuantizedMeshProvider` carrying its asset Bearer token and isolated cache partition.
   */
  static async fromIonAssetId(
    assetId: number,
    options: CesiumIonTerrainOptions
  ): Promise<QuantizedMeshProvider> {
    if (!Number.isInteger(assetId) || assetId <= 0) {
      throw new RangeError('Cesium ion assetId must be a positive integer.');
    }
    if (typeof options !== 'object' || options === null) {
      throw new TypeError('Cesium ion terrain options must be an object.');
    }
    const token = typeof options.accessToken === 'string' ? options.accessToken.trim() : '';
    if (token.length === 0) {
      throw new TypeError('Cesium ion accessToken must be a non-empty string.');
    }
    const server = (options.server ?? DEFAULT_CESIUM_ION_SERVER).replace(/\/+$/, '');
    const endpointUrl = `${server}/v1/assets/${assetId}/endpoint?access_token=${encodeURIComponent(token)}`;
    const response = await fetch(endpointUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (!response.ok) {
      throw new Error(`Cesium ion endpoint request failed for asset ${assetId} (HTTP ${response.status}).`);
    }
    const payload = (await response.json()) as CesiumIonEndpointPayload;
    if (payload.type !== 'TERRAIN' || typeof payload.url !== 'string' || payload.url.trim().length === 0) {
      throw new TypeError(
        `Cesium ion asset ${assetId} is not a valid TERRAIN endpoint (type=${String(payload.type)}).`
      );
    }
    const assetToken = typeof payload.accessToken === 'string' ? payload.accessToken.trim() : '';
    const mergedHeaders: Record<string, string> = {
      ...(options.headers ?? {}),
      ...(assetToken.length > 0 ? { Authorization: `Bearer ${assetToken}` } : {}),
    };
    const {
      accessToken: _accessToken,
      server: _server,
      signal: _signal,
      headers: _headers,
      cache,
      ...rest
    } = options;
    const normalTag = rest.normalMode ?? (rest.requestVertexNormals === false ? 'computed' : 'auto');
    const defaultCache =
      cache === undefined
        ? {
            id: `terrain:ion:${assetId}:${normalTag}:${rest.requestWaterMask ? 1 : 0}:${rest.requestMetadata === false ? 0 : 1}`,
            authPartition: 'cesium-ion',
            contentRevision: '1',
          }
        : cache;
    const attributions: CesiumIonAttribution[] = [];
    if (Array.isArray(payload.attributions)) {
      for (const item of payload.attributions) {
        if (typeof item === 'object' && item !== null) {
          const rec = item as Record<string, unknown>;
          if (typeof rec.html === 'string' && rec.html.length > 0) {
            attributions.push(
              Object.freeze({
                html: rec.html,
                collapsible: rec.collapsible !== false,
              })
            );
          }
        }
      }
    }
    return new QuantizedMeshProvider(
      {
        ...rest,
        url: payload.url.trim(),
        ...(Object.keys(mergedHeaders).length > 0 ? { headers: mergedHeaders } : {}),
        cache: defaultCache,
      },
      { ionAssetId: assetId, attributions }
    );
  }

  /**
   * Convenience helper resolving Cesium World Terrain (Cesium ion assetId `1`) as a Quantized-Mesh 1.0 provider.
   */
  static createWorldTerrainAsync(options: CesiumIonTerrainOptions): Promise<QuantizedMeshProvider> {
    return QuantizedMeshProvider.fromIonAssetId(CESIUM_WORLD_TERRAIN_ASSET_ID, options);
  }

  /**
   * Convenience helper resolving Cesium World Bathymetry (Cesium ion assetId `2426648`) as a Quantized-Mesh 1.0 provider.
   */
  static createWorldBathymetryAsync(options: CesiumIonTerrainOptions): Promise<QuantizedMeshProvider> {
    return QuantizedMeshProvider.fromIonAssetId(CESIUM_WORLD_BATHYMETRY_ASSET_ID, options);
  }

  /** Admitted immutable source descriptor sent to the Scene Worker. */
  get configuration(): QuantizedMeshConfiguration {
    return this.#configuration;
  }

  /** Cesium ion asset id when constructed via `fromIonAssetId` / `createWorldTerrainAsync`. */
  get ionAssetId(): number | undefined {
    return this.#ionAssetId;
  }

  /** Optional asset attribution records returned by Cesium ion. */
  get attributions(): readonly CesiumIonAttribution[] {
    return this.#attributions;
  }
}
