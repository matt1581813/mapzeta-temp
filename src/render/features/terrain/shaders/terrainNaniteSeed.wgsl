// Seed GPU quadtree Queue A with active resident terrain tiles and initialize Two-Pass indirect draw & stats buffer.
// Uses 5 storage bindings (strictly within core WebGPU baseline limit of 8).

struct TerrainNaniteUniforms {
  relativeViewProjection: mat4x4<f32>,
  cameraHigh: vec4<f32>,
  cameraLow: vec4<f32>,
  baseColor: vec4<f32>,
  frustumPlanes: array<vec4<f32>, 6>,
  cameraScaled: vec4<f32>,
  ellipsoidInvRadii: vec4<f32>,
  lodParams: vec4<f32>,
  counts: vec4<u32>,
  prevRelativeViewProjection: mat4x4<f32>,
  prevCameraHigh: vec4<f32>,
  prevCameraLow: vec4<f32>,
  hzbFlags: vec4<u32>,
}

struct TerrainPatchNode {
  tileSlot: u32,
  patchX: u32,
  patchY: u32,
  packedDepthMorph: u32,
}

struct TerrainDispatchIndirectArgs {
  workgroupsX: atomic<u32>,
  workgroupsY: u32,
  workgroupsZ: u32,
  itemCount: atomic<u32>,
}

struct TerrainIndirectAndStats {
  mainDrawIndexCount: u32,
  mainDrawInstanceCount: atomic<u32>,
  mainDrawFirstIndex: u32,
  mainDrawBaseVertex: i32,
  mainDrawFirstInstance: u32,
  padA0: u32,
  padA1: u32,
  padA2: u32,

  mainWireIndexCount: u32,
  mainWireInstanceCount: atomic<u32>,
  mainWireFirstIndex: u32,
  mainWireBaseVertex: i32,
  mainWireFirstInstance: u32,
  padB0: u32,
  padB1: u32,
  padB2: u32,

  postDrawIndexCount: u32,
  postDrawInstanceCount: atomic<u32>,
  postDrawFirstIndex: u32,
  postDrawBaseVertex: i32,
  postDrawFirstInstance: u32,
  padC0: u32,
  padC1: u32,
  padC2: u32,

  postWireIndexCount: u32,
  postWireInstanceCount: atomic<u32>,
  postWireFirstIndex: u32,
  postWireBaseVertex: i32,
  postWireFirstInstance: u32,
  padD0: u32,
  padD1: u32,
  padD2: u32,

  postDispatchWgX: atomic<u32>,
  postDispatchWgY: u32,
  postDispatchWgZ: u32,
  occludedCount: atomic<u32>,

  visibleMain: atomic<u32>,
  visiblePost: atomic<u32>,
  culledFrustum: atomic<u32>,
  culledHorizon: atomic<u32>,
  culledOcclusion: atomic<u32>,
  maxDepthUsed: atomic<u32>,
  queueOverflow: atomic<u32>,
  totalEvaluated: atomic<u32>,
  padS0: u32,
  padS1: u32,
  padS2: u32,
  padS3: u32,
}

@group(0) @binding(0) var<uniform> tnView: TerrainNaniteUniforms;
@group(0) @binding(1) var<storage, read> tnSeedSlots: array<u32>;
@group(0) @binding(2) var<storage, read_write> tnQueueA: array<TerrainPatchNode>;
@group(0) @binding(3) var<storage, read_write> tnDispatchA: TerrainDispatchIndirectArgs;
@group(0) @binding(4) var<storage, read_write> tnDispatchB: TerrainDispatchIndirectArgs;
@group(0) @binding(5) var<storage, read_write> tnIndirectStats: TerrainIndirectAndStats;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let seedCount = tnView.counts.x;
  if (idx == 0u) {
    tnIndirectStats.mainDrawIndexCount = tnView.counts.z;
    atomicStore(&tnIndirectStats.mainDrawInstanceCount, 0u);
    tnIndirectStats.mainDrawFirstIndex = 0u;
    tnIndirectStats.mainDrawBaseVertex = 0;
    tnIndirectStats.mainDrawFirstInstance = 0u;

    tnIndirectStats.mainWireIndexCount = tnView.counts.w;
    atomicStore(&tnIndirectStats.mainWireInstanceCount, 0u);
    tnIndirectStats.mainWireFirstIndex = 0u;
    tnIndirectStats.mainWireBaseVertex = 0;
    tnIndirectStats.mainWireFirstInstance = 0u;

    tnIndirectStats.postDrawIndexCount = tnView.counts.z;
    atomicStore(&tnIndirectStats.postDrawInstanceCount, 0u);
    tnIndirectStats.postDrawFirstIndex = 0u;
    tnIndirectStats.postDrawBaseVertex = 0;
    tnIndirectStats.postDrawFirstInstance = 0u;

    tnIndirectStats.postWireIndexCount = tnView.counts.w;
    atomicStore(&tnIndirectStats.postWireInstanceCount, 0u);
    tnIndirectStats.postWireFirstIndex = 0u;
    tnIndirectStats.postWireBaseVertex = 0;
    tnIndirectStats.postWireFirstInstance = 0u;

    atomicStore(&tnIndirectStats.postDispatchWgX, 0u);
    tnIndirectStats.postDispatchWgY = 1u;
    tnIndirectStats.postDispatchWgZ = 1u;
    atomicStore(&tnIndirectStats.occludedCount, 0u);

    atomicStore(&tnDispatchA.workgroupsX, (seedCount + 63u) / 64u);
    tnDispatchA.workgroupsY = 1u;
    tnDispatchA.workgroupsZ = 1u;
    atomicStore(&tnDispatchA.itemCount, seedCount);

    atomicStore(&tnDispatchB.workgroupsX, 0u);
    tnDispatchB.workgroupsY = 1u;
    tnDispatchB.workgroupsZ = 1u;
    atomicStore(&tnDispatchB.itemCount, 0u);

    atomicStore(&tnIndirectStats.visibleMain, 0u);
    atomicStore(&tnIndirectStats.visiblePost, 0u);
    atomicStore(&tnIndirectStats.culledFrustum, 0u);
    atomicStore(&tnIndirectStats.culledHorizon, 0u);
    atomicStore(&tnIndirectStats.culledOcclusion, 0u);
    atomicStore(&tnIndirectStats.maxDepthUsed, 0u);
    atomicStore(&tnIndirectStats.queueOverflow, 0u);
    atomicStore(&tnIndirectStats.totalEvaluated, 0u);
  }
  if (idx < seedCount) {
    let slotIdx = tnSeedSlots[idx];
    tnQueueA[idx] = TerrainPatchNode(slotIdx, 0u, 0u, 0u);
  }
}
