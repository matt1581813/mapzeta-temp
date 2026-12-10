import { captureResourceFields } from '../data/ResourceRequest.js';
import { readEllipsoidRadii } from '../data/EllipsoidTile.js';

/** Fine-grained controls for a celestial body's halo. */
export interface CelestialHaloOptions {
  /** Halo radius multiplier relative to the scaled disk. Range [0.1, 8], default 1. */
  readonly scale?: number;
  /** Halo brightness multiplier. Range [0, 8], default 1. Zero disables the halo. */
  readonly intensity?: number;
}

/** Captured halo multipliers applied on the next rendered frame. */
export interface CelestialHaloConfiguration {
  readonly scale: number;
  readonly intensity: number;
}

/** An explicit solar object has native show=true; omitting the object requests no solar display instance. */
export interface SunOptions {
  readonly show?: boolean;
  /** Angular-radius multiplier. Range [0.1, 16], default 1 (astronomical size). */
  readonly scale?: number;
  /** Controls the analytic aureole and, when enabled, SunBloom. */
  readonly halo?: CelestialHaloOptions;
}
/** Lunar disk controls are separate from moonlight. Omitted textureUrl uses the bundled original moon image. */
export interface MoonOptions {
  readonly show?: boolean;
  readonly textureUrl?: string | undefined;
  readonly radii?: readonly [number, number, number];
  readonly onlySunLighting?: boolean;
  /** Visual radius multiplier applied to radii without reloading the texture. Range [0.1, 16], default 1. */
  readonly scale?: number;
  /** Controls the lunar corona. */
  readonly halo?: CelestialHaloOptions;
}
export interface SunConfiguration {
  readonly show: boolean;
  readonly scale: number;
  readonly halo: CelestialHaloConfiguration;
}
export interface MoonConfiguration {
  readonly show: boolean;
  readonly textureUrl: string | undefined;
  readonly radii: readonly [number, number, number];
  readonly onlySunLighting: boolean;
  readonly scale: number;
  readonly halo: CelestialHaloConfiguration;
}
const sunFields = new Set(['show', 'scale', 'halo']);
const moonFields = new Set(['show', 'textureUrl', 'radii', 'onlySunLighting', 'scale', 'halo']);
const haloFields = new Set(['scale', 'intensity']);
const defaultHalo = Object.freeze({ scale: 1, intensity: 1 });
const moonRadii = Object.freeze([1737400, 1737400, 1737400]);

/** Capture the actual requested solar instance once at the external environment boundary.
 * @param value Optional data-only solar object, with native show=true when present.
 * @returns Immutable instance configuration or undefined for no requested object.
 * @throws TypeError for executable/unsupported fields, invalid visibility or multipliers.
 */
export function readSunConfiguration(value: unknown): SunConfiguration | undefined {
  if (value === undefined) {
    return undefined;
  }
  const raw = captureResourceFields(value, sunFields, 'sun');
  return Object.freeze({
    show: _boolean(raw.show === undefined ? true : raw.show, 'sun.show'),
    scale: _multiplier(raw.scale, 0.1, 16, 'sun.scale'),
    halo: _readHaloConfiguration(raw.halo, 'sun.halo'),
  });
}
/** Capture original lunar source/ellipsoid/light controls at actual configuration ingress.
 * @param value Optional data-only Moon object; default texture remains undefined in messages and is resolved by its Scene owner.
 * @returns Captured immutable source/radii, without loading a texture or allocating a native resource.
 * @throws TypeError for executable/unsupported fields or invalid source, radii, booleans or multipliers.
 */
export function readMoonConfiguration(value: unknown): MoonConfiguration | undefined {
  if (value === undefined) {
    return undefined;
  }
  const raw = captureResourceFields(value, moonFields, 'moon');
  const textureUrl = raw.textureUrl;
  if (textureUrl !== undefined && (typeof textureUrl !== 'string' || textureUrl.length === 0)) {
    throw new TypeError('Moon textureUrl must be a nonempty URL string.');
  }
  return Object.freeze({
    show: _boolean(raw.show === undefined ? true : raw.show, 'moon.show'),
    textureUrl: textureUrl as string | undefined,
    radii: readEllipsoidRadii(raw.radii === undefined ? moonRadii : raw.radii),
    onlySunLighting: _boolean(
      raw.onlySunLighting === undefined ? true : raw.onlySunLighting,
      'moon.onlySunLighting'
    ),
    scale: _multiplier(raw.scale, 0.1, 16, 'moon.scale'),
    halo: _readHaloConfiguration(raw.halo, 'moon.halo'),
  });
}

function _readHaloConfiguration(value: unknown, path: string): CelestialHaloConfiguration {
  if (value === undefined) {
    return defaultHalo;
  }
  const raw = captureResourceFields(value, haloFields, path);
  return Object.freeze({
    scale: _multiplier(raw.scale, 0.1, 8, `${path}.scale`),
    intensity: _multiplier(raw.intensity, 0, 8, `${path}.intensity`),
  });
}

function _multiplier(value: unknown, minimum: number, maximum: number, path: string): number {
  if (value === undefined) {
    return 1;
  }
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    Object.is(value, -0) ||
    value < minimum ||
    value > maximum
  ) {
    throw new TypeError(`${path} must be a finite number in [${minimum}, ${maximum}].`);
  }
  return value;
}

/**
 * @private Only new configuration data reaches this fixed boolean reader; frame geometry consumes captured values.
 */
function _boolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw new TypeError(name + ' must be boolean.');
  }
  return value;
}
