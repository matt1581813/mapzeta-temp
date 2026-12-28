import { Cartesian3, Cartographic, Ellipsoid } from '@cesium/core';
import type { Rectangle } from '@cesium/core';
import { captureResourceFields } from '../data/ResourceRequest.js';
import type { TerrainHeightGridData } from '../heightfield/HeightfieldContract.js';
import { splitDoubleHighLow } from './TerrainSurfaceModifiers.js';

/** Debug visualization modes for GPU-driven Terrain Nanite. */
export type TerrainNaniteDebugMode = 'shaded' | 'clusters' | 'lod' | 'triangles' | 'normals';

/**
 * Geometry pipeline selection when Terrain Nanite is active on Quantized-Mesh TIN tiles:
 * - `'auto'` (default): Quantized-Mesh uses Route B (native irregular TIN Meshlets + Vertex Pulling), Terrain-RGB uses Route C (GPU heightfield subdivision).
 * - `'nativeTin'`: Force Route B (100% original irregular TIN vertices/triangles, 128-tri Meshlets, normal-cone backface culling).
 * - `'heightfield'`: Force Route C (r32float heightfield atlas + GPU continuous quadtree subdivision & CDLOD).
 */
export type TerrainNaniteTinMode = 'auto' | 'nativeTin' | 'heightfield';

/** Active execution mode reported on `GlobeSnapshot.naniteStats`. */
export type TerrainNaniteActiveMode = 'off' | 'heightfield' | 'nativeTin' | 'hybrid';

/** Public configuration options for GPU-driven Terrain Nanite on a Globe. */
export interface TerrainNaniteOptions {
  /** Enable GPU-driven Terrain Nanite rendering (default `false`). */
  readonly enabled?: boolean;
  /** Target projected triangle edge length in CSS pixels for heightfield subdivision (default `4.0`; range `0.5..32`). */
  readonly targetPixelsPerEdge?: number;
  /** Maximum GPU quadtree subdivision depth per resident tile (`0..5`, default `4`). */
  readonly maxSubdivisionDepth?: number;
  /** Enable HZB occlusion culling against previous frame Reverse-Z depth when available (default `true`). */
  readonly enableHzbOcclusion?: boolean;
  /** Visualization mode (`'shaded' | 'clusters' | 'lod' | 'triangles' | 'normals'`, default `'shaded'`). */
  readonly debugMode?: TerrainNaniteDebugMode;
  /** Cluster patch grid width for heightfield mode: `9` (128 surface tris/cluster, UE5 default) or `17` (512 tris/cluster). */
  readonly patchGridSize?: 9 | 17;
  /** Quantized-Mesh TIN execution mode (`'auto' | 'nativeTin' | 'heightfield'`, default `'auto'`). */
  readonly tinMode?: TerrainNaniteTinMode;
}

export interface TerrainNaniteConfiguration {
  readonly enabled: boolean;
  readonly targetPixelsPerEdge: number;
  readonly maxSubdivisionDepth: number;
  readonly enableHzbOcclusion: boolean;
  readonly debugMode: TerrainNaniteDebugMode;
  readonly patchGridSize: 9 | 17;
  readonly tinMode: TerrainNaniteTinMode;
}

/** Cold GPU diagnostics snapshot exposed on `GlobeSnapshot.naniteStats`. */
export interface TerrainNaniteStatistics {
  readonly enabled: boolean;
  readonly mode: TerrainNaniteActiveMode;
  readonly residentAtlasTiles: number;
  readonly atlasCapacity: number;
  readonly atlasTextureSize: number;
  readonly atlasGpuBytes: number;
  readonly tinClusterCount: number;
  readonly tinBankGpuBytes: number;
  readonly activeSeedTiles: number;
  readonly visibleClusters: number;
  readonly culledFrustumClusters: number;
  readonly culledHorizonClusters: number;
  readonly culledBackfaceClusters: number;
  readonly culledOcclusionClusters: number;
  readonly recoveredOcclusionClusters: number;
  readonly renderedTriangles: number;
  readonly maxDepthUsed: number;
}

/**
 * Fixed 16-byte-aligned GPU `TerrainTileMeta` layout (512 bytes = 128 f32/u32 words = 32 vec4s):
 * - vec4[0]: anchorHigh.xyz, referenceHeight
 * - vec4[1]: anchorLow.xyz, geometricError
 * - vec4[2]: minHeight, maxHeight, radiusApprox, tileParamsPacked (bits: atlasLayer[0..15] | gridSize[16..23] | halo[24..27] | level[28..31? -> use vec4[3] u32s])
 * - vec4[3]: u32(atlasLayer), u32(gridSize), u32(halo), u32(tileLevel)
 * - vec4[4..19]: 16 bicubic surface control points P[row*4 + col].xyz (relative to tileCenter, row 0=south..3=north, col 0=west..3=east), w=0
 * - vec4[20..23]: 4 corner geodetic unit normals N[SW, SE, NW, NE].xyz, w=0
 * - vec4[24..31]: 16 (minH, maxH) pairs packed 2 pairs per vec4 (row 0=north..3=south, col 0=west..3=east)
 */
export const TERRAIN_NANITE_TILE_META_VEC4S = 32;
export const TERRAIN_NANITE_TILE_META_FLOATS = TERRAIN_NANITE_TILE_META_VEC4S * 4;
export const TERRAIN_NANITE_TILE_META_BYTES = TERRAIN_NANITE_TILE_META_FLOATS * 4;

/** Numeric debug mode enum matching WGSL `TerrainViewUniforms.debugMode`. */
export const TERRAIN_NANITE_DEBUG_MODE_IDS: Readonly<Record<TerrainNaniteDebugMode, number>> = Object.freeze({
  shaded: 0,
  clusters: 1,
  lod: 2,
  triangles: 3,
  normals: 4,
});

export const DEFAULT_TERRAIN_NANITE_CONFIGURATION: TerrainNaniteConfiguration = Object.freeze({
  enabled: false,
  targetPixelsPerEdge: 4,
  maxSubdivisionDepth: 4,
  enableHzbOcclusion: true,
  debugMode: 'shaded',
  patchGridSize: 9,
  tinMode: 'auto',
});

const optionFields = new Set([
  'enabled',
  'targetPixelsPerEdge',
  'maxSubdivisionDepth',
  'enableHzbOcclusion',
  'debugMode',
  'patchGridSize',
  'tinMode',
]);
const debugModes = new Set<string>(['shaded', 'clusters', 'lod', 'triangles', 'normals']);
const tinModes = new Set<string>(['auto', 'nativeTin', 'heightfield']);
const activeModes = new Set<string>(['off', 'heightfield', 'nativeTin', 'hybrid']);

/** Admit boolean shorthand or full TerrainNaniteOptions at public/protocol ingress. */
export function readTerrainNaniteOptions(
  value: unknown,
  base: TerrainNaniteConfiguration = DEFAULT_TERRAIN_NANITE_CONFIGURATION
): TerrainNaniteConfiguration {
  if (typeof value === 'boolean') {
    return Object.freeze({ ...base, enabled: value });
  }
  const raw = captureResourceFields(value, optionFields, 'terrain nanite');
  const enabled = raw.enabled === undefined ? (base === DEFAULT_TERRAIN_NANITE_CONFIGURATION ? true : base.enabled) : _bool(raw.enabled, 'enabled');
  const targetPixelsPerEdge =
    raw.targetPixelsPerEdge === undefined
      ? base.targetPixelsPerEdge
      : _numberInRange(raw.targetPixelsPerEdge, 0.5, 32, 'targetPixelsPerEdge');
  const maxSubdivisionDepth =
    raw.maxSubdivisionDepth === undefined
      ? base.maxSubdivisionDepth
      : _intInRange(raw.maxSubdivisionDepth, 0, 5, 'maxSubdivisionDepth');
  const enableHzbOcclusion =
    raw.enableHzbOcclusion === undefined
      ? base.enableHzbOcclusion
      : _bool(raw.enableHzbOcclusion, 'enableHzbOcclusion');
  let debugMode = base.debugMode;
  if (raw.debugMode !== undefined) {
    if (typeof raw.debugMode !== 'string' || !debugModes.has(raw.debugMode)) {
      throw new TypeError("Terrain Nanite debugMode must be 'shaded', 'clusters', 'lod', 'triangles' or 'normals'.");
    }
    debugMode = raw.debugMode as TerrainNaniteDebugMode;
  }
  let patchGridSize = base.patchGridSize;
  if (raw.patchGridSize !== undefined) {
    if (raw.patchGridSize !== 9 && raw.patchGridSize !== 17) {
      throw new TypeError('Terrain Nanite patchGridSize must be 9 or 17.');
    }
    patchGridSize = raw.patchGridSize;
  }
  let tinMode = base.tinMode;
  if (raw.tinMode !== undefined) {
    if (typeof raw.tinMode !== 'string' || !tinModes.has(raw.tinMode)) {
      throw new TypeError("Terrain Nanite tinMode must be 'auto', 'nativeTin' or 'heightfield'.");
    }
    tinMode = raw.tinMode as TerrainNaniteTinMode;
  }
  return Object.freeze({
    enabled,
    targetPixelsPerEdge,
    maxSubdivisionDepth,
    enableHzbOcclusion,
    debugMode,
    patchGridSize,
    tinMode,
  });
}

/** Validate a partial Terrain Nanite patch (or boolean shorthand) without filling defaults that would overwrite existing fields. */
export function readTerrainNanitePatch(value: unknown): boolean | TerrainNaniteOptions {
  if (typeof value === 'boolean') {
    return value;
  }
  const raw = captureResourceFields(value, optionFields, 'terrain nanite patch');
  const out: {
    enabled?: boolean;
    targetPixelsPerEdge?: number;
    maxSubdivisionDepth?: number;
    enableHzbOcclusion?: boolean;
    debugMode?: TerrainNaniteDebugMode;
    patchGridSize?: 9 | 17;
    tinMode?: TerrainNaniteTinMode;
  } = {};
  if (raw.enabled !== undefined) {
    out.enabled = _bool(raw.enabled, 'enabled');
  }
  if (raw.targetPixelsPerEdge !== undefined) {
    out.targetPixelsPerEdge = _numberInRange(raw.targetPixelsPerEdge, 0.5, 32, 'targetPixelsPerEdge');
  }
  if (raw.maxSubdivisionDepth !== undefined) {
    out.maxSubdivisionDepth = _intInRange(raw.maxSubdivisionDepth, 0, 5, 'maxSubdivisionDepth');
  }
  if (raw.enableHzbOcclusion !== undefined) {
    out.enableHzbOcclusion = _bool(raw.enableHzbOcclusion, 'enableHzbOcclusion');
  }
  if (raw.debugMode !== undefined) {
    if (typeof raw.debugMode !== 'string' || !debugModes.has(raw.debugMode)) {
      throw new TypeError("Terrain Nanite debugMode must be 'shaded', 'clusters', 'lod', 'triangles' or 'normals'.");
    }
    out.debugMode = raw.debugMode as TerrainNaniteDebugMode;
  }
  if (raw.patchGridSize !== undefined) {
    if (raw.patchGridSize !== 9 && raw.patchGridSize !== 17) {
      throw new TypeError('Terrain Nanite patchGridSize must be 9 or 17.');
    }
    out.patchGridSize = raw.patchGridSize;
  }
  if (raw.tinMode !== undefined) {
    if (typeof raw.tinMode !== 'string' || !tinModes.has(raw.tinMode)) {
      throw new TypeError("Terrain Nanite tinMode must be 'auto', 'nativeTin' or 'heightfield'.");
    }
    out.tinMode = raw.tinMode as TerrainNaniteTinMode;
  }
  if (Object.keys(out).length === 0) {
    throw new TypeError('Terrain Nanite patch must provide at least one field.');
  }
  return Object.freeze(out);
}

const statsFields = new Set([
  'enabled',
  'mode',
  'residentAtlasTiles',
  'atlasCapacity',
  'atlasTextureSize',
  'atlasGpuBytes',
  'tinClusterCount',
  'tinBankGpuBytes',
  'activeSeedTiles',
  'visibleClusters',
  'culledFrustumClusters',
  'culledHorizonClusters',
  'culledBackfaceClusters',
  'culledOcclusionClusters',
  'recoveredOcclusionClusters',
  'renderedTriangles',
  'maxDepthUsed',
]);

/** Validate a TerrainNaniteStatistics mirror crossing the Worker boundary. */
export function readTerrainNaniteStatistics(value: unknown): TerrainNaniteStatistics {
  const raw = captureResourceFields(value, statsFields, 'terrain nanite statistics');
  if (typeof raw.mode !== 'string' || !activeModes.has(raw.mode)) {
    throw new TypeError("Terrain Nanite mode must be 'off', 'heightfield', 'nativeTin' or 'hybrid'.");
  }
  return Object.freeze({
    enabled: _bool(raw.enabled, 'enabled'),
    mode: raw.mode as TerrainNaniteActiveMode,
    residentAtlasTiles: _nonNegInt(raw.residentAtlasTiles, 'residentAtlasTiles'),
    atlasCapacity: _nonNegInt(raw.atlasCapacity, 'atlasCapacity'),
    atlasTextureSize: _nonNegInt(raw.atlasTextureSize, 'atlasTextureSize'),
    atlasGpuBytes: _nonNegInt(raw.atlasGpuBytes, 'atlasGpuBytes'),
    tinClusterCount: _nonNegInt(raw.tinClusterCount, 'tinClusterCount'),
    tinBankGpuBytes: _nonNegInt(raw.tinBankGpuBytes, 'tinBankGpuBytes'),
    activeSeedTiles: _nonNegInt(raw.activeSeedTiles, 'activeSeedTiles'),
    visibleClusters: _nonNegInt(raw.visibleClusters, 'visibleClusters'),
    culledFrustumClusters: _nonNegInt(raw.culledFrustumClusters, 'culledFrustumClusters'),
    culledHorizonClusters: _nonNegInt(raw.culledHorizonClusters, 'culledHorizonClusters'),
    culledBackfaceClusters: _nonNegInt(raw.culledBackfaceClusters, 'culledBackfaceClusters'),
    culledOcclusionClusters:
      raw.culledOcclusionClusters === undefined
        ? 0
        : _nonNegInt(raw.culledOcclusionClusters, 'culledOcclusionClusters'),
    recoveredOcclusionClusters:
      raw.recoveredOcclusionClusters === undefined
        ? 0
        : _nonNegInt(raw.recoveredOcclusionClusters, 'recoveredOcclusionClusters'),
    renderedTriangles: _nonNegInt(raw.renderedTriangles, 'renderedTriangles'),
    maxDepthUsed: _nonNegInt(raw.maxDepthUsed, 'maxDepthUsed'),
  });
}

function _nonNegInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`Terrain Nanite ${field} must be a nonnegative safe integer.`);
  }
  return value;
}

/** Double-precision tile anchor + 4x4 bicubic ECEF surface control net + 4 corner geodetic normals. */
export interface TileBicubicPatch {
  readonly center: readonly [number, number, number];
  /** 16 control points [row * 4 + col], row 0=south..3=north, col 0=west..3=east, stored as 48 floats (xyz relative to center). */
  readonly controlPoints: Float32Array;
  /** 4 corner unit geodetic normals [SW, SE, NW, NE], stored as 12 floats. */
  readonly cornerNormals: Float32Array;
  /** Approximate tile chord diagonal radius in metres (at ellipsoid surface). */
  readonly surfaceRadius: number;
}

const KNOTS = [0, 1 / 3, 2 / 3, 1] as const;

/**
 * Precompute one tile's 4x4 bicubic Lagrange control net in Float64 relative to its center.
 * Neighboring tiles share identical boundary knots, guaranteeing watertight edges and sub-millimetre accuracy at L8+.
 */
export function computeTileBicubicPatch(rectangle: Rectangle, ellipsoid: Ellipsoid): TileBicubicPatch {
  const centerLon = (rectangle.west + rectangle.east) * 0.5;
  const centerLat = (rectangle.south + rectangle.north) * 0.5;
  const centerCart = ellipsoid.cartographicToCartesian(new Cartographic(centerLon, centerLat, 0));
  const controlPoints = new Float32Array(16 * 3);
  const cornerNormals = new Float32Array(4 * 3);
  const scratch = new Cartesian3();
  const carto = new Cartographic();
  const lonSpan = rectangle.east - rectangle.west;
  const latSpan = rectangle.north - rectangle.south;
  let maxDistSq = 0;

  for (let row = 0; row < 4; row++) {
    const v = KNOTS[row]!;
    const lat = rectangle.south + v * latSpan;
    for (let col = 0; col < 4; col++) {
      const u = KNOTS[col]!;
      const lon = rectangle.west + u * lonSpan;
      carto.longitude = lon;
      carto.latitude = lat;
      carto.height = 0;
      ellipsoid.cartographicToCartesian(carto, scratch);
      const dx = scratch.x - centerCart.x;
      const dy = scratch.y - centerCart.y;
      const dz = scratch.z - centerCart.z;
      const idx = (row * 4 + col) * 3;
      controlPoints[idx] = dx;
      controlPoints[idx + 1] = dy;
      controlPoints[idx + 2] = dz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > maxDistSq) {
        maxDistSq = d2;
      }
    }
  }

  const corners: readonly [number, number][] = [
    [rectangle.west, rectangle.south], // SW
    [rectangle.east, rectangle.south], // SE
    [rectangle.west, rectangle.north], // NW
    [rectangle.east, rectangle.north], // NE
  ];
  for (let i = 0; i < 4; i++) {
    carto.longitude = corners[i]![0];
    carto.latitude = corners[i]![1];
    carto.height = 0;
    ellipsoid.geodeticSurfaceNormalCartographic(carto, scratch);
    cornerNormals[i * 3] = scratch.x;
    cornerNormals[i * 3 + 1] = scratch.y;
    cornerNormals[i * 3 + 2] = scratch.z;
  }

  return {
    center: [centerCart.x, centerCart.y, centerCart.z],
    controlPoints,
    cornerNormals,
    surfaceRadius: Math.sqrt(maxDistSq),
  };
}

/** CPU reference evaluator mirroring WGSL `evalBicubicSurface(tile, u, v)` for unit testing. */
export function evaluateBicubicPatchCpu(
  patch: TileBicubicPatch,
  u: number,
  v: number
): { readonly x: number; readonly y: number; readonly z: number } {
  const wu = _lagrange4(u);
  const wv = _lagrange4(v);
  let x = 0;
  let y = 0;
  let z = 0;
  for (let row = 0; row < 4; row++) {
    const wy = wv[row]!;
    for (let col = 0; col < 4; col++) {
      const w = wy * wu[col]!;
      const idx = (row * 4 + col) * 3;
      x += patch.controlPoints[idx]! * w;
      y += patch.controlPoints[idx + 1]! * w;
      z += patch.controlPoints[idx + 2]! * w;
    }
  }
  return { x, y, z };
}

/**
 * Compute a tight 4x4 block Min-Max height summary (`32` floats: 16 `[minH, maxH]` pairs,
 * row 0=north..3=south, col 0=west..3=east) for GPU sub-patch frustum culling and relief-adaptive LOD.
 */
export function computeTileMinMaxGrid4x4(grid: TerrainHeightGridData): Float32Array {
  const out = new Float32Array(32);
  const width = grid.width;
  const height = grid.height;
  const halo = grid.halo;
  const stride = width + halo * 2;
  const refH = grid.referenceHeight;
  const rel = grid.relativeHeights;

  for (let by = 0; by < 4; by++) {
    const r0 = Math.floor((by * (height - 1)) / 4);
    const r1 = Math.min(height - 1, Math.ceil(((by + 1) * (height - 1)) / 4));
    for (let bx = 0; bx < 4; bx++) {
      const c0 = Math.floor((bx * (width - 1)) / 4);
      const c1 = Math.min(width - 1, Math.ceil(((bx + 1) * (width - 1)) / 4));
      let minH = Infinity;
      let maxH = -Infinity;
      for (let r = r0; r <= r1; r++) {
        const rowOff = (r + halo) * stride + halo;
        for (let c = c0; c <= c1; c++) {
          const v = rel[rowOff + c]!;
          if (!Number.isFinite(v)) {
            continue;
          }
          const absH = refH + v;
          if (absH < minH) {
            minH = absH;
          }
          if (absH > maxH) {
            maxH = absH;
          }
        }
      }
      const pairIdx = (by * 4 + bx) * 2;
      out[pairIdx] = Number.isFinite(minH) ? minH : grid.minimumHeight;
      out[pairIdx + 1] = Number.isFinite(maxH) ? maxH : grid.maximumHeight;
    }
  }
  return out;
}

/**
 * Pack one resident tile's GPU `TerrainTileMeta` record into a staging Float32Array at `floatOffset`
 * using MapZeta's IEEE-754 48-bit high/low anchor encoding (`high = Math.fround(v), low = v - high`).
 */
export function packTerrainNaniteTileMeta(
  targetF32: Float32Array,
  floatOffset: number,
  input: {
    readonly patch: TileBicubicPatch;
    readonly minMax4x4: Float32Array;
    readonly referenceHeight: number;
    readonly minimumHeight: number;
    readonly maximumHeight: number;
    readonly geometricError: number;
    readonly atlasLayer: number;
    readonly gridSize: number;
    readonly halo: number;
    readonly tileLevel: number;
    readonly rectangle?: Readonly<Rectangle>;
  }
): void {
  const u32 = new Uint32Array(targetF32.buffer, targetF32.byteOffset, targetF32.length);
  const [cx, cy, cz] = input.patch.center;
  const hx = Math.fround(cx);
  const hy = Math.fround(cy);
  const hz = Math.fround(cz);
  const rect = input.rectangle;
  const [westHigh, westLow] = rect !== undefined ? splitDoubleHighLow(rect.west) : [0, 0];
  const [southHigh, southLow] = rect !== undefined ? splitDoubleHighLow(rect.south) : [0, 0];
  const spanLon = rect !== undefined ? Math.max(0, rect.east - rect.west) : 0;
  const spanLat = rect !== undefined ? Math.max(0, rect.north - rect.south) : 0;
  // vec4[0]: anchorHigh.xyz, referenceHeight
  targetF32[floatOffset + 0] = hx;
  targetF32[floatOffset + 1] = hy;
  targetF32[floatOffset + 2] = hz;
  targetF32[floatOffset + 3] = input.referenceHeight;
  // vec4[1]: anchorLow.xyz, geometricError
  targetF32[floatOffset + 4] = cx - hx;
  targetF32[floatOffset + 5] = cy - hy;
  targetF32[floatOffset + 6] = cz - hz;
  targetF32[floatOffset + 7] = input.geometricError;
  // vec4[2]: minHeight, maxHeight, surfaceRadius, reserved
  targetF32[floatOffset + 8] = input.minimumHeight;
  targetF32[floatOffset + 9] = input.maximumHeight;
  targetF32[floatOffset + 10] = input.patch.surfaceRadius;
  targetF32[floatOffset + 11] = 0;
  // vec4[3]: u32 metadata (atlasLayer, gridSize, halo, tileLevel)
  u32[floatOffset + 12] = input.atlasLayer >>> 0;
  u32[floatOffset + 13] = input.gridSize >>> 0;
  u32[floatOffset + 14] = input.halo >>> 0;
  u32[floatOffset + 15] = input.tileLevel >>> 0;
  // vec4[4..19]: 16 bicubic control points; controlPoints[0..1].w pack (westLow, southLow) with zero struct bloat.
  const cp = input.patch.controlPoints;
  for (let i = 0; i < 16; i++) {
    const dst = floatOffset + 16 + i * 4;
    targetF32[dst] = cp[i * 3]!;
    targetF32[dst + 1] = cp[i * 3 + 1]!;
    targetF32[dst + 2] = cp[i * 3 + 2]!;
    targetF32[dst + 3] = i === 0 ? westLow : i === 1 ? southLow : 0;
  }
  // vec4[20..23]: 4 corner geodetic normals; .w channels pack (westHigh, southHigh, spanLon, spanLat).
  const cn = input.patch.cornerNormals;
  const rectW = [westHigh, southHigh, spanLon, spanLat];
  for (let i = 0; i < 4; i++) {
    const dst = floatOffset + 80 + i * 4;
    targetF32[dst] = cn[i * 3]!;
    targetF32[dst + 1] = cn[i * 3 + 1]!;
    targetF32[dst + 2] = cn[i * 3 + 2]!;
    targetF32[dst + 3] = rectW[i]!;
  }
  // vec4[24..31]: 16 (minH, maxH) pairs = 32 floats
  targetF32.set(input.minMax4x4.subarray(0, 32), floatOffset + 96);
}

function _lagrange4(t: number): readonly [number, number, number, number] {
  const t0 = t;
  const t1 = t - 1 / 3;
  const t2 = t - 2 / 3;
  const t3 = t - 1;
  return [
    -4.5 * t1 * t2 * t3,
    13.5 * t0 * t2 * t3,
    -13.5 * t0 * t1 * t3,
    4.5 * t0 * t1 * t2,
  ];
}

function _bool(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw new TypeError(`Terrain Nanite ${name} must be a boolean.`);
  }
  return value;
}

function _numberInRange(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new TypeError(`Terrain Nanite ${name} must be a finite number in [${min}, ${max}].`);
  }
  return value;
}

function _intInRange(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`Terrain Nanite ${name} must be an integer in [${min}, ${max}].`);
  }
  return value;
}
