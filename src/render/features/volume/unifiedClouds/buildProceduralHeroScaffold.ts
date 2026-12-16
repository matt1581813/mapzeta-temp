/**
 * Procedural 2x2 hero-cloud 3D SDF scaffold rasterizer for the unified cloud renderer.
 *
 * Adapted from the ellipsoidal polynomial smooth-max sculpting recipes in
 * `lovisdotio/cloud-lab` (`engine/forms.mjs`), remapped to MapZeta's 3D atlas layout
 * (X/Y horizontal tile plane, Z vertical altitude) with 2-voxel border margins so 2x2
 * atlas bilinear filtering never bleeds across tiles.
 *
 * Tiles (2x2 layout inside 128x128x64 r8unorm):
 *   - 0 (0,0): Classic billowing Cumulus with flat LCL shelf & ascending cauliflower heads
 *   - 1 (1,0): Towering Cumulus Congestus with wind-sheared vertical turrets
 *   - 2 (0,1): Anvil Cumulonimbus with overshooting top & downwind ice-cap anvil
 *   - 3 (1,1): Twin-tower convective Cumulus framing a central sunlit entrainment cleft
 */

export const HERO_SCAFFOLD_TILE_XY = 64;
export const HERO_SCAFFOLD_DEPTH = 64;
export const HERO_SCAFFOLD_WIDTH = HERO_SCAFFOLD_TILE_XY * 2;
export const HERO_SCAFFOLD_HEIGHT = HERO_SCAFFOLD_TILE_XY * 2;

export const HERO_ATLAS_TILE_XY = 128;
export const HERO_ATLAS_WIDTH = HERO_ATLAS_TILE_XY * 2;
export const HERO_ATLAS_HEIGHT = HERO_ATLAS_TILE_XY * 2;
export const HERO_ATLAS_DEPTH = 64;

interface TileScaffoldContext {
  puff(fx: number, fyUp: number, fz: number, rx: number, ryUp: number, rz: number, k?: number): void;
  rand(): number;
  jitter(amount: number): number;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function createTileContext(
  atlas: Uint8Array<ArrayBuffer>,
  tileCol: number,
  tileRow: number,
  spanX: number,
  spanYUp: number,
  spanZ: number,
  centerUp: number,
  seed: number
): TileScaffoldContext {
  const rand = createMulberry32(seed);
  const jitter = (amount: number): number => (2.0 * rand() - 1.0) * amount;
  const tileOffX = tileCol * HERO_SCAFFOLD_TILE_XY;
  const tileOffY = tileRow * HERO_SCAFFOLD_TILE_XY;
  const nx = HERO_SCAFFOLD_TILE_XY;
  const ny = HERO_SCAFFOLD_TILE_XY;
  const nz = HERO_SCAFFOLD_DEPTH;
  const sx = nx / spanX;
  const sy = ny / spanZ;
  const sz = nz / spanYUp;
  const gain = 127.5 / 0.84;

  const puff = (
    fx: number,
    fyUp: number,
    fz: number,
    rx: number,
    ryUp: number,
    rz: number,
    k = 0.095
  ): void => {
    const minR = Math.min(rx, ryUp, rz);
    const rel = 1.0 + Math.min(0.86, 0.49 / Math.max(0.05, minR));
    const relSq = rel * rel;
    const cx = fx * sx + nx * 0.5 - 0.5;
    const cy = fz * sy + ny * 0.5 - 0.5;
    const cz = (fyUp - centerUp) * sz + nz * 0.5 - 0.5;
    const ax = rx * sx;
    const ay = rz * sy;
    const az = ryUp * sz;

    // Keep 2-voxel quiet border inside each 64^3 tile to prevent cross-tile bleed in the 2x2 atlas.
    const x0 = Math.max(2, Math.floor(cx - ax * rel));
    const x1 = Math.min(nx - 2, Math.ceil(cx + ax * rel) + 1);
    const y0 = Math.max(2, Math.floor(cy - ay * rel));
    const y1 = Math.min(ny - 2, Math.ceil(cy + ay * rel) + 1);
    const z0 = Math.max(1, Math.floor(cz - az * rel));
    const z1 = Math.min(nz - 2, Math.ceil(cz + az * rel) + 1);
    if (x0 >= x1 || y0 >= y1 || z0 >= z1) {
      return;
    }

    const invAx = 1.0 / Math.max(1e-4, ax);
    const invAy = 1.0 / Math.max(1e-4, ay);
    const invAz = 1.0 / Math.max(1e-4, az);
    const width = k * gain;
    const invWidth = 0.25 / Math.max(1e-4, width);

    for (let z = z0; z < z1; z++) {
      const dz = (z - cz) * invAz;
      const dz2 = dz * dz;
      if (dz2 > relSq) {
        continue;
      }
      const zSlice = z * HERO_SCAFFOLD_WIDTH * HERO_SCAFFOLD_HEIGHT;
      for (let y = y0; y < y1; y++) {
        const dy = (y - cy) * invAy;
        const dyz2 = dz2 + dy * dy;
        if (dyz2 > relSq) {
          continue;
        }
        const rowBase = zSlice + (tileOffY + y) * HERO_SCAFFOLD_WIDTH + tileOffX;
        for (let x = x0; x < x1; x++) {
          const dx = (x - cx) * invAx;
          const dist2 = dyz2 + dx * dx;
          if (dist2 > relSq) {
            continue;
          }
          const v = 127.5 + gain * minR * (1.0 - Math.sqrt(dist2));
          const idx = rowBase + x;
          const b = atlas[idx]!;
          const t = Math.max(0.0, width - Math.abs(b - v));
          const merged = Math.max(v, b) + t * t * invWidth + 0.5;
          atlas[idx] = merged >= 255 ? 255 : merged <= 0 ? 0 : merged | 0;
        }
      }
    }
  };

  return { puff, rand, jitter };
}

function buildCumulusTile(ctx: TileScaffoldContext): void {
  const { puff, rand, jitter } = ctx;
  const tilt = jitter(0.16);
  const crown = jitter(0.36);

  const head = (x: number, y: number, z: number, r: number, h: number, d: number, n: number): void => {
    puff(x, y, z, r, h, d);
    for (let i = 0; i < n; i++) {
      const a = rand() * Math.PI * 2.0;
      const v = rand() * 1.44 - 0.52;
      const u = Math.sqrt(Math.max(0.0, 1.0 - v * v));
      const size = 0.19 + rand() * 0.34;
      const spread = 1.0 - size * 0.67 + rand() * 0.23;
      const b = r * size;
      puff(
        x + r * spread * u * Math.cos(a),
        y + h * v * spread,
        z + d * u * Math.sin(a) * spread,
        b,
        b * (0.78 + rand() * 0.51),
        b * (0.84 + rand() * 0.3),
        0.065
      );
    }
  };

  // Flat LCL condensation shelf + scattered base bolsters
  puff(0.0, 0.56, 0.05, 3.05, 0.68, 1.85);
  for (let i = 0; i < 22; i++) {
    const x = jitter(3.15);
    const r = 0.4 + rand() * 0.64;
    const z = jitter(1.55) * Math.sqrt(Math.max(0.05, 1.0 - (x / 3.7) * (x / 3.7)));
    puff(x, 0.42 + rand() * 0.28, z, r * 1.32, 0.38 + r * 0.24, r * 0.96);
  }

  // Ascending convective cauliflower heads of unequal thermal age
  const towers: readonly (readonly [number, number, number, number, number, number, number])[] = [
    [-2.42, 0.92, 0.08, 0.84, 0.72, 0.84, 12],
    [-1.78, 1.35, 0.36, 0.88, 0.88, 0.9, 12],
    [-1.22, 1.24, -0.58, 0.8, 0.94, 0.84, 12],
    [-0.68, 1.98, 0.12, 1.18, 1.52, 1.16, 18],
    [-0.52, 3.16, 0.24, 1.04, 1.16, 0.98, 16],
    [0.48, 1.92, 0.42, 1.26, 1.56, 1.32, 18],
    [0.78, 2.9, 0.52, 0.88, 0.96, 0.98, 15],
    [0.18, 1.28, -0.98, 1.02, 1.16, 0.9, 15],
    [1.48, 1.56, -0.42, 1.06, 1.14, 0.96, 15],
    [2.26, 1.08, 0.28, 0.88, 0.92, 0.74, 12],
    [3.04, 0.68, 0.22, 0.64, 0.52, 0.6, 8],
  ];
  for (const [x, y, z, r, h, d, n] of towers) {
    const s = 1.0 + jitter(0.12);
    head(
      x + jitter(0.22) + tilt * y,
      y + jitter(0.14) + crown * Math.max(0.0, y - 1.0) * 0.45,
      z + jitter(0.24),
      r * s,
      h * s,
      d * s,
      n
    );
  }

  // Detached perimeter fractus wisps around LCL
  for (let i = 0; i < 24; i++) {
    const a = rand() * Math.PI * 2.0;
    const b = 0.18 + 0.42 * rand();
    puff(
      3.55 * Math.cos(a) + jitter(0.42),
      0.24 + rand() * 0.68,
      2.1 * Math.sin(a) + jitter(0.32),
      b,
      0.5 * b,
      b * 0.74
    );
  }
}

function buildCongestusTile(ctx: TileScaffoldContext): void {
  const { puff, rand, jitter } = ctx;
  const shear = 0.22 + jitter(0.08);

  // Compact moist convective base
  puff(0.0, 0.72, 0.0, 3.2, 0.78, 2.75);
  for (let i = 0; i < 24; i++) {
    const a = rand() * Math.PI * 2.0;
    const rad = 0.6 + rand() * 2.4;
    const b = 0.48 + rand() * 0.65;
    puff(Math.cos(a) * rad, 0.65 + rand() * 0.55, Math.sin(a) * rad * 0.86, b * 1.25, b * 0.68, b * 1.1);
  }

  // Three stepped buoyant cauliflower turrets reaching high into the upper troposphere
  const stacks: readonly (readonly [number, number, number, number, number])[] = [
    [-0.45, 0.15, 1.38, 6.4, 22],
    [1.15, -0.55, 1.18, 4.9, 18],
    [-1.45, -0.4, 1.05, 3.9, 14],
    [0.55, 1.05, 1.12, 4.4, 16],
    [-0.85, 1.15, 0.92, 3.2, 12],
  ];
  for (const [bx, bz, baseR, maxH, count] of stacks) {
    for (let i = 0; i < count; i++) {
      const t = i / Math.max(1, count - 1);
      const y = 0.95 + t * (maxH - 1.1);
      const r = baseR * (1.12 - 0.36 * t) * (0.78 + rand() * 0.44);
      const ang = i * 2.399 + rand() * 0.45;
      const spread = r * (0.28 + 0.34 * (1.0 - t));
      puff(
        bx + shear * y + Math.cos(ang) * spread,
        y + jitter(0.18),
        bz + Math.sin(ang) * spread,
        r,
        r * (0.86 + rand() * 0.36),
        r * (0.88 + rand() * 0.28),
        0.095
      );
    }
    // Crisp billowing summit dome
    const topR = baseR * 0.86;
    puff(bx + shear * maxH, maxH, bz, topR, topR * 1.05, topR * 0.96, 0.08);
  }
}

function buildCumulonimbusAnvilTile(ctx: TileScaffoldContext): void {
  const { puff, rand, jitter } = ctx;
  const shear = 0.82 + jitter(0.28);

  // Broad storm base + convective apron
  puff(-0.7, 0.95, 0.0, 4.9, 1.18, 3.4);
  for (let i = 0; i < 30; i++) {
    const x = jitter(4.4);
    const z = jitter(2.35);
    const h = 0.78 + rand() * rand() * 3.35;
    puff(x, 0.62 * h, z, 0.72 + rand() * 0.95, 0.62 * h, 0.68 + rand() * 0.92);
  }

  // Rising spiral updraft core tilted downwind
  for (let i = 0; i < 16; i++) {
    const a = i * 2.399;
    const w = rand() * 2.25;
    const x = -1.75 + w * Math.cos(a);
    const z = w * Math.sin(a);
    const h = 8.4 - w * 0.8 + jitter(1.1);
    const r = 1.02 + jitter(0.32);
    puff(x + shear * 0.5, h * 0.51, z, r, h * 0.51, r, 0.14);
    for (let j = 0; j < 10; j++) {
      const y = 1.15 + rand() * Math.max(0.8, h - 0.85);
      const b = 0.48 + rand() * 0.68;
      puff(x + shear * y * 0.135 + jitter(r), y, z + jitter(r), b, b * 1.18, b, 0.16);
    }
  }

  // Broad downwind tropopause anvil shelf + irregular ragged convective collar & fibrous plumes
  puff(0.75, 8.15, 0.35, 6.85, 1.15, 4.15, 0.2);
  for (let i = 0; i < 28; i++) {
    const x = jitter(5.8) + 0.85;
    const r = 0.55 + rand() * 0.92;
    puff(x, 8.05 + jitter(0.55), jitter(2.75), r * 2.0, r * 0.62, r * 1.12, 0.14);
  }
  // Irregular flanking mammatus / billow lobes under anvil overhang so it never reads as a flat mushroom disc
  for (let i = 0; i < 16; i++) {
    const x = -2.2 + rand() * 7.2;
    const z = jitter(2.9);
    const r = 0.65 + rand() * 0.78;
    puff(x, 6.75 + jitter(0.75), z, r * 1.25, r * 0.88, r * 1.05, 0.12);
  }

  // Overshooting cumulonimbus summit dome punching above the anvil deck
  puff(-1.25, 8.95, -0.25, 2.2, 1.24, 1.78, 0.12);
}

function buildTwinTowerTile(ctx: TileScaffoldContext): void {
  const { puff, rand, jitter } = ctx;

  // Shared broad flat condensation deck bridging the twin towers
  puff(0.0, 0.6, 0.0, 3.65, 0.66, 2.45);
  for (let i = 0; i < 20; i++) {
    const x = jitter(3.4);
    const z = jitter(1.9);
    const r = 0.42 + rand() * 0.66;
    puff(x, 0.48 + rand() * 0.34, z, r * 1.3, 0.42 + r * 0.22, r * 1.05);
  }

  // Primary tall west-southwest tower & secondary companion tower with a clear sunlit saddle between them
  const buildPeak = (cx: number, cz: number, scale: number, maxH: number): void => {
    for (let i = 0; i < 20; i++) {
      const t = i / 19;
      const y = 0.85 + t * (maxH - 0.9);
      const a = i * 2.399 + rand() * 0.4;
      const rad = (0.35 + (1.0 - t) * 0.72) * scale;
      const r = (0.62 + (1.0 - 0.32 * t) * 0.56) * scale * (0.8 + rand() * 0.36);
      puff(
        cx + Math.cos(a) * rad + t * 0.35,
        y + jitter(0.16),
        cz + Math.sin(a) * rad,
        r,
        r * (0.88 + rand() * 0.34),
        r * (0.88 + rand() * 0.3),
        0.085
      );
    }
    puff(cx + 0.32, maxH, cz, 0.95 * scale, 1.02 * scale, 0.9 * scale, 0.075);
  };

  buildPeak(-1.55, 0.25, 1.05, 4.35);
  buildPeak(1.62, -0.28, 0.88, 3.45);

  // Subtle connecting mid-saddle puffs leaving open sky-light cleft
  puff(0.05, 1.05, 0.52, 0.92, 0.68, 0.84, 0.09);
  puff(-0.18, 0.92, -0.68, 0.84, 0.6, 0.78, 0.09);
}

/**
 * Build a deterministic 128x128x64 r8unorm 2x2 hero-cloud SDF scaffold volume (~1.0 MiB, ~8 ms CPU).
 * Consumed once during GPU initialization by `unifiedCloudHeroBake.wgsl` and immediately released.
 */
export function buildProceduralHeroScaffold(): Uint8Array<ArrayBuffer> {
  const atlas = new Uint8Array(
    new ArrayBuffer(HERO_SCAFFOLD_WIDTH * HERO_SCAFFOLD_HEIGHT * HERO_SCAFFOLD_DEPTH)
  );
  // Tile 0 (0,0): Classic billowing cumulus (span 11.6 x 7.5 x 11.6 km, centerY = 2.05)
  buildCumulusTile(createTileContext(atlas, 0, 0, 11.6, 6.2, 11.6, 2.05, 1801));
  // Tile 1 (1,0): Towering cumulus congestus (span 12.6 x 9.2 x 12.6 km, centerY = 3.75)
  buildCongestusTile(createTileContext(atlas, 1, 0, 12.6, 9.2, 12.6, 3.75, 2903));
  // Tile 2 (0,1): Anvil cumulonimbus (span 20.5 x 12.5 x 16.5 km, centerY = 5.05)
  buildCumulonimbusAnvilTile(createTileContext(atlas, 0, 1, 20.5, 12.5, 16.5, 5.05, 4111));
  // Tile 3 (1,1): Twin-tower convective cumulus (span 12.2 x 6.8 x 11.2 km, centerY = 2.4)
  buildTwinTowerTile(createTileContext(atlas, 1, 1, 12.2, 6.8, 11.2, 2.4, 5717));
  return atlas;
}
