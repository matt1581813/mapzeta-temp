// GPU-driven Nanite selection outline mask rasterizer (writes rg8unorm: R=visibleGroup, G=occludedGroup, blend=max).
// Prepended with translateHighLowRelativeToEye.wgsl, common/naniteClusterAbi.wgsl,
// common/naniteClusterDecode.wgsl, and naniteFeatureStyle.wgsl.
struct OutlineMaskParams {
  // x: bankIndex, y: outlineRefsBufferWordOffset (in workArenaWords), z: reserved, w: reserved
  info: vec4u,
}

@group(0) @binding(0) var<storage, read> chunkBank: array<u32>;
@group(0) @binding(1) var<storage, read> clusterDirectory: array<ClusterRecord>;
@group(0) @binding(2) var<storage, read> workArenaWords: array<u32>;
@group(0) @binding(3) var<storage, read> instances: array<InstanceRecord>;
@group(0) @binding(4) var<storage, read> transforms: array<mat4x4f>;
@group(0) @binding(5) var<storage, read> featureStyleArena: array<u32>;
@group(1) @binding(0) var<uniform> modelView: ModelView;
@group(2) @binding(0) var<uniform> maskParams: OutlineMaskParams;
@group(2) @binding(1) var opaqueDepth: texture_depth_2d;
@group(2) @binding(2) var<storage, read_write> tileActive: array<atomic<u32>>;

struct OutlineMaskVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) groupNorm: f32,
}

@vertex
fn drawOutlineNanite(
  @builtin(instance_index) instance: u32,
  @builtin(vertex_index) corner: u32
) -> OutlineMaskVertex {
  let refWord = maskParams.info.y + instance * 2u;
  let clusterSlot = workArenaWords[refWord] & 0x7fffffffu;
  let instanceId = workArenaWords[refWord + 1u];
  let rec = clusterDirectory[clusterSlot];
  let bank = rec.packedBankCounts & 0xffu;
  if (bank != maskParams.info.x) {
    return OutlineMaskVertex(vec4f(2.0, 0.0, 0.0, 1.0), 0.0);
  }
  let hdr0 = chunkBank[rec.chunkWordOffset];
  let triCount = (hdr0 >> 9u) & 0xffu;
  if (corner >= triCount * 3u) {
    return OutlineMaskVertex(vec4f(2.0, 0.0, 0.0, 1.0), 0.0);
  }
  let inst = instances[instanceId];
  let stripWordOffset = chunkBank[rec.chunkWordOffset + 7u];
  let triIdx = corner / 3u;
  let tri = decodeClusterTriangle(hdr0, rec.chunkWordOffset + stripWordOffset, triCount, triIdx);
  let styleOff = resolveNaniteStyleOffset(
    inst.info.y,
    inst.info.z,
    inst.info.w,
    rec.featureMeta,
    rec.featureDataByteOffset,
    triIdx,
    tri.x
  );
  let groupId = getNaniteStyleOutlineGroup(styleOff);
  if (groupId == 0u) {
    return OutlineMaskVertex(vec4f(2.0, 0.0, 0.0, 1.0), 0.0);
  }
  let localV = tri[corner - triIdx * 3u];
  var localPos = readLocalPosition(rec.chunkWordOffset, hdr0, localV);
  localPos = applyNaniteFeatureTransform(
    inst.info.z,
    inst.info.w,
    rec.featureMeta,
    rec.featureDataByteOffset,
    triIdx,
    tri.x,
    localPos,
    false
  );
  let relOrigin = translateHighLowRelativeToEye(
    inst.anchorHigh.xyz,
    inst.anchorLow.xyz,
    modelView.cameraHigh.xyz,
    modelView.cameraLow.xyz
  );
  let clip = transforms[inst.info.x] * vec4f(localPos, 0.0) +
    modelView.relativeViewProjection * vec4f(relOrigin, 1.0);
  return OutlineMaskVertex(clip, f32(groupId) / 255.0);
}

fn markOutlineTile(idx: u32) {
  if (atomicLoad(&tileActive[idx]) == 0u) {
    atomicStore(&tileActive[idx], 1u);
  }
}

fn markOutlineTiles(xy: vec2i, dims: vec2i) {
  let tilesX = u32((dims.x + 15) >> 4);
  let tilesY = u32((dims.y + 15) >> 4);
  let tx = u32(xy.x) >> 4u;
  let ty = u32(xy.y) >> 4u;
  let lx = u32(xy.x) & 15u;
  let ly = u32(xy.y) & 15u;
  let tx2 = select(min(tx + 1u, tilesX - 1u), select(0u, tx - 1u, tx > 0u), lx < 8u);
  let ty2 = select(min(ty + 1u, tilesY - 1u), select(0u, ty - 1u, ty > 0u), ly < 8u);
  markOutlineTile(ty * tilesX + tx);
  if (tx2 != tx) {
    markOutlineTile(ty * tilesX + tx2);
  }
  if (ty2 != ty) {
    markOutlineTile(ty2 * tilesX + tx);
    if (tx2 != tx) {
      markOutlineTile(ty2 * tilesX + tx2);
    }
  }
}

@fragment
fn writeOutlineMask(input: OutlineMaskVertex) -> @location(0) vec2f {
  if (input.groupNorm <= 0.0) {
    discard;
  }
  let xy = vec2i(input.position.xy);
  let dims = vec2i(textureDimensions(opaqueDepth));
  if (xy.x < 0 || xy.y < 0 || xy.x >= dims.x || xy.y >= dims.y) {
    discard;
  }
  markOutlineTiles(xy, dims);
  let sceneZ = textureLoad(opaqueDepth, xy, 0);
  let tol = max(1e-5, sceneZ * 1e-4);
  if (input.position.z >= sceneZ - tol) {
    return vec2f(input.groupNorm, 0.0);
  }
  return vec2f(0.0, input.groupNorm);
}
