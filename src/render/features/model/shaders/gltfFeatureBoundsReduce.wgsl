// Pure-GPU per-feature AABB/centroid reduction for static glTF primitives.
struct GltfBoundsReduceParams {
  // x: vertexCount, y: localCount, z: drawIndex, w: flags (bit0: hasVertexLocalIds)
  info: vec4u,
  // x: constLocalId, y: 0, z: 0, w: 0
  extra: vec4u,
}

@group(0) @binding(0) var<uniform> brp: GltfBoundsReduceParams;
@group(0) @binding(1) var<storage, read> srcPositions: array<f32>;
@group(0) @binding(2) var<storage, read> vertexLocalIds: array<u32>;
@group(0) @binding(3) var<storage, read_write> featureBounds: array<atomic<u32>>;

fn floatToOrderedU32(f: f32) -> u32 {
  let u = bitcast<u32>(f);
  let mask = select(0x80000000u, 0xffffffffu, (u & 0x80000000u) != 0u);
  return u ^ mask;
}

@compute @workgroup_size(64)
fn initGltfFeatureBounds(@builtin(global_invocation_id) gid: vec3u) {
  let localId = gid.x;
  if (localId >= brp.info.y) {
    return;
  }
  let base = localId * 8u;
  atomicStore(&featureBounds[base], 0xffffffffu);
  atomicStore(&featureBounds[base + 1u], 0xffffffffu);
  atomicStore(&featureBounds[base + 2u], 0xffffffffu);
  atomicStore(&featureBounds[base + 3u], 0u);
  atomicStore(&featureBounds[base + 4u], 0u);
  atomicStore(&featureBounds[base + 5u], 0u);
  atomicStore(&featureBounds[base + 6u], 0u);
  atomicStore(&featureBounds[base + 7u], 0u);
}

@compute @workgroup_size(64)
fn reduceGltfFeatureBounds(@builtin(global_invocation_id) gid: vec3u) {
  let vid = gid.x;
  if (vid >= brp.info.x) {
    return;
  }
  let hasVertIds = (brp.info.w & 1u) != 0u;
  var localId = brp.extra.x;
  if (hasVertIds) {
    localId = vertexLocalIds[vid];
  }
  if (localId >= brp.info.y) {
    return;
  }
  let pBase = vid * 3u;
  let ox = floatToOrderedU32(srcPositions[pBase]);
  let oy = floatToOrderedU32(srcPositions[pBase + 1u]);
  let oz = floatToOrderedU32(srcPositions[pBase + 2u]);
  let bBase = localId * 8u;
  atomicMin(&featureBounds[bBase], ox);
  atomicMin(&featureBounds[bBase + 1u], oy);
  atomicMin(&featureBounds[bBase + 2u], oz);
  atomicMax(&featureBounds[bBase + 3u], ox);
  atomicMax(&featureBounds[bBase + 4u], oy);
  atomicMax(&featureBounds[bBase + 5u], oz);
  atomicStore(&featureBounds[bBase + 6u], brp.info.z);
  atomicStore(&featureBounds[bBase + 7u], 1u);
}
