/**
 * Cloud v2 unified data-source firewall (`CloudStateSource`) and Storm-Relative trajectory interpolation.
 *
 * Enforces the cross-track physical & provenance invariants shared with `SceneWindHub`
 * (`docs/sceneWindCloudAlignment.md`):
 *   - Downstream rendering (`March`, `Light`, `Resolve`, `Hub`) consumes only standardized 3D working states
 *     and never branches on whether upstream data originated from 2D `.mzwx`, 3D WRF/MPAS/GFS, or AI NWP.
 *   - Explicit scientific provenance (`native | diagnosed | procedural`) is never silently misrepresented.
 *   - Explicit clear-sky validity (`validity = 'clear'`) overrides underlying global 2D layers so typhoon
 *     eyes are never erroneously filled in.
 *   - Vertical pressure velocity `omega (Pa/s, negative = ascent)` is strictly separated from geometric
 *     vertical velocity `w (m/s, positive = ascent)`.
 *   - Moving synoptic vortices use Storm-Relative Lagrangian endpoint alignment to eliminate Eulerian
 *     double-eye ghosting and eye-closure collapse.
 */

import type { Vec3Tuple } from '../geometry/CloudClipmapGeometry.js';

/** Scientific provenance of cloud water/ice fields. */
export type CloudProvenanceKind = 'native' | 'diagnosed' | 'procedural';

/** Explicit validity semantics for nested 3D/2D meteorological sources. */
export type CloudDataValidity = 'valid' | 'clear' | 'missing';

/** Explicit vertical velocity unit discriminator to prevent `omega (Pa/s)` vs `w (m/s)` sign/unit bugs. */
export type CloudVerticalVelocityKind = 'w_mps' | 'omega_pa_per_s';

/** Moving nested domain geographic footprint for an individual weather forecast timestamp. */
export interface MovingNestedDomainBounds {
  readonly domainId: string;
  readonly westDeg: number;
  readonly southDeg: number;
  readonly eastDeg: number;
  readonly northDeg: number;
  readonly stormCenterLonDeg?: number;
  readonly stormCenterLatDeg?: number;
}

/** Single validated temporal endpoint delivered into the dual-slot weather timeline. */
export interface CloudStateEndpoint {
  readonly datasetId: string;
  readonly validTimeMs: number;
  readonly provenance: CloudProvenanceKind;
  readonly sourceKind: 'mzwx_2d' | 'nwp_3d' | 'procedural';
  readonly validity: CloudDataValidity;
  readonly maxAltitudeMetres: number;
  readonly nestedDomain?: MovingNestedDomainBounds;
  readonly windAbsMaxMps?: number;
}

/** Dual-slot interpolation bracket `(slot0, slot1, alpha)` separated from high-speed playback display clock. */
export interface CloudTemporalBracket {
  readonly requestedTimeMs: number;
  readonly displayTimeMs: number;
  readonly availableTimeMs: number;
  readonly slot0: CloudStateEndpoint | undefined;
  readonly slot1: CloudStateEndpoint | undefined;
  readonly alpha: number;
  readonly isPreviewCoarse: boolean;
}

/** Abstract firewall interface implemented by 2D `.mzwx`, future 3D NWP, and procedural weather providers. */
export interface CloudStateSource {
  readonly sourceId: string;
  readonly provenance: CloudProvenanceKind;
  readonly maxAltitudeMetres: number;
  getBracket(requestedTimeMs: number): CloudTemporalBracket;
}

/** Standard gravity constant (`m/s^2`) for hydrostatic `omega -> w` conversion. */
const STANDARD_GRAVITY_MPS2 = 9.80665;

/**
 * Hydrostatic conversion from isobaric vertical velocity `omega` (`Pa/s`, negative = ascent) to
 * geometric vertical velocity `w` (`m/s`, positive = ascent): `w = -omega / (rho * g)`.
 */
export function omegaPaPerSecToWMps(omegaPaPerSec: number, airDensityKgPerM3: number): number {
  if (!Number.isFinite(omegaPaPerSec) || !Number.isFinite(airDensityKgPerM3) || !(airDensityKgPerM3 > 0)) {
    throw new RangeError('omegaPaPerSec must be finite and airDensityKgPerM3 must be positive.');
  }
  return -omegaPaPerSec / (airDensityKgPerM3 * STANDARD_GRAVITY_MPS2);
}

/**
 * Convert an explicitly tagged vertical velocity sample into geometric `w (m/s, positive upward)`.
 */
export function normalizeVerticalVelocityMps(
  value: number,
  kind: CloudVerticalVelocityKind,
  airDensityKgPerM3 = 1.0
): number {
  if (!Number.isFinite(value)) {
    throw new RangeError('Vertical velocity must be finite.');
  }
  return kind === 'w_mps' ? value : omegaPaPerSecToWMps(value, airDensityKgPerM3);
}

/**
 * Resolve effective cloud coverage when combining an authoritative nested source (e.g. typhoon eyewall
 * or high-res regional model) with an underlying coarse global 2D layer.
 * `validity === 'clear'` enforces highest-priority clear-sky override (`0.0`) so background global maps
 * never refill a resolved typhoon eye.
 */
export function compositeAuthoritativeValidity(
  globalValue: number,
  nestedValue: number,
  nestedValidity: CloudDataValidity,
  featherWeight: number
): number {
  const w = Math.max(0, Math.min(1, featherWeight));
  if (nestedValidity === 'missing' || w <= 0) {
    return globalValue;
  }
  const target = nestedValidity === 'clear' ? 0.0 : nestedValue;
  return globalValue * (1 - w) + target * w;
}

export interface StormRelativeSamplePair {
  /** Sample position in endpoint 0's local frame (metres). */
  readonly pos0: readonly [number, number];
  /** Sample position in endpoint 1's local frame (metres). */
  readonly pos1: readonly [number, number];
  /** Interpolated storm center at `alpha` (metres). */
  readonly center: readonly [number, number];
}

/**
 * Compute Storm-Relative Lagrangian lookup positions for a moving vortex whose center translates from
 * `center0` to `center1` across `[0, 1]`. Eliminates Eulerian double-eye ghosting and eye collapse
 * when storm displacement exceeds eye radius (validated in Gate 0 G0-3: 94.57% -> 0.00% error).
 */
export function computeStormRelativeSampleCoords(
  queryXY: readonly [number, number],
  center0: readonly [number, number],
  center1: readonly [number, number],
  alpha: number
): StormRelativeSamplePair {
  const t = Math.max(0, Math.min(1, alpha));
  const cx = center0[0] + (center1[0] - center0[0]) * t;
  const cy = center0[1] + (center1[1] - center0[1]) * t;
  const relX = queryXY[0] - cx;
  const relY = queryXY[1] - cy;
  return {
    pos0: [center0[0] + relX, center0[1] + relY],
    pos1: [center1[0] + relX, center1[1] + relY],
    center: [cx, cy],
  };
}

/**
 * Spherical linear interpolation (SLERP) of a synoptic storm center on the unit sphere in Float64,
 * preserving great-circle track accuracy without equirectangular antimeridian or polar distortion.
 */
export function interpolateStormCenterUnitSphere(
  dir0: Vec3Tuple,
  dir1: Vec3Tuple,
  alpha: number
): [number, number, number] {
  const t = Math.max(0, Math.min(1, alpha));
  const dot = Math.max(-1, Math.min(1, dir0[0] * dir1[0] + dir0[1] * dir1[1] + dir0[2] * dir1[2]));
  const omega = Math.acos(dot);
  if (omega < 1e-10) {
    const x = dir0[0] + (dir1[0] - dir0[0]) * t;
    const y = dir0[1] + (dir1[1] - dir0[1]) * t;
    const z = dir0[2] + (dir1[2] - dir0[2]) * t;
    const inv = 1 / Math.hypot(x, y, z);
    return [x * inv, y * inv, z * inv];
  }
  const sinOmega = Math.sin(omega);
  const w0 = Math.sin((1 - t) * omega) / sinOmega;
  const w1 = Math.sin(t * omega) / sinOmega;
  return [dir0[0] * w0 + dir1[0] * w1, dir0[1] * w0 + dir1[1] * w1, dir0[2] * w0 + dir1[2] * w1];
}

/**
 * Dual-slot streaming weather timeline manager that separates `requestedTime`, `displayTime`, and
 * `availableTime` for tear-free high-speed 4D forecast playback (`60x–3600x`).
 */
export class DualSlotCloudStateSource implements CloudStateSource {
  private _slot0: CloudStateEndpoint | undefined;
  private _slot1: CloudStateEndpoint | undefined;
  private _availableTimeMs = 0;

  constructor(
    readonly sourceId: string,
    private _provenance: CloudProvenanceKind = 'procedural',
    private _maxAltitudeMetres = 19968.0
  ) {}

  get provenance(): CloudProvenanceKind {
    return this._provenance;
  }

  get maxAltitudeMetres(): number {
    return this._maxAltitudeMetres;
  }

  setEndpoints(slot0: CloudStateEndpoint | undefined, slot1?: CloudStateEndpoint | undefined): void {
    this._slot0 = slot0;
    this._slot1 = slot1;
    const primary = slot1 ?? slot0;
    if (primary !== undefined) {
      this._provenance = primary.provenance;
      this._maxAltitudeMetres = primary.maxAltitudeMetres;
      this._availableTimeMs = primary.validTimeMs;
    }
  }

  getBracket(requestedTimeMs: number, playbackSpeedFactor = 1.0): CloudTemporalBracket {
    if (this._slot0 === undefined) {
      return {
        requestedTimeMs,
        displayTimeMs: requestedTimeMs,
        availableTimeMs: this._availableTimeMs,
        slot0: undefined,
        slot1: undefined,
        alpha: 0,
        isPreviewCoarse: playbackSpeedFactor >= 60.0,
      };
    }
    if (this._slot1 === undefined || this._slot1.validTimeMs <= this._slot0.validTimeMs) {
      return {
        requestedTimeMs,
        displayTimeMs: this._slot0.validTimeMs,
        availableTimeMs: this._slot0.validTimeMs,
        slot0: this._slot0,
        slot1: undefined,
        alpha: 0,
        isPreviewCoarse: playbackSpeedFactor >= 60.0,
      };
    }
    const span = this._slot1.validTimeMs - this._slot0.validTimeMs;
    const clampedDisplay = Math.max(
      this._slot0.validTimeMs,
      Math.min(this._slot1.validTimeMs, requestedTimeMs)
    );
    const alpha = (clampedDisplay - this._slot0.validTimeMs) / span;
    return {
      requestedTimeMs,
      displayTimeMs: clampedDisplay,
      availableTimeMs: this._slot1.validTimeMs,
      slot0: this._slot0,
      slot1: this._slot1,
      alpha,
      isPreviewCoarse: playbackSpeedFactor >= 60.0,
    };
  }
}
