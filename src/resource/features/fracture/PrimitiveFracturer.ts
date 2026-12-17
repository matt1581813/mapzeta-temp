import {
  FRACTURE_MAX_PIECES,
  FRACTURE_MIN_PIECES,
  type FracturePackagePayload,
  type NormalizedFeatureFractureOptions,
  type ResolvedFracturePattern,
} from '../../../shared/protocol/FeatureFractureProtocol.js';
import {
  getDestructionMaterialPreset,
  resolveDestructionMaterial,
} from '../../../shared/destruction/DestructionMaterialPresets.js';
import {
  buildClusterSplitPieces,
  buildRadialGlassPieces,
  buildVoronoiSolidPieces,
  buildWoodSplinterPieces,
} from './slicer/FracturePatterns.js';
import {
  cross3,
  intersectRayMesh,
  makeClipTriangle,
  MAX_BSP_TRIANGLES,
  mulberry32,
  normalize3,
  SLICER_EPS,
  type ClipTriangle,
  type PieceBuilder,
  type Vec3,
} from './slicer/SlicerMath.js';

export { intersectRayMesh, type ClipTriangle, type CutPlane } from './slicer/SlicerMath.js';
export { splitMeshByPlane } from './slicer/MeshPlaneClipper.js';

/**
 * Resolve the effective target shard count for a mesh from either scale-adaptive percentage
 * `fractureDensity` ([0.05, 1.0]) or legacy absolute `pieceCount`, honoring material preset limits
 * (e.g. ductile metal tears into fewer large segments instead of pulverizing into gravel).
 */
export function resolveTargetPieceCount(
  options: Pick<NormalizedFeatureFractureOptions, 'pattern' | 'pieceCount' | 'fractureDensity' | 'resolvedMaterial'> & {
    readonly material?: NormalizedFeatureFractureOptions['material'] | undefined;
  },
  maxDim: number,
  translucent: boolean
): number {
  const inlineMat = options.resolvedMaterial;
  let maxPiecesCap: number;
  let pieceCountMultiplier: number;
  let isThinPlate: boolean;
  if (inlineMat !== undefined) {
    maxPiecesCap = inlineMat.maxPiecesCap;
    pieceCountMultiplier = inlineMat.pieceCountMultiplier;
    isThinPlate = inlineMat.fractureType === 'radial' || inlineMat.fractureType === 'sheet';
  } else {
    const mat = resolveDestructionMaterial(options.material, translucent);
    const preset = getDestructionMaterialPreset(mat);
    maxPiecesCap = preset.maxPiecesCap;
    pieceCountMultiplier = preset.pieceCountMultiplier;
    isThinPlate = translucent;
  }
  const maxCap = Math.min(FRACTURE_MAX_PIECES, maxPiecesCap);
  if (options.fractureDensity !== undefined) {
    const clampedDim = Math.max(0.2, maxDim);
    const sizeFactor =
      clampedDim <= 1.2
        ? 0.55
        : clampedDim <= 4.0
          ? 0.55 + ((clampedDim - 1.2) / 2.8) * 0.45
          : Math.min(2.6, 1.0 + 0.52 * Math.log2(clampedDim / 4.0));
    const baseCap = isThinPlate ? 52 : 44;
    const capForSize = Math.min(
      maxCap,
      Math.max(4, Math.round(baseCap * sizeFactor * pieceCountMultiplier))
    );
    const minForSize = Math.min(capForSize, Math.max(FRACTURE_MIN_PIECES + 1, Math.round(capForSize * 0.16)));
    const t = Math.max(0, Math.min(1, (options.fractureDensity - 0.05) / 0.95));
    return Math.min(
      maxCap,
      Math.max(FRACTURE_MIN_PIECES, Math.round(minForSize + (capForSize - minForSize) * t))
    );
  }
  const sizePieceMul =
    options.pattern === 'auto' && maxDim > 5.0 ? Math.min(2.25, 1 + 0.45 * Math.log2(maxDim / 4.0)) : 1.0;
  const matScaled =
    inlineMat !== undefined || (options.material !== undefined && options.material !== 'auto')
      ? Math.round(options.pieceCount * pieceCountMultiplier)
      : options.pieceCount;
  return Math.min(
    maxCap,
    Math.max(FRACTURE_MIN_PIECES, Math.max(matScaled, Math.round(matScaled * sizePieceMul)))
  );
}

export interface FractureMeshInput {
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
  readonly translucent: boolean;
  readonly rayOriginLocal?: readonly [number, number, number] | undefined;
  readonly rayDirLocal?: readonly [number, number, number] | undefined;
  readonly impactLocal?: readonly [number, number, number] | undefined;
  readonly impactNormalLocal?: readonly [number, number, number] | undefined;
  readonly options: NormalizedFeatureFractureOptions;
  readonly extractMs?: number | undefined;
}

/**
 * Real-time Resource Worker primitive fracturer producing zero-copy FracturePackagePayload.
 * Supports staggered multi-ring spider-web glass slicing with beveled edges, surface-sampled 3D Voronoi &
 * O(T log K) oblique BSP solid slicing with watertight interior caps, oversized-chunk refinement, and
 * scale-aware fracture dynamics.
 */
export function fractureTriangleMesh(input: FractureMeshInput): FracturePackagePayload {
  const t0 = performance.now();
  const { positions, indices, translucent, options } = input;
  const sourceTris: ClipTriangle[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let areaNormX = 0;
  let areaNormY = 0;
  let areaNormZ = 0;

  for (let i = 0; i + 2 < indices.length; i += 3) {
    const ia = indices[i]! * 3;
    const ib = indices[i + 1]! * 3;
    const ic = indices[i + 2]! * 3;
    if (ia + 2 >= positions.length || ib + 2 >= positions.length || ic + 2 >= positions.length) {
      continue;
    }
    const ax = positions[ia]!;
    const ay = positions[ia + 1]!;
    const az = positions[ia + 2]!;
    const bx = positions[ib]!;
    const by = positions[ib + 1]!;
    const bz = positions[ib + 2]!;
    const cx = positions[ic]!;
    const cy = positions[ic + 1]!;
    const cz = positions[ic + 2]!;
    const tri = makeClipTriangle(ax, ay, az, bx, by, bz, cx, cy, cz, 0);
    if (tri === undefined) {
      continue;
    }
    sourceTris.push(tri);
    if (ax < minX) {
      minX = ax;
    }
    if (ay < minY) {
      minY = ay;
    }
    if (az < minZ) {
      minZ = az;
    }
    if (ax > maxX) {
      maxX = ax;
    }
    if (ay > maxY) {
      maxY = ay;
    }
    if (az > maxZ) {
      maxZ = az;
    }
    if (bx < minX) {
      minX = bx;
    }
    if (by < minY) {
      minY = by;
    }
    if (bz < minZ) {
      minZ = bz;
    }
    if (bx > maxX) {
      maxX = bx;
    }
    if (by > maxY) {
      maxY = by;
    }
    if (bz > maxZ) {
      maxZ = bz;
    }
    if (cx < minX) {
      minX = cx;
    }
    if (cy < minY) {
      minY = cy;
    }
    if (cz < minZ) {
      minZ = cz;
    }
    if (cx > maxX) {
      maxX = cx;
    }
    if (cy > maxY) {
      maxY = cy;
    }
    if (cz > maxZ) {
      maxZ = cz;
    }
    const cr = cross3(bx - ax, by - ay, bz - az, cx - ax, cy - ay, cz - az);
    const area = 0.5 * Math.hypot(cr.x, cr.y, cr.z);
    const refSign =
      areaNormX === 0 && areaNormY === 0 && areaNormZ === 0
        ? 1
        : tri.nx * areaNormX + tri.ny * areaNormY + tri.nz * areaNormZ >= 0
          ? 1
          : -1;
    areaNormX += tri.nx * area * refSign;
    areaNormY += tri.ny * area * refSign;
    areaNormZ += tri.nz * area * refSign;
  }

  if (sourceTris.length === 0) {
    return {
      pattern: translucent ? 'radialGlass' : 'voronoiSolid',
      pieceCount: 0,
      sourceTriangleCount: 0,
      extractMs: input.extractMs ?? 0,
      fractureMs: performance.now() - t0,
      impactLocal: [0, 0, 0],
      impactNormalLocal: [0, 0, 1],
      positions: new Float32Array(new ArrayBuffer(0)),
      normals: new Float32Array(new ArrayBuffer(0)),
      vertexMeta: new Uint32Array(new ArrayBuffer(0)),
      indices: new Uint32Array(new ArrayBuffer(0)),
      pieceCentroids: new Float32Array(new ArrayBuffer(0)),
      pieceExtents: new Float32Array(new ArrayBuffer(0)),
      pieceVelocities: new Float32Array(new ArrayBuffer(0)),
      pieceAngularVelocities: new Float32Array(new ArrayBuffer(0)),
    };
  }

  const centerX = 0.5 * (minX + maxX);
  const centerY = 0.5 * (minY + maxY);
  const centerZ = 0.5 * (minZ + maxZ);
  const dx = maxX - minX;
  const dy = maxY - minY;
  const dz = maxZ - minZ;
  const maxDim = Math.max(dx, dy, dz, SLICER_EPS);

  let plateNormal: Vec3;
  if (Math.hypot(areaNormX, areaNormY, areaNormZ) > 1e-6) {
    plateNormal = normalize3(areaNormX, areaNormY, areaNormZ);
  } else if (dx <= dy && dx <= dz) {
    plateNormal = { x: 1, y: 0, z: 0 };
  } else if (dy <= dx && dy <= dz) {
    plateNormal = { x: 0, y: 1, z: 0 };
  } else {
    plateNormal = { x: 0, y: 0, z: 1 };
  }

  let impact: Vec3 = { x: centerX, y: centerY, z: centerZ };
  let impactNormal: Vec3 = plateNormal;
  if (input.impactLocal !== undefined) {
    impact = { x: input.impactLocal[0], y: input.impactLocal[1], z: input.impactLocal[2] };
    if (input.impactNormalLocal !== undefined) {
      impactNormal = normalize3(
        input.impactNormalLocal[0],
        input.impactNormalLocal[1],
        input.impactNormalLocal[2]
      );
    }
  } else if (input.rayOriginLocal !== undefined && input.rayDirLocal !== undefined) {
    const hit = intersectRayMesh(positions, indices, input.rayOriginLocal, input.rayDirLocal);
    if (hit !== undefined) {
      impact = { x: hit.point[0], y: hit.point[1], z: hit.point[2] };
      impactNormal = { x: hit.normal[0], y: hit.normal[1], z: hit.normal[2] };
    } else {
      const dir = normalize3(input.rayDirLocal[0], input.rayDirLocal[1], input.rayDirLocal[2]);
      impactNormal = { x: -dir.x, y: -dir.y, z: -dir.z };
    }
  }

  const inlineMat = options.resolvedMaterial;
  const resolvedMaterial =
    inlineMat?.id ?? resolveDestructionMaterial(options.material, translucent);
  const materialPreset = inlineMat === undefined ? getDestructionMaterialPreset(resolvedMaterial) : undefined;
  const defaultPattern = inlineMat?.defaultPattern ?? materialPreset!.defaultPattern;
  const densityTons = inlineMat?.densityTons ?? materialPreset!.density;
  const isThinPlatePhys =
    inlineMat !== undefined
      ? inlineMat.fractureType === 'radial' || inlineMat.fractureType === 'sheet'
      : translucent;
  const shatterBurstMul =
    inlineMat !== undefined ? Math.max(0.45, Math.min(1.85, inlineMat.shatterBurstScale)) : 1.0;

  let resolvedPattern: ResolvedFracturePattern;
  if (sourceTris.length > MAX_BSP_TRIANGLES && options.pattern !== 'radialGlass') {
    resolvedPattern = 'clusterSplit';
  } else if (options.pattern === 'auto') {
    if (sourceTris.length > MAX_BSP_TRIANGLES) {
      resolvedPattern = 'clusterSplit';
    } else {
      resolvedPattern = defaultPattern;
    }
  } else {
    resolvedPattern = options.pattern;
  }

  const effectiveTargetPieces = resolveTargetPieceCount(options, maxDim, translucent);

  const seedHash =
    options.seed ??
    (Math.imul(Math.round(impact.x * 1000) ^ 0x9e3779b1, 0x85ebca6b) ^
      Math.imul(Math.round(impact.y * 1000) ^ 0xc2b2ae35, 0x27d4eb2f) ^
      Math.imul(Math.round(impact.z * 1000) ^ 0x165667b1, 0x9e3779b9) ^
      sourceTris.length) >>>
      0;
  const rng = mulberry32(seedHash || 1);

  const minBound: Vec3 = { x: minX, y: minY, z: minZ };
  const maxBound: Vec3 = { x: maxX, y: maxY, z: maxZ };
  let pieces: PieceBuilder[];
  if (resolvedPattern === 'radialGlass') {
    pieces = buildRadialGlassPieces(
      sourceTris,
      plateNormal,
      impact,
      minBound,
      maxBound,
      effectiveTargetPieces,
      rng
    );
  } else if (resolvedPattern === 'voronoiSolid') {
    pieces = buildVoronoiSolidPieces(
      sourceTris,
      plateNormal,
      impact,
      minBound,
      maxBound,
      effectiveTargetPieces,
      rng
    );
  } else if (resolvedPattern === 'woodSplinter') {
    pieces = buildWoodSplinterPieces(sourceTris, impact, minBound, maxBound, effectiveTargetPieces, rng);
  } else {
    pieces = buildClusterSplitPieces(sourceTris, impact, minBound, maxBound, effectiveTargetPieces, rng);
  }

  if (pieces.length === 0) {
    pieces = buildClusterSplitPieces(
      sourceTris,
      impact,
      minBound,
      maxBound,
      Math.min(effectiveTargetPieces, Math.max(2, sourceTris.length)),
      rng
    );
    resolvedPattern = 'clusterSplit';
  }

  let totalVerts = 0;
  let totalIndices = 0;
  let sumPieceRadius = 0;
  let totalVolumeEst = 0;
  const pieceRadii = new Float32Array(pieces.length);
  for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
    const p = pieces[pIdx]!;
    totalVerts += p.tris.length * 3;
    totalIndices += p.tris.length * 3;
    totalVolumeEst += Math.max(0.0001, p.volumeEst);
    const rad = Math.hypot(
      Math.max(0.01, 0.5 * (p.maxX - p.minX)),
      Math.max(0.01, 0.5 * (p.maxY - p.minY)),
      Math.max(0.01, 0.5 * (p.maxZ - p.minZ))
    );
    pieceRadii[pIdx] = rad;
    sumPieceRadius += rad;
  }
  const avgPieceRadius = Math.max(0.05, sumPieceRadius / Math.max(1, pieces.length));
  const parentMassTons = inlineMat?.parentMassTons;

  const outPositions = new Float32Array(new ArrayBuffer(totalVerts * 3 * 4));
  const outNormals = new Float32Array(new ArrayBuffer(totalVerts * 3 * 4));
  const outVertexMeta = new Uint32Array(new ArrayBuffer(totalVerts * 4));
  const outIndices = new Uint32Array(new ArrayBuffer(totalIndices * 4));
  const outCentroids = new Float32Array(new ArrayBuffer(pieces.length * 3 * 4));
  const outExtents = new Float32Array(new ArrayBuffer(pieces.length * 4 * 4));
  const outVelocities = new Float32Array(new ArrayBuffer(pieces.length * 4 * 4));
  const outAngVels = new Float32Array(new ArrayBuffer(pieces.length * 3 * 4));

  const maxRadius = Math.max(0.1, Math.hypot(dx, dy, dz) * 0.55);
  const maxLaunchSpeed = Math.min(34, Math.max(6, options.impulse * 1.3));
  let vCursor = 0;
  let iCursor = 0;

  for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
    const p = pieces[pIdx]!;
    const hx = Math.max(0.01, 0.5 * (p.maxX - p.minX));
    const hy = Math.max(0.01, 0.5 * (p.maxY - p.minY));
    const hz = Math.max(0.01, 0.5 * (p.maxZ - p.minZ));
    const rad = pieceRadii[pIdx]!;
    outExtents[pIdx * 4] = hx;
    outExtents[pIdx * 4 + 1] = hy;
    outExtents[pIdx * 4 + 2] = hz;
    outExtents[pIdx * 4 + 3] = rad;

    const rx = p.cx - impact.x;
    const ry = p.cy - impact.y;
    const rz = p.cz - impact.z;
    const dist = Math.hypot(rx, ry, rz);
    const radialDir = dist > 1e-4 ? { x: rx / dist, y: ry / dist, z: rz / dist } : { x: 0, y: 0, z: 0 };
    const falloff = 1 / (1 + (dist / maxRadius) * 0.95);
    const massBoost = Math.max(0.75, Math.min(1.35, Math.pow(avgPieceRadius / Math.max(rad, 0.01), 0.35)));
    const burst =
      options.impulse * shatterBurstMul * massBoost * (0.45 + 0.55 * falloff) * (0.82 + rng() * 0.36);
    const spallWeight = isThinPlatePhys ? 0.78 : 0.62;
    let vx = (radialDir.x * 0.62 + impactNormal.x * spallWeight + (rng() - 0.5) * 0.24) * burst;
    let vy = (radialDir.y * 0.62 + impactNormal.y * spallWeight + (rng() - 0.5) * 0.24) * burst;
    let vz = (radialDir.z * 0.62 + impactNormal.z * spallWeight + (rng() - 0.5) * 0.24) * burst;
    const speed = Math.hypot(vx, vy, vz);
    if (speed > maxLaunchSpeed && speed > 1e-5) {
      const clampScale = maxLaunchSpeed / speed;
      vx *= clampScale;
      vy *= clampScale;
      vz *= clampScale;
    }
    const rawMass =
      parentMassTons !== undefined && totalVolumeEst > 1e-6
        ? parentMassTons * (Math.max(0.0001, p.volumeEst) / totalVolumeEst)
        : p.volumeEst * densityTons;
    const mass = Math.max(0.05, rawMass);
    outVelocities[pIdx * 4] = vx;
    outVelocities[pIdx * 4 + 1] = vy;
    outVelocities[pIdx * 4 + 2] = vz;
    outVelocities[pIdx * 4 + 3] = mass;

    const crackGap =
      options.impulse > 0 ? (isThinPlatePhys ? Math.min(0.11, rad * 0.08) : Math.min(0.06, rad * 0.045)) : 0;
    outCentroids[pIdx * 3] = p.cx + radialDir.x * crackGap;
    outCentroids[pIdx * 3 + 1] = p.cy + radialDir.y * crackGap;
    outCentroids[pIdx * 3 + 2] = p.cz + radialDir.z * crackGap;

    const torque = cross3(
      radialDir.x,
      radialDir.y,
      radialDir.z,
      impactNormal.x,
      impactNormal.y,
      impactNormal.z
    );
    const spinScale =
      options.angularImpulse * (isThinPlatePhys ? 1.55 : 1.15) * massBoost * (0.65 + 0.85 * falloff);
    outAngVels[pIdx * 3] = (torque.x * 0.9 + (rng() - 0.5) * 2.0) * spinScale;
    outAngVels[pIdx * 3 + 1] = (torque.y * 0.9 + (rng() - 0.5) * 2.0) * spinScale;
    outAngVels[pIdx * 3 + 2] = (torque.z * 0.9 + (rng() - 0.5) * 2.0) * spinScale;

    for (const tri of p.tris) {
      const meta = (pIdx & 0xffff) | ((tri.surfaceKind & 1) << 16);
      const pts: readonly [number, number, number][] = [
        [tri.ax - p.cx, tri.ay - p.cy, tri.az - p.cz],
        [tri.bx - p.cx, tri.by - p.cy, tri.bz - p.cz],
        [tri.cx - p.cx, tri.cy - p.cy, tri.cz - p.cz],
      ];
      for (let k = 0; k < 3; k++) {
        const pt = pts[k]!;
        const vOff = vCursor * 3;
        outPositions[vOff] = pt[0];
        outPositions[vOff + 1] = pt[1];
        outPositions[vOff + 2] = pt[2];
        outNormals[vOff] = tri.nx;
        outNormals[vOff + 1] = tri.ny;
        outNormals[vOff + 2] = tri.nz;
        outVertexMeta[vCursor] = meta;
        outIndices[iCursor++] = vCursor;
        vCursor++;
      }
    }
  }

  return {
    pattern: resolvedPattern,
    pieceCount: pieces.length,
    sourceTriangleCount: sourceTris.length,
    extractMs: input.extractMs ?? 0,
    fractureMs: performance.now() - t0,
    impactLocal: [impact.x, impact.y, impact.z],
    impactNormalLocal: [impactNormal.x, impactNormal.y, impactNormal.z],
    positions: outPositions,
    normals: outNormals,
    vertexMeta: outVertexMeta,
    indices: outIndices,
    pieceCentroids: outCentroids,
    pieceExtents: outExtents,
    pieceVelocities: outVelocities,
    pieceAngularVelocities: outAngVels,
  };
}
