import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GpuTimestampCapture } from '../browser/shared/GpuTimestampCapture.js';

// Node has no WebGPU globals;replace only the standardized native enum boundary used by this GPU-port fixture.
Object.assign(globalThis, {
  GPUBufferUsage: Object.freeze({ MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, QUERY_RESOLVE: 512 }),
  GPUMapMode: Object.freeze({ READ: 1 }),
});

interface BufferPort {
  readonly descriptor: GPUBufferDescriptor;
  readonly bytes: ArrayBuffer;
  destroyed: number;
  mapCalls: number;
  unmaps: number;
  mapError?: Error;
}

/**
 * @private Replace only native GPU allocation/resolve/copy/map ports;synthetic clock pairs are exactly one millisecond apart.
 * @returns A device-shaped native boundary,recorded dictionaries and explicit failure injection;the capture algorithm is always the migrated implementation.
 */
function _gpu(supported = true) {
  const queries: { descriptor: GPUQuerySetDescriptor; destroyed: number }[] = [];
  const buffers: BufferPort[] = [];
  const resolves: { first: number; count: number; offset: number }[] = [];
  const copies: { source: BufferPort; destination: BufferPort; destinationOffset: number; size: number }[] =
    [];
  let submits = 0;
  let queueCompletions = 0;
  let failAllocation = 0;
  let allocations = 0;
  const device = {
    features: new Set(supported ? ['timestamp-query'] : []),
    limits: { maxBufferSize: 268435456 },
    /** Native query allocation boundary. */ createQuerySet(descriptor: GPUQuerySetDescriptor) {
      const query = {
        descriptor,
        destroyed: 0,
        /** Native query destruction boundary. */ destroy() {
          query.destroyed++;
        },
      };
      queries.push(query);
      return query;
    },
    /** Native buffers carry bytes and mapping state,not a duplicate profiler. */ createBuffer(
      descriptor: GPUBufferDescriptor
    ) {
      allocations++;
      if (allocations === failAllocation) {
        throw new Error('injected native allocation failure');
      }
      const buffer: BufferPort & {
        destroy(): void;
        mapAsync(): Promise<void>;
        getMappedRange(offset?: number, size?: number): ArrayBuffer;
        unmap(): void;
      } = {
        descriptor,
        bytes: new ArrayBuffer(descriptor.size),
        destroyed: 0,
        mapCalls: 0,
        unmaps: 0,
        /** Native resource cleanup observation. */ destroy() {
          buffer.destroyed++;
        },
        /** External asynchronous map can reject. */ async mapAsync() {
          buffer.mapCalls++;
          if (buffer.mapError !== undefined) {
            throw buffer.mapError;
          }
        },
        /** Native mapped byte range. */ getMappedRange(offset = 0, size = descriptor.size) {
          return buffer.bytes.slice(offset, offset + size);
        },
        /** Native mapping cleanup. */ unmap() {
          buffer.unmaps++;
        },
      };
      buffers.push(buffer);
      return buffer;
    },
    /** Encoder methods model only native memory/query behavior,not source-frame bookkeeping. */ createCommandEncoder() {
      return {
        /** Known independent query data:every pair has exactly1ms duration. */ resolveQuerySet(
          _query: unknown,
          first: number,
          count: number,
          destination: BufferPort,
          offset: number
        ) {
          resolves.push({ first, count, offset });
          const data = new BigUint64Array(destination.bytes, offset, count);
          for (let i = 0; i < count; i++) {
            data[i] = BigInt(first + i + 1) * 1_000_000n;
          }
        },
        /** Native byte copy with real offsets. */ copyBufferToBuffer(
          source: BufferPort,
          sourceOffset: number,
          destination: BufferPort,
          destinationOffset: number,
          size: number
        ) {
          copies.push({ source, destination, destinationOffset, size });
          new Uint8Array(destination.bytes, destinationOffset, size).set(
            new Uint8Array(source.bytes, sourceOffset, size)
          );
        },
        /** Native one-shot command identity. */ finish() {
          return {};
        },
      };
    },
    queue: {
      /** Record native submits without synthesizing frame completion. */ submit() {
        submits++;
      },
      /** Any use violates the capture contract. */ onSubmittedWorkDone() {
        queueCompletions++;
        return Promise.resolve();
      },
    },
  };
  return {
    device: device as unknown as GPUDevice,
    queries,
    buffers,
    resolves,
    copies,
    /** Read native counters at an explicit test boundary. */ counts() {
      return { submits, queueCompletions };
    },
    /** Fail one actual allocation boundary. */ failOnAllocation(index: number) {
      failAllocation = index;
    },
  };
}

/**
 * @private Encode one known synthetic native pass through the actual capture.
 */
function _pass(
  capture: GpuTimestampCapture,
  gpu: ReturnType<typeof _gpu>,
  source: number | null,
  type: 'render' | 'compute' = 'render'
) {
  capture.beginFrame(source);
  const encoder = gpu.device.createCommandEncoder();
  const token = capture.beginPass(type, 'known');
  capture.endPass(encoder, token);
  capture.endFrame();
  return token;
}

test('Disabled and unsupported timestamp capture is explicit and allocates no native resources', async () => {
  for (const [enabled, adapterSupported, deviceSupported, reason] of [
    [false, true, true, 'disabled'],
    [true, false, false, 'adapter-feature-unavailable'],
    [true, true, false, 'device-feature-unavailable'],
  ] as const) {
    const gpu = _gpu(deviceSupported);
    const capture = new GpuTimestampCapture(gpu.device, { enabled, adapterSupported });
    capture.beginCapture({ maximumPassesPerFrame: 2, maximumCaptureFrames: 2 });
    _pass(capture, gpu, 3, 'compute');
    const result = await capture.endCapture();
    assert.equal(result.supported, false);
    assert.equal(result.reason, reason);
    assert.deepEqual(result.frames, []);
    assert.deepEqual(result.unavailableFields, ['gpu.timestampQuery']);
    assert.equal(gpu.queries.length, 0);
    assert.equal(gpu.buffers.length, 0);
    assert.deepEqual(gpu.counts(), { submits: 0, queueCompletions: 0 });
    capture.destroy();
  }
});

test('Render and compute use fixed native timestamp writes and packed16-byte pairs with one boundary map', async () => {
  const gpu = _gpu();
  const capture = new GpuTimestampCapture(gpu.device, { enabled: true, adapterSupported: true });
  capture.beginCapture({ maximumPassesPerFrame: 4, maximumCaptureFrames: 2 });
  assert.equal(gpu.queries[0]!.descriptor.count, 32);
  capture.beginFrame(42);
  const encoder = gpu.device.createCommandEncoder();
  const render = capture.beginPass('render', 'render-main')!;
  const compute = capture.beginPass('compute', 'compute-main')!;
  assert.equal(render.timestampWrites.beginningOfPassWriteIndex, 0);
  assert.equal(render.timestampWrites.endOfPassWriteIndex, 1);
  assert.equal(compute.timestampWrites.beginningOfPassWriteIndex, 2);
  assert.equal(compute.timestampWrites.endOfPassWriteIndex, 3);
  capture.endPass(encoder, render);
  capture.endPass(encoder, compute);
  capture.endFrame();
  assert.deepEqual(gpu.counts(), { submits: 0, queueCompletions: 0 });
  assert.equal(gpu.buffers[2]!.mapCalls, 0);
  const result = await capture.endCapture();
  assert.equal(result.supported, true);
  assert.equal(result.frames[0]!.sourceFrameNumber, 42);
  assert.deepEqual(result.frames[0]!.passes, [
    { label: 'render-main', type: 'render', durationMilliseconds: 1 },
    { label: 'compute-main', type: 'compute', durationMilliseconds: 1 },
  ]);
  assert.deepEqual(
    gpu.resolves.map((r) => r.offset),
    [0, 0]
  );
  assert.deepEqual(
    gpu.copies.slice(0, 2).map((c) => [c.destinationOffset, c.size]),
    [
      [0, 16],
      [16, 16],
    ]
  );
  assert.equal(result.mapCount, 1);
  assert.equal(result.boundaryCopyCount, 1);
  assert.equal(gpu.buffers[2]!.unmaps, 1);
  assert.ok(gpu.buffers.every((b) => b.destroyed === 1));
  assert.equal(gpu.queries[0]!.destroyed, 1);
  assert.deepEqual(gpu.counts(), { submits: 1, queueCompletions: 0 });
  capture.destroy();
});

test('Bounded capture reports pass/frame overflow and excludes an aborted source before retry', async () => {
  const gpu = _gpu();
  const capture = new GpuTimestampCapture(gpu.device, { enabled: true, adapterSupported: true });
  capture.beginCapture({ maximumPassesPerFrame: 1, maximumCaptureFrames: 3 });
  capture.beginFrame(17);
  const encoder = gpu.device.createCommandEncoder();
  const aborted = capture.beginPass('render', 'aborted');
  capture.endPass(encoder, aborted);
  capture.abortFrame();
  assert.equal(capture.state.indexedSourceCount, 0);
  _pass(capture, gpu, 17);
  capture.beginFrame(18);
  const valid = capture.beginPass('render', 'one');
  assert.equal(capture.beginPass('compute', 'overflow'), undefined);
  capture.endPass(encoder, valid);
  capture.endFrame();
  assert.equal(capture.beginFrame(19), -1);
  const result = await capture.endCapture();
  assert.equal(result.frameCount, 2);
  assert.deepEqual(
    result.frames.map((f) => f.sourceFrameNumber),
    [17, 18]
  );
  assert.deepEqual(
    result.frames.map((f) => f.captureFrameIndex),
    [1, 2]
  );
  assert.equal(result.droppedFrameCount, 1);
  assert.equal(result.droppedPassCount, 1);
  assert.equal(result.frames[1]!.droppedPassCount, 1);
  assert.equal(capture.state.indexedSourceCount, 0);
  capture.destroy();
});

test('Four bounded lanes and tokens are reused past120 frames while null sources stay separate', async () => {
  const gpu = _gpu();
  const capture = new GpuTimestampCapture(gpu.device, { enabled: true, adapterSupported: true });
  capture.beginCapture({ maximumPassesPerFrame: 1, maximumCaptureFrames: 123 });
  const tokens = new Set();
  const writes = new Set();
  for (let frame = 0; frame < 121; frame++) {
    const token = _pass(capture, gpu, frame)!;
    tokens.add(token);
    writes.add(token.timestampWrites);
  }
  assert.equal(tokens.size, 4);
  assert.equal(writes.size, 4);
  assert.equal(capture.state.indexedSourceCount, 121);
  _pass(capture, gpu, null);
  _pass(capture, gpu, null);
  const result = await capture.endCapture();
  assert.equal(result.frameCount, 123);
  assert.deepEqual(
    result.frames.slice(-2).map((f) => f.sourceFrameNumber),
    [null, null]
  );
  assert.equal(result.frames[120]!.sourceFrameNumber, 120);
  assert.equal(result.frames[120]!.passes[0]!.durationMilliseconds, 1);
  assert.equal(result.querySetCount, 8);
  assert.equal(result.frameStrideBytes, 256);
  assert.equal(result.resultBufferBytes, 123 * 256);
  assert.deepEqual(
    gpu.resolves.slice(0, 5).map((r) => r.first),
    [0, 2, 4, 6, 0]
  );
  assert.equal(result.mapCount, 1);
  assert.equal(gpu.counts().queueCompletions, 0);
  capture.destroy();
});

test('Resource bounds preserve256-pass8MiB windows and512-pass4096queries;invalid shape rejects at capture entry', () => {
  const gpu = _gpu();
  const capture = new GpuTimestampCapture(gpu.device, { enabled: true, adapterSupported: true });
  capture.beginCapture({ maximumPassesPerFrame: 256, maximumCaptureFrames: 2048 });
  assert.equal(gpu.queries[0]!.descriptor.count, 2048);
  assert.equal(capture.state.frameStrideBytes, 4096);
  assert.equal(capture.state.scratchBufferBytes, 256);
  assert.equal(capture.state.resultBufferBytes, 8388608);
  assert.equal(capture.state.readbackBufferBytes, 8388608);
  capture.abortCapture();
  capture.beginCapture({ maximumPassesPerFrame: 512, maximumCaptureFrames: 1 });
  assert.equal(gpu.queries.at(-1)!.descriptor.count, 4096);
  assert.equal(capture.state.resultBufferBytes, 8192);
  capture.abortCapture();
  for (const options of [
    { maximumPassesPerFrame: 513 },
    { maximumCaptureFrames: 32769 },
    { maximumCaptureFrames: 0 },
    { maximumPassesPerFrame: 1.5 },
  ]) {
    assert.throws(() => capture.beginCapture(options));
  }
  capture.destroy();
});

test('A256-pass capture records every alternating pass and reports the257th as dropped', async () => {
  const gpu = _gpu();
  const capture = new GpuTimestampCapture(gpu.device, { enabled: true, adapterSupported: true });
  capture.beginCapture({ maximumPassesPerFrame: 256, maximumCaptureFrames: 1 });
  capture.beginFrame(1);
  const encoder = gpu.device.createCommandEncoder();
  for (let pass = 0; pass < 256; pass++) {
    const token = capture.beginPass(pass % 2 === 0 ? 'render' : 'compute', 'known');
    assert.ok(token);
    capture.endPass(encoder, token);
  }
  assert.equal(capture.beginPass('compute', 'overflow'), undefined);
  capture.endFrame();
  const result = await capture.endCapture();
  assert.equal(result.frames[0]!.passCount, 256);
  assert.equal(result.frames[0]!.droppedPassCount, 1);
  assert.equal(result.frames[0]!.passes[255]!.durationMilliseconds, 1);
  assert.equal(result.frameStrideBytes, 4096);
  capture.destroy();
});

test('Boundary map failure and partial native allocation failure clean up every established owner', async () => {
  const gpu = _gpu();
  const capture = new GpuTimestampCapture(gpu.device, { enabled: true, adapterSupported: true });
  capture.beginCapture({ maximumPassesPerFrame: 1, maximumCaptureFrames: 1 });
  _pass(capture, gpu, 9);
  gpu.buffers[2]!.mapError = new Error('injected boundary map failure');
  await assert.rejects(capture.endCapture(), /injected boundary map failure/);
  assert.ok(gpu.buffers.every((b) => b.destroyed === 1));
  assert.equal(gpu.queries[0]!.destroyed, 1);
  assert.equal(capture.state.state, 'idle');
  capture.destroy();
  for (const allocation of [1, 2, 3]) {
    const partial = _gpu();
    const owner = new GpuTimestampCapture(partial.device, { enabled: true, adapterSupported: true });
    partial.failOnAllocation(allocation);
    assert.throws(
      () => owner.beginCapture({ maximumPassesPerFrame: 1, maximumCaptureFrames: 1 }),
      /injected native allocation failure/
    );
    assert.ok(partial.buffers.every((b) => b.destroyed === 1));
    assert.equal(partial.queries[0]!.destroyed, 1);
    owner.destroy();
  }
});

test('Capture lifecycle prevents overlapping readback and destroy settles pending native read exactly once', async () => {
  const gpu = _gpu();
  const capture = new GpuTimestampCapture(gpu.device, { enabled: true, adapterSupported: true });
  capture.beginCapture({ maximumPassesPerFrame: 1, maximumCaptureFrames: 1 });
  assert.throws(() => capture.beginCapture(), /active/);
  _pass(capture, gpu, 1);
  let release!: () => void;
  const readback = gpu.buffers[2] as BufferPort & { mapAsync(): Promise<void> };
  readback.mapAsync = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  const result = capture.endCapture();
  assert.throws(() => capture.beginCapture(), /active/);
  assert.throws(() => capture.abortCapture(), /reading/);
  capture.destroy();
  capture.destroy();
  release();
  await assert.rejects(result, /destroyed/);
  assert.ok(gpu.buffers.every((b) => b.destroyed === 1));
  assert.equal(gpu.queries[0]!.destroyed, 1);
  assert.throws(() => capture.beginCapture(), /destroyed/);
  assert.equal(capture.state.supported, false);
  assert.equal(capture.state.reason, 'destroyed');
});
