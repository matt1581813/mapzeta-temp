// Immutable named HDR data protocol adapted from accepted Cesium (Apache-2.0).
// Exact source/default/range reference: artifacts/migration/hdrConfiguration/reference/manifest.json.
import { captureResourceFields } from '../data/ResourceRequest.js';
import { Tonemapper, validateTonemapper } from './Tonemapper.js';
import type { HdrConfigurationSnapshot, UnrealHdrConfiguration, UnrealHdrGrade } from './HdrTypes.js';

const rootFields = new Set(['enabled', 'pipeline', 'cesium', 'unreal']);
const cesiumFields = new Set(['tonemapper', 'exposure', 'gamma', 'white', 'daylightGrade']);
const unrealFields = new Set(['exposure', 'whiteBalance', 'film', 'colorGrading', 'gamut', 'output']);
const exposureFields = new Set([
  'mode',
  'physicalCamera',
  'fStop',
  'shutterSpeed',
  'iso',
  'lensAttenuation',
  'compensation',
]);
const whiteFields = new Set(['temperature', 'tint', 'temperatureWhiteBalance']);
const filmFields = new Set(['slope', 'toe', 'shoulder', 'blackClip', 'whiteClip', 'toneCurveAmount']);
const gradingFields = new Set([
  'global',
  'shadows',
  'midtones',
  'highlights',
  'shadowsMax',
  'highlightsMin',
  'highlightsMax',
]);
const gradeFields = new Set(['saturation', 'contrast', 'gamma', 'gain', 'offset']);
const gamutFields = new Set(['blueCorrection', 'expandGamut']);
const outputFields = new Set(['encoding', 'displayGamma', 'colorScale', 'overlay', 'polynomial', 'lutSize']);
const empty: Readonly<Record<string, unknown>> = Object.freeze({});
const ones = Object.freeze([1, 1, 1, 1]);
const zeros = Object.freeze([0, 0, 0, 0]);
const grade: UnrealHdrGrade = Object.freeze({
  saturation: ones,
  contrast: ones,
  gamma: ones,
  gain: ones,
  offset: zeros,
});
const defaults: HdrConfigurationSnapshot = Object.freeze({
  enabled: false,
  pipeline: 'unreal',
  cesium: Object.freeze({
    tonemapper: Tonemapper.PBR_NEUTRAL,
    exposure: 1,
    gamma: 2.2,
    daylightGrade: 0,
    white: Object.freeze([1, 1, 1]),
  }),
  unreal: Object.freeze({
    exposure: Object.freeze({
      mode: 'manual',
      physicalCamera: false,
      fStop: 11,
      shutterSpeed: 125,
      iso: 100,
      lensAttenuation: 0.78,
      compensation: 0,
    }),
    whiteBalance: Object.freeze({ temperature: 6500, tint: 0, temperatureWhiteBalance: true }),
    film: Object.freeze({
      slope: 0.88,
      toe: 0.55,
      shoulder: 0.26,
      blackClip: 0,
      whiteClip: 0.04,
      toneCurveAmount: 1,
    }),
    colorGrading: Object.freeze({
      global: grade,
      shadows: grade,
      midtones: grade,
      highlights: grade,
      shadowsMax: 0.09,
      highlightsMin: 0.5,
      highlightsMax: 1,
    }),
    gamut: Object.freeze({ blueCorrection: 0.6, expandGamut: 1 }),
    output: Object.freeze({
      encoding: 'srgb',
      displayGamma: 2.2,
      colorScale: Object.freeze([1, 1, 1]),
      overlay: zeros,
      polynomial: Object.freeze([0, 1, 0]),
      lutSize: 32,
    }),
  }),
});

/** Closed dual-HDR configuration owner; only mutation boundaries validate, clone or compare values. Stable readers return an existing snapshot. */
export class HdrConfiguration {
  revision = 0;
  private _snapshot: HdrConfigurationSnapshot;
  /**
   * @param value Initial plain partial configuration; omitted fields restore the original defaults.
   * @throws TypeError/RangeError for invalid external input.
   */
  constructor(value: unknown = {}) {
    this._snapshot = HdrConfiguration.normalize(value);
  }
  /** Capture and normalize external full data or a patch, preserving original default/range and group-sharing semantics.
   * @param value Newly received closed HDR data record; explicit undefined and accessors are rejected.
   * @param previous Already normalized immutable snapshot for patch semantics; omission means full replacement against defaults.
   * @returns Complete deep immutable config, without GPU state or exposure computation.
   * @throws TypeError/RangeError for malformed/unsupported or unrepresentable input, without changing an owner.
   */
  static normalize(value: unknown, previous: HdrConfigurationSnapshot = defaults): HdrConfigurationSnapshot {
    const raw = _group(value, rootFields, 'HDR');
    const c = _group(raw.cesium, cesiumFields, 'cesium');
    const pc = previous.cesium;
    const tonemapper = c.tonemapper === undefined ? pc.tonemapper : c.tonemapper;
    if (!validateTonemapper(tonemapper)) {
      throw new TypeError('Unsupported Cesium tonemapper.');
    }
    const daylightGrade = _number(c.daylightGrade, pc.daylightGrade ?? 0, 0, 'daylightGrade');
    if (daylightGrade > 1) {
      throw new RangeError('HDR daylight grade must be between 0 and 1.');
    }
    const cesium = _share(
      {
        tonemapper,
        exposure: _number(c.exposure, pc.exposure, 0, 'exposure'),
        gamma: _number(c.gamma, pc.gamma, Number.MIN_VALUE, 'gamma'),
        daylightGrade,
        white: _vector(c.white, pc.white, Number.MIN_VALUE),
      },
      pc
    );
    if (!Number.isFinite(Math.fround(1 / cesium.gamma))) {
      throw new RangeError('HDR inverse gamma must be finite f32.');
    }
    const pipeline = raw.pipeline === undefined ? previous.pipeline : raw.pipeline;
    if (pipeline !== 'cesium' && pipeline !== 'unreal') {
      throw new TypeError('Unknown HDR pipeline.');
    }
    return _share(
      {
        enabled: _boolean(raw.enabled, previous.enabled),
        pipeline,
        cesium,
        unreal: raw.unreal === undefined ? previous.unreal : _unreal(raw.unreal, previous.unreal),
      },
      previous
    );
  }
  /**
   * @returns Existing deep immutable requested data; no allocation, validation or serialization.
   */
  getSnapshot(): HdrConfigurationSnapshot {
    return this._snapshot;
  }
  /**
   * @param patch New partial fields; omission preserves current values.
   * @returns Whether a new revision was published.
   * @throws TypeError/RangeError before publication on invalid input.
   */
  update(patch: unknown): boolean {
    return this.adopt(HdrConfiguration.normalize(patch, this._snapshot));
  }
  /**
   * @param value Complete replacement input; omission restores defaults.
   * @returns Whether a new revision was published.
   * @throws TypeError/RangeError before publication on invalid input.
   */
  replace(value: unknown): boolean {
    return this.adopt(HdrConfiguration.normalize(value));
  }
  /**
   * @internal Adopt an already boundary-normalized immutable snapshot without repeating its validation.
   * @param snapshot Actual complete validated value, never an unchecked wire object.
   * @returns Whether any field changed; unchanged subtrees and no-op root identities are retained.
   */
  adopt(snapshot: HdrConfigurationSnapshot): boolean {
    const next = _retain(snapshot, this._snapshot);
    if (next === this._snapshot) {
      return false;
    }
    this._snapshot = next;
    this.revision++;
    return true;
  }
  /**
   * @param left Complete validated snapshot.
   * @param right Complete validated snapshot.
   * @returns Value equality at a configuration boundary; never call for frame polling.
   */
  static equals(left: HdrConfigurationSnapshot, right: HdrConfigurationSnapshot): boolean {
    return _equal(left, right);
  }
}

/**
 * @private Capture one newly received named group.
 * @param value Partial external record.
 * @param fields Closed schema keys.
 * @param name Error context.
 * @returns Detached data properties or the shared empty group.
 * @throws TypeError for unknown/undefined/accessor fields.
 */
function _group(
  value: unknown,
  fields: ReadonlySet<string>,
  name: string
): Readonly<Record<string, unknown>> {
  if (value === undefined) {
    return empty;
  }
  const raw = captureResourceFields(value, fields, name);
  for (const key of Object.keys(raw)) {
    if (raw[key] === undefined) {
      throw new TypeError(`Unsupported or undefined ${name}.${key}.`);
    }
  }
  return raw;
}
/**
 * @private Validate a supplied scalar once.
 * @param value External number.
 * @param minimum Inclusive bound.
 * @param name Error context.
 * @returns Finite f32-compatible scalar.
 * @throws RangeError for invalid or positive-underflow values.
 */
function _scalar(value: unknown, minimum: number, name: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isFinite(Math.fround(value)) ||
    value < minimum ||
    (minimum > 0 && Math.fround(value) <= 0)
  ) {
    throw new RangeError(`Invalid HDR ${name}.`);
  }
  return value;
}
/**
 * @private Select only at an external mutation boundary.
 * @param value Optional supplied scalar.
 * @param previous Existing/default value.
 * @param minimum Inclusive bound.
 * @param name Error context.
 * @returns Supplied admitted number or existing value.
 * @throws RangeError for malformed input.
 */
function _number(value: unknown, previous: number, minimum: number, name: string): number {
  return value === undefined ? previous : _scalar(value, minimum, name);
}
/**
 * @private
 * @param value Optional supplied switch.
 * @param previous Existing/default switch.
 * @returns Selected boolean.
 * @throws TypeError for a nonboolean supplied value.
 */
function _boolean(value: unknown, previous: boolean): boolean {
  if (value === undefined) {
    return previous;
  }
  if (typeof value !== 'boolean') {
    throw new TypeError('HDR switches must be boolean.');
  }
  return value;
}
/**
 * @private Capture a dense plain numeric vector without executing indexed accessors.
 * @param value New external array, or omitted.
 * @param previous Existing vector fixing its exact length.
 * @param minimum Inclusive component bound.
 * @returns Old identity for equal values or a detached frozen array.
 * @throws RangeError for holes/accessors/shape or invalid finite-f32 components.
 */
function _vector(value: unknown, previous: readonly number[], minimum = -Infinity): readonly number[] {
  if (value === undefined) {
    return previous;
  }
  if (!Array.isArray(value) || value.length !== previous.length) {
    throw new RangeError('Invalid HDR component vector.');
  }
  const next: number[] = [];
  let equal = true;
  for (let index = 0; index < previous.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(value, index);
    if (entry === undefined || !Object.hasOwn(entry, 'value')) {
      throw new RangeError('Invalid HDR component vector.');
    }
    const component = _scalar(entry.value, minimum, 'component vector');
    next.push(component);
    equal &&= component === previous[index];
  }
  return equal ? previous : Object.freeze(next);
}
/**
 * @private
 * @param value Newly assembled closed-schema group.
 * @param previous Same typed immutable group.
 * @returns Previous identity if all fields are unchanged, otherwise a frozen replacement.
 */
function _share<T extends object>(value: T, previous: T): T {
  for (const key of Object.keys(value) as (keyof T)[]) {
    if (value[key] !== previous[key]) {
      return Object.freeze(value);
    }
  }
  return previous;
}
/**
 * @private Compare normalized schema members recursively; fixed schema depth terminates at finite scalar leaves.
 * @param left Validated member.
 * @param right Same-schema validated member.
 * @returns Exact value equality, used only during mutation.
 */
function _equal(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) {
    return false;
  }
  for (const key of keys) {
    if (!_equal(a[key], b[key])) {
      return false;
    }
  }
  return true;
}
/**
 * @private Retain equal immutable subtrees after full wire replacement; the closed schema bounds recursion and arrays terminate as complete leaves.
 * @param value Already normalized new member.
 * @param previous Matching old member.
 * @returns New immutable member with equal groups retaining old identities.
 */
function _retain<T>(value: T, previous: T): T {
  if (_equal(value, previous)) {
    return previous;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const a = value as Record<string, unknown>;
  const b = previous as Record<string, unknown>;
  let result: Record<string, unknown> | undefined;
  // A candidate normalized against the current snapshot already has canonical
  // children. Keep that candidate's own identity; clone only when a wire/full
  // replacement actually needs a child swapped for an existing shared node.
  for (const key of Object.keys(a)) {
    const retained = _retain(a[key], b[key]);
    if (retained !== a[key]) {
      result ??= { ...a };
      result[key] = retained;
    }
  }
  return result === undefined ? value : (Object.freeze(result) as T);
}
/**
 * @private
 * @param input New partial grade.
 * @param previous Immutable prior RGB/master vectors.
 * @returns Validated shared/frozen grade.
 * @throws TypeError/RangeError for invalid new values.
 */
function _grade(input: unknown, previous: UnrealHdrGrade): UnrealHdrGrade {
  const v = _group(input, gradeFields, 'colorGrading');
  return _share(
    {
      saturation: _vector(v.saturation, previous.saturation, 0),
      contrast: _vector(v.contrast, previous.contrast, 1e-6),
      gamma: _vector(v.gamma, previous.gamma, 1e-6),
      gain: _vector(v.gain, previous.gain),
      offset: _vector(v.offset, previous.offset),
    },
    previous
  );
}
/**
 * @private Normalize only declared manual SDR data; no UE color/exposure algorithm is evaluated here.
 * @param input New partial named UE groups.
 * @param previous Actual immutable prior UE configuration.
 * @returns Complete frozen settings sharing unchanged groups.
 * @throws TypeError/RangeError for unsupported branches or invalid field/range combinations.
 */
function _unreal(input: unknown, previous: UnrealHdrConfiguration): UnrealHdrConfiguration {
  const v = _group(input, unrealFields, 'unreal');
  const e = _group(v.exposure, exposureFields, 'unreal.exposure');
  const pe = previous.exposure;
  if (e.mode !== undefined && e.mode !== 'manual') {
    throw new RangeError('Only bounded manual HDR exposure is implemented.');
  }
  const exposure = _share(
    {
      mode: 'manual' as const,
      physicalCamera: _boolean(e.physicalCamera, pe.physicalCamera),
      fStop: _number(e.fStop, pe.fStop, 1e-6, 'fStop'),
      shutterSpeed: _number(e.shutterSpeed, pe.shutterSpeed, 1e-6, 'shutterSpeed'),
      iso: _number(e.iso, pe.iso, 1e-6, 'iso'),
      lensAttenuation: _number(e.lensAttenuation, pe.lensAttenuation, 0, 'lensAttenuation'),
      compensation: _number(e.compensation, pe.compensation, -100, 'compensation'),
    },
    pe
  );
  if (exposure.compensation > 100) {
    throw new RangeError('Only bounded manual HDR exposure is implemented.');
  }
  const w = _group(v.whiteBalance, whiteFields, 'unreal.whiteBalance');
  const pw = previous.whiteBalance;
  const whiteBalance = _share(
    {
      temperature: _number(w.temperature, pw.temperature, 1000, 'temperature'),
      tint: _number(w.tint, pw.tint, -1, 'tint'),
      temperatureWhiteBalance: _boolean(w.temperatureWhiteBalance, pw.temperatureWhiteBalance),
    },
    pw
  );
  if (whiteBalance.temperature > 15000 || whiteBalance.tint > 1) {
    throw new RangeError('Unsupported HDR white balance range.');
  }
  const f = _group(v.film, filmFields, 'unreal.film');
  const pf = previous.film;
  const film = _share(
    {
      slope: _number(f.slope, pf.slope, 1e-6, 'film.slope'),
      toe: _number(f.toe, pf.toe, 0, 'film.toe'),
      shoulder: _number(f.shoulder, pf.shoulder, 0, 'film.shoulder'),
      blackClip: _number(f.blackClip, pf.blackClip, 0, 'film.blackClip'),
      whiteClip: _number(f.whiteClip, pf.whiteClip, 0, 'film.whiteClip'),
      toneCurveAmount: _number(f.toneCurveAmount, pf.toneCurveAmount, 0, 'film.toneCurveAmount'),
    },
    pf
  );
  if (film.toe >= 1 + film.blackClip || film.shoulder >= 1 + film.whiteClip || film.toneCurveAmount > 1) {
    throw new RangeError('HDR film parameters create an invalid curve.');
  }
  const g = _group(v.colorGrading, gradingFields, 'unreal.colorGrading');
  const pg = previous.colorGrading;
  const colorGrading = _share(
    {
      global: _grade(g.global, pg.global),
      shadows: _grade(g.shadows, pg.shadows),
      midtones: _grade(g.midtones, pg.midtones),
      highlights: _grade(g.highlights, pg.highlights),
      shadowsMax: _number(g.shadowsMax, pg.shadowsMax, 1e-6, 'shadowsMax'),
      highlightsMin: _number(g.highlightsMin, pg.highlightsMin, 0, 'highlightsMin'),
      highlightsMax: _number(g.highlightsMax, pg.highlightsMax, 1e-6, 'highlightsMax'),
    },
    pg
  );
  if (colorGrading.highlightsMax <= colorGrading.highlightsMin) {
    throw new RangeError('HDR highlight range must be increasing.');
  }
  const a = _group(v.gamut, gamutFields, 'unreal.gamut');
  const pa = previous.gamut;
  const gamut = _share(
    {
      blueCorrection: _number(a.blueCorrection, pa.blueCorrection, 0, 'blueCorrection'),
      expandGamut: _number(a.expandGamut, pa.expandGamut, 0, 'expandGamut'),
    },
    pa
  );
  if (gamut.blueCorrection > 1) {
    throw new RangeError('blueCorrection must be in [0,1].');
  }
  const o = _group(v.output, outputFields, 'unreal.output');
  const po = previous.output;
  if ((o.encoding !== undefined && o.encoding !== 'srgb') || (o.lutSize !== undefined && o.lutSize !== 32)) {
    throw new RangeError('Only sRGB output with a 32-cube LUT is implemented.');
  }
  const output = _share(
    {
      encoding: 'srgb' as const,
      displayGamma: _number(o.displayGamma, po.displayGamma, 1e-6, 'displayGamma'),
      colorScale: _vector(o.colorScale, po.colorScale, 0),
      overlay: _vector(o.overlay, po.overlay, 0),
      polynomial: _vector(o.polynomial, po.polynomial),
      lutSize: 32 as const,
    },
    po
  );
  if (output.overlay[3]! > 1) {
    throw new RangeError('Only sRGB output with a 32-cube LUT is implemented.');
  }
  return _share({ exposure, whiteBalance, film, colorGrading, gamut, output }, previous);
}
