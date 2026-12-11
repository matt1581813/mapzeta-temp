import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type { TileComponent } from './readTilePlacement.js';
import type { ScenePickResult } from '../../../../shared/data/ScenePick.js';

export interface MzttTriangle {
  component: number;
  page: number;
  cluster: number;
  triangle: number;
  vertex: number;
}
export type ResolveMztt = (hit: MzttTriangle) => Promise<ScenePickResult>;

/** Bind logical component and Feature addresses to this one admitted model registration. */
export function tilePickResolver(
  modelId: number,
  url: string,
  metadata: ArrayBuffer,
  components: readonly TileComponent[],
  resources: ResourceClient
): ResolveMztt {
  const words = new Uint32Array(metadata);
  const descriptor = words[44]! >>> 2;
  let feature: { token: string; url: string; total: number; length: number } | undefined;
  if (words[45]) {
    if (
      words[45] !== 1 ||
      words[descriptor] !== 0x54465a4d ||
      words[descriptor + 1] !== 1 ||
      words[descriptor + 2]! + words[descriptor + 3]! > words[39]!
    ) {
      throw new Error('Invalid MZTT feature descriptor.');
    }
    const path = new TextDecoder('utf-8', { fatal: true }).decode(
      new Uint8Array(metadata, words[38]! + words[descriptor + 2]!, words[descriptor + 3])
    );
    feature = {
      token: crypto.randomUUID(),
      url: new URL(path, url).href,
      total: words[descriptor + 4]!,
      length: words[descriptor + 5]!,
    };
  }
  return async ({ component, page, cluster, triangle, vertex }) => {
    const geometry = components[component]!.geometry;
    const hit = {
      kind: 'mztt' as const,
      modelId,
      component,
      geometry,
      triangle,
      ...(page === 0xffffffff ? {} : { page, cluster, clusterVertex: vertex }),
    };
    if (!feature) {
      return hit;
    }
    const result = await resources.requestNativeStream({
      action: 'pickFeature',
      ...feature,
      component,
      geometry,
      page,
      cluster,
      triangle,
      vertex,
    }).promise;
    if (result.kind !== 'feature') {
      throw new Error('Missing MZFT lookup result.');
    }
    return { ...hit, ...result.identity };
  };
}
