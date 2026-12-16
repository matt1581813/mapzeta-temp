import assert from 'node:assert/strict';
import test from 'node:test';
import { BoundingSphere, Cartesian3, Matrix4 } from '@cesium/core';
import {
  buildFeatureUniformLayout,
  FEATURE_MATERIAL_OPAQUE,
  FEATURE_MATERIAL_TRANSLUCENT,
  packFeatureTransformUniforms,
  readFeatureBoundsPolicy,
  readFeatureTransformProgramOptions,
  readFeatureTransformProgramRuntimeSnapshot,
  readNormalizedFeatureTransformProgramOptions,
} from '../../../src/shared/protocol/FeatureTransformProgramProtocol.js';
import {
  readSceneCommand,
  readSceneReply,
  SCENE_PROTOCOL_VERSION,
} from '../../../src/shared/protocol/SceneProtocol.js';
import {
  assembleFeatureTransformShader,
  FeatureTransformCompilationError,
  mapTemplateLineToUserDiagnostic,
  validateUserFeatureWgsl,
} from '../../../src/render/features/virtualGeometry/unified/FeatureTransformShaderCompiler.js';
import { NaniteFeatureStylePool } from '../../../src/render/features/virtualGeometry/unified/NaniteFeatureStylePool.js';
import { NaniteFeatureTransformPass } from '../../../src/render/features/virtualGeometry/unified/NaniteFeatureTransformPass.js';
import { NanitePagePool } from '../../../src/render/features/virtualGeometry/unified/NanitePagePool.js';
import { NaniteSceneTable } from '../../../src/render/features/virtualGeometry/unified/NaniteSceneTable.js';
import { GltfFeatureTransformPass } from '../../../src/render/features/model/GltfFeatureTransformPass.js';
import { TileGpuResidency } from '../../../src/render/features/virtualGeometry/mztt/TileGpuResidency.js';
import type { NativeLodDirectory } from '../../../src/shared/nanite/NativeLodDirectory.js';
import type { Camera } from '../../../src/render/scene/Camera.js';
import type { FrameView } from '../../../src/render/pipeline/contracts/FrameView.js';
import { createNativeGeometryBackingFixture } from '../nativeGeometryBackingFixture.js';

test('FeatureTransformProgramProtocol packs std140 uniforms, validates bounds policies, and round-trips SceneProtocol commands', () => {
  const layout = buildFeatureUniformLayout({
    strength: 'f32',
    count: 'u32',
    dir: 'vec3f',
    tint: 'vec4f',
    delta: 'i32',
    pair: 'vec2f',
  });
  // f32@0 (4B), u32@4 (4B), vec3f@16 (12B), vec4f@32 (16B), i32@48 (4B), vec2f@56 (8B) -> 64B
  assert.equal(layout.byteLength, 64);
  assert.equal(layout.fields[0]!.byteOffset, 0);
  assert.equal(layout.fields[1]!.byteOffset, 4);
  assert.equal(layout.fields[2]!.byteOffset, 16);
  assert.equal(layout.fields[3]!.byteOffset, 32);
  assert.equal(layout.fields[4]!.byteOffset, 48);
  assert.equal(layout.fields[5]!.byteOffset, 56);

  const bytes = packFeatureTransformUniforms(layout, {
    strength: 12.5,
    count: 7,
    dir: [1, -2, 3],
    tint: [0.25, 0.5, 0.75, 1.0],
    delta: -42,
    pair: [3.5, -1.5],
  });
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(dv.getFloat32(0, true), 12.5);
  assert.equal(dv.getUint32(4, true), 7);
  assert.equal(dv.getFloat32(16, true), 1);
  assert.equal(dv.getFloat32(20, true), -2);
  assert.equal(dv.getFloat32(24, true), 3);
  assert.equal(dv.getFloat32(32, true), 0.25);
  assert.equal(dv.getInt32(48, true), -42);
  assert.equal(dv.getFloat32(56, true), 3.5);
  assert.equal(dv.getFloat32(60, true), -1.5);

  // Partial patch preserves untouched fields.
  const patched = packFeatureTransformUniforms(layout, { strength: 99.0 }, bytes);
  const pdv = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);
  assert.equal(pdv.getFloat32(0, true), 99.0);
  assert.equal(pdv.getInt32(48, true), -42);

  assert.deepEqual(readFeatureBoundsPolicy(undefined), { mode: 'refit' });
  assert.deepEqual(readFeatureBoundsPolicy('unbounded'), { mode: 'unbounded' });
  assert.deepEqual(readFeatureBoundsPolicy({ mode: 'bounded', maxDisplacementMeters: 500 }), {
    mode: 'bounded',
    maxDisplacementMeters: 500,
  });
  assert.throws(() => readFeatureBoundsPolicy({ mode: 'bounded', maxDisplacementMeters: -1 }), RangeError);
  assert.throws(() => buildFeatureUniformLayout({ _mz_bad: 'f32' }), TypeError);

  const norm = readFeatureTransformProgramOptions({
    id: 'shell-impact',
    wgsl: 'var o = defaultFeatureOutput(); o.translationWorld = vec3f(u.dist, 0.0, 0.0); return o;',
    uniforms: { dist: 'f32' },
    initialUniforms: { dist: 500 },
    originEcef: [1000, 2000, 3000],
    boundsPolicy: 'refit',
  });
  const cloneChecked = readNormalizedFeatureTransformProgramOptions(norm);
  assert.equal(cloneChecked.id, 'shell-impact');
  assert.deepEqual(cloneChecked.originEcef, [1000, 2000, 3000]);

  const cmd = readSceneCommand({
    version: SCENE_PROTOCOL_VERSION,
    requestId: 1,
    type: 'createModelFeatureTransformProgram',
    id: 1,
    options: norm,
  });
  assert.equal(cmd.type, 'createModelFeatureTransformProgram');

  const upd = readSceneCommand({
    version: SCENE_PROTOCOL_VERSION,
    requestId: 2,
    type: 'updateModelFeatureTransformProgram',
    id: 1,
    patch: {
      uniformBytes: norm.initialUniformBytes,
      originEcef: [1001, 2002, 3003],
      boundsPolicy: { mode: 'bounded', maxDisplacementMeters: 600 },
      enabled: true,
    },
  });
  assert.equal(upd.type, 'updateModelFeatureTransformProgram');
});

test('FeatureTransformShaderCompiler enforces WGSL safe subset and maps template errors back to exact user lines', () => {
  // Forbidden constructs must be caught with exact 1-based user line/column.
  const bad1 = validateUserFeatureWgsl('// @group(0) comment is fine\n/* loop { } */\n@group(0) @binding(1) var<storage, read> x: u32;', 'wgsl');
  assert.ok(bad1.some((d) => d.section === 'wgsl' && d.line === 3 && d.message.includes('@group')));
  assert.ok(bad1.some((d) => d.section === 'wgsl' && d.line === 3 && d.message.includes('@binding')));
  assert.ok(bad1.some((d) => d.section === 'wgsl' && d.line === 3 && d.message.includes('var<storage>')));

  const bad2 = validateUserFeatureWgsl('let x = _mz_arena[0];\nloop { break; }\nwhile (true) { break; }', 'wgsl');
  assert.ok(bad2.some((d) => d.line === 1 && d.message.includes('_mz_')));
  assert.ok(bad2.some((d) => d.line === 2 && d.message.includes('loop')));
  assert.ok(bad2.some((d) => d.line === 3 && d.message.includes('while (true)')));

  // Assemble valid program with helpers and multi-line body and verify exact line mapping.
  const opts = readFeatureTransformProgramOptions({
    id: 'tornado',
    helpersWgsl: 'fn helperA(x: f32) -> f32 {\n  return x * 2.0;\n}',
    wgsl: 'var o = defaultFeatureOutput();\nlet lift = helperA(u.power);\no.translationWorld = ctx.worldUp * lift;\nreturn o;',
    uniforms: { power: 'f32' },
    initialUniforms: { power: 50 },
  });
  const assembled = assembleFeatureTransformShader(opts);
  assert.equal(assembled.wrappedBody, true);
  assert.equal(assembled.helpersLineCount, 3);
  assert.equal(assembled.bodyLineCount, 4);

  const helperDiag = mapTemplateLineToUserDiagnostic(
    assembled,
    assembled.helpersStartLine + 1,
    10,
    'helper error'
  );
  assert.deepEqual(helperDiag, { section: 'helpers', line: 2, column: 10, message: 'helper error' });

  const bodyDiag = mapTemplateLineToUserDiagnostic(
    assembled,
    assembled.bodyStartLine + 2,
    5,
    'body error'
  );
  assert.deepEqual(bodyDiag, { section: 'wgsl', line: 3, column: 5, message: 'body error' });
});

test('NaniteFeatureTransformPass preserves previous custom program on compilation failure, runs root refit, and reuses all BindGroups', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  // Inject mock getCompilationInfo to test native compilation line mapping & atomic failure rollback.
  let failOnToken: string | undefined;
  const origCreateShaderModule = n.backend.device.createShaderModule.bind(n.backend.device);
  n.backend.device.createShaderModule = ((desc: GPUShaderModuleDescriptor) => {
    const mod = origCreateShaderModule(desc);
    const code = desc.code;
    (mod as unknown as { getCompilationInfo: () => Promise<GPUCompilationInfo> }).getCompilationInfo =
      async () => {
        if (failOnToken !== undefined && code.includes(failOnToken)) {
          const lines = code.split('\n');
          const idx = lines.findIndex((l) => l.includes(failOnToken!));
          return {
            messages: [
              {
                message: `undeclared symbol '${failOnToken}'`,
                type: 'error',
                lineNum: idx + 1,
                linePos: 3,
                offset: 0,
                length: failOnToken.length,
              },
            ],
          } as unknown as GPUCompilationInfo;
        }
        return { messages: [] } as unknown as GPUCompilationInfo;
      };
    return mod;
  }) as GPUDevice['createShaderModule'];

  const scene = NaniteSceneTable.create(n.backend, { maxBanks: 1 });
  const pool = new NaniteFeatureStylePool(n.backend);
  const pagePool = await NanitePagePool.create(n.backend, { maxBytes: 1024 * 1024, initialBanks: 1 });
  const pass = await NaniteFeatureTransformPass.create(n.backend);

  // Build 2-node hierarchy and verify trailing dynamic root slot allocation (nodeCount * 4 + 1 = 9 slots).
  const hierarchy = new Uint32Array(2 * 60);
  const hf = new Float32Array(hierarchy.buffer);
  hf[3] = 100;
  hierarchy[16 + 3] = (0x3c00 << 16) | 0x3c00;
  hierarchy[32 + 3] = 1;
  hierarchy[48] = 0xffffffff;
  hf[60 + 3] = 40;
  hierarchy[60 + 16 + 3] = (0x3c00 << 16) | 0x3c00;
  hierarchy[60 + 48] = 1;

  const clusterLod = new Uint32Array(5);
  const clf = new Float32Array(clusterLod.buffer);
  clf[3] = 40;
  clusterLod[4] = 0x3c00;

  const dir: NativeLodDirectory = {
    format: 'native-lod-directory-v2',
    engineCommit: 'test',
    resource: 's2-root-refit',
    vertexCount: 0,
    indexCount: 0,
    hierarchy,
    clusterLod,
    roots: [0],
    rootReferences: [],
    pageRanges: [0, 1],
    groups: [
      {
        pages: [0],
        parts: [{ page: 0, firstCluster: 0, numClusters: 1, leafCounter: 0, locations: [4] }],
        parents: [],
      },
    ],
    pages: [
      {
        byteLength: 256,
        dependencies: [],
        vertexBase: 0,
        indexBase: 0,
        vertexCount: 32,
        triangleCount: 16,
        clusters: [{ vertices: 32, triangles: 16, flags: 2, vertexBase: 0, indexBase: 0 }],
      },
    ],
  };

  const res1 = scene.registerResource(dir);
  const res2 = scene.registerResource(dir);
  const slot1 = scene.allocateResourceDynNodeBounds(res1);
  const slot2 = scene.allocateResourceDynNodeBounds(res2);
  assert.equal(slot1, 0);
  assert.equal(slot2, res1.nodeCount * 4 + 1, 'trailing root slot must be reserved after nodeCount * 4 child slots');
  scene.activateResourceDynNodeBounds(res1);

  const hdr = pool.allocateFeatureHeader(4);
  const mapOff = pool.allocateFeatureMap(4);
  const matOff = pool.allocateTransformTable(4);
  pool.updateFeatureHeader(hdr, mapOff, matOff, 0, 4);
  pool.flush();

  pass.ensureTile({
    modelId: 7,
    localCount: 4,
    headerWordOffset: hdr,
    transformTableWordOffset: matOff,
    components: [{ component: 0, modelMatrix: Matrix4.IDENTITY }],
  });
  pass.setPrecomputedFeatureBounds(7, new Uint32Array(4 * 8));
  pass.setTileRefitEdges(7, new Uint32Array([0]), 2);
  const rootsInfo = scene.getResourceRootsInfo(res1);
  assert.equal(rootsInfo.rootCount, 1);
  pass.registerTileRefitResource(7, {
    resourceSlot: res1.resourceSlot,
    dynSlotBase: slot1,
    nodeBaseWord: scene.getResourceNodeBase(res1),
    leafMetaWords: new Uint32Array([(4 | (1 << 20)) >>> 0]),
    firstEdge: 0,
    directory: dir,
    rootsWordRel: rootsInfo.rootsWordRel,
    rootCount: rootsInfo.rootCount,
  });

  // Activate valid program A.
  const progA = readFeatureTransformProgramOptions({
    id: 'progA',
    wgsl: 'var o = defaultFeatureOutput();\no.translationWorld = vec3f(u.dx, 0.0, 0.0);\nreturn o;',
    uniforms: { dx: 'f32' },
    initialUniforms: { dx: 500 },
    boundsPolicy: 'refit',
  });
  await pass.setCustomProgram(progA);
  assert.equal(pass.hasActiveCustomProgram, true);

  // Attempt to compile invalid program B (native error on line 2 of wgsl) -> must reject with line 2 and preserve progA.
  failOnToken = 'BAD_SYM_LINE2';
  const progB = readFeatureTransformProgramOptions({
    id: 'progB',
    wgsl: 'var o = defaultFeatureOutput();\nlet x = BAD_SYM_LINE2;\nreturn o;',
  });
  await assert.rejects(
    () => pass.setCustomProgram(progB),
    (err: unknown) => {
      assert.ok(err instanceof FeatureTransformCompilationError);
      assert.equal(err.diagnostics.length, 1);
      assert.equal(err.diagnostics[0]!.section, 'wgsl');
      assert.equal(err.diagnostics[0]!.line, 2);
      return true;
    }
  );
  failOnToken = undefined;
  assert.equal(pass.hasActiveCustomProgram, true, 'failed compile must leave prior program active');

  // Track dispatches & bind group creations.
  let dispatches = 0;
  let bgCreates = 0;
  const origBG = n.backend.device.createBindGroup.bind(n.backend.device);
  n.backend.device.createBindGroup = ((desc: GPUBindGroupDescriptor) => {
    bgCreates++;
    return origBG(desc);
  }) as GPUDevice['createBindGroup'];
  const makeEnc = () => {
    const enc = n.backend.device.createCommandEncoder();
    const origBegin = enc.beginComputePass.bind(enc);
    enc.beginComputePass = ((desc?: GPUComputePassDescriptor) => {
      const cp = origBegin(desc);
      const origDisp = cp.dispatchWorkgroups.bind(cp);
      cp.dispatchWorkgroups = ((x: number, y?: number, z?: number) => {
        dispatches++;
        origDisp(x, y, z);
      }) as GPUComputePassEncoder['dispatchWorkgroups'];
      return cp;
    }) as GPUCommandEncoder['beginComputePass'];
    return enc;
  };

  // Frame 1: 1 custom compute + 1 leaf refit + 1 internal refit + 1 root refit = 4 dispatches.
  scene.flush(makeEnc()).settle(true);
  dispatches = 0;
  bgCreates = 0;
  const changed1 = pass.encode(makeEnc(), pool, pagePool, undefined, [0, 0, 0], [0, 0, 1], 180, scene);
  assert.equal(changed1, true);
  assert.equal(dispatches, 4, 'custom compute + leaf + internal + root refit must emit 4 dispatches');
  assert.equal(bgCreates, 4);
  pass.settle(true);

  // Frame 2: update uniform without recompiling -> 4 dispatches with 0 new GPUBindGroups!
  const nextBytes = packFeatureTransformUniforms(progA.uniformLayout, { dx: 600 });
  assert.equal(pass.updateCustomProgram({ uniformBytes: nextBytes }), true);
  dispatches = 0;
  bgCreates = 0;
  const changed2 = pass.encode(makeEnc(), pool, pagePool, undefined, [0, 0, 0], [0, 0, 1], 180, scene);
  assert.equal(changed2, true);
  assert.equal(dispatches, 4);
  assert.equal(bgCreates, 0, 'updating custom program uniforms must reuse custom compute + leaf/internal/root refit bind groups');
  pass.settle(true);

  pass.clearCustomProgram();
  pass.unregisterTileRefitResource(7, res1.resourceSlot);
  pass.removeTile(7);
  pass.settle(true);
  pass.destroy();
  scene.unregisterResource(res1);
  scene.unregisterResource(res2);
  scene.destroy();
  pagePool.destroy();
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('TileGpuResidency keeps tiles resident under dynamic unbounded or expanded bounds even when static sphere is outside frustum', () => {
  const staticSphere = new BoundingSphere(new Cartesian3(0, 0, -500), 20);
  let installed = 0;
  let visibleCalls = 0;
  const residency = new TileGpuResidency(
    [staticSphere],
    async () => {
      installed++;
      return {
        placements: [],
        unified: true as const,
        setVisible() {
          visibleCalls++;
        },
        destroy() {},
      };
    },
    (err) => {
      throw err;
    },
    3000
  );

  let viewRev = 1;
  const mockCamera = {
    positionWC: new Cartesian3(0, 0, 0),
    directionWC: new Cartesian3(0, 0, 1),
    upWC: new Cartesian3(0, 1, 0),
    get frameView() {
      return { viewRevision: viewRev, projectionRevision: 1 } as unknown as FrameView;
    },
    frustum: {
      computeCullingVolume: () => ({
        // Only spheres reaching z >= 0 are inside the mock forward frustum.
        computeVisibility: (s: BoundingSphere) => (s.center.z + s.radius >= 0 ? 1 : -1),
      }),
    },
  } as unknown as Camera;

  // Static sphere at z=-500, r=20 is completely behind frustum -> not visible, not installed.
  residency.prepareFrame(mockCamera, mockCamera.frameView);
  assert.equal(residency.diagnostics.visible, 0);
  assert.equal(installed, 0);

  // Bounded expansion of 400m still behind (z=-500+420=-80 < 0), 500m reaches z=+20 -> visible!
  residency.setDynamicBoundsPolicy(400, false);
  residency.prepareFrame(mockCamera, mockCamera.frameView);
  assert.equal(residency.diagnostics.visible, 0);

  residency.setDynamicBoundsPolicy(500, false);
  residency.prepareFrame(mockCamera, mockCamera.frameView);
  assert.equal(residency.diagnostics.visible, 1);
  assert.equal(installed, 1);

  // Unbounded / refit mode keeps tile visible at any distance.
  residency.setDynamicBoundsPolicy(0, true);
  viewRev++;
  residency.prepareFrame(mockCamera, mockCamera.frameView);
  assert.equal(residency.diagnostics.visible, 1);

  // Resetting back to static bounds culls again cleanly.
  residency.setDynamicBoundsPolicy(0, false);
  residency.prepareFrame(mockCamera, mockCamera.frameView);
  assert.equal(residency.diagnostics.visible, 0);
  void visibleCalls;
});

test('GltfFeatureTransformPass executes custom FeatureTransformProgram, preserves old program on compile error, and reuses bind groups', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);
  if (typeof n.backend.device.queue.writeBuffer !== 'function') {
    (n.backend.device.queue as { writeBuffer: GPUQueue['writeBuffer'] }).writeBuffer = () => {};
  }

  const pass = await GltfFeatureTransformPass.create(n.backend);
  const posBuf = n.backend.createBufferResource({
    label: 'mock gltf custom pos',
    size: 36,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  pass.ensureModel(1, [
    {
      data: { geometry: 0 },
      geometry: { positions: posBuf, vertexCount: 3 },
      world: Matrix4.clone(Matrix4.IDENTITY),
      command: { positions: posBuf, indexCount: 3, indirect: undefined } as unknown as import('../../../src/render/gpu/IndexedDraw.js').IndexedDraw,
    },
  ]);

  const prog = readFeatureTransformProgramOptions({
    id: 'gltf-wave',
    wgsl: 'var o = defaultFeatureOutput(); o.translationWorld = vec3f(0.0, u.lift, 0.0); return o;',
    uniforms: { lift: 'f32' },
    initialUniforms: { lift: 25 },
  });
  await pass.setCustomProgram(prog);
  assert.equal(pass.hasActiveCustomProgram, true);

  // Static-subset violation must throw and preserve active program.
  await assert.rejects(
    () =>
      pass.setCustomProgram(
        readFeatureTransformProgramOptions({
          id: 'bad-gltf',
          wgsl: 'loop { break; } return defaultFeatureOutput();',
        })
      ),
    FeatureTransformCompilationError
  );
  assert.equal(pass.hasActiveCustomProgram, true);

  const enc1 = n.backend.device.createCommandEncoder();
  assert.equal(pass.encode(enc1, undefined, [0, 0, 0], [0, 0, 1], 180), true);
  pass.settle(true);

  let bgCreates = 0;
  const origBG = n.backend.device.createBindGroup.bind(n.backend.device);
  n.backend.device.createBindGroup = ((desc: GPUBindGroupDescriptor) => {
    bgCreates++;
    return origBG(desc);
  }) as GPUDevice['createBindGroup'];

  const nextBytes = packFeatureTransformUniforms(prog.uniformLayout, { lift: 80 });
  assert.equal(pass.updateCustomProgram({ uniformBytes: nextBytes, originEcef: [10, 20, 30] }), true);
  const enc2 = n.backend.device.createCommandEncoder();
  assert.equal(pass.encode(enc2, undefined, [0, 0, 0], [0, 0, 1], 180), true);
  assert.equal(bgCreates, 0, 'custom glTF uniform/origin update must reuse cached compute & vertex bind groups');
  pass.settle(true);

  pass.clearCustomProgram();
  pass.destroy();
  n.backend.releaseBufferResource(posBuf);
});

test('S3 stateful protocol, initWgsl/stepFeature line mapping, and demo WGSL reserved-word checks', () => {
  const opts = readFeatureTransformProgramOptions({
    id: 's3-shell',
    mode: 'stateful',
    stateVec4s: 3,
    fixedStepSeconds: 1 / 60,
    maxSubSteps: 4,
    maxDeltaSeconds: 0.05,
    autoSleep: true,
    wakeOnUniformChange: true,
    paused: false,
    helpersWgsl: 'fn falloff(d: f32, r: f32) -> f32 {\n  return clamp(1.0 - d / r, 0.0, 1.0);\n}',
    initWgsl: 'let z = 0.0;\nstate.s0 = vec4f(0.0, 0.0, z, 0.0);',
    wgsl: 'let dt = ctx.deltaTime;\nstate.s0 = state.s0 + vec4f(0.0, 0.0, dt, 0.0);\nout.translationWorld = state.s0.xyz;\nout.canSleep = 1u;',
    uniforms: { blastSeq: 'u32', blastRadius: 'f32' },
    initialUniforms: { blastSeq: 1, blastRadius: 80 },
  });
  assert.equal(opts.mode, 'stateful');
  assert.equal(opts.stateVec4s, 3);
  assert.equal(opts.autoSleep, true);
  assert.equal(opts.wakeOnUniformChange, true);

  const cloneChecked = readNormalizedFeatureTransformProgramOptions(opts);
  assert.equal(cloneChecked.mode, 'stateful');
  assert.equal(cloneChecked.stateVec4s, 3);
  assert.equal(cloneChecked.initWgsl, opts.initWgsl);

  assert.throws(
    () =>
      readFeatureTransformProgramOptions({
        mode: 'stateful',
        stateVec4s: 9,
        wgsl: 'out.canSleep = 1u;',
      }),
    RangeError
  );
  assert.throws(
    () =>
      readFeatureTransformProgramOptions({
        mode: 'stateful',
        maxSubSteps: 16,
        wgsl: 'out.canSleep = 1u;',
      }),
    RangeError
  );

  // SceneProtocol round-trip for paused / wake / resetState and inspectModelFeatureTransformProgram.
  const upd = readSceneCommand({
    version: SCENE_PROTOCOL_VERSION,
    requestId: 10,
    type: 'updateModelFeatureTransformProgram',
    id: 2,
    patch: { paused: true, wake: true, resetState: true },
  });
  assert.equal(upd.type, 'updateModelFeatureTransformProgram');
  const insp = readSceneCommand({
    version: SCENE_PROTOCOL_VERSION,
    requestId: 11,
    type: 'inspectModelFeatureTransformProgram',
    id: 2,
  });
  assert.equal(insp.type, 'inspectModelFeatureTransformProgram');

  const snap = readFeatureTransformProgramRuntimeSnapshot({
    id: 2,
    label: 's3-shell',
    mode: 'stateful',
    enabled: true,
    paused: false,
    sleepState: 'sleeping',
    simulationTick: 42,
    wakeRevision: 3,
    activeCount: 0,
    dispatchCount: 15,
    refitCount: 14,
  });
  assert.equal(snap?.sleepState, 'sleeping');
  assert.equal(snap?.simulationTick, 42);
  assert.equal(readFeatureTransformProgramRuntimeSnapshot(null), null);
  void readSceneReply;

  // Verify exact 1-based user line mapping for helpers, initWgsl, and stepFeature body.
  const assembled = assembleFeatureTransformShader(opts);
  assert.equal(assembled.mode, 'stateful');
  assert.equal(assembled.helpersLineCount, 3);
  assert.equal(assembled.initLineCount, 2);
  assert.equal(assembled.bodyLineCount, 4);
  assert.ok(assembled.code.includes('fn initStatefulFeatures'));
  assert.ok(assembled.code.includes('fn stepStatefulFeatures'));
  assert.ok(assembled.code.includes('fn repairStatefulMatrices'));
  assert.ok(assembled.code.includes('FEATURE_MATERIAL_TRANSLUCENT'));

  const initDiag = mapTemplateLineToUserDiagnostic(
    assembled,
    assembled.initStartLine + 1,
    7,
    'init line 2 error'
  );
  assert.deepEqual(initDiag, { section: 'init', line: 2, column: 7, message: 'init line 2 error' });

  const bodyDiag = mapTemplateLineToUserDiagnostic(
    assembled,
    assembled.bodyStartLine + 2,
    4,
    'step line 3 error'
  );
  assert.deepEqual(bodyDiag, { section: 'wgsl', line: 3, column: 4, message: 'step line 3 error' });
});

test('S3 NaniteFeatureTransformPass enforces settle(false) rollback, versioned out-of-order auto-sleep, and 0-dispatch sleeping', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  // Controllable pending MAP_READ readback queue so we can deterministically simulate out-of-order / delayed mapAsync.
  interface PendingReadback {
    activeCount: number;
    resolve: () => void;
    bytes: Uint32Array;
  }
  const pendingReadbacks: PendingReadback[] = [];
  const origCreateBuffer = n.backend.device.createBuffer.bind(n.backend.device);
  n.backend.device.createBuffer = ((desc: GPUBufferDescriptor) => {
    const buf = origCreateBuffer(desc);
    if ((desc.usage & GPUBufferUsage.MAP_READ) !== 0) {
      const storage = new Uint32Array(Math.max(4, Math.ceil(desc.size / 4)));
      (buf as unknown as { mapAsync: (mode: number, off?: number, size?: number) => Promise<void> }).mapAsync =
        () =>
          new Promise<void>((resolve) => {
            pendingReadbacks.push({
              activeCount: 0,
              resolve: () => {
                resolve();
              },
              bytes: storage,
            });
          });
      (buf as unknown as { getMappedRange: (off?: number, size?: number) => ArrayBuffer }).getMappedRange =
        () => storage.buffer;
      (buf as unknown as { unmap: () => void }).unmap = () => {};
    }
    return buf;
  }) as GPUDevice['createBuffer'];

  let clearBufferCalls = 0;
  let copyBufferCalls = 0;
  const dispatchLabels: string[] = [];
  const origCreateEncoder = n.backend.device.createCommandEncoder.bind(n.backend.device);
  n.backend.device.createCommandEncoder = (() => {
    const enc = origCreateEncoder();
    const origClear = enc.clearBuffer.bind(enc);
    const origCopy = enc.copyBufferToBuffer.bind(enc);
    const origBegin = enc.beginComputePass.bind(enc);
    enc.clearBuffer = ((...args: Parameters<GPUCommandEncoder['clearBuffer']>) => {
      clearBufferCalls++;
      return origClear(...args);
    }) as GPUCommandEncoder['clearBuffer'];
    enc.copyBufferToBuffer = ((...args: Parameters<GPUCommandEncoder['copyBufferToBuffer']>) => {
      copyBufferCalls++;
      return origCopy(...args);
    }) as GPUCommandEncoder['copyBufferToBuffer'];
    enc.beginComputePass = ((desc?: GPUComputePassDescriptor) => {
      if (desc?.label) {
        dispatchLabels.push(desc.label);
      }
      return origBegin(desc);
    }) as GPUCommandEncoder['beginComputePass'];
    return enc;
  }) as GPUDevice['createCommandEncoder'];

  const pool = new NaniteFeatureStylePool(n.backend);
  const pagePool = await NanitePagePool.create(n.backend, { maxBytes: 16 * 1024 * 1024, initialBanks: 1 });
  const pass = await NaniteFeatureTransformPass.create(n.backend);

  const localCount = 16;
  const headerWord = pool.allocateFeatureHeader(localCount);
  const tableWord = pool.allocateTransformTable(localCount);
  pool.updateFeatureHeader(headerWord, 0, tableWord, 0, localCount);

  pass.ensureTile({
    modelId: 1,
    localCount,
    headerWordOffset: headerWord,
    transformTableWordOffset: tableWord,
    components: [
      { component: 0, modelMatrix: Matrix4.clone(Matrix4.IDENTITY), materialClass: FEATURE_MATERIAL_OPAQUE },
      { component: 1, modelMatrix: Matrix4.clone(Matrix4.IDENTITY), materialClass: FEATURE_MATERIAL_TRANSLUCENT },
    ],
  });
  const preBounds = new Uint32Array(localCount * 8);
  for (let i = 0; i < localCount; i++) {
    preBounds[i * 8 + 7] = 2;
  }
  pass.setPrecomputedFeatureBounds(1, preBounds);

  const statefulProg = readFeatureTransformProgramOptions({
    id: 'test-stateful-physics',
    mode: 'stateful',
    stateVec4s: 2,
    fixedStepSeconds: 1 / 60,
    maxSubSteps: 4,
    autoSleep: true,
    wakeOnUniformChange: true,
    uniforms: { blastSeq: 'u32' },
    initialUniforms: { blastSeq: 1 },
    wgsl: 'state.s0 = state.s0 + vec4f(0.0, 0.0, ctx.deltaTime, 0.0); out.translationWorld = state.s0.xyz; out.canSleep = 1u;',
  });
  await pass.setCustomProgram(statefulProg);
  assert.equal(pass.inspectCustomProgram(1)?.sleepState, 'preparing');

  // Frame 1: initStatefulFeatures
  pass.encode(n.backend.device.createCommandEncoder(), pool, pagePool, undefined, [0, 0, 0], [0, 0, 1], 180, undefined, 1000);
  pass.settle(true);
  assert.equal(dispatchLabels[dispatchLabels.length - 1], 'nanite.statefulFeatureInit');
  assert.equal(pass.inspectCustomProgram(1)?.simulationTick, 0);
  assert.equal(pass.inspectCustomProgram(1)?.sleepState, 'active');

  // Frame 2: stepStatefulFeatures -> CANCELLED via settle(false)! Must NOT advance tick or start mapAsync (P0-5/P0-6).
  const beforeCancelDispatches = pass.inspectCustomProgram(1)!.dispatchCount;
  pass.encode(n.backend.device.createCommandEncoder(), pool, pagePool, undefined, [0, 0, 0], [0, 0, 1], 180, undefined, 1020);
  assert.equal(clearBufferCalls, 1, 'clearBuffer must zero activeCount before step dispatch');
  pass.settle(false);
  assert.equal(pass.inspectCustomProgram(1)?.simulationTick, 0, 'cancelled frame must roll back simulationTick');
  assert.equal(pass.inspectCustomProgram(1)?.dispatchCount, beforeCancelDispatches);
  assert.equal(pendingReadbacks.length, 0, 'cancelled frame must NEVER launch mapAsync');

  // Frame 3: stepStatefulFeatures -> submitted (tick=1, framesSinceReadback becomes 1)
  pass.encode(n.backend.device.createCommandEncoder(), pool, pagePool, undefined, [0, 0, 0], [0, 0, 1], 180, undefined, 1040);
  pass.settle(true);
  assert.equal(pass.inspectCustomProgram(1)?.simulationTick, 1);

  // Frame 4: stepStatefulFeatures -> submitted (tick=2, triggers versioned readback #1 with wakeRevision=1)
  pass.encode(n.backend.device.createCommandEncoder(), pool, pagePool, undefined, [0, 0, 0], [0, 0, 1], 180, undefined, 1060);
  pass.settle(true);
  assert.equal(pass.inspectCustomProgram(1)?.simulationTick, 2);
  assert.equal(pendingReadbacks.length, 1);

  // Simulate NEW blast / wake BEFORE delayed readback #1 resolves!
  pass.updateCustomProgram({ wake: true });
  assert.equal(pass.inspectCustomProgram(1)?.wakeRevision, 2);

  // Now delayed readback #1 arrives claiming activeCount=0 for OLD wakeRevision=1 -> MUST BE DISCARDED!
  const staleRb = pendingReadbacks.shift()!;
  staleRb.bytes[0] = 0;
  staleRb.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(
    pass.inspectCustomProgram(1)?.sleepState,
    'active',
    'out-of-order activeCount=0 from older wakeRevision must never sleep newly woken program'
  );

  // Next two readbacks for CURRENT wakeRevision=2 return 0 -> Active -> SleepPending -> Sleeping.
  pass.encode(n.backend.device.createCommandEncoder(), pool, pagePool, undefined, [0, 0, 0], [0, 0, 1], 180, undefined, 1080);
  pass.settle(true);
  pass.encode(n.backend.device.createCommandEncoder(), pool, pagePool, undefined, [0, 0, 0], [0, 0, 1], 180, undefined, 1100);
  pass.settle(true);
  assert.equal(pendingReadbacks.length, 1);
  const rbA = pendingReadbacks.shift()!;
  rbA.bytes[0] = 0;
  rbA.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pass.inspectCustomProgram(1)?.sleepState, 'sleepPending');

  // SleepPending triggers immediate confirmation readback on the next step frame.
  pass.encode(n.backend.device.createCommandEncoder(), pool, pagePool, undefined, [0, 0, 0], [0, 0, 1], 180, undefined, 1120);
  pass.settle(true);
  assert.equal(pendingReadbacks.length, 1);
  const rbB = pendingReadbacks.shift()!;
  rbB.bytes[0] = 0;
  rbB.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pass.inspectCustomProgram(1)?.sleepState, 'sleeping');

  // One lightweight repair pass aligns prev=curr for TAA without calling stepFeature.
  dispatchLabels.length = 0;
  pass.encode(n.backend.device.createCommandEncoder(), pool, pagePool, undefined, [0, 0, 0], [0, 0, 1], 180, undefined, 1140);
  pass.settle(true);
  assert.deepEqual(dispatchLabels, ['nanite.statefulFeatureRepair']);
  const settledDispatchCount = pass.inspectCustomProgram(1)!.dispatchCount;
  const settledTick = pass.inspectCustomProgram(1)!.simulationTick;

  // Subsequent 5 frames while sleeping must execute 0 compute dispatches & 0 ticks!
  dispatchLabels.length = 0;
  for (let f = 0; f < 5; f++) {
    const moved = pass.encode(
      n.backend.device.createCommandEncoder(),
      pool,
      pagePool,
      undefined,
      [0, 0, 0],
      [0, 0, 1],
      180,
      undefined,
      1160 + f * 20
    );
    assert.equal(moved, false);
    pass.settle(true);
  }
  assert.equal(dispatchLabels.length, 0, 'sleeping stateful program must issue 0 compute dispatches');
  assert.equal(pass.inspectCustomProgram(1)?.dispatchCount, settledDispatchCount);
  assert.equal(pass.inspectCustomProgram(1)?.simulationTick, settledTick);

  // P0-6: Arena growth while stateful is sleeping must migrate GPU spans via copyBufferToBuffer and NEVER re-run physics!
  const copiesBeforeGrow = copyBufferCalls;
  pool.ensureCapacityWords(pool.capacityWords * 2);
  assert.equal(pool.hasPendingGpuMigration, true);
  // Cancelled flush keeps migration pending for retry.
  pool.flush(n.backend.device.createCommandEncoder());
  assert.ok(copyBufferCalls > copiesBeforeGrow, 'pool.flush(encoder) must copy GPU-owned transform spans on growth');
  pool.settle(false);
  assert.equal(pool.hasPendingGpuMigration, true, 'cancelled frame must retain old arena backing for migration retry');
  // Submitted flush completes migration and releases old backing cleanly.
  pool.flush(n.backend.device.createCommandEncoder());
  pool.settle(true);
  assert.equal(pool.hasPendingGpuMigration, false);
  dispatchLabels.length = 0;
  pass.encode(n.backend.device.createCommandEncoder(), pool, pagePool, undefined, [0, 0, 0], [0, 0, 1], 180, undefined, 1300);
  pass.settle(true);
  assert.equal(dispatchLabels.length, 0, 'arena growth must never force stateful physics re-integration');

  // resetState resets ticks to 0 and re-runs initStatefulFeatures.
  pass.updateCustomProgram({ resetState: true });
  assert.equal(pass.inspectCustomProgram(1)?.simulationTick, 0);
  pass.encode(n.backend.device.createCommandEncoder(), pool, pagePool, undefined, [0, 0, 0], [0, 0, 1], 180, undefined, 1320);
  pass.settle(true);
  assert.deepEqual(dispatchLabels, ['nanite.statefulFeatureInit']);

  pass.destroy();
  pagePool.destroy();
  pool.destroy();
  assert.equal(
    n.stats().backingCount,
    0,
    'all stateful & readback GPU backings must release with zero leaks'
  );
});

test('S3 GltfFeatureTransformPass executes stateful physics with materialClass, settle(false) rollback, and auto-sleep', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);
  if (typeof n.backend.device.queue.writeBuffer !== 'function') {
    (n.backend.device.queue as { writeBuffer: GPUQueue['writeBuffer'] }).writeBuffer = () => {};
  }

  // Capture compFrames upload to verify FEATURE_MATERIAL_TRANSLUCENT bitcast in vec4f[0].w.
  const bufferLabels = new WeakMap<GPUBuffer, string>();
  const uploadedCompFrames: Uint32Array[] = [];
  const origWriteBuffer = n.backend.device.queue.writeBuffer.bind(n.backend.device.queue);
  n.backend.device.queue.writeBuffer = ((
    buffer: GPUBuffer,
    offset: number,
    data: BufferSource,
    dataOffset?: number,
    size?: number
  ) => {
    const lbl = bufferLabels.get(buffer) ?? '';
    if (lbl.includes('gltf comp frames')) {
      const ab = ArrayBuffer.isView(data) ? data.buffer : data;
      uploadedCompFrames.push(new Uint32Array(ab.slice(0)));
    }
    return origWriteBuffer(buffer, offset, data, dataOffset, size);
  }) as GPUQueue['writeBuffer'];

  const pendingReadbacks: { resolve: () => void; bytes: Uint32Array }[] = [];
  const origCreateBuffer = n.backend.device.createBuffer.bind(n.backend.device);
  n.backend.device.createBuffer = ((desc: GPUBufferDescriptor) => {
    const buf = origCreateBuffer(desc);
    if (desc.label !== undefined) {
      bufferLabels.set(buf, desc.label);
    }
    if ((desc.usage & GPUBufferUsage.MAP_READ) !== 0) {
      const storage = new Uint32Array(Math.max(4, Math.ceil(desc.size / 4)));
      (buf as unknown as { mapAsync: () => Promise<void> }).mapAsync = () =>
        new Promise<void>((resolve) => {
          pendingReadbacks.push({ resolve, bytes: storage });
        });
      (buf as unknown as { getMappedRange: () => ArrayBuffer }).getMappedRange = () => storage.buffer;
      (buf as unknown as { unmap: () => void }).unmap = () => {};
    }
    return buf;
  }) as GPUDevice['createBuffer'];

  const pass = await GltfFeatureTransformPass.create(n.backend);
  const posBuf = n.backend.createBufferResource({
    label: 'mock gltf stateful pos',
    size: 36,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  pass.ensureModel(1, [
    {
      data: { geometry: 0, color: [0.6, 0.8, 0.95, 0.35] },
      geometry: { positions: posBuf, vertexCount: 3 },
      world: Matrix4.clone(Matrix4.IDENTITY),
      command: { positions: posBuf, indexCount: 3, indirect: undefined } as unknown as import('../../../src/render/gpu/IndexedDraw.js').IndexedDraw,
    },
  ]);

  await pass.setCustomProgram(
    readFeatureTransformProgramOptions({
      id: 'gltf-stateful',
      mode: 'stateful',
      stateVec4s: 2,
      fixedStepSeconds: 1 / 60,
      autoSleep: true,
      wgsl: 'out.translationWorld = vec3f(0.0, 0.0, 1.0); out.canSleep = 1u;',
    })
  );

  // Frame 1: init
  assert.equal(pass.encode(n.backend.device.createCommandEncoder(), undefined, [0, 0, 0], [0, 0, 1], 180, 1000), true);
  pass.settle(true);
  assert.ok(uploadedCompFrames.length >= 1);
  assert.equal(uploadedCompFrames[0]![3], FEATURE_MATERIAL_TRANSLUCENT, 'translucent glTF draw must encode FEATURE_MATERIAL_TRANSLUCENT in compFrames[0].w');

  // Frame 2: step -> cancelled via settle(false)
  pass.encode(n.backend.device.createCommandEncoder(), undefined, [0, 0, 0], [0, 0, 1], 180, 1020);
  pass.settle(false);
  assert.equal(pass.inspectCustomProgram(1)?.simulationTick, 0);
  assert.equal(pendingReadbacks.length, 0);

  // Frames 3 & 4: step -> readback #1 returns 0 -> sleepPending
  pass.encode(n.backend.device.createCommandEncoder(), undefined, [0, 0, 0], [0, 0, 1], 180, 1040);
  pass.settle(true);
  pass.encode(n.backend.device.createCommandEncoder(), undefined, [0, 0, 0], [0, 0, 1], 180, 1060);
  pass.settle(true);
  assert.equal(pendingReadbacks.length, 1);
  pendingReadbacks.shift()!.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pass.inspectCustomProgram(1)?.sleepState, 'sleepPending');

  // Frame 5: confirmation readback #2 returns 0 -> sleeping
  pass.encode(n.backend.device.createCommandEncoder(), undefined, [0, 0, 0], [0, 0, 1], 180, 1080);
  pass.settle(true);
  assert.equal(pendingReadbacks.length, 1);
  pendingReadbacks.shift()!.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pass.inspectCustomProgram(1)?.sleepState, 'sleeping');

  // Frame 6: repair prev=curr (no vertex transform!)
  assert.equal(pass.encode(n.backend.device.createCommandEncoder(), undefined, [0, 0, 0], [0, 0, 1], 180, 1100), false);
  pass.settle(true);
  const sleepDispatches = pass.inspectCustomProgram(1)!.dispatchCount;

  // Frame 7: completely idle (0 compute, 0 vertex dispatches)
  assert.equal(pass.encode(n.backend.device.createCommandEncoder(), undefined, [0, 0, 0], [0, 0, 1], 180, 1120), false);
  pass.settle(true);
  assert.equal(pass.inspectCustomProgram(1)?.dispatchCount, sleepDispatches);

  pass.destroy();
  n.backend.releaseBufferResource(posBuf);
});
