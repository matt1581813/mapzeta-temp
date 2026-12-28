import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Ellipsoid } from '@cesium/core';
import { BareTerrainHeightfield } from '../../../src/render/features/terrain/BareTerrainHeightfield.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { TerrainHeightGridData } from '../../../src/shared/heightfield/HeightfieldContract.js';
import {
  prepareTerrainSurfaceModifiers,
  readTerrainModificationsOptions,
} from '../../../src/shared/terrain/TerrainSurfaceModifiers.js';

interface RecordedPass {
  readonly loadOp: GPULoadOp;
  readonly drawCount: number;
  readonly dynamicOffsets: number[];
}

/** Lightweight mock WebGPUBackend verifying exact GPU resource creation, zero steady-frame work and clean release. */
function _createMockBackend() {
  const textures = new Set<object>();
  const buffers = new Set<object>();
  const modules = new Set<object>();
  const pipelines = new Set<object>();
  const passes: RecordedPass[] = [];
  let writeBufferCalls = 0;
  let encoderCount = 0;
  let submitCount = 0;
  let bindGroupCreates = 0;

  const backend = {
    shaderCompiler: {
      async acquireModule(opts: unknown) {
        const mod = { opts };
        modules.add(mod);
        return mod;
      },
      release(mod: object) {
        assert.equal(modules.delete(mod), true, 'shader module released once');
      },
    },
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
    pipelineCompiler: {
      async acquireRender(desc: unknown) {
        const handle = { pipeline: { desc } };
        pipelines.add(handle);
        return handle;
      },
      release(handle: object) {
        assert.equal(pipelines.delete(handle), true, 'pipeline released once');
      },
    },
    createTextureResource(desc: GPUTextureDescriptor) {
      const tex = { desc };
      textures.add(tex);
      return tex as unknown as GPUTexture;
    },
    createTextureView(tex: object) {
      assert.equal(textures.has(tex), true);
      return { tex } as unknown as GPUTextureView;
    },
    releaseTextureResource(tex: object) {
      assert.equal(textures.delete(tex), true, 'texture released once');
    },
    createBufferResource(desc: GPUBufferDescriptor) {
      const buf = { desc };
      buffers.add(buf);
      return buf as unknown as GPUBuffer;
    },
    releaseBufferResource(buf: object) {
      assert.equal(buffers.delete(buf), true, 'buffer released once');
    },
    device: {
      createBindGroup(desc: GPUBindGroupDescriptor) {
        bindGroupCreates++;
        return { desc } as unknown as GPUBindGroup;
      },
      createCommandEncoder() {
        encoderCount++;
        return {
          beginRenderPass(desc: GPURenderPassDescriptor) {
            const firstColor = Array.from(desc.colorAttachments)[0]!;
            const record: { loadOp: GPULoadOp; drawCount: number; dynamicOffsets: number[] } = {
              loadOp: firstColor.loadOp,
              drawCount: 0,
              dynamicOffsets: [],
            };
            passes.push(record);
            return {
              setPipeline() {},
              setBindGroup(_index: number, _group: GPUBindGroup, offsets?: number[]) {
                if (offsets?.[0] !== undefined) {
                  record.dynamicOffsets.push(offsets[0]);
                }
              },
              draw() {
                record.drawCount++;
              },
              end() {},
            };
          },
          finish() {
            return {};
          },
        };
      },
      queue: {
        writeBuffer() {
          writeBufferCalls++;
        },
        submit() {
          submitCount++;
        },
      },
    },
  };

  return {
    backend: backend as unknown as WebGPUBackend,
    counts: () => ({
      textures: textures.size,
      buffers: buffers.size,
      modules: modules.size,
      pipelines: pipelines.size,
      writeBufferCalls,
      encoderCount,
      submitCount,
      bindGroupCreates,
      passes,
    }),
  };
}

function _grid(
  westDeg: number,
  southDeg: number,
  eastDeg: number,
  northDeg: number,
  referenceHeight: number,
  relativeHeight: number
): TerrainHeightGridData {
  const width = 5;
  const height = 5;
  const halo = 1;
  const stride = width + halo * 2;
  const relativeHeights = new Float32Array(stride * stride).fill(relativeHeight);
  return {
    width,
    height,
    halo,
    rectangle: [
      (westDeg * Math.PI) / 180,
      (southDeg * Math.PI) / 180,
      (eastDeg * Math.PI) / 180,
      (northDeg * Math.PI) / 180,
    ],
    referenceHeight,
    minimumHeight: referenceHeight + relativeHeight,
    maximumHeight: referenceHeight + relativeHeight,
    relativeHeights,
  };
}

it('blits incrementally on new tiles, performs zero GPU work on steady frames, and cleans up all GPU handles', async () => {
  const mock = _createMockBackend();
  const field = await BareTerrainHeightfield.create(mock.backend, { globalWidth: 1024, globalHeight: 512 });

  assert.equal(field.descriptor.width, 1024);
  assert.equal(field.descriptor.height, 512);
  // 3 base textures (height/meta/depth) + 2 standalone 1x1x1 fallback modifier textures
  assert.equal(mock.counts().textures, 5);
  // 2 base buffers (uniform/staging) + 1 standalone fallback modifier uniform
  assert.equal(mock.counts().buffers, 3);
  assert.equal(mock.counts().modules, 2);
  assert.equal(mock.counts().pipelines, 1);
  assert.equal(mock.counts().bindGroupCreates, 1);

  // First ingest + flush clears once and draws the ingested tile.
  field.ingestTile('4/16/6', 4, _grid(10, 46, 12, 48, 1200, 50));
  assert.equal(field.hasPendingUpdates(), true);
  assert.equal(field.flushPendingUpdates(), 1);
  assert.equal(mock.counts().passes.length, 1);
  assert.equal(mock.counts().passes[0]!.loadOp, 'clear');
  assert.equal(mock.counts().passes[0]!.drawCount, 1);
  assert.equal(field.statistics.blittedTileCount, 1);
  assert.equal(field.statistics.revision, 1);

  // Steady frames: 0 encoders, 0 passes, 0 writeBuffer calls, 0 bindGroups.
  const beforeSteady = { ...mock.counts() };
  for (let frame = 0; frame < 10; frame++) {
    assert.equal(field.hasPendingUpdates(), false);
    assert.equal(field.flushPendingUpdates(), 0);
  }
  assert.equal(mock.counts().encoderCount, beforeSteady.encoderCount);
  assert.equal(mock.counts().submitCount, beforeSteady.submitCount);
  assert.equal(mock.counts().writeBufferCalls, beforeSteady.writeBufferCalls);
  assert.equal(mock.counts().bindGroupCreates, beforeSteady.bindGroupCreates);

  // Second finer tile overlapping Everest uses loadOp: 'load' and preserves sub-millimetre precision.
  const everest = 8848.862;
  field.ingestTile('10/100/200', 10, _grid(10.5, 46.5, 11.5, 47.5, 8800, everest - 8800));
  assert.equal(field.flushPendingUpdates(), 1);
  assert.equal(mock.counts().passes[1]!.loadOp, 'load');

  const sampled = field.sampleResidentHeight((11.0 * Math.PI) / 180, (47.0 * Math.PI) / 180);
  assert.ok(sampled !== undefined);
  assert.ok(Math.abs(sampled - everest) < 0.001, `expected <1mm error, got ${Math.abs(sampled - everest)}`);

  // Retiring the resident tile drops CPU ownership without clearing already-blitted global base map statistics.
  field.retireTile('10/100/200');
  assert.equal(field.statistics.residentTileCount, 1);
  assert.equal(field.statistics.blittedTileCount, 2);
  // Coarser tile still covers (11, 47) in resident lookup.
  assert.equal(field.sampleResidentHeight((11.0 * Math.PI) / 180, (47.0 * Math.PI) / 180), 1250);

  // Layer A physical modifier evaluation: returns unexaggerated h_mod on flatten and undefined on clip cutout.
  const mods = prepareTerrainSurfaceModifiers({
    ellipsoid: Ellipsoid.WGS84,
    verticalExaggeration: 5.0,
    verticalExaggerationRelativeHeight: 0,
    modifications: readTerrainModificationsOptions({
      regions: [
        {
          id: 'pad',
          kind: 'flatten',
          positionsDegrees: [
            [10.8, 46.8],
            [11.2, 46.8],
            [11.2, 47.2],
            [10.8, 47.2],
          ],
          targetHeight: 1600,
        },
        {
          id: 'hole',
          kind: 'clip',
          positionsDegrees: [
            [10.1, 46.1],
            [10.3, 46.1],
            [10.3, 46.3],
            [10.1, 46.3],
          ],
        },
      ],
    }),
  });
  assert.equal(field.sampleResidentHeight((11.0 * Math.PI) / 180, (47.0 * Math.PI) / 180, mods), 1600);
  assert.equal(field.sampleResidentHeight((10.2 * Math.PI) / 180, (46.2 * Math.PI) / 180, mods), undefined);

  // Modification invalidation clears stale depth and re-blits resident raw tiles cleanly.
  field.invalidateForModificationChange();
  assert.equal(field.hasPendingUpdates(), true);
  assert.equal(field.flushPendingUpdates(), 1);
  assert.equal(mock.counts().passes[2]!.loadOp, 'clear');

  // Expose zero-copy GPU bindings while active.
  const bindings = field.getGpuBindings();
  assert.equal(bindings.revision, 3);
  assert.ok(bindings.heightView !== undefined && bindings.metaView !== undefined);

  // Destroy releases 100% of GPU resources and is idempotent.
  field.destroy();
  field.destroy();
  assert.equal(mock.counts().textures, 0);
  assert.equal(mock.counts().buffers, 0);
  assert.equal(mock.counts().modules, 0);
  assert.equal(mock.counts().pipelines, 0);
  assert.throws(() => field.getGpuBindings());
});
