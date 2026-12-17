/**
 * Float64 shell-aligned Gnomonic clipmap geometry, Rodrigues minimal-rotation parallel transport,
 * voxel-snapped dual-generation (Gen A/B) re-anchoring, Citardauq sphere-shell intersection,
 * exact Gnomonic brick-plane DDA, and 0..19,968 m non-uniform vertical altitude mapping.
 *
 * Pure shared-math module inside the Scene Worker render boundary (zero DOM or WebGPU handles).
 */

/** Maximum vertical ceiling (metres) of Cloud v2 3D working volumes (covers 18 km typhoon eyewalls). */
export const CLOUD_V2_MAX_ALTITUDE_METRES = 19968.0;

/** Near 3D signed macro volume horizontal half-span (41 km total width). */
export const CLOUD_V2_NEAR_HALF_SPAN_METRES = 20500.0;

/** Far 3D signed macro volume horizontal half-span (320 km total width). */
export const CLOUD_V2_FAR_HALF_SPAN_METRES = 160000.0;

/** Near 3D horizontal resolution (voxels) used to quantize re-anchor shifts to exact integer voxels. */
export const CLOUD_V2_NEAR_GRID_XY = 160;

/** Distance from active anchor at which background Gen B warmup begins (metres). */
export const CLOUD_V2_REANCHOR_PREWARM_METRES = 48000.0;

/** Hard distance from active anchor at which Gen A/B atomic swap occurs (metres). */
export const CLOUD_V2_REANCHOR_COMMIT_METRES = 64000.0;

/** Quadratic non-uniform vertical mapping linear term (preserves ~65–110 m LCL resolution near 0–3 km). */
const HEIGHT_MAP_LINEAR = 0.28;
const HEIGHT_MAP_QUADRATIC = 1.0 - HEIGHT_MAP_LINEAR;

export type Vec3Tuple = readonly [number, number, number];

/** Orthonormal Float64 local tangent frame at a spherical/mapped-sphere anchor. */
export interface GnomonicTangentFrame {
  readonly east: Vec3Tuple;
  readonly north: Vec3Tuple;
  readonly up: Vec3Tuple;
  readonly radiusMetres: number;
}

/** Dual-generation (Gen A/B) anchor residency state for tear-free background re-anchoring. */
export interface ClipmapAnchorState {
  readonly activeGeneration: 0 | 1;
  readonly buildGeneration: 0 | 1;
  readonly activeFrame: GnomonicTangentFrame;
  readonly pendingFrame: GnomonicTangentFrame | undefined;
  readonly prewarmActive: boolean;
  readonly distanceFromActiveMetres: number;
  readonly swapCount: number;
}

/** Local Gnomonic coordinates `(x, y)` on the tangent plane at `R` plus radial shell altitude `h` (metres). */
export interface GnomonicPoint {
  readonly x: number;
  readonly y: number;
  readonly altitudeMetres: number;
}

function dot3(a: Vec3Tuple, b: Vec3Tuple): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3Tuple, b: Vec3Tuple): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalize3(v: Vec3Tuple): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!(len > 0)) {
    throw new RangeError('Cannot normalize zero-length vector.');
  }
  const inv = 1 / len;
  return [v[0] * inv, v[1] * inv, v[2] * inv];
}

/**
 * Map normalized vertical texture coordinate `w in [0, 1]` to shell altitude in `[0, 19,968 m]`.
 * Uses `h(w) = H_MAX * (0.28 * w + 0.72 * w^2)` so low-altitude LCL flats retain ~65–110 m spacing
 * while smoothly extending to 19,968 m without clipping tropical 18 km eyewalls.
 */
export function wToCloudHeightMetres(w: number, maxAltitudeMetres = CLOUD_V2_MAX_ALTITUDE_METRES): number {
  const c = Math.max(0, Math.min(1, w));
  return maxAltitudeMetres * (HEIGHT_MAP_LINEAR * c + HEIGHT_MAP_QUADRATIC * c * c);
}

/** Exact analytical inverse of {@link wToCloudHeightMetres}: maps altitude in metres to `w in [0, 1]`. */
export function cloudHeightMetresToW(
  altitudeMetres: number,
  maxAltitudeMetres = CLOUD_V2_MAX_ALTITUDE_METRES
): number {
  if (!(maxAltitudeMetres > 0)) {
    throw new RangeError('maxAltitudeMetres must be positive.');
  }
  const u = Math.max(0, Math.min(1, altitudeMetres / maxAltitudeMetres));
  const disc = HEIGHT_MAP_LINEAR * HEIGHT_MAP_LINEAR + 4 * HEIGHT_MAP_QUADRATIC * u;
  return (-HEIGHT_MAP_LINEAR + Math.sqrt(disc)) / (2 * HEIGHT_MAP_QUADRATIC);
}

/**
 * Parallel-transport tangent vector `v` from unit normal `fromUp` to unit normal `toUp` along the
 * minimal great-circle geodesic using Rodrigues' rotation formula (zero polar singularity).
 */
export function parallelTransportTangent(
  v: Vec3Tuple,
  fromUp: Vec3Tuple,
  toUp: Vec3Tuple
): [number, number, number] {
  const cosTheta = Math.max(-1, Math.min(1, dot3(fromUp, toUp)));
  const axis = cross3(fromUp, toUp);
  const sinTheta = Math.hypot(axis[0], axis[1], axis[2]);
  if (sinTheta < 1e-14) {
    if (cosTheta > 0) {
      return [v[0], v[1], v[2]];
    }
    // Antipodal 180 deg fallback: rotate around any unit axis orthogonal to fromUp.
    const ref: Vec3Tuple = Math.abs(fromUp[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    const k = normalize3(cross3(fromUp, ref));
    const kDotV = dot3(k, v);
    return [2 * k[0] * kDotV - v[0], 2 * k[1] * kDotV - v[1], 2 * k[2] * kDotV - v[2]];
  }
  const invSin = 1 / sinTheta;
  const k: Vec3Tuple = [axis[0] * invSin, axis[1] * invSin, axis[2] * invSin];
  const kxv = cross3(k, v);
  const kdv = dot3(k, v);
  const oneMinusC = 1 - cosTheta;
  return [
    v[0] * cosTheta + kxv[0] * sinTheta + k[0] * kdv * oneMinusC,
    v[1] * cosTheta + kxv[1] * sinTheta + k[1] * kdv * oneMinusC,
    v[2] * cosTheta + kxv[2] * sinTheta + k[2] * kdv * oneMinusC,
  ];
}

/** Construct an initial orthonormal tangent frame at unit surface normal `up` (pole-safe seed). */
export function createInitialGnomonicFrame(upVector: Vec3Tuple, radiusMetres: number): GnomonicTangentFrame {
  if (!(radiusMetres > 0) || !Number.isFinite(radiusMetres)) {
    throw new RangeError('radiusMetres must be finite and positive.');
  }
  const up = normalize3(upVector);
  // Pole-safe initial seed only; all subsequent moves strictly use parallel transport.
  const poleRef: Vec3Tuple = Math.abs(up[2]) > 0.999 ? [0, 1, 0] : [0, 0, 1];
  const east = normalize3(cross3(poleRef, up));
  const north = normalize3(cross3(up, east));
  return Object.freeze({ east, north, up, radiusMetres });
}

/**
 * Advance a tangent frame to a new unit normal `nextUp` via Rodrigues minimal-rotation parallel transport,
 * re-orthonormalizing in Float64 to prevent drift while guaranteeing zero 180 deg polar flips.
 */
export function transportGnomonicFrame(
  prev: GnomonicTangentFrame,
  nextUpVector: Vec3Tuple
): GnomonicTangentFrame {
  const up = normalize3(nextUpVector);
  const transportedEast = parallelTransportTangent(prev.east, prev.up, up);
  // Project out any residual radial component to preserve machine-epsilon orthogonality.
  const radialLeak = dot3(transportedEast, up);
  const orthoEast = normalize3([
    transportedEast[0] - up[0] * radialLeak,
    transportedEast[1] - up[1] * radialLeak,
    transportedEast[2] - up[2] * radialLeak,
  ]);
  const north = normalize3(cross3(up, orthoEast));
  return Object.freeze({ east: orthoEast, north, up, radiusMetres: prev.radiusMetres });
}

/**
 * Snap a proposed observer normal onto the nearest integer Near-voxel grid intersection in the
 * current Gnomonic frame so static re-anchoring causes zero sub-voxel resampling shift.
 */
export function snapTargetUpToNearVoxelGrid(
  activeFrame: GnomonicTangentFrame,
  observerUpVector: Vec3Tuple,
  nearHalfSpanMetres = CLOUD_V2_NEAR_HALF_SPAN_METRES,
  nearGridXY = CLOUD_V2_NEAR_GRID_XY
): [number, number, number] {
  const obsUp = normalize3(observerUpVector);
  const uDot = dot3(obsUp, activeFrame.up);
  if (uDot <= 0.25) {
    return obsUp;
  }
  const voxelMetres = (2 * nearHalfSpanMetres) / nearGridXY;
  const r = activeFrame.radiusMetres;
  const gx = (r * dot3(obsUp, activeFrame.east)) / uDot;
  const gy = (r * dot3(obsUp, activeFrame.north)) / uDot;
  const sx = Math.round(gx / voxelMetres) * voxelMetres;
  const sy = Math.round(gy / voxelMetres) * voxelMetres;
  return normalize3([
    activeFrame.up[0] * r + activeFrame.east[0] * sx + activeFrame.north[0] * sy,
    activeFrame.up[1] * r + activeFrame.east[1] * sx + activeFrame.north[1] * sy,
    activeFrame.up[2] * r + activeFrame.east[2] * sx + activeFrame.north[2] * sy,
  ]);
}

/**
 * Convert an ECEF/mapped-sphere position vector (planet center at origin) into shell-aligned Gnomonic
 * coordinates `(x, y, altitudeMetres)` relative to `frame`. Zero curvature droop across the entire shell.
 */
export function spherePositionToGnomonic(
  positionFromCenter: Vec3Tuple,
  frame: GnomonicTangentFrame
): GnomonicPoint {
  const r = Math.hypot(positionFromCenter[0], positionFromCenter[1], positionFromCenter[2]);
  const z = dot3(positionFromCenter, frame.up);
  if (!(z > 0)) {
    throw new RangeError('Point lies on or behind the Gnomonic hemisphere horizon.');
  }
  const scale = frame.radiusMetres / z;
  return {
    x: dot3(positionFromCenter, frame.east) * scale,
    y: dot3(positionFromCenter, frame.north) * scale,
    altitudeMetres: r - frame.radiusMetres,
  };
}

/** Inverse of {@link spherePositionToGnomonic}: reconstructs exact Float64 vector from planet center. */
export function gnomonicToSpherePosition(
  point: GnomonicPoint,
  frame: GnomonicTangentFrame
): [number, number, number] {
  const r = frame.radiusMetres;
  const dir = normalize3([
    frame.up[0] * r + frame.east[0] * point.x + frame.north[0] * point.y,
    frame.up[1] * r + frame.east[1] * point.x + frame.north[1] * point.y,
    frame.up[2] * r + frame.east[2] * point.x + frame.north[2] * point.y,
  ]);
  const radial = r + point.altitudeMetres;
  return [dir[0] * radial, dir[1] * radial, dir[2] * radial];
}

/**
 * Citardauq numerically stable ray-sphere shell intersection for `|originFromCenter + rayDir * t| = shellRadius`.
 * Eliminates catastrophic cancellation at near-grazing Earth-radius angles.
 * Returns `[-1, -1]` when the ray misses the sphere.
 */
export function intersectSphereShellCitardauq(
  originFromCenter: Vec3Tuple,
  rayDir: Vec3Tuple,
  shellRadiusMetres: number
): readonly [number, number] {
  const r0 = Math.hypot(originFromCenter[0], originFromCenter[1], originFromCenter[2]);
  const b = dot3(originFromCenter, rayDir);
  const c = (r0 - shellRadiusMetres) * (r0 + shellRadiusMetres);
  const disc = b * b - c;
  if (disc < 0) {
    return [-1, -1];
  }
  const s = Math.sqrt(disc);
  let t0: number;
  let t1: number;
  if (b >= 0) {
    const q = -(b + s);
    t0 = q;
    t1 = Math.abs(q) > 1e-9 ? c / q : -1;
  } else {
    const q = -(b - s);
    t0 = Math.abs(q) > 1e-9 ? c / q : -1;
    t1 = q;
  }
  return t0 <= t1 ? [t0, t1] : [t1, t0];
}

/**
 * Exact Gnomonic brick-plane DDA exit distance:
 *   `n_i = E - (X_i / R) U`, `t_i = -(C_m . n_i) / (d . n_i)` (and analogously for `N`, `Y_i`),
 * combined with exact Citardauq spherical-shell roots for the vertical brick bounds `[hLo, hHi]`.
 * Strictly conservative: never steps past the earliest exit face of the current brick.
 */
export function computeExactGnomonicBrickExit(
  positionFromCenter: Vec3Tuple,
  rayDir: Vec3Tuple,
  frame: GnomonicTangentFrame,
  xBounds: readonly [number, number],
  yBounds: readonly [number, number],
  hBounds: readonly [number, number]
): number {
  const r = frame.radiusMetres;
  let tExit = Infinity;

  // Exact vertical Gnomonic planes for X = xMin, xMax and Y = yMin, yMax.
  for (let i = 0; i < 2; i++) {
    const xi = xBounds[i]!;
    const nx: Vec3Tuple = [
      frame.east[0] - (xi / r) * frame.up[0],
      frame.east[1] - (xi / r) * frame.up[1],
      frame.east[2] - (xi / r) * frame.up[2],
    ];
    const denomX = dot3(rayDir, nx);
    if (Math.abs(denomX) > 1e-12) {
      const tx = -dot3(positionFromCenter, nx) / denomX;
      if (tx > 1e-6 && tx < tExit) {
        tExit = tx;
      }
    }

    const yi = yBounds[i]!;
    const ny: Vec3Tuple = [
      frame.north[0] - (yi / r) * frame.up[0],
      frame.north[1] - (yi / r) * frame.up[1],
      frame.north[2] - (yi / r) * frame.up[2],
    ];
    const denomY = dot3(rayDir, ny);
    if (Math.abs(denomY) > 1e-12) {
      const ty = -dot3(positionFromCenter, ny) / denomY;
      if (ty > 1e-6 && ty < tExit) {
        tExit = ty;
      }
    }
  }

  // Exact spherical shell roots for lower & upper altitude bounds of the brick.
  for (let i = 0; i < 2; i++) {
    const roots = intersectSphereShellCitardauq(positionFromCenter, rayDir, r + hBounds[i]!);
    if (roots[0] > 1e-6 && roots[0] < tExit) {
      tExit = roots[0];
    }
    if (roots[1] > 1e-6 && roots[1] < tExit) {
      tExit = roots[1];
    }
  }

  return Number.isFinite(tExit) ? tExit : 0;
}

/**
 * Stateful Float64 controller managing Rodrigues parallel-transported dual-generation (Gen A/B)
 * clipmap anchors with 48 km prewarm and 64 km tear-free atomic handoff.
 */
export class CloudClipmapAnchorController {
  private _activeGeneration: 0 | 1 = 0;
  private _activeFrame: GnomonicTangentFrame;
  private _pendingFrame: GnomonicTangentFrame | undefined;
  private _distanceFromActiveMetres = 0;
  private _swapCount = 0;

  constructor(
    initialObserverUp: Vec3Tuple,
    readonly radiusMetres: number,
    readonly prewarmDistanceMetres = CLOUD_V2_REANCHOR_PREWARM_METRES,
    readonly commitDistanceMetres = CLOUD_V2_REANCHOR_COMMIT_METRES
  ) {
    if (!(prewarmDistanceMetres > 0) || !(commitDistanceMetres >= prewarmDistanceMetres)) {
      throw new RangeError('commitDistanceMetres must be >= prewarmDistanceMetres > 0.');
    }
    this._activeFrame = createInitialGnomonicFrame(initialObserverUp, radiusMetres);
  }

  get state(): ClipmapAnchorState {
    const buildGeneration: 0 | 1 = this._activeGeneration === 0 ? 1 : 0;
    return {
      activeGeneration: this._activeGeneration,
      buildGeneration,
      activeFrame: this._activeFrame,
      pendingFrame: this._pendingFrame,
      prewarmActive: this._pendingFrame !== undefined,
      distanceFromActiveMetres: this._distanceFromActiveMetres,
      swapCount: this._swapCount,
    };
  }

  /**
   * Update observer surface normal. Starts voxel-snapped Gen B prewarm once great-circle arc
   * distance reaches `prewarmDistanceMetres` (48 km). Never tears active Gen A reads.
   */
  updateObserver(observerUpVector: Vec3Tuple): ClipmapAnchorState {
    const obsUp = normalize3(observerUpVector);
    const cosArc = Math.max(-1, Math.min(1, dot3(obsUp, this._activeFrame.up)));
    const arcMetres = Math.acos(cosArc) * this.radiusMetres;
    this._distanceFromActiveMetres = arcMetres;

    if (this._pendingFrame === undefined && arcMetres >= this.prewarmDistanceMetres) {
      const snappedUp = snapTargetUpToNearVoxelGrid(this._activeFrame, obsUp);
      this._pendingFrame = transportGnomonicFrame(this._activeFrame, snappedUp);
    }
    return this.state;
  }

  /**
   * Atomically publish the completed background generation (Gen B -> active).
   * Call ONLY after all striped Field/Brick/Light passes for `buildGeneration` have finished.
   */
  commitPendingGeneration(): boolean {
    if (this._pendingFrame === undefined) {
      return false;
    }
    this._activeFrame = this._pendingFrame;
    this._pendingFrame = undefined;
    this._activeGeneration = this._activeGeneration === 0 ? 1 : 0;
    this._distanceFromActiveMetres = 0;
    this._swapCount += 1;
    return true;
  }
}
