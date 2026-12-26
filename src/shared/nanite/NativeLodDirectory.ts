/**
 * Deprecated MZTT v1/v2 native LOD directory types kept temporarily for decoupled legacy files
 * awaiting git removal. Active runtime paths use SI-meter `MznMeshDirectoryView` in `MznFormat.ts`.
 */
export interface NativeLodCluster {
  readonly vertices: number;
  readonly triangles: number;
  readonly flags: number;
  readonly vertexBase: number;
  readonly indexBase: number;
}

export type NativeLodClusterRows = readonly NativeLodCluster[] | Uint32Array;
export type NativeLodWords = readonly number[] | Uint32Array;
export const nativeLodClusterStride = 5;

export interface NativeLodPage<Rows extends NativeLodClusterRows = NativeLodClusterRows> {
  readonly sha256?: string;
  readonly byteLength: number;
  readonly dependencies: NativeLodWords;
  readonly vertexBase: number;
  readonly indexBase: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly clusters: Rows;
}

export interface NativeLodPart {
  readonly page: number;
  readonly firstCluster: number;
  readonly numClusters: number;
  readonly leafCounter: number;
  readonly locations: NativeLodWords;
}

export interface NativeLodParent {
  readonly group: number;
  readonly part: number;
  readonly clusters: NativeLodWords;
}

export interface NativeLodGroup {
  readonly pages: NativeLodWords;
  readonly parts: readonly NativeLodPart[];
  readonly parents: readonly NativeLodParent[];
}

export interface NativeLodDirectory<Rows extends NativeLodClusterRows = NativeLodClusterRows> {
  readonly format: 'native-lod-directory-v1' | 'native-lod-directory-v2';
  readonly engineCommit: string;
  readonly resource: string;
  readonly hierarchy: NativeLodWords;
  readonly roots: NativeLodWords;
  readonly rootReferences: NativeLodWords;
  readonly pageRanges: NativeLodWords;
  readonly pages: readonly NativeLodPage<Rows>[];
  readonly groups: readonly NativeLodGroup[];
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly clusterLod?: NativeLodWords;
}

export function nativeLodClusterCount(rows: NativeLodClusterRows): number {
  return rows instanceof Uint32Array ? rows.length / nativeLodClusterStride : rows.length;
}

/** @deprecated Legacy MZTT directory validation was retired in favor of `MznFormat.ts`. */
export function validateNativeLodBinaryViews(_value: NativeLodDirectory<Uint32Array>): void {
  throw new Error('Legacy MZTT NativeLodDirectory parser has been removed; use MZN v1 (MznFormat.ts).');
}
