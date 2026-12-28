import assert from 'node:assert/strict';
import test from 'node:test';
import { TerrainImageryAtlas } from '../../../src/render/features/terrain/TerrainImageryAtlas.js';
import type { ReadyTileImageryComposite } from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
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
if (typeof globalThis.GPUShaderStage === 'undefined') {
  (globalThis as unknown as { GPUShaderStage: Record<string, number> }).GPUShaderStage = {
    VERTEX: 1,
    FRAGMENT: 2,
    COMPUTE: 4,
  };
}

function createMockAtlasBackend() {
  const liveTextures = new Set<object>();
  const liveSamplers = new Set<object>();
  const liveBuffers = new Set<object>();
  const liveModules = new Set<object>();
  const livePipelines = new Set<object>();
  const copies: { src: object; dst: object; mip: number; layer: number; depth: number }[] = [];
  const blitPasses: { dstView: object; drawVerts: number }[] = [];
  let bufferWrites = 0;

  const device = {
    queue: {
      writeTexture() {},
      writeBuffer() {
        bufferWrites++;
      },
    },
    createBindGroup(desc: unknown) {
      return { desc };
    },
  };

  const backend = {
    destroyed: false,
    device,
    bindGroupLayouts: {
      async getOrCreate(desc: unknown) {
        return { layout: { desc } };
      },
    },
    pipelineLayouts: {
      async getOrCreate(layouts: unknown) {
        return { layouts };
      },
    },
    shaderCompiler: {
      async acquireModule(desc: unknown) {
        const mod = { desc };
        liveModules.add(mod);
        return mod;
      },
      release(mod: object) {
        liveModules.delete(mod);
      },
    },
    pipelineCompiler: {
      async acquireRender(desc: unknown) {
        const pipe = { pipeline: { desc } };
        livePipelines.add(pipe);
        return pipe;
      },
      release(pipe: object) {
        livePipelines.delete(pipe);
      },
    },
    createSamplerResource(desc: unknown) {
      const s = { desc };
      liveSamplers.add(s);
      return s;
    },
    releaseSamplerResource(s: object) {
      liveSamplers.delete(s);
    },
    createTextureResource(desc: { label?: string; size: readonly number[]; format: string }) {
      const tex = {
        label: desc.label ?? 'tex',
        size: desc.size,
        format: desc.format,
        createView(vDesc?: unknown) {
          return { tex, vDesc };
        },
      };
      liveTextures.add(tex);
      return tex;
    },
    hasTextureResource(tex: object) {
      return liveTextures.has(tex);
    },
    releaseTextureResource(tex: object) {
      liveTextures.delete(tex);
    },
    createTextureView(tex: object, vDesc?: unknown) {
      return { tex, vDesc };
    },
    createBufferResource(desc: { label?: string; size: number }) {
      const buf = { label: desc.label ?? 'buf', size: desc.size };
      liveBuffers.add(buf);
      return buf;
    },
    releaseBufferResource(buf: object) {
      liveBuffers.delete(buf);
    },
  } as unknown as WebGPUBackend;

  const makeEncoder = () =>
    ({
      copyTextureToTexture(
        src: { texture: object; mipLevel?: number },
        dst: { texture: object; mipLevel?: number; origin?: readonly number[] },
        copySize: readonly number[]
      ) {
        copies.push({
          src: src.texture,
          dst: dst.texture,
          mip: dst.mipLevel ?? 0,
          layer: dst.origin?.[2] ?? 0,
          depth: copySize[2] ?? 1,
        });
      },
      beginRenderPass(desc: { colorAttachments: readonly { view: object }[] }) {
        const dstView = desc.colorAttachments[0]!.view;
        return {
          setPipeline() {},
          setBindGroup() {},
          draw(v: number) {
            blitPasses.push({ dstView, drawVerts: v });
          },
          end() {},
        };
      },
    }) as unknown as GPUCommandEncoder;

  const makeFakeComposite = (
    size: number,
    format: 'rgba8unorm' | 'rgba16float',
    version: number
  ): ReadyTileImageryComposite => ({
    texture: {
      size,
      format,
      createView: () => ({ srcSize: size }),
    } as unknown as GPUTexture,
    size,
    format,
    version,
  });

  return {
    backend,
    liveTextures,
    liveSamplers,
    liveBuffers,
    liveModules,
    livePipelines,
    copies,
    blitPasses,
    get bufferWrites() {
      return bufferWrites;
    },
    makeEncoder,
    makeFakeComposite,
  };
}

test('TerrainImageryAtlas uses lazy dummy when idle, copyTextureToTexture fast path, blit fallback, mid-frame upgrade, growth, rollback, and zero-leak destroy', async () => {
  const mock = createMockAtlasBackend();
  const atlas = await TerrainImageryAtlas.create(mock.backend, 256);

  // Idle state: 0 atlas GPU bytes, dummy texture only, hasActiveImagery=false.
  assert.equal(atlas.gpuBytes, 0);
  assert.equal(atlas.hasActiveImagery, false);
  assert.equal(atlas.capacity, 0);

  // Frame 1: matching 256px rgba8unorm tile -> fast-path copyTextureToTexture (9 mips, 0 render-pass blits).
  const compA = mock.makeFakeComposite(256, 'rgba8unorm', 1);
  atlas.beginFrame();
  assert.equal(atlas.bindTileSlot(3, '12/100/200', compA), true);
  atlas.endFramePreparation();
  assert.equal(atlas.hasActiveImagery, true);
  assert.equal(atlas.textureSize, 256);
  assert.equal(atlas.format, 'rgba8unorm');
  assert.equal(atlas.capacity, 64);

  atlas.encodeUpdates(mock.makeEncoder());
  assert.equal(mock.copies.length, 9, '256px matching tile must copy all 9 mips via copyTextureToTexture');
  assert.equal(mock.blitPasses.length, 0, '256px matching tile must run 0 render-pass blits');

  // Rollback (settle(false)) must keep version uncommitted so next frame retries the copy!
  atlas.settle(false);
  mock.copies.length = 0;
  atlas.beginFrame();
  atlas.bindTileSlot(3, '12/100/200', compA);
  atlas.endFramePreparation();
  atlas.encodeUpdates(mock.makeEncoder());
  assert.equal(mock.copies.length, 9, 'settle(false) rollback must retry tile upload on next frame');
  atlas.settle(true);

  // Frame 3 (steady state): same (texture, version) -> 0 copies, 0 blits, 0 slotMap writes!
  mock.copies.length = 0;
  mock.blitPasses.length = 0;
  const writesBeforeSteady = mock.bufferWrites;
  atlas.beginFrame();
  atlas.bindTileSlot(3, '12/100/200', compA);
  atlas.endFramePreparation();
  atlas.encodeUpdates(mock.makeEncoder());
  atlas.settle(true);
  assert.equal(mock.copies.length, 0);
  assert.equal(mock.blitPasses.length, 0);
  assert.equal(mock.bufferWrites, writesBeforeSteady);

  // Frame 4: non-matching 192px composite uses fullscreen triangle mip blit (9 mips * 3 verts).
  const comp192 = mock.makeFakeComposite(192, 'rgba8unorm', 2);
  atlas.beginFrame();
  atlas.bindTileSlot(3, '12/100/200', compA);
  atlas.bindTileSlot(7, '12/101/200', comp192);
  atlas.endFramePreparation();
  atlas.encodeUpdates(mock.makeEncoder());
  assert.equal(mock.copies.length, 0);
  assert.equal(mock.blitPasses.length, 9, 'non-matching 192px composite must blit all 9 mips');
  assert.equal(mock.blitPasses[0]!.drawVerts, 3);
  atlas.settle(true);

  // Frame 5: mid-frame 512px tile arrival upgrades atlas 256->512 and replays prior frame tile cleanly!
  mock.copies.length = 0;
  mock.blitPasses.length = 0;
  const comp512 = mock.makeFakeComposite(512, 'rgba8unorm', 3);
  const revBefore512 = atlas.bindGroupRevision;
  atlas.beginFrame();
  atlas.bindTileSlot(3, '12/100/200', compA);
  atlas.bindTileSlot(9, '12/102/200', comp512);
  atlas.endFramePreparation();
  assert.equal(atlas.textureSize, 512);
  assert.ok(atlas.bindGroupRevision > revBefore512);
  atlas.encodeUpdates(mock.makeEncoder());
  assert.equal(mock.copies.length, 10, '512px tile must fast-copy 10 mips');
  assert.equal(mock.blitPasses.length, 10, 'replayed 256px tile must blit all 10 mips into 512px atlas');
  atlas.settle(true);

  // Frame 6: format switch (rgba8unorm -> rgba16float) + capacity growth beyond 64 active tiles in 1 frame.
  mock.copies.length = 0;
  mock.blitPasses.length = 0;
  atlas.beginFrame();
  for (let i = 0; i < 70; i++) {
    const c = mock.makeFakeComposite(512, 'rgba16float', 100 + i);
    assert.equal(atlas.bindTileSlot(i, `13/${i}/0`, c), true);
  }
  atlas.endFramePreparation();
  assert.equal(atlas.format, 'rgba16float');
  assert.equal(atlas.capacity, 128, '70 simultaneously active tiles must grow atlas 64->128');
  atlas.encodeUpdates(mock.makeEncoder());
  // 10 mip grow-copies (old 64 layers -> new 128 array) + 70 * 10 tile copies.
  assert.equal(mock.copies.length, 10 + 70 * 10);
  atlas.settle(true);

  // clear() + destroy() must release 100% of GPU textures, samplers, buffers, pipelines, and modules.
  atlas.clear();
  atlas.settle(true);
  assert.equal(atlas.gpuBytes, 0);
  atlas.destroy();
  assert.equal(mock.liveTextures.size, 0);
  assert.equal(mock.liveSamplers.size, 0);
  assert.equal(mock.liveBuffers.size, 0);
  assert.equal(mock.livePipelines.size, 0);
  assert.equal(mock.liveModules.size, 0);
});
