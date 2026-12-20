// Unified Nanite cluster integer pick vertex/fragment stage. Appended after highLow + rasterCode.
@group(3) @binding(0) var<uniform> pickToken: u32;

struct PickVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) id: vec4u,
}

@vertex
fn pickUnifiedCluster(
  @builtin(instance_index) instance: u32,
  @builtin(vertex_index) vertex: u32
) -> PickVertex {
  let corner = vertex & 511u;
  let item = fetchClusterItem(instance, vertex);
  let clusterSlot = item.x & 0x7fffffffu;
  let rec = clusterDirectory[clusterSlot];
  let hdr0 = chunkBank[rec.chunkWordOffset];
  let triCount = (hdr0 >> 9u) & 0xffu;
  if (corner >= triCount * 3u) {
    return PickVertex(vec4f(2.0, 0.0, 0.0, 1.0), vec4u(0u));
  }
  let inst = instances[item.y];
  let stripWordOffset = chunkBank[rec.chunkWordOffset + 7u];
  let triIdx = corner / 3u;
  let tri = decodeClusterTriangle(hdr0, rec.chunkWordOffset + stripWordOffset, triCount, triIdx);
  let isGlassBin = (vertex >> 9u) >= rasterFrame.frameInfo.y * 2u;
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
    if (!isNaniteStylePickable(inst.info.z, inst.color.a, styleOff, isGlassBin)) {
      return PickVertex(vec4f(2.0, 0.0, 0.0, 1.0), vec4u(0u));
    }
  } else if ((inst.info.z & 1u) != 0u && inst.color.a <= 0.0) {
    return PickVertex(vec4f(2.0, 0.0, 0.0, 1.0), vec4u(0u));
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
  return PickVertex(
    clusterClip(inst, localPos),
    vec4u(pickToken, item.y, clusterSlot, (triIdx & 0xffffu) | ((tri.x & 0xffffu) << 16u))
  );
}

@fragment
fn pickUnifiedFragment(input: PickVertex) -> @location(0) vec4u {
  return input.id;
}
