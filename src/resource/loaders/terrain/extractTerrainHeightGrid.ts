import type { Rectangle } from '@cesium/core';
import type { TerrainHeightGridData } from '../../../shared/heightfield/HeightfieldContract.js';

/** Inputs for extracting a tile-level numeric height grid with optional halo border. */
export interface ExtractTerrainHeightGridOptions {
  /** Interior grid width/height (e.g. 17, 33, 65, 129, 257). */
  readonly gridSize: number;
  /** Geographic tile rectangle in radians. */
  readonly rectangle: Rectangle;
  /** Row-major (north→south, west→east) double-precision interior elevations; NaN marks out-of-coverage/NoData. */
  readonly interiorHeights: Float64Array;
  /** Optional sampler for border halo samples outside [0..gridSize-1]; returning NaN falls back to nearest interior edge. */
  readonly sampleHalo?: (longitudeRad: number, latitudeRad: number) => number;
  /** Extra border samples per side (default 1). */
  readonly halo?: number;
}

const HALF_PI = Math.PI * 0.5;
const TWO_PI = Math.PI * 2;

/**
 * Extract a tile-level bare-terrain height grid (Float64 referenceHeight + Float32 relative heights + halo)
 * for Layer A (BareTerrainHeightfield) and Terrain Nanite (TerrainHeightfieldPool).
 * @param options Interior Float64 elevations, geographic bounds and optional halo sampler.
 * @returns Owned TerrainHeightGridData, or undefined if no interior sample is finite.
 */
export function extractTerrainHeightGrid(
  options: ExtractTerrainHeightGridOptions
): TerrainHeightGridData | undefined {
  const size = options.gridSize;
  const halo = options.halo ?? 1;
  const interior = options.interiorHeights;
  let minimumHeight = Infinity;
  let maximumHeight = -Infinity;
  for (let i = 0; i < interior.length; i++) {
    const h = interior[i]!;
    if (!Number.isFinite(h)) {
      continue;
    }
    if (h < minimumHeight) {
      minimumHeight = h;
    }
    if (h > maximumHeight) {
      maximumHeight = h;
    }
  }
  if (!Number.isFinite(minimumHeight) || !Number.isFinite(maximumHeight)) {
    return undefined;
  }
  const referenceHeight = (minimumHeight + maximumHeight) * 0.5;
  const stride = size + halo * 2;
  const relativeHeights = new Float32Array(stride * stride);

  // Copy interior samples relative to double-precision referenceHeight.
  for (let row = 0; row < size; row++) {
    const dstRow = (row + halo) * stride + halo;
    const srcRow = row * size;
    for (let col = 0; col < size; col++) {
      const h = interior[srcRow + col]!;
      relativeHeights[dstRow + col] = Number.isFinite(h) ? h - referenceHeight : NaN;
    }
  }

  // Fill halo ring using the optional exact sampler, falling back to clamped edge values so boundaries never introduce false NaN discards.
  if (halo > 0) {
    const rect = options.rectangle;
    const dLon = (rect.east - rect.west) / (size - 1);
    const dLat = (rect.north - rect.south) / (size - 1);
    const sampleHalo = options.sampleHalo;
    for (let gy = 0; gy < stride; gy++) {
      const row = gy - halo;
      const isRowHalo = row < 0 || row >= size;
      const lat = Math.max(-HALF_PI, Math.min(HALF_PI, rect.north - row * dLat));
      const clampedRow = Math.max(0, Math.min(size - 1, row));
      for (let gx = 0; gx < stride; gx++) {
        const col = gx - halo;
        if (!isRowHalo && col >= 0 && col < size) {
          continue;
        }
        const clampedCol = Math.max(0, Math.min(size - 1, col));
        const fallback = interior[clampedRow * size + clampedCol]!;
        let value = NaN;
        if (sampleHalo !== undefined && Number.isFinite(fallback)) {
          let lon = rect.west + col * dLon;
          if (lon < -Math.PI) {
            lon += TWO_PI;
          } else if (lon > Math.PI) {
            lon -= TWO_PI;
          }
          value = sampleHalo(lon, lat);
        }
        const finalHeight = Number.isFinite(value) ? value : fallback;
        relativeHeights[gy * stride + gx] = Number.isFinite(finalHeight)
          ? finalHeight - referenceHeight
          : NaN;
      }
    }
  }

  return {
    width: size,
    height: size,
    halo,
    rectangle: [
      options.rectangle.west,
      options.rectangle.south,
      options.rectangle.east,
      options.rectangle.north,
    ],
    referenceHeight,
    minimumHeight,
    maximumHeight,
    relativeHeights,
  };
}
