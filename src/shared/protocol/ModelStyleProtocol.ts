import type { ScenePickResult } from '../data/ScenePick.js';
import { captureResourceFields } from '../data/ResourceRequest.js';

export type ModelColorMode = 'replace' | 'tint';
export type ModelExplodeMode = 'radial' | 'layered' | 'spiral';

export interface ModelFeatureTransformOptions {
  /** Explicit column-major 4x4 affine matrix (16 finite numbers) in model/component local space. */
  readonly matrix?: readonly number[];
  /** Local-space translation [tx, ty, tz] in meters applied after scale/rotation around pivot. */
  readonly translation?: readonly [number, number, number];
  /** Local-space Euler XYZ rotation [rx, ry, rz] in radians around the feature pivot. */
  readonly rotation?: readonly [number, number, number];
  /** Uniform scalar or per-axis [sx, sy, sz] scale around the feature pivot. */
  readonly scale?: number | readonly [number, number, number];
  /** Explicit local-space pivot [px, py, pz]; omitted uses the GPU-reduced feature centroid. */
  readonly pivot?: readonly [number, number, number];
}

export type NormalizedModelFeatureTransform =
  | {
      readonly kind: 'matrix';
      /** Row-major 3x4 affine matrix (12 finite numbers: row0, row1, row2). */
      readonly rows: readonly number[];
    }
  | {
      readonly kind: 'trs';
      readonly translation: readonly [number, number, number];
      readonly rotation: readonly [number, number, number];
      readonly scale: readonly [number, number, number];
      readonly pivot?: readonly [number, number, number] | undefined;
    };

export interface ModelExplodeOptions {
  readonly enabled: boolean;
  /** Explosion expansion progress in [0, 1]; defaults to 0. */
  readonly progress?: number;
  /** Maximum outward displacement in meters in [0, 10000]; defaults to 120. */
  readonly radius?: number;
  /** GPU explode trajectory pattern: 'radial', 'layered', or 'spiral'; defaults to 'radial'. */
  readonly mode?: ModelExplodeMode;
  /** Per-feature self-rotation amplitude around each feature's own GPU centroid, in radians [0, 32]. */
  readonly spin?: number;
  /** Target uniform scale at progress=1 in [0.05, 4]; defaults to 1. */
  readonly scale?: number;
  /** Optional world ECEF explosion center [x, y, z]; omitted uses participating models' centroid. */
  readonly origin?: readonly [number, number, number];
  /** Optional subset of modelIds to participate; omitted applies to all loaded models. */
  readonly modelIds?: readonly number[];
}

export interface NormalizedModelExplodeOptions {
  readonly enabled: boolean;
  readonly progress: number;
  readonly radius: number;
  readonly mode: ModelExplodeMode;
  readonly spin: number;
  readonly scale: number;
  readonly origin?: readonly [number, number, number] | undefined;
  readonly modelIds?: readonly number[] | undefined;
}

export interface ModelHighlightOptions {
  /** Linear RGB highlight tint; defaults to warm gold [1, 0.85, 0.25]. */
  readonly color?: readonly [number, number, number];
  /** Multiplicative emissive/HDR gain in [0, 16]; defaults to 1. */
  readonly intensity?: number;
  /** Mix weight toward highlight color in [0, 1]; defaults to 0.35. */
  readonly blend?: number;
}

export interface NormalizedModelHighlightStyle {
  readonly color: readonly [number, number, number];
  readonly intensity: number;
  readonly blend: number;
}

export interface ModelOutlineOptions {
  /** Visible outline color in sRGB/display [r, g, b] or [r, g, b, a]; defaults to [1, 0.65, 0, 1]. */
  readonly color?: readonly [number, number, number] | readonly [number, number, number, number];
  /** Outline stroke width in pixels in (0, 8]; defaults to 2. */
  readonly width?: number;
  /** Whether occluded portions behind opaque geometry render an X-Ray contour; defaults to false. */
  readonly xray?: boolean;
  /** Occluded X-Ray contour color; defaults to visible color RGB with alpha 0.45. */
  readonly occludedColor?: readonly [number, number, number] | readonly [number, number, number, number];
  /** Whether occluded X-Ray contour uses screen-space dashing; defaults to true. */
  readonly xrayDash?: boolean;
  /** Optional subtle translucent fill over occluded interior in [0, 0.5]; defaults to 0. */
  readonly xrayFillAlpha?: number;
}

export interface NormalizedModelOutlineStyle {
  readonly color: readonly [number, number, number, number];
  readonly width: number;
  readonly xray: boolean;
  readonly occludedColor: readonly [number, number, number, number];
  readonly xrayDash: boolean;
  readonly xrayFillAlpha: number;
}

export interface ModelFeatureStylePatch {
  /** Visibility override; false hides geometry without depth write and allows click-through picking. */
  readonly show?: boolean | null;
  /** Linear RGB or RGBA color override; null clears color override. */
  readonly color?: readonly [number, number, number] | readonly [number, number, number, number] | null;
  /** How color combines with the underlying asset color: replace (default) or tint (multiply). */
  readonly colorMode?: ModelColorMode | null;
  /** Opacity in [0, 1]; < 1 routes into sparse OIT translucency, 0 skips draw and allows click-through picking. */
  readonly alpha?: number | null;
  /** Highlight toggle or configuration; false/null clears highlight. */
  readonly highlight?: boolean | ModelHighlightOptions | null;
  /** Screen-space outline toggle or configuration; false/null clears outline. */
  readonly outline?: boolean | ModelOutlineOptions | null;
  /** Local-space per-feature 3D transform override (matrix or TRS around GPU centroid); null clears override. */
  readonly transform?: ModelFeatureTransformOptions | null;
}

export interface NormalizedModelFeatureStylePatch {
  readonly show?: boolean | null;
  readonly color?: readonly [number, number, number] | null;
  readonly colorMode?: ModelColorMode | null;
  readonly alpha?: number | null;
  readonly highlight?: NormalizedModelHighlightStyle | null;
  readonly outline?: NormalizedModelOutlineStyle | null;
  readonly transform?: NormalizedModelFeatureTransform | null;
}

export type ExplicitModelStyleTarget =
  | {
      readonly kind: 'model';
      readonly modelId?: number;
    }
  | {
      readonly kind: 'component';
      readonly modelId?: number;
      readonly component: number;
    }
  | {
      readonly kind: 'primitive';
      readonly modelId?: number;
      readonly sourceNode?: number;
      readonly sourceMesh?: number;
      readonly sourcePrimitive: number;
      readonly component?: number;
      readonly geometry?: number;
    }
  | {
      readonly kind: 'feature';
      readonly modelId?: number;
      readonly featureId: number | bigint;
      readonly component?: number;
      readonly geometry?: number;
      readonly sourceNode?: number;
      readonly sourceMesh?: number;
      readonly sourcePrimitive?: number;
    };

/** Accepts either an explicit target selector or a ScenePickResult returned directly by scene.pick(). */
export type ModelStyleTarget = ExplicitModelStyleTarget | ScenePickResult;

export type NormalizedModelStyleTarget =
  | {
      readonly kind: 'model';
      readonly modelId: number;
    }
  | {
      readonly kind: 'component';
      readonly modelId: number;
      readonly component: number;
    }
  | {
      readonly kind: 'primitive';
      readonly modelId: number;
      readonly sourcePrimitive: number;
      readonly sourceNode?: number;
      readonly sourceMesh?: number;
      readonly component?: number;
      readonly geometry?: number;
    }
  | {
      readonly kind: 'feature';
      readonly modelId: number;
      readonly featureId: number | bigint;
      readonly component?: number;
      readonly geometry?: number;
      readonly sourceNode?: number;
      readonly sourceMesh?: number;
      readonly sourcePrimitive?: number;
    };

export interface ModelFeatureStyleEntry {
  readonly target: ModelStyleTarget;
  /** Incremental patch to merge onto this target, or null to clear all overrides on this target. */
  readonly style: ModelFeatureStylePatch | null;
}

export interface NormalizedModelFeatureStyleEntry {
  readonly target: NormalizedModelStyleTarget;
  readonly style: NormalizedModelFeatureStylePatch | null;
}

export const MAXIMUM_STYLE_BATCH_ENTRIES = 65_536;

export const DEFAULT_HIGHLIGHT_STYLE: NormalizedModelHighlightStyle = Object.freeze({
  color: Object.freeze([1.0, 0.85, 0.25] as const),
  intensity: 1.0,
  blend: 0.35,
});

export const DEFAULT_OUTLINE_STYLE: NormalizedModelOutlineStyle = Object.freeze({
  color: Object.freeze([1.0, 0.65, 0.0, 1.0] as const),
  width: 2.0,
  xray: false,
  occludedColor: Object.freeze([1.0, 0.65, 0.0, 0.45] as const),
  xrayDash: true,
  xrayFillAlpha: 0.0,
});

const MAX_U32 = 0xffffffff;
const MAX_U64 = 0xffffffffffffffffn;

const entryFields = new Set(['target', 'style']);
const targetFields = new Set([
  'kind',
  'modelId',
  'component',
  'geometry',
  'featureId',
  'sourceNode',
  'sourceMesh',
  'sourcePrimitive',
  'page',
  'cluster',
  'triangle',
  'clusterVertex',
  'metadata',
]);
const patchFields = new Set(['show', 'color', 'colorMode', 'alpha', 'highlight', 'outline', 'transform']);
const highlightFields = new Set(['color', 'intensity', 'blend']);
const outlineFields = new Set(['color', 'width', 'xray', 'occludedColor', 'xrayDash', 'xrayFillAlpha']);
const transformFields = new Set(['kind', 'rows', 'matrix', 'translation', 'rotation', 'scale', 'pivot']);
const explodeFields = new Set(['enabled', 'progress', 'radius', 'mode', 'spin', 'scale', 'origin', 'modelIds']);

/**
 * Validate and normalize a batch of model/component/primitive/feature style updates at the API/protocol boundary.
 * @param value Array of target + incremental style patch (or null to clear target).
 * @param defaultModelId Optional owning ModelHandle id; when supplied, omitted target.modelId inherits it.
 * @returns Frozen clone-safe normalized entries.
 * @throws TypeError or RangeError for malformed targets, out-of-range style values, or mismatched model ids.
 */
export function readModelFeatureStyleEntries(
  value: unknown,
  defaultModelId?: number
): readonly NormalizedModelFeatureStyleEntry[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAXIMUM_STYLE_BATCH_ENTRIES) {
    throw new RangeError(
      `Model feature style entries must be a non-empty array (max ${MAXIMUM_STYLE_BATCH_ENTRIES}).`
    );
  }
  const result: NormalizedModelFeatureStyleEntry[] = new Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const raw = captureResourceFields(value[i], entryFields, 'model feature style entry');
    const target = readModelStyleTarget(raw.target, defaultModelId);
    const style = raw.style === null ? null : readModelFeatureStylePatch(raw.style);
    result[i] = Object.freeze({ target, style });
  }
  return Object.freeze(result);
}

/**
 * Validate and normalize an optional list of style targets to clear.
 */
export function readModelStyleTargets(
  value: unknown,
  defaultModelId?: number
): readonly NormalizedModelStyleTarget[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAXIMUM_STYLE_BATCH_ENTRIES) {
    throw new RangeError(
      `Model style clear targets must be a non-empty array (max ${MAXIMUM_STYLE_BATCH_ENTRIES}).`
    );
  }
  const result: NormalizedModelStyleTarget[] = new Array(value.length);
  for (let i = 0; i < value.length; i++) {
    result[i] = readModelStyleTarget(value[i], defaultModelId);
  }
  return Object.freeze(result);
}

/**
 * Validate and normalize a single style target, supporting direct ScenePickResult handoff.
 */
export function readModelStyleTarget(value: unknown, defaultModelId?: number): NormalizedModelStyleTarget {
  const raw = captureResourceFields(value, targetFields, 'model style target');
  const modelId = _resolveModelId(raw.modelId, defaultModelId);
  const kind = raw.kind;

  if (kind === 'mztt') {
    if (raw.featureId !== undefined) {
      return Object.freeze({
        kind: 'feature',
        modelId,
        featureId: _featureId(raw.featureId),
        ...(raw.component === undefined ? {} : { component: _u32(raw.component, 'component') }),
        ...(raw.geometry === undefined ? {} : { geometry: _u32(raw.geometry, 'geometry') }),
        ...(raw.sourceMesh === undefined ? {} : { sourceMesh: _u32(raw.sourceMesh, 'sourceMesh') }),
        ...(raw.sourcePrimitive === undefined
          ? {}
          : { sourcePrimitive: _u32(raw.sourcePrimitive, 'sourcePrimitive') }),
      });
    }
    if (raw.sourcePrimitive !== undefined) {
      return Object.freeze({
        kind: 'primitive',
        modelId,
        sourcePrimitive: _u32(raw.sourcePrimitive, 'sourcePrimitive'),
        ...(raw.sourceMesh === undefined ? {} : { sourceMesh: _u32(raw.sourceMesh, 'sourceMesh') }),
        ...(raw.component === undefined ? {} : { component: _u32(raw.component, 'component') }),
        ...(raw.geometry === undefined ? {} : { geometry: _u32(raw.geometry, 'geometry') }),
      });
    }
    if (raw.component !== undefined) {
      return Object.freeze({
        kind: 'component',
        modelId,
        component: _u32(raw.component, 'component'),
      });
    }
    return Object.freeze({ kind: 'model', modelId });
  }

  if (kind === 'gltf') {
    if (raw.featureId !== undefined) {
      return Object.freeze({
        kind: 'feature',
        modelId,
        featureId: _featureId(raw.featureId),
        ...(raw.sourceNode === undefined ? {} : { sourceNode: _u32(raw.sourceNode, 'sourceNode') }),
        ...(raw.sourceMesh === undefined ? {} : { sourceMesh: _u32(raw.sourceMesh, 'sourceMesh') }),
        ...(raw.sourcePrimitive === undefined
          ? {}
          : { sourcePrimitive: _u32(raw.sourcePrimitive, 'sourcePrimitive') }),
      });
    }
    if (raw.sourcePrimitive !== undefined) {
      return Object.freeze({
        kind: 'primitive',
        modelId,
        sourcePrimitive: _u32(raw.sourcePrimitive, 'sourcePrimitive'),
        ...(raw.sourceNode === undefined ? {} : { sourceNode: _u32(raw.sourceNode, 'sourceNode') }),
        ...(raw.sourceMesh === undefined ? {} : { sourceMesh: _u32(raw.sourceMesh, 'sourceMesh') }),
      });
    }
    return Object.freeze({ kind: 'model', modelId });
  }

  if (kind === 'model') {
    return Object.freeze({ kind: 'model', modelId });
  }
  if (kind === 'component') {
    return Object.freeze({
      kind: 'component',
      modelId,
      component: _u32(raw.component, 'component'),
    });
  }
  if (kind === 'primitive') {
    return Object.freeze({
      kind: 'primitive',
      modelId,
      sourcePrimitive: _u32(raw.sourcePrimitive, 'sourcePrimitive'),
      ...(raw.sourceNode === undefined ? {} : { sourceNode: _u32(raw.sourceNode, 'sourceNode') }),
      ...(raw.sourceMesh === undefined ? {} : { sourceMesh: _u32(raw.sourceMesh, 'sourceMesh') }),
      ...(raw.component === undefined ? {} : { component: _u32(raw.component, 'component') }),
      ...(raw.geometry === undefined ? {} : { geometry: _u32(raw.geometry, 'geometry') }),
    });
  }
  if (kind === 'feature') {
    return Object.freeze({
      kind: 'feature',
      modelId,
      featureId: _featureId(raw.featureId),
      ...(raw.component === undefined ? {} : { component: _u32(raw.component, 'component') }),
      ...(raw.geometry === undefined ? {} : { geometry: _u32(raw.geometry, 'geometry') }),
      ...(raw.sourceNode === undefined ? {} : { sourceNode: _u32(raw.sourceNode, 'sourceNode') }),
      ...(raw.sourceMesh === undefined ? {} : { sourceMesh: _u32(raw.sourceMesh, 'sourceMesh') }),
      ...(raw.sourcePrimitive === undefined
        ? {}
        : { sourcePrimitive: _u32(raw.sourcePrimitive, 'sourcePrimitive') }),
    });
  }
  throw new TypeError('Unsupported model style target kind.');
}

/**
 * Validate and normalize an incremental feature/primitive style patch.
 */
export function readModelFeatureStylePatch(value: unknown): NormalizedModelFeatureStylePatch {
  const raw = captureResourceFields(value, patchFields, 'model feature style patch');
  const out: {
    show?: boolean | null;
    color?: readonly [number, number, number] | null;
    colorMode?: ModelColorMode | null;
    alpha?: number | null;
    highlight?: NormalizedModelHighlightStyle | null;
    outline?: NormalizedModelOutlineStyle | null;
    transform?: NormalizedModelFeatureTransform | null;
  } = {};

  if (raw.show !== undefined) {
    if (raw.show !== null && typeof raw.show !== 'boolean') {
      throw new TypeError('Model feature style show must be a boolean or null.');
    }
    out.show = raw.show;
  }
  if (raw.color !== undefined) {
    if (raw.color === null) {
      out.color = null;
    } else {
      const rgba = _color(raw.color, 'style color');
      out.color = Object.freeze([rgba[0], rgba[1], rgba[2]] as const);
      if (rgba.length === 4 && raw.alpha === undefined) {
        out.alpha = rgba[3];
      }
    }
  }
  if (raw.colorMode !== undefined) {
    if (raw.colorMode !== null && raw.colorMode !== 'replace' && raw.colorMode !== 'tint') {
      throw new TypeError('Model feature style colorMode must be "replace", "tint", or null.');
    }
    out.colorMode = raw.colorMode;
  }
  if (raw.alpha !== undefined) {
    out.alpha = raw.alpha === null ? null : _unitFloat(raw.alpha, 'style alpha');
  }
  if (raw.highlight !== undefined) {
    out.highlight = _highlight(raw.highlight);
  }
  if (raw.outline !== undefined) {
    out.outline = _outline(raw.outline);
  }
  if (raw.transform !== undefined) {
    out.transform = _transform(raw.transform);
  }
  if (Object.keys(out).length === 0) {
    throw new TypeError('Model feature style patch must supply at least one field.');
  }
  return Object.freeze(out);
}

function _resolveModelId(value: unknown, defaultModelId: number | undefined): number {
  if (value === undefined) {
    if (defaultModelId === undefined) {
      throw new TypeError('Model style target requires a positive integer modelId.');
    }
    return defaultModelId;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError('Model style target modelId must be a positive safe integer.');
  }
  if (defaultModelId !== undefined && value !== defaultModelId) {
    throw new RangeError(
      `Model style target modelId (${value}) does not match owning ModelHandle (${defaultModelId}).`
    );
  }
  return value;
}

function _u32(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_U32) {
    throw new RangeError(`Invalid ${label}: expected unsigned 32-bit integer.`);
  }
  return value;
}

function _featureId(value: unknown): number | bigint {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError('Invalid featureId: expected non-negative safe integer or uint64 bigint.');
    }
    return value;
  }
  if (typeof value === 'bigint') {
    if (value < 0n || value > MAX_U64) {
      throw new RangeError('Invalid featureId: bigint must be in [0, 2^64 - 1].');
    }
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
  }
  throw new TypeError('Invalid featureId: expected number or bigint.');
}

function _nonNegativeFinite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`Invalid ${label}: expected finite non-negative number.`);
  }
  return value;
}

function _unitFloat(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`Invalid ${label}: expected finite number in [0, 1].`);
  }
  return value;
}

function _color(
  value: unknown,
  label: string
): readonly [number, number, number] | readonly [number, number, number, number] {
  if (!Array.isArray(value) || (value.length !== 3 && value.length !== 4)) {
    throw new TypeError(`Invalid ${label}: expected [r, g, b] or [r, g, b, a] array.`);
  }
  const r = _nonNegativeFinite(value[0], `${label}[0]`);
  const g = _nonNegativeFinite(value[1], `${label}[1]`);
  const b = _nonNegativeFinite(value[2], `${label}[2]`);
  if (value.length === 4) {
    return Object.freeze([r, g, b, _unitFloat(value[3], `${label}[3]`)] as const);
  }
  return Object.freeze([r, g, b] as const);
}

function _rgba(
  value: unknown,
  label: string,
  defaultAlpha: number
): readonly [number, number, number, number] {
  const c = _color(value, label);
  return c.length === 4 ? c : Object.freeze([c[0], c[1], c[2], defaultAlpha] as const);
}

function _highlight(value: unknown): NormalizedModelHighlightStyle | null {
  if (value === null || value === false) {
    return null;
  }
  if (value === true) {
    return DEFAULT_HIGHLIGHT_STYLE;
  }
  const raw = captureResourceFields(value, highlightFields, 'model highlight style');
  const color =
    raw.color === undefined
      ? DEFAULT_HIGHLIGHT_STYLE.color
      : (() => {
          const c = _color(raw.color, 'highlight.color');
          if (c.length !== 3) {
            throw new TypeError('highlight.color must be a 3-element [r, g, b] array.');
          }
          return c;
        })();
  const intensity =
    raw.intensity === undefined
      ? DEFAULT_HIGHLIGHT_STYLE.intensity
      : (() => {
          const v = _nonNegativeFinite(raw.intensity, 'highlight.intensity');
          if (v > 16) {
            throw new RangeError('highlight.intensity must be <= 16.');
          }
          return v;
        })();
  const blend =
    raw.blend === undefined ? DEFAULT_HIGHLIGHT_STYLE.blend : _unitFloat(raw.blend, 'highlight.blend');
  return Object.freeze({ color, intensity, blend });
}

function _outline(value: unknown): NormalizedModelOutlineStyle | null {
  if (value === null || value === false) {
    return null;
  }
  if (value === true) {
    return DEFAULT_OUTLINE_STYLE;
  }
  const raw = captureResourceFields(value, outlineFields, 'model outline style');
  const color =
    raw.color === undefined ? DEFAULT_OUTLINE_STYLE.color : _rgba(raw.color, 'outline.color', 1.0);
  const width =
    raw.width === undefined
      ? DEFAULT_OUTLINE_STYLE.width
      : (() => {
          if (typeof raw.width !== 'number' || !Number.isFinite(raw.width) || raw.width <= 0 || raw.width > 8) {
            throw new RangeError('outline.width must be a finite number in (0, 8].');
          }
          return raw.width;
        })();
  const xray =
    raw.xray === undefined
      ? DEFAULT_OUTLINE_STYLE.xray
      : (() => {
          if (typeof raw.xray !== 'boolean') {
            throw new TypeError('outline.xray must be a boolean.');
          }
          return raw.xray;
        })();
  const occludedColor =
    raw.occludedColor === undefined
      ? Object.freeze([color[0], color[1], color[2], Math.min(color[3], 0.45)] as const)
      : _rgba(raw.occludedColor, 'outline.occludedColor', 0.45);
  const xrayDash =
    raw.xrayDash === undefined
      ? DEFAULT_OUTLINE_STYLE.xrayDash
      : (() => {
          if (typeof raw.xrayDash !== 'boolean') {
            throw new TypeError('outline.xrayDash must be a boolean.');
          }
          return raw.xrayDash;
        })();
  const xrayFillAlpha =
    raw.xrayFillAlpha === undefined
      ? DEFAULT_OUTLINE_STYLE.xrayFillAlpha
      : (() => {
          const v = _unitFloat(raw.xrayFillAlpha, 'outline.xrayFillAlpha');
          if (v > 0.5) {
            throw new RangeError('outline.xrayFillAlpha must be in [0, 0.5].');
          }
          return v;
        })();
  return Object.freeze({ color, width, xray, occludedColor, xrayDash, xrayFillAlpha });
}

/**
 * Validate and normalize GPU explode effect options at the API/protocol boundary.
 */
export function readModelExplodeOptions(
  value: unknown,
  defaultModelId?: number
): NormalizedModelExplodeOptions | null {
  if (value === null) {
    return null;
  }
  const raw = captureResourceFields(value, explodeFields, 'model explode options');
  if (typeof raw.enabled !== 'boolean') {
    throw new TypeError('Model explode options enabled must be a boolean.');
  }
  const modeRaw = raw.mode ?? 'radial';
  if (modeRaw !== 'radial' && modeRaw !== 'layered' && modeRaw !== 'spiral') {
    throw new TypeError('Model explode mode must be "radial", "layered", or "spiral".');
  }
  const progress = raw.progress === undefined ? 0 : _unitFloat(raw.progress, 'explode.progress');
  const radius =
    raw.radius === undefined
      ? 120
      : (() => {
          const v = _nonNegativeFinite(raw.radius, 'explode.radius');
          if (v > 10_000) {
            throw new RangeError('explode.radius must be <= 10000.');
          }
          return v;
        })();
  const defaultSpin = modeRaw === 'spiral' ? Math.PI * 2 : 0;
  const spin =
    raw.spin === undefined
      ? defaultSpin
      : (() => {
          const v = _nonNegativeFinite(raw.spin, 'explode.spin');
          if (v > 32) {
            throw new RangeError('explode.spin must be <= 32 radians.');
          }
          return v;
        })();
  const scale =
    raw.scale === undefined
      ? 1
      : (() => {
          if (typeof raw.scale !== 'number' || !Number.isFinite(raw.scale) || raw.scale < 0.05 || raw.scale > 4) {
            throw new RangeError('explode.scale must be in [0.05, 4].');
          }
          return raw.scale;
        })();
  const origin = raw.origin === undefined ? undefined : _vec3(raw.origin, 'explode.origin');
  let modelIds: readonly number[] | undefined;
  if (raw.modelIds !== undefined) {
    if (!Array.isArray(raw.modelIds) || raw.modelIds.length === 0 || raw.modelIds.length > MAXIMUM_STYLE_BATCH_ENTRIES) {
      throw new RangeError('explode.modelIds must be a non-empty array of model ids.');
    }
    const ids: number[] = new Array(raw.modelIds.length);
    for (let i = 0; i < raw.modelIds.length; i++) {
      ids[i] = _resolveModelId(raw.modelIds[i], defaultModelId);
    }
    modelIds = Object.freeze(ids);
  } else if (defaultModelId !== undefined) {
    modelIds = Object.freeze([defaultModelId]);
  }
  return Object.freeze({
    enabled: raw.enabled,
    progress,
    radius,
    mode: modeRaw,
    spin,
    scale,
    ...(origin === undefined ? {} : { origin }),
    ...(modelIds === undefined ? {} : { modelIds }),
  });
}

function _vec3(value: unknown, label: string): readonly [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`Invalid ${label}: expected [x, y, z] array.`);
  }
  const x = value[0];
  const y = value[1];
  const z = value[2];
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y) || typeof z !== 'number' || !Number.isFinite(z)) {
    throw new RangeError(`Invalid ${label}: expected finite numbers.`);
  }
  return Object.freeze([x, y, z] as const);
}

function _transform(value: unknown): NormalizedModelFeatureTransform | null {
  if (value === null) {
    return null;
  }
  const raw = captureResourceFields(value, transformFields, 'model feature transform');
  if (raw.kind !== undefined && raw.kind !== 'matrix' && raw.kind !== 'trs') {
    throw new TypeError('Model feature transform kind must be "matrix" or "trs".');
  }
  if (raw.kind === 'matrix') {
    if (
      raw.matrix !== undefined ||
      raw.translation !== undefined ||
      raw.rotation !== undefined ||
      raw.scale !== undefined ||
      raw.pivot !== undefined
    ) {
      throw new TypeError('Normalized matrix transform cannot combine matrix/TRS fields.');
    }
    if (!Array.isArray(raw.rows) || raw.rows.length !== 12) {
      throw new TypeError('Normalized matrix transform rows must be a 12-element finite array.');
    }
    for (let i = 0; i < 12; i++) {
      if (typeof raw.rows[i] !== 'number' || !Number.isFinite(raw.rows[i])) {
        throw new RangeError(`Invalid transform rows[${i}]: expected finite number.`);
      }
    }
    return Object.freeze({ kind: 'matrix', rows: Object.freeze([...(raw.rows as readonly number[])]) });
  }
  if (raw.rows !== undefined) {
    throw new TypeError('Model feature transform rows requires kind="matrix".');
  }
  if (raw.matrix !== undefined) {
    if (raw.kind !== undefined || raw.translation !== undefined || raw.rotation !== undefined || raw.scale !== undefined || raw.pivot !== undefined) {
      throw new TypeError('Model feature transform cannot combine explicit matrix with translation/rotation/scale/pivot.');
    }
    if (!Array.isArray(raw.matrix) || raw.matrix.length !== 16) {
      throw new TypeError('Model feature transform matrix must be a 16-element column-major array.');
    }
    for (let i = 0; i < 16; i++) {
      if (typeof raw.matrix[i] !== 'number' || !Number.isFinite(raw.matrix[i])) {
        throw new RangeError(`Invalid transform matrix[${i}]: expected finite number.`);
      }
    }
    // Convert column-major 4x4 [c0..c3] into row-major 3x4 affine rows.
    const m = raw.matrix as readonly number[];
    const rows = Object.freeze([
      m[0]!, m[4]!, m[8]!, m[12]!,
      m[1]!, m[5]!, m[9]!, m[13]!,
      m[2]!, m[6]!, m[10]!, m[14]!,
    ]);
    return Object.freeze({ kind: 'matrix', rows });
  }
  if (raw.translation === undefined && raw.rotation === undefined && raw.scale === undefined && raw.pivot === undefined) {
    throw new TypeError('Model feature transform must specify matrix or at least one of translation/rotation/scale.');
  }
  const translation = raw.translation === undefined ? Object.freeze([0, 0, 0] as const) : _vec3(raw.translation, 'transform.translation');
  const rotation = raw.rotation === undefined ? Object.freeze([0, 0, 0] as const) : _vec3(raw.rotation, 'transform.rotation');
  let scale: readonly [number, number, number];
  if (raw.scale === undefined) {
    scale = Object.freeze([1, 1, 1] as const);
  } else if (typeof raw.scale === 'number') {
    if (!Number.isFinite(raw.scale) || raw.scale === 0) {
      throw new RangeError('transform.scale must be a finite non-zero number.');
    }
    scale = Object.freeze([raw.scale, raw.scale, raw.scale] as const);
  } else {
    scale = _vec3(raw.scale, 'transform.scale');
  }
  const pivot = raw.pivot === undefined ? undefined : _vec3(raw.pivot, 'transform.pivot');
  return Object.freeze({
    kind: 'trs',
    translation,
    rotation,
    scale,
    ...(pivot === undefined ? {} : { pivot }),
  });
}
