import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type { TileComponent } from './readTilePlacement.js';
import type { ScenePickResult } from '../../../../shared/data/ScenePick.js';
import type { FeatureDescriptor } from '../../../../shared/nanite/NativeStream.js';

export interface MzttTriangle {
  component: number;
  page: number;
  cluster: number;
  triangle: number;
  vertex: number;
}
export type ResolveMztt = (hit: MzttTriangle) => Promise<ScenePickResult>;

/** Parse the optional MZFT sidecar descriptor embedded in an MZTT header once per mounted tile. */
export function readTileFeatureDescriptor(
  url: string,
  metadata: ArrayBuffer
): FeatureDescriptor | undefined {
  const words = new Uint32Array(metadata);
  const descriptor = words[44]! >>> 2;
  if (!words[45]) {
    return undefined;
  }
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
  return {
    token: crypto.randomUUID(),
    url: new URL(path, url).href,
    total: words[descriptor + 4]!,
    length: words[descriptor + 5]!,
  };
}

/** Bind logical component and Feature addresses to this one admitted model registration. */
export function tilePickResolver(
  modelId: number,
  url: string,
  metadata: ArrayBuffer,
  components: readonly TileComponent[],
  resources: ResourceClient,
  feature: FeatureDescriptor | undefined = readTileFeatureDescriptor(url, metadata)
): ResolveMztt {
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
