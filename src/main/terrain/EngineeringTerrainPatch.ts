import { Cartesian3, Ellipsoid, FixedFrameTransforms, Matrix3, Matrix4 } from '@cesium/core';
import type { CachePolicyReference } from '../../shared/data/CacheData.js';
import type { ModelHandle } from '../ModelHandle.js';
import type { SceneHandle } from '../SceneHandle.js';

export interface EngineeringTerrainOrigin {
  readonly longitudeDegrees: number;
  readonly latitudeDegrees: number;
  readonly heightMeters?: number;
}

/**
 * Route A public placement options for mounting an offline-compiled irregular engineering TIN (`.mzn` v1)
 * onto the WGS84 Globe (dams, quarries, cliff overhangs, tunnels, photogrammetry patches).
 */
export interface EngineeringTerrainPatchOptions {
  /** URL to the compiled MZN v1 manifest (`*.mzn.json`). */
  readonly url: string;
  /** Geodetic ENU origin anchoring local metric engineering coordinates on the Globe. */
  readonly origin: EngineeringTerrainOrigin;
  /** Optional local ENU yaw rotation in degrees clockwise from East-North (default `0`). */
  readonly headingDegrees?: number;
  /** Uniform scale multiplier (default `1`). */
  readonly scale?: number;
  /** Initial visibility (default `true`). */
  readonly show?: boolean;
  /** Optional persistent cache policy reference created by `scene.resourceCache.createCachePolicy`. */
  readonly cache?: CachePolicyReference;
  /** Optional ellipsoid (defaults to `Ellipsoid.WGS84`). */
  readonly ellipsoid?: Ellipsoid;
  readonly signal?: AbortSignal;
}

/** Compute the exact Float64 ECEF placement Matrix4 from an ENU origin + optional heading angle. */
export function computeEngineeringTerrainMatrix(
  origin: EngineeringTerrainOrigin,
  headingDegrees = 0,
  ellipsoid: Ellipsoid = Ellipsoid.WGS84
): Matrix4 {
  const lon = origin.longitudeDegrees;
  const lat = origin.latitudeDegrees;
  const height = origin.heightMeters ?? 0;
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || !Number.isFinite(height)) {
    throw new TypeError('EngineeringTerrainPatch origin coordinates must be finite numbers.');
  }
  if (!Number.isFinite(headingDegrees)) {
    throw new TypeError('EngineeringTerrainPatch headingDegrees must be finite.');
  }
  const worldPos = Cartesian3.fromDegrees(lon, lat, height, ellipsoid);
  const enu = FixedFrameTransforms.eastNorthUpToFixedFrame(worldPos, ellipsoid);
  if (headingDegrees === 0) {
    return enu;
  }
  const rotZ = Matrix3.fromRotationZ((-headingDegrees * Math.PI) / 180);
  const rotMat = Matrix4.fromRotation(rotZ);
  return Matrix4.multiply(enu, rotMat, new Matrix4());
}

/** Live handle for a Route A MZN engineering TIN mounted on the Globe via MapZeta's unified Model Nanite. */
export class EngineeringTerrainPatch {
  readonly model: ModelHandle;
  private _origin: EngineeringTerrainOrigin;
  private _headingDegrees: number;
  private readonly _ellipsoid: Ellipsoid;
  private _modelMatrix: Matrix4;

  constructor(
    model: ModelHandle,
    origin: EngineeringTerrainOrigin,
    headingDegrees: number,
    ellipsoid: Ellipsoid,
    modelMatrix: Matrix4
  ) {
    this.model = model;
    this._origin = origin;
    this._headingDegrees = headingDegrees;
    this._ellipsoid = ellipsoid;
    this._modelMatrix = modelMatrix;
  }

  get origin(): EngineeringTerrainOrigin {
    return this._origin;
  }

  get modelMatrix(): Matrix4 {
    return this._modelMatrix;
  }

  /** Reposition this engineering TIN patch cleanly on the WGS84 ellipsoid. */
  async setOrigin(origin: EngineeringTerrainOrigin, headingDegrees = this._headingDegrees): Promise<void> {
    const nextMatrix = computeEngineeringTerrainMatrix(origin, headingDegrees, this._ellipsoid);
    this._origin = origin;
    this._headingDegrees = headingDegrees;
    this._modelMatrix = nextMatrix;
    await this.model.configure({ modelMatrix: nextMatrix });
  }

  async setVisible(show: boolean): Promise<void> {
    await this.model.configure({ show });
  }

  async destroy(): Promise<void> {
    await this.model.destroy();
  }
}

/**
 * Mount a compiled Route A irregular engineering TIN (`.mzn` v1) directly onto the WGS84 Globe
 * through MapZeta's unified Model Nanite runtime (full BVH + HZB + VisBuffer + irregular overhang support).
 */
export async function addEngineeringTerrainPatch(
  scene: SceneHandle,
  options: EngineeringTerrainPatchOptions
): Promise<EngineeringTerrainPatch> {
  const ellipsoid = options.ellipsoid ?? Ellipsoid.WGS84;
  const headingDegrees = options.headingDegrees ?? 0;
  const modelMatrix = computeEngineeringTerrainMatrix(options.origin, headingDegrees, ellipsoid);
  const model = await scene.models.add({
    type: 'mzn',
    url: options.url,
    modelMatrix,
    scale: options.scale ?? 1,
    show: options.show ?? true,
    ...(options.cache === undefined ? {} : { cache: options.cache }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return new EngineeringTerrainPatch(model, options.origin, headingDegrees, ellipsoid, modelMatrix);
}
