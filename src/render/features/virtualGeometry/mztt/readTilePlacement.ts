import { BoundingSphere, Cartesian3, FixedFrameTransforms, Matrix4 } from '@cesium/core';
import type { ModelCreateConfiguration } from '../../../../shared/protocol/ModelProtocol.js';
import type { PreparedMzttTile } from '../../../../shared/nanite/MzttTile.js';

export interface TileComponent {
  readonly geometry: number;
  readonly matrix: Matrix4;
  readonly color: readonly number[];
  readonly doubleSided: boolean;
  readonly blend: boolean;
}

export interface MzttDetailCandidate {
  readonly row: number;
  readonly index: number;
  readonly component: TileComponent;
  readonly bounds: BoundingSphere;
  readonly error: number;
}

/** Derive the stable ECEF transform and draw description once from admitted MZTT profile-1 tables. */
export function readTilePlacement(tile: PreparedMzttTile, configuration: ModelCreateConfiguration) {
  const words = new Uint32Array(tile.metadata);
  const floats = new Float32Array(tile.metadata);
  const doubles = new Float64Array(tile.metadata);
  const enu = FixedFrameTransforms.eastNorthUpToFixedFrame(
    new Cartesian3(doubles[2], doubles[3], doubles[4])
  );
  const base = Matrix4.fromArray(configuration.modelMatrix as number[]);
  Matrix4.multiply(base, enu, base);
  Matrix4.multiplyByUniformScale(base, configuration.scale, base);
  const local = configuration.mztt!.bounds;
  const sphere = BoundingSphere.transform(
    new BoundingSphere(new Cartesian3(local[0], local[1], local[2]), local[3]),
    base
  );
  // Fixed directory slots 1, 2 and 10 are placements, materials and reference words.
  const components: TileComponent[] = [];
  const detail: MzttDetailCandidate[] = [];
  const refs = words[36]! >>> 2;
  const materials = words[20]! >>> 2;
  const count = words[19]!;
  let row = words[18]! >>> 2;
  for (let index = 0; index < count; index++, row += 28) {
    const geometry = words[row + 2]!;
    const a = row / 2 + 2;
    const matrix = Matrix4.fromRowMajorArray([
      doubles[a]!,
      doubles[a + 1]!,
      doubles[a + 2]!,
      doubles[a + 3]!,
      doubles[a + 4]!,
      doubles[a + 5]!,
      doubles[a + 6]!,
      doubles[a + 7]!,
      doubles[a + 8]!,
      doubles[a + 9]!,
      doubles[a + 10]!,
      doubles[a + 11]!,
      0,
      0,
      0,
      1,
    ]);
    Matrix4.multiply(base, matrix, matrix);
    if (tile.geometries[geometry]!.kind === 'glass') {
      Matrix4.multiplyByUniformScale(matrix, doubles[5]!, matrix);
    }
    const material = materials + words[refs + words[row + 3]!]! * 8;
    const flags = words[material]!;
    components.push({
      geometry,
      matrix,
      color: Array.from(floats.subarray(material + 4, material + 8)),
      doubleSided: (flags & 4) !== 0,
      blend: (flags & 3) === 2,
    });
  }
  if (configuration.mztt!.detailCatalog !== undefined) {
    const rowsByGeometry = new Map<number, number>();
    const first = words[42]! >>> 2;
    const count = words[43]!;
    for (let index = 0; index < count; index++) {
      rowsByGeometry.set(words[first + index * 20 + 4]!, index);
    }
    for (const [index, component] of components.entries()) {
      const fine = rowsByGeometry.get(component.geometry);
      if (fine === undefined) {
        continue;
      }
      const record = first + fine * 20;
      const center = new Cartesian3(floats[record + 6], floats[record + 7], floats[record + 8]);
      const localSphere = new BoundingSphere(center, floats[record + 9]);
      detail.push({
        row: fine,
        index,
        component,
        bounds: BoundingSphere.transform(localSphere, component.matrix),
        error: floats[record + 10]! * Matrix4.getMaximumScale(component.matrix),
      });
    }
  }
  return { sphere, components, detail };
}
