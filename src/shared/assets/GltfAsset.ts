import type { ModelOptions } from '../protocol/ModelProtocol.js';

/** Reserved for the grouped loader. scene.models.add retains the existing glTF implementation. */
export type GltfAssetOptions = ModelOptions & { readonly type: 'gltf' };
