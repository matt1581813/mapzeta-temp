// CSM split/frustum/radius/fade/texel snapping adapted from three-geospatial
// 55e36d6f (MIT,vtHawk2019;Shota Matsuda2024). Reverse-Z/infinite projection,
// the global scaled shell and the guaranteed outside-shell light plane are MapZeta adaptations.
import { Cartesian3, Cartesian4, Matrix4 } from '@cesium/core';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { NaturalLightSnapshot } from '../../environment/lighting/NaturalLightingState.js';
import type { CloudFrameCoordinates } from './CloudFrameCoordinates.js';
import { cloudShadowPacker } from './CloudShaderSource.js';
import { UniformPacker } from '../../../gpu/uniforms/UniformPacker.js';

export interface CloudShadowOptions {
  readonly resolution?: number;
  readonly cascadeCount?: number;
  readonly rangeECMeters?: number;
  readonly splitLambda?: number;
}
export interface CloudShadowConfiguration {
  readonly resolution: number;
  readonly cascadeCount: number;
  readonly rangeECMeters: number;
  readonly splitLambda: number;
}
/** Capture finite Camera view-Z metres;these are not mapped ray lengths. */
export function captureCloudShadowConfiguration(input: CloudShadowOptions = {}): CloudShadowConfiguration {
  const resolution = input.resolution ?? 512;
  const cascadeCount = input.cascadeCount ?? 3;
  const rangeECMeters = input.rangeECMeters ?? 400000;
  const splitLambda = input.splitLambda ?? 0.5;
  if (
    !Number.isInteger(resolution) ||
    resolution < 1 ||
    resolution > 4096 ||
    !Number.isInteger(cascadeCount) ||
    cascadeCount < 1 ||
    cascadeCount > 4 ||
    !Number.isFinite(rangeECMeters) ||
    rangeECMeters <= 0 ||
    !Number.isFinite(splitLambda) ||
    splitLambda < 0 ||
    splitLambda > 1
  ) {
    throw new RangeError(
      'Cloud shadow requires resolution1..4096,cascades1..4,positive finite EC range and lambda0..1.'
    );
  }
  return Object.freeze({ resolution, cascadeCount, rangeECMeters, splitLambda });
}
export const cloudShadowProducerPacker = new UniformPacker({
  members: [
    { name: 'inverseMatrices', type: { kind: 'array', elementType: 'mat4x4<f32>', length: 8 } },
    { name: 'originHigh', type: { kind: 'array', elementType: 'vec4<f32>', length: 8 } },
    { name: 'originLow', type: { kind: 'array', elementType: 'vec4<f32>', length: 8 } },
    { name: 'axisLowU', type: { kind: 'array', elementType: 'vec4<f32>', length: 8 } },
    { name: 'axisLowV', type: { kind: 'array', elementType: 'vec4<f32>', length: 8 } },
    { name: 'dispatch', type: 'vec4<f32>' },
  ],
});

/** Retained CPU geometry. Matrix inputs/outputs are mapped relative metres;
 * cascade selection alone is Camera view-Z EC metres via the full inverse B.
 */
export class CloudShadowCoordinates {
  readonly cornersEC = Array.from({ length: 8 }, () => new Cartesian3());
  readonly cascadeCorners = Array.from({ length: 4 }, () =>
    Array.from({ length: 8 }, () => new Cartesian3())
  );
  readonly values = {
    anchorHigh: [0, 0, 0, 0],
    anchorLow: [0, 0, 0, 0],
    depthRow: [0, 0, 0, 0],
    options: [0, 0, 0, 0],
    intervals: Array.from({ length: 4 }, () => [0, 0, 0, 0]),
    matrices: Array.from({ length: 8 }, () => Array.from(Matrix4.IDENTITY)),
  };
  readonly producer = {
    inverseMatrices: Array.from({ length: 8 }, () => Array.from(Matrix4.IDENTITY)),
    originHigh: Array.from({ length: 8 }, () => [0, 0, 0, 0]),
    originLow: Array.from({ length: 8 }, () => [0, 0, 0, 0]),
    axisLowU: Array.from({ length: 8 }, () => [0, 0, 0, 0]),
    axisLowV: Array.from({ length: 8 }, () => [0, 0, 0, 0]),
    dispatch: [0, 0, 0, 0],
  };
  readonly lightDirections = new Float64Array(6);
  readonly radii = new Float64Array(4);
  readonly nearPlaneCenters = Array.from({ length: 8 }, () => new Cartesian3());
  readonly splits = new Float64Array(4);
  readonly shadowWriter = cloudShadowPacker.createPreparedWriter(this.values);
  readonly producerWriter = cloudShadowProducerPacker.createPreparedWriter(this.producer);
  revision = 0;
  producerRevision = 0;
  nearECMeters = 0;
  farECMeters = 0;
  activeMask = 0;
  /** One bit per source * 4 + cascade, relative to the preceding update. */
  dirtyCascades = 0;
  private readonly _surfaceGrids = new Float64Array(8 * 3);
  private _viewRevision = -1;
  private _projectionRevision = -1;
  private _clipScaleX = 1;
  private _clipScaleY = 1;
  private _temporalCoverage = false;
  private _lightSnapshot: NaturalLightSnapshot | undefined;
  private readonly _B: Cartesian3;
  private readonly _previous = new Float32Array(160);
  private readonly _packed = new Float32Array(
    this.shadowWriter.bytes.buffer,
    this.shadowWriter.bytes.byteOffset,
    160
  );
  private readonly _signature = new Float64Array(8 * 12).fill(NaN);
  private readonly _mappedDirection = new Float64Array(4);
  private readonly _anchor = new Cartesian3();
  private readonly _light = new Cartesian3();
  private readonly _right = new Cartesian3();
  private readonly _up = new Cartesian3();
  private readonly _z = new Cartesian3();
  private readonly _clip = new Cartesian4();
  private readonly _unprojected = new Cartesian4();
  private readonly _world = new Cartesian3();
  private readonly _ec = new Cartesian3();
  /** Fixed admitted configuration and B;all mutable numerical storage is retained. */
  constructor(
    readonly configuration: CloudShadowConfiguration,
    private readonly _radius: number,
    radii: Readonly<Cartesian3>,
    private _shadowTop: number
  ) {
    this._B = new Cartesian3(_radius / radii.x, _radius / radii.y, _radius / radii.z);
    this.values.options[0] = configuration.cascadeCount;
    this.values.options[1] = this.values.options[2] = 1 / configuration.resolution;
    this.values.options[3] = 6;
    this.producer.dispatch[0] = configuration.resolution;
    this.producer.dispatch[1] = configuration.cascadeCount;
  }
  /** Update admitted shell geometry without changing atlas capacity or programs.
   * @param shadowTop Maximum shadow layer height in mapped metres.
   * @returns Whether the next real frame needs a new light plane.
   */
  configure(shadowTop: number): boolean {
    if (this._shadowTop === shadowTop) {
      return false;
    }
    this._shadowTop = shadowTop;
    this._viewRevision = -1;
    return true;
  }
  /** Prepare full-cycle half-pixel coverage only when a physical record is adopted.
   * @param width Admitted record width in physical pixels, not the quarter-size cloud target.
   * @param height Admitted record height in physical pixels.
   * @param temporal Whether this record uses the existing bounded eight-phase raster jitter.
   * @returns No value; the next real geometry update consumes retained clip bounds without per-frame extent checks.
   */
  configureRasterCoverage(width: number, height: number, temporal: boolean): void {
    const clipScaleX = temporal ? 1 + 1 / width : 1;
    const clipScaleY = temporal ? 1 + 1 / height : 1;
    if (
      this._clipScaleX === clipScaleX &&
      this._clipScaleY === clipScaleY &&
      this._temporalCoverage === temporal
    ) {
      return;
    }
    this._clipScaleX = clipScaleX;
    this._clipScaleY = clipScaleY;
    this._temporalCoverage = temporal;
    this._projectionRevision = -1;
  }
  /** Read the actual projection and light geometry only when their dependencies
   * change. Lux magnitude/exposure do not change the baked density field.
   * @returns Light bitmask whose texel world positions or active state changed.
   */
  update(
    view: FrameView,
    light: NaturalLightSnapshot,
    coordinates: CloudFrameCoordinates,
    reuseSurfaceGrid = false
  ): number {
    this.dirtyCascades = 0;
    if (
      this._lightSnapshot === light &&
      this._viewRevision === view.viewRevision &&
      this._projectionRevision === view.projectionRevision
    ) {
      return 0;
    }
    const active = (light.illuminanceLux > 0 ? 1 : 0) | (light.moonIlluminanceLux > 0 ? 2 : 0);
    let directionsChanged = false;
    if (this._lightSnapshot !== light) {
      for (let source = 0; source < 2; source++) {
        if (active & (1 << source)) {
          const direction = source === 0 ? light.direction : light.moonDirection;
          const d = this._mappedDirection;
          d[0] = direction[0]! * this._B.x;
          d[1] = direction[1]! * this._B.y;
          d[2] = direction[2]! * this._B.z;
          const length = Math.hypot(d[0]!, d[1]!, d[2]!);
          for (let i = 0; i < 3; i++) {
            d[i] = d[i]! / length;
          }
          for (let i = 0; i < 3; i++) {
            const index = source * 3 + i;
            if (this.lightDirections[index] !== this._mappedDirection[i]) {
              directionsChanged = true;
            }
            this.lightDirections[index] = this._mappedDirection[i]!;
          }
        }
      }
    }
    this._lightSnapshot = light;
    if (
      this._viewRevision === view.viewRevision &&
      this._projectionRevision === view.projectionRevision &&
      this.activeMask === active &&
      !directionsChanged
    ) {
      return 0;
    }
    const oldActive = this.activeMask;
    this.activeMask = active;
    this._viewRevision = view.viewRevision;
    this._projectionRevision = view.projectionRevision;
    const Bx = this._B.x;
    const By = this._B.y;
    const Bz = this._B.z;
    const anchor = this._anchor;
    anchor.x = coordinates.mappedObserver[0]!;
    anchor.y = coordinates.mappedObserver[1]!;
    anchor.z = coordinates.mappedObserver[2]!;
    for (let i = 0; i < 3; i++) {
      const x = coordinates.mappedObserver[i]!;
      this.values.anchorHigh[i] = Math.fround(x);
      this.values.anchorLow[i] = x - this.values.anchorHigh[i]!;
    }
    // Reverse-Z near=1;far is explicitly finite even when inverseProjection at0 has w0.
    for (let i = 0; i < 4; i++) {
      this._clip.x = i < 2 ? this._clipScaleX : -this._clipScaleX;
      this._clip.y = i === 0 || i === 3 ? this._clipScaleY : -this._clipScaleY;
      this._clip.z = 1;
      this._clip.w = 1;
      Matrix4.multiplyByVector(view.inverseProjection, this._clip, this._unprojected);
      const h = this._unprojected;
      const n = this.cornersEC[i]!;
      n.x = h.x / h.w;
      n.y = h.y / h.w;
      n.z = h.z / h.w;
    }
    const near = -this.cornersEC[0]!.z;
    const orthographic = view.depthConvention === 'reverse-z-finite-orthographic';
    let far = this.configuration.rangeECMeters;
    if (orthographic) {
      this._clip.z = 0;
      Matrix4.multiplyByVector(view.inverseProjection, this._clip, this._unprojected);
      far = Math.min(far, -this._unprojected.z / this._unprojected.w);
    }
    if (far <= near) {
      throw new RangeError('Cloud finite shadow range must exceed the actual Camera near plane.');
    }
    this.nearECMeters = near;
    this.farECMeters = far;
    this.values.anchorHigh[3] = near;
    this.values.anchorLow[3] = far;
    this.values.depthRow[0] = -view.viewMatrix[2]! / Bx;
    this.values.depthRow[1] = -view.viewMatrix[6]! / By;
    this.values.depthRow[2] = -view.viewMatrix[10]! / Bz;
    const count = this.configuration.cascadeCount;
    const lambda = this.configuration.splitLambda;
    for (let i = 0; i < 4; i++) {
      const n = this.cornersEC[i]!;
      const f = this.cornersEC[i + 4]!;
      if (orthographic) {
        f.x = n.x;
        f.y = n.y;
        f.z = -far;
      } else {
        Cartesian3.multiplyByScalar(n, far / near, f);
      }
    }
    for (let cascade = 0; cascade < count; cascade++) {
      const fraction = (cascade + 1) / count;
      const uniform = (near + (far - near) * fraction) / far;
      const logarithmic = (near * (far / near) ** fraction) / far;
      const split = uniform + (logarithmic - uniform) * lambda;
      this.splits[cascade] = split;
      const interval = this.values.intervals[cascade]!;
      interval[0] = cascade === 0 ? 0 : this.splits[cascade - 1]!;
      interval[1] = split;
      const corners = this.cascadeCorners[cascade]!;
      for (let i = 0; i < 8; i++) {
        const t = i < 4 ? interval[0]! : cascade === count - 1 ? 1 : split;
        const n = this.cornersEC[i % 4]!;
        const f = this.cornersEC[(i % 4) + 4]!;
        Cartesian3.lerp(n, f, t, this._ec);
        Matrix4.multiplyByPointAsVector(view.inverseViewMatrix, this._ec, this._world);
        corners[i]!.x = this._world.x * Bx;
        corners[i]!.y = this._world.y * By;
        corners[i]!.z = this._world.z * Bz;
      }
      const farZ = -near - (far - near) * (cascade === count - 1 ? 1 : split);
      let diameter = 0;
      for (let a = 0; a < 8; a++) {
        for (let b = a + 1; b < 8; b++) {
          diameter = Math.max(diameter, Cartesian3.distance(corners[a]!, corners[b]!));
        }
      }
      this.radii[cascade] =
        0.5 * diameter + 0.125 * (farZ / (far - near)) ** 2 * (far - near) * Math.max(Bx, By, Bz);
    }
    this.values.intervals[0]![2] = active & 1 ? 0 : -1;
    this.values.intervals[0]![3] = active & 2 ? count : -1;
    let dirtyMask = active & ~oldActive;
    for (let source = 0; source < 2; source++) {
      if (active & (1 << source)) {
        Cartesian3.fromElements(
          this.lightDirections[source * 3]!,
          this.lightDirections[source * 3 + 1]!,
          this.lightDirections[source * 3 + 2]!,
          this._light
        );
        Cartesian3.negate(this._light, this._z);
        Cartesian3.cross(
          Math.abs(this._z.y) > 0.999999 ? Cartesian3.UNIT_Z : Cartesian3.UNIT_Y,
          this._z,
          this._right
        );
        Cartesian3.normalize(this._right, this._right);
        Cartesian3.cross(this._z, this._right, this._up);
        for (let cascade = 0; cascade < count; cascade++) {
          if (this._cascade(source, cascade, reuseSurfaceGrid) || !(oldActive & (1 << source))) {
            this.dirtyCascades |= 1 << (source * 4 + cascade);
            dirtyMask |= 1 << source;
          }
        }
      }
    }
    if (dirtyMask) {
      this.producerRevision++;
    }
    this.shadowWriter.write();
    const packed = this._packed;
    let changed = false;
    for (let i = 0; i < 160; i++) {
      if (packed[i] !== this._previous[i]) {
        changed = true;
        this._previous[i] = packed[i]!;
      }
    }
    if (changed) {
      this.revision++;
    }
    return dirtyMask;
  }
  /** Full inverse matrix and absolute normalized near-plane pair share the same
   * xy map. Keeping the plane beyond the entire sphere removes the original
   * view-dependent1000m light-distance heuristic from the BSM start contract.
   */
  private _cascade(source: number, cascade: number, reuseSurfaceGrid: boolean): boolean {
    const u = this._right;
    const v = this._up;
    const L = this._light;
    const anchor = this._anchor;
    const corners = this.cascadeCorners[cascade]!;
    let radius = this.radii[cascade]!;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of corners) {
      const x = Cartesian3.dot(u, p);
      const y = Cartesian3.dot(v, p);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    const anchorX = Cartesian3.dot(u, anchor);
    const anchorY = Cartesian3.dot(v, anchor);
    const texel = (2 * radius) / this.configuration.resolution;
    let centerX = Math.round((anchorX + (minX + maxX) * 0.5) / texel) * texel;
    let centerY = Math.round((anchorY + (minY + maxY) * 0.5) / texel) * texel;
    if (this._temporalCoverage) {
      // At admitted atlas resolutions 1/2, snapping can move even the expanded hull outside the map.
      // The original radius spans its diameter; these nonempty center intervals preserve all hull corners.
      centerX = Math.max(maxX + anchorX - radius, Math.min(minX + anchorX + radius, centerX));
      centerY = Math.max(maxY + anchorY - radius, Math.min(minY + anchorY + radius, centerY));
    }
    const index = source * 4 + cascade;
    if (reuseSurfaceGrid) {
      // Compare against the retained light-space grid, so repeated sub-texel translations
      // cannot accumulate unnoticed. Both the sampling and producer matrices use that grid.
      const slot = index * 3;
      const oldX = this._surfaceGrids[slot]!;
      const oldY = this._surfaceGrids[slot + 1]!;
      const oldRadius = this._surfaceGrids[slot + 2]!;
      const edgeShift =
        Math.max(Math.abs(centerX - oldX), Math.abs(centerY - oldY)) + Math.abs(radius - oldRadius);
      if (
        edgeShift <= texel * 0.001 &&
        oldX - oldRadius <= minX + anchorX &&
        oldX + oldRadius >= maxX + anchorX &&
        oldY - oldRadius <= minY + anchorY &&
        oldY + oldRadius >= maxY + anchorY
      ) {
        centerX = oldX;
        centerY = oldY;
        radius = oldRadius;
      } else {
        this._surfaceGrids[slot] = centerX;
        this._surfaceGrids[slot + 1] = centerY;
        this._surfaceGrids[slot + 2] = radius;
      }
    }
    const matrix = this.values.matrices[index]!;
    const inverse = this.producer.inverseMatrices[index]!;
    const planeRadius = this._radius + this._shadowTop + 1000;
    const center = this.nearPlaneCenters[index]!;
    center.x = u.x * centerX + v.x * centerY + L.x * planeRadius;
    center.y = u.y * centerX + v.y * centerY + L.y * planeRadius;
    center.z = u.z * centerX + v.z * centerY + L.z * planeRadius;
    const high = this.producer.originHigh[index]!;
    const low = this.producer.originLow[index]!;
    let dirty = false;
    for (let i = 0; i < 3; i++) {
      const a = i === 0 ? u.x : i === 1 ? u.y : u.z;
      const b = i === 0 ? v.x : i === 1 ? v.y : v.z;
      const l = i === 0 ? L.x : i === 1 ? L.y : L.z;
      const c = i === 0 ? center.x : i === 1 ? center.y : center.z;
      const origin = i === 0 ? anchor.x : i === 1 ? anchor.y : anchor.z;
      matrix[i * 4] = a / radius;
      matrix[i * 4 + 1] = b / radius;
      matrix[i * 4 + 2] = -l / planeRadius;
      matrix[i * 4 + 3] = 0;
      inverse[i] = a * radius;
      inverse[i + 4] = b * radius;
      inverse[i + 8] = -l * planeRadius;
      inverse[i + 12] = c - l * planeRadius - origin;
      this.producer.axisLowU[index]![i] = a * radius - Math.fround(a * radius);
      this.producer.axisLowV[index]![i] = b * radius - Math.fround(b * radius);
      high[i] = Math.fround(c);
      low[i] = c - high[i]!;
      const base = index * 12 + i;
      if (
        this._signature[base] !== a * radius ||
        this._signature[base + 3] !== b * radius ||
        this._signature[base + 6] !== c ||
        this._signature[base + 9] !== l
      ) {
        dirty = true;
      }
      this._signature[base] = a * radius;
      this._signature[base + 3] = b * radius;
      this._signature[base + 6] = c;
      this._signature[base + 9] = l;
    }
    matrix[12] = -(centerX - anchorX) / radius;
    matrix[13] = -(centerY - anchorY) / radius;
    matrix[14] = -Cartesian3.dot(L, anchor) / planeRadius;
    matrix[15] = 1;
    inverse[3] = inverse[7] = inverse[11] = 0;
    inverse[15] = 1;
    return dirty;
  }
}
