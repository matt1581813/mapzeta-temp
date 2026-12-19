/**
 * Exact procedural 2D weather coverage map and 3D noise volume builders ported from AllWeatherJS (MIT).
 * Zero external binary/image files required.
 */

export const LOCAL_CLOUD_NOISE_SIZE = 96;
export const LOCAL_CLOUD_WEATHER_SIZE = 512;
export const LOCAL_CLOUD_CELL_PERIOD = 52428.8;
export const LOCAL_CLOUD_REF_DEPTH = 478.0;

function weatherHash(x: number, y: number): number {
  const v = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return v - Math.floor(v);
}

function weatherPeriodicNoise(x: number, y: number, period: number): number {
  const wrap = (n: number): number => n - period * Math.floor((n + period * 0.5) / period);
  const lattice = (a: number, b: number): number => weatherHash(wrap(a), wrap(b));
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  let u = x - ix;
  let v = y - iy;
  u = u * u * (3 - 2 * u);
  v = v * v * (3 - 2 * v);
  return (
    (lattice(ix, iy) * (1 - u) + lattice(ix + 1, iy) * u) * (1 - v) +
    (lattice(ix, iy + 1) * (1 - u) + lattice(ix + 1, iy + 1) * u) * v
  );
}

/**
 * Exact AllWeatherJS 512x512 RGBA8 weather coverage map:
 *   - R: periodic two-octave cloud field (77 & 158 cycles across cellPeriod)
 *   - GB: finite-difference coverage slope (encoded around 128)
 *   - A: anisotropic 32-weight blurred rain-column field (`fillColumns`)
 */
export function buildLocalWeatherCoverageMap(): Uint8Array<ArrayBuffer> {
  const size = LOCAL_CLOUD_WEATHER_SIZE;
  const fieldData = new Uint8Array(new ArrayBuffer(size * size * 4));
  for (let z = 0; z < size; z++) {
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) * 32 - 8192;
      const pz = (z + 0.5) * 32 - 8192;
      const i = (z * size + x) * 4;
      fieldData[i] = Math.round(
        255 *
          (weatherPeriodicNoise((px * 77) / 16384, (pz * 77) / 16384, 77) * 0.7 +
            weatherPeriodicNoise((px * 158) / 16384 + 21, (pz * 158) / 16384 + 21, 158) * 0.3)
      );
    }
  }
  for (let z = 0; z < size; z++) {
    const row = z * size;
    const up = ((z + size - 1) % size) * size;
    const down = ((z + 1) % size) * size;
    const north = ((z + size - 2) % size) * size;
    const south = ((z + 2) % size) * size;
    for (let x = 0; x < size; x++) {
      const l = (x + size - 1) % size;
      const r = (x + 1) % size;
      const sum =
        6 * fieldData[4 * (row + x)]! +
        4 * (fieldData[4 * (row + l)]! + fieldData[4 * (row + r)]!) +
        4 * (fieldData[4 * (up + x)]! + fieldData[4 * (down + x)]!) +
        2 *
          (fieldData[4 * (up + l)]! +
            fieldData[4 * (down + r)]! +
            fieldData[4 * (up + r)]! +
            fieldData[4 * (down + l)]!) +
        fieldData[4 * (north + l)]! +
        fieldData[4 * (south + r)]!;
      fieldData[4 * (row + x) + 3] = (sum + 16) >> 5;
    }
  }
  for (let z = 0; z < size; z++) {
    for (let x = 0; x < size; x++) {
      const i = (z * size + x) * 4;
      const dx =
        fieldData[(z * size + ((x + 1) & 511)) * 4]! - fieldData[(z * size + ((x + 511) & 511)) * 4]!;
      const dz =
        fieldData[(((z + 1) & 511) * size + x) * 4]! - fieldData[(((z + 511) & 511) * size + x) * 4]!;
      fieldData[i + 1] = Math.min(255, Math.max(0, 128 + dx));
      fieldData[i + 2] = Math.min(255, Math.max(0, 128 + dz));
    }
  }
  return fieldData;
}

/** Compute exact AllWeatherJS 3D noise mip dimensions for a 96^3 cubic texture (96, 48, 24, 12, 6, 3, 1). */
export function localCloudNoiseMipDims(baseSize = LOCAL_CLOUD_NOISE_SIZE): readonly number[] {
  const dims: number[] = [];
  let n = baseSize;
  while (n >= 1) {
    dims.push(n);
    if (n === 1) {
      break;
    }
    n = Math.floor(n / 2);
  }
  return dims;
}
