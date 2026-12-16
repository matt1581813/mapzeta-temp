import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  RB_BODY_CCD,
  RB_BODY_DESC_BYTES,
  RB_BODY_DYNAMIC,
  RB_IMPACT_B_IS_STATIC,
  RB_IMPACT_HAS_VALID_POINT,
  RB_IMPACT_OUT_BYTES,
  RB_IMPULSE_IN_BYTES,
  RB_IMPULSE_WAKE_UP,
  RB_POSE_OUT_BYTES,
  RB_SHAPE_BOX,
  RB_SHAPE_CONVEX_HULL,
  RB_STATE_SLEEPING,
  RB_STATIC_SLOT,
  RIGID_BODY_ABI_VERSION,
  readRigidBodyImpact,
  readRigidBodyPose,
  unpackSlot,
  unpackStateBits,
  writeRigidBodyDesc,
  writeRigidBodyImpulse,
} from '../../../src/shared/protocol/RigidBodyProtocol.js';
import type {
  RbBodyDesc,
  RbImpactOut,
  RbPoseOut,
  RigidBodyEvent,
} from '../../../src/shared/protocol/RigidBodyProtocol.js';
import { loadRigidBodyWasm } from '../../../src/resource/rigidBody/RigidBodyWasmLoader.js';
import { RigidBodySessionManager, RigidBodyWorld } from '../../../src/resource/rigidBody/RigidBodyWorld.js';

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

test('RigidBodyWorld loads real WASM, simulates head-on collision, ground rest, sleep, and wake impulse', async () => {
  const loaded = await loadRigidBodyWasm({ wasmBytes: loadWasmBuffer() });
  assert.equal(loaded.abiVersion, RIGID_BODY_ABI_VERSION);

  const world = new RigidBodyWorld(loaded.exports, {
    gravity: [0, 0, -9.81],
    fixedDt: 1 / 60,
    minImpulse: 1.0,
    minClosingSpeed: 0.5,
  });

  try {
    assert.equal(world.setGround([0, 0, 1], 0, 0.3, 0.6), true);

    const bodiesBuf = packBodies([
      {
        slot: 10,
        flags: RB_BODY_DYNAMIC | RB_BODY_CCD,
        shapeKind: RB_SHAPE_BOX,
        hullVertOffset: 0,
        hullVertCount: 0,
        mass: 2.0,
        restitution: 0.4,
        friction: 0.5,
        pos: [-1.1, 0, 4.0],
        linearDamping: 0.05,
        quat: [0, 0, 0, 1],
        linVel: [10, 0, 0],
        angularDamping: 0.1,
        angVel: [0, 0, 0],
        collisionGroups: 0,
        halfExtents: [0.5, 0.5, 0.5],
      },
      {
        slot: 20,
        flags: RB_BODY_DYNAMIC | RB_BODY_CCD,
        shapeKind: RB_SHAPE_BOX,
        hullVertOffset: 0,
        hullVertCount: 0,
        mass: 2.0,
        restitution: 0.4,
        friction: 0.5,
        pos: [1.1, 0, 4.0],
        linearDamping: 0.05,
        quat: [0, 0, 0, 1],
        linVel: [-10, 0, 0],
        angularDamping: 0.1,
        angVel: [0, 0, 0],
        collisionGroups: 0,
        halfExtents: [0.5, 0.5, 0.5],
      },
    ]);

    assert.equal(world.addBodies(bodiesBuf, 2, undefined, 0), 2);
    assert.equal(world.bodyCount, 2);

    let maxPairImpulse = 0;
    let sawGroundHit = false;
    const impact: RbImpactOut = {
      slotA: 0,
      slotB: 0,
      impulse: 0,
      closingSpeed: 0,
      point: [0, 0, 0],
      flags: 0,
    };

    for (let i = 0; i < 600; i++) {
      const out = world.step(1, true);
      if (out.impactCount > 0) {
        const view = new DataView(out.impactsBuffer);
        for (let k = 0; k < out.impactCount; k++) {
          readRigidBodyImpact(view, k * RB_IMPACT_OUT_BYTES, impact);
          if (impact.slotA === 10 && impact.slotB === 20) {
            assert.equal((impact.flags & RB_IMPACT_HAS_VALID_POINT) !== 0, true);
            maxPairImpulse = Math.max(maxPairImpulse, impact.impulse);
          }
          if (impact.slotB === RB_STATIC_SLOT && (impact.flags & RB_IMPACT_B_IS_STATIC) !== 0) {
            sawGroundHit = true;
          }
        }
      }
      if (out.awakeCount === 0) {
        break;
      }
    }

    assert.ok(maxPairImpulse > 15, `expected head-on impulse > 15 N·s, got ${maxPairImpulse}`);
    assert.equal(sawGroundHit, true);

    const sleepingStep = world.step(1, false);
    assert.equal(sleepingStep.awakeCount, 0);
    assert.equal(sleepingStep.poseCount, 2);
    const poseView = new DataView(sleepingStep.posesBuffer);
    const pose: RbPoseOut = { pos: [0, 0, 0], slotAndState: 0, quat: [0, 0, 0, 1] };
    for (let k = 0; k < sleepingStep.poseCount; k++) {
      readRigidBodyPose(poseView, k * RB_POSE_OUT_BYTES, pose);
      assert.equal((unpackStateBits(pose.slotAndState) & RB_STATE_SLEEPING) !== 0, true);
      assert.ok(Math.abs(pose.pos[2] - 0.5) < 0.05, `expected resting z ~ 0.5m, got ${pose.pos[2]}`);
    }

    // Wake slot 10 with an upward impulse.
    const impBuf = new ArrayBuffer(RB_IMPULSE_IN_BYTES);
    writeRigidBodyImpulse(new DataView(impBuf), 0, {
      slot: 10,
      flags: RB_IMPULSE_WAKE_UP,
      linear: [0, 0, 20],
      angular: [0, 0, 0],
    });
    assert.equal(world.applyImpulses(impBuf, 1), 1);
    const woke = world.step(2, true);
    assert.ok(woke.awakeCount >= 1);

    // Remove one body, then reset.
    const removeBuf = new ArrayBuffer(4);
    new Uint32Array(removeBuf)[0] = 20;
    assert.equal(world.removeBodies(removeBuf, 1), 1);
    assert.equal(world.bodyCount, 1);

    assert.equal(world.reset(), true);
    assert.equal(world.bodyCount, 0);
  } finally {
    world.destroy();
    assert.equal(world.destroyed, true);
  }
});

test('RigidBodyWorld supports static trimesh collision and convex hull dynamic shards', async () => {
  const loaded = await loadRigidBodyWasm({ wasmBytes: loadWasmBuffer() });
  const world = new RigidBodyWorld(loaded.exports, {
    gravity: [0, 0, -9.81],
    fixedDt: 1 / 60,
    minImpulse: 0.2,
    minClosingSpeed: 0.2,
  });

  try {
    // Static elevated roof platform at z = 5.0m.
    const roofVerts = new Float32Array(new ArrayBuffer(4 * 3 * 4));
    roofVerts.set([-10, -10, 5, 10, -10, 5, 10, 10, 5, -10, 10, 5]);
    const roofIndices = new Uint32Array(new ArrayBuffer(6 * 4));
    roofIndices.set([0, 1, 2, 0, 2, 3]);
    assert.equal(world.addStaticTrimesh(77, roofVerts, roofIndices, 0.2, 0.7), true);

    // Tetrahedron convex hull shard falling onto roof.
    const hull = new Float32Array(new ArrayBuffer(4 * 3 * 4));
    hull.set([0, 0, 0.5, -0.5, -0.5, -0.5, 0.5, -0.5, -0.5, 0, 0.5, -0.5]);
    const bodyBuf = packBodies([
      {
        slot: 3,
        flags: RB_BODY_DYNAMIC | RB_BODY_CCD,
        shapeKind: RB_SHAPE_CONVEX_HULL,
        hullVertOffset: 0,
        hullVertCount: 4,
        mass: 1.5,
        restitution: 0.2,
        friction: 0.7,
        pos: [0, 0, 7.0],
        linearDamping: 0.05,
        quat: [0, 0, 0, 1],
        linVel: [0, 0, 0],
        angularDamping: 0.1,
        angVel: [1, 0, 0],
        collisionGroups: 0,
        halfExtents: [0.5, 0.5, 0.5],
      },
    ]);
    assert.equal(world.addBodies(bodyBuf, 1, hull.buffer, hull.length), 1);

    for (let i = 0; i < 120; i++) {
      world.step(1, false);
    }
    const onRoof = world.step(1, false);
    const pose: RbPoseOut = { pos: [0, 0, 0], slotAndState: 0, quat: [0, 0, 0, 1] };
    readRigidBodyPose(new DataView(onRoof.posesBuffer), 0, pose);
    assert.equal(unpackSlot(pose.slotAndState), 3);
    assert.ok(pose.pos[2] > 4.9 && pose.pos[2] < 6.0, `shard should rest on z=5 roof, got z=${pose.pos[2]}`);

    // Remove static roof, wake body, and verify it falls below z = 4.0m.
    assert.equal(world.removeStatic(77), true);
    const wakeBuf = new ArrayBuffer(RB_IMPULSE_IN_BYTES);
    writeRigidBodyImpulse(new DataView(wakeBuf), 0, {
      slot: 3,
      flags: RB_IMPULSE_WAKE_UP,
      linear: [0, 0, -0.1],
      angular: [0, 0, 0],
    });
    world.applyImpulses(wakeBuf, 1);
    for (let i = 0; i < 90; i++) {
      world.step(1, false);
    }
    const fallen = world.step(1, false);
    readRigidBodyPose(new DataView(fallen.posesBuffer), 0, pose);
    assert.ok(pose.pos[2] < 2.0, `after removing roof shard must fall below z=2m, got z=${pose.pos[2]}`);
  } finally {
    world.destroy();
  }
});

test('RigidBodySessionManager queues early commands during async WASM init in strict FIFO order', async () => {
  const events: RigidBodyEvent[] = [];
  const manager = new RigidBodySessionManager((event) => events.push(event));

  try {
    manager.handleCommand({
      type: 'rigidBodyCommand',
      action: 'init',
      sessionId: 1,
      gravity: [0, 0, -9.81],
      fixedDt: 1 / 60,
      wasmBytes: loadWasmBuffer(),
    });
    manager.handleCommand({
      type: 'rigidBodyCommand',
      action: 'setGround',
      sessionId: 1,
      normal: [0, 0, 1],
      offset: 0,
      restitution: 0.2,
      friction: 0.6,
    });
    manager.handleCommand({
      type: 'rigidBodyCommand',
      action: 'addBodies',
      sessionId: 1,
      bodiesBuffer: packBodies([
        {
          slot: 7,
          flags: RB_BODY_DYNAMIC,
          shapeKind: RB_SHAPE_BOX,
          hullVertOffset: 0,
          hullVertCount: 0,
          mass: 1,
          restitution: 0.2,
          friction: 0.6,
          pos: [0, 0, 2],
          linearDamping: 0.05,
          quat: [0, 0, 0, 1],
          linVel: [0, 0, 0],
          angularDamping: 0.05,
          angVel: [0, 0, 0],
          collisionGroups: 0,
          halfExtents: [0.5, 0.5, 0.5],
        },
      ]),
      bodyCount: 1,
      hullFloats: 0,
    });
    manager.handleCommand({
      type: 'rigidBodyCommand',
      action: 'step',
      sessionId: 1,
      stepSeq: 1,
      subSteps: 3,
      onlyAwakeOrDirty: false,
    });

    // Wait for async init microtask chain to finish draining queued commands.
    for (let i = 0; i < 40 && events.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(events.length, 2);
    assert.equal(events[0]?.event, 'ready');
    assert.equal(events[1]?.event, 'stepResult');
    if (events[1]?.event === 'stepResult') {
      assert.equal(events[1].bodyCount, 1);
      assert.equal(events[1].tick, 3);
      assert.equal(events[1].poseCount, 1);
    }
  } finally {
    manager.destroy();
  }
});

test('RigidBodyWorld setGravity dynamically scales freefall acceleration without restarting the world', async () => {
  const loaded = await loadRigidBodyWasm({ wasmBytes: loadWasmBuffer() });
  const world = new RigidBodyWorld(loaded.exports, {
    gravity: [0, 0, -9.81],
    fixedDt: 1 / 60,
  });

  try {
    const bodyDesc = (slot: number): RbBodyDesc => ({
      slot,
      flags: RB_BODY_DYNAMIC,
      shapeKind: RB_SHAPE_BOX,
      hullVertOffset: 0,
      hullVertCount: 0,
      mass: 1.0,
      restitution: 0.2,
      friction: 0.5,
      pos: [0, 0, 200],
      linearDamping: 0,
      quat: [0, 0, 0, 1],
      linVel: [0, 0, 0],
      angularDamping: 0,
      angVel: [0, 0, 0],
      collisionGroups: 0,
      halfExtents: [0.5, 0.5, 0.5],
    });
    assert.equal(world.addBodies(packBodies([bodyDesc(1)]), 1, undefined, 0), 1);

    const out1g = world.step(30, false); // 0.5s at 1G -> drop ~1.23m
    const pose: RbPoseOut = { pos: [0, 0, 0], slotAndState: 0, quat: [0, 0, 0, 1] };
    readRigidBodyPose(new DataView(out1g.posesBuffer), 0, pose);
    const drop1g = 200 - pose.pos[2];

    // Reset body to 200m and switch gravity to 2.0x (-19.62 m/s^2) in-place.
    assert.equal(world.setGravity([0, 0, -19.62]), true);
    assert.equal(world.addBodies(packBodies([bodyDesc(1)]), 1, undefined, 0), 1);

    const out2g = world.step(30, false); // 0.5s at 2G -> drop ~2.45m
    readRigidBodyPose(new DataView(out2g.posesBuffer), 0, pose);
    const drop2g = 200 - pose.pos[2];

    assert.ok(
      drop2g > drop1g * 1.85 && drop2g < drop1g * 2.15,
      `2x gravity must double freefall drop distance: drop1g=${drop1g.toFixed(3)}, drop2g=${drop2g.toFixed(3)}`
    );
  } finally {
    world.destroy();
  }
});

test('RigidBodyWorld applies dimension-based quadratic aerodynamic drag (flat glass sheds splash speed far faster than heavy concrete)', async () => {
  const loaded = await loadRigidBodyWasm({ wasmBytes: loadWasmBuffer() });
  const world = new RigidBodyWorld(loaded.exports, {
    gravity: [0, 0, -19.62],
    fixedDt: 1 / 60,
  });

  try {
    // Launch a flat thin glass pane (1.2m x 1.0m x 0.06m, mass 0.05) and a dense concrete block (0.8m cube, mass 1.5)
    // upward at the exact same 30 m/s initial speed.
    const bodiesBuf = packBodies([
      {
        slot: 1,
        flags: RB_BODY_DYNAMIC,
        shapeKind: RB_SHAPE_BOX,
        hullVertOffset: 0,
        hullVertCount: 0,
        mass: 0.05,
        restitution: 0.34,
        friction: 0.45,
        pos: [0, 0, 100],
        linearDamping: 0.012,
        quat: [0, 0, 0, 1],
        linVel: [0, 0, 30],
        angularDamping: 0.025,
        angVel: [0, 0, 0],
        collisionGroups: 0,
        halfExtents: [0.6, 0.5, 0.03],
      },
      {
        slot: 2,
        flags: RB_BODY_DYNAMIC,
        shapeKind: RB_SHAPE_BOX,
        hullVertOffset: 0,
        hullVertCount: 0,
        mass: 1.5,
        restitution: 0.14,
        friction: 0.82,
        pos: [10, 0, 100],
        linearDamping: 0.008,
        quat: [0, 0, 0, 1],
        linVel: [0, 0, 30],
        angularDamping: 0.03,
        angVel: [0, 0, 0],
        collisionGroups: 0,
        halfExtents: [0.4, 0.4, 0.4],
      },
    ]);
    assert.equal(world.addBodies(bodiesBuf, 2, undefined, 0), 2);

    let maxGlassRise = 0;
    let maxConcreteRise = 0;
    const pose: RbPoseOut = { pos: [0, 0, 0], slotAndState: 0, quat: [0, 0, 0, 1] };
    for (let i = 0; i < 120; i++) {
      const out = world.step(1, false);
      const view = new DataView(out.posesBuffer);
      for (let k = 0; k < out.poseCount; k++) {
        readRigidBodyPose(view, k * RB_POSE_OUT_BYTES, pose);
        const slot = unpackSlot(pose.slotAndState);
        const rise = pose.pos[2] - 100;
        if (slot === 1) {
          maxGlassRise = Math.max(maxGlassRise, rise);
        } else if (slot === 2) {
          maxConcreteRise = Math.max(maxConcreteRise, rise);
        }
      }
    }

    // Vacuum rise at 30 m/s under 2G is 30^2 / (2 * 19.62) = 22.9m.
    // Flat glass pane has high A/m aerodynamic drag so it must peak far lower than heavy concrete.
    assert.ok(
      maxGlassRise < 16.0 && maxGlassRise < maxConcreteRise * 0.78,
      `flat glass must shed upward speed via quadratic air drag: glass=${maxGlassRise.toFixed(2)}m, concrete=${maxConcreteRise.toFixed(2)}m`
    );
  } finally {
    world.destroy();
  }
});
