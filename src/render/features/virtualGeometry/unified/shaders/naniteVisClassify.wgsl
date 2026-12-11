// Direct 8x8 tile classification over r32uint VisBuffer using O(1) bitshift batch extraction.
struct ClassifyFrame {
  // x: width, y: height, z: maxTilesPerBatch, w: batchCount
  info0: vec4u,
}

@group(0) @binding(0) var<uniform> cf: ClassifyFrame;
@group(0) @binding(1) var visBuffer: texture_2d<u32>;
@group(0) @binding(2) var<storage, read_write> tileIndirect: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> nonEmptyTiles: array<u32>;

var<workgroup> wgBatchMask: atomic<u32>;

@compute @workgroup_size(1)
fn resetTileIndirect() {
  let maxTilesPerBatch = cf.info0.z;
  let batchCount = cf.info0.w;
  for (var bg = 0u; bg < batchCount; bg++) {
    let base = bg * 4u;
    atomicStore(&tileIndirect[base], 0u);
    atomicStore(&tileIndirect[base + 1u], 1u);
    atomicStore(&tileIndirect[base + 2u], bg * maxTilesPerBatch * 6u);
    atomicStore(&tileIndirect[base + 3u], 0u);
  }
}

@compute @workgroup_size(8, 8)
fn classifyVisTiles(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (lane == 0u) {
    atomicStore(&wgBatchMask, 0u);
  }
  workgroupBarrier();

  if (gid.x < cf.info0.x && gid.y < cf.info0.y) {
    let visId = textureLoad(visBuffer, vec2i(gid.xy), 0).x;
    if (visId != 0u) {
      let bg = (visId >> 28u) & 7u;
      if (bg < cf.info0.w) {
        atomicOr(&wgBatchMask, 1u << bg);
      }
    }
  }
  workgroupBarrier();

  if (lane == 0u) {
    var mask = atomicLoad(&wgBatchMask);
    let maxTiles = cf.info0.z;
    let packedTile = (wg.x & 0xffffu) | ((wg.y & 0xffffu) << 16u);
    while (mask != 0u) {
      let bg = countTrailingZeros(mask);
      mask &= mask - 1u;
      let slot = atomicAdd(&tileIndirect[bg * 4u], 6u) / 6u;
      if (slot < maxTiles) {
        nonEmptyTiles[bg * maxTiles + slot] = packedTile;
      }
    }
  }
}
