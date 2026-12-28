import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Ellipsoid } from '@cesium/core';
import {
  TERRAIN_MODIFIER_UNIFORM_BYTES,
  TERRAIN_MODIFIER_UNIFORM_WORDS,
  TerrainModificationMap,
  packTerrainModifierUniforms,
} from '../../../src/render/features/terrain/TerrainModificationMap.js';
import {
  prepareTerrainSurfaceModifiers,
  readTerrainModificationsOptions,
  readTerrainUnderwaterOptions,
} from '../../../src/shared/terrain/TerrainSurfaceModifiers.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';

function createMockBackend() {
  let nextId = 1;
  const liveBuffers = new Set<object>();
  const liveTextures = new Set<object>();
  const livePipelines = new Set<object>();
  const liveModules = new Set<object>();
  let bufferWrites = 0;
  let computeDispatches = 0;

  const device = {
    queue: {
      writeBuffer: () => {
        bufferWrites++;
      },
      writeTexture: () => {},
    },
    createBindGroup: (desc: unknown) => ({ id: nextId++, desc }),
  };

  const backend = {
    device,
    createBufferResource: (desc: unknown) => {
      const b = { id: nextId++, desc };
      liveBuffers.add(b);
      return b;
    },
    releaseBufferResource: (b: object) => {
      liveBuffers.delete(b);
    },
    createTextureResource: (desc: unknown) => {
      const t = { id: nextId++, desc };
      liveTextures.add(t);
      return t;
    },
    releaseTextureResource: (t: object) => {
      liveTextures.delete(t);
    },
    createTextureView: (tex: object, desc?: unknown) => ({ id: nextId++, tex, desc }),
    bindGroupLayouts: {
      getOrCreate: async (desc: unknown) => ({ layout: { id: nextId++, desc } }),
    },
    pipelineLayouts: {
      getOrCreate: async (groups: unknown) => ({ layout: { id: nextId++, groups } }),
    },
    shaderCompiler: {
      acquireModule: async (desc: unknown) => {
        const m = { id: nextId++, desc };
        liveModules.add(m);
        return m;
      },
      release: (m: object) => {
        liveModules.delete(m);
      },
    },
    pipelineCompiler: {
      acquireCompute: async (desc: unknown) => {
        const p = { id: nextId++, pipeline: { id: nextId++ }, desc };
        livePipelines.add(p);
        return p;
      },
      release: (p: object) => {
        livePipelines.delete(p);
      },
    },
  } as unknown as WebGPUBackend;

  const encoder = {
    beginComputePass: () => ({
      setPipeline: () => {},
      setBindGroup: () => {},
      dispatchWorkgroups: () => {
        computeDispatches++;
      },
      end: () => {},
    }),
  } as unknown as GPUCommandEncoder;

  return {
    backend,
    encoder,
    stats: () => ({
      liveBuffers: liveBuffers.size,
      liveTextures: liveTextures.size,
      livePipelines: livePipelines.size,
      liveModules: liveModules.size,
      bufferWrites,
      computeDispatches,
    }),
  };
}

it('packTerrainModifierUniforms encodes exaggeration, pages, clip rings and underwater flags within 64 KiB Core budget', () => {
  assert.ok(TERRAIN_MODIFIER_UNIFORM_BYTES <= 65536, 'fits Core 64 KiB uniform buffer limit');
  const raw = new ArrayBuffer(TERRAIN_MODIFIER_UNIFORM_BYTES);
  const f32 = new Float32Array(raw);
  const u32 = new Uint32Array(raw);
  assert.equal(f32.length, TERRAIN_MODIFIER_UNIFORM_WORDS);

  const prepared = prepareTerrainSurfaceModifiers({
    ellipsoid: Ellipsoid.WGS84,
    verticalExaggeration: 3.5,
    verticalExaggerationRelativeHeight: 100,
    modifications: readTerrainModificationsOptions({
      inverseClip: true,
      regions: [
        {
          id: 'hole',
          kind: 'clip',
          positionsDegrees: [
            [-112.12, 36.10],
            [-112.10, 36.10],
            [-112.10, 36.12],
            [-112.12, 36.12],
          ],
        },
        {
          id: 'pad',
          kind: 'flatten',
          positionsDegrees: [
            [-112.12, 36.10],
            [-112.10, 36.10],
            [-112.10, 36.12],
            [-112.12, 36.12],
          ],
          targetHeight: 1400,
          blendDistance: 100,
          fillColor: [0.5, 0.4, 0.3, 0.6],
        },
      ],
    }),
    underwater: readTerrainUnderwaterOptions({
      enabled: true,
      seaLevel: 500,
      maxDepth: 2500,
      bathymetricRamp: true,
      contourInterval: 100,
      fogEnabled: true,
      fogDensity: 0.001,
    }),
  });

  // seaEff = 100 + (500 - 100) * 3.5 = 1500; camera at 1200 < 1500 => cameraUnderwater bit set!
  packTerrainModifierUniforms(f32, u32, prepared, 1200);
  assert.equal(f32[0], 3.5);
  assert.equal(f32[1], 100);
  assert.equal(f32[2], 500);
  assert.equal(f32[3], 1500);
  assert.equal(u32[4], 1); // 1 clustered ROI page
  assert.equal(u32[5], 1); // 1 analytic clip region
  assert.equal(u32[6], 1); // inverseClip = true
  assert.equal(u32[7], 1 | 2 | 4 | 8); // enabled | ramp | fog | cameraUnderwater
  assert.equal(f32[11], 2500);
  assert.equal(f32[15], 100);
  assert.equal(f32[23], 1200);
});

it('TerrainModificationMap uses lazy dummy idle textures, bakes + reduces bounds on edit, reclaims on clear, and destroys cleanly', async () => {
  const { backend, encoder, stats } = createMockBackend();
  const map = await TerrainModificationMap.create(backend, Ellipsoid.WGS84);

  // Idle: 3 dummy textures, 0 compute dispatches.
  map.encodeUpdates(encoder);
  assert.equal(stats().liveTextures, 3);
  assert.equal(stats().computeDispatches, 0);
  const gen0 = map.resourceGeneration;

  // Apply 1 active ROI page -> allocates 3 active array textures, bakes + builds 8-mip bounds pyramid.
  const active = prepareTerrainSurfaceModifiers({
    ellipsoid: Ellipsoid.WGS84,
    verticalExaggeration: 2.0,
    verticalExaggerationRelativeHeight: 0,
    modifications: readTerrainModificationsOptions({
      regions: [
        {
          id: 'pit',
          kind: 'excavate',
          mode: 'relative',
          depth: 200,
          positionsDegrees: [
            [-112.12, 36.10],
            [-112.10, 36.10],
            [-112.10, 36.12],
            [-112.12, 36.12],
          ],
          blendDistance: 80,
        },
      ],
    }),
    underwater: readTerrainUnderwaterOptions({ enabled: true, seaLevel: 0 }),
  });
  map.applyModifiers(active, true, -200);
  assert.ok(map.resourceGeneration > gen0);
  assert.equal(stats().liveTextures, 6); // 3 dummy + 3 active
  map.encodeUpdates(encoder);
  // 1 bake + 1 mip0 + 7 cascaded mip reductions = 9 dispatches.
  assert.equal(stats().computeDispatches, 9);

  // Steady frame performs 0 compute dispatches.
  map.encodeUpdates(encoder);
  assert.equal(stats().computeDispatches, 9);

  // Camera altitude unchanged -> 0 writes; changed -> 1 header write.
  const writesBefore = stats().bufferWrites;
  map.updateCameraAltitude(-200);
  assert.equal(stats().bufferWrites, writesBefore);
  map.updateCameraAltitude(-450);
  assert.equal(stats().bufferWrites, writesBefore + 1);

  // Clear edits -> retires active textures transactionally only on settle(true).
  const cleared = prepareTerrainSurfaceModifiers({
    ellipsoid: Ellipsoid.WGS84,
    verticalExaggeration: 1,
    verticalExaggerationRelativeHeight: 0,
  });
  map.applyModifiers(cleared, true, 100);
  assert.equal(stats().liveTextures, 6); // Still retained until settle(true)!
  map.settle(false);
  assert.equal(stats().liveTextures, 6);
  map.settle(true);
  assert.equal(stats().liveTextures, 3); // Reclaimed back to dummy!

  // Zero-leak destroy.
  map.destroy();
  assert.equal(stats().liveBuffers, 0);
  assert.equal(stats().liveTextures, 0);
  assert.equal(stats().livePipelines, 0);
  assert.equal(stats().liveModules, 0);
});
