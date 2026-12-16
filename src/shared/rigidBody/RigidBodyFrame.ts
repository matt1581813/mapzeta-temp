import { Cartesian3, Ellipsoid, FixedFrameTransforms, Matrix3, Matrix4, Quaternion } from '@cesium/core';
import type { RbMutableQuat, RbMutableVec3, RbQuat, RbVec3 } from '../protocol/RigidBodyProtocol.js';

const GEOGRAPHIC_MAGNITUDE_THRESHOLD = 1e5;

/**
 * Shared double-precision local ENU simulation frame anchored at one WGS84 origin (or identity
 * for non-geographic local scenes). All rigid bodies from different tiles or models enter this
 * common metric space so shards collide accurately across tiles without ECEF float32 jitter.
 */
export interface RigidBodyWorldFrame {
  readonly geographic: boolean;
  readonly originEcef: Cartesian3;
  readonly enuToEcef: Matrix4;
  readonly ecefToEnu: Matrix4;
  readonly groundOffset: number;
}

/**
 * Precomputed double-precision mapping between one fracture group's local coordinate frame and
 * the shared ENU rigid-body simulation frame.
 */
export class RigidBodyGroupTransform {
  readonly localToSim: Matrix4;
  readonly simToLocal: Matrix4;
  readonly rotLocalToSim: RbQuat;
  readonly rotSimToLocal: RbQuat;
  readonly scaleLocalToSim: RbVec3;

  private readonly _tmpPt = new Cartesian3();
  private readonly _tmpOut = new Cartesian3();

  constructor(frame: RigidBodyWorldFrame, groupWorldMatrix: Matrix4) {
    this.localToSim = Matrix4.multiply(frame.ecefToEnu, groupWorldMatrix, new Matrix4());
    this.simToLocal = Matrix4.inverse(this.localToSim, new Matrix4());

    // Extract column scales and orthonormalized rotation matrix from the upper 3x3 block.
    const m = this.localToSim;
    const c0x = m[0]!;
    const c0y = m[1]!;
    const c0z = m[2]!;
    const c1x = m[4]!;
    const c1y = m[5]!;
    const c1z = m[6]!;
    const c2x = m[8]!;
    const c2y = m[9]!;
    const c2z = m[10]!;

    const sx = Math.max(1e-6, Math.hypot(c0x, c0y, c0z));
    const sy = Math.max(1e-6, Math.hypot(c1x, c1y, c1z));
    const sz = Math.max(1e-6, Math.hypot(c2x, c2y, c2z));
    this.scaleLocalToSim = [sx, sy, sz];

    // Normalized columns form the local->sim orthonormal basis (handle reflection cleanly).
    const r00 = c0x / sx;
    const r10 = c0y / sx;
    const r20 = c0z / sx;
    const r01 = c1x / sy;
    const r11 = c1y / sy;
    const r21 = c1z / sy;
    let r02 = c2x / sz;
    let r12 = c2y / sz;
    let r22 = c2z / sz;

    const det = r00 * (r11 * r22 - r12 * r21) - r01 * (r10 * r22 - r12 * r20) + r02 * (r10 * r21 - r11 * r20);
    if (det < 0) {
      r02 = -r02;
      r12 = -r12;
      r22 = -r22;
    }

    const rotMat = new Matrix3(r00, r01, r02, r10, r11, r12, r20, r21, r22);
    const q = Quaternion.normalize(Quaternion.fromRotationMatrix(rotMat, new Quaternion()), new Quaternion());
    this.rotLocalToSim = [q.x, q.y, q.z, q.w];
    this.rotSimToLocal = [-q.x, -q.y, -q.z, q.w];
  }

  /** Transform a point from group-local coordinates into shared ENU simulation meters. */
  localPointToSim(posLocal: RbVec3, out: RbMutableVec3): RbMutableVec3 {
    this._tmpPt.x = posLocal[0];
    this._tmpPt.y = posLocal[1];
    this._tmpPt.z = posLocal[2];
    Matrix4.multiplyByPoint(this.localToSim, this._tmpPt, this._tmpOut);
    out[0] = this._tmpOut.x;
    out[1] = this._tmpOut.y;
    out[2] = this._tmpOut.z;
    return out;
  }

  /** Transform a linear vector (velocity or offset) from group-local coordinates into ENU simulation space. */
  localVectorToSim(vecLocal: RbVec3, out: RbMutableVec3): RbMutableVec3 {
    this._tmpPt.x = vecLocal[0];
    this._tmpPt.y = vecLocal[1];
    this._tmpPt.z = vecLocal[2];
    Matrix4.multiplyByPointAsVector(this.localToSim, this._tmpPt, this._tmpOut);
    out[0] = this._tmpOut.x;
    out[1] = this._tmpOut.y;
    out[2] = this._tmpOut.z;
    return out;
  }

  /** Rotate a pure direction or angular velocity vector from group-local frame into ENU simulation space. */
  localAngularToSim(angLocal: RbVec3, out: RbMutableVec3): RbMutableVec3 {
    return rotateVecByQuatInto(this.rotLocalToSim, angLocal, out);
  }

  /** Compose a group-local orientation quaternion into the shared ENU simulation frame. */
  localQuatToSim(quatLocal: RbQuat, out: RbMutableQuat): RbMutableQuat {
    return multiplyQuatNormalized(this.rotLocalToSim, quatLocal, out);
  }

  /** Map a rigid-body pose from shared ENU simulation space back into the group-local frame. */
  simPoseToLocal(
    posSim: RbVec3,
    quatSim: RbQuat,
    outPosLocal: RbMutableVec3,
    outQuatLocal: RbMutableQuat
  ): void {
    this._tmpPt.x = posSim[0];
    this._tmpPt.y = posSim[1];
    this._tmpPt.z = posSim[2];
    Matrix4.multiplyByPoint(this.simToLocal, this._tmpPt, this._tmpOut);
    outPosLocal[0] = this._tmpOut.x;
    outPosLocal[1] = this._tmpOut.y;
    outPosLocal[2] = this._tmpOut.z;
    multiplyQuatNormalized(this.rotSimToLocal, quatSim, outQuatLocal);
  }

  /** Map a linear vector from shared ENU simulation space back into the group-local frame. */
  simVectorToLocal(vecSim: RbVec3, outLocal: RbMutableVec3): RbMutableVec3 {
    this._tmpPt.x = vecSim[0];
    this._tmpPt.y = vecSim[1];
    this._tmpPt.z = vecSim[2];
    Matrix4.multiplyByPointAsVector(this.simToLocal, this._tmpPt, this._tmpOut);
    outLocal[0] = this._tmpOut.x;
    outLocal[1] = this._tmpOut.y;
    outLocal[2] = this._tmpOut.z;
    return outLocal;
  }

  /** Map an angular velocity vector from shared ENU simulation space back into the group-local frame. */
  simAngularToLocal(angSim: RbVec3, outLocal: RbMutableVec3): RbMutableVec3 {
    return rotateVecByQuatInto(this.rotSimToLocal, angSim, outLocal);
  }
}

/**
 * Create a shared double-precision ENU simulation frame from a seed group's world matrix,
 * local up direction, and local ground plane offset.
 */
export function createRigidBodyWorldFrame(
  groupWorldMatrix: Matrix4,
  upLocal: RbVec3,
  groundLevelLocal: number,
  seedPointLocal: RbVec3 = [0, 0, 0]
): RigidBodyWorldFrame {
  const seedEcef = Matrix4.multiplyByPoint(
    groupWorldMatrix,
    new Cartesian3(seedPointLocal[0], seedPointLocal[1], seedPointLocal[2]),
    new Cartesian3()
  );
  const mag = Cartesian3.magnitude(seedEcef);

  if (mag > GEOGRAPHIC_MAGNITUDE_THRESHOLD) {
    const surfaceOrigin =
      Ellipsoid.WGS84.scaleToGeodeticSurface(seedEcef, new Cartesian3()) ?? Cartesian3.clone(seedEcef);
    const enuToEcef = FixedFrameTransforms.eastNorthUpToFixedFrame(
      surfaceOrigin,
      Ellipsoid.WGS84,
      new Matrix4()
    );
    const ecefToEnu = Matrix4.inverseTransformation(enuToEcef, new Matrix4());

    // Project the caller's ground point (groundLevelLocal * upLocal) into shared ENU Z.
    const groundPtLocal = new Cartesian3(
      upLocal[0] * groundLevelLocal,
      upLocal[1] * groundLevelLocal,
      upLocal[2] * groundLevelLocal
    );
    const groundPtEcef = Matrix4.multiplyByPoint(groupWorldMatrix, groundPtLocal, new Cartesian3());
    const groundPtEnu = Matrix4.multiplyByPoint(ecefToEnu, groundPtEcef, new Cartesian3());

    return {
      geographic: true,
      originEcef: surfaceOrigin,
      enuToEcef,
      ecefToEnu,
      groundOffset: groundPtEnu.z,
    };
  }

  // Non-geographic local scene: align simulation +Z with the world-space up vector.
  const upWorld = Matrix4.multiplyByPointAsVector(
    groupWorldMatrix,
    new Cartesian3(upLocal[0], upLocal[1], upLocal[2]),
    new Cartesian3()
  );
  if (Cartesian3.magnitudeSquared(upWorld) < 1e-12) {
    upWorld.x = 0;
    upWorld.y = 0;
    upWorld.z = 1;
  } else {
    Cartesian3.normalize(upWorld, upWorld);
  }

  const ref = Math.abs(upWorld.z) < 0.9 ? new Cartesian3(0, 0, 1) : new Cartesian3(1, 0, 0);
  const east = Cartesian3.normalize(Cartesian3.cross(ref, upWorld, new Cartesian3()), new Cartesian3());
  const north = Cartesian3.normalize(Cartesian3.cross(upWorld, east, new Cartesian3()), new Cartesian3());
  const origin = new Cartesian3(0, 0, 0);
  const enuToEcef = new Matrix4(
    east.x,
    north.x,
    upWorld.x,
    0,
    east.y,
    north.y,
    upWorld.y,
    0,
    east.z,
    north.z,
    upWorld.z,
    0,
    0,
    0,
    0,
    1
  );
  const ecefToEnu = Matrix4.inverseTransformation(enuToEcef, new Matrix4());

  const groundPtLocal = new Cartesian3(
    upLocal[0] * groundLevelLocal,
    upLocal[1] * groundLevelLocal,
    upLocal[2] * groundLevelLocal
  );
  const groundPtWorld = Matrix4.multiplyByPoint(groupWorldMatrix, groundPtLocal, new Cartesian3());
  const groundPtSim = Matrix4.multiplyByPoint(ecefToEnu, groundPtWorld, new Cartesian3());

  return {
    geographic: false,
    originEcef: origin,
    enuToEcef,
    ecefToEnu,
    groundOffset: groundPtSim.z,
  };
}

/**
 * Extract an orthonormal double-precision WGS84 ENU basis (`east`, `north`, `up`) at `originEcef`.
 * Returns `false` and writes identity `(X, Y, Z)` axes when `|originEcef| <= 1000` (non-geographic local frame).
 * Caller supplies scratch `Cartesian3` / `Matrix4` objects so per-frame render paths stay zero-allocation.
 */
export function extractOrthonormalEnuBasis(
  originEcef: readonly [number, number, number],
  outEast: Cartesian3,
  outNorth: Cartesian3,
  outUp: Cartesian3,
  scratchOrigin?: Cartesian3,
  scratchEnu?: Matrix4
): boolean {
  const origin = Cartesian3.fromElements(
    originEcef[0],
    originEcef[1],
    originEcef[2],
    scratchOrigin ?? new Cartesian3()
  );
  if (Cartesian3.magnitude(origin) <= 1000) {
    Cartesian3.fromElements(1, 0, 0, outEast);
    Cartesian3.fromElements(0, 1, 0, outNorth);
    Cartesian3.fromElements(0, 0, 1, outUp);
    return false;
  }
  const enu = FixedFrameTransforms.eastNorthUpToFixedFrame(origin, undefined, scratchEnu ?? new Matrix4());
  Matrix4.multiplyByPointAsVector(enu, Cartesian3.UNIT_X, outEast);
  Matrix4.multiplyByPointAsVector(enu, Cartesian3.UNIT_Y, outNorth);
  Matrix4.multiplyByPointAsVector(enu, Cartesian3.UNIT_Z, outUp);
  Cartesian3.normalize(outEast, outEast);
  Cartesian3.normalize(outNorth, outNorth);
  Cartesian3.normalize(outUp, outUp);
  return true;
}

/** Rotate vector v by unit quaternion q (xyzw) without allocating. */
export function rotateVecByQuatInto(q: RbQuat, v: RbVec3, out: RbMutableVec3): RbMutableVec3 {
  const qx = q[0];
  const qy = q[1];
  const qz = q[2];
  const qw = q[3];
  const tx = 2 * (qy * v[2] - qz * v[1]);
  const ty = 2 * (qz * v[0] - qx * v[2]);
  const tz = 2 * (qx * v[1] - qy * v[0]);
  out[0] = v[0] + qw * tx + (qy * tz - qz * ty);
  out[1] = v[1] + qw * ty + (qz * tx - qx * tz);
  out[2] = v[2] + qw * tz + (qx * ty - qy * tx);
  return out;
}

/** Multiply two xyzw quaternions (a * b) and normalize into caller-owned storage. */
export function multiplyQuatNormalized(a: RbQuat, b: RbQuat, out: RbMutableQuat): RbMutableQuat {
  const x = a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1];
  const y = a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0];
  const z = a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3];
  const w = a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2];
  const len = Math.hypot(x, y, z, w);
  if (len > 1e-6) {
    const inv = 1 / len;
    out[0] = x * inv;
    out[1] = y * inv;
    out[2] = z * inv;
    out[3] = w * inv;
  } else {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    out[3] = 1;
  }
  return out;
}
