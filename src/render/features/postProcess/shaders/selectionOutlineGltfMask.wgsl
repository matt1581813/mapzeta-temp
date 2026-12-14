// Static glTF selection outline mask rasterizer (prepended with translateHighLowRelativeToEye.wgsl + staticModelVertex.wgsl).
// Uses instance_index to carry outlineGroupId (1..255) without extra uniform allocations.
@group(2) @binding(0) var gltfOpaqueDepth: texture_depth_2d;
@group(2) @binding(1) var<storage, read_write> gltfTileActive: array<atomic<u32>>;

struct GltfOutlineVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) groupNorm: f32,
}

@vertex
fn drawOutlineGltf(
  @location(0) position: vec3f,
  @builtin(instance_index) groupId: u32
) -> GltfOutlineVertex {
  return GltfOutlineVertex(modelClip(position), f32(groupId & 0xffu) / 255.0);
}

fn markGltfOutlineTile(idx: u32) {
  if (atomicLoad(&gltfTileActive[idx]) == 0u) {
    atomicStore(&gltfTileActive[idx], 1u);
  }
}

fn markGltfOutlineTiles(xy: vec2i, dims: vec2i) {
  let tilesX = u32((dims.x + 15) >> 4);
  let tilesY = u32((dims.y + 15) >> 4);
  let tx = u32(xy.x) >> 4u;
  let ty = u32(xy.y) >> 4u;
  let lx = u32(xy.x) & 15u;
  let ly = u32(xy.y) & 15u;
  let tx2 = select(min(tx + 1u, tilesX - 1u), select(0u, tx - 1u, tx > 0u), lx < 8u);
  let ty2 = select(min(ty + 1u, tilesY - 1u), select(0u, ty - 1u, ty > 0u), ly < 8u);
  markGltfOutlineTile(ty * tilesX + tx);
  if (tx2 != tx) {
    markGltfOutlineTile(ty * tilesX + tx2);
  }
  if (ty2 != ty) {
    markGltfOutlineTile(ty2 * tilesX + tx);
    if (tx2 != tx) {
      markGltfOutlineTile(ty2 * tilesX + tx2);
    }
  }
}

@fragment
fn writeOutlineGltfMask(input: GltfOutlineVertex) -> @location(0) vec2f {
  if (input.groupNorm <= 0.0) {
    discard;
  }
  let xy = vec2i(input.position.xy);
  let dims = vec2i(textureDimensions(gltfOpaqueDepth));
  if (xy.x < 0 || xy.y < 0 || xy.x >= dims.x || xy.y >= dims.y) {
    discard;
  }
  markGltfOutlineTiles(xy, dims);
  let sceneZ = textureLoad(gltfOpaqueDepth, xy, 0);
  let tol = max(1e-5, sceneZ * 1e-4);
  if (input.position.z >= sceneZ - tol) {
    return vec2f(input.groupNorm, 0.0);
  }
  return vec2f(0.0, input.groupNorm);
}
