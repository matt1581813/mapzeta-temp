import { Ellipsoid, Math as CesiumMath, Rectangle } from '@cesium/core';
import { captureResourceFields } from '../data/ResourceRequest.js';

/** Maximum independent multi-scale ROI modification pages resident on GPU (`texture_2d_array` depth). */
export const TERRAIN_MOD_MAX_PAGES = 8;
/** Maximum vector clip/edit regions admitted per globe modification stack. */
export const TERRAIN_MOD_MAX_REGIONS = 64;
/** Maximum total 2D polygon vertices across all admitted regions (packed 2 vertices/vec4 = 1024 vec4 = 16 KiB). */
export const TERRAIN_MOD_MAX_VERTICES = 2048;
/** Maximum raster height stamps admitted per globe modification stack. */
export const TERRAIN_MOD_MAX_STAMPS = 16;
/** Default GPU modification map resolution per ROI page (texels per side). */
export const TERRAIN_MOD_DEFAULT_PAGE_RESOLUTION = 512;
/** Default conservative Min/Max bounds pyramid resolution per ROI page (texels per side). */
export const TERRAIN_MOD_BOUNDS_RESOLUTION = 128;

export const DEFAULT_VERTICAL_EXAGGERATION = 1;
export const DEFAULT_VERTICAL_EXAGGERATION_RELATIVE_HEIGHT = 0;

export type TerrainModificationKind = 'clip' | 'flatten' | 'excavate';
export type TerrainExcavateMode = 'absolute' | 'relative';
export type TerrainHeightStampMode = 'replace' | 'add' | 'min';

export interface TerrainModificationRegion {
  readonly id: string;
  readonly kind: TerrainModificationKind;
  /** Ordered closed polygon ring in geographic degrees `[lonDeg, latDeg]` (>= 3 vertices). */
  readonly positionsDegrees: readonly (readonly [number, number])[];
  /** Target elevation in metres (required for `'flatten'` and `'excavate'` with `mode === 'absolute'`). */
  readonly targetHeight?: number;
  /** Positive excavation depth in metres below current surface when `kind === 'excavate'` and `mode === 'relative'`. */
  readonly depth?: number;
  /** Excavation mode: `'absolute'` clamps to `min(h, targetHeight)` (cut-only), `'relative'` lowers by `depth`. */
  readonly mode?: TerrainExcavateMode;
  /** Smooth slope transition width outside the polygon boundary in metres (default `0`). */
  readonly blendDistance?: number;
  /** Optional RGBA tint `[r, g, b, a]` blended over flattened/excavated floor and slopes (default transparent). */
  readonly fillColor?: readonly [number, number, number, number];
  /** Explicit non-destructive Edit Stack order (ascending; defaults to declaration index). */
  readonly order?: number;
  /** Per-region enable toggle (default `true`). */
  readonly enabled?: boolean;
}

export interface TerrainHeightStamp {
  readonly id: string;
  /** Geographic bounds `[westDeg, southDeg, eastDeg, northDeg]`. */
  readonly rectangleDegrees: readonly [number, number, number, number];
  readonly width: number;
  readonly height: number;
  /** Row-major (north -> south, west -> east) elevation values in metres (`NaN` = untouched texel). */
  readonly values: Float32Array<ArrayBuffer> | readonly number[];
  /** Stamp blend mode: `'replace'` (design DEM/flatten), `'add'` (brush delta/erosion), `'min'` (cut-only). */
  readonly mode?: TerrainHeightStampMode;
  /** Optional per-texel `[0, 1]` blend weights (defaults to `1` on finite values, `0` on `NaN`). */
  readonly weights?: Float32Array<ArrayBuffer> | readonly number[];
  /** Optional source LOD level metadata (`0..24`) for cross-LOD authoring workflows. */
  readonly editLevel?: number;
  /** Explicit non-destructive Edit Stack order (ascending; defaults after regions). */
  readonly order?: number;
  /** Per-stamp enable toggle (default `true`). */
  readonly enabled?: boolean;
}

export interface TerrainModificationsOptions {
  readonly enabled?: boolean;
  /** When `true`, `'clip'` regions invert into an island cutout (keep union interior, discard outside). */
  readonly inverseClip?: boolean;
  readonly regions?: readonly TerrainModificationRegion[];
  readonly heightStamps?: readonly TerrainHeightStamp[];
  readonly pageResolution?: 256 | 512;
}

export interface TerrainModificationsConfiguration {
  readonly enabled: boolean;
  readonly inverseClip: boolean;
  readonly regions: readonly TerrainModificationRegion[];
  readonly heightStamps: readonly TerrainHeightStamp[];
  readonly pageResolution: 256 | 512;
}

/** Pure bathymetric underwater terrain visualization & optical attenuation (no reference water plane). */
export interface TerrainUnderwaterOptions {
  readonly enabled?: boolean;
  /** Reference sea/reservoir level in metres (default `0`). */
  readonly seaLevel?: number;
  /** Characteristic depth in metres where seabed color reaches `deepColor` / ramp bottom (default `4000`). */
  readonly maxDepth?: number;
  /** Shallow water scatter color RGB in `[0, 1]`. */
  readonly shallowColor?: readonly [number, number, number];
  /** Deep abyssal scatter color RGB in `[0, 1]`. */
  readonly deepColor?: readonly [number, number, number];
  /** Per-channel Beer-Lambert depth absorption coefficients (normalized across `maxDepth`). */
  readonly absorptionRgb?: readonly [number, number, number];
  /** Replace seabed albedo below `seaLevel` with a 5-stop ocean bathymetric color ramp (default `false`). */
  readonly bathymetricRamp?: boolean;
  /** Bathymetric contour line interval in metres (`0` disables contours, default `0`). */
  readonly contourInterval?: number;
  /** Apply 3D distance underwater volumetric fog when camera dives below effective `seaLevel` (default `true`). */
  readonly fogEnabled?: boolean;
  /** Exponential underwater camera fog density in `1/m` (default `0.00055`). */
  readonly fogDensity?: number;
  /** Underwater camera fog scatter color RGB in `[0, 1]`. */
  readonly fogColor?: readonly [number, number, number];
}

export interface TerrainUnderwaterConfiguration {
  readonly enabled: boolean;
  readonly seaLevel: number;
  readonly maxDepth: number;
  readonly shallowColor: readonly [number, number, number];
  readonly deepColor: readonly [number, number, number];
  readonly absorptionRgb: readonly [number, number, number];
  readonly bathymetricRamp: boolean;
  readonly contourInterval: number;
  readonly fogEnabled: boolean;
  readonly fogDensity: number;
  readonly fogColor: readonly [number, number, number];
}

export const DEFAULT_TERRAIN_MODIFICATIONS_CONFIGURATION: TerrainModificationsConfiguration = Object.freeze({
  enabled: true,
  inverseClip: false,
  regions: Object.freeze([]),
  heightStamps: Object.freeze([]),
  pageResolution: TERRAIN_MOD_DEFAULT_PAGE_RESOLUTION,
});

export const DEFAULT_TERRAIN_UNDERWATER_CONFIGURATION: TerrainUnderwaterConfiguration = Object.freeze({
  enabled: false,
  seaLevel: 0,
  maxDepth: 4000,
  shallowColor: Object.freeze([0.1, 0.44, 0.5] as const),
  deepColor: Object.freeze([0.012, 0.048, 0.12] as const),
  absorptionRgb: Object.freeze([0.45, 0.14, 0.06] as const),
  bathymetricRamp: false,
  contourInterval: 0,
  fogEnabled: true,
  fogDensity: 0.00055,
  fogColor: Object.freeze([0.016, 0.082, 0.14] as const),
});

/** Split a Float64 coordinate into exact IEEE-754 `(high, low)` Float32 components (`< 0.1 mm` on WGS84). */
export function splitDoubleHighLow(value: number): readonly [number, number] {
  const high = Math.fround(value);
  const low = Math.fround(value - high);
  return [high, low];
}

/** Wrap a longitude delta in radians to `[-PI, PI]` so antimeridian-crossing edits never tear. */
export function wrapDeltaLonRad(deltaLon: number): number {
  const twoPi = Math.PI * 2;
  return deltaLon - Math.round(deltaLon / twoPi) * twoPi;
}

/** Apply Cesium-aligned vertical exaggeration around `relativeHeight` (identical on CPU and GPU). */
export function applyVerticalExaggeration(
  rawHeight: number,
  verticalExaggeration: number,
  relativeHeight: number
): number {
  return relativeHeight + (rawHeight - relativeHeight) * verticalExaggeration;
}

/** Transform a `[minH, maxH]` interval through vertical exaggeration while preserving `min <= max`. */
export function exaggerateHeightRange(
  minHeight: number,
  maxHeight: number,
  verticalExaggeration: number,
  relativeHeight: number
): readonly [number, number] {
  const a = applyVerticalExaggeration(minHeight, verticalExaggeration, relativeHeight);
  const b = applyVerticalExaggeration(maxHeight, verticalExaggeration, relativeHeight);
  return a <= b ? [a, b] : [b, a];
}

/** Validate `verticalExaggeration` at public/wire boundaries. */
export function readVerticalExaggeration(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.01 || value > 100) {
    throw new TypeError('Globe verticalExaggeration must be a finite number in [0.01, 100].');
  }
  return value;
}

/** Validate `verticalExaggerationRelativeHeight` at public/wire boundaries. */
export function readVerticalExaggerationRelativeHeight(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -1e6 || value > 1e6) {
    throw new TypeError('Globe verticalExaggerationRelativeHeight must be a finite number in [-1e6, 1e6].');
  }
  return value;
}

const modificationsFields = new Set(['enabled', 'inverseClip', 'regions', 'heightStamps', 'pageResolution']);
const regionFields = new Set([
  'id',
  'kind',
  'positionsDegrees',
  'targetHeight',
  'depth',
  'mode',
  'blendDistance',
  'fillColor',
  'order',
  'enabled',
]);
const stampFields = new Set([
  'id',
  'rectangleDegrees',
  'width',
  'height',
  'values',
  'mode',
  'weights',
  'editLevel',
  'order',
  'enabled',
]);
const underwaterFields = new Set([
  'enabled',
  'seaLevel',
  'maxDepth',
  'shallowColor',
  'deepColor',
  'absorptionRgb',
  'bathymetricRamp',
  'contourInterval',
  'fogEnabled',
  'fogDensity',
  'fogColor',
]);

/** Validate and normalize `GlobeOptions.modifications`. */
export function readTerrainModificationsOptions(
  value: unknown,
  base: TerrainModificationsConfiguration = DEFAULT_TERRAIN_MODIFICATIONS_CONFIGURATION
): TerrainModificationsConfiguration {
  const raw = captureResourceFields(value, modificationsFields, 'terrain modifications');
  const enabled = raw.enabled === undefined ? base.enabled : _bool(raw.enabled, 'enabled');
  const inverseClip =
    raw.inverseClip === undefined ? base.inverseClip : _bool(raw.inverseClip, 'inverseClip');
  const pageResolution =
    raw.pageResolution === undefined ? base.pageResolution : _pageResolution(raw.pageResolution);

  let regions = base.regions;
  if (raw.regions !== undefined) {
    if (!Array.isArray(raw.regions)) {
      throw new TypeError('Terrain modifications regions must be an array.');
    }
    if (raw.regions.length > TERRAIN_MOD_MAX_REGIONS) {
      throw new TypeError(`Terrain modifications supports at most ${TERRAIN_MOD_MAX_REGIONS} regions.`);
    }
    let totalVertices = 0;
    const out: TerrainModificationRegion[] = [];
    for (let i = 0; i < raw.regions.length; i++) {
      const region = _readRegion(raw.regions[i], i);
      totalVertices += region.positionsDegrees.length;
      if (totalVertices > TERRAIN_MOD_MAX_VERTICES) {
        throw new TypeError(
          `Terrain modifications total polygon vertices must not exceed ${TERRAIN_MOD_MAX_VERTICES}.`
        );
      }
      out.push(region);
    }
    regions = Object.freeze(out);
  }

  let heightStamps = base.heightStamps;
  if (raw.heightStamps !== undefined) {
    if (!Array.isArray(raw.heightStamps)) {
      throw new TypeError('Terrain modifications heightStamps must be an array.');
    }
    if (raw.heightStamps.length > TERRAIN_MOD_MAX_STAMPS) {
      throw new TypeError(`Terrain modifications supports at most ${TERRAIN_MOD_MAX_STAMPS} height stamps.`);
    }
    const baseOrder = regions.length;
    heightStamps = Object.freeze(raw.heightStamps.map((s, i) => _readStamp(s, baseOrder + i)));
  }

  return Object.freeze({
    enabled,
    inverseClip,
    regions,
    heightStamps,
    pageResolution,
  });
}

/** Validate a partial `modifications` patch without clobbering unspecified fields. */
export function readTerrainModificationsPatch(value: unknown): TerrainModificationsOptions {
  const raw = captureResourceFields(value, modificationsFields, 'terrain modifications patch');
  const out: {
    enabled?: boolean;
    inverseClip?: boolean;
    regions?: readonly TerrainModificationRegion[];
    heightStamps?: readonly TerrainHeightStamp[];
    pageResolution?: 256 | 512;
  } = {};
  if (raw.enabled !== undefined) {
    out.enabled = _bool(raw.enabled, 'enabled');
  }
  if (raw.inverseClip !== undefined) {
    out.inverseClip = _bool(raw.inverseClip, 'inverseClip');
  }
  if (raw.pageResolution !== undefined) {
    out.pageResolution = _pageResolution(raw.pageResolution);
  }
  if (raw.regions !== undefined) {
    const normalized = readTerrainModificationsOptions({ regions: raw.regions });
    out.regions = normalized.regions;
  }
  if (raw.heightStamps !== undefined) {
    const normalized = readTerrainModificationsOptions({ heightStamps: raw.heightStamps });
    out.heightStamps = normalized.heightStamps;
  }
  return out;
}

/** Validate and normalize `GlobeOptions.underwater`. */
export function readTerrainUnderwaterOptions(
  value: unknown,
  base: TerrainUnderwaterConfiguration = DEFAULT_TERRAIN_UNDERWATER_CONFIGURATION
): TerrainUnderwaterConfiguration {
  if (typeof value === 'boolean') {
    return Object.freeze({ ...base, enabled: value });
  }
  const raw = captureResourceFields(value, underwaterFields, 'terrain underwater');
  const enabled =
    raw.enabled === undefined
      ? base === DEFAULT_TERRAIN_UNDERWATER_CONFIGURATION
        ? true
        : base.enabled
      : _bool(raw.enabled, 'enabled');
  return Object.freeze({
    enabled,
    seaLevel: raw.seaLevel === undefined ? base.seaLevel : _numRange(raw.seaLevel, -20000, 20000, 'seaLevel'),
    maxDepth: raw.maxDepth === undefined ? base.maxDepth : _numRange(raw.maxDepth, 1, 20000, 'maxDepth'),
    shallowColor: raw.shallowColor === undefined ? base.shallowColor : _rgb(raw.shallowColor, 'shallowColor'),
    deepColor: raw.deepColor === undefined ? base.deepColor : _rgb(raw.deepColor, 'deepColor'),
    absorptionRgb:
      raw.absorptionRgb === undefined ? base.absorptionRgb : _nonNegRgb(raw.absorptionRgb, 'absorptionRgb'),
    bathymetricRamp:
      raw.bathymetricRamp === undefined
        ? base.bathymetricRamp
        : _bool(raw.bathymetricRamp, 'bathymetricRamp'),
    contourInterval:
      raw.contourInterval === undefined
        ? base.contourInterval
        : _numRange(raw.contourInterval, 0, 10000, 'contourInterval'),
    fogEnabled: raw.fogEnabled === undefined ? base.fogEnabled : _bool(raw.fogEnabled, 'fogEnabled'),
    fogDensity:
      raw.fogDensity === undefined ? base.fogDensity : _numRange(raw.fogDensity, 0, 1, 'fogDensity'),
    fogColor: raw.fogColor === undefined ? base.fogColor : _rgb(raw.fogColor, 'fogColor'),
  });
}

/** Validate a partial `underwater` patch without overwriting omitted fields. */
export function readTerrainUnderwaterPatch(value: unknown): boolean | TerrainUnderwaterOptions {
  if (typeof value === 'boolean') {
    return value;
  }
  const raw = captureResourceFields(value, underwaterFields, 'terrain underwater patch');
  const out: {
    enabled?: boolean;
    seaLevel?: number;
    maxDepth?: number;
    shallowColor?: readonly [number, number, number];
    deepColor?: readonly [number, number, number];
    absorptionRgb?: readonly [number, number, number];
    bathymetricRamp?: boolean;
    contourInterval?: number;
    fogEnabled?: boolean;
    fogDensity?: number;
    fogColor?: readonly [number, number, number];
  } = {};
  if (raw.enabled !== undefined) {
    out.enabled = _bool(raw.enabled, 'enabled');
  }
  if (raw.seaLevel !== undefined) {
    out.seaLevel = _numRange(raw.seaLevel, -20000, 20000, 'seaLevel');
  }
  if (raw.maxDepth !== undefined) {
    out.maxDepth = _numRange(raw.maxDepth, 1, 20000, 'maxDepth');
  }
  if (raw.shallowColor !== undefined) {
    out.shallowColor = _rgb(raw.shallowColor, 'shallowColor');
  }
  if (raw.deepColor !== undefined) {
    out.deepColor = _rgb(raw.deepColor, 'deepColor');
  }
  if (raw.absorptionRgb !== undefined) {
    out.absorptionRgb = _nonNegRgb(raw.absorptionRgb, 'absorptionRgb');
  }
  if (raw.bathymetricRamp !== undefined) {
    out.bathymetricRamp = _bool(raw.bathymetricRamp, 'bathymetricRamp');
  }
  if (raw.contourInterval !== undefined) {
    out.contourInterval = _numRange(raw.contourInterval, 0, 10000, 'contourInterval');
  }
  if (raw.fogEnabled !== undefined) {
    out.fogEnabled = _bool(raw.fogEnabled, 'fogEnabled');
  }
  if (raw.fogDensity !== undefined) {
    out.fogDensity = _numRange(raw.fogDensity, 0, 1, 'fogDensity');
  }
  if (raw.fogColor !== undefined) {
    out.fogColor = _rgb(raw.fogColor, 'fogColor');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Prepared CPU Geometry + Multi-Scale ROI Page Planner (Isomorphic with GPU)
// ---------------------------------------------------------------------------

export interface PreparedTerrainModificationRegion {
  readonly id: string;
  readonly kind: TerrainModificationKind;
  readonly mode: TerrainExcavateMode;
  readonly order: number;
  readonly targetHeight: number;
  readonly depth: number;
  readonly blendDistance: number;
  readonly fillColor: readonly [number, number, number, number];
  /** Tight geographic bounds padded by `blendDistance` (radians). */
  readonly westRad: number;
  readonly southRad: number;
  readonly eastRad: number;
  readonly northRad: number;
  /** Local tangent-plane origin in radians (Float64 + High/Low split for GPU `< 0.1 mm` precision). */
  readonly centerLonRad: number;
  readonly centerLatRad: number;
  readonly centerLonHigh: number;
  readonly centerLonLow: number;
  readonly centerLatHigh: number;
  readonly centerLatLow: number;
  /** Local tangent-plane metric scales (`m / rad`). */
  readonly metersPerRadLon: number;
  readonly metersPerRadLat: number;
  /** Local metric 2D ring coordinates `[east0, north0, east1, north1, ...]`. */
  readonly localVertices: Float32Array;
  readonly vertexCount: number;
}

export interface PreparedTerrainHeightStamp {
  readonly id: string;
  readonly mode: TerrainHeightStampMode;
  readonly order: number;
  readonly editLevel: number;
  readonly westRad: number;
  readonly southRad: number;
  readonly eastRad: number;
  readonly northRad: number;
  readonly width: number;
  readonly height: number;
  readonly values: Float32Array;
  readonly weights: Float32Array;
  readonly minValue: number;
  readonly maxValue: number;
}

export interface TerrainModificationPagePlan {
  readonly pageIndex: number;
  readonly order: number;
  readonly resolution: 256 | 512;
  readonly westRad: number;
  readonly southRad: number;
  readonly eastRad: number;
  readonly northRad: number;
  readonly westHigh: number;
  readonly westLow: number;
  readonly southHigh: number;
  readonly southLow: number;
  readonly spanLon: number;
  readonly spanLat: number;
  readonly hasHeightEdit: boolean;
  readonly hasClip: boolean;
  /** Conservative height envelope contributed by height edits in this page (metres). */
  readonly minTargetHeight: number;
  readonly maxTargetHeight: number;
  readonly maxDownwardDelta: number;
  readonly maxUpwardDelta: number;
  readonly regions: readonly PreparedTerrainModificationRegion[];
  readonly stamps: readonly PreparedTerrainHeightStamp[];
}

export interface PreparedTerrainSurfaceModifiers {
  readonly verticalExaggeration: number;
  readonly verticalExaggerationRelativeHeight: number;
  readonly underwater: TerrainUnderwaterConfiguration;
  readonly modificationsEnabled: boolean;
  readonly inverseClip: boolean;
  readonly hasAnyHeightModification: boolean;
  readonly hasAnyClip: boolean;
  readonly pages: readonly TerrainModificationPagePlan[];
  /** All active vector clip regions across pages (for exact analytic narrow-band clipping). */
  readonly clipRegions: readonly PreparedTerrainModificationRegion[];
  /** Ordered active items (regions + stamps) for CPU evaluation isomorphic with GPU page stack. */
  readonly orderedHeightItems: readonly (
    | { readonly type: 'region'; readonly item: PreparedTerrainModificationRegion }
    | { readonly type: 'stamp'; readonly item: PreparedTerrainHeightStamp }
  )[];
  readonly pageResolution: 256 | 512;
  readonly globalMinTargetHeight: number;
  readonly globalMaxTargetHeight: number;
  readonly globalMaxDownwardDelta: number;
  readonly globalMaxUpwardDelta: number;
}

export interface TerrainModifierSampleResult {
  readonly rawHeight: number;
  readonly modifiedHeight: number;
  readonly effectiveHeight: number;
  readonly clipped: boolean;
  readonly heightWeight: number;
}

/**
 * Compile public globe exaggeration, modification stack, and underwater settings into an immutable
 * CPU/GPU-shared geometric representation and multi-scale ROI page plan.
 */
export function prepareTerrainSurfaceModifiers(params: {
  readonly ellipsoid: Ellipsoid;
  readonly verticalExaggeration: number;
  readonly verticalExaggerationRelativeHeight: number;
  readonly modifications?: TerrainModificationsConfiguration;
  readonly underwater?: TerrainUnderwaterConfiguration;
}): PreparedTerrainSurfaceModifiers {
  const ellipsoid = params.ellipsoid;
  const maxRadius = ellipsoid.maximumRadius;
  const mods = params.modifications ?? DEFAULT_TERRAIN_MODIFICATIONS_CONFIGURATION;
  const underwater = params.underwater ?? DEFAULT_TERRAIN_UNDERWATER_CONFIGURATION;
  const modsActive = mods.enabled && (mods.regions.length > 0 || mods.heightStamps.length > 0);

  const preparedRegions: PreparedTerrainModificationRegion[] = [];
  const preparedStamps: PreparedTerrainHeightStamp[] = [];

  if (modsActive) {
    for (let i = 0; i < mods.regions.length; i++) {
      const r = mods.regions[i]!;
      if (r.enabled === false) {
        continue;
      }
      preparedRegions.push(_prepareRegion(r, i, maxRadius));
    }
    const baseStampOrder = mods.regions.length;
    for (let i = 0; i < mods.heightStamps.length; i++) {
      const s = mods.heightStamps[i]!;
      if (s.enabled === false) {
        continue;
      }
      preparedStamps.push(_prepareStamp(s, baseStampOrder + i));
    }
  }

  const clipRegions = preparedRegions.filter((r) => r.kind === 'clip');
  const heightRegions = preparedRegions.filter((r) => r.kind !== 'clip');
  const orderedHeightItems: (
    | { readonly type: 'region'; readonly item: PreparedTerrainModificationRegion }
    | { readonly type: 'stamp'; readonly item: PreparedTerrainHeightStamp }
  )[] = [
    ...heightRegions.map((item) => ({ type: 'region' as const, item })),
    ...preparedStamps.map((item) => ({ type: 'stamp' as const, item })),
  ].sort((a, b) => a.item.order - b.item.order);

  const pages = _planRoiPages(preparedRegions, preparedStamps, mods.pageResolution, maxRadius);

  let globalMinTargetHeight = Infinity;
  let globalMaxTargetHeight = -Infinity;
  let globalMaxDownwardDelta = 0;
  let globalMaxUpwardDelta = 0;
  for (const page of pages) {
    if (page.hasHeightEdit) {
      if (page.minTargetHeight < globalMinTargetHeight) {
        globalMinTargetHeight = page.minTargetHeight;
      }
      if (page.maxTargetHeight > globalMaxTargetHeight) {
        globalMaxTargetHeight = page.maxTargetHeight;
      }
      if (page.maxDownwardDelta > globalMaxDownwardDelta) {
        globalMaxDownwardDelta = page.maxDownwardDelta;
      }
      if (page.maxUpwardDelta > globalMaxUpwardDelta) {
        globalMaxUpwardDelta = page.maxUpwardDelta;
      }
    }
  }

  return Object.freeze({
    verticalExaggeration: params.verticalExaggeration,
    verticalExaggerationRelativeHeight: params.verticalExaggerationRelativeHeight,
    underwater,
    modificationsEnabled: modsActive,
    inverseClip: modsActive && mods.inverseClip && clipRegions.length > 0,
    hasAnyHeightModification: orderedHeightItems.length > 0,
    hasAnyClip: clipRegions.length > 0,
    pages: Object.freeze(pages),
    clipRegions: Object.freeze(clipRegions),
    orderedHeightItems: Object.freeze(orderedHeightItems),
    pageResolution: mods.pageResolution,
    globalMinTargetHeight,
    globalMaxTargetHeight,
    globalMaxDownwardDelta,
    globalMaxUpwardDelta,
  });
}

/**
 * Evaluate point-in-polygon + exact signed Euclidean distance in a region's local metric tangent plane.
 * Negative SDF = strictly inside, positive SDF = strictly outside.
 */
export function evaluateRegionSignedDistanceMeters(
  lonRad: number,
  latRad: number,
  region: PreparedTerrainModificationRegion
): { readonly inside: boolean; readonly signedDistanceM: number } {
  const px = wrapDeltaLonRad(lonRad - region.centerLonRad) * region.metersPerRadLon;
  const py = (latRad - region.centerLatRad) * region.metersPerRadLat;
  const verts = region.localVertices;
  const n = region.vertexCount;
  let inside = false;
  let minDistSq = Infinity;

  let ax = verts[(n - 1) * 2]!;
  let ay = verts[(n - 1) * 2 + 1]!;
  for (let i = 0; i < n; i++) {
    const bx = verts[i * 2]!;
    const by = verts[i * 2 + 1]!;
    if (by > py !== ay > py) {
      const xIntersect = bx + ((py - by) * (ax - bx)) / (ay - by);
      if (px < xIntersect) {
        inside = !inside;
      }
    }
    const ex = bx - ax;
    const ey = by - ay;
    const wx = px - ax;
    const wy = py - ay;
    const lenSq = ex * ex + ey * ey;
    const t = lenSq > 1e-12 ? CesiumMath.clamp((wx * ex + wy * ey) / lenSq, 0, 1) : 0;
    const dx = wx - ex * t;
    const dy = wy - ey * t;
    const dSq = dx * dx + dy * dy;
    if (dSq < minDistSq) {
      minDistSq = dSq;
    }
    ax = bx;
    ay = by;
  }
  const dist = Math.sqrt(minDistSq);
  return { inside, signedDistanceM: inside ? -dist : dist };
}

/**
 * CPU-side exact terrain modifier + vertical exaggeration evaluation, strictly isomorphic with the GPU kernel.
 * Used by `TerrainHeightQuery`, `GlobeSurface.getHeight`, `GlobeSurface.pick`, and unit tests.
 */
export function evaluateTerrainModifiersCpu(
  lonRad: number,
  latRad: number,
  rawHeight: number,
  prepared: PreparedTerrainSurfaceModifiers
): TerrainModifierSampleResult {
  let clipped = false;
  if (prepared.hasAnyClip) {
    let inAnyClip = false;
    for (let i = 0; i < prepared.clipRegions.length; i++) {
      const region = prepared.clipRegions[i]!;
      if (
        !_pointInRectRad(lonRad, latRad, region.westRad, region.southRad, region.eastRad, region.northRad)
      ) {
        continue;
      }
      if (evaluateRegionSignedDistanceMeters(lonRad, latRad, region).inside) {
        inAnyClip = true;
        break;
      }
    }
    clipped = prepared.inverseClip ? !inAnyClip : inAnyClip;
  }

  let h = rawHeight;
  let maxWeight = 0;
  if (prepared.hasAnyHeightModification) {
    for (let i = 0; i < prepared.orderedHeightItems.length; i++) {
      const entry = prepared.orderedHeightItems[i]!;
      if (entry.type === 'region') {
        const region = entry.item;
        if (
          !_pointInRectRad(lonRad, latRad, region.westRad, region.southRad, region.eastRad, region.northRad)
        ) {
          continue;
        }
        const { inside, signedDistanceM } = evaluateRegionSignedDistanceMeters(lonRad, latRad, region);
        let w = 0;
        if (region.blendDistance <= 0) {
          w = inside ? 1 : 0;
        } else if (inside) {
          w = 1;
        } else if (signedDistanceM < region.blendDistance) {
          const t = 1 - signedDistanceM / region.blendDistance;
          w = t * t * (3 - 2 * t);
        }
        if (w <= 0) {
          continue;
        }
        if (w > maxWeight) {
          maxWeight = w;
        }
        if (region.kind === 'flatten') {
          h = h + (region.targetHeight - h) * w;
        } else if (region.kind === 'excavate') {
          if (region.mode === 'relative') {
            h = h - region.depth * w;
          } else {
            const cutH = Math.min(h, region.targetHeight);
            h = h + (cutH - h) * w;
          }
        }
      } else {
        const stamp = entry.item;
        if (!_pointInRectRad(lonRad, latRad, stamp.westRad, stamp.southRad, stamp.eastRad, stamp.northRad)) {
          continue;
        }
        const sample = _sampleHeightStampBilinear(lonRad, latRad, stamp);
        if (sample.weight <= 0) {
          continue;
        }
        if (sample.weight > maxWeight) {
          maxWeight = sample.weight;
        }
        if (stamp.mode === 'replace') {
          h = h + (sample.value - h) * sample.weight;
        } else if (stamp.mode === 'add') {
          h = h + sample.value * sample.weight;
        } else {
          const cutH = Math.min(h, sample.value);
          h = h + (cutH - h) * sample.weight;
        }
      }
    }
  }

  const effectiveHeight = applyVerticalExaggeration(
    h,
    prepared.verticalExaggeration,
    prepared.verticalExaggerationRelativeHeight
  );
  return {
    rawHeight,
    modifiedHeight: h,
    effectiveHeight,
    clipped,
    heightWeight: maxWeight,
  };
}

/** Check whether a geographic tile rectangle intersects any active height-modifying ROI page (for Hybrid TIN -> Route C routing). */
export function rectangleIntersectsHeightModification(
  rectangle: Readonly<Rectangle>,
  prepared: PreparedTerrainSurfaceModifiers
): boolean {
  if (!prepared.hasAnyHeightModification) {
    return false;
  }
  for (let i = 0; i < prepared.pages.length; i++) {
    const page = prepared.pages[i]!;
    if (!page.hasHeightEdit) {
      continue;
    }
    if (
      _rectsOverlapRad(
        rectangle.west,
        rectangle.south,
        rectangle.east,
        rectangle.north,
        page.westRad,
        page.southRad,
        page.eastRad,
        page.northRad
      )
    ) {
      return true;
    }
  }
  return false;
}

/** Check whether a geographic tile rectangle intersects any active modification page (height or clip). */
export function rectangleIntersectsAnyModification(
  rectangle: Readonly<Rectangle>,
  prepared: PreparedTerrainSurfaceModifiers
): boolean {
  if (prepared.inverseClip) {
    return true;
  }
  for (let i = 0; i < prepared.pages.length; i++) {
    const page = prepared.pages[i]!;
    if (
      _rectsOverlapRad(
        rectangle.west,
        rectangle.south,
        rectangle.east,
        rectangle.north,
        page.westRad,
        page.southRad,
        page.eastRad,
        page.northRad
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Compute conservative effective `[minHeight, maxHeight]` for a geographic tile rectangle after applying
 * intersecting height edits and vertical exaggeration (used by CPU `TileBoundingRegion`, SSE distance, and occlusion bounds).
 */
export function computeEffectiveTileHeightBounds(
  rectangle: Readonly<Rectangle>,
  rawMinHeight: number,
  rawMaxHeight: number,
  prepared: PreparedTerrainSurfaceModifiers
): readonly [number, number] {
  let modMin = rawMinHeight;
  let modMax = rawMaxHeight;
  if (prepared.hasAnyHeightModification) {
    for (let i = 0; i < prepared.pages.length; i++) {
      const page = prepared.pages[i]!;
      if (!page.hasHeightEdit) {
        continue;
      }
      if (
        !_rectsOverlapRad(
          rectangle.west,
          rectangle.south,
          rectangle.east,
          rectangle.north,
          page.westRad,
          page.southRad,
          page.eastRad,
          page.northRad
        )
      ) {
        continue;
      }
      if (Number.isFinite(page.minTargetHeight) && page.minTargetHeight < modMin) {
        modMin = page.minTargetHeight;
      }
      if (Number.isFinite(page.maxTargetHeight) && page.maxTargetHeight > modMax) {
        modMax = page.maxTargetHeight;
      }
      modMin -= page.maxDownwardDelta;
      modMax += page.maxUpwardDelta;
    }
  }
  return exaggerateHeightRange(
    modMin,
    modMax,
    prepared.verticalExaggeration,
    prepared.verticalExaggerationRelativeHeight
  );
}

/** Map a geographic coordinate `(lonRad, latRad)` to normalized page UV `[0, 1]²` (using dateline-safe longitude delta). */
export function geoToModificationPageUv(
  lonRad: number,
  latRad: number,
  page: TerrainModificationPagePlan
): readonly [number, number] {
  const dLon = wrapDeltaLonRad(lonRad - page.westRad);
  const u = page.spanLon > 1e-12 ? dLon / page.spanLon : 0;
  const v = page.spanLat > 1e-12 ? (latRad - page.southRad) / page.spanLat : 0;
  return [u, v];
}

/** Map normalized page UV `[0, 1]²` back to geographic `(lonRad, latRad)` (inverse of `geoToModificationPageUv`). */
export function modificationPageUvToGeo(
  u: number,
  v: number,
  page: TerrainModificationPagePlan
): readonly [number, number] {
  const lon = CesiumMath.negativePiToPi(page.westRad + u * page.spanLon);
  const lat = CesiumMath.clamp(page.southRad + v * page.spanLat, -Math.PI * 0.5, Math.PI * 0.5);
  return [lon, lat];
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function _prepareRegion(
  r: TerrainModificationRegion,
  fallbackOrder: number,
  maxRadius: number
): PreparedTerrainModificationRegion {
  const n = r.positionsDegrees.length;
  const lons = new Float64Array(n);
  const lats = new Float64Array(n);
  const firstLon = CesiumMath.toRadians(r.positionsDegrees[0]![0]);
  let minLonOff = 0;
  let maxLonOff = 0;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (let i = 0; i < n; i++) {
    const lon = CesiumMath.toRadians(r.positionsDegrees[i]![0]);
    const lat = CesiumMath.toRadians(r.positionsDegrees[i]![1]);
    const off = wrapDeltaLonRad(lon - firstLon);
    lons[i] = firstLon + off;
    lats[i] = lat;
    if (off < minLonOff) {
      minLonOff = off;
    }
    if (off > maxLonOff) {
      maxLonOff = off;
    }
    if (lat < minLat) {
      minLat = lat;
    }
    if (lat > maxLat) {
      maxLat = lat;
    }
  }

  const centerLonRad = CesiumMath.negativePiToPi(firstLon + 0.5 * (minLonOff + maxLonOff));
  const centerLatRad = 0.5 * (minLat + maxLat);
  const cosLat = Math.max(0.05, Math.cos(centerLatRad));
  const metersPerRadLat = maxRadius;
  const metersPerRadLon = maxRadius * cosLat;
  const blend = r.blendDistance ?? 0;
  const padLat = blend / metersPerRadLat;
  const padLon = blend / metersPerRadLon;

  const localVertices = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    localVertices[i * 2] = wrapDeltaLonRad(lons[i]! - centerLonRad) * metersPerRadLon;
    localVertices[i * 2 + 1] = (lats[i]! - centerLatRad) * metersPerRadLat;
  }

  const [centerLonHigh, centerLonLow] = splitDoubleHighLow(centerLonRad);
  const [centerLatHigh, centerLatLow] = splitDoubleHighLow(centerLatRad);
  const halfLon = 0.5 * (maxLonOff - minLonOff) + padLon;
  const westRad = centerLonRad - halfLon;
  const eastRad = centerLonRad + halfLon;
  const southRad = Math.max(-Math.PI * 0.5, minLat - padLat);
  const northRad = Math.min(Math.PI * 0.5, maxLat + padLat);

  return Object.freeze({
    id: r.id,
    kind: r.kind,
    mode: r.mode ?? 'absolute',
    order: r.order ?? fallbackOrder,
    targetHeight: r.targetHeight ?? 0,
    depth: r.depth ?? 0,
    blendDistance: blend,
    fillColor: r.fillColor ?? Object.freeze([0, 0, 0, 0] as const),
    westRad,
    southRad,
    eastRad,
    northRad,
    centerLonRad,
    centerLatRad,
    centerLonHigh,
    centerLonLow,
    centerLatHigh,
    centerLatLow,
    metersPerRadLon,
    metersPerRadLat,
    localVertices,
    vertexCount: n,
  });
}

function _prepareStamp(s: TerrainHeightStamp, fallbackOrder: number): PreparedTerrainHeightStamp {
  const count = s.width * s.height;
  const values = new Float32Array(count);
  const weights = new Float32Array(count);
  let minValue = Infinity;
  let maxValue = -Infinity;
  for (let i = 0; i < count; i++) {
    const v = s.values[i]!;
    if (Number.isFinite(v)) {
      values[i] = v;
      const w = s.weights !== undefined ? CesiumMath.clamp(s.weights[i] ?? 1, 0, 1) : 1;
      weights[i] = w;
      if (w > 0) {
        if (v < minValue) {
          minValue = v;
        }
        if (v > maxValue) {
          maxValue = v;
        }
      }
    } else {
      values[i] = 0;
      weights[i] = 0;
    }
  }
  const westRad = CesiumMath.toRadians(s.rectangleDegrees[0]);
  const southRad = CesiumMath.toRadians(s.rectangleDegrees[1]);
  const eastRad = CesiumMath.toRadians(s.rectangleDegrees[2]);
  const northRad = CesiumMath.toRadians(s.rectangleDegrees[3]);
  return Object.freeze({
    id: s.id,
    mode: s.mode ?? 'replace',
    order: s.order ?? fallbackOrder,
    editLevel: s.editLevel ?? 0,
    westRad,
    southRad,
    eastRad,
    northRad,
    width: s.width,
    height: s.height,
    values,
    weights,
    minValue,
    maxValue,
  });
}

interface MutablePageBucket {
  order: number;
  westRad: number;
  southRad: number;
  eastRad: number;
  northRad: number;
  maxItemSpan: number;
  minItemSpan: number;
  regions: PreparedTerrainModificationRegion[];
  stamps: PreparedTerrainHeightStamp[];
}

function _planRoiPages(
  regions: readonly PreparedTerrainModificationRegion[],
  stamps: readonly PreparedTerrainHeightStamp[],
  resolution: 256 | 512,
  maxRadius: number
): TerrainModificationPagePlan[] {
  type Item =
    | { readonly type: 'region'; readonly item: PreparedTerrainModificationRegion }
    | { readonly type: 'stamp'; readonly item: PreparedTerrainHeightStamp };

  const all: Item[] = [
    ...regions.map((item) => ({ type: 'region' as const, item })),
    ...stamps.map((item) => ({ type: 'stamp' as const, item })),
  ].sort((a, b) => a.item.order - b.item.order);

  if (all.length === 0) {
    return [];
  }

  // Group chronologically by Edit Stack order while separating distant or >4x scale-mismatched edits
  // so fine L15 pits and coarse L8 corridors never dilute each other's texel resolution and never violate layer order.
  const buckets: MutablePageBucket[] = [];
  for (const entry of all) {
    const it = entry.item;
    const span = Math.max(it.eastRad - it.westRad, it.northRad - it.southRad, 1 / maxRadius);
    const last = buckets.length > 0 ? buckets[buckets.length - 1]! : undefined;
    let merged = false;
    if (last !== undefined) {
      const newMinSpan = Math.min(last.minItemSpan, span);
      const newMaxSpan = Math.max(last.maxItemSpan, span);
      const scaleRatio = newMaxSpan / Math.max(1e-12, newMinSpan);
      const mWest = Math.min(last.westRad, it.westRad);
      const mSouth = Math.min(last.southRad, it.southRad);
      const mEast = Math.max(last.eastRad, it.eastRad);
      const mNorth = Math.max(last.northRad, it.northRad);
      const mergedArea = Math.max(1e-18, (mEast - mWest) * (mNorth - mSouth));
      const oldArea = Math.max(1e-18, (last.eastRad - last.westRad) * (last.northRad - last.southRad));
      const itemArea = Math.max(1e-18, (it.eastRad - it.westRad) * (it.northRad - it.southRad));
      if (scaleRatio <= 4.0 && mergedArea <= (oldArea + itemArea) * 3.0) {
        last.westRad = mWest;
        last.southRad = mSouth;
        last.eastRad = mEast;
        last.northRad = mNorth;
        last.minItemSpan = newMinSpan;
        last.maxItemSpan = newMaxSpan;
        if (entry.type === 'region') {
          last.regions.push(entry.item);
        } else {
          last.stamps.push(entry.item);
        }
        merged = true;
      }
    }
    if (!merged) {
      buckets.push({
        order: it.order,
        westRad: it.westRad,
        southRad: it.southRad,
        eastRad: it.eastRad,
        northRad: it.northRad,
        minItemSpan: span,
        maxItemSpan: span,
        regions: entry.type === 'region' ? [entry.item] : [],
        stamps: entry.type === 'stamp' ? [entry.item] : [],
      });
    }
  }

  // Enforce hard GPU array budget (<= TERRAIN_MOD_MAX_PAGES) by merging minimum-inflation adjacent order buckets.
  while (buckets.length > TERRAIN_MOD_MAX_PAGES) {
    let bestIdx = 0;
    let bestCost = Infinity;
    for (let i = 0; i < buckets.length - 1; i++) {
      const a = buckets[i]!;
      const b = buckets[i + 1]!;
      const mW = Math.min(a.westRad, b.westRad);
      const mS = Math.min(a.southRad, b.southRad);
      const mE = Math.max(a.eastRad, b.eastRad);
      const mN = Math.max(a.northRad, b.northRad);
      const cost = (mE - mW) * (mN - mS);
      if (cost < bestCost) {
        bestCost = cost;
        bestIdx = i;
      }
    }
    const a = buckets[bestIdx]!;
    const b = buckets[bestIdx + 1]!;
    a.westRad = Math.min(a.westRad, b.westRad);
    a.southRad = Math.min(a.southRad, b.southRad);
    a.eastRad = Math.max(a.eastRad, b.eastRad);
    a.northRad = Math.max(a.northRad, b.northRad);
    a.regions.push(...b.regions);
    a.stamps.push(...b.stamps);
    buckets.splice(bestIdx + 1, 1);
  }

  return buckets.map((b, pageIndex) => {
    // Pad each page by 2 guard texels on each side so bilinear sampling & finite-diff normals stay strictly interior.
    const rawSpanLon = Math.max(1e-7, b.eastRad - b.westRad);
    const rawSpanLat = Math.max(1e-7, b.northRad - b.southRad);
    const guardFactor = 2 / Math.max(16, resolution - 4);
    const padLon = rawSpanLon * guardFactor;
    const padLat = rawSpanLat * guardFactor;
    const westRad = b.westRad - padLon;
    const eastRad = b.eastRad + padLon;
    const southRad = Math.max(-Math.PI * 0.5, b.southRad - padLat);
    const northRad = Math.min(Math.PI * 0.5, b.northRad + padLat);
    const [westHigh, westLow] = splitDoubleHighLow(westRad);
    const [southHigh, southLow] = splitDoubleHighLow(southRad);

    let hasHeightEdit = false;
    let hasClip = false;
    let minTargetHeight = Infinity;
    let maxTargetHeight = -Infinity;
    let maxDownwardDelta = 0;
    let maxUpwardDelta = 0;

    for (const r of b.regions) {
      if (r.kind === 'clip') {
        hasClip = true;
      } else {
        hasHeightEdit = true;
        if (r.kind === 'flatten') {
          if (r.targetHeight < minTargetHeight) {
            minTargetHeight = r.targetHeight;
          }
          if (r.targetHeight > maxTargetHeight) {
            maxTargetHeight = r.targetHeight;
          }
        } else if (r.kind === 'excavate') {
          if (r.mode === 'relative') {
            maxDownwardDelta += Math.max(0, r.depth);
          } else {
            if (r.targetHeight < minTargetHeight) {
              minTargetHeight = r.targetHeight;
            }
          }
        }
      }
    }
    for (const s of b.stamps) {
      hasHeightEdit = true;
      if (s.mode === 'replace') {
        if (s.minValue < minTargetHeight) {
          minTargetHeight = s.minValue;
        }
        if (s.maxValue > maxTargetHeight) {
          maxTargetHeight = s.maxValue;
        }
      } else if (s.mode === 'min') {
        if (s.minValue < minTargetHeight) {
          minTargetHeight = s.minValue;
        }
      } else {
        if (s.minValue < 0) {
          maxDownwardDelta += -s.minValue;
        }
        if (s.maxValue > 0) {
          maxUpwardDelta += s.maxValue;
        }
      }
    }

    return Object.freeze({
      pageIndex,
      order: b.order,
      resolution,
      westRad,
      southRad,
      eastRad,
      northRad,
      westHigh,
      westLow,
      southHigh,
      southLow,
      spanLon: Math.max(1e-7, eastRad - westRad),
      spanLat: Math.max(1e-7, northRad - southRad),
      hasHeightEdit,
      hasClip,
      minTargetHeight,
      maxTargetHeight,
      maxDownwardDelta,
      maxUpwardDelta,
      regions: Object.freeze(b.regions),
      stamps: Object.freeze(b.stamps),
    });
  });
}

function _sampleHeightStampBilinear(
  lonRad: number,
  latRad: number,
  stamp: PreparedTerrainHeightStamp
): { readonly value: number; readonly weight: number } {
  const spanLon = Math.max(1e-12, stamp.eastRad - stamp.westRad);
  const spanLat = Math.max(1e-12, stamp.northRad - stamp.southRad);
  const u = CesiumMath.clamp(wrapDeltaLonRad(lonRad - stamp.westRad) / spanLon, 0, 1);
  const v = CesiumMath.clamp((latRad - stamp.southRad) / spanLat, 0, 1);
  const fx = u * (stamp.width - 1);
  const fy = (1 - v) * (stamp.height - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(stamp.width - 1, x0 + 1);
  const y1 = Math.min(stamp.height - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;

  const idx00 = y0 * stamp.width + x0;
  const idx10 = y0 * stamp.width + x1;
  const idx01 = y1 * stamp.width + x0;
  const idx11 = y1 * stamp.width + x1;

  const b00 = (1 - tx) * (1 - ty);
  const b10 = tx * (1 - ty);
  const b01 = (1 - tx) * ty;
  const b11 = tx * ty;

  const w00 = stamp.weights[idx00]! * b00;
  const w10 = stamp.weights[idx10]! * b10;
  const w01 = stamp.weights[idx01]! * b01;
  const w11 = stamp.weights[idx11]! * b11;
  const wSum = w00 + w10 + w01 + w11;
  if (wSum <= 1e-6) {
    return { value: 0, weight: 0 };
  }
  const value =
    (stamp.values[idx00]! * w00 +
      stamp.values[idx10]! * w10 +
      stamp.values[idx01]! * w01 +
      stamp.values[idx11]! * w11) /
    wSum;
  return { value, weight: CesiumMath.clamp(wSum, 0, 1) };
}

function _pointInRectRad(
  lon: number,
  lat: number,
  west: number,
  south: number,
  east: number,
  north: number
): boolean {
  if (lat < south || lat > north) {
    return false;
  }
  const span = east - west;
  const d = wrapDeltaLonRad(lon - (west + 0.5 * span));
  return Math.abs(d) <= 0.5 * span + 1e-9;
}

function _rectsOverlapRad(
  wA: number,
  sA: number,
  eA: number,
  nA: number,
  wB: number,
  sB: number,
  eB: number,
  nB: number
): boolean {
  if (nA < sB || sA > nB) {
    return false;
  }
  const cA = 0.5 * (wA + eA);
  const hA = 0.5 * (eA - wA);
  const cB = 0.5 * (wB + eB);
  const hB = 0.5 * (eB - wB);
  return Math.abs(wrapDeltaLonRad(cA - cB)) <= hA + hB + 1e-9;
}

function _readRegion(value: unknown, index: number): TerrainModificationRegion {
  const raw = captureResourceFields(value, regionFields, `terrain modification region[${index}]`);
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    throw new TypeError(`Terrain modification region[${index}].id must be a non-empty string.`);
  }
  if (raw.kind !== 'clip' && raw.kind !== 'flatten' && raw.kind !== 'excavate') {
    throw new TypeError(
      `Terrain modification region[${index}].kind must be 'clip', 'flatten' or 'excavate'.`
    );
  }
  if (!Array.isArray(raw.positionsDegrees) || raw.positionsDegrees.length < 3) {
    throw new TypeError(
      `Terrain modification region[${index}].positionsDegrees must have at least 3 [lon, lat] points.`
    );
  }
  const positions: [number, number][] = [];
  for (let i = 0; i < raw.positionsDegrees.length; i++) {
    const pt = raw.positionsDegrees[i];
    if (!Array.isArray(pt) || pt.length !== 2) {
      throw new TypeError(
        `Terrain modification region[${index}].positionsDegrees[${i}] must be [lonDeg, latDeg].`
      );
    }
    const lon = pt[0];
    const lat = pt[1];
    if (
      typeof lon !== 'number' ||
      !Number.isFinite(lon) ||
      lon < -180 ||
      lon > 180 ||
      typeof lat !== 'number' ||
      !Number.isFinite(lat) ||
      lat < -90 ||
      lat > 90
    ) {
      throw new TypeError(
        `Terrain modification region[${index}].positionsDegrees[${i}] has invalid coordinates.`
      );
    }
    positions.push([lon, lat]);
  }
  const mode: TerrainExcavateMode =
    raw.mode === undefined
      ? 'absolute'
      : raw.mode === 'absolute' || raw.mode === 'relative'
        ? raw.mode
        : (() => {
            throw new TypeError(
              `Terrain modification region[${index}].mode must be 'absolute' or 'relative'.`
            );
          })();
  let targetHeight: number | undefined;
  let depth: number | undefined;
  if (raw.kind === 'flatten' || (raw.kind === 'excavate' && mode === 'absolute')) {
    if (typeof raw.targetHeight !== 'number' || !Number.isFinite(raw.targetHeight)) {
      throw new TypeError(`Terrain modification region[${index}].targetHeight must be a finite number.`);
    }
    targetHeight = raw.targetHeight;
  } else if (raw.targetHeight !== undefined) {
    if (typeof raw.targetHeight !== 'number' || !Number.isFinite(raw.targetHeight)) {
      throw new TypeError(`Terrain modification region[${index}].targetHeight must be a finite number.`);
    }
    targetHeight = raw.targetHeight;
  }
  if (raw.kind === 'excavate' && mode === 'relative') {
    if (typeof raw.depth !== 'number' || !Number.isFinite(raw.depth) || raw.depth <= 0) {
      throw new TypeError(`Terrain modification region[${index}].depth must be a positive finite number.`);
    }
    depth = raw.depth;
  } else if (raw.depth !== undefined) {
    if (typeof raw.depth !== 'number' || !Number.isFinite(raw.depth) || raw.depth < 0) {
      throw new TypeError(
        `Terrain modification region[${index}].depth must be a non-negative finite number.`
      );
    }
    depth = raw.depth;
  }
  const blendDistance =
    raw.blendDistance === undefined ? 0 : _numRange(raw.blendDistance, 0, 500000, 'blendDistance');
  const fillColor = raw.fillColor === undefined ? undefined : _rgba(raw.fillColor, 'fillColor');
  const order = raw.order === undefined ? undefined : _numRange(raw.order, -1e6, 1e6, 'order');
  const enabled = raw.enabled === undefined ? true : _bool(raw.enabled, 'enabled');
  return Object.freeze({
    id: raw.id.trim(),
    kind: raw.kind,
    positionsDegrees: Object.freeze(positions.map((p) => Object.freeze(p) as readonly [number, number])),
    ...(targetHeight === undefined ? {} : { targetHeight }),
    ...(depth === undefined ? {} : { depth }),
    mode,
    blendDistance,
    ...(fillColor === undefined ? {} : { fillColor }),
    ...(order === undefined ? {} : { order }),
    enabled,
  });
}

function _readStamp(value: unknown, fallbackOrder: number): TerrainHeightStamp {
  const raw = captureResourceFields(value, stampFields, 'terrain height stamp');
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    throw new TypeError('Terrain height stamp id must be a non-empty string.');
  }
  if (!Array.isArray(raw.rectangleDegrees) || raw.rectangleDegrees.length !== 4) {
    throw new TypeError('Terrain height stamp rectangleDegrees must be [west, south, east, north].');
  }
  const [w, s, e, n] = raw.rectangleDegrees;
  if (
    typeof w !== 'number' ||
    typeof s !== 'number' ||
    typeof e !== 'number' ||
    typeof n !== 'number' ||
    !Number.isFinite(w) ||
    !Number.isFinite(s) ||
    !Number.isFinite(e) ||
    !Number.isFinite(n) ||
    w < -180 ||
    e > 180 ||
    s < -90 ||
    n > 90 ||
    e <= w ||
    n <= s
  ) {
    throw new TypeError('Terrain height stamp rectangleDegrees is invalid.');
  }
  if (typeof raw.width !== 'number' || !Number.isInteger(raw.width) || raw.width < 2 || raw.width > 512) {
    throw new TypeError('Terrain height stamp width must be an integer in 2..512.');
  }
  if (typeof raw.height !== 'number' || !Number.isInteger(raw.height) || raw.height < 2 || raw.height > 512) {
    throw new TypeError('Terrain height stamp height must be an integer in 2..512.');
  }
  const expected = raw.width * raw.height;
  if (!(raw.values instanceof Float32Array) && !Array.isArray(raw.values)) {
    throw new TypeError('Terrain height stamp values must be a Float32Array or number array.');
  }
  if (raw.values.length !== expected) {
    throw new TypeError(`Terrain height stamp values length must equal width * height (${expected}).`);
  }
  const values = new Float32Array(expected);
  for (let i = 0; i < expected; i++) {
    const v = raw.values[i];
    if (typeof v !== 'number') {
      throw new TypeError('Terrain height stamp values must contain numbers.');
    }
    values[i] = v;
  }
  let weights: Float32Array<ArrayBuffer> | undefined;
  if (raw.weights !== undefined) {
    if (!(raw.weights instanceof Float32Array) && !Array.isArray(raw.weights)) {
      throw new TypeError('Terrain height stamp weights must be a Float32Array or number array.');
    }
    if (raw.weights.length !== expected) {
      throw new TypeError(`Terrain height stamp weights length must equal width * height (${expected}).`);
    }
    weights = new Float32Array(expected);
    for (let i = 0; i < expected; i++) {
      const wt = raw.weights[i];
      if (typeof wt !== 'number' || !Number.isFinite(wt)) {
        throw new TypeError('Terrain height stamp weights must be finite numbers.');
      }
      weights[i] = CesiumMath.clamp(wt, 0, 1);
    }
  }
  const mode: TerrainHeightStampMode =
    raw.mode === undefined
      ? 'replace'
      : raw.mode === 'replace' || raw.mode === 'add' || raw.mode === 'min'
        ? raw.mode
        : (() => {
            throw new TypeError("Terrain height stamp mode must be 'replace', 'add' or 'min'.");
          })();
  const editLevel =
    raw.editLevel === undefined
      ? 0
      : typeof raw.editLevel === 'number' &&
          Number.isInteger(raw.editLevel) &&
          raw.editLevel >= 0 &&
          raw.editLevel <= 24
        ? raw.editLevel
        : (() => {
            throw new TypeError('Terrain height stamp editLevel must be an integer in 0..24.');
          })();
  const order = raw.order === undefined ? fallbackOrder : _numRange(raw.order, -1e6, 1e6, 'order');
  const enabled = raw.enabled === undefined ? true : _bool(raw.enabled, 'enabled');
  return Object.freeze({
    id: raw.id.trim(),
    rectangleDegrees: Object.freeze([w, s, e, n] as const),
    width: raw.width,
    height: raw.height,
    values,
    ...(weights === undefined ? {} : { weights }),
    mode,
    editLevel,
    order,
    enabled,
  });
}

function _bool(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw new TypeError(`Terrain modifier ${name} must be a boolean.`);
  }
  return value;
}

function _pageResolution(value: unknown): 256 | 512 {
  if (value !== 256 && value !== 512) {
    throw new TypeError('Terrain modifications pageResolution must be 256 or 512.');
  }
  return value;
}

function _numRange(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new TypeError(`Terrain modifier ${name} must be a finite number in [${min}, ${max}].`);
  }
  return value;
}

function _rgb(value: unknown, name: string): readonly [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`Terrain modifier ${name} must be [r, g, b].`);
  }
  const r = _numRange(value[0], 0, 1, `${name}[0]`);
  const g = _numRange(value[1], 0, 1, `${name}[1]`);
  const b = _numRange(value[2], 0, 1, `${name}[2]`);
  return Object.freeze([r, g, b] as const);
}

function _nonNegRgb(value: unknown, name: string): readonly [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`Terrain modifier ${name} must be [r, g, b].`);
  }
  const r = _numRange(value[0], 0, 100, `${name}[0]`);
  const g = _numRange(value[1], 0, 100, `${name}[1]`);
  const b = _numRange(value[2], 0, 100, `${name}[2]`);
  return Object.freeze([r, g, b] as const);
}

function _rgba(value: unknown, name: string): readonly [number, number, number, number] {
  if (!Array.isArray(value) || value.length !== 4) {
    throw new TypeError(`Terrain modifier ${name} must be [r, g, b, a].`);
  }
  const r = _numRange(value[0], 0, 1, `${name}[0]`);
  const g = _numRange(value[1], 0, 1, `${name}[1]`);
  const b = _numRange(value[2], 0, 1, `${name}[2]`);
  const a = _numRange(value[3], 0, 1, `${name}[3]`);
  return Object.freeze([r, g, b, a] as const);
}
