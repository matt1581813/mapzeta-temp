/**
 * Locked CPU-side ABI for the `low3d` procedural low-cloud pipeline (Sprint 1).
 *
 * Single source of truth on the TypeScript side for `low3d_sprint1_contract.md`: texture/buffer
 * dimensions, the 384-byte `Low3DParams` uniform layout, the 48-byte `Low3DPlume` record, the
 * continuous regime mapping, toroidal clipmap placement, and Float64 reference implementations of the
 * deterministic hash, power-law radius sampling and multi-lobe plume profile used by unit tests.
 *
 * Pure math/packing module inside the Scene Worker render boundary (no DOM, no GPU handles).
 */

import type {
  UnifiedCloudLowRegime,
  UnifiedCloudSettings,
} from '../../../../../shared/volume/UnifiedClouds.js';

/** Linear altitude ceiling of every clipmap level (metres above the mapped sphere). */
export const LOW3D_MAX_ALT_M = 6000.0;
/** Field texture width/height (`rgba8unorm`, toroidal XY ring). */
export const LOW3D_FIELD_XY = 256;
/** Field texture depth: 4 levels stacked along Z (96 + 64 + 48 + 48 slices). */
export const LOW3D_FIELD_Z = 256;
/** Light/visibility cache width/height (`rgba16float`). */
export const LOW3D_LIGHT_XY = 128;
/** Light cache depth: 4 levels stacked along Z (48 + 32 + 24 + 24 slices). */
export const LOW3D_LIGHT_Z = 128;
/** 2D meteorology texture width/height (`rgba16float` 2D array, one layer per level). */
export const LOW3D_ENV_XY = 256;
/** Number of 2D meteorology layers (one per clipmap level). */
export const LOW3D_ENV_LAYERS = 4;
/** Number of nested clipmap levels. */
export const LOW3D_LEVEL_COUNT = 4;
/** Byte size of the WGSL `Low3DParams` uniform (24 x vec4). */
export const LOW3D_PARAMS_BYTES = 384;
/** Dynamic-offset stride of one bake uniform slot (multiple of the 256-byte WebGPU alignment). */
export const LOW3D_PARAMS_SLOT_STRIDE = 512;
/** Number of bake uniform slots; must exceed the worst-case bake dispatches encoded in one frame (19). */
export const LOW3D_BAKE_PARAM_SLOTS = 24;
/** Byte size of one WGSL `Low3DPlume` record (12 x 4 bytes). */
export const LOW3D_PLUME_BYTES = 48;
/** Plume tiles per level along X and Y (256 voxels / 8). */
export const LOW3D_PLUME_TILE_XY = 32;
/** Fixed plume capacity per tile. */
export const LOW3D_MAX_PLUMES_PER_TILE = 16;
/** Total plume tiles across all four levels. */
export const LOW3D_PLUME_TILE_COUNT = LOW3D_PLUME_TILE_XY * LOW3D_PLUME_TILE_XY * LOW3D_LEVEL_COUNT;
/** Byte size of `ucLow3dPlumeCounts` (`array<u32>`, one counter per tile). */
export const LOW3D_PLUME_COUNTS_BYTES = LOW3D_PLUME_TILE_COUNT * 4;
/** Byte size of `ucLow3dPlumes` (`array<Low3DPlume>`). */
export const LOW3D_PLUME_BUFFER_BYTES =
  LOW3D_PLUME_TILE_COUNT * LOW3D_MAX_PLUMES_PER_TILE * LOW3D_PLUME_BYTES;
/** Brick edge length in field voxels. */
export const LOW3D_BRICK_SZ = 8;
/** Bricks per axis across the whole 256^3 field texture. */
export const LOW3D_BRICK_DIM = LOW3D_FIELD_XY / LOW3D_BRICK_SZ;
/** Total bricks (`32 * 32 * 32`). */
export const LOW3D_BRICK_COUNT = LOW3D_BRICK_DIM * LOW3D_BRICK_DIM * LOW3D_BRICK_DIM;
/** Byte size of `ucLow3dBricks` (`array<vec2u>`, 64-bit sub-brick occupancy mask per brick). */
export const LOW3D_BRICK_BUFFER_BYTES = LOW3D_BRICK_COUNT * 8;
/** Byte size of `ucLow3dSkyAmb` (`Low3DSkyAmb`, 4 x vec4f). */
export const LOW3D_SKY_AMB_BYTES = 64;
/** Offset (metres) along the light direction where the baked far-field optical depth starts. */
export const LOW3D_LIGHT_NEAR_OFFSET_M = 140.0;
/** Default peak extinction (m^-1) at `densityScale = 1.16`. */
export const LOW3D_SIGMA_MAX = 0.028;
/** Extinction that maps to field G channel value 1.0 (m^-1). */
export const LOW3D_SIGMA_CAP_NORM = 0.04;
/** Re-anchor radius of the shared tangent frame (metres of observer gnomonic offset). */
export const LOW3D_REANCHOR_METRES = 28000.0;
/**
 * Quantum (metres) of every anchor re-centering step. It is an exact integer multiple of all level voxel
 * sizes (48, 160, 512, 1600 m), so accumulated anchor offsets map to integer world cells on every level.
 */
export const LOW3D_ANCHOR_STEP_METRES = 38400.0;
/** Default deterministic seed salt written into `bakeMeta.z`. */
export const LOW3D_DEFAULT_SEED_SALT = 0x4c4f5733;

/** `bakeMeta.w` flag bit: the active march integrates against a reconstructed scene depth buffer. */
export const LOW3D_FLAG_SCENE_DEPTH = 1;
/** `bakeMeta.w` flag bit: the low quality tier is active. */
export const LOW3D_FLAG_LOW_TIER = 2;

/**
 * Sampled-texture slot budget of the `low3d` march (out of the WebGPU default 16 per stage):
 * 6 in `@group(1)` plus 1 (aerial) or 2 (aerial + scene depth) in `@group(2)`.
 */
export const CLOUD_LOW3D_SLOT_BUDGET = {
  marchLow3dStandalone: { group1Textures: 6, group2Textures: 1, totalSampledTextures: 7 },
  marchLow3dScene: { group1Textures: 6, group2Textures: 2, totalSampledTextures: 8 },
} as const;

/** Static geometry of one clipmap level, shared by field, light, env and plume passes. */
export interface Low3DLevelSpec {
  readonly level: number;
  /** First field Z slice of this level inside the 256-slice stack. */
  readonly fieldZOff: number;
  /** Field Z slices of this level (linear `[0, LOW3D_MAX_ALT_M]`). */
  readonly fieldZCount: number;
  /** Horizontal field voxel edge (metres). */
  readonly voxelXY: number;
  /** Horizontal half extent (metres) = `128 * voxelXY`. */
  readonly halfSpanM: number;
  /** Signed-profile narrow band (metres) used by the R channel encoding. */
  readonly sdfBandM: number;
  /** First light Z slice of this level inside the 128-slice stack. */
  readonly lightZOff: number;
  /** Light Z slices of this level. */
  readonly lightZCount: number;
}

/** Locked level table (L0 near … L3 horizon). */
export const LOW3D_LEVELS: readonly Low3DLevelSpec[] = Object.freeze([
  Object.freeze({
    level: 0,
    fieldZOff: 0,
    fieldZCount: 96,
    voxelXY: 48.0,
    halfSpanM: 6144.0,
    sdfBandM: 256.0,
    lightZOff: 0,
    lightZCount: 48,
  }),
  Object.freeze({
    level: 1,
    fieldZOff: 96,
    fieldZCount: 64,
    voxelXY: 160.0,
    halfSpanM: 20480.0,
    sdfBandM: 512.0,
    lightZOff: 48,
    lightZCount: 32,
  }),
  Object.freeze({
    level: 2,
    fieldZOff: 160,
    fieldZCount: 48,
    voxelXY: 512.0,
    halfSpanM: 65536.0,
    sdfBandM: 1024.0,
    lightZOff: 80,
    lightZCount: 24,
  }),
  Object.freeze({
    level: 3,
    fieldZOff: 208,
    fieldZCount: 48,
    voxelXY: 1600.0,
    halfSpanM: 204800.0,
    sdfBandM: 2048.0,
    lightZOff: 104,
    lightZCount: 24,
  }),
]);

/** Debug visualization selector written into `optics.z`. */
export type Low3DDebugMode = 0 | 1 | 2;

/** Macro organization philosophy for `low3d`: strict boundary-layer physics vs cinematic sweeping cloud seas. */
export type Low3DRealismMode = 'physical' | 'cinematic';

/**
 * Independent macro cloud-shape generator baked into the 48 m toroidal 3D cache:
 * - `'plume'`: point-process Neyman-Scott multi-lobe thermal plumes (fair-weather & convective boundary layer)
 * - `'fluid'`: continuous 3D fluid atmospheric field (Tailfin + Gonchar synoptic frontal & maritime cloud banks)
 */
export type Low3DMacroModel = 'plume' | 'fluid';

/** Optional `low3d` debug and style controls. Changing `realismMode` or `macroModel` triggers a cache re-bake. */
export interface Low3DDebugOptions {
  /** `0` = full lit render (default), `1` = zero-noise silhouette, `2` = field slice. */
  readonly debugMode?: Low3DDebugMode;
  /**
   * Runtime detail strength in `[0, 1]` written into `optics.y`. When omitted it is derived from
   * `settings.detailErosion` (default settings map to 1.0).
   */
  readonly detailStrength?: number;
  /**
   * Macro distribution mode: `'physical'` (default, strict convective thermals with zero fake slab carpet)
   * or `'cinematic'` (sweeping visual-first connected cloud banks & lush cloud seas).
   */
  readonly realismMode?: Low3DRealismMode;
  /** Independent macro cloud generator (`'plume'` or `'fluid'`). Defaults to `'plume'`. */
  readonly macroModel?: Low3DMacroModel;
}

/** Continuous meteorological controls derived from the discrete WMO regime selector. */
export interface Low3DRegimeParams {
  /** Lifting condensation level (flat cloud base) in metres. */
  readonly lclBaseM: number;
  /** Boundary-layer depth `Zi - LCL` in metres (inversion lid above the cloud base). */
  readonly blDepthM: number;
  /** Lateral lid spreading `[0, 1]` (0 convective towers, 1 stratiform spreading). */
  readonly spread: number;
  /** Continuous overcast slab weight `[0, 1]`. */
  readonly slabWeight: number;
  /** Small-plume class weight (1.4 km grid). */
  readonly wSmall: number;
  /** Medium-plume class weight (3.2 km grid). */
  readonly wMed: number;
  /** Hero-plume class weight (7.0 km grid). */
  readonly wHero: number;
  /** Cloud-street roll modulation strength `[0, 1]`. */
  readonly streetStrength: number;
  /** Downwind tower lean in metres per metre of height. */
  readonly shearMPerM: number;
  /** Dry clear-sky corridor strength `[0, 1]`. */
  readonly dryStrength: number;
}

interface Low3DRegimePreset {
  readonly minDepthM: number;
  readonly maxDepthM: number;
  readonly spread: number;
  readonly slabWeight: number;
  readonly wSmall: number;
  readonly wMed: number;
  readonly wHero: number;
  readonly streetStrength: number;
  readonly shearMPerM: number;
  readonly dryBase: number;
}

const LOW3D_PHYSICAL_PRESETS: Readonly<Record<UnifiedCloudLowRegime, Low3DRegimePreset>> = Object.freeze({
  cumulusHumilis: {
    minDepthM: 280,
    maxDepthM: 520,
    spread: 0.16,
    slabWeight: 0,
    wSmall: 0.96,
    wMed: 0.36,
    wHero: 0,
    streetStrength: 0,
    shearMPerM: 0.03,
    dryBase: 0.72,
  },
  cumulusMediocris: {
    minDepthM: 880,
    maxDepthM: 1350,
    spread: 0.24,
    slabWeight: 0,
    wSmall: 0.88,
    wMed: 0.98,
    wHero: 0.32,
    streetStrength: 0,
    shearMPerM: 0.06,
    dryBase: 0.68,
  },
  cumulusCongestus: {
    minDepthM: 1950,
    maxDepthM: 3600,
    spread: 0.22,
    slabWeight: 0,
    wSmall: 0.74,
    wMed: 0.92,
    wHero: 0.94,
    streetStrength: 0,
    shearMPerM: 0.08,
    dryBase: 0.76,
  },
  stratocumulus: {
    minDepthM: 380,
    maxDepthM: 760,
    spread: 0.88,
    slabWeight: 0.82,
    wSmall: 0.65,
    wMed: 0.82,
    wHero: 0.06,
    streetStrength: 0,
    shearMPerM: 0.04,
    dryBase: 0.38,
  },
  cumulusRadiatus: {
    minDepthM: 600,
    maxDepthM: 1120,
    spread: 0.28,
    slabWeight: 0.1,
    wSmall: 0.86,
    wMed: 0.88,
    wHero: 0.16,
    streetStrength: 0.92,
    shearMPerM: 0.06,
    dryBase: 0.68,
  },
  stratusOvercast: {
    minDepthM: 500,
    maxDepthM: 1020,
    spread: 1.0,
    slabWeight: 1.0,
    wSmall: 0.45,
    wMed: 0.55,
    wHero: 0,
    streetStrength: 0,
    shearMPerM: 0.03,
    dryBase: 0,
  },
});

const LOW3D_CINEMATIC_PRESETS: Readonly<Record<UnifiedCloudLowRegime, Low3DRegimePreset>> = Object.freeze({
  cumulusHumilis: {
    minDepthM: 320,
    maxDepthM: 560,
    spread: 0.24,
    slabWeight: 0.42,
    wSmall: 0.92,
    wMed: 0.52,
    wHero: 0,
    streetStrength: 0,
    shearMPerM: 0.04,
    dryBase: 0.62,
  },
  cumulusMediocris: {
    minDepthM: 900,
    maxDepthM: 1420,
    spread: 0.36,
    slabWeight: 0.72,
    wSmall: 0.8,
    wMed: 0.96,
    wHero: 0.44,
    streetStrength: 0,
    shearMPerM: 0.06,
    dryBase: 0.58,
  },
  cumulusCongestus: {
    minDepthM: 2050,
    maxDepthM: 3600,
    spread: 0.3,
    slabWeight: 0.62,
    wSmall: 0.7,
    wMed: 0.92,
    wHero: 0.92,
    streetStrength: 0,
    shearMPerM: 0.08,
    dryBase: 0.64,
  },
  stratocumulus: {
    minDepthM: 400,
    maxDepthM: 800,
    spread: 0.88,
    slabWeight: 0.84,
    wSmall: 0.65,
    wMed: 0.82,
    wHero: 0.08,
    streetStrength: 0,
    shearMPerM: 0.04,
    dryBase: 0.34,
  },
  cumulusRadiatus: {
    minDepthM: 620,
    maxDepthM: 1120,
    spread: 0.38,
    slabWeight: 0.42,
    wSmall: 0.82,
    wMed: 0.84,
    wHero: 0.18,
    streetStrength: 0.88,
    shearMPerM: 0.06,
    dryBase: 0.6,
  },
  stratusOvercast: {
    minDepthM: 500,
    maxDepthM: 1020,
    spread: 1.0,
    slabWeight: 1.0,
    wSmall: 0.45,
    wMed: 0.55,
    wHero: 0,
    streetStrength: 0,
    shearMPerM: 0.03,
    dryBase: 0,
  },
});

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function finiteOr(v: number, fallback: number): number {
  return Number.isFinite(v) ? v : fallback;
}

/**
 * Map the discrete WMO low-cloud selector plus user altitude/coverage sliders onto the continuous
 * `low3d` controls (no per-regime shader branching).
 *
 * The user base altitude becomes the LCL; the user top altitude proposes the boundary-layer depth, which
 * is clamped into the physical range of the regime and kept below `LOW3D_MAX_ALT_M - 250 m`.
 */
export function resolveLow3DRegimeParams(
  settings: Pick<
    UnifiedCloudSettings,
    'lowCloudRegime' | 'coverage' | 'baseAltitudeMetres' | 'topAltitudeMetres'
  >,
  realismMode: Low3DRealismMode = 'physical'
): Low3DRegimeParams {
  const table = realismMode === 'cinematic' ? LOW3D_CINEMATIC_PRESETS : LOW3D_PHYSICAL_PRESETS;
  const preset = table[settings.lowCloudRegime] ?? table.cumulusMediocris;
  const coverage = clamp(finiteOr(settings.coverage, 0.5), 0, 1);
  const lclBaseM = clamp(finiteOr(settings.baseAltitudeMetres, 1150), 300, 3500);
  const requestedDepthM = finiteOr(settings.topAltitudeMetres, lclBaseM + 1800) - lclBaseM;
  const ceilingDepthM = Math.max(200, LOW3D_MAX_ALT_M - 250 - lclBaseM);
  const blDepthM = Math.min(clamp(requestedDepthM, preset.minDepthM, preset.maxDepthM), ceilingDepthM);
  const slabWeight =
    preset.slabWeight >= 0.99
      ? clamp((coverage - 0.2) / 0.65, 0.25, 1)
      : preset.slabWeight * clamp((coverage - 0.12) / 0.58, 0, 1);
  return Object.freeze({
    lclBaseM,
    blDepthM,
    spread: preset.spread,
    slabWeight,
    wSmall: preset.wSmall,
    wMed: preset.wMed,
    wHero: preset.wHero,
    streetStrength: preset.streetStrength,
    shearMPerM: preset.shearMPerM,
    dryStrength: clamp(preset.dryBase * (1.25 - coverage), 0, 1),
  });
}

/**
 * Compute the tight dynamic active cloud Z-window `[hWinLoM, hWinHiM]` inside `[0, LOW3D_MAX_ALT_M]`.
 *
 * Concentrating all Z slices of `ucLow3dFieldTex` and `ucLow3dLightTex` into the active cloud band
 * increases vertical voxel resolution by 2x-4.5x for shallow regimes (Humilis / Stratocumulus) at
 * zero extra VRAM or texture bandwidth.
 */
export function computeLow3DActiveAltitudeWindow(
  regime: Pick<Low3DRegimeParams, 'lclBaseM' | 'blDepthM'>
): readonly [number, number] {
  const lo = clamp(Math.floor((regime.lclBaseM - 300) / 32) * 32, 0, LOW3D_MAX_ALT_M - 1200);
  const rawHi = regime.lclBaseM + regime.blDepthM + 420;
  const hi = clamp(Math.ceil(Math.max(rawHi, lo + 1200) / 32) * 32, lo + 1200, LOW3D_MAX_ALT_M);
  return Object.freeze([lo, hi] as const);
}

/** Per-level snapped placement of the toroidal clipmap ring. */
export interface Low3DLevelPlacement {
  /** Snapped level center on the anchor gnomonic plane (metres). */
  readonly gxCenterM: number;
  readonly gyCenterM: number;
  /** Toroidal ring offset in voxels `[0, 255]`. */
  readonly wrapOffX: number;
  readonly wrapOffY: number;
  /** World-locked integer cell of the level center (anchor-step-accumulated, excludes wind advection). */
  readonly originCellX: number;
  readonly originCellY: number;
}

/** Toroidal ring offset `((centerCell % 256) + 256) % 256`. */
export function wrapLow3DRingOffset(centerCell: number): number {
  return ((centerCell % LOW3D_FIELD_XY) + LOW3D_FIELD_XY) % LOW3D_FIELD_XY;
}

/**
 * Snap a level center to the `8 * voxelXY` brick/plume-tile lattice of the anchor plane.
 *
 * @param level Clipmap level spec.
 * @param gxM Desired center X on the anchor gnomonic plane (metres, Float64).
 * @param gyM Desired center Y on the anchor gnomonic plane (metres, Float64).
 * @param anchorStepX Accumulated anchor re-centering steps along anchor East (units of `LOW3D_ANCHOR_STEP_METRES`).
 * @param anchorStepY Accumulated anchor re-centering steps along anchor North.
 */
export function computeLow3DLevelPlacement(
  level: Low3DLevelSpec,
  gxM: number,
  gyM: number,
  anchorStepX = 0,
  anchorStepY = 0
): Low3DLevelPlacement {
  const snapCells = LOW3D_BRICK_SZ;
  const centerCellX = Math.round(gxM / (snapCells * level.voxelXY)) * snapCells;
  const centerCellY = Math.round(gyM / (snapCells * level.voxelXY)) * snapCells;
  const stepCells = LOW3D_ANCHOR_STEP_METRES / level.voxelXY;
  return Object.freeze({
    gxCenterM: centerCellX * level.voxelXY,
    gyCenterM: centerCellY * level.voxelXY,
    wrapOffX: wrapLow3DRingOffset(centerCellX),
    wrapOffY: wrapLow3DRingOffset(centerCellY),
    originCellX: centerCellX + anchorStepX * stepCells,
    originCellY: centerCellY + anchorStepY * stepCells,
  });
}

type Vec3 = readonly [number, number, number];

/** Complete CPU input of one `Low3DParams` record. */
export interface Low3DParamsInput {
  readonly anchorEast: Vec3;
  readonly anchorNorth: Vec3;
  readonly anchorUp: Vec3;
  readonly planetRadiusM: number;
  readonly coverage: number;
  /** `camPos - anchorUp * planetRadiusM` in mapped metres (Float64-computed). */
  readonly camRelAnchor: Vec3;
  readonly obsHeightM: number;
  /** Exactly four level placements (march slots may carry advection-shifted centers). */
  readonly levels: readonly Low3DLevelPlacement[];
  readonly regime: Low3DRegimeParams;
  /** Unit wind direction on the anchor plane (East, North components). */
  readonly windDirX: number;
  readonly windDirY: number;
  readonly sigmaMax: number;
  readonly detailStrength: number;
  readonly debugMode: Low3DDebugMode;
  readonly primaryIsSun: boolean;
  readonly activeLevel: number;
  readonly stripeStartY: number;
  readonly stripeCountY: number;
  readonly fullRebuild: boolean;
  readonly seedSalt: number;
  readonly flags: number;
  /** Airmass shift (metres on the anchor plane) added to `(gx, gy)` to form `amPos`. */
  readonly airmassShiftX: number;
  readonly airmassShiftY: number;
  readonly elapsedSec: number;
  /** Optional realism mode packed into `reserved.x` (`0` physical, `1` cinematic). */
  readonly realismMode?: Low3DRealismMode;
  /** Optional macro generator packed into `reserved.y` (`0` plume, `1` fluid). */
  readonly macroModel?: Low3DMacroModel;
  /** Optional dynamic active altitude window `[hWinLoM, hWinHiM]` packed into `reserved.zw`. */
  readonly hWinLoM?: number;
  readonly hWinHiM?: number;
}

/** Typed views over one CPU staging buffer holding `Low3DParams` records. */
export interface Low3DParamsViews {
  readonly bytes: ArrayBuffer;
  readonly f32: Float32Array;
  readonly i32: Int32Array;
  readonly u32: Uint32Array;
}

/** Allocate staging views for `slotCount` records spaced `strideBytes` apart. */
export function createLow3DParamsViews(slotCount = 1, strideBytes = LOW3D_PARAMS_BYTES): Low3DParamsViews {
  if (!Number.isInteger(slotCount) || slotCount < 1) {
    throw new RangeError('slotCount must be a positive integer.');
  }
  if (strideBytes < LOW3D_PARAMS_BYTES || strideBytes % 4 !== 0) {
    throw new RangeError('strideBytes must be a 4-byte multiple >= LOW3D_PARAMS_BYTES.');
  }
  const bytes = new ArrayBuffer(slotCount * strideBytes);
  return { bytes, f32: new Float32Array(bytes), i32: new Int32Array(bytes), u32: new Uint32Array(bytes) };
}

/**
 * Write one `Low3DParams` record (WGSL layout, 96 words) at `byteOffset`.
 *
 * Word map: 0 anchorEast | 4 anchorNorth | 8 anchorUp | 12 camRelAnchor | 16..31 levelGeom[4]
 * (halfSpanM, voxelXY, sdfBandM, invFieldZCount) | 32..47 levelCenter[4] (gxCenterM, gyCenterM, wrapOffX,
 * wrapOffY as f32) | 48..63 levelCell[4] (i32 originCellX, originCellY, fieldZOff, fieldZCount) | 64 meteoA |
 * 68 meteoB | 72 windShear | 76 optics | 80 bakeCtrl (u32) | 84 bakeMeta (u32) | 88 airmassShift | 92 reserved.
 */
export function packLow3DParams(views: Low3DParamsViews, byteOffset: number, input: Low3DParamsInput): void {
  if (byteOffset % 4 !== 0 || byteOffset + LOW3D_PARAMS_BYTES > views.bytes.byteLength) {
    throw new RangeError('byteOffset is misaligned or overflows the staging buffer.');
  }
  if (input.levels.length !== LOW3D_LEVEL_COUNT) {
    throw new RangeError('Low3DParams requires exactly four level placements.');
  }
  if (
    !Number.isInteger(input.activeLevel) ||
    input.activeLevel < 0 ||
    input.activeLevel >= LOW3D_LEVEL_COUNT
  ) {
    throw new RangeError('activeLevel must be an integer in [0, 3].');
  }
  const { f32, i32, u32 } = views;
  const o = byteOffset / 4;
  const r = input.regime;
  const active = LOW3D_LEVELS[input.activeLevel]!;

  // Direct indexed writes keep the per-frame packing path allocation-free.
  put4(f32, o + 0, input.anchorEast[0], input.anchorEast[1], input.anchorEast[2], input.planetRadiusM);
  put4(f32, o + 4, input.anchorNorth[0], input.anchorNorth[1], input.anchorNorth[2], LOW3D_MAX_ALT_M);
  put4(f32, o + 8, input.anchorUp[0], input.anchorUp[1], input.anchorUp[2], clamp(input.coverage, 0, 1));
  put4(f32, o + 12, input.camRelAnchor[0], input.camRelAnchor[1], input.camRelAnchor[2], input.obsHeightM);
  for (let l = 0; l < LOW3D_LEVEL_COUNT; l++) {
    const spec = LOW3D_LEVELS[l]!;
    const place = input.levels[l]!;
    put4(f32, o + 16 + l * 4, spec.halfSpanM, spec.voxelXY, spec.sdfBandM, 1.0 / spec.fieldZCount);
    put4(f32, o + 32 + l * 4, place.gxCenterM, place.gyCenterM, place.wrapOffX, place.wrapOffY);
    put4(i32, o + 48 + l * 4, place.originCellX, place.originCellY, spec.fieldZOff, spec.fieldZCount);
  }
  put4(f32, o + 64, r.lclBaseM, r.blDepthM, r.spread, r.slabWeight);
  put4(f32, o + 68, r.wSmall, r.wMed, r.wHero, r.streetStrength);
  put4(f32, o + 72, input.windDirX, input.windDirY, r.shearMPerM, r.dryStrength);
  put4(
    f32,
    o + 76,
    input.sigmaMax,
    clamp(input.detailStrength, 0, 1),
    input.debugMode,
    input.primaryIsSun ? 1 : 0
  );
  put4(u32, o + 80, input.activeLevel, input.stripeStartY, input.stripeCountY, active.lightZOff);
  put4(u32, o + 84, active.lightZCount, input.fullRebuild ? 1 : 0, input.seedSalt >>> 0, input.flags >>> 0);
  put4(f32, o + 88, input.airmassShiftX, input.airmassShiftY, input.elapsedSec, LOW3D_LIGHT_NEAR_OFFSET_M);
  const macroId = input.macroModel === 'fluid' ? 1.0 : 0.0;
  const hasWin =
    typeof input.hWinLoM === 'number' &&
    typeof input.hWinHiM === 'number' &&
    Number.isFinite(input.hWinLoM) &&
    Number.isFinite(input.hWinHiM) &&
    input.hWinHiM > input.hWinLoM + 100;
  put4(
    f32,
    o + 92,
    input.realismMode === 'cinematic' ? 1.0 : 0.0,
    macroId,
    hasWin ? input.hWinLoM! : 1.0,
    hasWin ? input.hWinHiM! : 1.0
  );
}

function put4(
  dst: Float32Array | Int32Array | Uint32Array,
  o: number,
  a: number,
  b: number,
  c: number,
  d: number
): void {
  dst[o] = a;
  dst[o + 1] = b;
  dst[o + 2] = c;
  dst[o + 3] = d;
}

/**
 * Bit-exact mirror of WGSL `lcHashU32` (lowbias32 avalanche):
 * `a = (v ^ (v >> 16)) * 0x7feb352d; b = (a ^ (a >> 15)) * 0x846ca68b; return b ^ (b >> 16);`.
 */
export function lcHashU32(v: number): number {
  let x = v >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d) >>> 0;
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

/** Bit-exact mirror of WGSL `lcSeed(cid, salt) = H(H(bitcast(cid.x) ^ salt) + bitcast(cid.y) * 0x9e3779b9)`. */
export function lcSeed(cellX: number, cellY: number, salt: number): number {
  const inner = lcHashU32(((cellX | 0) ^ salt) >>> 0);
  return lcHashU32((inner + Math.imul(cellY | 0, 0x9e3779b9)) >>> 0);
}

const INV_U24 = 1.0 / 16777216.0;

/**
 * Bit-exact mirror of WGSL `lcHash4u(seed, idx)`: lanes `H(s + k) >> 8` for `s = seed + idx * 0x9e3779b9`,
 * `k = 0..3`, scaled to `[0, 1)` with 24-bit resolution.
 */
export function lcHash4u(seed: number, index: number): [number, number, number, number] {
  const s = ((seed >>> 0) + Math.imul(index >>> 0, 0x9e3779b9)) >>> 0;
  return [
    (lcHashU32(s) >>> 8) * INV_U24,
    (lcHashU32((s + 1) >>> 0) >>> 8) * INV_U24,
    (lcHashU32((s + 2) >>> 0) >>> 8) * INV_U24,
    (lcHashU32((s + 3) >>> 0) >>> 8) * INV_U24,
  ];
}

/** Bit-exact mirror of WGSL `lcHashCell4(cid, salt) = lcHash4u(lcSeed(cid, salt), 0)`. */
export function lcHashCell4(cellX: number, cellY: number, salt: number): [number, number, number, number] {
  return lcHash4u(lcSeed(cellX, cellY, salt), 0);
}

/**
 * Inverse-CDF power-law radius sample `P(R) ∝ R^-alpha` on `[rMin, rMax]` (observed cumulus size spectra
 * use `alpha ≈ 1.7..2.2`).
 */
export function lcPowerLawRadius(u: number, rMin: number, rMax: number, alpha: number): number {
  if (!(rMin > 0) || !(rMax >= rMin)) {
    throw new RangeError('Power-law radius requires 0 < rMin <= rMax.');
  }
  const t = clamp(u, 0, 1);
  if (Math.abs(alpha - 1) < 1e-9) {
    return rMin * Math.pow(rMax / rMin, t);
  }
  const e = 1 - alpha;
  return Math.pow(Math.pow(rMin, e) + (Math.pow(rMax, e) - Math.pow(rMin, e)) * t, 1 / e);
}

/** Float64 reference plume (anchor-plane metres) mirroring the WGSL `Low3DPlume` semantics. */
export interface Low3DReferencePlume {
  readonly centerX: number;
  readonly centerY: number;
  readonly lclM: number;
  readonly radiusM: number;
  readonly heightM: number;
  readonly lidAltM: number;
  readonly shearX: number;
  readonly shearY: number;
  readonly seed: number;
  /** Convective type `[0, 1]` (0 humilis … 1 congestus). */
  readonly typeCls: number;
  readonly spread: number;
  readonly ragged: boolean;
  readonly hero: boolean;
  readonly extScale: number;
  readonly billowBias: number;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function sdEllipsoid(px: number, py: number, pz: number, rh: number, rv: number): number {
  const k0 = Math.hypot(px / rh, py / rh, pz / rv);
  const k1 = Math.hypot(px / (rh * rh), py / (rh * rh), pz / (rv * rv));
  return (k0 * (k0 - 1)) / Math.max(k1, 1e-9);
}

function smin(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - 0.25 * h * h * k;
}

/** Lobe count of the vertical bubble chain (`clamp(round(H / 0.8R), 1, 5)`). */
export function low3dPlumeLobeCount(plume: Pick<Low3DReferencePlume, 'heightM' | 'radiusM'>): number {
  return clamp(Math.round(plume.heightM / (0.8 * plume.radiusM)), 1, 5);
}

/**
 * Signed geometric profile `d_m` (metres, positive inside) of a multi-lobe plume: a vertical chain of oblate
 * ellipsoid lobes (flattened flared base lobe, near-constant body, rounded crown; never a linear taper) plus
 * crown satellite turrets, smooth-union blended, sheared downwind, squashed and spread under the inversion
 * lid, and cut by the exact flat LCL plane `min(d, h - lcl)`.
 */
export function evaluateLow3DPlumeProfileM(
  plume: Low3DReferencePlume,
  x: number,
  y: number,
  z: number
): number {
  const z0 = plume.lclM;
  const radius = plume.radiusM;
  const height = plume.heightM;
  const tCls = clamp(plume.typeCls, 0, 1);
  const lobes = low3dPlumeLobeCount(plume);
  const vFlat = 0.6 + 0.32 * tCls;
  // Lobe centers run from just above the LCL to `H - rV(top)` with vertical radii >= 0.75 * spacing, so
  // consecutive lobes always overlap broadly (one connected body with soft waists, never a stacked snowman).
  const topRV = radius * (0.84 - 0.24 * tCls) * vFlat;
  const zFirst = lobes === 1 ? z0 + 0.25 * height : z0 + 0.15 * radius * vFlat;
  const zLast = Math.max(zFirst, z0 + height - topRV);
  const spacing = lobes > 1 ? (zLast - zFirst) / (lobes - 1) : 0;
  let d = 1e9;
  for (let i = 0; i < lobes; i++) {
    const hs = lcHash4u(plume.seed, i);
    const t = lobes > 1 ? i / (lobes - 1) : 0;
    const prof = 1 - (1 - (0.84 - 0.24 * tCls)) * smoothstep(0.35, 1.0, t);
    let rH = radius * prof * (0.88 + 0.24 * hs[0]);
    // A single-lobe (humilis) plume is one dome whose equator sits at 0.25 H (flared shoulder above the flat
    // LCL cut) and whose crown reaches exactly `H`.
    let rV =
      lobes === 1 ? z0 + height - zFirst : Math.max(rH * vFlat * (i === 0 ? 0.5 : 1.0), 0.75 * spacing);
    let zc = zFirst + spacing * i;
    const over = Math.max(0, zc + rV - plume.lidAltM);
    const squash = clamp(over / Math.max(rV, 1), 0, 0.7);
    rV *= 1 - squash;
    rH *= 1 + squash * (0.8 + 1.6 * plume.spread);
    zc = Math.min(zc, plume.lidAltM - 0.8 * rV);
    const wobX = (hs[1] - 0.5) * 0.6 * radius * t;
    const wobY = (hs[2] - 0.5) * 0.6 * radius * t;
    const cx = plume.centerX + plume.shearX * (zc - z0) + wobX;
    const cy = plume.centerY + plume.shearY * (zc - z0) + wobY;
    d = smin(d, sdEllipsoid(x - cx, y - cy, z - zc, rH, rV), 0.35 * rH);
  }
  const satellites = tCls > 0.3 && height > 1.4 * radius ? (tCls > 0.6 ? 3 : 2) : 0;
  for (let j = 0; j < satellites; j++) {
    const hs = lcHash4u((plume.seed ^ 0x9e3779b9) >>> 0, j);
    const t = 0.55 + 0.37 * hs[0];
    const ang = 2 * Math.PI * (hs[1] + j / satellites);
    const rS = radius * (0.38 + 0.22 * hs[2]) * (1 - 0.28 * t);
    const zc = Math.min(z0 + height * t, plume.lidAltM - 0.7 * rS);
    const off = radius * (0.45 + 0.35 * hs[3]) * (1 - 0.3 * t);
    const cx = plume.centerX + plume.shearX * (zc - z0) + Math.cos(ang) * off;
    const cy = plume.centerY + plume.shearY * (zc - z0) + Math.sin(ang) * off;
    d = smin(d, sdEllipsoid(x - cx, y - cy, z - zc, rS, 0.85 * rS), 0.25 * rS);
  }
  return Math.min(-d, z - z0);
}

/**
 * Build a deterministic representative plume for verification (anchor-plane origin).
 *
 * @param seed Per-plume hash seed.
 * @param typeCls Convective type `[0, 1]`.
 * @param regime Continuous regime controls (LCL, boundary-layer depth, spread, shear).
 * @param radiusM Plume radius `R` in metres.
 */
export function buildLow3DReferencePlume(
  seed: number,
  typeCls: number,
  regime: Low3DRegimeParams,
  radiusM: number
): Low3DReferencePlume {
  const hs = lcHash4u(seed, 0x51);
  const aspect = 0.35 + clamp(typeCls, 0, 1) * (0.75 + 0.5 * hs[0]);
  const lidAltM = regime.lclBaseM + regime.blDepthM;
  const heightM = Math.max(0.35 * radiusM, Math.min(regime.blDepthM, aspect * 2 * radiusM));
  return Object.freeze({
    centerX: 0,
    centerY: 0,
    lclM: regime.lclBaseM,
    radiusM,
    heightM,
    lidAltM,
    shearX: regime.shearMPerM,
    shearY: 0,
    seed: seed >>> 0,
    typeCls: clamp(typeCls, 0, 1),
    spread: regime.spread,
    ragged: false,
    hero: typeCls > 0.8,
    extScale: 1,
    billowBias: 0.5 + 0.5 * clamp(typeCls, 0, 1),
  });
}

/** Horizontal cross-section area (m^2) of the inside set `d_m > 0` at altitude `z` (grid quadrature). */
export function measureLow3DCrossSectionAreaM2(plume: Low3DReferencePlume, z: number, gridN = 96): number {
  const reach =
    plume.radiusM * 2.6 + Math.abs(plume.shearX) * plume.heightM + Math.abs(plume.shearY) * plume.heightM;
  const step = (2 * reach) / gridN;
  let inside = 0;
  for (let j = 0; j < gridN; j++) {
    const y = plume.centerY - reach + (j + 0.5) * step;
    for (let i = 0; i < gridN; i++) {
      const x = plume.centerX - reach + (i + 0.5) * step;
      if (evaluateLow3DPlumeProfileM(plume, x, y, z) > 0) {
        inside++;
      }
    }
  }
  return inside * step * step;
}

/** Number of disjoint inside intervals along the vertical column `(x, y)` (>= 2 proves an overhang). */
export function countLow3DVerticalInsideIntervals(
  plume: Low3DReferencePlume,
  x: number,
  y: number,
  dzM = 10
): number {
  let intervals = 0;
  let wasInside = false;
  const zEnd = plume.lidAltM + plume.radiusM;
  for (let z = plume.lclM - dzM; z <= zEnd; z += dzM) {
    const isInside = evaluateLow3DPlumeProfileM(plume, x, y, z) > 0;
    if (isInside && !wasInside) {
      intervals++;
    }
    wasInside = isInside;
  }
  return intervals;
}

/**
 * Write one `Low3DPlume` record (48 bytes) at element `index`:
 * `baseRadius` (cx, cy, lclM, R) | `heightLidShear` (H, lidAltM, shearX, shearY) | `seed` u32 |
 * `metaPack` u32 (bits 0..7 typeCls*255, 8..15 spread*255, 16 ragged, 17 hero) | `extScale` f32 | `billowBias` f32.
 */
export function packLow3DPlume(
  views: Pick<Low3DParamsViews, 'f32' | 'u32'>,
  index: number,
  plume: Low3DReferencePlume
): void {
  const o = (index * LOW3D_PLUME_BYTES) / 4;
  put4(views.f32, o, plume.centerX, plume.centerY, plume.lclM, plume.radiusM);
  put4(views.f32, o + 4, plume.heightM, plume.lidAltM, plume.shearX, plume.shearY);
  const typeQ = Math.round(clamp(plume.typeCls, 0, 1) * 255);
  const spreadQ = Math.round(clamp(plume.spread, 0, 1) * 255);
  views.u32[o + 8] = plume.seed >>> 0;
  views.u32[o + 9] =
    (typeQ | (spreadQ << 8) | (plume.ragged ? 1 << 16 : 0) | (plume.hero ? 1 << 17 : 0)) >>> 0;
  views.f32[o + 10] = clamp(plume.extScale, 0.35, 1.25);
  views.f32[o + 11] = clamp(plume.billowBias, 0, 1);
}

/** Encode a signed profile (metres, positive inside) into the field R channel `[0, 1]`. */
export function encodeLow3DSignedProfile(dM: number, sdfBandM: number): number {
  return clamp(0.5 + dM / (2 * sdfBandM), 0, 1);
}

/** Decode the field R channel back into a signed profile (metres). */
export function decodeLow3DSignedProfile(encoded: number, sdfBandM: number): number {
  return (encoded - 0.5) * 2 * sdfBandM;
}
