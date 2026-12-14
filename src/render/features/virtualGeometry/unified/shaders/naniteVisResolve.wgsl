// Deferred 8x8 tile resolve from r32uint VisBuffer directly backed by binnedRefs + 3 banks per batch.
// Prepended with translateHighLowRelativeToEye.wgsl, naniteVisDecode.wgsl, and naniteFeatureStyle.wgsl.
struct VisResolveFrame {
  currRelativeVP: mat4x4f,
  currCamHigh: vec4f,
  currCamLow: vec4f,
  prevRelativeVP: mat4x4f,
  prevCamHigh: vec4f,
  prevCamLow: vec4f,
  // xy: current TAA jitter in UV, z: hdrScale, w: 0/1/2 invalid/stable/rebuilt
  options: vec4f,
  // xy: (1/width, 1/height), z: bitcast<f32>(frameSerial), w: reserved
  viewport: vec4f,
  // x: batchGroup, y: transformStride, z: maxTilesPerBatch, w: widthPx | (heightPx << 16)
  info: vec4u,
}

struct ResolveClusterRecord {
  aabbMin: vec3f,
  chunkWordOffset: u32,
  aabbMax: vec3f,
  packedBankCounts: u32,
  ownerPageSlot: u32,
  pageLocalCluster: u32,
  featureMeta: u32,
  featureDataByteOffset: u32,
}

struct ResolveInstanceRecord {
  color: vec4f,
  anchorHigh: vec4f,
  anchorLow: vec4f,
  info: vec4u,
}

@group(0) @binding(0) var<uniform> vf: VisResolveFrame;
@group(0) @binding(1) var visBuffer: texture_2d<u32>;
@group(0) @binding(2) var<storage, read> nonEmptyTiles: array<u32>;
@group(0) @binding(3) var<storage, read> binnedRefs: array<vec2u>;
@group(0) @binding(4) var<storage, read> clusterDirectory: array<ResolveClusterRecord>;
@group(0) @binding(5) var<storage, read> instances: array<ResolveInstanceRecord>;
@group(0) @binding(6) var<storage, read> transforms: array<mat4x4f>;
@group(2) @binding(0) var<storage, read> featureStyleArena: array<u32>;

struct ResolveTemporalOutput {
  @location(0) color: vec4f,
  @location(1) motion: vec2f,
  @location(2) surface: vec2f,
}

@vertex
fn drawVisTile(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  let tileOffset = vid / 6u;
  let corner = vid - tileOffset * 6u;
  let packed = nonEmptyTiles[tileOffset];
  let tx = packed & 0xffffu;
  let ty = packed >> 16u;
  let vpW = vf.info.w & 0xffffu;
  let vpH = vf.info.w >> 16u;
  let px0 = f32(tx * 8u);
  let py0 = f32(ty * 8u);
  let px1 = f32(min((tx + 1u) * 8u, vpW));
  let py1 = f32(min((ty + 1u) * 8u, vpH));

  let useX1 = corner == 2u || corner == 3u || corner == 5u;
  let useY1 = corner == 1u || corner == 4u || corner == 5u;
  let px = select(px0, px1, useX1);
  let py = select(py0, py1, useY1);
  let ndcX = px * vf.viewport.x * 2.0 - 1.0;
  let ndcY = 1.0 - py * vf.viewport.y * 2.0;
  return vec4f(ndcX, ndcY, 0.0, 1.0);
}

@fragment
fn resolveVisColor(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let visId = textureLoad(visBuffer, vec2i(pos.xy), 0).x;
  let bg = vf.info.x;
  if (visId == 0u || ((visId >> 28u) & 7u) != bg) {
    discard;
  }
  let refIdx = (visId >> 7u) & 0x1fffffu;
  let item = binnedRefs[refIdx];
  let inst = instances[item.y];
  if ((inst.info.z & (NANITE_INST_FLAG_INSTANCE_STYLE | NANITE_INST_FLAG_FEATURE_STYLE)) == 0u) {
    return vec4f(inst.color.rgb * vf.options.z, inst.color.a);
  }
  let triIdx = visId & 0x7fu;
  let rec = clusterDirectory[item.x & 0x7fffffffu];
  var triV0 = 0u;
  if (
    (inst.info.z & NANITE_INST_FLAG_FEATURE_STYLE) != 0u &&
    (rec.featureMeta & 0x80000000u) != 0u &&
    ((rec.featureMeta >> 29u) & 3u) == 2u
  ) {
    let bank = rec.packedBankCounts & 0xffu;
    let localBank = bank - bg * 3u;
    let hdr0 = readBankWord3(localBank, rec.chunkWordOffset);
    let triCount = (hdr0 >> 9u) & 0xffu;
    let stripWordOffset = readBankWord3(localBank, rec.chunkWordOffset + 7u);
    triV0 = decodeStripTriangle3(localBank, rec.chunkWordOffset + stripWordOffset, triCount, triIdx).x;
  }
  let styleOff = resolveNaniteStyleOffset(
    inst.info.y,
    inst.info.z,
    inst.info.w,
    rec.featureMeta,
    rec.featureDataByteOffset,
    triIdx,
    triV0
  );
  return evaluateNaniteStyleColor(inst.color, styleOff, vf.options.z);
}

@fragment
fn resolveVisTemporal(@builtin(position) pos: vec4f) -> ResolveTemporalOutput {
  let visId = textureLoad(visBuffer, vec2i(pos.xy), 0).x;
  let bg = vf.info.x;
  if (visId == 0u || ((visId >> 28u) & 7u) != bg) {
    discard;
  }
  let triIdx = visId & 0x7fu;
  let refIdx = (visId >> 7u) & 0x1fffffu;
  let item = binnedRefs[refIdx];
  let newlySelected = (item.x & 0x80000000u) != 0u;
  let rec = clusterDirectory[item.x & 0x7fffffffu];
  let inst = instances[item.y];

  let bank = rec.packedBankCounts & 0xffu;
  let localBank = bank - bg * 3u;
  let hdr0 = readBankWord3(localBank, rec.chunkWordOffset);
  let triCount = (hdr0 >> 9u) & 0xffu;
  let stripWordOffset = readBankWord3(localBank, rec.chunkWordOffset + 7u);
  let tri = decodeStripTriangle3(localBank, rec.chunkWordOffset + stripWordOffset, triCount, triIdx);

  let p0 = readLocalPosition3(localBank, rec.chunkWordOffset, hdr0, tri.x);
  let p1 = readLocalPosition3(localBank, rec.chunkWordOffset, hdr0, tri.y);
  let p2 = readLocalPosition3(localBank, rec.chunkWordOffset, hdr0, tri.z);

  let currRelOrigin = translateHighLowRelativeToEye(
    inst.anchorHigh.xyz,
    inst.anchorLow.xyz,
    vf.currCamHigh.xyz,
    vf.currCamLow.xyz
  );
  let currBaseClip = vf.currRelativeVP * vec4f(currRelOrigin, 1.0);
  let currMat = transforms[inst.info.x];
  let c0 = currMat * vec4f(p0, 0.0) + currBaseClip;
  let c1 = currMat * vec4f(p1, 0.0) + currBaseClip;
  let c2 = currMat * vec4f(p2, 0.0) + currBaseClip;

  let ndc = vec2f(pos.x * vf.viewport.x * 2.0 - 1.0, 1.0 - pos.y * vf.viewport.y * 2.0);
  let e0 = c0.xy - ndc * c0.w;
  let e1 = c1.xy - ndc * c1.w;
  let e2 = c2.xy - ndc * c2.w;
  let wb = cross(vec3f(e0.x, e1.x, e2.x), vec3f(e0.y, e1.y, e2.y));
  let sumB = wb.x + wb.y + wb.z;
  let b = select(vec3f(1.0, 0.0, 0.0), wb / sumB, abs(sumB) > 1e-12);

  let currClip = c0 * b.x + c1 * b.y + c2 * b.z;
  let depth = select(0.0, currClip.z / currClip.w, currClip.w != 0.0);
  var outColor = vec4f(inst.color.rgb * vf.options.z, inst.color.a);
  var styleDirty = false;
  if ((inst.info.z & (NANITE_INST_FLAG_INSTANCE_STYLE | NANITE_INST_FLAG_FEATURE_STYLE)) != 0u) {
    let styleOff = resolveNaniteStyleOffset(
      inst.info.y,
      inst.info.z,
      inst.info.w,
      rec.featureMeta,
      rec.featureDataByteOffset,
      triIdx,
      tri.x
    );
    if (styleOff != 0u) {
      outColor = evaluateNaniteStyleColor(inst.color, styleOff, vf.options.z);
      let frameSerial = bitcast<u32>(vf.viewport.z);
      styleDirty = frameSerial != 0u && featureStyleArena[styleOff + 10u] == frameSerial;
    }
  }
  var output = ResolveTemporalOutput(outColor, vec2f(0.0), vec2f(depth, -1.0));

  if (!styleDirty && vf.options.w > 0.0 && (vf.options.w == 1.0 || !newlySelected)) {
    let localP = p0 * b.x + p1 * b.y + p2 * b.z;
    let prevRelOrigin = translateHighLowRelativeToEye(
      inst.anchorHigh.xyz,
      inst.anchorLow.xyz,
      vf.prevCamHigh.xyz,
      vf.prevCamLow.xyz
    );
    let prevClip = transforms[vf.info.y + inst.info.x] * vec4f(localP, 0.0) +
      vf.prevRelativeVP * vec4f(prevRelOrigin, 1.0);
    if (currClip.w > 0.0 && prevClip.w > 0.0) {
      let currentUv = vec2f(pos.x * vf.viewport.x, pos.y * vf.viewport.y) - vf.options.xy;
      let prevNdc = prevClip.xyz / prevClip.w;
      let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      if (
        all(prevUv >= vec2f(0.0)) &&
        all(prevUv <= vec2f(1.0)) &&
        prevNdc.z > 0.0 &&
        prevNdc.z <= 1.0
      ) {
        output.motion = clamp(prevUv - currentUv, vec2f(-2.0), vec2f(2.0));
        output.surface.y = prevNdc.z;
      }
    }
  }
  return output;
}
