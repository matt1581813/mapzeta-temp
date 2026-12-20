// Direct hardware Visibility Buffer rasterizer from binnedRefs (writes r32uint visId + Reverse-Z depth).
// Prepended with translateHighLowRelativeToEye.wgsl, common/naniteClusterAbi.wgsl, common/naniteClusterDecode.wgsl, and naniteFeatureStyle.wgsl.
@group(0) @binding(0) var<storage, read> chunkBank: array<u32>;
@group(0) @binding(1) var<storage, read> clusterDirectory: array<ClusterRecord>;
@group(0) @binding(2) var<storage, read> binnedRefs: array<vec2u>;
@group(0) @binding(3) var<storage, read> binWords: array<u32>;
@group(0) @binding(4) var<storage, read> instances: array<InstanceRecord>;
@group(0) @binding(5) var<storage, read> transforms: array<mat4x4f>;
@group(1) @binding(0) var<uniform> modelView: ModelView;
@group(2) @binding(0) var<storage, read> featureStyleArena: array<u32>;

struct VisRasterVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) visId: u32,
}

// decodeStripTriangle and readLocalPosition are prepended from common/naniteClusterDecode.wgsl.

@vertex
fn drawVisCluster(
  @builtin(instance_index) instance: u32,
  @builtin(vertex_index) vertex: u32
) -> VisRasterVertex {
  let corner = vertex & 511u;
  let bin = vertex >> 9u;
  let refIdx = binWords[bin] + instance;
  let item = binnedRefs[refIdx];
  let clusterSlot = item.x & 0x7fffffffu;
  let rec = clusterDirectory[clusterSlot];
  let hdr0 = chunkBank[rec.chunkWordOffset];
  let triCount = (hdr0 >> 9u) & 0xffu;
  if (corner >= triCount * 3u) {
    return VisRasterVertex(vec4f(2.0, 0.0, 0.0, 1.0), 0u);
  }
  let inst = instances[item.y];
  let stripWordOffset = chunkBank[rec.chunkWordOffset + 7u];
  let triIdx = corner / 3u;
  let tri = decodeClusterTriangle(hdr0, rec.chunkWordOffset + stripWordOffset, triCount, triIdx);
  if (
    (inst.info.z & (NANITE_INST_FLAG_INSTANCE_STYLE | NANITE_INST_FLAG_FEATURE_STYLE | NANITE_INST_FLAG_MIXED_TRANSLUCENT)) != 0u
  ) {
    let styleOff = resolveNaniteStyleOffset(
      inst.info.y,
      inst.info.z,
      inst.info.w,
      rec.featureMeta,
      rec.featureDataByteOffset,
      triIdx,
      tri.x
    );
    if (!isNaniteStyleOpaqueDrawable(inst.info.z, styleOff)) {
      return VisRasterVertex(vec4f(2.0, 0.0, 0.0, 1.0), 0u);
    }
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
  let bank = rec.packedBankCounts & 0xffu;
  let bg = bank / 3u;
  let visId = 0x80000000u | ((bg & 7u) << 28u) | ((refIdx & 0x1fffffu) << 7u) | (triIdx & 0x7fu);
  return VisRasterVertex(clip, visId);
}

@fragment
fn writeVisId(@location(0) @interpolate(flat) visId: u32) -> @location(0) u32 {
  return visId;
}
