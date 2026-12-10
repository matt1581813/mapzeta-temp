// Float64 physical shell equations adapted from accepted Cesium atmosphere (Apache-2.0).
import type { AtmosphereView, AtmosphereViewSource, CapturedAtmosphereView } from './AtmosphereView.js';
/** Maps ECEF metres into one scaled-ellipsoid km sphere; shell height is not geodetic height above its lower boundary.
 * @param ecef Finite CPU Float64 ECEF triple in metres.
 * @param radii Positive ellipsoid radii in metres.
 * @param bottomRadiusMeters Positive public spherical lower radius in metres.
 * @returns Detached immutable kilometre point.
 * @throws TypeError for invalid new external coordinate inputs.
 */
export function mapAtmospherePosition(
  ecef: readonly number[],
  radii: readonly number[],
  bottomRadiusMeters: number
): readonly number[] {
  if (
    ecef.length !== 3 ||
    radii.length !== 3 ||
    [...ecef, ...radii, bottomRadiusMeters].some((value) => !Number.isFinite(value)) ||
    radii.some((value) => value <= 0) ||
    bottomRadiusMeters <= 0
  ) {
    throw new TypeError('Invalid Float64 atmosphere coordinate inputs.');
  }
  return Object.freeze(ecef.map((value, index) => (value * bottomRadiusMeters) / (radii[index]! * 1000)));
}
/** Stable relative shell altitude avoids subtracting two large f32 radii.
 * @param origin Scaled km point.
 * @param originHeight Captured Float64 shell altitude in km.
 * @param delta Local km increment.
 * @returns Shell altitude at the incremented point; original operation order is retained.
 */
export function atmosphereRelativeHeight(
  origin: readonly number[],
  originHeight: number,
  delta: readonly number[]
): number {
  const dot = origin.reduce((sum, value, index) => sum + value * delta[index]!, 0);
  const lengthSquared = delta.reduce((sum, value) => sum + value * value, 0);
  return (
    originHeight +
    (2 * dot + lengthSquared) /
      (Math.hypot(...origin) + Math.hypot(...origin.map((value, index) => value + delta[index]!)))
  );
}
/** Exact spherical shell segment, including orbital entry and the first ground termination.
 * @param origin Scaled km point, never clamped into the medium.
 * @param direction Unit mapped ray.
 * @param bottom Lower spherical radius km.
 * @param top Upper spherical radius km.
 * @returns Positive entry/exit and ground provenance; undefined for a genuine miss/underground ray.
 */
export function atmosphereRayShell(
  origin: readonly number[],
  direction: readonly number[],
  bottom: number,
  top: number
): Readonly<{ entry: number; exit: number; ground: boolean }> | undefined {
  const radius = Math.hypot(...origin);
  if (radius < bottom - 1e-8) {
    return undefined;
  }
  const b = origin.reduce((sum, value, index) => sum + value * direction[index]!, 0);
  /** The two roots express a physical intersection; a negative discriminant is a true space miss. */
  const roots = (sphere: number): readonly [number, number] | undefined => {
    const discriminant = b * b - (radius - sphere) * (radius + sphere);
    if (discriminant < 0) {
      return undefined;
    }
    const root = Math.sqrt(discriminant);
    return [-b - root, -b + root];
  };
  const shell = roots(top);
  if (shell === undefined || shell[1] <= 0) {
    return undefined;
  }
  const entry = Math.max(0, shell[0]);
  let exit = shell[1];
  let ground = false;
  const earth = roots(bottom);
  if (earth !== undefined && earth[0] >= entry - 1e-8 && b < 0) {
    exit = Math.max(entry, earth[0]);
    ground = true;
  }
  return exit > entry ? Object.freeze({ entry, exit, ground }) : undefined;
}
/** Physical whole-medium camera-depth bound, without a fixed orbital cutoff.
 * @param view Admitted observer/mapScale and actual projection; orthographic rays have separate lateral origins.
 * @param medium Prepared bottomRadius/atmosphereHeight in km.
 * @returns Positive eye-depth extent in metres.
 * @throws TypeError if a changed observer cannot be represented by the GPU f32 depth contract.
 */
export function getAtmosphereAerialDepthRange(
  view: {
    readonly observer: readonly number[];
    readonly mapScale: readonly number[];
    readonly orthographic: boolean;
    readonly inverseProjection: readonly number[];
  },
  medium: { readonly bottomRadius: number; readonly atmosphereHeight: number }
): number {
  let radius = Math.hypot(...view.observer);
  if (view.orthographic) {
    const m = view.inverseProjection;
    let lateralBound = 0;
    for (let x = -1; x <= 1; x += 2) {
      for (let y = -1; y <= 1; y += 2) {
        const w = m[3]! * x + m[7]! * y + m[11]! + m[15]!;
        const lateralX = (m[0]! * x + m[4]! * y + m[8]! + m[12]!) / w;
        const lateralY = (m[1]! * x + m[5]! * y + m[9]! + m[13]!) / w;
        lateralBound = Math.max(lateralBound, Math.hypot(lateralX, lateralY) * Math.max(...view.mapScale));
      }
    }
    radius += lateralBound;
  }
  const bottom = medium.bottomRadius;
  const top = bottom + medium.atmosphereHeight;
  const distance =
    Math.sqrt(Math.max(0, (radius - bottom) * (radius + bottom))) +
    Math.sqrt((top - bottom) * (top + bottom));
  const range = distance / Math.min(...view.mapScale);
  if (!Number.isFinite(Math.fround(range)) || range <= 0) {
    throw new TypeError('Atmosphere common aerial depth extent is not finite and positive.');
  }
  return range;
}

/** Compare the fixed numeric dependencies of published LUT pixels without allocating a key/hash.
 * @param previous Immutable published capture, absent for an unwritten destination.
 * @param current Current physical view capture.
 * @param skyOnly Perspective spherical Sky ignores screen rotation/projection; orthographic Sky does not.
 * @returns Exact numerical compatibility, including equivalent signed zeros.
 */
export function equalAtmosphereViews(
  previous: AtmosphereView | undefined,
  current: AtmosphereView,
  skyOnly = false
): boolean {
  if (previous === current) {
    return true;
  }
  if (
    previous === undefined ||
    previous.orthographic !== current.orthographic ||
    !_sameValues(previous.observer, current.observer, 3) ||
    !_sameValues(previous.mapScale, current.mapScale, 3)
  ) {
    return false;
  }
  return (
    (skyOnly && !current.orthographic) ||
    (_sameValues(previous.inverseProjection, current.inverseProjection, 16) &&
      _sameValues(previous.inverseViewRotation, current.inverseViewRotation, 16) &&
      _sameValues(previous.viewport, current.viewport, 4))
  );
}

/** Capture original Float64 ECEF/scaled-shell inputs from already admitted Camera state.
 * Modification: Codex,2026-10-29 — borrow Camera's authoritative ECEF instead of round-tripping through inverse-view dot products; mutable adapters also compare physical viewport/projection kind at their actual dependency boundary.
 * @param depth Current matrix/revision/physical viewport port, owned by the renderer.
 * @param ellipsoid Actual Scene ellipsoid radii in metres.
 * @param medium Prepared spherical bottom radius in kilometres.
 * @param previous Last immutable capture; unchanged vectors/matrices/captures retain identity.
 * @returns Immutable owned numeric proof; never a serialized view key or a SceneFrameInputs loan.
 * @throws TypeError for an actual underground observer outside the accepted physical domain.
 */
export function captureAtmosphereView(
  depth: AtmosphereViewSource,
  ellipsoid: { readonly radii: { readonly x: number; readonly y: number; readonly z: number } },
  medium: { readonly bottomRadius: number },
  previous?: CapturedAtmosphereView
): CapturedAtmosphereView {
  const radii = ellipsoid.radii;
  const sameScale =
    previous !== undefined &&
    previous.radii[0] === radii.x &&
    previous.radii[1] === radii.y &&
    previous.radii[2] === radii.z &&
    previous.bottomRadius === medium.bottomRadius;
  const { x, y, z } = depth.positionWC;
  if (
    sameScale &&
    previous.sourceDepth === depth &&
    previous.sourceViewRevision === depth.viewRevision &&
    previous.sourceProjectionRevision === depth.projectionRevision &&
    previous.ecef[0] === x &&
    previous.ecef[1] === y &&
    previous.ecef[2] === z &&
    previous.orthographic === (depth.projectionKind === 'orthographic') &&
    previous.viewport[0] === depth.viewport.x &&
    previous.viewport[1] === depth.viewport.y &&
    previous.viewport[2] === depth.viewport.width &&
    previous.viewport[3] === depth.viewport.height
  ) {
    return previous;
  }
  const v = depth.viewMatrix;
  const sameObserver =
    sameScale && previous.ecef[0] === x && previous.ecef[1] === y && previous.ecef[2] === z;
  const ecef = sameObserver ? previous.ecef : Object.freeze([x, y, z]);
  const bottomMeters = medium.bottomRadius * 1000;
  const observer = sameObserver
    ? previous.observer
    : Object.freeze([
        (x * bottomMeters) / (radii.x * 1000),
        (y * bottomMeters) / (radii.y * 1000),
        (z * bottomMeters) / (radii.z * 1000),
      ]);
  const height = Math.hypot(...observer) - medium.bottomRadius;
  if (height < -1e-6) {
    throw new TypeError('Underground camera is outside this spherical atmosphere support boundary.');
  }
  const up = sameObserver ? previous.up : _captureUnit(observer[0]!, observer[1]!, observer[2]!);
  const tangentX = sameObserver
    ? previous.tangentX
    : Math.abs(up[2]!) < 0.99
      ? _captureUnit(-up[1]!, up[0]!, 0)
      : _captureUnit(up[2]!, 0, -up[0]!);
  const tangentY = sameObserver
    ? previous.tangentY
    : _captureUnit(
        up[1]! * tangentX[2]! - up[2]! * tangentX[1]!,
        up[2]! * tangentX[0]! - up[0]! * tangentX[2]!,
        up[0]! * tangentX[1]! - up[1]! * tangentX[0]!
      );
  const oldRotation = previous?.inverseViewRotation;
  const sameRotation =
    oldRotation !== undefined &&
    oldRotation[0] === v[0] &&
    oldRotation[1] === v[4] &&
    oldRotation[2] === v[8] &&
    oldRotation[4] === v[1] &&
    oldRotation[5] === v[5] &&
    oldRotation[6] === v[9] &&
    oldRotation[8] === v[2] &&
    oldRotation[9] === v[6] &&
    oldRotation[10] === v[10];
  const inverseViewRotation = sameRotation
    ? oldRotation
    : Object.freeze([v[0]!, v[4]!, v[8]!, 0, v[1]!, v[5]!, v[9]!, 0, v[2]!, v[6]!, v[10]!, 0, 0, 0, 0, 1]);
  const inverseProjection =
    previous !== undefined && _sameValues(previous.inverseProjection, depth.inverseProjection, 16)
      ? previous.inverseProjection
      : Object.freeze(Array.from({ length: 16 }, (_value, index) => depth.inverseProjection[index]!));
  const mapScale = sameScale
    ? previous.mapScale
    : Object.freeze([
        medium.bottomRadius / radii.x,
        medium.bottomRadius / radii.y,
        medium.bottomRadius / radii.z,
      ]);
  const oldViewport = previous?.viewport;
  const viewport =
    oldViewport !== undefined &&
    oldViewport[0] === depth.viewport.x &&
    oldViewport[1] === depth.viewport.y &&
    oldViewport[2] === depth.viewport.width &&
    oldViewport[3] === depth.viewport.height
      ? oldViewport
      : Object.freeze([depth.viewport.x, depth.viewport.y, depth.viewport.width, depth.viewport.height]);
  return Object.freeze({
    sourceDepth: depth,
    sourceViewRevision: depth.viewRevision,
    sourceProjectionRevision: depth.projectionRevision,
    radii: sameScale ? previous.radii : Object.freeze([radii.x, radii.y, radii.z]),
    bottomRadius: medium.bottomRadius,
    ecef,
    observer,
    height: Math.max(height, 0),
    up,
    tangentX,
    tangentY,
    mapScale,
    inverseProjection,
    inverseViewRotation,
    viewport,
    orthographic: depth.projectionKind === 'orthographic',
  });
}
/**
 * @private Inputs are actual admitted Camera/mapping data; compare a fixed dependency count without shape checks or allocation.
 */
function _sameValues(
  left: { readonly [index: number]: number },
  right: { readonly [index: number]: number },
  count: number
): boolean {
  if (left === right) {
    return true;
  }
  for (let index = 0; index < count; index++) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}
/**
 * @private The supported above-ground observer proves these derived bases nonzero; retain original normalization order.
 */
function _captureUnit(x: number, y: number, z: number): readonly number[] {
  const length = Math.hypot(x, y, z);
  return Object.freeze([x / length, y / length, z / length]);
}
