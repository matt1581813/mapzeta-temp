import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DestructionMaterialStore,
  GPU_DESTRUCTION_MATERIAL_TABLE_BYTES,
} from '../../../src/shared/destruction/DestructionMaterialProtocol.js';
import {
  GpuShatterPass,
  MASS_DESTRUCTION_UNIFORM_BYTES,
  type GpuShatterSimFrame,
} from '../../../src/render/features/fracture/GpuShatterPass.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';

if (typeof globalThis.GPUBufferUsage === 'undefined') {
  (globalThis as unknown as { GPUBufferUsage: Record<string, number> }).GPUBufferUsage = {
    MAP_READ: 0x0001,
    MAP_WRITE: 0x0002,
    COPY_SRC: 0x0004,
    COPY_DST: 0x0008,
    INDEX: 0x0010,
    VERTEX: 0x0020,
    UNIFORM: 0x0040,
    STORAGE: 0x0080,
    INDIRECT: 0x0100,
    QUERY_RESOLVE: 0x0200,
  };
}

interface MockBuffer {
  readonly label: string;
  readonly size: number;
  readonly raw: ArrayBuffer;
  mapAsync(): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
}

function createMockShatterBackend() {
  const liveBackings = new Set<object>();
  const buffersByLabel = new Map<string, MockBuffer>();
  const bindGroupEntriesByLayout = new Map<string, readonly { binding: number }[]>();
  const dispatches: { pipeline: string; x: number }[] = [];
  const clears: { label: string; offset: number; size: number | undefined }[] = [];
  let readbackResolve: (() => void) | undefined;

  const createBuf = (label: string, size: number): MockBuffer => {
    const raw = new ArrayBuffer(Math.max(16, size));
    const buf: MockBuffer = {
      label,
      size,
      raw,
      mapAsync() {
        return new Promise<void>((resolve) => {
          readbackResolve = resolve;
        });
      },
      getMappedRange(offset = 0, byteLength?: number) {
        return raw.slice(offset, byteLength === undefined ? undefined : offset + byteLength);
      },
      unmap() {},
    };
    buffersByLabel.set(label, buf);
    return buf;
  };

  const device = {
    queue: {
      writeBuffer(
        buffer: MockBuffer,
        bufferOffset: number,
        data: BufferSource,
        dataOffset = 0,
        size?: number
      ) {
        if (ArrayBuffer.isView(data)) {
          const elemBytes = 'BYTES_PER_ELEMENT' in data ? (data as Uint8Array).BYTES_PER_ELEMENT : 1;
          const byteStart = data.byteOffset + dataOffset * elemBytes;
          const byteLen = size !== undefined ? size * elemBytes : data.byteLength - dataOffset * elemBytes;
          new Uint8Array(buffer.raw, bufferOffset, byteLen).set(
            new Uint8Array(data.buffer, byteStart, byteLen)
          );
        } else {
          const byteLen = size ?? data.byteLength - dataOffset;
          new Uint8Array(buffer.raw, bufferOffset, byteLen).set(new Uint8Array(data, dataOffset, byteLen));
        }
      },
    },
    createBindGroupLayout(desc: { label?: string; entries: readonly { binding: number }[] }) {
      bindGroupEntriesByLayout.set(desc.label ?? 'bgl', desc.entries);
      return { label: desc.label ?? 'bgl' };
    },
    createPipelineLayout(desc: unknown) {
      return { desc };
    },
    createShaderModule(desc: { label?: string; code: string }) {
      return { label: desc.label ?? 'sm', code: desc.code };
    },
    createComputePipeline(desc: { label?: string }) {
      return { label: desc.label ?? 'cp' };
    },
    createRenderPipeline(desc: { label?: string }) {
      return { label: desc.label ?? 'rp' };
    },
    createBindGroup(desc: { label?: string; layout: { label?: string }; entries: readonly { binding: number }[] }) {
      return { label: desc.label ?? desc.layout.label ?? 'bg', entries: desc.entries };
    },
  };

  const manager = {
    tryCreateBacking(desc: { label: string; size: number; usage: number }) {
      const resource = createBuf(desc.label, desc.size);
      const backing = { label: desc.label, resource: { resource } };
      liveBackings.add(backing);
      return backing;
    },
    releaseBacking(backing: object) {
      liveBackings.delete(backing);
    },
  };

  const makeEncoder = () => {
    let curPipeline = '';
    return {
      clearBuffer(buf: MockBuffer, offset = 0, size?: number) {
        clears.push({ label: buf.label, offset, size });
      },
      copyBufferToBuffer(src: MockBuffer, srcOff: number, dst: MockBuffer, dstOff: number, size: number) {
        new Uint8Array(dst.raw, dstOff, size).set(new Uint8Array(src.raw, srcOff, size));
      },
      beginComputePass() {
        return {
          setBindGroup() {},
          setPipeline(p: { label: string }) {
            curPipeline = p.label;
          },
          dispatchWorkgroups(x: number) {
            dispatches.push({ pipeline: curPipeline, x });
          },
          end() {},
        };
      },
    } as unknown as GPUCommandEncoder;
  };

  return {
    backend: { device, buffers: manager } as unknown as WebGPUBackend,
    liveBackings,
    buffersByLabel,
    bindGroupEntriesByLayout,
    dispatches,
    clears,
    makeEncoder,
    flushReadback() {
      const fn = readbackResolve;
      readbackResolve = undefined;
      fn?.();
    },
  };
}

test('GpuShatterPass allocates 8KB MaterialTable at binding 7, advances airborne shards during parent auto-sleep, and releases cleanly', async () => {
  const mock = createMockShatterBackend();
  const pass = new GpuShatterPass(mock.backend);

  // Uploading MaterialTable before ensureReady caches it and flushes once GPU buffers are initialized.
  const store = new DestructionMaterialStore();
  store.update('glass', { properties: { restitution: 0.77, friction: 0.91 } });
  const packed = store.packGpuTable();
  assert.equal(packed.byteLength, GPU_DESTRUCTION_MATERIAL_TABLE_BYTES);
  pass.uploadMaterialTable(packed);

  const spawnBuf = pass.ensureReady();
  assert.ok(spawnBuf !== undefined);
  assert.equal(pass.hasActiveSession, true);

  // Verify MaterialTable binding 7 exists in compute layout and received the custom glass restitution/friction.
  const computeLayoutEntries = mock.bindGroupEntriesByLayout.get('gpuShatter.computeLayout');
  assert.ok(computeLayoutEntries !== undefined);
  assert.equal(computeLayoutEntries.length, 8);
  assert.equal(computeLayoutEntries[7]!.binding, 7);

  const matBuf = mock.buffersByLabel.get('gpuShatter.materialTable');
  assert.ok(matBuf !== undefined);
  assert.equal(matBuf.size, GPU_DESTRUCTION_MATERIAL_TABLE_BYTES);
  const matFloats = new Float32Array(matBuf.raw);
  assert.ok(Math.abs(matFloats[4]! - 0.77) < 1e-6);
  assert.ok(Math.abs(matFloats[5]! - 0.91) < 1e-6);

  const fakeUniformBuffer = {} as GPUBuffer;
  const activeFrame: GpuShatterSimFrame = {
    programLabel: 'mass-destruction:blast:feature:1',
    uniformBuffer: fakeUniformBuffer,
    uniformByteLength: MASS_DESTRUCTION_UNIFORM_BYTES,
    timeSeconds: 0.25,
    fixedStepSeconds: 1 / 60,
    lastSubSteps: 2,
    didStepThisFrame: true,
    originEcef: [0, 0, 0],
    paused: false,
    sleeping: false,
  };

  // Frame 1: active parent step -> both spawnPipeline and stepPipeline execute with subSteps = 2.
  pass.encodeCompute(mock.makeEncoder(), activeFrame);
  const stepBuf = mock.buffersByLabel.get('gpuShatter.stepParams')!;
  assert.equal(new Uint32Array(stepBuf.raw)[4], 2);
  assert.equal(mock.dispatches.some((d) => d.pipeline === 'gpuShatter.spawnPipeline'), true);
  assert.equal(mock.dispatches.some((d) => d.pipeline === 'gpuShatter.stepPipeline'), true);

  // Frame 2 (Bug #1 regression guard): parent program auto-sleeps (`didStepThisFrame: false`),
  // while shards are still airborne inside the post-spawn grace window.
  mock.dispatches.length = 0;
  const sleepingParentFrame: GpuShatterSimFrame = {
    ...activeFrame,
    didStepThisFrame: false,
    lastSubSteps: 0,
    sleeping: true,
  };
  // Advance wall clock by > 25ms so fallback accumulator emits at least 1 fixed physics step.
  await new Promise((r) => setTimeout(r, 30));
  pass.encodeCompute(mock.makeEncoder(), sleepingParentFrame);
  const fallbackSubSteps = new Uint32Array(stepBuf.raw)[4]!;
  assert.ok(
    fallbackSubSteps >= 1 && fallbackSubSteps <= 4,
    `Expected fallback subSteps in [1,4] while parent sleeps, got ${fallbackSubSteps}`
  );
  // Spawn pipeline is skipped when parent did not step, but stepPipeline still advances airborne shards.
  assert.equal(mock.dispatches.some((d) => d.pipeline === 'gpuShatter.spawnPipeline'), false);
  assert.equal(mock.dispatches.some((d) => d.pipeline === 'gpuShatter.stepPipeline'), true);

  // Paused frame must freeze cleanly (`subSteps === 0`).
  await new Promise((r) => setTimeout(r, 25));
  pass.encodeCompute(mock.makeEncoder(), { ...sleepingParentFrame, paused: true });
  assert.equal(new Uint32Array(stepBuf.raw)[4], 0);

  // Clear + destroy must release every single GPU backing including materialTable & readbacks (0 leaks).
  pass.clear();
  pass.encodeCompute(mock.makeEncoder(), undefined);
  assert.equal(mock.clears.some((c) => c.label === 'gpuShatter.shards'), true);

  pass.destroy();
  assert.equal(mock.liveBackings.size, 0);
});

test('GpuShatterPass enforces P1-6 clear-before-spawn, 0-dispatch idle fast path, and C3 Final HZB visibility cull', () => {
  const mock = createMockShatterBackend();
  const pass = new GpuShatterPass(mock.backend);
  pass.ensureReady();

  const fakeUniformBuffer = {} as GPUBuffer;
  const fakeHzbView = { label: 'finalHzb' } as unknown as GPUTextureView;
  const activeFrame: GpuShatterSimFrame = {
    programLabel: 'mass-destruction:blast:feature:2',
    uniformBuffer: fakeUniformBuffer,
    uniformByteLength: MASS_DESTRUCTION_UNIFORM_BYTES,
    timeSeconds: 0.1,
    fixedStepSeconds: 1 / 60,
    lastSubSteps: 1,
    didStepThisFrame: true,
    originEcef: [0, 0, 0],
    paused: false,
    sleeping: false,
  };

  // P1-6: clear() followed by encodePendingReset() BEFORE same-frame spawn must NOT clear again during encodeCompute.
  pass.clear();
  pass.ensureReady();
  mock.clears.length = 0;
  mock.dispatches.length = 0;
  pass.encodePendingReset(mock.makeEncoder());
  assert.equal(
    mock.clears.some((c) => c.label === 'gpuShatter.spawnQueue' && c.offset === 0 && c.size === 4),
    true,
    'encodePendingReset must clear spawnQueue before NaniteFeatureTransformPass emits same-frame spawns'
  );
  mock.clears.length = 0;
  pass.encodeCompute(mock.makeEncoder(), activeFrame);
  assert.equal(
    mock.clears.some((c) => c.label === 'gpuShatter.spawnQueue'),
    false,
    'encodeCompute must NOT re-clear spawnQueue after encodePendingReset ran in the same frame'
  );
  // C3 visibility cull must dispatch gpuShatter.visibilityPipeline on Final HZB after spawn.
  pass.encodeVisibilityCull(mock.makeEncoder(), fakeHzbView, 1280, 720, true);
  assert.equal(
    mock.dispatches.some((d) => d.pipeline === 'gpuShatter.visibilityPipeline'),
    true,
    'C3 visibility cull must dispatch gpuShatter.visibilityPipeline when shards spawned'
  );
  pass.settle(true);

  // Idle/sleeping frame after grace window expires must skip spawn/step dispatches cleanly (0 compute dispatches).
  (pass as unknown as { _graceFramesAfterSpawn: number; _airborneShards: number })._graceFramesAfterSpawn = 0;
  (pass as unknown as { _graceFramesAfterSpawn: number; _airborneShards: number })._airborneShards = 0;
  mock.dispatches.length = 0;
  pass.encodeCompute(mock.makeEncoder(), {
    ...activeFrame,
    didStepThisFrame: false,
    lastSubSteps: 0,
    sleeping: true,
  });
  assert.equal(mock.dispatches.length, 0, 'idle settled shatter pool must execute 0 compute dispatches');

  pass.destroy();
  assert.equal(mock.liveBackings.size, 0);
});
