import { readTerrainRgbProviderOptions } from '../../shared/terrain/TerrainRgb.js';
import type { TerrainRgbOptions, TerrainRgbConfiguration } from '../../shared/terrain/TerrainRgb.js';

/** Source properties for a Terrain-RGB provider; the provider supplies the fixed encoding identity. */
export type TerrainRgbProviderOptions = Omit<TerrainRgbOptions, 'kind'>;

/** Independently created immutable terrain source. Downloading, mesh generation and GPU ownership begin only when a Viewer loads it. */
export class TerrainRgbProvider {
  readonly #configuration: TerrainRgbConfiguration;

  /** Capture the source without creating a Worker, request or GPU resource.
   * @param options PNG URL template, source tileSize/maximumLevel/heightReference and optional grid, scheme, height range and degree bounds.
   * @returns An immutable provider, reusable by multiple Viewers with independent runtime resources.
   * @throws TypeError for unsupported or invalid source properties.
   */
  constructor(options: TerrainRgbProviderOptions) {
    this.#configuration = readTerrainRgbProviderOptions(options);
    Object.freeze(this);
  }

  /** Admitted source data sent to the Scene Worker; no class instance, callback or runtime resource crosses the channel. */
  get configuration(): TerrainRgbConfiguration {
    return this.#configuration;
  }
}
