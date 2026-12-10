// Numerical body adapted from accepted Cesium atmosphere renderer (Apache-2.0).
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';
import type { AtmosphereView, AtmosphereLight } from './AtmosphereView.js';
import { getAtmosphereAerialDepthRange } from './AtmosphereCoordinates.js';
export const vectorMembers = [
  'radii',
  'rayleigh',
  'mieScatter',
  'mieExtinction',
  'absorption',
  'ozone',
  'groundAlbedo',
  'observer',
  'mapScale',
  'localUp',
  'localX',
  'localY',
  'sunDirectionLux',
  'sunColor',
  'moonDirectionLux',
  'moonColor',
  'viewport',
  'dispatch',
  'display',
  'colorBalance',
  'displayOptions',
  'background',
  'solarGlow',
  'aerialPerspective',
] as const;
type VectorMember = (typeof vectorMembers)[number];
export type AtmosphereUniformValues = Record<Exclude<VectorMember, 'viewport'>, number[]> & {
  viewport: readonly number[];
  inverseProjection: readonly number[];
  inverseViewRotation: readonly number[];
};
const identity = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
/**
 * @private Write one retained vec4 workspace without an intermediate array.
 */
function _writeVector4(target: number[], x: number, y: number, z: number, w: number): void {
  target[0] = x;
  target[1] = y;
  target[2] = z;
  target[3] = w;
}

/** Maps an admitted physical light direction into the atmosphere coordinate basis.
 * @param {number[]} target Existing direction/lux vec4.
 * @param {number[]} direction Validated nonzero physical light direction.
 * @param {number[]} scale Captured positive ellipsoid scale.
 * @param {number} lux Original illuminance.
 * @returns {void} Preserves the original component multiplication and normalization order.
 * @private
 */
function _writeMappedDirection(
  target: number[],
  direction: readonly number[],
  scale: readonly number[],
  lux: number
): void {
  const x = direction[0]! * scale[0]!;
  const y = direction[1]! * scale[1]!;
  const z = direction[2]! * scale[2]!;
  const length = Math.hypot(x, y, z);
  _writeVector4(target, x / length, y / length, z / length, lux);
}

/** Chooses half-float storage units without letting fully shadowed sunlight
 * consume the lunar mantissa. No source lux or scattering term is changed.
 * @param {object} resolved Validated km medium and fixed MS texture dimensions.
 * @param {object} view Captured observer, mapScale, matrices and projection kind.
 * @param {object} light Solar flag and unmodified solar/lunar illuminanceLux.
 * @param {number[]} direction Unit solar direction in the same mapped sphere.
 * @returns {number} Positive storage-only lux scale, independent of exposure.
 * @throws {Error} None; captures and medium have already passed their boundaries.
 * @private
 */
function _getAerialStorageScale(
  resolved: ResolvedAtmosphere,
  view: AtmosphereView,
  light: AtmosphereLight,
  direction: readonly number[]
): number {
  let solarLux = light.illuminanceLux;
  const radius = Math.hypot(...view.observer);
  let lateral = 0;
  if (view.orthographic) {
    const m = view.inverseProjection;
    // Every orthographic origin lies inside this conservative corner ball.
    for (let x = -1; x <= 1; x += 2) {
      for (let y = -1; y <= 1; y += 2) {
        const w = m[3]! * x + m[7]! * y + m[11]! + m[15]!;
        const px = (m[0]! * x + m[4]! * y + m[8]! + m[12]!) / w;
        const py = (m[1]! * x + m[5]! * y + m[9]! + m[13]!) / w;
        lateral = Math.max(lateral, Math.hypot(px, py) * Math.max(...view.mapScale));
      }
    }
  }
  const bottom = resolved.km.bottomRadius;
  const shellAngle = Math.acos(bottom / (bottom + resolved.km.atmosphereHeight));
  if (light.solar && lateral < radius && 3 * shellAngle < Math.PI / 2) {
    // A visible AP point is within observer-tangent + shell-tangent angles.
    // An MS source can reach another visible shell point (two more tangents)
    // that itself sees the Sun (one tangent). Include the upper bilinear MS
    // neighbour, so a coarse LUT cannot reintroduce a sunlit node at night.
    const width = resolved.quality.multipleScattering[0];
    const u = (1 - Math.sqrt(Math.sin(3 * shellAngle))) * 0.5;
    const lastDarkNode = Math.floor(u * (width - 1));
    const msAngle = Math.asin((1 - (2 * lastDarkNode) / (width - 1)) ** 2);
    const reach =
      Math.asin(lateral / radius) +
      Math.acos(Math.min(1, bottom / (radius + lateral))) +
      shellAngle +
      msAngle;
    const cosine =
      (view.observer[0]! * direction[0]!) / radius +
      (view.observer[1]! * direction[1]!) / radius +
      (view.observer[2]! * direction[2]!) / radius;
    if (reach < Math.PI / 2 && Math.acos(Math.max(-1, Math.min(1, cosine))) > Math.PI / 2 + reach + 1e-5) {
      solarLux = 0;
    }
  }
  return Math.max(solarLux, light.moonIlluminanceLux, 1e-6);
}

/** Packs physical km/lux values separately from display and independently scaled bodies.
 * Modification: Codex, 2026-10-10 — pack the explicit solar-source vec4, not spare fields.
 * Modification: Codex, 2026-10-10 — capture a shared physical AP depth lattice,
 * including orthographic lateral origins and the full real orbital medium interval.
 * Modification: Codex, 2026-10-10 — exclude only proven fully shadowed solar
 * source from storage normalization; retain its original physical lux input.
 * Modification: Codex, 2026-10-23 — optional retained storage eliminates frame-time
 * vector/container creation. Callers without result still receive independent values.
 * @param {object} resolved Validated medium/quality request.
 * @param {object} [view] Float64 captured original view.
 * @param {object} [light] Original immutable NaturalLightingState snapshot.
 * @param {object} [result] Owner-private packing workspace with existing vec4 fields.
 * @returns {object} Complete authoritative uniform values, never native resources.
 */
export function createAtmosphereUniformValues(
  resolved: ResolvedAtmosphere,
  view?: AtmosphereView,
  light?: AtmosphereLight,
  result?: AtmosphereUniformValues
): AtmosphereUniformValues {
  const p = resolved.km;
  const values =
    result ??
    (Object.fromEntries(
      vectorMembers.map((name) => [name, [0, 0, 0, 0]])
    ) as unknown as AtmosphereUniformValues);
  _writeVector4(
    values.radii,
    p.bottomRadius,
    p.bottomRadius + p.atmosphereHeight,
    p.rayleighScaleHeight,
    p.mieScaleHeight
  );
  _writeVector4(
    values.rayleigh,
    p.rayleighScattering[0],
    p.rayleighScattering[1],
    p.rayleighScattering[2],
    p.mieAnisotropy
  );
  _writeVector4(values.mieScatter, p.mieScattering[0], p.mieScattering[1], p.mieScattering[2], 0);
  _writeVector4(values.mieExtinction, p.mieExtinction[0], p.mieExtinction[1], p.mieExtinction[2], 0);
  _writeVector4(
    values.absorption,
    p.absorptionExtinction[0],
    p.absorptionExtinction[1],
    p.absorptionExtinction[2],
    0
  );
  _writeVector4(values.ozone, p.ozoneLowerHeight, p.ozonePeakHeight, p.ozoneUpperHeight, 0);
  _writeVector4(values.groundAlbedo, p.groundAlbedo[0], p.groundAlbedo[1], p.groundAlbedo[2], 0);
  if (resolved.solarGlow) {
    _writeVector4(
      values.solarGlow,
      resolved.solarGlow.strength,
      resolved.solarGlow.radiusScale,
      resolved.solarGlow.softness,
      resolved.solarGlow.edgeStrength
    );
  }
  values.inverseProjection = identity;
  values.inverseViewRotation = identity;
  if (view) {
    _writeVector4(
      values.aerialPerspective,
      getAtmosphereAerialDepthRange(view, p),
      resolved.qualityID === 'low' ? 0 : 1,
      0.18,
      resolved.quality.horizonPerspective ? 1 : 0
    );
    _writeVector4(values.observer, view.observer[0]!, view.observer[1]!, view.observer[2]!, view.height);
    _writeVector4(
      values.mapScale,
      view.mapScale[0]!,
      view.mapScale[1]!,
      view.mapScale[2]!,
      light?.solar ? 1 : 0
    );
    _writeVector4(values.localUp, view.up[0]!, view.up[1]!, view.up[2]!, 0);
    _writeVector4(values.localX, view.tangentX[0]!, view.tangentX[1]!, view.tangentX[2]!, 0);
    _writeVector4(values.localY, view.tangentY[0]!, view.tangentY[1]!, view.tangentY[2]!, 0);
    values.viewport = view.viewport;
    values.inverseProjection = view.inverseProjection;
    values.inverseViewRotation = view.inverseViewRotation;
    _writeVector4(
      values.displayOptions,
      resolved.color.contrast,
      1,
      view.orthographic ? 1 : 0,
      (resolved.weatherAirScale ?? 1) - 1
    );
  }
  if (light && view) {
    _writeMappedDirection(values.sunDirectionLux, light.direction, view.mapScale, light.illuminanceLux);
    _writeVector4(values.sunColor, light.color[0]!, light.color[1]!, light.color[2]!, light.solar ? 1 : 0);
    if (light.moonIlluminanceLux > 0) {
      _writeMappedDirection(
        values.moonDirectionLux,
        light.moonDirection,
        view.mapScale,
        light.moonIlluminanceLux
      );
    } else {
      _writeVector4(values.moonDirectionLux, 0, 0, 1, light.moonIlluminanceLux);
    }
    const moonPosition = light.moonPosition;
    const moonDistance =
      light.moonDirectional || moonPosition === undefined || light.moonIlluminanceLux <= 0
        ? 0
        : Math.hypot(
            moonPosition[0]! * view.mapScale[0]!,
            moonPosition[1]! * view.mapScale[1]!,
            moonPosition[2]! * view.mapScale[2]!
          );
    _writeVector4(
      values.moonColor,
      light.moonColor[0]!,
      light.moonColor[1]!,
      light.moonColor[2]!,
      moonDistance
    );
    values.aerialPerspective[3] = _getAerialStorageScale(resolved, view, light, values.sunDirectionLux);
  }
  _writeVector4(
    values.colorBalance,
    resolved.color.whiteBalance[0],
    resolved.color.whiteBalance[1],
    resolved.color.whiteBalance[2],
    resolved.color.saturation
  );
  return values;
}
