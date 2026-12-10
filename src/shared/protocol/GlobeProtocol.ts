import { captureResourceFields } from '../data/ResourceRequest.js';
import { readTerrainRgbConfiguration } from '../terrain/TerrainRgb.js';
import type { TerrainRgbConfiguration } from '../terrain/TerrainRgb.js';
import { readEllipsoidRadii } from '../data/EllipsoidTile.js';

export interface GlobeOptions {
  readonly show?: boolean;
  readonly baseColor?: readonly [number, number, number, number];
  readonly radii?: readonly [number, number, number];
  /** Original default false. True applies physical solar/lunar Lambert lighting after ordered imagery composition. */
  readonly enableLighting?: boolean;
  /** Original screen-space error target in CSS pixels, default 2. */
  readonly maximumScreenSpaceError?: number;
  /** Original soft cache target, default 100; current visible/loading demand takes precedence. */
  readonly tileCacheSize?: number;
  /**
   * Default 0, which keeps the exact proof: only a fully opaque (alpha 1) imagery cover hides the layers beneath it.
   * A value in (0,1) also skips lower layers on a terrain tile once the remaining light through upper covers falls to or below it.
   * Only covers whose tile image is proven alpha 255 everywhere and spans the whole tile count; each contributes its layer alpha.
   * Approximate: skipped layers could have shifted each blended color channel by at most this fraction. 1/510 is half an 8-bit step.
   */
  readonly imageryTransmittanceCutoff?: number;
}
export interface GlobeConfiguration {
  readonly terrain?: TerrainRgbConfiguration;
  readonly show: boolean;
  readonly enableLighting: boolean;
  readonly baseColor: readonly [number, number, number, number];
  readonly radii: readonly [number, number, number];
  readonly maximumScreenSpaceError: number;
  readonly tileCacheSize: number;
  readonly imageryTransmittanceCutoff: number;
}
export interface GlobePatch {
  readonly show?: boolean;
  readonly enableLighting?: boolean;
  readonly baseColor?: readonly [number, number, number, number];
  readonly maximumScreenSpaceError?: number;
  readonly tileCacheSize?: number;
  readonly imageryTransmittanceCutoff?: number;
}
/** Explicit low-rate state from real selection and publication; tiles counts resident GPU publications. */
export interface GlobeSnapshot extends GlobeConfiguration {
  readonly activeLighting: boolean;
  readonly tiles: number;
  readonly renderedTiles: number;
  readonly maximumRenderedLevel: number;
  readonly loadingTiles: number;
  readonly queuedTiles: number;
  readonly tilesLoaded: boolean;
  readonly cancelledLoads: number;
  readonly releasedTiles: number;
}
const optionFields = new Set([
  'show',
  'enableLighting',
  'baseColor',
  'radii',
  'maximumScreenSpaceError',
  'tileCacheSize',
  'imageryTransmittanceCutoff',
]);
const configurationFields = new Set([...optionFields, 'terrain']);
const patchFields = new Set([
  'show',
  'enableLighting',
  'baseColor',
  'maximumScreenSpaceError',
  'tileCacheSize',
  'imageryTransmittanceCutoff',
]);
const countFields = [
  'tiles',
  'renderedTiles',
  'maximumRenderedLevel',
  'loadingTiles',
  'queuedTiles',
  'cancelledLoads',
  'releasedTiles',
] as const;
const snapshotFields = new Set([...configurationFields, ...countFields, 'tilesLoaded', 'activeLighting']);

/**
 * @param value New ellipsoid surface configuration.
 * @returns Captured visibility/color/radii.
 * @throws TypeError for invalid or unsupported fields.
 */
export function readGlobeConfiguration(value: unknown): GlobeConfiguration {
  const raw = captureResourceFields(value, configurationFields, 'globe');
  return {
    ..._readSettings(raw),
    ...(raw.terrain === undefined ? {} : { terrain: readTerrainRgbConfiguration(raw.terrain) }),
  };
}
/** Capture public globe display settings separately from the independently created terrain provider.
 * Modification: Codex, 2026-11-10; the source is loaded through ViewerOptions.terrain rather than an inline globe option.
 * @param value External visibility, lighting, color, radii, LOD and cache settings.
 * @returns Admitted settings; no terrain descriptor is accepted at this public boundary.
 * @throws TypeError for unsupported fields or invalid settings.
 */
export function readGlobeOptions(value: unknown): Omit<GlobeConfiguration, 'terrain'> {
  return _readSettings(captureResourceFields(value, optionFields, 'globe options'));
}
/**
 * @private Normalize public or wire settings once after its own field-capture boundary; source validation belongs to its separate reader.
 */
function _readSettings(raw: Readonly<Record<string, unknown>>): Omit<GlobeConfiguration, 'terrain'> {
  return {
    show: _show(raw.show ?? true),
    enableLighting: _lighting(raw.enableLighting === undefined ? false : raw.enableLighting),
    baseColor: _color(raw.baseColor ?? [0, 0, 0.5, 1]),
    radii: readEllipsoidRadii(raw.radii),
    maximumScreenSpaceError: _sse(raw.maximumScreenSpaceError ?? 2),
    tileCacheSize: _count(raw.tileCacheSize ?? 100),
    imageryTransmittanceCutoff: _cutoff(raw.imageryTransmittanceCutoff ?? 0),
  };
}
/**
 * @param value Explicit visibility/color update; geometry radii remain the creation identity.
 * @returns Supplied prepared fields only.
 * @throws TypeError for empty/invalid patches.
 */
export function readGlobePatch(value: unknown): GlobePatch {
  const raw = captureResourceFields(value, patchFields, 'globe patch');
  const result: {
    show?: boolean;
    enableLighting?: boolean;
    baseColor?: readonly [number, number, number, number];
    maximumScreenSpaceError?: number;
    tileCacheSize?: number;
    imageryTransmittanceCutoff?: number;
  } = {};
  if (raw.show !== undefined) {
    result.show = _show(raw.show);
  }
  if (raw.enableLighting !== undefined) {
    result.enableLighting = _lighting(raw.enableLighting);
  }
  if (raw.baseColor !== undefined) {
    result.baseColor = _color(raw.baseColor);
  }
  if (raw.maximumScreenSpaceError !== undefined) {
    result.maximumScreenSpaceError = _sse(raw.maximumScreenSpaceError);
  }
  if (raw.tileCacheSize !== undefined) {
    result.tileCacheSize = _count(raw.tileCacheSize);
  }
  if (raw.imageryTransmittanceCutoff !== undefined) {
    result.imageryTransmittanceCutoff = _cutoff(raw.imageryTransmittanceCutoff);
  }
  if (Object.keys(result).length === 0) {
    throw new TypeError('Globe patch must provide a field.');
  }
  return result;
}
/**
 * @param value Unknown native surface mirror.
 * @returns Checked scalar state, not a GPU or tile-list clone.
 * @throws TypeError for malformed state.
 */
export function readGlobeSnapshot(value: unknown): GlobeSnapshot {
  const raw = captureResourceFields(value, snapshotFields, 'globe snapshot');
  for (const field of countFields) {
    _count(raw[field]);
  }
  _show(raw.tilesLoaded);
  return {
    ...raw,
    ...(raw.terrain === undefined ? {} : { terrain: readTerrainRgbConfiguration(raw.terrain) }),
    show: _show(raw.show),
    enableLighting: _lighting(raw.enableLighting),
    activeLighting: _lighting(raw.activeLighting),
    baseColor: _color(raw.baseColor),
    radii: readEllipsoidRadii(raw.radii),
    maximumScreenSpaceError: _sse(raw.maximumScreenSpaceError),
    tileCacheSize: _count(raw.tileCacheSize),
    imageryTransmittanceCutoff: _cutoff(raw.imageryTransmittanceCutoff),
  } as unknown as GlobeSnapshot;
}
/**
 * @private The cutoff is a remaining-light fraction; 1 or more would hide every layer below the first one.
 */
function _cutoff(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 1) {
    throw new TypeError('Globe imageryTransmittanceCutoff must be a finite number in [0,1).');
  }
  return value;
}
/**
 * @private Admit only explicit boolean lighting controls at the public/wire boundary.
 */
function _lighting(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new TypeError('Globe enableLighting must be boolean.');
  }
  return value;
}
/**
 * @private SSE is admitted only on configuration change; it is never rechecked by selection.
 */
function _sse(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError('Globe maximumScreenSpaceError must be finite and positive.');
  }
  return value;
}
/**
 * @private Resource targets and explicit counters cross the message boundary as nonnegative safe integers.
 */
function _count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('Globe tile count/cache target must be a nonnegative safe integer.');
  }
  return value;
}
/**
 * @private Visibility changes are checked at configuration boundaries only.
 */
function _show(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new TypeError('Globe show must be boolean.');
  }
  return value;
}
/**
 * @private The migrated opaque base-color path cannot silently implement transparent terrain.
 */
function _color(value: unknown): readonly [number, number, number, number] {
  if (
    !Array.isArray(value) ||
    value.length !== 4 ||
    value.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) ||
    value[3] !== 1
  ) {
    throw new TypeError('Globe baseColor requires normalized opaque RGBA.');
  }
  return Object.freeze([...value]) as readonly [number, number, number, number];
}
