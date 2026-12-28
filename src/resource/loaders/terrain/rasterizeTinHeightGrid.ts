import type { Rectangle } from '@cesium/core';
import type { TerrainHeightGridData } from '../../../shared/heightfield/HeightfieldContract.js';
import type { TerrainIndexArray } from '../../../shared/terrain/TerrainMeshData.js';
import { extractTerrainHeightGrid } from './extractTerrainHeightGrid.js';

/**
 * Rasterize a Quantized-Mesh TIN in normalized `(u, v) in [0, 1]^2` coordinates onto a regular
 * bare-terrain `TerrainHeightGridData` grid (with 1-sample halo) for Layer A `BareTerrainHeightfield`.
 *
 * Uses per-triangle tight bounding-box scanline barycentric interpolation (O(T + N^2)).
 */
export function rasterizeTinHeightGrid(options: {
  readonly gridSize: number;
  readonly rectangle: Rectangle;
  readonly uNormalized: Float64Array;
  readonly vNormalized: Float64Array;
  readonly heights: Float64Array;
  readonly indices: TerrainIndexArray;
  readonly surfaceIndexCount: number;
}): TerrainHeightGridData | undefined {
  const size = options.gridSize;
  if (size < 2) {
    return undefined;
  }
  const interior = new Float64Array(size * size);
  interior.fill(NaN);
  const last = size - 1;
  const uArr = options.uNormalized;
  const vArr = options.vNormalized;
  const hArr = options.heights;
  const indices = options.indices;
  const eps = -1e-6;

  for (let i = 0; i < options.surfaceIndexCount; i += 3) {
    const i0 = indices[i]!;
    const i1 = indices[i + 1]!;
    const i2 = indices[i + 2]!;
    const x0 = uArr[i0]! * last;
    const y0 = (1 - vArr[i0]!) * last;
    const x1 = uArr[i1]! * last;
    const y1 = (1 - vArr[i1]!) * last;
    const x2 = uArr[i2]! * last;
    const y2 = (1 - vArr[i2]!) * last;

    const denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    if (Math.abs(denom) < 1e-12) {
      continue;
    }
    const invDenom = 1 / denom;

    const minCol = Math.max(0, Math.floor(Math.min(x0, x1, x2) - 1e-5));
    const maxCol = Math.min(last, Math.ceil(Math.max(x0, x1, x2) + 1e-5));
    const minRow = Math.max(0, Math.floor(Math.min(y0, y1, y2) - 1e-5));
    const maxRow = Math.min(last, Math.ceil(Math.max(y0, y1, y2) + 1e-5));
    const h0 = hArr[i0]!;
    const h1 = hArr[i1]!;
    const h2 = hArr[i2]!;

    for (let row = minRow; row <= maxRow; row++) {
      const dy2 = row - y2;
      const rowOffset = row * size;
      for (let col = minCol; col <= maxCol; col++) {
        const dx2 = col - x2;
        const w0 = ((y1 - y2) * dx2 + (x2 - x1) * dy2) * invDenom;
        if (w0 < eps) {
          continue;
        }
        const w1 = ((y2 - y0) * dx2 + (x0 - x2) * dy2) * invDenom;
        if (w1 < eps) {
          continue;
        }
        const w2 = 1 - w0 - w1;
        if (w2 < eps) {
          continue;
        }
        interior[rowOffset + col] = w0 * h0 + w1 * h1 + w2 * h2;
      }
    }
  }

  // Fill any unhit pixel caused by degenerate sliver edges via 4-neighbor relaxation (at most 2 passes).
  let missing = 0;
  for (let i = 0; i < interior.length; i++) {
    if (!Number.isFinite(interior[i])) {
      missing++;
    }
  }
  if (missing > 0 && missing < interior.length) {
    for (let pass = 0; pass < 2 && missing > 0; pass++) {
      for (let row = 0; row < size; row++) {
        for (let col = 0; col < size; col++) {
          const idx = row * size + col;
          if (Number.isFinite(interior[idx])) {
            continue;
          }
          let sum = 0;
          let count = 0;
          if (col > 0 && Number.isFinite(interior[idx - 1])) {
            sum += interior[idx - 1]!;
            count++;
          }
          if (col < last && Number.isFinite(interior[idx + 1])) {
            sum += interior[idx + 1]!;
            count++;
          }
          if (row > 0 && Number.isFinite(interior[idx - size])) {
            sum += interior[idx - size]!;
            count++;
          }
          if (row < last && Number.isFinite(interior[idx + size])) {
            sum += interior[idx + size]!;
            count++;
          }
          if (count > 0) {
            interior[idx] = sum / count;
            missing--;
          }
        }
      }
    }
  }

  return extractTerrainHeightGrid({
    gridSize: size,
    rectangle: options.rectangle,
    interiorHeights: interior,
    halo: 1,
  });
}
