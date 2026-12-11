import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeGlassOit } from '../../../src/render/features/virtualGeometry/NativeGlassOit.js';
import type { SceneDepthSnapshot } from '../../../src/render/pipeline/contracts/SceneDepth.js';
import type { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
import { createNativeGeometryBackingFixture } from '../nativeGeometryBackingFixture.js';

test('NativeGlassOit executes Early-Z depthReadOnly collect, self-clearing steady frames, sparse-tile drawIndirect, and zero-leak destroy', async (t) => {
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
  const resolvePipelines = pipelineDescriptors.filter((d) => d.vertex.entryPoint === 'tileQuad');
  assert.equal(collectPipelines.length, 12);
  assert.equal(resolvePipelines.length, 4);
  for (const p of collectPipelines) {
    assert.equal(p.depthStencil, undefined);
  }
  for (const p of resolvePipelines) {
    assert.equal(p.depthStencil, undefined);
  }

  const clearCalls: (string | undefined)[] = [];
  const copyCalls: { size: number; srcLabel: string | undefined; dstLabel: string | undefined }[] = [];
  const renderPasses: GPURenderPassDescriptor[] = [];
  const drawIndirectCalls: { offset: number }[] = [];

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
        setPipeline() {},
        setBindGroup() {},
        setVertexBuffer() {},
        setIndexBuffer() {},
        draw() {},
        drawIndirect(_buf: GPUBuffer, offset: number) {
          drawIndirectCalls.push({ offset });
        },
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

  // Frame 0: full clear of heads + tileSeen + 20B counter init + no-depthStencil collect + drawIndirect resolve.
  const collect0 = stage.begin(enc, colorView, 'rgba16float', depth);
  assert.ok(collect0);
  assert.equal(clearCalls.length, 2);
  assert.deepEqual(clearCalls, ['Scene glass OIT heads', 'Scene glass OIT tileSeen']);
  assert.equal(copyCalls.length, 1);
  assert.equal(copyCalls[0]!.size, 20);
  assert.equal(renderPasses[0]!.depthStencilAttachment, undefined);

  const initBuf = createdBuffers.find((b) => b.label === 'Scene glass OIT init counters')!;
  assert.deepEqual(Array.from(new Uint32Array(initBuf.bytes)), [0, 6, 0, 0, 0]);
  const paramsBuf = createdBuffers.find((b) => b.label === 'Scene glass OIT params')!;
  // width=33, height=17 -> tilesX = ceil(33/16)=3, tilesY = ceil(17/16)=2
  assert.deepEqual(Array.from(new Uint32Array(paramsBuf.bytes)), [33, 17, 3, 2]);

  stage.resolve(enc, undefined);
  assert.equal(renderPasses[1]!.depthStencilAttachment, undefined);
  assert.deepEqual(drawIndirectCalls, [{ offset: 4 }]);

  // Frame 1 (steady): skips clearBuffer for heads and tileSeen; only resets 20B counters.
  clearCalls.length = 0;
  copyCalls.length = 0;
  renderPasses.length = 0;
  drawIndirectCalls.length = 0;
  stage.begin(enc, colorView, 'rgba16float', depth);
  assert.equal(clearCalls.length, 0);
  assert.equal(copyCalls.length, 1);

  const history = {
    motion: { view: { label: 'motionView' } as unknown as GPUTextureView },
    currentHasTranslucency: false,
  } as unknown as TemporalHistory;
  stage.resolve(enc, history);
  assert.equal(history.currentHasTranslucency, true);
  assert.equal((renderPasses[1]!.colorAttachments as GPURenderPassColorAttachment[]).length, 2);
  assert.deepEqual(drawIndirectCalls, [{ offset: 4 }]);

  // Skipped resolve() falls back to full clear on next begin().
  stage.begin(enc, colorView, 'rgba16float', depth);
  clearCalls.length = 0;
  stage.begin(enc, colorView, 'rgba16float', depth);
  assert.equal(clearCalls.length, 2);

  stage.destroy();
  assert.equal(n.stats().backingCount, 0);
});
