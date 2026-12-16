import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { Cartesian3, Matrix4 } from '@cesium/core';
import {
  RB_BODY_CCD,
  RB_BODY_DESC_BYTES,
  RB_BODY_DYNAMIC,
  RB_IMPACT_B_IS_STATIC,
  RB_IMPACT_OUT_BYTES,
  RB_POSE_OUT_BYTES,
  RB_SHAPE_BOX,
  RB_STATE_SLEEPING,
  RB_STATIC_SLOT,
  readRigidBodyImpact,
  readRigidBodyPose,
  unpackStateBits,
  writeRigidBodyDesc,
} from '../../../src/shared/protocol/RigidBodyProtocol.js';
import type { RbBodyDesc, RbImpactOut, RbPoseOut } from '../../../src/shared/protocol/RigidBodyProtocol.js';
import { readImpactFractureConfig, readPhysicsFieldDesc } from '../../../src/shared/fields/FieldTypes.js';
import { computeFieldFalloff, evaluateFieldOnBody } from '../../../src/shared/fields/evaluateField.js';
import {
  ImpactAutoFractureScheduler,
  type ImpactPieceMetadata,
} from '../../../src/shared/rigidBody/ImpactDamageRules.js';
import { createRigidBodyWorldFrame } from '../../../src/shared/rigidBody/RigidBodyFrame.js';
import { loadRigidBodyWasm } from '../../../src/resource/rigidBody/RigidBodyWasmLoader.js';
import { RigidBodyWorld } from '../../../src/resource/rigidBody/RigidBodyWorld.js';
import { buildInsetCoreProxyTrimesh } from '../../../src/render/features/rigidBody/StaticColliderSync.js';

function loadWasmBuffer(): ArrayBuffer {
  const wasmPath = resolve(
    process.cwd(),
    '.tmp/.build/cargo-rigid-body/wasm32-unknown-unknown/release/mapzeta_rigid_body_wasm.wasm'
  );
  const bytes = readFileSync(wasmPath);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function packBodies(descs: readonly RbBodyDesc[]): ArrayBuffer {
  const buf = new ArrayBuffer(descs.length * RB_BODY_DESC_BYTES);
  const view = new DataView(buf);
  for (let i = 0; i < descs.length; i++) {
    writeRigidBodyDesc(view, i * RB_BODY_DESC_BYTES, descs[i]!);
  }
  return buf;
}

test('computeFieldFalloff and evaluateFieldOnBody produce exact forces for blast, vortex, wind, and gravityWell', () => {
  assert.equal(computeFieldFalloff(0, 'linear'), 1);
  assert.equal(computeFieldFalloff(0.5, 'linear'), 0.5);
  assert.equal(computeFieldFalloff(1.0, 'linear'), 0);
  assert.equal(computeFieldFalloff(0.5, 'quadratic'), 0.25);
  assert.equal(computeFieldFalloff(0.5, 'smoothstep'), 0.5);
  assert.equal(computeFieldFalloff(0.8, 'none'), 1);

  const lin: [number, number, number] = [0, 0, 0];
  const ang: [number, number, number] = [0, 0, 0];

  // Radial blast pushes outward along +X and adds upward lift.
  const blast = readPhysicsFieldDesc({
    id: 1,
    kind: 'radialBlast',
    center: [0, 0, 0],
    centerSpace: 'sim',
    radius: 50,
    strength: 20,
    falloff: 'linear',
  });
  assert.equal(evaluateFieldOnBody(blast, 0, [25, 0, 0], 2, 0, lin, ang), true);
  assert.ok(lin[0] > 19 && lin[0] < 21, `expected ~20 N·s radial push, got ${lin[0]}`);
  assert.ok(lin[2] > 0, 'expected upward lift bias');
  assert.equal(evaluateFieldOnBody(blast, 0, [60, 0, 0], 2, 0, lin, ang), false);

  // Vortex around +Z produces +Y tangential swirl at (+10, 0, 5), inward -X pull, and +Z lift.
  const vortex = readPhysicsFieldDesc({
    id: 2,
    kind: 'vortex',
    center: [0, 0, 0],
    centerSpace: 'sim',
    axis: [0, 0, 1],
    radius: 50,
    height: 100,
    strength: 30,
    upwardLift: 15,
    inwardPull: 10,
    falloff: 'none',
  });
  assert.equal(evaluateFieldOnBody(vortex, 1, [20, 0, 5], 1, 0, lin, ang), true);
  assert.ok(lin[1] > 25, `expected +Y tangential force, got ${lin[1]}`);
  assert.ok(lin[0] < -5, `expected -X inward pull, got ${lin[0]}`);
  assert.ok(lin[2] > 10, `expected +Z lift, got ${lin[2]}`);

  // Directional wind pushes along +X.
  const wind = readPhysicsFieldDesc({
    id: 3,
    kind: 'wind',
    center: [0, 0, 0],
    centerSpace: 'sim',
    axis: [1, 0, 0],
    radius: 100,
    strength: 12,
    falloff: 'none',
  });
  assert.equal(evaluateFieldOnBody(wind, 2, [0, 0, 0], 2, 0, lin, ang), true);
  assert.ok(lin[0] > 15, `expected strong +X wind force, got ${lin[0]}`);

  // Gravity well pulls toward center.
  const well = readPhysicsFieldDesc({
    id: 4,
    kind: 'gravityWell',
    center: [0, 0, 0],
    centerSpace: 'sim',
    radius: 100,
    strength: 20,
    falloff: 'none',
  });
  assert.equal(evaluateFieldOnBody(well, 3, [10, 0, 0], 2, 0, lin, ang), true);
  assert.ok(lin[0] < -30, `expected strong -X pull toward well, got ${lin[0]}`);
});

test('RigidBodyWorld vortex field wakes sleeping ground shards and lifts them airborne, while oneShot blast auto-retires', async () => {
  const loaded = await loadRigidBodyWasm({ wasmBytes: loadWasmBuffer() });
  const world = new RigidBodyWorld(loaded.exports, {
    gravity: [0, 0, -9.81],
    fixedDt: 1 / 60,
    minImpulse: 0.2,
    minClosingSpeed: 0.2,
  });

  try {
    assert.equal(world.setGround([0, 0, 1], 0, 0.2, 0.6), true);
    const bodyBuf = packBodies([
      {
        slot: 1,
        flags: RB_BODY_DYNAMIC | RB_BODY_CCD,
        shapeKind: RB_SHAPE_BOX,
        hullVertOffset: 0,
        hullVertCount: 0,
        mass: 1.5,
        restitution: 0.2,
        friction: 0.6,
        pos: [6, 0, 0.6],
        linearDamping: 0.05,
        quat: [0, 0, 0, 1],
        linVel: [0, 0, 0],
        angularDamping: 0.08,
        angVel: [0, 0, 0],
        collisionGroups: 0,
        halfExtents: [0.4, 0.4, 0.4],
      },
    ]);
    assert.equal(world.addBodies(bodyBuf, 1, undefined, 0), 1);

    // Let shard settle completely asleep on the ground.
    for (let i = 0; i < 300; i++) {
      const s = world.step(1, true);
      if (s.awakeCount === 0) {
        break;
      }
    }
    const asleep = world.step(1, false);
    assert.equal(asleep.awakeCount, 0);
    const pose: RbPoseOut = { pos: [0, 0, 0], slotAndState: 0, quat: [0, 0, 0, 1] };
    readRigidBodyPose(new DataView(asleep.posesBuffer), 0, pose);
    assert.equal((unpackStateBits(pose.slotAndState) & RB_STATE_SLEEPING) !== 0, true);
    const restZ = pose.pos[2];

    // Upsert a persistent vortex tornado field -> MUST wake the sleeping shard and lift it > 5m!
    world.upsertField(
      readPhysicsFieldDesc({
        id: 10,
        kind: 'vortex',
        center: [0, 0, 0],
        centerSpace: 'sim',
        axis: [0, 0, 1],
        radius: 40,
        height: 120,
        strength: 28,
        upwardLift: 24,
        inwardPull: 12,
        turbulence: 4,
        falloff: 'smoothstep',
        oneShot: false,
      })
    );
    assert.equal(world.activeFieldCount, 1);

    let maxZ = restZ;
    let movedLateral = false;
    for (let i = 0; i < 90; i++) {
      const out = world.step(1, false);
      assert.ok(out.awakeCount >= 1);
      assert.equal(out.activeFieldCount, 1);
      readRigidBodyPose(new DataView(out.posesBuffer), 0, pose);
      maxZ = Math.max(maxZ, pose.pos[2]);
      if (Math.abs(pose.pos[1]) > 1.0) {
        movedLateral = true;
      }
    }
    assert.ok(maxZ > restZ + 4.0, `vortex must lift sleeping shard > 4m, got maxZ=${maxZ} vs restZ=${restZ}`);
    assert.equal(movedLateral, true, 'vortex must impart tangential swirling motion');

    // Remove vortex and trigger a oneShot radialBlast -> retires automatically after 1 step!
    world.removeField(10);
    assert.equal(world.activeFieldCount, 0);
    world.upsertField(
      readPhysicsFieldDesc({
        id: 11,
        kind: 'radialBlast',
        center: [0, 0, 0],
        centerSpace: 'sim',
        radius: 100,
        strength: 25,
        oneShot: true,
      })
    );
    const afterBlast = world.step(1, false);
    assert.equal(afterBlast.activeFieldCount, 0, 'oneShot blast must auto-retire after single application');
  } finally {
    world.destroy();
  }
});

test('Static inset building core proxy blocks inward-flying shards without intersecting outer facade spawns', async () => {
  const loaded = await loadRigidBodyWasm({ wasmBytes: loadWasmBuffer() });
  const world = new RigidBodyWorld(loaded.exports, {
    gravity: [0, 0, -9.81],
    fixedDt: 1 / 60,
    minImpulse: 0.5,
    minClosingSpeed: 0.5,
  });

  try {
    const frame = createRigidBodyWorldFrame(Matrix4.IDENTITY, [0, 0, 1], 0, [0, 0, 0]);
    const proxy = buildInsetCoreProxyTrimesh(frame, new Cartesian3(0, 0, 30), 30);
    assert.ok(proxy !== undefined);
    assert.equal(proxy.vertices.length, 24);
    assert.equal(proxy.indices.length, 36);
    assert.equal(world.addStaticTrimesh(100, proxy.vertices, proxy.indices, 0.3, 0.6), true);

    // Spawn a shard outside the building core at x = 22m flying inward at -20 m/s toward the core proxy.
    const bodyBuf = packBodies([
      {
        slot: 5,
        flags: RB_BODY_DYNAMIC | RB_BODY_CCD,
        shapeKind: RB_SHAPE_BOX,
        hullVertOffset: 0,
        hullVertCount: 0,
        mass: 3.0,
        restitution: 0.4,
        friction: 0.5,
        pos: [22, 0, 30],
        linearDamping: 0.02,
        quat: [0, 0, 0, 1],
        linVel: [-20, 0, 0],
        angularDamping: 0.05,
        angVel: [0, 0, 0],
        collisionGroups: 0,
        halfExtents: [0.5, 0.5, 0.5],
      },
    ]);
    assert.equal(world.addBodies(bodyBuf, 1, undefined, 0), 1);

    let hitCoreStatic = false;
    let minX = 22;
    const pose: RbPoseOut = { pos: [0, 0, 0], slotAndState: 0, quat: [0, 0, 0, 1] };
    const impact: RbImpactOut = {
      slotA: 0,
      slotB: 0,
      impulse: 0,
      closingSpeed: 0,
      point: [0, 0, 0],
      flags: 0,
    };

    for (let i = 0; i < 90; i++) {
      const out = world.step(1, false);
      readRigidBodyPose(new DataView(out.posesBuffer), 0, pose);
      minX = Math.min(minX, pose.pos[0]);
      if (out.impactCount > 0) {
        const view = new DataView(out.impactsBuffer);
        for (let k = 0; k < out.impactCount; k++) {
          readRigidBodyImpact(view, k * RB_IMPACT_OUT_BYTES, impact);
          if (
            impact.slotA === 5 &&
            impact.slotB === RB_STATIC_SLOT &&
            (impact.flags & RB_IMPACT_B_IS_STATIC) !== 0
          ) {
            hitCoreStatic = true;
          }
        }
      }
    }

    assert.equal(hitCoreStatic, true, 'inward shard must collide with inset static building core proxy');
    assert.ok(
      minX > 5.0,
      `shard must bounce off the core wall rather than tunneling through x=0, got minX=${minX}`
    );
  } finally {
    world.destroy();
  }
});

test('ImpactAutoFractureScheduler enforces material thresholds, level caps, cooldowns, concurrency, and budgets', () => {
  const scheduler = new ImpactAutoFractureScheduler(
    readImpactFractureConfig({
      enabled: true,
      glassMinImpulse: 2.5,
      solidMinImpulse: 12.0,
      minClosingSpeed: 4.0,
      maxAutoFractureLevel: 2,
      maxConcurrentJobs: 2,
      maxTriggersPerSecond: 4,
      cooldownMs: 300,
      maxTotalPiecesBudget: 500,
    })
  );

  const pieces = new Map<number, ImpactPieceMetadata>([
    [1, { globalPieceIndex: 1, modelId: 1, fractureId: 1, fractureLevel: 1, translucent: true }],
    [2, { globalPieceIndex: 2, modelId: 1, fractureId: 1, fractureLevel: 1, translucent: false }],
    [3, { globalPieceIndex: 3, modelId: 1, fractureId: 2, fractureLevel: 2, translucent: true }],
    [4, { globalPieceIndex: 4, modelId: 1, fractureId: 2, fractureLevel: 1, translucent: false }],
  ]);

  const impacts: RbImpactOut[] = [
    // Glass piece 1 exceeds 2.5 N·s & 4 m/s -> eligible
    { slotA: 1, slotB: RB_STATIC_SLOT, impulse: 4.0, closingSpeed: 6.0, point: [0, 0, 0], flags: 3 },
    // Solid piece 2 below solid threshold (8 < 12) -> rejected
    { slotA: 2, slotB: RB_STATIC_SLOT, impulse: 8.0, closingSpeed: 8.0, point: [0, 0, 0], flags: 3 },
    // Level 2 glass piece 3 already at maxAutoFractureLevel -> rejected
    { slotA: 3, slotB: RB_STATIC_SLOT, impulse: 20.0, closingSpeed: 12.0, point: [0, 0, 0], flags: 3 },
    // Solid piece 4 strong impact (30 N·s) -> eligible and ranked #1 ahead of piece 1
    { slotA: 4, slotB: RB_STATIC_SLOT, impulse: 30.0, closingSpeed: 14.0, point: [1, 2, 3], flags: 3 },
  ];

  const first = scheduler.selectCandidates(impacts, (s) => pieces.get(s), 100, 1000);
  assert.equal(first.length, 2);
  assert.equal(first[0]!.piece.globalPieceIndex, 4);
  assert.equal(first[1]!.piece.globalPieceIndex, 1);

  // Concurrency cap reached (2/2 in flight) -> returns empty until a job finishes.
  assert.equal(scheduler.selectCandidates(impacts, (s) => pieces.get(s), 100, 1050).length, 0);

  // Finish slot 1, but still within 300ms cooldown -> still skipped at t=1100.
  scheduler.completeJob(1);
  assert.equal(scheduler.selectCandidates(impacts, (s) => pieces.get(s), 100, 1100).length, 0);

  // After cooldown (t=1350), slot 1 is eligible again unless piece budget is exceeded.
  assert.equal(scheduler.selectCandidates(impacts, (s) => pieces.get(s), 500, 1350).length, 0);
  const afterCooldown = scheduler.selectCandidates(impacts, (s) => pieces.get(s), 120, 1350);
  assert.equal(afterCooldown.length, 1);
  assert.equal(afterCooldown[0]!.piece.globalPieceIndex, 1);
});

test('ImpactAutoFractureScheduler ignores same-fracture sibling collisions and newborn mid-air impacts, while allowing ground shatter', () => {
  const scheduler = new ImpactAutoFractureScheduler(
    readImpactFractureConfig({
      enabled: true,
      glassMinImpulse: 2.0,
      solidMinImpulse: 10.0,
      minClosingSpeed: 3.0,
      maxAutoFractureLevel: 2,
      maxConcurrentJobs: 4,
      maxTriggersPerSecond: 12,
      cooldownMs: 200,
      maxTotalPiecesBudget: 500,
    })
  );

  const pieces = new Map<number, ImpactPieceMetadata>([
    [
      10,
      {
        globalPieceIndex: 10,
        modelId: 1,
        fractureId: 7,
        fractureLevel: 1,
        translucent: true,
        bornAtMs: 1000,
      },
    ],
    [
      11,
      {
        globalPieceIndex: 11,
        modelId: 1,
        fractureId: 7,
        fractureLevel: 1,
        translucent: true,
        bornAtMs: 1000,
      },
    ],
    [
      20,
      {
        globalPieceIndex: 20,
        modelId: 1,
        fractureId: 8,
        fractureLevel: 1,
        translucent: true,
        bornAtMs: 1000,
      },
    ],
  ]);

  // Same-fracture siblings (10 vs 11) must never self-shatter even well after birth.
  const siblingHit: RbImpactOut[] = [
    { slotA: 10, slotB: 11, impulse: 18.0, closingSpeed: 15.0, point: [0, 0, 160], flags: 2 },
  ];
  assert.equal(scheduler.selectCandidates(siblingHit, (s) => pieces.get(s), 50, 2000).length, 0);

  // Cross-fracture mid-air dynamic impact (10 vs 20) within 260ms birth grace is suppressed.
  const crossHit: RbImpactOut[] = [
    { slotA: 10, slotB: 20, impulse: 18.0, closingSpeed: 15.0, point: [0, 0, 150], flags: 2 },
  ];
  assert.equal(scheduler.selectCandidates(crossHit, (s) => pieces.get(s), 50, 1150).length, 0);

  // Genuine impact against ground/static geometry (RB_STATIC_SLOT) is allowed immediately.
  const groundHit: RbImpactOut[] = [
    { slotA: 10, slotB: RB_STATIC_SLOT, impulse: 18.0, closingSpeed: 15.0, point: [0, 0, 0], flags: 3 },
  ];
  const onGround = scheduler.selectCandidates(groundHit, (s) => pieces.get(s), 50, 1150);
  assert.equal(onGround.length, 1);
  assert.equal(onGround[0]!.piece.globalPieceIndex, 10);
  scheduler.completeJob(10);

  // After birth grace & cooldown expire (t=1400), cross-fracture dynamic collisions are eligible.
  const afterGrace = scheduler.selectCandidates(crossHit, (s) => pieces.get(s), 50, 1400);
  assert.equal(afterGrace.length, 2);
});

test('ImpactAutoFractureScheduler applies material toughness multipliers (metal resists shattering, masonry is brittle)', () => {
  const scheduler = new ImpactAutoFractureScheduler(
    readImpactFractureConfig({
      enabled: true,
      glassMinImpulse: 3.0,
      solidMinImpulse: 12.0,
      minClosingSpeed: 3.0,
      maxAutoFractureLevel: 2,
      maxConcurrentJobs: 4,
      maxTriggersPerSecond: 12,
      cooldownMs: 200,
      maxTotalPiecesBudget: 500,
    })
  );

  const pieces = new Map<number, ImpactPieceMetadata>([
    [
      1,
      {
        globalPieceIndex: 1,
        modelId: 1,
        fractureId: 1,
        fractureLevel: 1,
        translucent: false,
        material: 'metal',
      },
    ],
    [
      2,
      {
        globalPieceIndex: 2,
        modelId: 1,
        fractureId: 2,
        fractureLevel: 1,
        translucent: false,
        material: 'concrete',
      },
    ],
    [
      3,
      {
        globalPieceIndex: 3,
        modelId: 1,
        fractureId: 3,
        fractureLevel: 1,
        translucent: false,
        material: 'masonry',
      },
    ],
  ]);

  // 9.5 N·s impact: below concrete (12.0) and metal (84.0), but above brittle masonry (12 * 0.65 = 7.8)!
  const midHit: RbImpactOut[] = [
    { slotA: 1, slotB: RB_STATIC_SLOT, impulse: 9.5, closingSpeed: 8.0, point: [0, 0, 0], flags: 3 },
    { slotA: 2, slotB: RB_STATIC_SLOT, impulse: 9.5, closingSpeed: 8.0, point: [0, 0, 0], flags: 3 },
    { slotA: 3, slotB: RB_STATIC_SLOT, impulse: 9.5, closingSpeed: 8.0, point: [0, 0, 0], flags: 3 },
  ];
  const selMid = scheduler.selectCandidates(midHit, (s) => pieces.get(s), 40, 2000);
  assert.deepEqual(
    selMid.map((c) => c.piece.globalPieceIndex),
    [3],
    'only brittle masonry should shatter at 9.5 N·s'
  );

  // 30 N·s impact: shatters concrete (12.0), while ductile metal (84.0) still resists shattering!
  const strongHit: RbImpactOut[] = [
    { slotA: 1, slotB: RB_STATIC_SLOT, impulse: 30.0, closingSpeed: 12.0, point: [0, 0, 0], flags: 3 },
    { slotA: 2, slotB: RB_STATIC_SLOT, impulse: 30.0, closingSpeed: 12.0, point: [0, 0, 0], flags: 3 },
  ];
  const selStrong = scheduler.selectCandidates(strongHit, (s) => pieces.get(s), 40, 2100);
  assert.deepEqual(
    selStrong.map((c) => c.piece.globalPieceIndex),
    [2],
    'concrete shatters at 30 N·s while ductile metal stays intact'
  );
});

test('evaluateFieldOnBody scales by true rigid-body mass and caps vortex lift above the funnel ceiling', () => {
  const linSmall: [number, number, number] = [0, 0, 0];
  const linHeavy: [number, number, number] = [0, 0, 0];
  const ang: [number, number, number] = [0, 0, 0];

  const blast = readPhysicsFieldDesc({
    id: 10,
    kind: 'radialBlast',
    center: [0, 0, 0],
    centerSpace: 'sim',
    radius: 60,
    strength: 24,
    upwardLift: 3,
    falloff: 'none',
  });
  // Small shard (0.05) and heavy panel (40) must experience identical acceleration (impulse / mass).
  assert.equal(evaluateFieldOnBody(blast, 1, [10, 0, 0], 0.05, 0, linSmall, ang), true);
  assert.equal(evaluateFieldOnBody(blast, 2, [10, 0, 0], 40, 0, linHeavy, ang), true);
  const accSmall = linSmall[0] / 0.05;
  const accHeavy = linHeavy[0] / 40;
  assert.ok(
    Math.abs(accSmall - accHeavy) < 1e-4,
    `blast acceleration must be mass-independent (no 5x small-crumb rocket bug): ${accSmall} vs ${accHeavy}`
  );

  // Vortex ceiling: lifts strongly at 30% height, tapers to gentle downdraft near top (95% height).
  const vortex = readPhysicsFieldDesc({
    id: 11,
    kind: 'vortex',
    center: [0, 0, 0],
    centerSpace: 'sim',
    axis: [0, 0, 1],
    radius: 160,
    height: 460,
    strength: 56,
    upwardLift: 48,
    inwardPull: 24,
    falloff: 'smoothstep',
  });
  assert.equal(evaluateFieldOnBody(vortex, 3, [60, 0, 140], 1, 0, linSmall, ang), true);
  assert.ok(
    linSmall[2] > 28,
    `outer facade glass at mid-height must get strong upward lift, got ${linSmall[2]}`
  );
  assert.equal(evaluateFieldOnBody(vortex, 4, [60, 0, 445], 1, 0, linHeavy, ang), true);
  assert.ok(linHeavy[2] < 0, `upper funnel ceiling must prevent glass flying above roof, got ${linHeavy[2]}`);
});
