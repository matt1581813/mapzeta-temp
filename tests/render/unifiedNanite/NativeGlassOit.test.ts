import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeGlassOit } from '../../../src/render/features/virtualGeometry/NativeGlassOit.js';
import type { SceneDepthSnapshot } from '../../../src/render/pipeline/contracts/SceneDepth.js';
import type { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
import { createNativeGeometryBackingFixture } from '../nativeGeometryBackingFixture.js';

test('NativeGlassOit executes textureLoad(opaqueDepth) 8x4 tiled-heads dual-bank AoS collect, self-clearing steady frames, fullscreen resolve, and zero-leak destroy', async (t) => {
  const prevShaderStage = Object.getOwnPropertyDescriptor(globalThis, 'GPUShaderStage');
  Object.defineProperty(globalThis, 'GPUShaderStage', {
    configurable: true,
    value: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  });
  t.after(() => {
    if (prevShaderStage === undefined) {
      Reflect.deleteProperty(globalThis, 'GPUShaderStage');
    } else {
      Object.defineProperty(globalThis, 'GPUShaderStage', prevShaderStage);
    }
  });
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 128 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  const createdBuffers: { label: string | undefined; bytes: ArrayBuffer }[] = [];
  const labelOf = new Map<GPUBuffer, string | undefined>();
  const pipelineDescriptors: GPURenderPipelineDescriptor[] = [];
  const device = n.backend.device;
  const origCreateBuffer = device.createBuffer.bind(device);
  device.createBuffer = ((desc: GPUBufferDescriptor) => {
    const buf = origCreateBuffer(desc);
    labelOf.set(buf, desc.label);
    createdBuffers.push({
      label: desc.label,
      bytes: (buf as unknown as { bytes: ArrayBuffer }).bytes,
    });
    return buf;
  }) as GPUDevice['createBuffer'];

  const origCreatePipelineAsync = device.createRenderPipelineAsync.bind(device);
  device.createRenderPipelineAsync = (async (desc: GPURenderPipelineDescriptor) => {
    pipelineDescriptors.push(desc);
    return origCreatePipelineAsync(desc);
  }) as GPUDevice['createRenderPipelineAsync'];

  const stage = await NativeGlassOit.create(n.backend);

  // Collect pipelines omit depthStencil so explicit textureLoad(opaqueDepth) rejects occluded fragments before UAV writes.
  const collectPipelines = pipelineDescriptors.filter((d) => d.fragment?.targets[0]?.writeMask === 0);
  const resolvePipelines = pipelineDescriptors.filter((d) => d.vertex.entryPoint === 'fullscreenTri');
  assert.equal(collectPipelines.length, 6);
  assert.equal(resolvePipelines.length, 6);
  for (const p of collectPipelines) {
    assert.equal(p.depthStencil, undefined);
  }
  for (const p of resolvePipelines) {
    assert.equal(p.depthStencil, undefined);
  }

  const clearCalls: (string | undefined)[] = [];
  const copyCalls: { size: number; srcLabel: string | undefined; dstLabel: string | undefined }[] = [];
  const renderPasses: GPURenderPassDescriptor[] = [];
  const drawCalls: number[] = [];
  const setPipelines: GPURenderPipeline[] = [];

  const enc = {
    clearBuffer(buf: GPUBuffer) {
      clearCalls.push(labelOf.get(buf));
    },
    copyBufferToBuffer(src: GPUBuffer, _so: number, dst: GPUBuffer, _do: number, size: number) {
      copyCalls.push({ size, srcLabel: labelOf.get(src), dstLabel: labelOf.get(dst) });
    },
    beginRenderPass(desc: GPURenderPassDescriptor) {
      renderPasses.push(desc);
      return {
        setPipeline(p: GPURenderPipeline) {
          setPipelines.push(p);
        },
        setBindGroup() {},
        setVertexBuffer() {},
        setIndexBuffer() {},
        draw(vertexCount: number) {
          drawCalls.push(vertexCount);
        },
        drawIndirect() {},
        drawIndexed() {},
        drawIndexedIndirect() {},
        executeBundles() {},
        end() {},
      };
    },
  } as unknown as GPUCommandEncoder;

  const depth: SceneDepthSnapshot = {
    texture: {} as GPUTexture,
    view: { label: 'depthView' } as unknown as GPUTextureView,
    format: 'depth32float',
    width: 33,
    height: 17,
    sampleCount: 1,
    attachmentGeneration: 1,
    deviceGeneration: 1,
  };
  const colorView = { label: 'colorView' } as unknown as GPUTextureView;

  // Frame 0: full clear of 8x4 tiled heads + 4B counter init + no-depthStencil collect + fullscreen resolve.
  const collect0 = stage.begin(enc, colorView, 'rgba16float', depth);
  assert.ok(collect0);
  assert.equal(clearCalls.length, 1);
  assert.deepEqual(clearCalls, ['Scene glass OIT heads']);
  assert.equal(copyCalls.length, 1);
  assert.equal(copyCalls[0]!.size, 4);
  assert.equal(renderPasses[0]!.depthStencilAttachment, undefined);

  const initBuf = createdBuffers.find((b) => b.label === 'Scene glass OIT init counters')!;
  assert.deepEqual(Array.from(new Uint32Array(initBuf.bytes)), [0]);
  const headsBuf = createdBuffers.find((b) => b.label === 'Scene glass OIT heads')!;
  // width=33 -> tilesX8=5, height=17 -> tilesY4=5, 5*5*32*4 = 3200 B
  assert.equal(headsBuf.bytes.byteLength, 5 * 5 * 32 * 4);
  const nodes0Buf = createdBuffers.find((b) => b.label === 'Scene glass OIT nodes0')!;
  const nodes1Buf = createdBuffers.find((b) => b.label === 'Scene glass OIT nodes1')!;
  assert.equal(nodes0Buf.bytes.byteLength, 33 * 17 * 2 * 16);
  assert.equal(nodes1Buf.bytes.byteLength, 16);
  assert.equal(stage.nodeCapacity, 33 * 17 * 2);
  const paramsBuf = createdBuffers.find((b) => b.label === 'Scene glass OIT params')!;
  // width=33, height=17 -> tilesX8 = ceil(33/8)=5, tilesY4 = ceil(17/4)=5
  assert.deepEqual(Array.from(new Uint32Array(paramsBuf.bytes)), [33, 17, 5, 5]);

  stage.resolve(enc, undefined);
  assert.equal(renderPasses[1]!.depthStencilAttachment, undefined);
  assert.deepEqual(drawCalls, [3]);

  // Frame 1 (steady): skips clearBuffer for heads; only resets 4B counter.
  clearCalls.length = 0;
  copyCalls.length = 0;
  renderPasses.length = 0;
  drawCalls.length = 0;
  stage.begin(enc, colorView, 'rgba16float', depth);
  assert.equal(clearCalls.length, 0);
  assert.equal(copyCalls.length, 1);

  const history = {
    motion: { view: { label: 'motionView' } as unknown as GPUTextureView },
    currentHasTranslucency: false,
  } as unknown as TemporalHistory;
  setPipelines.length = 0;
  stage.resolve(enc, history, false);
  const staticResolvePipeline = setPipelines.at(-1);
  assert.equal(history.currentHasTranslucency, true);
  assert.equal((renderPasses[1]!.colorAttachments as GPURenderPassColorAttachment[]).length, 2);
  assert.deepEqual(drawCalls, [3]);

  // Dynamic motion switches to non-static-glass coverage pipeline so moving glass never ghosts under TAA.
  stage.begin(enc, colorView, 'rgba16float', depth);
  stage.resolve(enc, history, true);
  const dynamicResolvePipeline = setPipelines.at(-1);
  assert.notEqual(dynamicResolvePipeline, staticResolvePipeline);

  // Skipped resolve() falls back to full clear on next begin().
  stage.begin(enc, colorView, 'rgba16float', depth);
  clearCalls.length = 0;
  stage.begin(enc, colorView, 'rgba16float', depth);
  assert.equal(clearCalls.length, 1);

  // High-water watermark readback grows dual-bank AoS capacity cleanly on the next frame with zero leaks.
  const readbackEntry = createdBuffers.find((b) => b.label === 'Scene glass OIT watermark readback')!;
  const usedWord = new Uint32Array(readbackEntry.bytes, 0, 1);
  const readbackBuf = Array.from(labelOf.entries()).find(([, lbl]) => lbl === 'Scene glass OIT watermark readback')![0];
  const capBeforeGrow = stage.nodeCapacity;
  Object.assign(readbackBuf, {
    mapAsync: () => {
      usedWord[0] = capBeforeGrow;
      return Promise.resolve();
    },
    getMappedRange: (off = 0, sz = 4) => readbackEntry.bytes.slice(off, off + sz),
    unmap: () => {},
  });
  for (let f = 0; f < 8; f++) {
    stage.begin(enc, colorView, 'rgba16float', depth);
    stage.resolve(enc, undefined);
    stage.settle(true);
  }
  await Promise.resolve();
  stage.begin(enc, colorView, 'rgba16float', depth);
  assert.equal(stage.nodeCapacity, capBeforeGrow * 2);

  // Hysteresis shrink: mid-band usage (25%-75%) does not shrink; 8 consecutive low-water samples (<=25%) step down by 1 layer.
  const grownReadbackEntry = [...createdBuffers]
    .reverse()
    .find((b) => b.label === 'Scene glass OIT watermark readback')!;
  const grownUsedWord = new Uint32Array(grownReadbackEntry.bytes, 0, 1);
  const grownReadbackBuf = Array.from(labelOf.entries())
    .reverse()
    .find(([, lbl]) => lbl === 'Scene glass OIT watermark readback')![0];
  let mockUsed = Math.floor(stage.nodeCapacity * 0.1);
  Object.assign(grownReadbackBuf, {
    mapAsync: () => {
      grownUsedWord[0] = mockUsed;
      return Promise.resolve();
    },
    getMappedRange: (off = 0, sz = 4) => grownReadbackEntry.bytes.slice(off, off + sz),
    unmap: () => {},
  });
  // 7 low-water polls -> still held (streak < 8), then 1 mid-band poll resets streak.
  for (let p = 0; p < 7; p++) {
    for (let f = 0; f < 8; f++) {
      stage.begin(enc, colorView, 'rgba16float', depth);
      stage.resolve(enc, undefined);
      stage.settle(true);
    }
    await Promise.resolve();
  }
  assert.equal(stage.nodeCapacity, capBeforeGrow * 2);
  mockUsed = Math.floor(stage.nodeCapacity * 0.5);
  for (let f = 0; f < 8; f++) {
    stage.begin(enc, colorView, 'rgba16float', depth);
    stage.resolve(enc, undefined);
    stage.settle(true);
  }
  await Promise.resolve();
  assert.equal(stage.nodeCapacity, capBeforeGrow * 2);
  // 8 consecutive low-water polls -> shrinks cleanly from 4 layers to 3 layers with zero leaks.
  mockUsed = Math.floor(stage.nodeCapacity * 0.1);
  for (let p = 0; p < 8; p++) {
    for (let f = 0; f < 8; f++) {
      stage.begin(enc, colorView, 'rgba16float', depth);
      stage.resolve(enc, undefined);
      stage.settle(true);
    }
    await Promise.resolve();
  }
  stage.begin(enc, colorView, 'rgba16float', depth);
  assert.equal(stage.nodeCapacity, 33 * 17 * 3);

  stage.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NativeGlassOit enforces dual-bank boundary capacities (C, C+1, C+2, 2C), rejects oversized heads, tracks full-pool overflows, and survives pending readback resize/destroy', async (t) => {
  const prevShaderStage = Object.getOwnPropertyDescriptor(globalThis, 'GPUShaderStage');
  Object.defineProperty(globalThis, 'GPUShaderStage', {
    configurable: true,
    value: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  });
  t.after(() => {
    if (prevShaderStage === undefined) {
      Reflect.deleteProperty(globalThis, 'GPUShaderStage');
    } else {
      Object.defineProperty(globalThis, 'GPUShaderStage', prevShaderStage);
    }
  });

  // Constrain maxStorageBufferBindingSize = 6400 B => bankCapByDevice = 400 nodes/bank, maxNodes = 800.
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 6400,
  });
  t.after(n.close);
  Object.defineProperty(n.backend.device.limits, 'maxStorageBufferBindingSize', {
    configurable: true,
    value: 6400,
  });

  const createdSizes = new Map<string, number>();
  const readbackBuffers: { buf: GPUBuffer; bytes: ArrayBuffer }[] = [];
  const device = n.backend.device;
  const origCreateBuffer = device.createBuffer.bind(device);
  device.createBuffer = ((desc: GPUBufferDescriptor) => {
    const buf = origCreateBuffer(desc);
    if (desc.label !== undefined) {
      createdSizes.set(desc.label, desc.size);
    }
    if (desc.label === 'Scene glass OIT watermark readback') {
      readbackBuffers.push({ buf, bytes: (buf as unknown as { bytes: ArrayBuffer }).bytes });
    }
    return buf;
  }) as GPUDevice['createBuffer'];

  const stage = await NativeGlassOit.create(n.backend);
  const enc = {
    clearBuffer() {},
    copyBufferToBuffer() {},
    beginRenderPass: () => ({
      setPipeline() {},
      setBindGroup() {},
      setVertexBuffer() {},
      setIndexBuffer() {},
      draw() {},
      drawIndirect() {},
      drawIndexed() {},
      drawIndexedIndirect() {},
      executeBundles() {},
      end() {},
    }),
  } as unknown as GPUCommandEncoder;
  const colorView = { label: 'c' } as unknown as GPUTextureView;
  const mkDepth = (w: number, h: number, gen = 1): SceneDepthSnapshot => ({
    texture: {} as GPUTexture,
    view: { label: `d${w}x${h}` } as unknown as GPUTextureView,
    format: 'depth32float',
    width: w,
    height: h,
    sampleCount: 1,
    attachmentGeneration: gen,
    deviceGeneration: 1,
  });

  // 1) Boundary C = 400 (20x10 * 2 layers = 400): fits in bank0 (400), bank1 is 1-node sentinel (16B).
  stage.begin(enc, colorView, 'rgba16float', mkDepth(20, 10, 1));
  assert.equal(stage.nodeCapacity, 400);
  assert.equal(createdSizes.get('Scene glass OIT nodes0'), 400 * 16);
  assert.equal(createdSizes.get('Scene glass OIT nodes1'), 16);

  // 2) Boundary C + 1 = 402 (201x1 * 2 layers = 402 > 400): spills into bank1 with >= 2 nodes (32B).
  stage.begin(enc, colorView, 'rgba16float', mkDepth(201, 1, 2));
  assert.equal(stage.nodeCapacity, 402);
  assert.equal(createdSizes.get('Scene glass OIT nodes0'), 400 * 16);
  assert.equal(createdSizes.get('Scene glass OIT nodes1'), 2 * 16);

  // 3) Boundary 2C = 800 (20x20 * 2 layers = 800 = maxNodes): full dual-bank, plus low-frequency overflow monitoring (M7).
  const fullDepth = mkDepth(20, 20, 3);
  stage.begin(enc, colorView, 'rgba16float', fullDepth);
  assert.equal(stage.nodeCapacity, 800);
  assert.equal(createdSizes.get('Scene glass OIT nodes0'), 400 * 16);
  assert.equal(createdSizes.get('Scene glass OIT nodes1'), 400 * 16);

  const rbEntry = readbackBuffers.at(-1)!;
  let resolvePendingReadback: (() => void) | undefined;
  let holdPending = false;
  Object.assign(rbEntry.buf, {
    mapAsync: () => {
      new Uint32Array(rbEntry.bytes, 0, 1)[0] = 950; // > 800 capacity => overflow
      if (holdPending) {
        return new Promise<void>((resolve) => {
          resolvePendingReadback = resolve;
        });
      }
      return Promise.resolve();
    },
    getMappedRange: (off = 0, sz = 4) => rbEntry.bytes.slice(off, off + sz),
    unmap: () => {},
  });
  for (let f = 0; f < 32; f++) {
    stage.begin(enc, colorView, 'rgba16float', fullDepth);
    stage.resolve(enc, undefined);
    stage.settle(true);
  }
  await Promise.resolve();
  assert.equal(stage.overflowFrames, 1);
  assert.equal(stage.lastUsedNodes, 950);

  // 4) Pending mapAsync resolving AFTER resize & destroy must not throw or unmap a destroyed buffer.
  holdPending = true;
  for (let f = 0; f < 32; f++) {
    stage.begin(enc, colorView, 'rgba16float', fullDepth);
    stage.resolve(enc, undefined);
    stage.settle(true);
  }
  assert.ok(resolvePendingReadback !== undefined);

  // 5) Oversized heads (> 6400 B => > 1600 pixels) must fail cleanly with explicit RangeError (M5).
  assert.throws(() => stage.begin(enc, colorView, 'rgba16float', mkDepth(50, 50, 4)), RangeError);

  stage.destroy();
  resolvePendingReadback!();
  await Promise.resolve();
  assert.equal(n.stats().backingCount, 0);
});
