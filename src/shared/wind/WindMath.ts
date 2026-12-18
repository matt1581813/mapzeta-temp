/**
 * Double-precision planetary wind kinematics and pole-safe coordinate math shared across
 * Resource Worker, Scene Worker (`SceneWindHub`), and CPU query/unit tests.
 *
 * Hard invariants:
 *   - All orbital/anchor math stays in Float64 ECEF.
 *   - Moving tangent frames use Rodrigues minimal-rotation parallel transport (zero 180-deg pole flip).
 *   - Cross-grid wind interpolation converts horizontal East/North components into ECEF 3D vectors first.
 *   - Spherical cyclone & Rossby evaluation never divide by `cos(lat)` at the poles.
 */

import type { WeatherStateRaster } from '../volume/WeatherExchangeFormat.js';
import type {
  NormalizedCycloneSource,
  NormalizedLocalVortexSource,
  NormalizedWindFieldConfiguration,
  Vec3Tuple,
  WindProvenanceInfo,
  WindSampleCpuResult,
  WindValidityState,
} from './WindFieldProtocol.js';

const WGS84_A = 6_378_137.0;
const WGS84_B = 6_356_752.314245179;
const WGS84_E2 = 1.0 - (WGS84_B * WGS84_B) / (WGS84_A * WGS84_A);
const EARTH_MEAN_RADIUS_M = 6_371_008.8;
const DEG_TO_RAD = Math.PI / 180.0;
const AIR_SCALE_HEIGHT_M = 8_500.0;

/** Orthonormal tangent basis (East/North/Up) expressed in WGS84 ECEF unit vectors. */
export interface WindTangentBasis {
  readonly east: Vec3Tuple;
  readonly north: Vec3Tuple;
  readonly up: Vec3Tuple;
  /** Geodetic latitude (radians) of the basis anchor. */
  readonly latitudeRad: number;
  /** Geodetic longitude (radians) of the basis anchor. */
  readonly longitudeRad: number;
  /** Ellipsoidal altitude (metres) of the basis anchor. */
  readonly heightEllipsoidM: number;
}

/** Optional decoded MZWX 10m wind surface input fed from Resource Worker. */
export interface MzwxWindLayerInput {
  readonly layer1: WeatherStateRaster;
  readonly windAbsMaxMps: number;
  readonly quantizationStepMps: number;
  readonly effectiveCalmThresholdMps: number;
  readonly boundsDeg?: readonly [number, number, number, number] | undefined;
  readonly featherDeg?: number | undefined;
  readonly datasetId?: string | undefined;
  readonly regionId?: string | undefined;
}

function _dot(a: Vec3Tuple, b: Vec3Tuple): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function _cross(a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function _normalize(v: Vec3Tuple): Vec3Tuple {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-15) {
    return [1, 0, 0];
  }
  const inv = 1.0 / len;
  return [v[0] * inv, v[1] * inv, v[2] * inv];
}

/** Convert WGS84 ECEF (m) to geodetic latitude/longitude (rad) and ellipsoidal height (m). */
export function ecefToGeodeticRad(ecef: Vec3Tuple): {
  readonly latitudeRad: number;
  readonly longitudeRad: number;
  readonly heightEllipsoidM: number;
} {
  const x = ecef[0];
  const y = ecef[1];
  const z = ecef[2];
  const p = Math.hypot(x, y);
  const lon = Math.atan2(y, x);
  if (p < 1e-8) {
    const lat = z >= 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
    return { latitudeRad: lat, longitudeRad: 0, heightEllipsoidM: Math.abs(z) - WGS84_B };
  }
  // Bowring / iterative exact geodetic convergence (4 iterations -> sub-nanometre accuracy)
  let lat = Math.atan2(z, p * (1.0 - WGS84_E2));
  for (let i = 0; i < 4; i++) {
    const sinLat = Math.sin(lat);
    const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
    lat = Math.atan2(z + WGS84_E2 * n * sinLat, p);
  }
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
  const h = Math.abs(cosLat) > 1e-6 ? p / cosLat - n : Math.abs(z) / Math.abs(sinLat) - n * (1.0 - WGS84_E2);
  return { latitudeRad: lat, longitudeRad: lon, heightEllipsoidM: h };
}

/** Compute WGS84 geodetic outward unit normal for an ECEF point. */
export function computeGeodeticUp(ecef: Vec3Tuple): Vec3Tuple {
  const { latitudeRad, longitudeRad } = ecefToGeodeticRad(ecef);
  const cosLat = Math.cos(latitudeRad);
  return [cosLat * Math.cos(longitudeRad), cosLat * Math.sin(longitudeRad), Math.sin(latitudeRad)];
}

/**
 * Construct an initial orthonormal ENU tangent basis at an ECEF anchor.
 * Uses pole-safe fallback only for initial generation-0 seeding; subsequent moves use parallel transport.
 */
export function buildInitialTangentBasis(anchorEcef: Vec3Tuple): WindTangentBasis {
  const { latitudeRad, longitudeRad, heightEllipsoidM } = ecefToGeodeticRad(anchorEcef);
  const cosLat = Math.cos(latitudeRad);
  const sinLat = Math.sin(latitudeRad);
  const cosLon = Math.cos(longitudeRad);
  const sinLon = Math.sin(longitudeRad);
  const up: Vec3Tuple = [cosLat * cosLon, cosLat * sinLon, sinLat];
  if (Math.abs(up[2]) > 0.999999) {
    // At exact poles, choose deterministic continuous meridian basis rather than cross([0,0,1], up)
    const east: Vec3Tuple = [0, 1, 0];
    const north = _normalize(_cross(up, east));
    return Object.freeze({
      east: Object.freeze(east),
      north: Object.freeze(north),
      up: Object.freeze(up),
      latitudeRad,
      longitudeRad,
      heightEllipsoidM,
    });
  }
  const east: Vec3Tuple = [-sinLon, cosLon, 0];
  const north: Vec3Tuple = [-sinLat * cosLon, -sinLat * sinLon, cosLat];
  return Object.freeze({
    east: Object.freeze(east),
    north: Object.freeze(north),
    up: Object.freeze(up),
    latitudeRad,
    longitudeRad,
    heightEllipsoidM,
  });
}

/**
 * Transport an existing tangent basis along the sphere via Float64 Rodrigues minimal rotation
 * from `previous.up` to the new geodetic normal at `nextAnchorEcef`.
 * Guarantees zero 180-degree flips across the North/South poles and machine-precision orthonormality.
 */
export function computeParallelTransportBasis(
  previous: WindTangentBasis,
  nextAnchorEcef: Vec3Tuple
): WindTangentBasis {
  const { latitudeRad, longitudeRad, heightEllipsoidM } = ecefToGeodeticRad(nextAnchorEcef);
  const cosLat = Math.cos(latitudeRad);
  const nextUp: Vec3Tuple = [
    cosLat * Math.cos(longitudeRad),
    cosLat * Math.sin(longitudeRad),
    Math.sin(latitudeRad),
  ];
  const u0 = previous.up;
  const v = _cross(u0, nextUp);
  const c = _dot(u0, nextUp);
  if (1.0 + c < 1e-10) {
    // Near-antipodal teleport: re-seed deterministically at destination rather than dividing by (1+c) -> 0
    return buildInitialTangentBasis(nextAnchorEcef);
  }
  const inv = 1.0 / (1.0 + c);
  const rotateVec = (vec: Vec3Tuple): Vec3Tuple => {
    const vx = _cross(v, vec);
    const vvx = _cross(v, vx);
    return [vec[0] + vx[0] + vvx[0] * inv, vec[1] + vx[1] + vvx[1] * inv, vec[2] + vx[2] + vvx[2] * inv];
  };
  let east = rotateVec(previous.east);
  // Gram-Schmidt re-orthogonalization against exact nextUp
  const proj = _dot(east, nextUp);
  east = _normalize([east[0] - proj * nextUp[0], east[1] - proj * nextUp[1], east[2] - proj * nextUp[2]]);
  const north = _normalize(_cross(nextUp, east));
  return Object.freeze({
    east: Object.freeze(east),
    north: Object.freeze(north),
    up: Object.freeze(nextUp),
    latitudeRad,
    longitudeRad,
    heightEllipsoidM,
  });
}

/** Convert local geographic East/North/Up wind velocity (m/s) into Earth-fixed ECEF 3D velocity (m/s). */
export function geographicEnuWindToEcef(
  eastMps: number,
  northMps: number,
  upMps: number,
  latitudeRad: number,
  longitudeRad: number
): Vec3Tuple {
  const cosLat = Math.cos(latitudeRad);
  const sinLat = Math.sin(latitudeRad);
  const cosLon = Math.cos(longitudeRad);
  const sinLon = Math.sin(longitudeRad);
  const ex = -sinLon;
  const ey = cosLon;
  const nx = -sinLat * cosLon;
  const ny = -sinLat * sinLon;
  const nz = cosLat;
  const ux = cosLat * cosLon;
  const uy = cosLat * sinLon;
  const uz = sinLat;
  return [
    ex * eastMps + nx * northMps + ux * upMps,
    ey * eastMps + ny * northMps + uy * upMps,
    nz * northMps + uz * upMps,
  ];
}

/** Altitude-adjusted ISA air density (kg/m^3). */
export function computeAirDensityKgM3(altitudeM: number, seaLevelDensity = 1.225): number {
  return seaLevelDensity * Math.exp(-Math.max(0, altitudeM) / AIR_SCALE_HEIGHT_M);
}

/**
 * Sample an equirectangular MZWX Layer 1 raster (BA = windU/windV in `[-windAbsMax, +windAbsMax]`)
 * with bilinear interpolation performed strictly in ECEF 3D vector space (zero date-line/polar distortion).
 */
export function sampleMzwxWindEcef(
  source: MzwxWindLayerInput,
  latitudeRad: number,
  longitudeRad: number
): { readonly velocityEcefMps: Vec3Tuple; readonly weight: number; readonly speedMps: number } {
  const { width, height, data } = source.layer1;
  if (width < 2 || height < 2) {
    return { velocityEcefMps: [0, 0, 0], weight: 0, speedMps: 0 };
  }
  const lonDeg = longitudeRad / DEG_TO_RAD;
  const latDeg = latitudeRad / DEG_TO_RAD;
  let uNorm: number;
  let vNorm: number;
  let domainWeight = 1.0;

  if (source.boundsDeg !== undefined) {
    const [westDeg, southDeg, eastDeg, northDeg] = source.boundsDeg;
    const spanLon = eastDeg - westDeg;
    const spanLat = northDeg - southDeg;
    if (spanLon <= 1e-6 || spanLat <= 1e-6) {
      return { velocityEcefMps: [0, 0, 0], weight: 0, speedMps: 0 };
    }
    const wrappedLon = ((lonDeg - westDeg + 540) % 360) - 180 + westDeg;
    uNorm = (wrappedLon - westDeg) / spanLon;
    vNorm = 1.0 - (latDeg - southDeg) / spanLat;
    if (uNorm <= 0 || uNorm >= 1 || vNorm <= 0 || vNorm >= 1) {
      return { velocityEcefMps: [0, 0, 0], weight: 0, speedMps: 0 };
    }
    const featherDeg = source.featherDeg ?? 0;
    if (featherDeg > 1e-5) {
      const fU = featherDeg / spanLon;
      const fV = featherDeg / spanLat;
      const sstep = (edge0: number, edge1: number, x: number) => {
        const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-6, edge1 - edge0)));
        return t * t * (3 - 2 * t);
      };
      const wx = Math.min(sstep(0, fU, uNorm), sstep(0, fU, 1 - uNorm));
      const wy = Math.min(sstep(0, fV, vNorm), sstep(0, fV, 1 - vNorm));
      domainWeight = wx * wy;
    }
  } else {
    uNorm = ((((lonDeg + 180) % 360) + 360) % 360) / 360;
    vNorm = Math.max(0, Math.min(1, (90 - latDeg) / 180));
  }

  const gx = uNorm * width - 0.5;
  const gy = vNorm * height - 0.5;
  const x0Raw = Math.floor(gx);
  const y0Raw = Math.floor(gy);
  const fx = gx - x0Raw;
  const fy = gy - y0Raw;

  const wrapX = (ix: number): number =>
    source.boundsDeg === undefined ? ((ix % width) + width) % width : Math.max(0, Math.min(width - 1, ix));
  const clampY = (iy: number): number => Math.max(0, Math.min(height - 1, iy));

  const xs = [wrapX(x0Raw), wrapX(x0Raw + 1)];
  const ys = [clampY(y0Raw), clampY(y0Raw + 1)];
  const wts = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];

  let vx = 0;
  let vy = 0;
  let vz = 0;
  const scale = 2.0 * source.windAbsMaxMps;
  let k = 0;
  for (let jy = 0; jy < 2; jy++) {
    const py = ys[jy]!;
    const cellLatRad =
      source.boundsDeg === undefined
        ? (90 - ((py + 0.5) / height) * 180) * DEG_TO_RAD
        : (source.boundsDeg[3] - ((py + 0.5) / height) * (source.boundsDeg[3] - source.boundsDeg[1])) *
          DEG_TO_RAD;
    for (let jx = 0; jx < 2; jx++) {
      const px = xs[jx]!;
      const cellLonRad =
        source.boundsDeg === undefined
          ? (-180 + ((px + 0.5) / width) * 360) * DEG_TO_RAD
          : (source.boundsDeg[0] + ((px + 0.5) / width) * (source.boundsDeg[2] - source.boundsDeg[0])) *
            DEG_TO_RAD;
      const off = (py * width + px) * 4;
      const wE = (data[off + 2]! / 255.0 - 0.5) * scale;
      const wN = (data[off + 3]! / 255.0 - 0.5) * scale;
      const ecef = geographicEnuWindToEcef(wE, wN, 0, cellLatRad, cellLonRad);
      const w = wts[k++]!;
      vx += ecef[0] * w;
      vy += ecef[1] * w;
      vz += ecef[2] * w;
    }
  }
  return {
    velocityEcefMps: [vx, vy, vz],
    weight: domainWeight,
    speedMps: Math.hypot(vx, vy, vz),
  };
}

/**
 * Evaluate spherical synoptic cyclone velocity in true ECEF 3D m/s using chord-exact Haversine angle
 * `2 * asin(0.5 * |n - c|)` and pole-safe tangent coordinates (no legacy 57.6 m/s cap).
 */
export function evaluateCycloneWindEcef(
  posUnitN: Vec3Tuple,
  altitudeM: number,
  cyclone: NormalizedCycloneSource
): Vec3Tuple {
  if (!cyclone.enabled || cyclone.maximumWindMps <= 0) {
    return [0, 0, 0];
  }
  const cLat = cyclone.latitudeDeg * DEG_TO_RAD;
  const cLon = cyclone.longitudeDeg * DEG_TO_RAD;
  const cDir: Vec3Tuple = [Math.cos(cLat) * Math.cos(cLon), Math.cos(cLat) * Math.sin(cLon), Math.sin(cLat)];
  const outerRad = cyclone.outerRadiusM / EARTH_MEAN_RADIUS_M;
  const maxReach = outerRad * 1.5;
  const chord = Math.hypot(posUnitN[0] - cDir[0], posUnitN[1] - cDir[1], posUnitN[2] - cDir[2]);
  if (chord >= maxReach || chord < 1e-12) {
    return [0, 0, 0];
  }
  const rRad = 2.0 * Math.asin(Math.min(1.0, 0.5 * chord));
  if (rRad >= maxReach) {
    return [0, 0, 0];
  }
  const rmwRad = Math.max(1e-5, cyclone.radiusOfMaximumWindM / EARTH_MEAN_RADIUS_M);
  const rRatio = rRad / rmwRad;
  // Smooth Holland/modified-Rankine radial envelope
  const radialProf = rRatio < 1.0 ? Math.pow(rRatio, 1.55) : Math.pow(1.0 / rRatio, 0.65);
  const sstep = (e0: number, e1: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - e0) / Math.max(1e-8, e1 - e0)));
    return t * t * (3 - 2 * t);
  };
  const env = 1.0 - sstep(outerRad * 0.85, maxReach, rRad);
  const speed = cyclone.maximumWindMps * radialProf * env;

  // Exact great-circle outward radial unit vector at posUnitN away from storm center cDir
  const dotNC = _dot(posUnitN, cDir);
  const radialOut = _normalize([
    posUnitN[0] * dotNC - cDir[0],
    posUnitN[1] * dotNC - cDir[1],
    posUnitN[2] * dotNC - cDir[2],
  ]);
  const tang = _normalize(_cross(posUnitN, radialOut));
  const spin = cyclone.spinSign;

  // Vertical transition: low-level cyclonic inflow (0..10 km) -> upper-level anticyclonic outflow (11..18 km)
  const upperFrac = sstep(9_500, 14_500, altitudeM) * cyclone.upperOutflowScale;
  const inflowCos = Math.cos(cyclone.inflowAngleRad);
  const inflowSin = Math.sin(cyclone.inflowAngleRad);
  const lowWeight = 1.0 - sstep(10_000, 17_500, altitudeM);
  const tangComp = speed * (lowWeight * spin * inflowCos - upperFrac * spin * 0.45);
  const radComp = speed * (-lowWeight * inflowSin + upperFrac * 0.55);

  return [
    tang[0] * tangComp + radialOut[0] * radComp,
    tang[1] * tangComp + radialOut[1] * radComp,
    tang[2] * tangComp + radialOut[2] * radComp,
  ];
}

/**
 * Evaluate localized analytical tornado/microburst column in true m/s + cyclostrophic pressure drop (Pa).
 */
export function evaluateLocalVortexWindEnu(
  posEnuM: Vec3Tuple,
  groundOffsetM: number,
  airDensityKgM3: number,
  vortex: NormalizedLocalVortexSource
): { readonly velEnuMps: Vec3Tuple; readonly pressureDropPa: number } {
  if (!vortex.enabled || vortex.peakTangentialMps <= 0) {
    return { velEnuMps: [0, 0, 0], pressureDropPa: 0 };
  }
  const dx = posEnuM[0] - vortex.centerEnuM[0];
  const dy = posEnuM[1] - vortex.centerEnuM[1];
  const relH = posEnuM[2] - groundOffsetM;
  if (relH < -5 || relH > vortex.ceilingHeightM * 1.25) {
    return { velEnuMps: [0, 0, 0], pressureDropPa: 0 };
  }
  const r = Math.hypot(dx, dy);
  if (r >= vortex.outerRadiusM) {
    return { velEnuMps: [0, 0, 0], pressureDropPa: 0 };
  }
  const sstep = (e0: number, e1: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - e0) / Math.max(1e-6, e1 - e0)));
    return t * t * (3 - 2 * t);
  };
  const radialFade = 1.0 - sstep(vortex.outerRadiusM * 0.72, vortex.outerRadiusM, r);
  const heightFade = 1.0 - sstep(vortex.ceilingHeightM * 0.8, vortex.ceilingHeightM * 1.2, relH);
  const env = radialFade * heightFade;

  const rCore = Math.max(1.0, vortex.coreRadiusM);
  const rn = r / rCore;
  const rx = r > 1e-4 ? dx / r : 1;
  const ry = r > 1e-4 ? dy / r : 0;
  const tx = -ry * vortex.spinSign;
  const ty = rx * vortex.spinSign;

  if (vortex.kind === 'microburst') {
    // Impinging cold-pool downdraft flaring radially near ground
    const coreEnv = Math.exp(-rn * rn * 0.5) * env;
    const outflowJet = rn * Math.exp(0.5 * (1 - rn * rn)) * (1.0 - sstep(20, 160, relH)) * env;
    const vRad = vortex.peakTangentialMps * outflowJet;
    const vUp = -Math.abs(vortex.updraftMps) * coreEnv * sstep(0, 60, relH);
    return {
      velEnuMps: [rx * vRad, ry * vRad, vUp],
      pressureDropPa: 0.5 * airDensityKgM3 * vUp * vUp * 0.35,
    };
  }

  // Burgers-Rott / modified Rankine tornado column
  const tanMag = vortex.peakTangentialMps * (rn < 1.0 ? rn : Math.pow(1.0 / rn, 0.75)) * env;
  const inflowProfile = (1.0 - sstep(30, 220, relH)) * Math.min(1.0, rn) * env;
  const updraftProfile = Math.exp(-Math.pow(rn - 0.85, 2) * 1.1) * sstep(0, 25, relH) * env;
  const vRad = -vortex.inflowMps * inflowProfile;
  const vUp = vortex.updraftMps * updraftProfile;

  // Cyclostrophic core suction pressure drop Delta P = -rho * V_max^2 / max(1, (r / R_core)^1.5)
  const pressureDropPa =
    (-airDensityKgM3 * vortex.peakTangentialMps * vortex.peakTangentialMps * env) /
    Math.max(1.0, Math.pow(rn, 1.5));

  return {
    velEnuMps: [tx * tanMag + rx * vRad, ty * tanMag + ry * vRad, vUp],
    pressureDropPa,
  };
}

/**
 * Authoritative CPU analytical B-tier wind evaluation (ECEF 3D m/s + provenance + dynamic pressure).
 * Used both for `SceneWindHub.queryWindAt()` and for populating parent inflow vectors for GPU shaders.
 */
export function evaluateAnalyticalWindAtEcef(
  posEcef: Vec3Tuple,
  basis: WindTangentBasis,
  config: NormalizedWindFieldConfiguration,
  globalMzwx?: MzwxWindLayerInput | undefined,
  regionMzwx?: MzwxWindLayerInput | undefined
): WindSampleCpuResult {
  const { latitudeRad, longitudeRad, heightEllipsoidM } = ecefToGeodeticRad(posEcef);
  const relEcef: Vec3Tuple = [
    posEcef[0] - config.anchorEcef[0],
    posEcef[1] - config.anchorEcef[1],
    posEcef[2] - config.anchorEcef[2],
  ];
  const posEnu: Vec3Tuple = [_dot(relEcef, basis.east), _dot(relEcef, basis.north), _dot(relEcef, basis.up)];
  const altitudeAglM = Math.max(0, posEnu[2] - config.groundOffsetM);
  const airDensityKgM3 = computeAirDensityKgM3(Math.max(0, heightEllipsoidM), config.airDensityKgM3);

  let vx = 0;
  let vy = 0;
  let vz = 0;
  let sourceKind: WindProvenanceInfo['sourceKind'] = 'procedural';
  let derivation: WindProvenanceInfo['derivation'] = 'analytical';
  let validity: WindValidityState = 'valid';
  let verticalExtrapolated = false;
  let quantizationStepMps = 0;
  let effectiveCalmThresholdMps = 0;
  let datasetId: string | undefined;
  let regionId: string | undefined;

  // 1. Real NWP MZWX 10m wind (regional nest feathered over global base in ECEF 3D space)
  let hasNwp = false;
  if (globalMzwx !== undefined || regionMzwx !== undefined) {
    let baseEcef: Vec3Tuple = [0, 0, 0];
    if (globalMzwx !== undefined) {
      const g = sampleMzwxWindEcef(globalMzwx, latitudeRad, longitudeRad);
      baseEcef = g.velocityEcefMps;
      hasNwp = true;
      quantizationStepMps = globalMzwx.quantizationStepMps;
      effectiveCalmThresholdMps = globalMzwx.effectiveCalmThresholdMps;
      datasetId = globalMzwx.datasetId;
    }
    if (regionMzwx !== undefined) {
      const r = sampleMzwxWindEcef(regionMzwx, latitudeRad, longitudeRad);
      if (r.weight > 1e-4) {
        const w = hasNwp ? r.weight : 1.0;
        baseEcef = [
          baseEcef[0] * (1 - w) + r.velocityEcefMps[0] * w,
          baseEcef[1] * (1 - w) + r.velocityEcefMps[1] * w,
          baseEcef[2] * (1 - w) + r.velocityEcefMps[2] * w,
        ];
        hasNwp = true;
        quantizationStepMps = regionMzwx.quantizationStepMps;
        effectiveCalmThresholdMps = regionMzwx.effectiveCalmThresholdMps;
        regionId = regionMzwx.regionId;
      }
    }
    if (hasNwp) {
      // Honest ABL power-law extrapolation above 10 m (explicitly tagged `diagnosed` + `verticalExtrapolated`)
      const zEff = Math.max(2.0, altitudeAglM);
      const ablScale =
        altitudeAglM > 15.0 ? Math.pow(Math.min(zEff, 1200.0) / 10.0, config.customWind.ablPowerAlpha) : 1.0;
      vx += baseEcef[0] * ablScale;
      vy += baseEcef[1] * ablScale;
      vz += baseEcef[2] * ablScale;
      sourceKind = 'real-nwp';
      verticalExtrapolated = altitudeAglM > 15.0;
      derivation = verticalExtrapolated ? 'diagnosed' : 'native';
      const rawSpeed = Math.hypot(baseEcef[0], baseEcef[1], baseEcef[2]);
      if (rawSpeed <= effectiveCalmThresholdMps) {
        validity = 'effective-calm';
      }
    }
  }

  // 2. Fallback / user custom wind baseline when no real NWP layer is mounted
  if (!hasNwp && config.customWind.enabled && config.customWind.speedMps > 0) {
    const headingRad = config.customWind.headingDegrees * DEG_TO_RAD;
    const zEff = Math.max(1.0, altitudeAglM);
    const zRef = Math.max(1.0, config.customWind.referenceHeightM);
    const heightScale = Math.pow(Math.min(zEff, 1500.0) / zRef, config.customWind.ablPowerAlpha);
    const spd = config.customWind.speedMps * heightScale;
    const wE = Math.sin(headingRad) * spd;
    const wN = Math.cos(headingRad) * spd;
    const customEcef = geographicEnuWindToEcef(wE, wN, 0, latitudeRad, longitudeRad);
    vx += customEcef[0];
    vy += customEcef[1];
    vz += customEcef[2];
    verticalExtrapolated = Math.abs(altitudeAglM - zRef) > 5.0;
  }

  // 3. Synoptic spherical cyclones (true metric m/s, pole-safe)
  const cosLat = Math.cos(latitudeRad);
  const unitN: Vec3Tuple = [
    cosLat * Math.cos(longitudeRad),
    cosLat * Math.sin(longitudeRad),
    Math.sin(latitudeRad),
  ];
  for (const cyc of config.cyclones) {
    if (!cyc.enabled) {
      continue;
    }
    const cv = evaluateCycloneWindEcef(unitN, altitudeAglM, cyc);
    vx += cv[0];
    vy += cv[1];
    vz += cv[2];
  }

  // 4. Localized tornado / microburst column in Hub ENU -> ECEF
  let vortexPressureDropPa = 0;
  if (config.localVortex.enabled) {
    const lv = evaluateLocalVortexWindEnu(posEnu, config.groundOffsetM, airDensityKgM3, config.localVortex);
    vx += basis.east[0] * lv.velEnuMps[0] + basis.north[0] * lv.velEnuMps[1] + basis.up[0] * lv.velEnuMps[2];
    vy += basis.east[1] * lv.velEnuMps[0] + basis.north[1] * lv.velEnuMps[1] + basis.up[1] * lv.velEnuMps[2];
    vz += basis.east[2] * lv.velEnuMps[0] + basis.north[2] * lv.velEnuMps[1] + basis.up[2] * lv.velEnuMps[2];
    vortexPressureDropPa = lv.pressureDropPa;
  }

  const velocityEcefMps: Vec3Tuple = [vx, vy, vz];
  const velocityEnuMps: Vec3Tuple = [
    _dot(velocityEcefMps, basis.east),
    _dot(velocityEcefMps, basis.north),
    _dot(velocityEcefMps, basis.up),
  ];
  const speedMps = Math.hypot(vx, vy, vz);
  const dynamicPressurePa = 0.5 * airDensityKgM3 * speedMps * speedMps;

  return {
    velocityEcefMps,
    velocityEnuMps,
    speedMps,
    dynamicPressurePa,
    vortexPressureDropPa,
    airDensityKgM3,
    fluidWeight: 1.0,
    provenance: {
      sourceKind,
      derivation,
      validity,
      heightReference: 'agl',
      verticalExtrapolated,
      quantizationStepMps,
      effectiveCalmThresholdMps,
      datasetId,
      regionId,
    },
  };
}
