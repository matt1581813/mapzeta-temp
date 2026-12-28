import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian3, Matrix4 } from '@cesium/core';
import { FeatureFractureRuntime } from '../../../src/render/features/fracture/FeatureFractureRuntime.js';
import { ModelCollection } from '../../../src/render/features/model/ModelCollection.js';
import { encodePositionHighLow } from '../../../src/render/gpu/coordinates/encodePositionHighLow.js';
import { fractureTriangleMesh } from '../../../src/resource/features/fracture/PrimitiveFracturer.js';
import { readFeatureFractureOptions } from '../../../src/shared/protocol/FeatureFractureProtocol.js';
import { readPhysicsFieldDesc } from '../../../src/shared/fields/FieldTypes.js';
import {
  RB_IMPACT_B_IS_STATIC,
  RB_IMPACT_HAS_VALID_POINT,
  RB_STATIC_SLOT,
  type RbImpactOut,
} from '../../../src/shared/protocol/RigidBodyProtocol.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { FrameView } from '../../../src/render/pipeline/contracts/FrameView.js';
import type { TemporalGeometry } from '../../../src/render/features/temporalReconstruction/TemporalGeometry.js';
import type { PickDraws } from '../../../src/render/features/picking/PickPass.js';

interface MockReadbackHandle {
  readonly label: string;
  readonly data: Uint32Array;
  mapCalls: number;
  resolveNext?: (() => void) | undefined;
}

interface MockBufferObject {
  readonly label: string;
  readonly size: number;
  readonly raw: ArrayBuffer;
  destroy(): void;
  mapAsync(): Promise<void>;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
}

function createMockFractureBackend() {
  const liveBackings = new Set<object>();
  const readbacks: MockReadbackHandle[] = [];
  const buffersByLabel = new Map<string, MockBufferObject>();
  const shaderSourcesByLabel = new Map<string, string>();
  const writeCountsByLabel = new Map<string, number>();
  let computeDispatches = 0;
  let clearBufferCalls = 0;
  const boundGroupsPerDraw: number[][] = [];
  let currentBoundGroups: number[] = [];

  const createBuffer = (label: string, size: number): MockBufferObject => {
    const raw = new ArrayBuffer(Math.max(16, size));
    const u32 = new Uint32Array(raw);
    const handle: MockReadbackHandle = { label, data: u32, mapCalls: 0 };
    if (label.includes('sleep readback')) {
      readbacks.push(handle);
    }
    const obj: MockBufferObject = {
      label,
      size,
      raw,
      destroy() {},
      mapAsync() {
        handle.mapCalls++;
        return new Promise<void>((resolve) => {
          handle.resolveNext = resolve;
        });
      },
      getMappedRange() {
        return raw;
      },
      unmap() {},
    };
    buffersByLabel.set(label, obj);
    return obj;
  };

  const device = {
    queue: {
      writeBuffer(
        buffer: MockBufferObject,
        bufferOffset: number,
        data: BufferSource,
        dataOffset = 0,
        size?: number
      ) {
        writeCountsByLabel.set(buffer.label, (writeCountsByLabel.get(buffer.label) ?? 0) + 1);
        const srcBytes = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset + dataOffset, size ?? data.byteLength - dataOffset)
          : new Uint8Array(data, dataOffset, size ?? data.byteLength - dataOffset);
        new Uint8Array(buffer.raw, bufferOffset, srcBytes.byteLength).set(srcBytes);
      },
    },
    createBindGroupLayout(desc: { label?: string }) {
      return { label: desc.label ?? 'bgl' };
    },
    createPipelineLayout(desc: unknown) {
      return { desc };
    },
    createShaderModule(desc: { label?: string; code: string }) {
      const label = desc.label ?? 'sm';
      shaderSourcesByLabel.set(label, desc.code);
      return { label, code: desc.code };
    },
    createComputePipeline(desc: { label?: string }) {
      return { label: desc.label ?? 'cp' };
    },
    createRenderPipeline(desc: { label?: string }) {
      return { label: desc.label ?? 'rp' };
    },
    createBindGroup(desc: { label?: string }) {
      return { label: desc.label ?? 'bg' };
    },
  };

  const buffers = {
    tryCreateBacking(desc: { label: string; size: number; usage: number }) {
      const resource = createBuffer(desc.label, desc.size);
      const backing = { label: desc.label, resource: { resource } };
      liveBackings.add(backing);
      return backing;
    },
    releaseBacking(backing: object) {
      liveBackings.delete(backing);
    },
  };

  const encoder = {
    clearBuffer() {
      clearBufferCalls++;
    },
    copyBufferToBuffer() {},
    beginComputePass() {
      return {
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {
          computeDispatches++;
        },
        end() {},
      };
    },
  } as unknown as GPUCommandEncoder;

  const makeRenderPass = () => {
    currentBoundGroups = [];
    return {
      setPipeline() {},
      setBindGroup(index: number) {
        currentBoundGroups.push(index);
      },
      setVertexBuffer() {},
      setIndexBuffer() {},
      drawIndexed() {
        boundGroupsPerDraw.push([...currentBoundGroups]);
      },
    } as unknown as GPURenderPassEncoder;
  };

  return {
    backend: { device, buffers, format: 'bgra8unorm' } as unknown as WebGPUBackend,
    encoder,
    makeRenderPass,
    liveBackings,
    readbacks,
    buffersByLabel,
    shaderSourcesByLabel,
    writeCountsByLabel,
    boundGroupsPerDraw,
    get computeDispatches() {
      return computeDispatches;
    },
    get clearBufferCalls() {
      return clearBufferCalls;
    },
  };
}

function makeCubePackage(translucent: boolean, pieceCount = 8, seed = 101) {
  const pos = new Float32Array(new ArrayBuffer(8 * 3 * 4));
  pos.set([-1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1, -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1]);
  const idx = new Uint32Array(new ArrayBuffer(36 * 4));
  idx.set([
    0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6,
    5,
  ]);
  return fractureTriangleMesh({
    positions: pos,
    indices: idx,
    translucent,
    options: readFeatureFractureOptions({ pieceCount, seed }),
  });
}

function makeDummyFrameView(): FrameView {
  return {
    relativeViewProjection: Matrix4.IDENTITY,
    positionWC: new Cartesian3(6378137, 0, 0),
    viewRevision: 1,
    projectionRevision: 1,
  } as unknown as FrameView;
}

test('FeatureFractureRuntime lazily allocates GPU pool, enforces settle(false) rollback, versioned auto-sleep 0-dispatch, and zero-leak destroy', async () => {
  const mock = createMockFractureBackend();
  const runtime = new FeatureFractureRuntime(mock.backend);

  // Zero GPU allocation before first fracture.
  assert.equal(mock.liveBackings.size, 0);
  assert.equal(runtime.hasActiveFractures, false);
  assert.equal(runtime.encodePhysics(mock.encoder, 1000), false);
  assert.equal(mock.computeDispatches, 0);

  // Mount opaque + glass fractures.
  const opaquePkg = makeCubePackage(false, 8, 11);
  const glassPkg = makeCubePackage(true, 10, 22);
  const r1 = runtime.mountFracture({
    modelId: 1,
    hitKind: 'mztt',
    hiddenTarget: { kind: 'feature', modelId: 1, featureId: 100 },
    featureId: 100,
    fractureLevel: 1,
    translucent: false,
    exteriorColor: [0.8, 0.8, 0.8, 1],
    interiorColor: [0.4, 0.4, 0.4, 1],
    worldMatrix: Matrix4.IDENTITY,
    upLocal: [0, 0, 1],
    groundLevelLocal: -5,
    gravity: 9.81,
    pkg: opaquePkg,
  });
  const r2 = runtime.mountFracture({
    modelId: 1,
    hitKind: 'mztt',
    hiddenTarget: { kind: 'feature', modelId: 1, featureId: 200 },
    featureId: 200,
    fractureLevel: 1,
    translucent: true,
    exteriorColor: [0.5, 0.75, 0.9, 0.4],
    interiorColor: [0.8, 0.9, 0.95, 0.7],
    worldMatrix: Matrix4.IDENTITY,
    upLocal: [0, 0, 1],
    groundLevelLocal: -5,
    gravity: 9.81,
    pkg: glassPkg,
  });
  assert.equal(r1.fractureId, 1);
  assert.equal(r2.fractureId, 2);
  assert.ok(mock.liveBackings.size > 0);
  assert.equal(runtime.hasOpaquePieces, true);
  assert.equal(runtime.hasGlassPieces, true);

  // Verify glass & opaque encode explicit bind groups (0,1,2,3 for glass).
  runtime.prepareFrame(makeDummyFrameView(), 1, undefined);
  runtime.encodeOpaque(mock.makeRenderPass(), 'bgra8unorm', undefined);
  runtime.encodeGlass(mock.makeRenderPass(), 'bgra8unorm', {} as GPUBindGroup);
  assert.deepEqual(mock.boundGroupsPerDraw[0], [0]);
  assert.deepEqual(mock.boundGroupsPerDraw[1], [0, 1, 2, 3]);

  // Cancelled frame: settle(false) must roll back tick/dispatchCount and never invoke mapAsync.
  assert.equal(runtime.encodePhysics(mock.encoder, 1000), true);
  runtime.settle(false);
  assert.equal(runtime.inspect().simulationTick, 0);
  assert.equal(runtime.inspect().dispatchCount, 0);
  assert.equal(mock.readbacks[0]!.mapCalls, 0);

  // Submitted frame 1: advances tick & launches readback slot 0.
  const wakeBefore = runtime.inspect().wakeRevision;
  assert.equal(runtime.encodePhysics(mock.encoder, 1016), true);
  runtime.settle(true);
  assert.equal(runtime.inspect().simulationTick, 1);
  assert.equal(runtime.inspect().dispatchCount, 1);
  assert.equal(mock.readbacks[0]!.mapCalls, 1);

  // Simulate stale out-of-order readback: mount a new fracture (bumps wakeRevision) before resolving slot 0 with activeCount=0.
  runtime.mountFracture({
    modelId: 2,
    hitKind: 'gltf',
    hiddenTarget: { kind: 'primitive', modelId: 2, sourcePrimitive: 0 },
    sourcePrimitive: 0,
    fractureLevel: 1,
    translucent: false,
    exteriorColor: [0.9, 0.3, 0.2, 1],
    interiorColor: [0.5, 0.2, 0.15, 1],
    worldMatrix: Matrix4.IDENTITY,
    upLocal: [0, 0, 1],
    groundLevelLocal: -3,
    gravity: 9.81,
    pkg: makeCubePackage(false, 4, 33),
  });
  assert.ok(runtime.inspect().wakeRevision > wakeBefore);
  mock.readbacks[0]!.data[0] = 0; // stale 0 activeCount
  mock.readbacks[0]!.resolveNext!();
  await Promise.resolve();
  assert.equal(
    runtime.inspect().sleepState,
    'active',
    'stale zero readback must not put newly woken fracture to sleep'
  );

  // Two consecutive matching-wakeRevision zero readbacks transition active -> sleepPending -> sleeping (0 dispatch).
  assert.equal(runtime.encodePhysics(mock.encoder, 1040), true);
  runtime.settle(true);
  const slotA = mock.readbacks.find((r) => r.resolveNext !== undefined)!;
  slotA.data[0] = 0;
  slotA.resolveNext!();
  slotA.resolveNext = undefined;
  await Promise.resolve();
  assert.equal(runtime.inspect().sleepState, 'sleepPending');

  assert.equal(runtime.encodePhysics(mock.encoder, 1065), true);
  runtime.settle(true);
  const slotB = mock.readbacks.find((r) => r.resolveNext !== undefined)!;
  slotB.data[0] = 0;
  slotB.resolveNext!();
  slotB.resolveNext = undefined;
  await Promise.resolve();
  assert.equal(runtime.inspect().sleepState, 'sleeping');

  const dispatchesWhenSleeping = mock.computeDispatches;
  assert.equal(runtime.encodePhysics(mock.encoder, 1100), false);
  runtime.settle(true);
  assert.equal(
    mock.computeDispatches,
    dispatchesWhenSleeping,
    'sleeping fracture runtime must run 0 compute dispatches'
  );

  // Clear model 1 returns its 2 hidden parent targets while preserving model 2's shards.
  const restored = runtime.clear(1);
  assert.equal(restored.length, 2);
  assert.equal(runtime.inspect().activeFractures, 1);

  // Clear all resets pool and immediately releases dedicated GPU backings.
  const restored2 = runtime.clear();
  assert.equal(restored2.length, 1);
  assert.equal(runtime.inspect().sleepState, 'idle');
  assert.equal(runtime.inspect().totalPieces, 0);
  assert.equal(mock.liveBackings.size, 0, 'clear() to 0 pieces must release dedicated GPU pool');

  runtime.destroy();
  assert.equal(mock.liveBackings.size, 0, 'destroy() must release every managed GPU backing');
});

test('FeatureFractureRuntime secondary fracture zeroes retired indices, avoids parent-slot collision/old-group kill, and releases pool on clear (Bug 2)', async () => {
  const mock = createMockFractureBackend();
  const runtime = new FeatureFractureRuntime(mock.backend);

  const pkg1 = makeCubePackage(false, 4, 101);
  const g1 = runtime.mountFracture({
    modelId: 1,
    hitKind: 'mztt',
    hiddenTarget: { kind: 'feature', modelId: 1, featureId: 10 },
    featureId: 10,
    fractureLevel: 1,
    translucent: false,
    exteriorColor: [0.8, 0.8, 0.8, 1],
    interiorColor: [0.4, 0.4, 0.4, 1],
    worldMatrix: Matrix4.IDENTITY,
    upLocal: [0, 0, 1],
    groundLevelLocal: -5,
    gravity: 9.81,
    pkg: pkg1,
  });
  const src0 = runtime.getPieceSecondarySource(0);
  assert.ok(src0 !== undefined, 'slot 0 should be live before secondary fracture');
  const piece0IdxCount = src0.localIndices.length;
  assert.ok(piece0IdxCount > 0 && piece0IdxCount % 3 === 0);

  // Confirm slot 0 index span in opaqueIndex currently contains non-zero triangle indices.
  const opaqueIdxU32 = new Uint32Array(mock.buffersByLabel.get('fracture opaque index pool')!.raw);
  let nonZeroBefore = 0;
  for (let i = 0; i < piece0IdxCount; i++) {
    if (opaqueIdxU32[i]! !== 0) {
      nonZeroBefore++;
    }
  }
  assert.ok(nonZeroBefore > 0, 'slot 0 must have live non-zero GPU indices before retirement');

  // Queue a pending pose read on slot 0 so we verify retirement cleanly rejects it.
  const pendingPose = runtime.readPieceGpuPose(0);

  // Secondary fracture of slot 0 (belongs to modelId 2 so clearing model 1 later tests old-group detachment).
  const pkg2 = makeCubePackage(false, 3, 202);
  const g2 = runtime.mountFracture({
    modelId: 2,
    hitKind: 'fracture',
    fractureLevel: 2,
    parentPieceGlobalIndex: 0,
    translucent: false,
    exteriorColor: [0.8, 0.8, 0.8, 1],
    interiorColor: [0.4, 0.4, 0.4, 1],
    worldMatrix: Matrix4.IDENTITY,
    upLocal: [0, 0, 1],
    groundLevelLocal: -5,
    gravity: 9.81,
    pkg: pkg2,
  });

  // Pending pose read on retired slot 0 must reject instead of hanging.
  await assert.rejects(pendingPose, /retired/i);

  // Parent slot 0 must NOT be handed to g2's children during the same mount, and its old GPU indices must be zeroed.
  assert.equal(runtime.getPieceSecondarySource(0), undefined, 'slot 0 must be retired and unoccupied by g2');
  for (let i = 0; i < piece0IdxCount; i++) {
    assert.equal(
      opaqueIdxU32[i],
      0,
      `retired slot 0 GPU index[${i}] must be zeroed to degenerate [0,0,0] so old geometry cannot resurrect`
    );
  }
  assert.equal(runtime.inspect().totalPieces, g1.pieceCount - 1 + g2.pieceCount);

  // Mount a 3rd group on modelId 2 which WILL safely reuse freed slot 0.
  const pkg3 = makeCubePackage(false, 2, 303);
  const g3 = runtime.mountFracture({
    modelId: 2,
    hitKind: 'gltf',
    fractureLevel: 1,
    translucent: false,
    exteriorColor: [0.9, 0.7, 0.6, 1],
    interiorColor: [0.5, 0.3, 0.2, 1],
    worldMatrix: Matrix4.IDENTITY,
    upLocal: [0, 0, 1],
    groundLevelLocal: -5,
    gravity: 9.81,
    pkg: pkg3,
  });
  const reusedSlot0 = runtime.getPieceSecondarySource(0);
  assert.ok(reusedSlot0 !== undefined, 'subsequent mount should reuse freed slot 0');
  assert.equal(reusedSlot0.fractureId, g3.fractureId);

  // Clearing old modelId 1 must NOT kill g3's shard currently occupying reused slot 0.
  const restored = runtime.clear(1);
  assert.equal(restored.length, 1);
  const stillAliveSlot0 = runtime.getPieceSecondarySource(0);
  assert.ok(stillAliveSlot0 !== undefined, 'retiring old group 1 must never kill new shard reusing slot 0');
  assert.equal(stillAliveSlot0.fractureId, g3.fractureId);
  assert.equal(runtime.inspect().totalPieces, g2.pieceCount + g3.pieceCount);

  // Clearing all pieces releases GPU pool immediately and allows clean re-mounting later.
  runtime.clear();
  assert.equal(mock.liveBackings.size, 0, 'clear() must release all GPU pool backings');
  const remountPkg = makeCubePackage(false, 4, 404);
  const remount = runtime.mountFracture({
    modelId: 3,
    hitKind: 'gltf',
    fractureLevel: 1,
    translucent: false,
    exteriorColor: [1, 1, 1, 1],
    interiorColor: [0.5, 0.5, 0.5, 1],
    worldMatrix: Matrix4.IDENTITY,
    upLocal: [0, 0, 1],
    groundLevelLocal: -5,
    gravity: 9.81,
    pkg: remountPkg,
  });
  assert.equal(remount.pieceCount, remountPkg.pieceCount);
  assert.ok(mock.liveBackings.size > 0);
  runtime.destroy();
  assert.equal(mock.liveBackings.size, 0);
});

test('FeatureFractureRuntime encodes multi-substep physics in a single simParams upload and single compute dispatch (Bug 3)', () => {
  const mock = createMockFractureBackend();
  const runtime = new FeatureFractureRuntime(mock.backend);
  runtime.mountFracture({
    modelId: 1,
    hitKind: 'gltf',
    fractureLevel: 1,
    translucent: false,
    exteriorColor: [0.8, 0.8, 0.8, 1],
    interiorColor: [0.4, 0.4, 0.4, 1],
    worldMatrix: Matrix4.IDENTITY,
    upLocal: [0, 0, 1],
    groundLevelLocal: -5,
    gravity: 9.81,
    pkg: makeCubePackage(false, 4, 505),
  });

  // Frame 1 at t=1000ms -> 1 substep (tick 0 -> 1).
  assert.equal(runtime.encodePhysics(mock.encoder, 1000), true);
  runtime.settle(true);
  assert.equal(runtime.inspect().simulationTick, 1);

  // Frame 2 at t=1052ms (dt=52ms -> 3 fixed 1/60s substeps).
  const simWritesBefore = mock.writeCountsByLabel.get('fracture sim params') ?? 0;
  const dispatchesBefore = mock.computeDispatches;
  assert.equal(runtime.encodePhysics(mock.encoder, 1052), true);
  const simWritesDelta = (mock.writeCountsByLabel.get('fracture sim params') ?? 0) - simWritesBefore;
  const dispatchesDelta = mock.computeDispatches - dispatchesBefore;
  assert.equal(simWritesDelta, 1, 'multi-substep frame must write simParams exactly once before submit');
  assert.equal(dispatchesDelta, 1, 'multi-substep frame must run inside a single compute dispatch');

  const simParamsU32 = new Uint32Array(mock.buffersByLabel.get('fracture sim params')!.raw);
  const packedSubSteps = (simParamsU32[11]! >>> 8) & 0xff;
  assert.equal(packedSubSteps, 3, 'simParams.frameInfo.w bits 8..15 must pack subSteps=3');

  runtime.settle(true);
  assert.equal(runtime.inspect().simulationTick, 4, 'simulationTick must advance by all 3 substeps');
  assert.equal(runtime.inspect().dispatchCount, 2);

  // Verify WGSL physics shader implements the single-dispatch substep loop.
  const physWgsl = mock.shaderSourcesByLabel.get('fracture physics shader') ?? '';
  assert.ok(
    physWgsl.includes('for (var stepIdx = 0u; stepIdx < subSteps;'),
    'physics shader must loop subSteps'
  );
  runtime.destroy();
});

test('FeatureFractureRuntime aligns TAA history/jitter/HighLow encoding and ModelCollection encodes Nanite pick before fracture shards (Bug 4)', () => {
  const mock = createMockFractureBackend();
  const runtime = new FeatureFractureRuntime(mock.backend);
  runtime.mountFracture({
    modelId: 1,
    hitKind: 'gltf',
    fractureLevel: 1,
    translucent: false,
    exteriorColor: [0.8, 0.8, 0.8, 1],
    interiorColor: [0.4, 0.4, 0.4, 1],
    worldMatrix: Matrix4.fromTranslation(new Cartesian3(6378137.25, -1234567.75, 4321098.5)),
    upLocal: [0, 0, 1],
    groundLevelLocal: -5,
    gravity: 9.81,
    pkg: makeCubePackage(false, 4, 606),
  });

  // Verify group anchor High/Low matches encodePositionHighLow (IEEE-754 48-bit Math.fround split).
  const expectedAnchorHigh = [0, 0, 0, 0];
  const expectedAnchorLow = [0, 0, 0, 0];
  encodePositionHighLow(6378137.25, -1234567.75, 4321098.5, expectedAnchorHigh, expectedAnchorLow);
  const groupF32 = new Float32Array(mock.buffersByLabel.get('fracture group frames')!.raw);
  assert.equal(groupF32[16], expectedAnchorHigh[0]);
  assert.equal(groupF32[17], expectedAnchorHigh[1]);
  assert.equal(groupF32[18], expectedAnchorHigh[2]);
  assert.equal(groupF32[20], expectedAnchorLow[0]);
  assert.equal(groupF32[21], expectedAnchorLow[1]);
  assert.equal(groupF32[22], expectedAnchorLow[2]);

  const prevVP = Matrix4.fromUniformScale(2.5);
  const mockTemporal = {
    history: {
      valid: true,
      previousRelativeViewProjection: prevVP,
      previousCameraHigh: new Float64Array([6356992, -1245184, 4325376, 0]),
      previousCameraLow: new Float64Array([123.5, -45.25, 67.75, 0]),
    },
    jitter: {
      uv: new Float64Array([0.125, -0.25]),
    },
  } as unknown as TemporalGeometry;

  const view = {
    relativeViewProjection: Matrix4.IDENTITY,
    positionWC: new Cartesian3(6378137.25, -1234567.75, 4321098.5),
    viewRevision: 1,
    projectionRevision: 1,
  } as unknown as FrameView;

  runtime.prepareFrame(view, 1.5, mockTemporal);
  runtime.encodePhysics(mock.encoder, 1000);

  const frameF32 = new Float32Array(mock.buffersByLabel.get('fracture frame uniforms')!.raw);
  assert.equal(frameF32[16], expectedAnchorHigh[0]);
  assert.equal(frameF32[20], expectedAnchorLow[0]);
  assert.equal(frameF32[24], 2.5, 'prevRelativeVP must come from TemporalHistory');
  assert.equal(frameF32[40], 6356992);
  assert.equal(frameF32[44], 123.5);
  assert.equal(frameF32[48], 0.125, 'jitter U must come from TemporalGeometry.jitter.uv');
  assert.equal(frameF32[49], -0.25, 'jitter V must come from TemporalGeometry.jitter.uv');
  assert.equal(frameF32[50], 1.5);
  assert.equal(frameF32[51], 1, 'temporal validity must mirror TemporalHistory.valid');

  // Invalidating TemporalHistory immediately invalidates fracture TAA reprojection.
  (mockTemporal.history as { valid: boolean }).valid = false;
  runtime.prepareFrame(view, 1.5, mockTemporal);
  runtime.encodePhysics(mock.encoder, 1016);
  assert.equal(frameF32[51], 0);
  assert.equal(frameF32[24], 1, 'when TemporalHistory is invalid, prevVP falls back to current VP');

  // Verify WGSL temporal fragment shader uses prevUv - (currUv - jitter) and surface=(position.z, prevDepth|-1).
  const surfaceWgsl = mock.shaderSourcesByLabel.get('fracture surface shader') ?? '';
  assert.ok(surfaceWgsl.includes(') - fracFrame.options.xy;'), 'currUv must subtract TAA jitter UV');
  assert.ok(
    surfaceWgsl.includes('clamp(prevUv - currUv, vec2f(-2.0), vec2f(2.0))'),
    'motion sign must match temporalResolve convention (prevUv - currUv)'
  );
  assert.ok(surfaceWgsl.includes('let rawDepth = inData.position.z;'));
  assert.ok(surfaceWgsl.includes('frag.surface.y = select(-1.0, prevDepth, valid);'));

  // Verify ModelCollection.encodePick runs fullscreen Nanite VisBuffer pick BEFORE depth-tested fracture shards.
  const pickOrder: string[] = [];
  const fakeCollection = {
    _commands: [],
    _oitDraws: [],
    _instances: new Map(),
    _unifiedActive: true,
    _unified: {
      hasMountedTiles: true,
      encodePick() {
        pickOrder.push('nanite');
      },
    },
    _fractureRuntime: {
      hasActiveFractures: true,
      encodePick() {
        pickOrder.push('fracture');
      },
    },
  };
  ModelCollection.prototype.encodePick.call(fakeCollection, {} as PickDraws);
  assert.deepEqual(
    pickOrder,
    ['nanite', 'fracture'],
    'Nanite fullscreen pick must run before depth-tested fracture shards'
  );

  runtime.destroy();
});

test('FeatureFractureRuntime GPU Compute v2 runs 240Hz real-time adaptive steps, packs env fields/static boxes, drains 528B impacts, and switches backends cleanly', async () => {
  const mock = createMockFractureBackend();
  const runtime = new FeatureFractureRuntime(mock.backend);
  const receivedImpacts: RbImpactOut[] = [];
  runtime.setImpactListener((list) => {
    receivedImpacts.push(...list);
  });

  // Register a persistent vortex field BEFORE first mount (must flush automatically once worldFrame initializes).
  assert.equal(
    runtime.upsertPhysicsField(
      readPhysicsFieldDesc({
        id: 7,
        kind: 'vortex',
        center: [0, 0, 10],
        centerSpace: 'anchorRelative',
        radius: 150,
        height: 460,
        strength: 54,
        upwardLift: 32,
        inwardPull: 24,
        turbulence: 6,
      })
    ),
    true
  );

  runtime.mountFracture({
    modelId: 1,
    hitKind: 'mztt',
    fractureLevel: 1,
    translucent: true,
    material: 'glass',
    exteriorColor: [0.5, 0.75, 0.9, 0.4],
    interiorColor: [0.8, 0.9, 0.95, 0.7],
    worldMatrix: Matrix4.IDENTITY,
    upLocal: [0, 0, 1],
    groundLevelLocal: -5,
    gravity: 19.62,
    pkg: makeCubePackage(true, 6, 707),
  });

  runtime.setGpuStaticBoxes([
    {
      modelId: 1,
      min: [-10, -10, -5],
      max: [10, 10, 80],
      restitution: 0.22,
      friction: 0.7,
    },
  ]);

  const snap0 = runtime.inspect();
  assert.equal(snap0.physicsBackend, 'gpu-compute');
  assert.equal(snap0.activeFields, 1);
  assert.equal(snap0.staticProxyCount, 1);

  // Frame 1 at t=1000ms (initial 1/60s tick) uploads envData (vortex field + 1 static core box).
  assert.equal(runtime.encodePhysics(mock.encoder, 1000), true);
  runtime.settle(true);
  const envF32 = new Float32Array(mock.buffersByLabel.get('fracture physics env data')!.raw);
  assert.equal(envF32[0], 2, 'field[0].kind must encode vortex=2');
  assert.equal(envF32[6], 5, 'anchorRelative z=10 + groundOffset=-5 must resolve to ENU z=5');
  assert.equal(envF32[7], 150, 'field[0].radius must pack 150m');
  assert.equal(envF32[11], 460, 'field[0].height must pack 460m ceiling');
  assert.equal(envF32[256], -10, 'staticBoxes[0].min.x must be at float offset 256 (byte 1024)');
  assert.equal(envF32[262], 80, 'staticBoxes[0].max.z must pack 80m');

  // High-refresh 240Hz frames (4.167ms each): every frame dispatches 1 substep with exact 4.167ms dt,
  // maintaining 1.00x real-time velocity and advancing simulationTick smoothly across 24 frames (0.1s -> +6 ticks).
  const simParamsF32 = new Float32Array(mock.buffersByLabel.get('fracture sim params')!.raw);
  const simParamsU32 = new Uint32Array(mock.buffersByLabel.get('fracture sim params')!.raw);
  const tickBefore240 = runtime.inspect().simulationTick;
  let nowMs = 1000;
  for (let f = 0; f < 24; f++) {
    nowMs += 1000 / 240;
    assert.equal(runtime.encodePhysics(mock.encoder, nowMs), true);
    assert.ok(
      Math.abs(simParamsF32[0]! - 1 / 240) < 1e-4,
      `240Hz frame must step exact 1/240s dt, got ${simParamsF32[0]}`
    );
    assert.equal((simParamsU32[11]! >>> 8) & 0xff, 1, '240Hz frame must use 1 substep');
    assert.equal(simParamsU32[11]! & 4, 4, 'subsequent frames must enable spatial hash grid collision flag');
    assert.equal(simParamsU32[20], 1, 'countsCfg.fieldCount must equal 1');
    assert.equal(simParamsU32[21], 1, 'countsCfg.staticBoxCount must equal 1');
    runtime.settle(true);
  }
  const deltaTicks = runtime.inspect().simulationTick - tickBefore240;
  assert.equal(
    deltaTicks,
    6,
    '24 frames at 240Hz (0.1s) must advance 6 standard 60Hz ticks (1.00x real-time)'
  );

  // Populate 1 synthetic static ground impact in the 528B readback slot and verify listener drains it,
  // while active vortex field prevents sleeping even when activeCount=0.
  const rbSlot = mock.readbacks.find((r) => r.resolveNext !== undefined)!;
  const view = new DataView(rbSlot.data.buffer);
  view.setUint32(0, 0, true); // activeCount = 0
  view.setUint32(12, 1, true); // impactCount = 1
  view.setUint32(16, 2, true); // slotA = 2
  view.setUint32(20, RB_STATIC_SLOT, true); // slotB = static
  view.setFloat32(24, 18.5, true); // impulse
  view.setFloat32(28, 12.25, true); // closingSpeed
  view.setFloat32(32, 3.5, true); // point.x
  view.setFloat32(36, -2.0, true); // point.y
  view.setFloat32(40, -5.0, true); // point.z
  view.setUint32(44, RB_IMPACT_B_IS_STATIC | RB_IMPACT_HAS_VALID_POINT, true);
  rbSlot.resolveNext!();
  rbSlot.resolveNext = undefined;
  await Promise.resolve();

  assert.equal(receivedImpacts.length, 1, '528B GPU readback must forward high-energy impacts to listener');
  assert.equal(receivedImpacts[0]!.slotA, 2);
  assert.equal(receivedImpacts[0]!.slotB, RB_STATIC_SLOT);
  assert.ok(Math.abs(receivedImpacts[0]!.impulse - 18.5) < 1e-4);
  assert.equal(runtime.inspect().rigidBodyImpacts, 1);
  assert.equal(
    runtime.inspect().sleepState,
    'active',
    'active GPU vortex field must prevent sleeping even on zero activeCount readback'
  );

  // Switch backend preference cleanly and verify full resource release.
  runtime.setPhysicsBackend('wasm-rapier');
  assert.equal(runtime.physicsMode, 'wasm-rapier');
  runtime.setPhysicsBackend('gpu');
  assert.equal(runtime.physicsMode, 'gpu');

  runtime.destroy();
  assert.equal(mock.liveBackings.size, 0);
});

test('FeatureFractureRuntime GPU C1/C2/C3 occlusion cull compacts indices and routes opaque/glass to drawIndexedIndirect', () => {
  const mock = createMockFractureBackend();
  const runtime = new FeatureFractureRuntime(mock.backend);
  const opaquePkg = makeCubePackage(false, 4, 33);
  const glassPkg = makeCubePackage(true, 4, 44);

  runtime.mountFracture({
    modelId: 1,
    hitKind: 'gltf',
    translucent: false,
    exteriorColor: [0.8, 0.8, 0.8, 1],
    interiorColor: [0.5, 0.5, 0.5, 1],
    worldMatrix: Matrix4.IDENTITY,
    upLocal: [0, 0, 1],
    groundLevelLocal: -5,
    gravity: 9.81,
    pkg: opaquePkg,
  });
  runtime.mountFracture({
    modelId: 1,
    hitKind: 'gltf',
    translucent: true,
    exteriorColor: [0.7, 0.85, 1.0, 0.4],
    interiorColor: [0.9, 0.95, 1.0, 0.6],
    worldMatrix: Matrix4.IDENTITY,
    upLocal: [0, 0, 1],
    groundLevelLocal: -5,
    gravity: 9.81,
    pkg: glassPkg,
  });

  const posHigh: [number, number, number] = [0, 0, 10];
  const posLow: [number, number, number] = [0, 0, 0];
  encodePositionHighLow(0, 0, 10, posHigh, posLow);
  const frameView = {
    relativeViewProjection: Matrix4.IDENTITY,
    positionWC: new Cartesian3(0, 0, 10),
    positionHigh: posHigh,
    positionLow: posLow,
  } as unknown as FrameView;
  const depth = {
    width: 1280,
    height: 720,
  } as unknown as import('../../../src/render/pipeline/contracts/SceneDepth.js').SceneDepthSnapshot;
  const fakeHzbView = { label: 'sharedHzb' } as unknown as GPUTextureView;

  runtime.prepareFrame(frameView, 1, undefined);
  const dispatchesBefore = mock.computeDispatches;
  const hasPost = runtime.encodeOcclusionMain(mock.encoder, frameView, depth, {
    historyHzbView: fakeHzbView,
    historyValid: true,
    prevRelativeViewProjection: Matrix4.IDENTITY,
    prevCameraWC: new Cartesian3(0, 0, 10),
  });
  assert.equal(hasPost, true, 'valid History HZB must request Post pass recovery');
  runtime.encodeOcclusionPost(mock.encoder, frameView, depth, fakeHzbView);
  runtime.encodeOcclusionGlass(mock.encoder, frameView, depth, fakeHzbView);
  assert.equal(
    mock.computeDispatches - dispatchesBefore,
    3,
    'C1 Main + C2 Post + C3 Glass must emit 3 cull dispatches'
  );

  const indirectOffsets: number[] = [];
  const makeIndirectPass = () =>
    ({
      setPipeline() {},
      setBindGroup() {},
      setVertexBuffer() {},
      setIndexBuffer() {},
      drawIndexed() {
        throw new Error('Expected drawIndexedIndirect after GPU cull');
      },
      drawIndexedIndirect(_buf: GPUBuffer, offset: number) {
        indirectOffsets.push(offset);
      },
    }) as unknown as GPURenderPassEncoder;

  runtime.encodeOpaque(makeIndirectPass(), 'bgra8unorm', undefined, 'main');
  runtime.encodeOpaque(makeIndirectPass(), 'bgra8unorm', undefined, 'post');
  runtime.encodeGlass(makeIndirectPass(), 'bgra8unorm', {} as GPUBindGroup);
  assert.deepEqual(indirectOffsets, [0, 20, 40], 'Main/Post/Glass indirect draw offsets must be 0, 20, 40 bytes');

  runtime.destroy();
  assert.equal(mock.liveBackings.size, 0);
});
