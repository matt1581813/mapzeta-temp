// Adapted from accepted Cesium atmosphere configuration (Apache-2.0).
import { Event } from '@cesium/core';
import { captureResourceFields } from '../data/ResourceRequest.js';
import {
  atmosphereQualities,
  deriveAtmosphereParameters,
  resolveAtmosphereParameters,
  readAtmosphereVector,
} from './AtmosphereParameters.js';
import { getAtmosphereStyle } from './AtmosphereStyles.js';
import type {
  AtmosphereColor,
  AtmosphereQualityId,
  AtmosphereSnapshot,
  ResolvedAtmosphere,
} from './AtmosphereTypes.js';

const fields = new Set(['enabled', 'style', 'quality', 'parameters', 'color']);
const colorFields = new Set(['whiteBalance', 'contrast', 'saturation', 'skyRadianceScale', 'spaceBackgroundScale']);

/** Immutable replacement owner. Config mutation owns validation/derivation; frames only borrow getResolved(). */
export default class AtmosphereConfiguration {
  revision = 0;
  readonly changed = new Event<(snapshot: AtmosphereSnapshot) => void>();
  private _snapshot: AtmosphereSnapshot;
  private _resolved: ResolvedAtmosphere;
  private _key: string;
  /**
   * @returns Disabled standardEarth/standard configuration; construction raises no event.
   */
  constructor() {
    this._snapshot = AtmosphereConfiguration.normalize({});
    this._resolved = AtmosphereConfiguration.resolve(this._snapshot);
    this._key = JSON.stringify(this._snapshot);
  }
  /** Capture exact supported settings at the public/Worker ingress.
   * @param input Complete replacement: enabled/style/quality, explicit SI parameters and color overrides.
   * @returns Detached immutable supported snapshot, including default scalar fields.
   * @throws TypeError for malformed, unsupported or GPU-unrepresentable input; no owner is modified.
   */
  static normalize(input: unknown): AtmosphereSnapshot {
    const raw = captureResourceFields(input, fields, 'atmosphere configuration');
    const enabled = raw.enabled === undefined ? false : raw.enabled;
    const style = raw.style === undefined ? 'standardEarth' : raw.style;
    const quality = raw.quality === undefined ? 'standard' : raw.quality;
    if (
      typeof enabled !== 'boolean' ||
      typeof style !== 'string' ||
      typeof quality !== 'string' ||
      !Object.hasOwn(atmosphereQualities, quality)
    ) {
      throw new TypeError('Invalid atmosphere enabled/style/quality.');
    }
    const physics = resolveAtmosphereParameters(style, raw.parameters === undefined ? {} : raw.parameters);
    const parameters: Record<string, unknown> = {};
    // The returned public record retains explicit overrides, not resolved preset defaults.
    // Reuse already admitted detached values; no second array/physics parser runs here.
    const supplied = raw.parameters as Record<string, unknown> | undefined;
    if (supplied !== undefined) {
      for (const name of Object.keys(physics.parameters) as (keyof typeof physics.parameters)[]) {
        if (Object.hasOwn(supplied, name)) {
          parameters[name] = physics.parameters[name];
        }
      }
    }
    const values = captureResourceFields(
      raw.color === undefined ? {} : raw.color,
      colorFields,
      'atmosphere color'
    );
    const color: { -readonly [K in keyof AtmosphereColor]?: AtmosphereColor[K] } = {};
    for (const name of ['whiteBalance', 'skyRadianceScale'] as const) {
      if (values[name] === undefined) continue;
      const triple = readAtmosphereVector(values[name], 'atmosphere ' + name);
      if (triple.some((value) => value < 0 || value > 16)) {
        throw new TypeError('Invalid atmosphere ' + name + '.');
      }
      color[name] = triple;
    }
    for (const name of ['contrast', 'saturation', 'spaceBackgroundScale'] as const) {
      const value = values[name];
      if (value === undefined) {
        continue;
      }
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        Object.is(value, -0) ||
        value < 0 ||
        value > (name === 'spaceBackgroundScale' ? 1 : 16) ||
        (name === 'contrast' && Math.fround(value) < 2 ** -126)
      ) {
        throw new TypeError(`Invalid atmosphere color ${name}.`);
      }
      color[name] = value;
    }
    return Object.freeze({
      enabled,
      style,
      quality: quality as AtmosphereQualityId,
      parameters: Object.freeze(parameters),
      color: Object.freeze(color),
    }) as AtmosphereSnapshot;
  }
  /** Publish explicit/derived settings together before notifying subscribers.
   * @param input New complete replacement; equal values retain the original snapshots and revision.
   * @returns Whether configuration changed.
   * @throws TypeError for invalid input; resolution failures retain all previous owner state.
   */
  update(input: unknown): boolean {
    const next = AtmosphereConfiguration.normalize(input);
    const key = JSON.stringify(next);
    if (key === this._key) {
      return false;
    }
    const resolved = AtmosphereConfiguration.resolve(next);
    this._snapshot = next;
    this._resolved = resolved;
    this._key = key;
    this.revision++;
    this.changed.raiseEvent(next);
    return true;
  }
  /**
   * @returns Current immutable public replacement; no copy or validation occurs.
   */
  getSnapshot(): AtmosphereSnapshot {
    return this._snapshot;
  }
  /**
   * @returns Current immutable derived values, retained by identity until actual configuration changes.
   */
  getResolved(): ResolvedAtmosphere {
    return this._resolved;
  }
  /** Derive a configuration already admitted by normalize, without repeating physical input checks.
   * @param snapshot Frozen supported settings owned by the entry boundary.
   * @returns Frozen SI/km physics, quality and independent medium/T/source/display dependencies.
   * @throws TypeError if a caller bypasses the admitted style contract.
   */
  static resolve(snapshot: AtmosphereSnapshot): ResolvedAtmosphere {
    const physics = deriveAtmosphereParameters(snapshot.style, snapshot.parameters);
    const quality = atmosphereQualities[snapshot.quality];
    const style = getAtmosphereStyle(snapshot.style);
    return Object.freeze({
      ...physics,
      enabled: snapshot.enabled,
      quality,
      qualityID: snapshot.quality,
      solarGlow: style.solarGlow,
      solarGlowKey: style.solarGlow.key,
      color: Object.freeze({ ...style.color, ...snapshot.color }),
      mediumKey: `${physics.mediumKey}|${snapshot.quality}|ms-height-square-horizon-square-fibonacci-${quality.multipleScattering[3]}`,
      transmittanceKey: `${physics.transmittanceKey}|${snapshot.quality}`,
    });
  }
}
