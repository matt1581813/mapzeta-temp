import { Cartesian3, Matrix4, Quaternion } from '@cesium/core';
import type { NativeModelPlacement } from '../../../src/render/features/virtualGeometry/NativeModelCollection.js';

export interface CatalogPlacement {
  readonly id: string;
  readonly segment?: string;
  readonly mesh: {
    readonly translation: readonly number[];
    readonly rotation: readonly number[];
    readonly scale: readonly number[];
    readonly color: readonly number[];
    readonly alpha: number;
    readonly twoSided: boolean;
  };
}

/** Nanite pages are in metres and the exported ordinary glass vertices are still in centimetres. */
export function placementFromCatalog(
  row: CatalogPlacement,
  axes: Matrix4,
  glass: boolean
): NativeModelPlacement {
  const { mesh } = row;
  const local = Matrix4.fromTranslationQuaternionRotationScale(
    new Cartesian3(mesh.translation[0]! * 0.01, mesh.translation[1]! * 0.01, mesh.translation[2]! * 0.01),
    new Quaternion(mesh.rotation[0]!, mesh.rotation[1]!, mesh.rotation[2]!, mesh.rotation[3]!),
    new Cartesian3(mesh.scale[0]!, mesh.scale[1]!, mesh.scale[2]!),
    new Matrix4()
  );
  const matrix = Matrix4.multiply(axes, local, new Matrix4());
  if (glass) {
    Matrix4.multiplyByUniformScale(matrix, 0.01, matrix);
  }
  return {
    id: row.id,
    matrix,
    color: [...mesh.color, glass ? mesh.alpha : 1],
    doubleSided: mesh.twoSided,
    ...(row.segment === undefined ? {} : { loadingGroup: row.segment }),
  };
}
