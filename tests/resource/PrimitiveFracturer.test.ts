import assert from 'node:assert/strict';
import test from 'node:test';
import { ClockRange, ClockStep } from '@cesium/core';
import {
  type ClipTriangle,
  fractureTriangleMesh,
  intersectRayMesh,
  resolveTargetPieceCount,
  splitMeshByPlane,
} from '../../src/resource/features/fracture/PrimitiveFracturer.js';
import {
  collectFracturePackageTransferables,
  readFeatureFractureOptions,
  readFracturePackagePayload,
} from '../../src/shared/protocol/FeatureFractureProtocol.js';
import {
  DESTRUCTION_MATERIAL_PRESETS,
  resolveDestructionMaterial,
} from '../../src/shared/destruction/DestructionMaterialPresets.js';
import { readNativeStreamRequest, readNativeStreamResult } from '../../src/shared/nanite/NativeStream.js';
import {
  readSceneCommand,
  readSceneReply,
  SCENE_PROTOCOL_VERSION,
} from '../../src/shared/protocol/SceneProtocol.js';

function makeBoxMesh(
  sx: number,
  sy: number,
  sz: number
): {
  readonly positions: Float32Array<ArrayBuffer>;
  readonly indices: Uint32Array<ArrayBuffer>;
} {
  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;
  const pos = new Float32Array(new ArrayBuffer(8 * 3 * 4));
  pos.set([
    -hx,
    -hy,
    -hz,
    hx,
    -hy,
    -hz,
    hx,
    hy,
    -hz,
    -hx,
    hy,
    -hz,
    -hx,
    -hy,
    hz,
    hx,
    -hy,
    hz,
    hx,
    hy,
    hz,
    -hx,
    hy,
    hz,
  ]);
  // Outward CCW winding on all 6 faces.
  const idx = new Uint32Array(new ArrayBuffer(36 * 4));
  idx.set([
    0,
    2,
    1,
    0,
    3,
    2, // -Z
    4,
    5,
    6,
    4,
    6,
    7, // +Z
    0,
    1,
    5,
    0,
    5,
    4, // -Y
    2,
    3,
    7,
    2,
    7,
    6, // +Y
    0,
    4,
    7,
    0,
    7,
    3, // -X
    1,
    2,
    6,
    1,
    6,
    5, // +X
  ]);
  return { positions: pos, indices: idx };
}

function makeThinGlassQuad(
  width: number,
  height: number
): {
  readonly positions: Float32Array<ArrayBuffer>;
  readonly indices: Uint32Array<ArrayBuffer>;
} {
  const hw = width * 0.5;
  const hh = height * 0.5;
  const pos = new Float32Array(new ArrayBuffer(4 * 3 * 4));
  pos.set([-hw, -hh, 0, hw, -hh, 0, hw, hh, 0, -hw, hh, 0]);
  const idx = new Uint32Array(new ArrayBuffer(6 * 4));
  idx.set([0, 1, 2, 0, 2, 3]);
  return { positions: pos, indices: idx };
}

function signedVolumeOfPackage(pkg: ReturnType<typeof fractureTriangleMesh>): number {
  let total = 0;
  for (let i = 0; i + 2 < pkg.indices.length; i += 3) {
    const a = pkg.indices[i]!;
    const b = pkg.indices[i + 1]!;
    const c = pkg.indices[i + 2]!;
    const pIdx = pkg.vertexMeta[a]! & 0xffff;
    const cx = pkg.pieceCentroids[pIdx * 3]!;
    const cy = pkg.pieceCentroids[pIdx * 3 + 1]!;
    const cz = pkg.pieceCentroids[pIdx * 3 + 2]!;
    const ax = pkg.positions[a * 3]! + cx;
    const ay = pkg.positions[a * 3 + 1]! + cy;
    const az = pkg.positions[a * 3 + 2]! + cz;
    const bx = pkg.positions[b * 3]! + cx;
    const by = pkg.positions[b * 3 + 1]! + cy;
    const bz = pkg.positions[b * 3 + 2]! + cz;
    const dx = pkg.positions[c * 3]! + cx;
    const dy = pkg.positions[c * 3 + 1]! + cy;
    const dz = pkg.positions[c * 3 + 2]! + cz;
    const crossX = by * dz - bz * dy;
    const crossY = bz * dx - bx * dz;
    const crossZ = bx * dy - by * dx;
    total += (ax * crossX + ay * crossY + az * crossZ) / 6;
  }
  return total;
}

test('PrimitiveFracturer ray intersection finds exact hit point and outward normal', () => {
  const { positions, indices } = makeBoxMesh(4, 2, 6);
  const hit = intersectRayMesh(positions, indices, [0.4, -0.2, 10], [0, 0, -1]);
  assert.ok(hit !== undefined);
  assert.ok(Math.abs(hit.point[0] - 0.4) < 1e-5);
  assert.ok(Math.abs(hit.point[1] + 0.2) < 1e-5);
  assert.ok(Math.abs(hit.point[2] - 3.0) < 1e-5);
  assert.ok(hit.normal[2] > 0.99);
});

test('PrimitiveFracturer slices 2-triangle curtain glass radially with thickened beveled interior edges', () => {
  const { positions, indices } = makeThinGlassQuad(3.0, 2.4);
  const options = readFeatureFractureOptions({
    pattern: 'auto',
    pieceCount: 18,
    impulse: 10,
    seed: 1337,
  });
  const pkg = fractureTriangleMesh({
    positions,
    indices,
    translucent: true,
    rayOriginLocal: [0.25, -0.15, 5],
    rayDirLocal: [0, 0, -1],
    options,
  });

  assert.equal(pkg.pattern, 'radialGlass');
  assert.ok(pkg.pieceCount >= 10, `expected >=10 glass shards, got ${pkg.pieceCount}`);
  assert.ok(Math.abs(pkg.impactLocal[0] - 0.25) < 1e-4);
  assert.ok(Math.abs(pkg.impactLocal[1] + 0.15) < 1e-4);

  let extVerts = 0;
  let intVerts = 0;
  for (let v = 0; v < pkg.vertexMeta.length; v++) {
    assert.ok(Number.isFinite(pkg.positions[v * 3]!));
    assert.ok(Number.isFinite(pkg.normals[v * 3]!));
    if (((pkg.vertexMeta[v]! >>> 16) & 1) === 1) {
      intVerts++;
    } else {
      extVerts++;
    }
  }
  assert.ok(extVerts > 0, 'glass shards must keep exterior faces');
  assert.ok(intVerts > 0, 'glass shards must synthesize beveled interior fracture edges');

  // Verify transferability & wire validation round-trip.
  const validated = readFracturePackagePayload(pkg);
  assert.equal(validated.pieceCount, pkg.pieceCount);
  assert.equal(collectFracturePackageTransferables(validated).length, 8);
});

test('PrimitiveFracturer 3D Voronoi solid slicer preserves watertight closed volume with interior caps', () => {
  const { positions, indices } = makeBoxMesh(4, 3, 2); // exact volume = 24.0 m^3
  const options = readFeatureFractureOptions({
    pattern: 'auto',
    pieceCount: 14,
    impulse: 8,
    seed: 4242,
  });
  const pkg = fractureTriangleMesh({
    positions,
    indices,
    translucent: false,
    rayOriginLocal: [0.6, 0.2, 8],
    rayDirLocal: [0, 0, -1],
    options,
  });

  assert.equal(pkg.pattern, 'voronoiSolid');
  assert.ok(pkg.pieceCount >= 10, `expected >=10 solid chunks, got ${pkg.pieceCount}`);

  let extVerts = 0;
  let intVerts = 0;
  for (let v = 0; v < pkg.vertexMeta.length; v++) {
    if (((pkg.vertexMeta[v]! >>> 16) & 1) === 1) {
      intVerts++;
    } else {
      extVerts++;
    }
  }
  assert.ok(
    extVerts > 0 && intVerts > 0,
    'solid chunks must contain both exterior and capped interior faces'
  );

  const totalVolume = signedVolumeOfPackage(pkg);
  assert.ok(
    Math.abs(totalVolume - 24.0) < 0.35,
    `closed solid fracture must conserve volume (~24.0), got ${totalVolume.toFixed(4)}`
  );
});

test('PrimitiveFracturer shatters large high-poly structural slabs with oblique BSP caps and auto density boost', () => {
  // Large 24m x 16m x 0.6m concrete slab (exact volume = 230.4 m^3) should shatter aggressively via BSP/solid.
  const { positions, indices } = makeBoxMesh(24, 16, 0.6);
  const pkg = fractureTriangleMesh({
    positions,
    indices,
    translucent: false,
    rayOriginLocal: [2, -1, 10],
    rayDirLocal: [0, 0, -1],
    options: readFeatureFractureOptions({ pattern: 'auto', pieceCount: 32, impulse: 16, seed: 2026 }),
  });

  assert.equal(pkg.pattern, 'voronoiSolid');
  assert.ok(
    pkg.pieceCount >= 48,
    `large 24m slab should scale up shatter density (>=48), got ${pkg.pieceCount}`
  );
  let intVerts = 0;
  for (let v = 0; v < pkg.vertexMeta.length; v++) {
    if (((pkg.vertexMeta[v]! >>> 16) & 1) === 1) {
      intVerts++;
    }
  }
  assert.ok(intVerts > 0, 'BSP-shattered slab must synthesize capped interior faces');
  const totalVolume = signedVolumeOfPackage(pkg);
  assert.ok(
    Math.abs(totalVolume - 230.4) < 2.0,
    `BSP-shattered closed slab must conserve volume (~230.4), got ${totalVolume.toFixed(3)}`
  );
  // Ensure no single unshattered giant piece survived (>12m span on a 24m slab).
  let maxPieceSpan = 0;
  for (let p = 0; p < pkg.pieceCount; p++) {
    const span = Math.max(
      pkg.pieceExtents[p * 4]! * 2,
      pkg.pieceExtents[p * 4 + 1]! * 2,
      pkg.pieceExtents[p * 4 + 2]! * 2
    );
    if (span > maxPieceSpan) {
      maxPieceSpan = span;
    }
  }
  assert.ok(
    maxPieceSpan < 11.5,
    `no giant unshattered slab chunk should remain, maxSpan=${maxPieceSpan.toFixed(2)}m`
  );
});

test('PrimitiveFracturer gracefully falls back to clusterSplit on extreme high-poly meshes', () => {
  // Build 15,000 triangles (exceeds oblique BSP cap 14,000).
  const triCount = 15000;
  const positions = new Float32Array(new ArrayBuffer(triCount * 3 * 3 * 4));
  const indices = new Uint32Array(new ArrayBuffer(triCount * 3 * 4));
  for (let t = 0; t < triCount; t++) {
    const x = (t % 125) * 0.2;
    const y = Math.floor(t / 125) * 0.2;
    const b = t * 9;
    positions[b] = x;
    positions[b + 1] = y;
    positions[b + 2] = 0;
    positions[b + 3] = x + 0.15;
    positions[b + 4] = y;
    positions[b + 5] = 0;
    positions[b + 6] = x;
    positions[b + 7] = y + 0.15;
    positions[b + 8] = 0.05;
    indices[t * 3] = t * 3;
    indices[t * 3 + 1] = t * 3 + 1;
    indices[t * 3 + 2] = t * 3 + 2;
  }
  const pkg = fractureTriangleMesh({
    positions,
    indices,
    translucent: false,
    options: readFeatureFractureOptions({ pattern: 'auto', pieceCount: 24, seed: 99 }),
  });
  assert.equal(pkg.pattern, 'clusterSplit');
  assert.ok(
    pkg.pieceCount >= 20,
    `surface-sampled clusterSplit should yield full pieces, got ${pkg.pieceCount}`
  );
  assert.equal(pkg.indices.length / 3, triCount);
});

test('Fracture protocols validate NativeStream and SceneProtocol commands/replies cleanly', () => {
  const { positions, indices } = makeBoxMesh(1, 1, 1);
  const rawReq = readNativeStreamRequest({
    action: 'fractureRawMesh',
    positions,
    indices,
    translucent: false,
    options: { pattern: 'voronoiSolid', pieceCount: 8 },
  });
  assert.equal(rawReq.action, 'fractureRawMesh');

  const pkg = fractureTriangleMesh({
    positions,
    indices,
    translucent: false,
    options: readFeatureFractureOptions({ pieceCount: 6, seed: 7 }),
  });
  const streamRes = readNativeStreamResult({ kind: 'fracturePackage', package: pkg });
  assert.equal(streamRes.kind, 'fracturePackage');

  const cmd = readSceneCommand({
    version: SCENE_PROTOCOL_VERSION,
    requestId: 1,
    type: 'fractureModelAt',
    u: 0.5,
    v: 0.5,
    options: { pattern: 'radialGlass', pieceCount: 16, impulse: 12 },
  });
  assert.equal(cmd.type, 'fractureModelAt');

  const pickReply = readSceneReply({
    type: 'result',
    requestId: 2,
    snapshot: {
      running: true,
      frameSerial: 1,
      width: 640,
      height: 480,
      format: 'bgra8unorm',
      resourceConnected: true,
      targetFrameRate: null,
      loadTimeRatio: 0.5,
      timestamp: 0,
      backgroundColor: [0, 0, 0, 1],
      frameTasks: { workerCount: 0, systemCount: 0, mainNotificationCount: 0 },
      clock: {
        currentTime: { dayNumber: 2461000, secondsOfDay: 0 },
        startTime: { dayNumber: 2461000, secondsOfDay: 0 },
        stopTime: { dayNumber: 2461001, secondsOfDay: 0 },
        multiplier: 1,
        canAnimate: true,
        shouldAnimate: true,
        clockRange: ClockRange.UNBOUNDED,
        clockStep: ClockStep.SYSTEM_CLOCK_MULTIPLIER,
        revision: 1,
        tickCount: 1,
        stopCount: 0,
      },
      camera: {
        revision: 1,
        position: [6378137, 0, 0],
        direction: [-1, 0, 0],
        up: [0, 0, 1],
        right: [0, 1, 0],
        heading: 0,
        pitch: -0.5,
        roll: 0,
        aspectRatio: 1.333,
        projection: { kind: 'perspective', fov: 1, near: 0.1, far: 1e8 },
        depthConvention: 'reverse-z-infinite-perspective',
      },
    },
    pick: {
      kind: 'fracture',
      modelId: 1,
      fractureId: 3,
      pieceId: 9,
      fractureLevel: 1,
      surfaceKind: 'interior',
      featureId: 42,
    },
  });
  assert.equal(pickReply.type, 'result');
  assert.equal(pickReply.pick?.kind, 'fracture');
  assert.equal(pickReply.pick?.surfaceKind, 'interior');
});

function makeHollowSquareTubeTriangles(outerSize: number, innerSize: number, height: number): ClipTriangle[] {
  const ho = outerSize * 0.5;
  const hi = innerSize * 0.5;
  const hz = height * 0.5;
  const tris: ClipTriangle[] = [];
  const pushQuad = (
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    c: readonly [number, number, number],
    d: readonly [number, number, number],
    n: readonly [number, number, number]
  ) => {
    tris.push({
      ax: a[0],
      ay: a[1],
      az: a[2],
      bx: b[0],
      by: b[1],
      bz: b[2],
      cx: c[0],
      cy: c[1],
      cz: c[2],
      nx: n[0],
      ny: n[1],
      nz: n[2],
      surfaceKind: 0,
    });
    tris.push({
      ax: a[0],
      ay: a[1],
      az: a[2],
      bx: c[0],
      by: c[1],
      bz: c[2],
      cx: d[0],
      cy: d[1],
      cz: d[2],
      nx: n[0],
      ny: n[1],
      nz: n[2],
      surfaceKind: 0,
    });
  };
  // Outer 4 walls (outward normals)
  pushQuad([ho, -ho, -hz], [ho, ho, -hz], [ho, ho, hz], [ho, -ho, hz], [1, 0, 0]);
  pushQuad([ho, ho, -hz], [-ho, ho, -hz], [-ho, ho, hz], [ho, ho, hz], [0, 1, 0]);
  pushQuad([-ho, ho, -hz], [-ho, -ho, -hz], [-ho, -ho, hz], [-ho, ho, hz], [-1, 0, 0]);
  pushQuad([-ho, -ho, -hz], [ho, -ho, -hz], [ho, -ho, hz], [-ho, -ho, hz], [0, -1, 0]);
  // Inner 4 walls (inward normals pointing into hollow center)
  pushQuad([hi, hi, -hz], [hi, -hi, -hz], [hi, -hi, hz], [hi, hi, hz], [-1, 0, 0]);
  pushQuad([-hi, hi, -hz], [hi, hi, -hz], [hi, hi, hz], [-hi, hi, hz], [0, -1, 0]);
  pushQuad([-hi, -hi, -hz], [-hi, hi, -hz], [-hi, hi, hz], [-hi, -hi, hz], [1, 0, 0]);
  pushQuad([hi, -hi, -hz], [-hi, -hi, -hz], [-hi, -hi, hz], [hi, -hi, hz], [0, 1, 0]);
  // Top (+Z) and bottom (-Z) ring caps (4 quads each)
  const ringQuadsTop: ReadonlyArray<
    readonly [
      readonly [number, number],
      readonly [number, number],
      readonly [number, number],
      readonly [number, number],
    ]
  > = [
    [
      [-ho, -ho],
      [ho, -ho],
      [hi, -hi],
      [-hi, -hi],
    ],
    [
      [ho, -ho],
      [ho, ho],
      [hi, hi],
      [hi, -hi],
    ],
    [
      [ho, ho],
      [-ho, ho],
      [-hi, hi],
      [hi, hi],
    ],
    [
      [-ho, ho],
      [-ho, -ho],
      [-hi, -hi],
      [-hi, hi],
    ],
  ];
  for (const [p0, p1, p2, p3] of ringQuadsTop) {
    pushQuad([p0[0], p0[1], hz], [p1[0], p1[1], hz], [p2[0], p2[1], hz], [p3[0], p3[1], hz], [0, 0, 1]);
    pushQuad([p0[0], p0[1], -hz], [p3[0], p3[1], -hz], [p2[0], p2[1], -hz], [p1[0], p1[1], -hz], [0, 0, -1]);
  }
  return tris;
}

function triangleArea(t: ClipTriangle): number {
  const abx = t.bx - t.ax;
  const aby = t.by - t.ay;
  const abz = t.bz - t.az;
  const acx = t.cx - t.ax;
  const acy = t.cy - t.ay;
  const acz = t.cz - t.az;
  const cx = aby * acz - abz * acy;
  const cy = abz * acx - abx * acz;
  const cz = abx * acy - aby * acx;
  return 0.5 * Math.hypot(cx, cy, cz);
}

function signedVolumeOfClipTriangles(tris: readonly ClipTriangle[]): number {
  let vol = 0;
  for (const t of tris) {
    const cx = t.by * t.cz - t.bz * t.cy;
    const cy = t.bz * t.cx - t.bx * t.cz;
    const cz = t.bx * t.cy - t.by * t.cx;
    vol += (t.ax * cx + t.ay * cy + t.az * cz) / 6;
  }
  return vol;
}

function clipTrianglesToMesh(tris: readonly ClipTriangle[]) {
  const positions = new Float32Array(new ArrayBuffer(tris.length * 9 * 4));
  const indices = new Uint32Array(new ArrayBuffer(tris.length * 3 * 4));
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i]!;
    const b = i * 9;
    positions[b] = t.ax;
    positions[b + 1] = t.ay;
    positions[b + 2] = t.az;
    positions[b + 3] = t.bx;
    positions[b + 4] = t.by;
    positions[b + 5] = t.bz;
    positions[b + 6] = t.cx;
    positions[b + 7] = t.cy;
    positions[b + 8] = t.cz;
    indices[i * 3] = i * 3;
    indices[i * 3 + 1] = i * 3 + 1;
    indices[i * 3 + 2] = i * 3 + 2;
  }
  return { positions, indices };
}

test('PrimitiveFracturer caps hollow multi-ring cross-section cleanly without plugging inner hole (Bug 1)', () => {
  // 4m outer x 2m inner hollow square tube, height 2m -> cross-section area = 16 - 4 = 12 m^2, total volume = 24 m^3.
  const tube = makeHollowSquareTubeTriangles(4, 2, 2);
  const { pos: positive, neg: negative } = splitMeshByPlane(tube, { nx: 0, ny: 0, nz: 1, d: 0 }, 4);

  let posCapArea = 0;
  let negCapArea = 0;
  for (const t of positive) {
    if (t.surfaceKind === 1) {
      posCapArea += triangleArea(t);
    }
  }
  for (const t of negative) {
    if (t.surfaceKind === 1) {
      negCapArea += triangleArea(t);
    }
  }
  assert.ok(
    Math.abs(posCapArea - 12.0) < 1e-3,
    `positive hollow cap area must be 12.0 m^2 (not 20.0 m^2), got ${posCapArea.toFixed(6)}`
  );
  assert.ok(
    Math.abs(negCapArea - 12.0) < 1e-3,
    `negative hollow cap area must be 12.0 m^2 (not 20.0 m^2), got ${negCapArea.toFixed(6)}`
  );

  // A ray fired straight through the center hole must hit 0 triangles on both halves.
  const posMesh = clipTrianglesToMesh(positive);
  const negMesh = clipTrianglesToMesh(negative);
  assert.equal(
    intersectRayMesh(posMesh.positions, posMesh.indices, [0, 0, 10], [0, 0, -1]),
    undefined,
    'center ray must pass unobstructed through positive half hollow core'
  );
  assert.equal(
    intersectRayMesh(negMesh.positions, negMesh.indices, [0, 0, 10], [0, 0, -1]),
    undefined,
    'center ray must pass unobstructed through negative half hollow core'
  );

  // Each capped half must preserve exact 12.0 m^3 signed volume.
  const posVol = signedVolumeOfClipTriangles(positive);
  const negVol = signedVolumeOfClipTriangles(negative);
  assert.ok(Math.abs(posVol - 12.0) < 1e-3, `positive volume expected 12.0, got ${posVol.toFixed(6)}`);
  assert.ok(Math.abs(negVol - 12.0) < 1e-3, `negative volume expected 12.0, got ${negVol.toFixed(6)}`);
});

test('PrimitiveFracturer preserves thin 5mm thickness on 60m architectural spans without over-welding caps (Bug 1)', () => {
  // 60m x 10m x 0.005m thin panel -> volume = 3.0 m^3, cross-section at x=0 has area 10 * 0.005 = 0.05 m^2.
  const { positions, indices } = makeBoxMesh(60, 10, 0.005);
  const tris: ClipTriangle[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i]! * 3;
    const ib = indices[i + 1]! * 3;
    const ic = indices[i + 2]! * 3;
    tris.push({
      ax: positions[ia]!,
      ay: positions[ia + 1]!,
      az: positions[ia + 2]!,
      bx: positions[ib]!,
      by: positions[ib + 1]!,
      bz: positions[ib + 2]!,
      cx: positions[ic]!,
      cy: positions[ic + 1]!,
      cz: positions[ic + 2]!,
      nx: 0,
      ny: 0,
      nz: 1,
      surfaceKind: 0,
    });
  }
  const { pos: positive, neg: negative } = splitMeshByPlane(tris, { nx: 1, ny: 0, nz: 0, d: 0 }, 60.83);
  let posCapArea = 0;
  for (const t of positive) {
    if (t.surfaceKind === 1) {
      posCapArea += triangleArea(t);
    }
  }
  assert.ok(
    Math.abs(posCapArea - 0.05) < 1e-4,
    `5mm thin panel cross-section cap must stay intact (0.05 m^2), got ${posCapArea.toFixed(6)}`
  );
  assert.ok(Math.abs(signedVolumeOfClipTriangles(positive) - 1.5) < 1e-3);
  assert.ok(Math.abs(signedVolumeOfClipTriangles(negative) - 1.5) < 1e-3);
});

test('PrimitiveFracturer caps twin side-by-side equal-height holes cleanly without self-intersecting bridges (Bug 1)', () => {
  // 6m x 4m outer box (area 24 m^2), height 2m, with two 1m x 1m holes at x=-1.5 and x=+1.5 (y in [-0.5, 0.5]).
  // True cross-section area = 24 - 2 = 22 m^2; half volume = 22 m^3.
  const tris: ClipTriangle[] = [];
  const pushQuad = (
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    c: readonly [number, number, number],
    d: readonly [number, number, number],
    n: readonly [number, number, number]
  ) => {
    tris.push({
      ax: a[0],
      ay: a[1],
      az: a[2],
      bx: b[0],
      by: b[1],
      bz: b[2],
      cx: c[0],
      cy: c[1],
      cz: c[2],
      nx: n[0],
      ny: n[1],
      nz: n[2],
      surfaceKind: 0,
    });
    tris.push({
      ax: a[0],
      ay: a[1],
      az: a[2],
      bx: c[0],
      by: c[1],
      bz: c[2],
      cx: d[0],
      cy: d[1],
      cz: d[2],
      nx: n[0],
      ny: n[1],
      nz: n[2],
      surfaceKind: 0,
    });
  };
  const hx = 3;
  const hy = 2;
  const hz = 1;
  // Outer walls
  pushQuad([hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz], [hx, -hy, hz], [1, 0, 0]);
  pushQuad([hx, hy, -hz], [-hx, hy, -hz], [-hx, hy, hz], [hx, hy, hz], [0, 1, 0]);
  pushQuad([-hx, hy, -hz], [-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-1, 0, 0]);
  pushQuad([-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz], [0, -1, 0]);
  // Two equal-height 1m x 1m inner holes centered at x = -1.5 and x = +1.5
  for (const cx of [-1.5, 1.5]) {
    const x0 = cx - 0.5;
    const x1 = cx + 0.5;
    const y0 = -0.5;
    const y1 = 0.5;
    pushQuad([x1, y1, -hz], [x1, y0, -hz], [x1, y0, hz], [x1, y1, hz], [-1, 0, 0]);
    pushQuad([x0, y1, -hz], [x1, y1, -hz], [x1, y1, hz], [x0, y1, hz], [0, -1, 0]);
    pushQuad([x0, y0, -hz], [x0, y1, -hz], [x0, y1, hz], [x0, y0, hz], [1, 0, 0]);
    pushQuad([x1, y0, -hz], [x0, y0, -hz], [x0, y0, hz], [x1, y0, hz], [0, 1, 0]);
  }
  const { pos: positive, neg: negative } = splitMeshByPlane(tris, { nx: 0, ny: 0, nz: 1, d: 0 }, 6);
  let posCapArea = 0;
  let negCapArea = 0;
  for (const t of positive) {
    if (t.surfaceKind === 1) {
      posCapArea += triangleArea(t);
    }
  }
  for (const t of negative) {
    if (t.surfaceKind === 1) {
      negCapArea += triangleArea(t);
    }
  }
  assert.ok(
    Math.abs(posCapArea - 22.0) < 1e-3,
    `twin-hole pos cap expected 22.0, got ${posCapArea.toFixed(6)}`
  );
  assert.ok(
    Math.abs(negCapArea - 22.0) < 1e-3,
    `twin-hole neg cap expected 22.0, got ${negCapArea.toFixed(6)}`
  );
  const posMesh = clipTrianglesToMesh(positive);
  assert.equal(intersectRayMesh(posMesh.positions, posMesh.indices, [-1.5, 0, 10], [0, 0, -1]), undefined);
  assert.equal(intersectRayMesh(posMesh.positions, posMesh.indices, [1.5, 0, 10], [0, 0, -1]), undefined);
  assert.ok(intersectRayMesh(posMesh.positions, posMesh.indices, [0, 0, 10], [0, 0, -1]) !== undefined);
});

test('resolveTargetPieceCount maps percentage fractureDensity monotonically by density and physical mesh scale', () => {
  const d25 = readFeatureFractureOptions({ fractureDensity: 0.25 });
  const d55 = readFeatureFractureOptions({ fractureDensity: 0.55 });
  const d90 = readFeatureFractureOptions({ fractureDensity: 0.9 });
  assert.equal(d25.fractureDensity, 0.25);

  const small25 = resolveTargetPieceCount(d25, 1.0, true);
  const std25 = resolveTargetPieceCount(d25, 4.0, true);
  const slab25 = resolveTargetPieceCount(d25, 25.0, false);
  const std55 = resolveTargetPieceCount(d55, 4.0, true);
  const std90 = resolveTargetPieceCount(d90, 4.0, true);

  assert.ok(small25 < std25 && std25 < slab25, `expected scale growth: ${small25} < ${std25} < ${slab25}`);
  assert.ok(std25 < std55 && std55 < std90, `expected density growth: ${std25} < ${std55} < ${std90}`);
  assert.throws(() => readFeatureFractureOptions({ fractureDensity: 0.01 }), RangeError);
  assert.throws(() => readFeatureFractureOptions({ fractureDensity: 1.2 }), RangeError);
});

test('Destruction material presets differentiate woodSplinter, ductile metal caps/density, and auto inference', () => {
  // Auto inference across architectural palette.
  assert.equal(resolveDestructionMaterial('auto', true, [0.09, 0.23, 0.36, 0.32]), 'glass');
  assert.equal(resolveDestructionMaterial('auto', false, [0.68, 0.72, 0.77, 1.0]), 'metal');
  assert.equal(resolveDestructionMaterial('auto', false, [0.4, 0.42, 0.45, 1.0]), 'concrete');
  assert.equal(resolveDestructionMaterial('auto', false, [0.75, 0.77, 0.8, 1.0]), 'masonry');
  assert.equal(resolveDestructionMaterial('auto', false, [0.55, 0.38, 0.22, 1.0]), 'wood');
  assert.equal(resolveDestructionMaterial('metal', true), 'metal');
  assert.throws(() => readFeatureFractureOptions({ material: 'rubber' as never }), TypeError);

  // Beam mesh (6m x 0.6m x 0.4m): wood -> woodSplinter light long strips; metal -> few heavy segments (<= 10).
  const beam = makeBoxMesh(6.0, 0.6, 0.4);
  const woodPkg = fractureTriangleMesh({
    positions: beam.positions,
    indices: beam.indices,
    translucent: false,
    options: readFeatureFractureOptions({
      pattern: 'auto',
      material: 'wood',
      fractureDensity: 0.5,
      seed: 13,
    }),
  });
  assert.equal(woodPkg.pattern, 'woodSplinter');
  assert.ok(
    woodPkg.pieceCount >= 6,
    `woodSplinter should split beam into multiple slats, got ${woodPkg.pieceCount}`
  );

  const metalPkg = fractureTriangleMesh({
    positions: beam.positions,
    indices: beam.indices,
    translucent: false,
    options: readFeatureFractureOptions({
      pattern: 'auto',
      material: 'metal',
      fractureDensity: 0.9,
      seed: 13,
    }),
  });
  assert.equal(metalPkg.pattern, 'voronoiSolid');
  assert.ok(
    metalPkg.pieceCount <= DESTRUCTION_MATERIAL_PRESETS.metal.maxPiecesCap,
    `ductile metal must cap into few large segments (<=10), got ${metalPkg.pieceCount}`
  );

  // Total mass reflects real material density ratio (metal 4.2 vs wood 0.75).
  let woodMass = 0;
  for (let i = 0; i < woodPkg.pieceCount; i++) {
    woodMass += woodPkg.pieceVelocities[i * 4 + 3]!;
  }
  let metalMass = 0;
  for (let i = 0; i < metalPkg.pieceCount; i++) {
    metalMass += metalPkg.pieceVelocities[i * 4 + 3]!;
  }
  assert.ok(
    metalMass > woodMass * 3.5,
    `metal beam mass (${metalMass.toFixed(2)}) must greatly exceed wood (${woodMass.toFixed(2)})`
  );
});
