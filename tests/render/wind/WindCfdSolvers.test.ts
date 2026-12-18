import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  normalizeWindFieldConfiguration,
  readSceneWindRuntimeSnapshot,
  SCENE_WIND_UNIFORM_BYTES,
} from '../../../src/shared/wind/WindFieldProtocol.js';
import {
  readSceneCommand,
  readSceneReply,
  SCENE_PROTOCOL_VERSION,
} from '../../../src/shared/protocol/SceneProtocol.js';
import { buildInitialTangentBasis } from '../../../src/shared/wind/WindMath.js';
import {
  SceneWindHub,
  type SceneWindGpuBackend,
  type SceneWindVolumeEndpoints,
} from '../../../src/render/features/wind/SceneWindHub.js';
import {
  rasterizeObstacles2D,
  URBAN_2D_GRID_N,
  UrbanWind2DSolver,
} from '../../../src/render/features/wind/cfd/UrbanWind2DSolver.js';
import {
  CLIPMAP_ATLAS_SPLIT_NZ0,
  CLIPMAP_ATLAS_TOTAL_NZ,
  CLIPMAP_L0_CELL_M,
  CLIPMAP_L0_DIMS,
  CLIPMAP_L1_CELL_M,
  CLIPMAP_L1_DIMS,
  ClipmapWind3DSolver,
  computeSnappedInnerOrigin,
  rasterizeObstacles3D,
} from '../../../src/render/features/wind/cfd/ClipmapWind3DSolver.js';
import {
  buildHubEnuRelativeViewProjection,
  buildHubEnuViewProjection,
  WindSlice2DPass,
} from '../../../src/render/features/wind/visualization/WindSlice2DPass.js';
import { WindStreamlinePass } from '../../../src/render/features/wind/visualization/WindStreamlinePass.js';

const savedGlobals: Record<string, PropertyDescriptor | undefined> = {};

function installWebGpuStubs(): void {
  const stubs: Record<string, unknown> = {
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUBufferUsage: { COPY_DST: 8, UNIFORM: 64, STORAGE: 128 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8 },
  };
  for (const [k, v] of Object.entries(stubs)) {
    savedGlobals[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
}

function restoreWebGpuStubs(): void {
  for (const [k, desc] of Object.entries(savedGlobals)) {
    if (desc === undefined) {
      Reflect.deleteProperty(globalThis, k);
    } else {
      Object.defineProperty(globalThis, k, desc);
    }
  }
}

interface MockFullGpuCounters {
  buffersLive: number;
  texturesLive: number;
  samplersLive: number;
  bindGroupCreates: number;
  computeDispatches: number;
  renderDraws: number;
}

function createFullMockGpu(): {
  readonly backend: SceneWindGpuBackend;
  readonly counters: MockFullGpuCounters;
  readonly createEncoder: () => GPUCommandEncoder;
  readonly createRenderPass: () => GPURenderPassEncoder;
} {
  const counters: MockFullGpuCounters = {
    buffersLive: 0,
    texturesLive: 0,
    samplersLive: 0,
    bindGroupCreates: 0,
    computeDispatches: 0,
    renderDraws: 0,
  };
  const liveBuffers = new Set<unknown>();
  const liveTextures = new Set<unknown>();
  const liveSamplers = new Set<unknown>();

  const device = {
    createShaderModule(desc: GPUShaderModuleDescriptor) {
      return {
        label: desc.label,
        async getCompilationInfo() {
          return { messages: [] };
        },
      } as unknown as GPUShaderModule;
    },
    createBindGroupLayout(desc: GPUBindGroupLayoutDescriptor) {
      return { kind: 'bgl', desc } as unknown as GPUBindGroupLayout;
    },
    createPipelineLayout(desc: GPUPipelineLayoutDescriptor) {
      return { kind: 'pl', desc } as unknown as GPUPipelineLayout;
    },
    async createComputePipelineAsync(desc: GPUComputePipelineDescriptor) {
      return { kind: 'cp', desc } as unknown as GPUComputePipeline;
    },
    async createRenderPipelineAsync(desc: GPURenderPipelineDescriptor) {
      return { kind: 'rp', desc } as unknown as GPURenderPipeline;
    },
    createBindGroup(desc: GPUBindGroupDescriptor) {
      counters.bindGroupCreates += 1;
      return { kind: 'bg', desc } as unknown as GPUBindGroup;
    },
    queue: {
      writeBuffer() {},
      writeTexture() {},
    },
  } as unknown as GPUDevice;

  const backend: SceneWindGpuBackend = {
    device,
    createBufferResource(desc) {
      const buf = { kind: 'buf', desc } as unknown as GPUBuffer;
      liveBuffers.add(buf);
      counters.buffersLive = liveBuffers.size;
      return buf;
    },
    releaseBufferResource(buf) {
      assert.equal(liveBuffers.delete(buf), true, 'Double-free or foreign buffer release');
      counters.buffersLive = liveBuffers.size;
    },
    createTextureResource(desc) {
      const tex = { kind: 'tex', desc } as unknown as GPUTexture;
      liveTextures.add(tex);
      counters.texturesLive = liveTextures.size;
      return tex;
    },
    createTextureView(tex, desc) {
      return { kind: 'view', tex, desc } as unknown as GPUTextureView;
    },
    releaseTextureResource(tex) {
      assert.equal(liveTextures.delete(tex), true, 'Double-free or foreign texture release');
      counters.texturesLive = liveTextures.size;
    },
    createSamplerResource(desc) {
      const s = { kind: 'sampler', desc } as unknown as GPUSampler;
      liveSamplers.add(s);
      counters.samplersLive = liveSamplers.size;
      return s;
    },
    releaseSamplerResource(s) {
      assert.equal(liveSamplers.delete(s), true, 'Double-free or foreign sampler release');
      counters.samplersLive = liveSamplers.size;
    },
  };

  const createEncoder = (): GPUCommandEncoder =>
    ({
      beginComputePass() {
        return {
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups() {
            counters.computeDispatches += 1;
          },
          end() {},
        };
      },
    }) as unknown as GPUCommandEncoder;

  const createRenderPass = (): GPURenderPassEncoder =>
    ({
      setPipeline() {},
      setBindGroup() {},
      draw() {
        counters.renderDraws += 1;
      },
    }) as unknown as GPURenderPassEncoder;

  return { backend, counters, createEncoder, createRenderPass };
}

beforeEach(installWebGpuStubs);
afterEach(restoreWebGpuStubs);

describe('SceneWindHub 288B ABI, display lag, macroWindView isolation, and 3-slot BindGroup reuse', () => {
  it('enforces 1-interval display lag, isolates macroWindView from local Atlas, and reuses 3-slot BindGroups with 0 steady-state creates', () => {
    assert.equal(SCENE_WIND_UNIFORM_BYTES, 288);
    const { backend, counters } = createFullMockGpu();
    const hub = new SceneWindHub(backend);
    hub.configure({ enabled: true, qualityTier: 'disaster-clipmap-3d' });

    const views = [
      { id: 'slotA' } as unknown as GPUTextureView,
      { id: 'slotB' } as unknown as GPUTextureView,
      { id: 'slotC' } as unknown as GPUTextureView,
    ] as const;

    // Publish dual endpoints t0=10, t1=12 -> at reqTime=13, 1-interval lag gives displayTime=11 (alpha=0.5, NOT pinned at 1.0!)
    hub.setExternalVolumeEndpoints({
      mode: 'disaster-clipmap-3d',
      view0: views[0],
      view1: views[1],
      cellSizeM: 4,
      outerMinEnuM: [-512, -512, 0],
      outerExtentM: [1024, 1024, 768],
      innerMinEnuM: [-128, -128, 0],
      innerExtentM: [256, 256, 640],
      atlasSplitNz0: 80,
      atlasTotalNz: 128,
      t0Seconds: 10,
      t1Seconds: 12,
      topologyGeneration: 1,
      sourceKind: 'gpu-cfd',
    });
    const topoBefore = hub.getSnapshot().topologyGeneration;
    hub.beginFrame(13.0);
    hub.writeConsumerUniform('TestConsumer', 'compute');
    hub.settle(true);

    const snap = hub.getSnapshot();
    assert.equal(
      snap.displayTimeSeconds,
      11.0,
      'Display time must lag by 1 publish interval for true interpolation'
    );
    assert.equal(snap.activeMode, 'disaster-clipmap-3d');

    // macroWindView MUST stay isolated from local 3D Atlas!
    assert.notEqual(hub.macroWindView, views[0]);
    assert.notEqual(hub.macroWindView, views[1]);

    // Rotate through AB -> BC -> CA -> AB -> BC -> CA (same topologyGeneration=1):
    // First full cycle warms 3 BindGroups, second cycle MUST create 0 new BindGroups & keep topologyGeneration unchanged.
    const pairs: readonly (readonly [number, number])[] = [
      [1, 2],
      [2, 0],
      [0, 1],
    ];
    for (let cycle = 0; cycle < 2; cycle++) {
      const createsAtCycleStart = counters.bindGroupCreates;
      for (const [i0, i1] of pairs) {
        hub.setExternalVolumeEndpoints({
          mode: 'disaster-clipmap-3d',
          view0: views[i0]!,
          view1: views[i1]!,
          cellSizeM: 4,
          outerMinEnuM: [-512, -512, 0],
          outerExtentM: [1024, 1024, 768],
          t0Seconds: 12 + cycle * 6,
          t1Seconds: 14 + cycle * 6,
          topologyGeneration: 1,
          sourceKind: 'gpu-cfd',
        });
        hub.beginFrame(15 + cycle * 6);
        hub.writeConsumerUniform('TestConsumer', 'compute');
        hub.settle(true);
      }
      if (cycle === 1) {
        assert.equal(
          counters.bindGroupCreates,
          createsAtCycleStart,
          'Second 3-slot rotation must create 0 BindGroups'
        );
      }
    }
    assert.equal(
      hub.getSnapshot().topologyGeneration,
      topoBefore,
      'Routine slot rotation must not bump topologyGeneration'
    );

    hub.destroy();
    assert.equal(counters.buffersLive, 0);
    assert.equal(counters.texturesLive, 0);
    assert.equal(counters.samplersLive, 0);
  });
});

describe('UrbanWind2DSolver (256x256x1 + building heights + deterministic sleep)', () => {
  it('distinguishes 15m podium vs 528m tower heights and preserves open narrow canyons in coarse MG pyramid', () => {
    const cfg = normalizeWindFieldConfiguration({
      enabled: true,
      qualityTier: 'urban-2d',
      obstacles: [
        // 15m low podium on west side
        { id: 'podium', centerEnuM: [-80, 0, 7.5], halfExtentsM: [20, 20, 7.5] },
        // 528m China Zun tower at center
        { id: 'china-zun', centerEnuM: [0, 0, 264], halfExtentsM: [30, 30, 264] },
        // Parallel tower separated by 8m street canyon (2 cells wide)
        { id: 'neighbor', centerEnuM: [68, 0, 120], halfExtentsM: [30, 30, 120] },
      ],
    });
    const rast = rasterizeObstacles2D(cfg.obstacles, URBAN_2D_GRID_N, -512, -512, 4, 0, 2);
    assert.equal(rast.solidPyramid.length, 6);

    const idx = (xM: number, yM: number): number => {
      const ix = Math.floor((xM + 512) / 4);
      const iy = Math.floor((yM + 512) / 4);
      return iy * URBAN_2D_GRID_N + ix;
    };
    assert.equal(rast.heightField[idx(-80, 0)], 15);
    assert.equal(rast.heightField[idx(0, 0)], 528);
    assert.equal(rast.heightField[idx(34, 0)], 0, '8m street canyon between towers must remain open air');
    assert.equal(rast.solidPyramid[0]![idx(34, 0)], 0);
    assert.equal(rast.solidPyramid[0]![idx(0, 0)], 1);
  });

  it('converges within deterministic budget, sleeps at 0 dispatch, rolls back on settle(false), and leaks 0 GPU resources', async () => {
    const { backend, counters, createEncoder } = createFullMockGpu();
    const solver = new UrbanWind2DSolver(backend, { convergenceBudgetSteps: 3 });
    await solver.prepare();

    const cfg = normalizeWindFieldConfiguration({
      enabled: true,
      qualityTier: 'urban-2d',
      customWind: { enabled: true, speedMps: 12, headingDegrees: 90 },
      obstacles: [{ id: 'tower', centerEnuM: [0, 0, 264], halfExtentsM: [30, 30, 264] }],
    });
    const basis = buildInitialTangentBasis(cfg.anchorEcef);
    const parentWind: readonly [number, number, number] = [
      basis.east[0] * 12,
      basis.east[1] * 12,
      basis.east[2] * 12,
    ];

    // Step 1: rejected submit -> must roll back completely!
    solver.beginFrame(createEncoder(), 1.0, cfg, basis, parentWind);
    assert.ok(solver.lastFrameDispatches > 0);
    solver.settle(false);
    assert.equal(solver.publication, undefined);

    // Steps 1..3 accepted -> initial publishes homogeneous V0 === V1, step 3 enters sleep
    for (let i = 1; i <= 3; i++) {
      solver.beginFrame(createEncoder(), 1.0 + i * 0.1, cfg, basis, parentWind);
      assert.ok(solver.lastFrameDispatches > 0);
      solver.settle(true);
      if (i === 1) {
        const pub = solver.publication as unknown as SceneWindVolumeEndpoints | undefined;
        assert.ok(pub !== undefined);
        assert.equal(pub.view0, pub.view1, 'Initial publish must bind V0 === V1');
      }
    }
    assert.equal(solver.sleeping, true);
    assert.equal(solver.remainingBudgetSteps, 0);

    // Step 4 while sleeping -> strictly 0 CFD compute dispatches!
    const dispatchesBeforeSleep = counters.computeDispatches;
    solver.beginFrame(createEncoder(), 2.0, cfg, basis, parentWind);
    solver.settle(true);
    assert.equal(solver.lastFrameDispatches, 0);
    assert.equal(counters.computeDispatches, dispatchesBeforeSleep);

    // Changing wind wakes solver cleanly
    const fasterWind: readonly [number, number, number] = [
      basis.east[0] * 25,
      basis.east[1] * 25,
      basis.east[2] * 25,
    ];
    solver.beginFrame(createEncoder(), 2.1, cfg, basis, fasterWind);
    assert.ok(solver.lastFrameDispatches > 0);
    solver.settle(true);
    assert.equal(solver.sleeping, false);

    solver.destroy();
    assert.equal(counters.buffersLive, 0);
    assert.equal(counters.texturesLive, 0);
    assert.equal(counters.samplersLive, 0);
  });
});

describe('ClipmapWind3DSolver (64x64x80 L0 + 64x64x48 L1, 4:4:2 ratio, 16m snapping, 8-slice rollback)', () => {
  it('enforces 640m L0 height margin above 528m tower, exact 4:4:2 ratio, and 16m clamped Grid Snapping', () => {
    assert.deepEqual(CLIPMAP_L0_DIMS, [64, 64, 80]);
    assert.deepEqual(CLIPMAP_L1_DIMS, [64, 64, 48]);
    assert.equal(
      CLIPMAP_L0_DIMS[2] * CLIPMAP_L0_CELL_M[2],
      640,
      'L0 must give 112m headroom above 528m China Zun'
    );
    assert.equal(CLIPMAP_L1_CELL_M[0] / CLIPMAP_L0_CELL_M[0], 4);
    assert.equal(CLIPMAP_L1_CELL_M[1] / CLIPMAP_L0_CELL_M[1], 4);
    assert.equal(CLIPMAP_L1_CELL_M[2] / CLIPMAP_L0_CELL_M[2], 2);
    assert.equal(CLIPMAP_ATLAS_SPLIT_NZ0 + CLIPMAP_L1_DIMS[2], CLIPMAP_ATLAS_TOTAL_NZ);

    // 16m snapping & safety clamp inside L1 (32m margin from L1 outer walls)
    const snapCenter = computeSnappedInnerOrigin([7, -9, 0], 10);
    assert.deepEqual(snapCenter, [-128, -144, 10]);
    assert.equal(Math.abs(snapCenter[0] % 16), 0);
    assert.equal(Math.abs(snapCenter[1] % 16), 0);

    const snapEdge = computeSnappedInnerOrigin([9999, -9999, 0], 0);
    assert.equal(snapEdge[0], 224); // 512 - 32 - 256
    assert.equal(snapEdge[1], -480); // -512 + 32

    const cfg = normalizeWindFieldConfiguration({
      enabled: true,
      qualityTier: 'disaster-clipmap-3d',
      obstacles: [{ id: 'china-zun', centerEnuM: [0, 0, 264], halfExtentsM: [30, 30, 264] }],
    });
    const rastL0 = rasterizeObstacles3D(
      cfg.obstacles,
      CLIPMAP_L0_DIMS,
      [-128, -128, 0],
      CLIPMAP_L0_CELL_M,
      5
    );
    assert.equal(rastL0.solidPyramid.length, 5);
    assert.equal(rastL0.solidPyramid[4]!.length, 4 * 4 * 5);
    assert.ok(rastL0.solidCellCount > 10_000);
  });

  it('executes 8-frame time-slicing with settle(false) rollback and Hub auto-reclaims 3D VRAM on exit to urban-2d', async () => {
    const { backend, counters, createEncoder } = createFullMockGpu();
    const solver = new ClipmapWind3DSolver(backend, { slicesPerFrame: 1 });
    await solver.prepare();

    const cfg = normalizeWindFieldConfiguration({
      enabled: true,
      qualityTier: 'disaster-clipmap-3d',
      customWind: { enabled: true, speedMps: 20, headingDegrees: 45 },
      obstacles: [{ id: 'china-zun', centerEnuM: [0, 0, 264], halfExtentsM: [30, 30, 264] }],
    });
    const basis = buildInitialTangentBasis(cfg.anchorEcef);
    const parentWind: readonly [number, number, number] = [
      basis.east[0] * 20,
      basis.east[1] * 20,
      basis.east[2] * 20,
    ];

    // Advance slices 0..2
    for (let s = 0; s < 3; s++) {
      solver.beginFrame(createEncoder(), 1.0 + s * 0.01, cfg, basis, parentWind);
      solver.settle(true);
    }
    assert.equal(solver.currentSliceIndex, 3);
    assert.equal(solver.publication, undefined, 'Must not publish partial Atlas before slice 7 completes');

    // Reject slice 3 -> must NOT advance slice index!
    solver.beginFrame(createEncoder(), 1.04, cfg, basis, parentWind);
    solver.settle(false);
    assert.equal(solver.currentSliceIndex, 3);

    // Finish slices 3..7 -> publishes homogeneous V0 === V1 Z-Atlas (80 + 48 = 128)
    for (let s = 3; s < 8; s++) {
      solver.beginFrame(createEncoder(), 1.05 + s * 0.01, cfg, basis, parentWind);
      solver.settle(true);
    }
    assert.equal(solver.currentSliceIndex, 0);
    const pub3d = solver.publication as unknown as SceneWindVolumeEndpoints | undefined;
    assert.ok(pub3d !== undefined);
    assert.equal(pub3d.mode, 'disaster-clipmap-3d');
    assert.equal(pub3d.view0, pub3d.view1);
    assert.equal(pub3d.atlasSplitNz0, 80);
    assert.equal(pub3d.atlasTotalNz, 128);

    solver.destroy();
    assert.equal(counters.buffersLive, 0);
    assert.equal(counters.texturesLive, 0);
    assert.equal(counters.samplersLive, 0);

    // Auto-managed Hub mode switch: disaster-clipmap-3d -> urban-2d reclaims 3D VRAM automatically!
    const hub = new SceneWindHub(backend, undefined, { autoManageSolvers: true });
    hub.configure({ enabled: true, qualityTier: 'disaster-clipmap-3d' });
    await hub.prepareActiveSolver();
    const buffersIn3D = counters.buffersLive;
    assert.ok(buffersIn3D > 50, '3D Clipmap solver should allocate MG + velocity buffers');

    hub.configure({ qualityTier: 'urban-2d' });
    await hub.prepareActiveSolver();
    assert.ok(counters.buffersLive < buffersIn3D, 'Switching to urban-2d must reclaim 3D solver buffers');

    hub.destroy();
    assert.equal(counters.buffersLive, 0);
    assert.equal(counters.texturesLive, 0);
    assert.equal(counters.samplersLive, 0);
  });
});

describe('WindSlice2DPass & WindStreamlinePass visualization passes', () => {
  it('builds Float64->Float32 Hub-ENU ViewProj and runs slice + streamline lifecycle with 0 GPU leaks', async () => {
    const { backend, counters, createEncoder, createRenderPass } = createFullMockGpu();
    const hub = new SceneWindHub(backend);
    hub.configure({
      enabled: true,
      qualityTier: 'analytical-b',
      anchorEcef: [6_378_137, 0, 0],
      visualization: {
        sliceEnabled: true,
        sliceAxis: 'xy',
        sliceOffsetM: 30,
        streamlinesEnabled: true,
        streamlineCount: 256,
        minSpeedMps: 3,
        maxSpeedMps: 42,
      },
    });
    hub.beginFrame(1.0);
    hub.settle(true);

    // Identity VP shifted by -anchorEcef should map Hub ENU (0,0,0) -> (0,0,0,1)
    const vpEcef = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -6_378_137, 0, 0, 1]);
    const vpEnu = new Float32Array(16);
    buildHubEnuViewProjection(vpEcef, hub.configuration.anchorEcef, hub.basis, vpEnu);
    assert.ok(Math.abs(vpEnu[12]!) < 1e-4 && Math.abs(vpEnu[13]!) < 1e-4 && Math.abs(vpEnu[14]!) < 1e-4);

    // Camera-relative Float64 subtraction eliminates 6.37e6m ECEF cancellation cleanly
    const relVp = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const vpEnuRel = new Float32Array(16);
    buildHubEnuRelativeViewProjection(
      relVp,
      { x: 6_378_137 + 10, y: -20, z: 30 },
      hub.configuration.anchorEcef,
      hub.basis,
      vpEnuRel
    );
    assert.ok(
      Math.abs(vpEnuRel[12]! + 10) < 1e-4 &&
        Math.abs(vpEnuRel[13]! - 20) < 1e-4 &&
        Math.abs(vpEnuRel[14]! + 30) < 1e-4
    );

    // SceneWindHub inspectSnapshot + SceneProtocol configureWind / inspectWind round-trip
    const snap = readSceneWindRuntimeSnapshot(hub.inspectSnapshot());
    assert.equal(snap.enabled, true);
    assert.equal(snap.qualityTier, 'analytical-b');
    const cmd = readSceneCommand({
      type: 'configureWind',
      version: SCENE_PROTOCOL_VERSION,
      requestId: 1,
      configuration: {
        enabled: true,
        qualityTier: 'disaster-clipmap-3d',
        visualization: { sliceEnabled: true, streamlinesEnabled: true, minSpeedMps: 6, maxSpeedMps: 80 },
      },
    });
    assert.equal(cmd.type, 'configureWind');
    const inspectCmd = readSceneCommand({
      type: 'inspectWind',
      version: SCENE_PROTOCOL_VERSION,
      requestId: 2,
    });
    assert.equal(inspectCmd.type, 'inspectWind');
    const resetCmd = readSceneCommand({
      type: 'resetWindStreamlines',
      version: SCENE_PROTOCOL_VERSION,
      requestId: 3,
    });
    assert.equal(resetCmd.type, 'resetWindStreamlines');
    assert.ok(typeof readSceneReply === 'function');

    const slicePass = new WindSlice2DPass(backend, hub);
    await slicePass.prepare('bgra8unorm', 'depth32float');
    const drewSlice = slicePass.encodeIntoPass(createRenderPass(), hub.configuration.visualization, {
      viewProjEnuColMajor: vpEnu,
      colorFormat: 'bgra8unorm',
      depthFormat: 'depth32float',
    });
    assert.equal(drewSlice, true);

    const streamlinePass = new WindStreamlinePass(backend, hub);
    await streamlinePass.prepare('bgra8unorm', 'depth32float', 256);
    assert.equal(streamlinePass.allocatedStreamlineCount, 256);
    const stepped = streamlinePass.encodeStep(createEncoder(), 0.016, hub.configuration.visualization);
    assert.equal(stepped, true);
    const drewRibbons = streamlinePass.encodeRender(createRenderPass(), hub.configuration.visualization, {
      viewProjEnuColMajor: vpEnu,
      cameraPosEnu: [0, -200, 100],
      colorFormat: 'bgra8unorm',
      depthFormat: 'depth32float',
    });
    assert.equal(drewRibbons, true);
    assert.equal(counters.renderDraws, 2);

    slicePass.destroy();
    streamlinePass.destroy();
    hub.destroy();
    assert.equal(counters.buffersLive, 0);
    assert.equal(counters.texturesLive, 0);
    assert.equal(counters.samplersLive, 0);
  });
});
