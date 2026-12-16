import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { Cartesian3, Ellipsoid, FixedFrameTransforms, Matrix4 } from '@cesium/core';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import type { RbImpactOut } from '../../../src/shared/protocol/RigidBodyProtocol.js';
import type { FracturePackagePayload } from '../../../src/shared/protocol/FeatureFractureProtocol.js';
import {
  createRigidBodyWorldFrame,
  RigidBodyGroupTransform,
} from '../../../src/shared/rigidBody/RigidBodyFrame.js';
import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RigidBodySimulationClient } from '../../../src/render/features/rigidBody/RigidBodySimulationClient.js';
import { FeatureFractureRuntime } from '../../../src/render/features/fracture/FeatureFractureRuntime.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';

function loadWasmBuffer(): ArrayBuffer {
  const wasmPath = resolve(
    process.cwd(),
    '.tmp/.build/cargo-rigid-body/wasm32-unknown-unknown/release/mapzeta_rigid_body_wasm.wasm'
  );
  const bytes = readFileSync(wasmPath);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function makeBoxPackage(
  centroid: readonly [number, number, number],
  halfExtents: readonly [number, number, number],
  velocity: readonly [number, number, number],
  mass = 2.0
): FracturePackagePayload {
  const [hx, hy, hz] = halfExtents;
  const positions = new Float32Array(new ArrayBuffer(8 * 3 * 4));
  positions.set([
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
  const normals = new Float32Array(new ArrayBuffer(8 * 3 * 4));
  for (let i = 0; i < 8; i++) {
    normals[i * 3 + 2] = 1;
  }
  const vertexMeta = new Uint32Array(new ArrayBuffer(8 * 4));
  const indices = new Uint32Array(new ArrayBuffer(12 * 3 * 4));
  indices.set([
    0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 1, 2, 6, 1, 6, 5, 3, 0, 4, 3, 4,
    7,
  ]);
  const pieceCentroids = new Float32Array(new ArrayBuffer(3 * 4));
  pieceCentroids.set(centroid);
  const pieceExtents = new Float32Array(new ArrayBuffer(4 * 4));
  pieceExtents.set([hx, hy, hz, Math.hypot(hx, hy, hz)]);
  const pieceVelocities = new Float32Array(new ArrayBuffer(4 * 4));
  pieceVelocities.set([velocity[0], velocity[1], velocity[2], mass]);
  const pieceAngularVelocities = new Float32Array(new ArrayBuffer(3 * 4));
  return {
    pattern: 'voronoiSolid',
    pieceCount: 1,
    sourceTriangleCount: 12,
    extractMs: 0.1,
    fractureMs: 0.1,
    impactLocal: centroid,
    impactNormalLocal: [0, 0, 1],
    positions,
    normals,
    vertexMeta,
    indices,
    pieceCentroids,
    pieceExtents,
    pieceVelocities,
    pieceAngularVelocities,
  };
}

function createMockBackend(): {
  readonly backend: WebGPUBackend;
  readonly writes: { buffer: unknown; offset: number; byteLength: number }[];
  readonly createEncoder: () => GPUCommandEncoder;
} {
  const writes: { buffer: unknown; offset: number; byteLength: number }[] = [];
  const device = {
    queue: {
      writeBuffer(
        buffer: unknown,
        offset: number,
        data: ArrayBuffer | ArrayBufferView,
        _dataOffset?: number,
        size?: number
      ) {
        const byteLength = size ?? (data instanceof ArrayBuffer ? data.byteLength : data.byteLength);
        writes.push({ buffer, offset, byteLength });
      },
    },
    createBuffer(desc: { label?: string; size: number }) {
      return { label: desc.label, size: desc.size, destroy() {} };
    },
    createBindGroupLayout() {
      return {};
    },
    createPipelineLayout() {
      return {};
    },
    createShaderModule() {
      return {};
    },
    createComputePipeline() {
      return {};
    },
    createBindGroup() {
      return {};
    },
  };
  const backend = {
    device,
    createBufferResource(desc: { label?: string; size: number }) {
      return device.createBuffer(desc);
    },
    releaseBufferResource() {},
  } as unknown as WebGPUBackend;
  const createEncoder = () =>
    ({
      copyBufferToBuffer() {},
      clearBuffer() {},
      beginComputePass() {
        return {
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups() {},
          end() {},
        };
      },
    }) as unknown as GPUCommandEncoder;
  return { backend, writes, createEncoder };
}

test('RigidBodyWorldFrame preserves sub-millimeter precision across rotated geographic tiles in Beijing ECEF', () => {
  // Approximate Beijing China Zun ECEF coordinates (~6.37e6 m magnitude).
  const beijing = Cartesian3.fromDegrees(116.462, 39.912, 50, Ellipsoid.WGS84, new Cartesian3());
  const baseEnu = FixedFrameTransforms.eastNorthUpToFixedFrame(beijing, Ellipsoid.WGS84, new Matrix4());

  // Tile B sits 40m East, 15m North, 120m Up with a 90-degree yaw around local Z.
  const rotZ90 = new Matrix4(0, -1, 0, 40, 1, 0, 0, 15, 0, 0, 1, 120, 0, 0, 0, 1);
  const tileBWorld = Matrix4.multiply(baseEnu, rotZ90, new Matrix4());

  const frame = createRigidBodyWorldFrame(baseEnu, [0, 0, 1], -50, [0, 0, 0]);
  assert.equal(frame.geographic, true);

  const xformA = new RigidBodyGroupTransform(frame, baseEnu);
  const xformB = new RigidBodyGroupTransform(frame, tileBWorld);

  // Point [0, 0, 0] in Tile B equals [40, 15, 120] in Tile A!
  const simFromA: [number, number, number] = [0, 0, 0];
  const simFromB: [number, number, number] = [0, 0, 0];
  xformA.localPointToSim([40, 15, 120], simFromA);
  xformB.localPointToSim([0, 0, 0], simFromB);

  const dist = Math.hypot(simFromA[0] - simFromB[0], simFromA[1] - simFromB[1], simFromA[2] - simFromB[2]);
  assert.ok(
    dist < 1e-5,
    `Shared ENU coordinates across rotated ECEF tiles must agree within 0.01mm, got ${dist}m`
  );

  // Round-trip simPoseToLocal preserves both position and orientation accurately.
  const outPos: [number, number, number] = [0, 0, 0];
  const outQuat: [number, number, number, number] = [0, 0, 0, 1];
  const simQuat: [number, number, number, number] = [0, 0, 0, 1];
  xformB.localQuatToSim([0, 0, 0, 1], simQuat);
  xformB.simPoseToLocal(simFromB, simQuat, outPos, outQuat);
  assert.ok(Math.hypot(outPos[0], outPos[1], outPos[2]) < 1e-5);
  assert.ok(Math.abs(outQuat[3]) > 0.99999);
});

test('End-to-end MessageChannel: cross-tile shards collide in real Rapier WASM, rollback leaks 0 ghosts, and clear resets', async () => {
  const channel = new MessageChannel();
  const worker = new ResourceWorkerRuntime({
    close() {},
    reportError(err) {
      throw err;
    },
  });
  worker.initialize({
    type: 'initialize',
    version: RESOURCE_PROTOCOL_VERSION,
    port: channel.port1,
  });

  const client = await ResourceClient.connect(channel.port2);
  const rbClient = new RigidBodySimulationClient(client, { wasmBytes: loadWasmBuffer() });
  const { backend, createEncoder } = createMockBackend();
  const runtime = new FeatureFractureRuntime(backend, rbClient);

  try {
    const impacts: RbImpactOut[] = [];
    runtime.setImpactListener((batch) => {
      for (const item of batch) {
        impacts.push(item);
      }
    });

    // 1. Transactional rollback test: mount then immediately roll back must NOT leak a body into WASM.
    const tileAWorld = Matrix4.IDENTITY;
    const rolledBack = runtime.mountFracture(
      {
        modelId: 1,
        hitKind: 'mztt',
        fractureLevel: 1,
        translucent: false,
        exteriorColor: [0.8, 0.8, 0.8, 1],
        interiorColor: [0.4, 0.4, 0.4, 1],
        worldMatrix: tileAWorld,
        upLocal: [0, 0, 1],
        groundLevelLocal: 0,
        gravity: 9.81,
        pkg: makeBoxPackage([0, 0, 5], [0.5, 0.5, 0.5], [0, 0, 0]),
      },
      true
    );
    assert.ok(rolledBack.rollbackHandle !== undefined);
    runtime.rollbackMountedFracture(rolledBack.rollbackHandle);
    assert.equal(runtime.hasActiveFractures, false);
    assert.equal(rbClient.status, 'idle');

    // 2. Mount two shards from TWO DIFFERENT tile frames (Tile A at origin, Tile B shifted +3m in X and rotated 90° around Z)
    //    aimed head-on at each other along world X so they MUST collide in the shared ENU Rapier world!
    const tileBWorld = new Matrix4(0, -1, 0, 3.0, 1, 0, 0, 0.0, 0, 0, 1, 0.0, 0, 0, 0, 1.0);

    const mountA = runtime.mountFracture(
      {
        modelId: 1,
        hitKind: 'mztt',
        fractureLevel: 1,
        translucent: false,
        exteriorColor: [0.8, 0.8, 0.8, 1],
        interiorColor: [0.4, 0.4, 0.4, 1],
        worldMatrix: tileAWorld,
        upLocal: [0, 0, 1],
        groundLevelLocal: 0,
        gravity: 9.81,
        // World pos (0, 0, 4), velocity (+10, 0, 0)
        pkg: makeBoxPackage([0, 0, 4], [0.5, 0.5, 0.5], [10, 0, 0], 2.0),
      },
      true
    );
    const mountB = runtime.mountFracture(
      {
        modelId: 2,
        hitKind: 'mztt',
        fractureLevel: 1,
        translucent: false,
        exteriorColor: [0.7, 0.7, 0.8, 1],
        interiorColor: [0.4, 0.4, 0.4, 1],
        worldMatrix: tileBWorld,
        upLocal: [0, 0, 1],
        groundLevelLocal: 0,
        gravity: 9.81,
        // Tile B local (0, 0, 4) -> world (3, 0, 4). Tile B local +Y maps to world -X, so vel (0, +10, 0) -> world (-10, 0, 0)!
        pkg: makeBoxPackage([0, 0, 4], [0.5, 0.5, 0.5], [0, 10, 0], 2.0),
      },
      true
    );

    // Frame commit publishes both mounts to WASM atomically.
    runtime.encodePhysics(createEncoder(), 0);
    runtime.settle(true);
    runtime.commitMountedFracture(mountA.rollbackHandle!);
    runtime.commitMountedFracture(mountB.rollbackHandle!);

    // 2. Verify high-refresh 240Hz GPU pose interpolation advances display coordinates smoothly on
    //    every 4.16ms render frame even before the first 60Hz Rapier WASM step returns!
    const poseT0 = await runtime.readPieceGpuPose(0);
    runtime.encodePhysics(createEncoder(), 4.16);
    runtime.settle(true);
    const poseT4 = await runtime.readPieceGpuPose(0);
    runtime.encodePhysics(createEncoder(), 8.33);
    runtime.settle(true);
    const poseT8 = await runtime.readPieceGpuPose(0);
    assert.ok(
      poseT4.pos[0] > poseT0.pos[0] + 0.02 && poseT8.pos[0] > poseT4.pos[0] + 0.02,
      `Sub-frame GPU interpolation must advance flying shard pose every 4.16ms render frame: ${poseT0.pos[0]} -> ${poseT4.pos[0]} -> ${poseT8.pos[0]}`
    );

    // Verify monotonic non-rewinding interpolation even if render frames wait 50ms for a delayed physics step.
    let prevX = poseT8.pos[0];
    for (const delayedMs of [16.6, 25.0, 45.0, 60.0]) {
      runtime.encodePhysics(createEncoder(), delayedMs);
      runtime.settle(true);
      const p = await runtime.readPieceGpuPose(0);
      assert.ok(
        p.pos[0] >= prevX - 1e-5,
        `Display pose must never rewind backwards during delayed step intervals: ${prevX} -> ${p.pos[0]}`
      );
      prevX = p.pos[0];
    }

    // Drive real frames across MessageChannel until the two cross-tile shards collide, fall, and settle asleep.
    let nowMs = 76.7;
    let sawDynamicPairImpact = false;
    for (let frame = 0; frame < 400; frame++) {
      runtime.encodePhysics(createEncoder(), nowMs);
      runtime.settle(true);
      await new Promise((r) => setTimeout(r, 4));
      nowMs += 33.4;

      if (impacts.some((imp) => imp.slotA === 0 && imp.slotB === 1 && imp.impulse > 15)) {
        sawDynamicPairImpact = true;
      }
      if (runtime.inspect().sleepState === 'sleeping') {
        break;
      }
    }

    const snap = runtime.inspect();
    assert.equal(snap.physicsBackend, 'wasm-rapier');
    assert.equal(
      sawDynamicPairImpact,
      true,
      'Cross-tile shards must physically collide in shared ENU WASM world'
    );
    assert.ok((snap.rigidBodyImpacts ?? 0) > 0);
    assert.equal(snap.sleepState, 'sleeping', `Expected settled sleeping state, got ${snap.sleepState}`);
    assert.equal(snap.activePhysicsPieces, 0);

    // Once settled sleeping, subsequent render frames must execute 0 GPU compute dispatches!
    const dispBeforeSleep = snap.dispatchCount;
    const ranWhileSleeping = runtime.encodePhysics(createEncoder(), nowMs + 16.7);
    runtime.settle(true);
    assert.equal(ranWhileSleeping, false);
    assert.equal(runtime.inspect().dispatchCount, dispBeforeSleep);

    // Instant zero-readback pose read in WASM mode returns settled resting z ~ 0.5m for both shards!
    const poseA = await runtime.readPieceGpuPose(0);
    const poseB = await runtime.readPieceGpuPose(1);
    assert.ok(
      Math.abs(poseA.pos[2] - 0.5) < 0.1,
      `Piece A should rest on ground z~0.5m, got ${poseA.pos[2]}`
    );
    assert.ok(
      Math.abs(poseB.pos[2] - 0.5) < 0.1,
      `Piece B should rest on ground z~0.5m, got ${poseB.pos[2]}`
    );

    // Clear resets both Scene runtime and Resource WASM world cleanly.
    runtime.clear();
    assert.equal(runtime.hasActiveFractures, false);
    assert.equal(runtime.inspect().sleepState, 'idle');
  } finally {
    runtime.destroy();
    client.destroy();
    worker.destroy();
    channel.port1.close();
    channel.port2.close();
  }
});
