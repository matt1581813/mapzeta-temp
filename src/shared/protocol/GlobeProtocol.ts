import { captureResourceFields } from '../data/ResourceRequest.js';
import { readTerrainSourceConfiguration } from '../terrain/QuantizedMesh.js';
import type { TerrainSourceConfiguration } from '../terrain/QuantizedMesh.js';
import {
  readTerrainNaniteOptions,
  readTerrainNanitePatch,
  readTerrainNaniteStatistics,
} from '../terrain/TerrainNaniteContract.js';
import type {
  TerrainNaniteConfiguration,
  TerrainNaniteOptions,
  TerrainNaniteStatistics,
} from '../terrain/TerrainNaniteContract.js';
import { readEllipsoidRadii } from '../data/EllipsoidTile.js';
import {
  DEFAULT_VERTICAL_EXAGGERATION,
  DEFAULT_VERTICAL_EXAGGERATION_RELATIVE_HEIGHT,
  readTerrainModificationsOptions,
  readTerrainModificationsPatch,
  readTerrainUnderwaterOptions,
  readTerrainUnderwaterPatch,
  readVerticalExaggeration,
  readVerticalExaggerationRelativeHeight,
} from '../terrain/TerrainSurfaceModifiers.js';
import type {
  TerrainModificationsConfiguration,
  TerrainModificationsOptions,
  TerrainUnderwaterConfiguration,
  TerrainUnderwaterOptions,
} from '../terrain/TerrainSurfaceModifiers.js';

export interface GlobeOptions {
  readonly show?: boolean;
  readonly baseColor?: readonly [number, number, number, number];
  readonly radii?: readonly [number, number, number];
  /** Original default false. True applies physical solar/lunar Lambert lighting after ordered imagery composition. */
  readonly enableLighting?: boolean;
  /** Default false. True overlays the terrain triangle wireframe mesh over the shaded surface using Reverse-Z occlusion. */
  readonly wireframe?: boolean;
  /** GPU-driven continuous terrain subdivision + single-indirect rendering (Phase T4; default disabled). */
  readonly nanite?: boolean | TerrainNaniteOptions;
  /** Cesium-aligned vertical terrain exaggeration scale around `verticalExaggerationRelativeHeight` (default `1`, range `0.01..100`). */
  readonly verticalExaggeration?: number;
  /** Reference elevation in metres around which `verticalExaggeration` scales (default `0`). */
  readonly verticalExaggerationRelativeHeight?: number;
  /** Non-destructive terrain clipping, flattening, excavation, and raster height-stamp stack. */
  readonly modifications?: TerrainModificationsOptions;
  /** Pure bathymetric underwater terrain attenuation, optional ramp/contours, and dive fog (no water surface plane). */
  readonly underwater?: boolean | TerrainUnderwaterOptions;
  /** Original screen-space error target in CSS pixels, default 2. */
  readonly maximumScreenSpaceError?: number;
  /** Original soft cache target, default 100; current visible/loading demand takes precedence. */
  readonly tileCacheSize?: number;
  /** Cesium-aligned ancestor preload toggle (default true): loads visible ancestors in low queue after target tiles. */
  readonly preloadAncestors?: boolean;
  /** Cesium-aligned sibling preload toggle (default false): prefetches culled siblings in low queue for smoother panning. */
  readonly preloadSiblings?: boolean;
  /** Cesium-aligned waiting descendant ceiling before falling back to an intermediate ancestor (default 20). */
  readonly loadingDescendantLimit?: number;
  /**
   * Default 0, which keeps the exact proof: only a fully opaque (alpha 1) imagery cover hides the layers beneath it.
   * A value in (0,1) also skips lower layers on a terrain tile once the remaining light through upper covers falls to or below it.
   * Only covers whose tile image is proven alpha 255 everywhere and spans the whole tile count; each contributes its layer alpha.
   * Approximate: skipped layers could have shifted each blended color channel by at most this fraction. 1/510 is half an 8-bit step.
   */
  readonly imageryTransmittanceCutoff?: number;
}
export interface GlobeConfiguration {
  readonly terrain?: TerrainSourceConfiguration;
  readonly show: boolean;
  readonly enableLighting: boolean;
  readonly wireframe: boolean;
  readonly nanite?: TerrainNaniteConfiguration;
  readonly verticalExaggeration: number;
  readonly verticalExaggerationRelativeHeight: number;
  readonly modifications?: TerrainModificationsConfiguration;
  readonly underwater?: TerrainUnderwaterConfiguration;
  readonly baseColor: readonly [number, number, number, number];
  readonly radii: readonly [number, number, number];
  readonly maximumScreenSpaceError: number;
  readonly tileCacheSize: number;
  readonly preloadAncestors: boolean;
  readonly preloadSiblings: boolean;
  readonly loadingDescendantLimit: number;
  readonly imageryTransmittanceCutoff: number;
}
export interface GlobePatch {
  readonly show?: boolean;
  readonly enableLighting?: boolean;
  readonly wireframe?: boolean;
  readonly nanite?: boolean | TerrainNaniteOptions;
  readonly verticalExaggeration?: number;
  readonly verticalExaggerationRelativeHeight?: number;
  readonly modifications?: TerrainModificationsOptions;
  readonly underwater?: boolean | TerrainUnderwaterOptions;
  readonly baseColor?: readonly [number, number, number, number];
  readonly maximumScreenSpaceError?: number;
  readonly tileCacheSize?: number;
  readonly preloadAncestors?: boolean;
  readonly preloadSiblings?: boolean;
  readonly loadingDescendantLimit?: number;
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
  readonly naniteStats?: TerrainNaniteStatistics;
}
const optionFields = new Set([
  'show',
  'enableLighting',
  'wireframe',
  'nanite',
  'verticalExaggeration',
  'verticalExaggerationRelativeHeight',
  'modifications',
  'underwater',
  'baseColor',
  'radii',
  'maximumScreenSpaceError',
  'tileCacheSize',
  'preloadAncestors',
  'preloadSiblings',
  'loadingDescendantLimit',
  'imageryTransmittanceCutoff',
]);
const configurationFields = new Set([...optionFields, 'terrain']);
const patchFields = new Set([
  'show',
  'enableLighting',
  'wireframe',
  'nanite',
  'verticalExaggeration',
  'verticalExaggerationRelativeHeight',
  'modifications',
  'underwater',
  'baseColor',
  'maximumScreenSpaceError',
  'tileCacheSize',
  'preloadAncestors',
  'preloadSiblings',
  'loadingDescendantLimit',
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
const snapshotFields = new Set([
  ...configurationFields,
  ...countFields,
  'tilesLoaded',
  'activeLighting',
  'naniteStats',
]);

/**
 * @param value New ellipsoid surface configuration.
 * @returns Captured visibility/color/radii.
 * @throws TypeError for invalid or unsupported fields.
 */
export function readGlobeConfiguration(value: unknown): GlobeConfiguration {
  const raw = captureResourceFields(value, configurationFields, 'globe');
  return {
    ..._readSettings(raw),
    ...(raw.terrain === undefined ? {} : { terrain: readTerrainSourceConfiguration(raw.terrain) }),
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
    wireframe: _wireframe(raw.wireframe === undefined ? false : raw.wireframe),
    ...(raw.nanite === undefined ? {} : { nanite: readTerrainNaniteOptions(raw.nanite) }),
    verticalExaggeration:
      raw.verticalExaggeration === undefined
        ? DEFAULT_VERTICAL_EXAGGERATION
        : readVerticalExaggeration(raw.verticalExaggeration),
    verticalExaggerationRelativeHeight:
      raw.verticalExaggerationRelativeHeight === undefined
        ? DEFAULT_VERTICAL_EXAGGERATION_RELATIVE_HEIGHT
        : readVerticalExaggerationRelativeHeight(raw.verticalExaggerationRelativeHeight),
    ...(raw.modifications === undefined
      ? {}
      : { modifications: readTerrainModificationsOptions(raw.modifications) }),
    ...(raw.underwater === undefined ? {} : { underwater: readTerrainUnderwaterOptions(raw.underwater) }),
    baseColor: _color(raw.baseColor ?? [0, 0, 0.5, 1]),
    radii: readEllipsoidRadii(raw.radii),
    maximumScreenSpaceError: _sse(raw.maximumScreenSpaceError ?? 2),
    tileCacheSize: _count(raw.tileCacheSize ?? 100),
    preloadAncestors: _boolean(raw.preloadAncestors ?? true, 'preloadAncestors'),
    preloadSiblings: _boolean(raw.preloadSiblings ?? false, 'preloadSiblings'),
    loadingDescendantLimit: _count(raw.loadingDescendantLimit ?? 20),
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
    wireframe?: boolean;
    nanite?: boolean | TerrainNaniteOptions;
    verticalExaggeration?: number;
    verticalExaggerationRelativeHeight?: number;
    modifications?: TerrainModificationsOptions;
    underwater?: boolean | TerrainUnderwaterOptions;
    baseColor?: readonly [number, number, number, number];
    maximumScreenSpaceError?: number;
    tileCacheSize?: number;
    preloadAncestors?: boolean;
    preloadSiblings?: boolean;
    loadingDescendantLimit?: number;
    imageryTransmittanceCutoff?: number;
  } = {};
  if (raw.show !== undefined) {
    result.show = _show(raw.show);
  }
  if (raw.enableLighting !== undefined) {
    result.enableLighting = _lighting(raw.enableLighting);
  }
  if (raw.wireframe !== undefined) {
    result.wireframe = _wireframe(raw.wireframe);
  }
  if (raw.nanite !== undefined) {
    result.nanite = readTerrainNanitePatch(raw.nanite);
  }
  if (raw.verticalExaggeration !== undefined) {
    result.verticalExaggeration = readVerticalExaggeration(raw.verticalExaggeration);
  }
  if (raw.verticalExaggerationRelativeHeight !== undefined) {
    result.verticalExaggerationRelativeHeight = readVerticalExaggerationRelativeHeight(
      raw.verticalExaggerationRelativeHeight
    );
  }
  if (raw.modifications !== undefined) {
    result.modifications = readTerrainModificationsPatch(raw.modifications);
  }
  if (raw.underwater !== undefined) {
    result.underwater = readTerrainUnderwaterPatch(raw.underwater);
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
  if (raw.preloadAncestors !== undefined) {
    result.preloadAncestors = _boolean(raw.preloadAncestors, 'preloadAncestors');
  }
  if (raw.preloadSiblings !== undefined) {
    result.preloadSiblings = _boolean(raw.preloadSiblings, 'preloadSiblings');
  }
  if (raw.loadingDescendantLimit !== undefined) {
    result.loadingDescendantLimit = _count(raw.loadingDescendantLimit);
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
    ...(raw.terrain === undefined ? {} : { terrain: readTerrainSourceConfiguration(raw.terrain) }),
    ...(raw.nanite === undefined ? {} : { nanite: readTerrainNaniteOptions(raw.nanite) }),
    ...(raw.naniteStats === undefined ? {} : { naniteStats: readTerrainNaniteStatistics(raw.naniteStats) }),
    verticalExaggeration:
      raw.verticalExaggeration === undefined
        ? DEFAULT_VERTICAL_EXAGGERATION
        : readVerticalExaggeration(raw.verticalExaggeration),
    verticalExaggerationRelativeHeight:
      raw.verticalExaggerationRelativeHeight === undefined
        ? DEFAULT_VERTICAL_EXAGGERATION_RELATIVE_HEIGHT
        : readVerticalExaggerationRelativeHeight(raw.verticalExaggerationRelativeHeight),
    ...(raw.modifications === undefined
      ? {}
      : { modifications: readTerrainModificationsOptions(raw.modifications) }),
    ...(raw.underwater === undefined ? {} : { underwater: readTerrainUnderwaterOptions(raw.underwater) }),
    show: _show(raw.show),
    enableLighting: _lighting(raw.enableLighting),
    wireframe: _wireframe(raw.wireframe),
    activeLighting: _lighting(raw.activeLighting),
    baseColor: _color(raw.baseColor),
    radii: readEllipsoidRadii(raw.radii),
    maximumScreenSpaceError: _sse(raw.maximumScreenSpaceError),
    tileCacheSize: _count(raw.tileCacheSize),
    preloadAncestors: _boolean(raw.preloadAncestors ?? true, 'preloadAncestors'),
    preloadSiblings: _boolean(raw.preloadSiblings ?? false, 'preloadSiblings'),
    loadingDescendantLimit: _count(raw.loadingDescendantLimit ?? 20),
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
 * @private Admit only explicit boolean wireframe overlay toggles at the public/wire boundary.
 */
function _wireframe(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new TypeError('Globe wireframe must be boolean.');
  }
  return value;
}
/**
 * @private Admit explicit boolean Cesium-aligned quadtree preload flags.
 */
function _boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new TypeError(`Globe ${field} must be boolean.`);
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
