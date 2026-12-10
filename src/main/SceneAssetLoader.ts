import type { AssetLoaderGroup } from '../shared/assets/AssetLoaderOptions.js';
import type { GltfAssetOptions } from '../shared/assets/GltfAsset.js';
import type { TilesetAssetOptions } from '../shared/assets/TilesetAsset.js';
import type { ModelOptions } from '../shared/protocol/ModelProtocol.js';
import type { ModelHandle } from './ModelHandle.js';

export type NaniteAssetOptions = ModelOptions & { readonly type: 'nanite' | 'mztt' };

/** Main-thread group identity. Demand, queues, and GPU ownership stay in the Scene Worker. */
export class SceneAssetLoader {
  /** @internal Created by the owning scene. */
  constructor(
    private readonly _group: AssetLoaderGroup,
    private readonly _addModel: (options: ModelOptions, group: AssetLoaderGroup) => Promise<ModelHandle>
  ) {}

  async add(options: NaniteAssetOptions | GltfAssetOptions | TilesetAssetOptions): Promise<ModelHandle> {
    if (options?.type !== 'mztt' && options?.type !== 'nanite') {
      throw new TypeError('The grouped asset loader currently accepts only Nanite manifests and MZTT tiles.');
    }
    return this._addModel(options, this._group);
  }
}
