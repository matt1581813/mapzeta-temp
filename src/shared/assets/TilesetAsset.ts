import type { ModelOptions } from '../protocol/ModelProtocol.js';

/** Reserved entry for a tileset's root document and its placement. */
export interface TilesetAssetOptions extends Omit<ModelOptions, 'type'> {
  readonly type: '3dtiles';
}
