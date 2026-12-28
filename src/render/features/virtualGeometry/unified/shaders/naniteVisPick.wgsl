// Click-only 1-pixel VisBuffer identity lookup inside PickPass (zero opaque re-rasterization).
// Prepended with naniteVisDecode.wgsl (banks 0..2 bound at @group(1) bindings 0..2).
struct PickClusterRecord {
  aabbMin: vec3f,
  chunkWordOffset: u32,
  aabbMax: vec3f,
  packedBankCounts: u32,
  ownerPageSlot: u32,
  pageLocalCluster: u32,
  reserved0: u32,
  reserved1: u32,
}

@group(0) @binding(0) var visBuffer: texture_2d<u32>;
@group(0) @binding(1) var<storage, read> binnedRefs: array<vec2u>;
@group(0) @binding(2) var<storage, read> clusterDirectory: array<PickClusterRecord>;
@group(2) @binding(0) var mznDepthTex: texture_depth_2d;
@group(2) @binding(1) var finalDepthTex: texture_depth_2d;
@group(3) @binding(0) var<uniform> pickToken: u32;

struct PickVisVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) token: u32,
  @location(1) @interpolate(flat) batchGroup: u32,
}

@vertex
fn pickVisVertex(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) instanceIndex: u32
) -> PickVisVertex {
  let x = select(-1.0, 3.0, vid == 1u);
  let y = select(-1.0, 3.0, vid == 2u);
  return PickVisVertex(vec4f(x, y, 0.5, 1.0), pickToken, instanceIndex);
}

@fragment
fn pickVisFragment(input: PickVisVertex) -> @location(0) vec4u {
  let px = vec2i(input.position.xy);
  let visId = textureLoad(visBuffer, px, 0).x;
  let bg = input.batchGroup;
  if (visId == 0u || ((visId >> 28u) & 7u) != bg) {
    discard;
  }
  // P1-7: Reject stale VisBuffer IDs overwritten by closer Forward Post depth (Terrain/glTF/PBR/Fracture).
  let mznDepth = textureLoad(mznDepthTex, px, 0);
  let finalDepth = textureLoad(finalDepthTex, px, 0);
  if (finalDepth > mznDepth + 1e-6) {
    discard;
  }
  let triIdx = visId & 0x7fu;
  let refIdx = (visId >> 7u) & 0x1fffffu;
  let item = binnedRefs[refIdx];
  let clusterSlot = item.x & 0x7fffffffu;
  let rec = clusterDirectory[clusterSlot];
  let bank = rec.packedBankCounts & 0xffu;
  let localBank = bank - bg * 3u;
  let hdr0 = readBankWord3(localBank, rec.chunkWordOffset);
  let triCount = (hdr0 >> 9u) & 0xffu;
  let stripWordOffset = readBankWord3(localBank, rec.chunkWordOffset + 7u);
  let tri = decodeClusterTriangle3(localBank, hdr0, rec.chunkWordOffset + stripWordOffset, triCount, triIdx);
  return vec4u(input.token, item.y, clusterSlot, triIdx | ((tri.x & 0xffffu) << 16u));
}
