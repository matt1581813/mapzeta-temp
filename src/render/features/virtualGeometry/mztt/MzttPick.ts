import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type { TileComponent } from './installTile.js';
import type { NativeGeometryBank } from '../NativeGeometryBank.js';
import type { ScenePickResult } from '../../../../shared/data/ScenePick.js';
import type { PickDraws } from '../../picking/PickPass.js';
import type { NativeGpuClusterRaster } from '../NativeGpuClusterRaster.js';

export interface PickPlacement {
  component: number;
  bank: NativeGeometryBank;
}
export interface MzttTriangle {
  component: number;
  page: number;
  cluster: number;
  triangle: number;
  vertex: number;
}
export type ResolveMztt = (hit: MzttTriangle) => Promise<ScenePickResult>;
/** Capture installed addresses while encoding; later eviction and reuse cannot change this click. */
export function pickRaster(
  raster: NativeGpuClusterRaster,
  pick: PickDraws,
  placements: readonly PickPlacement[],
  resolve: ResolveMztt
): void {
  const snapshot = placements.map(snapshotPlacement);
  raster.encodePick(pick, (bank, instance, first, vertex) =>
    resolveSnapshot(snapshot[instance]!, bank, first, vertex, resolve)
  );
}
export const snapshotPlacement = ({ component, bank }: PickPlacement) => ({
  component,
  pages: bank.directory.pages.flatMap((info, page) => {
    const address = bank.pickPageAddress(page);
    return address ? [{ info, page, address }] : [];
  }),
});
export function resolveSnapshot(
  source: ReturnType<typeof snapshotPlacement>,
  bank: number,
  first: number,
  vertex: number,
  resolve: ResolveMztt
) {
  for (const { info, page, address } of source.pages) {
    const offset = first - address.indexBase;
    if (address.bank !== bank || offset < 0 || offset >= info.triangleCount * 3) continue;
    const logical = info.indexBase + offset;
    const rows = info.clusters;
    for (let i = 0, count = rows instanceof Uint32Array ? rows.length / 5 : rows.length; i < count; i++) {
      const base = rows instanceof Uint32Array ? rows[i * 5 + 4]! : rows[i]!.indexBase;
      const triangles = rows instanceof Uint32Array ? rows[i * 5 + 1]! : rows[i]!.triangles;
      if (logical < base || logical >= base + triangles * 3) continue;
      const vbase = rows instanceof Uint32Array ? rows[i * 5 + 3]! : rows[i]!.vertexBase;
      return resolve({
        component: source.component,
        page,
        cluster: i,
        triangle: (logical - base) / 3,
        vertex: vertex - address.vertexBase + info.vertexBase - vbase,
      });
    }
  }
  throw new Error('Pick hit does not belong to the submitted MZTT geometry.');
}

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
    )
      throw new Error('Invalid MZTT feature descriptor.');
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
    if (!feature) return hit;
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
    if (result.kind !== 'feature') throw new Error('Missing MZFT lookup result.');
    return { ...hit, ...result.identity };
  };
}
