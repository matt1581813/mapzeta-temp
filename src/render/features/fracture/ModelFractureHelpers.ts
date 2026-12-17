import { BoundingSphere, Cartesian3, Ellipsoid, Matrix4 } from '@cesium/core';
import type { NormalizedFeatureFractureOptions } from '../../../shared/protocol/FeatureFractureProtocol.js';
import {
  getDestructionMaterialPreset,
  type ResolvedDestructionMaterial,
} from '../../../shared/destruction/DestructionMaterialPresets.js';

export function rotateVecByInvQuat(
  quat: readonly [number, number, number, number],
  v: readonly [number, number, number]
): readonly [number, number, number] {
  const qx = -quat[0];
  const qy = -quat[1];
  const qz = -quat[2];
  const qw = quat[3];
  const tx = 2 * (qy * v[2] - qz * v[1]);
  const ty = 2 * (qz * v[0] - qx * v[2]);
  const tz = 2 * (qx * v[1] - qy * v[0]);
  return [
    v[0] + qw * tx + (qy * tz - qz * ty),
    v[1] + qw * ty + (qz * tx - qx * tz),
    v[2] + qw * tz + (qx * ty - qy * tx),
  ];
}

export function deriveFractureInteriorColor(
  exterior: readonly [number, number, number, number],
  translucent: boolean,
  material: ResolvedDestructionMaterial,
  override?: readonly [number, number, number, number],
  fallbackBase?: readonly [number, number, number, number]
): readonly [number, number, number, number] {
  if (override !== undefined) {
    return override;
  }
  if (translucent || material === 'glass' || material === 'temperedGlass' || material === 'laminatedGlass') {
    // Crisp light frosted glass edge.
    return [
      Math.min(1, exterior[0] * 1.12 + 0.24),
      Math.min(1, exterior[1] * 1.12 + 0.24),
      Math.min(1, exterior[2] * 1.1 + 0.22),
      Math.min(0.84, Math.max(0.56, exterior[3] + 0.24)),
    ];
  }
  const base = fallbackBase ?? getDestructionMaterialPreset(material).defaultInteriorColor;
  // Blend the material preset's authentic cross-section tone (concrete grey, bright brushed steel,
  // warm masonry stone, or timber grain) with a subtle exterior tint so cuts stay legible.
  return [
    Math.max(0.06, base[0] * 0.72 + exterior[0] * 0.28),
    Math.max(0.06, base[1] * 0.72 + exterior[1] * 0.28),
    Math.max(0.06, base[2] * 0.72 + exterior[2] * 0.28),
    1.0,
  ];
}

export function transformRayAndImpactToLocal(
  worldMatrix: Matrix4,
  ray: { readonly origin: Cartesian3; readonly direction: Cartesian3 } | undefined,
  options: NormalizedFeatureFractureOptions
): {
  readonly rayOriginLocal?: readonly [number, number, number];
  readonly rayDirLocal?: readonly [number, number, number];
  readonly impactLocal?: readonly [number, number, number];
  readonly impactNormalLocal?: readonly [number, number, number];
} {
  const inv = Matrix4.inverse(worldMatrix, new Matrix4());
  let rayOriginLocal: readonly [number, number, number] | undefined;
  let rayDirLocal: readonly [number, number, number] | undefined;
  let impactLocal: readonly [number, number, number] | undefined;
  let impactNormalLocal: readonly [number, number, number] | undefined;
  if (ray !== undefined) {
    const o = Matrix4.multiplyByPoint(inv, ray.origin, new Cartesian3());
    const d = Matrix4.multiplyByPointAsVector(inv, ray.direction, new Cartesian3());
    Cartesian3.normalize(d, d);
    rayOriginLocal = [o.x, o.y, o.z];
    rayDirLocal = [d.x, d.y, d.z];
  }
  if (options.impactPoint !== undefined) {
    const pt = Matrix4.multiplyByPoint(
      inv,
      new Cartesian3(options.impactPoint[0], options.impactPoint[1], options.impactPoint[2]),
      new Cartesian3()
    );
    impactLocal = [pt.x, pt.y, pt.z];
  }
  if (options.impactNormal !== undefined) {
    const n = Matrix4.multiplyByPointAsVector(
      inv,
      new Cartesian3(options.impactNormal[0], options.impactNormal[1], options.impactNormal[2]),
      new Cartesian3()
    );
    Cartesian3.normalize(n, n);
    impactNormalLocal = [n.x, n.y, n.z];
  }
  return {
    ...(rayOriginLocal === undefined ? {} : { rayOriginLocal }),
    ...(rayDirLocal === undefined ? {} : { rayDirLocal }),
    ...(impactLocal === undefined ? {} : { impactLocal }),
    ...(impactNormalLocal === undefined ? {} : { impactNormalLocal }),
  };
}

/** Compute local ENU up direction and realistic ground-plane height so falling shards settle on ground. */
export function computeFractureGroundFrame(
  worldMatrix: Matrix4,
  bounds: BoundingSphere | undefined,
  instanceCount: number
): { readonly upLocal: readonly [number, number, number]; readonly groundLevelLocal: number } {
  const anchor =
    bounds !== undefined
      ? Cartesian3.clone(bounds.center, new Cartesian3())
      : Matrix4.getTranslation(worldMatrix, new Cartesian3());
  const anchorMag = Cartesian3.magnitude(anchor);
  const upWorld =
    anchorMag > 1e5 ? Cartesian3.normalize(anchor, new Cartesian3()) : new Cartesian3(0, 0, 1);

  let groundProjWorld: number;
  if (anchorMag > 1e5) {
    const surface = Ellipsoid.WGS84.scaleToGeodeticSurface(anchor, new Cartesian3());
    const surfaceProj = surface !== undefined ? Cartesian3.dot(surface, upWorld) : anchorMag - 5;
    const modelCenterProj = Cartesian3.dot(anchor, upWorld);
    const modelRadius = bounds?.radius ?? 10;
    const heightAboveSurface = modelCenterProj - modelRadius - surfaceProj;
    if (instanceCount === 1 && heightAboveSurface > 12) {
      // Elevated single glTF fixture: place virtual floor slightly below the fixture so shards stay in view.
      groundProjWorld = Math.max(
        surfaceProj,
        modelCenterProj - modelRadius - Math.min(8, modelRadius * 2.5)
      );
    } else {
      groundProjWorld = surfaceProj;
    }
  } else {
    const modelCenterProj = Cartesian3.dot(anchor, upWorld);
    const modelRadius = bounds?.radius ?? 2;
    groundProjWorld = modelCenterProj - modelRadius - Math.min(4, modelRadius);
  }

  const inv = Matrix4.inverse(worldMatrix, new Matrix4());
  const upLocalVec = Matrix4.multiplyByPointAsVector(inv, upWorld, new Cartesian3());
  Cartesian3.normalize(upLocalVec, upLocalVec);
  const groundPtWorld = Cartesian3.multiplyByScalar(upWorld, groundProjWorld, new Cartesian3());
  const groundPtLocal = Matrix4.multiplyByPoint(inv, groundPtWorld, new Cartesian3());
  const groundLevelLocal = Cartesian3.dot(groundPtLocal, upLocalVec);
  return {
    upLocal: [upLocalVec.x, upLocalVec.y, upLocalVec.z],
    groundLevelLocal,
  };
}

export function extractGltfDrawFeatureMesh(
  srcPos: Float32Array<ArrayBuffer>,
  srcIdx: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>,
  fids: Uint32Array<ArrayBuffer> | undefined,
  featureId: number | bigint | undefined
): { readonly positions: Float32Array<ArrayBuffer>; readonly indices: Uint32Array<ArrayBuffer> } {
  if (featureId === undefined || fids === undefined) {
    const positions = new Float32Array(new ArrayBuffer(srcPos.byteLength));
    positions.set(srcPos);
    const indices = new Uint32Array(new ArrayBuffer(srcIdx.length * 4));
    indices.set(srcIdx);
    return { positions, indices };
  }
  const targetFid = Number(featureId);
  const outPos: number[] = [];
  const outIdx: number[] = [];
  const remap = new Map<number, number>();
  const emit = (v: number): number => {
    let id = remap.get(v);
    if (id === undefined) {
      id = outPos.length / 3;
      outPos.push(srcPos[v * 3]!, srcPos[v * 3 + 1]!, srcPos[v * 3 + 2]!);
      remap.set(v, id);
    }
    return id;
  };
  for (let i = 0; i + 2 < srcIdx.length; i += 3) {
    const v0 = srcIdx[i]!;
    const v1 = srcIdx[i + 1]!;
    const v2 = srcIdx[i + 2]!;
    if (fids[v0] === targetFid) {
      outIdx.push(emit(v0), emit(v1), emit(v2));
    }
  }
  const positions = new Float32Array(new ArrayBuffer(outPos.length * 4));
  positions.set(outPos);
  const indices = new Uint32Array(new ArrayBuffer(outIdx.length * 4));
  indices.set(outIdx);
  return { positions, indices };
}
