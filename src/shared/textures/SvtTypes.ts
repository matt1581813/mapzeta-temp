/**
 * Shared Streaming Virtual Texture (SVT) constants, descriptors, and diagnostic contracts.
 * Zero WebGPU type dependency so main / render / resource entries can import safely.
 */

export const SVT_TILE_LOGIC = 128;
export const SVT_TILE_BORDER = 4;
export const SVT_TILE_PHYS = SVT_TILE_LOGIC + SVT_TILE_BORDER * 2; // 136px = 34 BC/ASTC 4x4 blocks
export const SVT_SLOTS_PER_ROW = 24;
export const SVT_MAX_SLOTS = SVT_SLOTS_PER_ROW * SVT_SLOTS_PER_ROW; // 576 slots max
export const SVT_ATLAS_DIM = SVT_SLOTS_PER_ROW * SVT_TILE_PHYS; // 3264px max ceiling
export const SVT_TAIL_DIM = 512;
export const SVT_TAIL_MIPS = 8; // 512 -> 4px
export const SVT_MAX_MATERIALS = 16;
export const SVT_UNIFORM_SLOTS = 256;
export const SVT_FB_STRIDE = 1392; // 1024 (4K) + 256 (2K) + 64 (1K) + 32 (vis32 bitset) + 16 (texel histogram)
export const SVT_INVALID_PT_ENTRY = 0x00ff0000;

export const SVT_POOL_SIDE_TIERS = [0, 8, 12, 16, 24] as const;
export const SVT_SHRINK_HYSTERESIS_MS = 3500;
export const SVT_SHRINK_HEADROOM_RATIO = 0.72;

export const SVT_TILE_BC_CHANNEL_BYTES = 34 * 34 * 16; // 18,496 B (136x136 BC7/BC5/ASTC4x4)
export const SVT_TILE_BC_PACKET_BYTES = SVT_TILE_BC_CHANNEL_BYTES * 3; // 55,488 B (Albedo+ARM+Normal)

/** Native GPU texture format family backing the SVT physical page pool & 512px tail array. */
export type SvtPoolFormat = 'bc7-bc5' | 'astc' | 'etc2' | 'rgba8';

/** Source tile compression codec feeding the SVT page pool. */
export type SvtTileCodec = 'dds' | 'dds-zstd' | 'ktx2-raw' | 'ktx2-basisu' | 'image';

export interface SvtCompressionCaps {
  readonly bc: boolean;
  readonly astc: boolean;
  readonly etc2: boolean;
}

export interface SvtControlOptions {
  readonly heatmapOverlay?: boolean;
  readonly paused?: boolean;
  readonly clearPool?: boolean;
}

export interface SvtMaterialPageTableSnapshot {
  readonly name: string;
  readonly slot: number;
  readonly tiles4k: number;
  readonly tiles2k: number;
  readonly tiles1k: number;
  readonly gpuVisible: boolean;
  readonly gpuDemandedDimension: number;
  readonly gpuRequiredTexels: number;
  /** Compact 1024-char string encoding 32x32 virtual page state (bits 0..1=tier, bit 2=visible). */
  readonly grid32: string;
}

export interface SvtDiagnostics {
  readonly heatmapOverlay: boolean;
  readonly paused: boolean;
  readonly poolFormat: SvtPoolFormat;
  readonly tileCodec: SvtTileCodec;
  readonly poolSlotsUsed: number;
  readonly poolSlotsAllocated: number;
  readonly poolSlotsMax: number;
  readonly poolAtlasDim: number;
  readonly tailLayers: number;
  readonly hotLockedSlots: number;
  readonly vtMipBias: number;
  readonly tiles4k: number;
  readonly tiles2k: number;
  readonly tiles1k: number;
  readonly tileRequests: number;
  readonly tileUploads: number;
  readonly tileEvictions: number;
  readonly poolGrowCount: number;
  readonly poolShrinkCount: number;
  readonly poolBytes: number;
  readonly tailBytes: number;
  readonly totalGpuBytes: number;
  readonly materials: readonly SvtMaterialPageTableSnapshot[];
}

/** Pick the smallest physical page pool side tier whose capacity fits `neededSlots`. */
export function pickSvtPoolSideForSlots(neededSlots: number): number {
  if (neededSlots <= 0) {
    return 0;
  }
  for (const side of SVT_POOL_SIDE_TIERS) {
    if (side * side >= neededSlots) {
      return side;
    }
  }
  return SVT_SLOTS_PER_ROW;
}

/** Pick the smallest physical page pool side tier that keeps shrink headroom for `activeDemand`. */
export function pickSvtShrinkTargetSide(activeDemand: number): number {
  if (activeDemand <= 0) {
    return 0;
  }
  for (const side of SVT_POOL_SIDE_TIERS) {
    if (side > 0 && activeDemand <= Math.floor(side * side * SVT_SHRINK_HEADROOM_RATIO)) {
      return side;
    }
  }
  return SVT_SLOTS_PER_ROW;
}

/** Select the optimal SVT physical pool format given source tile codec and GPU compression capabilities. */
export function selectSvtPoolFormatForDevice(
  tileCodec: SvtTileCodec,
  caps: SvtCompressionCaps
): SvtPoolFormat {
  if (tileCodec === 'image') {
    return 'rgba8';
  }
  if (tileCodec === 'dds' || tileCodec === 'dds-zstd') {
    return caps.bc ? 'bc7-bc5' : 'rgba8';
  }
  // KTX2 Raw or KTX2 BasisU adapts automatically to the device's native block compression family.
  if (caps.bc) {
    return 'bc7-bc5';
  }
  if (caps.astc) {
    return 'astc';
  }
  if (caps.etc2) {
    return 'etc2';
  }
  return 'rgba8';
}

/**
 * Resolve an SVT tile URL template with `{mip}`, `{x}`, `{y}`, and optional `{role}` (`diff`/`arm`/`nor`).
 * Also handles percent-encoded braces (`%7B...%7D`) produced when templates pass through `new URL(...)`.
 */
export function resolveSvtTileUrl(
  template: string,
  mip: number,
  tx: number,
  ty: number,
  role?: 'diff' | 'arm' | 'nor'
): string {
  let out = template
    .replace(/\{mip\}|%7[bB]mip%7[dD]/g, String(mip))
    .replace(/\{x\}|%7[bB]x%7[dD]/g, String(tx))
    .replace(/\{y\}|%7[bB]y%7[dD]/g, String(ty));
  if (role !== undefined) {
    out = out.replace(/\{role\}|%7[bB]role%7[dD]/g, role);
  }
  return out;
}

/** Validate `SvtControlOptions` at main/worker protocol boundaries. */
export function readSvtControlOptions(value: unknown): SvtControlOptions {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('SVT control options must be an object.');
  }
  const raw = value as Record<string, unknown>;
  if (raw.heatmapOverlay !== undefined && typeof raw.heatmapOverlay !== 'boolean') {
    throw new TypeError('svt.heatmapOverlay must be boolean.');
  }
  if (raw.paused !== undefined && typeof raw.paused !== 'boolean') {
    throw new TypeError('svt.paused must be boolean.');
  }
  if (raw.clearPool !== undefined && typeof raw.clearPool !== 'boolean') {
    throw new TypeError('svt.clearPool must be boolean.');
  }
  return Object.freeze({
    ...(raw.heatmapOverlay === undefined ? {} : { heatmapOverlay: raw.heatmapOverlay }),
    ...(raw.paused === undefined ? {} : { paused: raw.paused }),
    ...(raw.clearPool === undefined ? {} : { clearPool: raw.clearPool }),
  });
}
