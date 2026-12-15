// Direct hardware Visibility Buffer rasterizer from binnedRefs (writes r32uint visId + Reverse-Z depth).
// Prepended with translateHighLowRelativeToEye.wgsl and naniteFeatureStyle.wgsl.
struct VisClusterRecord {
  aabbMin: vec3f,
  chunkWordOffset: u32,
  aabbMax: vec3f,
  packedBankCounts: u32,
  ownerPageSlot: u32,
  pageLocalCluster: u32,
  featureMeta: u32,
  featureDataByteOffset: u32,
}

struct VisInstanceRecord {
  color: vec4f,
  anchorHigh: vec4f,
  anchorLow: vec4f,
  info: vec4u,
}

struct VisModelView {
  relativeViewProjection: mat4x4f,
  cameraHigh: vec4f,
  cameraLow: vec4f,
}

@group(0) @binding(0) var<storage, read> chunkBank: array<u32>;
@group(0) @binding(1) var<storage, read> clusterDirectory: array<VisClusterRecord>;
@group(0) @binding(2) var<storage, read> binnedRefs: array<vec2u>;
@group(0) @binding(3) var<storage, read> binWords: array<u32>;
@group(0) @binding(4) var<storage, read> instances: array<VisInstanceRecord>;
@group(0) @binding(5) var<storage, read> transforms: array<mat4x4f>;
@group(1) @binding(0) var<uniform> modelView: VisModelView;
@group(2) @binding(0) var<storage, read> featureStyleArena: array<u32>;

struct VisRasterVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) visId: u32,
}

fn readVisBits(baseWord: u32, bitOffset: u32, bitWidth: u32) -> u32 {
  if (bitWidth == 0u) {
    return 0u;
  }
  let wordIdx = baseWord + (bitOffset >> 5u);
  let shift = bitOffset & 31u;
  let mask = (1u << bitWidth) - 1u;
  let lo = chunkBank[wordIdx] >> shift;
  let hi = chunkBank[wordIdx + 1u];
  let hiPart = select(hi << (32u - shift), 0u, shift == 0u);
  return (lo | hiPart) & mask;
}

fn visStripBit(value: u32, index: u32) -> i32 {
  return -i32((value >> (index & 31u)) & 1u);
}

fn visStripIndexBits(indexBaseWord: u32, offset: i32) -> u32 {
  let wordIdx = u32(i32(indexBaseWord) + (offset >> 5u));
  let shift = u32(offset & 31);
  let lo = chunkBank[wordIdx] >> shift;
  let hi = chunkBank[wordIdx + 1u];
  let hiPart = select(hi << (32u - shift), 0u, shift == 0u);
  return lo | hiPart;
}

// UE5.9 native triangle strip decoder (NaniteTranscode.usf, commit 726c6b8ecaf688541ecab4dac2c4829a86afec84).
// Copyright Epic Games, Inc. All Rights Reserved.
fn decodeVisStripTriangle(stripBase: u32, triCount: u32, triangle: u32) -> vec3u {
  let stripDwords = (triCount + 31u) >> 5u;
  let indexBaseWord = stripBase + 2u + stripDwords * 3u;
  let refPrefixes = chunkBank[stripBase];
  let newPrefixes = chunkBank[stripBase + 1u];
  let dword = triangle >> 5u;
  let b = triangle & 31u;
  let maskBase = stripBase + 2u + dword * 3u;
  let s = chunkBank[maskBase];
  let l = chunkBank[maskBase + 1u];
  let w = chunkBank[maskBase + 2u];
  let sl = s & l;
  let heads = (sl | ~s) & w;
  let before = (1u << b) - 1u;
  var refBefore = 0u;
  var newBefore = 0u;
  if (dword != 0u) {
    refBefore = (refPrefixes >> ((dword - 1u) * 10u)) & 1023u;
    newBefore = (newPrefixes >> ((dword - 1u) * 10u)) & 1023u;
  }
  let refs = refBefore + countOneBits(sl & before) * 2u + countOneBits(w & before);
  let news = newBefore + countOneBits(s & before) * 2u + b - (refs - refBefore);
  let start = visStripBit(s, b);
  let left = visStripBit(l, b);
  let reference = visStripBit(w, b);
  let previous = news - 1u;
  var data = visStripIndexBits(indexBaseWord, (i32(refs) + ~start) * 5);
  var result: vec3u;
  if (start != 0) {
    let minus = (left << 1u) + reference;
    var next = news;
    if (minus <= -1) { result.x = previous - (data & 31u); data >>= 5u; } else { result.x = next; next++; }
    if (minus <= -2) { result.y = previous - (data & 31u); data >>= 5u; } else { result.y = next; next++; }
    if (minus <= -3) { result.z = previous - (data & 31u); } else { result.z = next; }
  } else {
    let prev = b - 1u;
    let prevStart = visStripBit(s, prev);
    let prevHead = visStripBit(heads, prev);
    let prevNew = prevStart & (3 - i32((((l >> prev) & 1u) * 2u) | ((w >> prev) & 1u)));
    result.y = u32(i32(previous) + (prevHead & (prevNew - i32(data & 31u))));
    result.z = u32(i32(news) + (reference & (-1 - i32((data >> 5u) & 31u))));
    let search = (s | (l ^ u32(left))) & before;
    let found = 31u - countLeadingZeros(search);
    let foundStart = visStripBit(s, found);
    let foundBefore = (1u << found) - 1u;
    let foundRefs = refBefore + countOneBits(sl & foundBefore) * 2u + countOneBits(w & foundBefore);
    let foundNews = newBefore + countOneBits(s & foundBefore) * 2u + found - (foundRefs - refBefore);
    let foundCount = ((l >> found) & 1u) * 2u + ((w >> found) & 1u);
    let readOffset = select(1, left, foundStart != 0);
    let foundIndex = foundNews - 1u - (visStripIndexBits(indexBaseWord, (i32(foundRefs) - readOffset) * 5) & 31u);
    let condition = select(visStripBit(heads, found - 1u) != 0, i32(foundCount) >= 1 - left, foundStart != 0);
    let foundNew = i32(foundNews) + select(-1, left & select(0, 1, foundCount == 0u), foundStart != 0);
    result.x = select(u32(foundNew), foundIndex, condition);
    if (left != 0) {
      result = result.xzy;
    }
  }
  if (result.y < min(result.x, result.z)) {
    result = result.yzx;
  } else if (result.z < min(result.x, result.y)) {
    result = result.zxy;
  }
  return result;
}

fn readVisLocalPosition(clusterWord: u32, hdr0: u32, localVertex: u32) -> vec3f {
  if (((hdr0 >> 17u) & 1u) != 0u) {
    let posBase = clusterWord + 8u + localVertex * 3u;
    return vec3f(
      bitcast<f32>(chunkBank[posBase]),
      bitcast<f32>(chunkBank[posBase + 1u]),
      bitcast<f32>(chunkBank[posBase + 2u])
    );
  }
  let posBitsPacked = chunkBank[clusterWord + 5u];
  let bx = posBitsPacked & 0x1fu;
  let by = (posBitsPacked >> 5u) & 0x1fu;
  let bz = (posBitsPacked >> 10u) & 0x1fu;
  let sumBits = (posBitsPacked >> 15u) & 0x3fu;
  let bitBase = localVertex * sumBits;
  let qx = i32(readVisBits(clusterWord + 8u, bitBase, bx));
  let qy = i32(readVisBits(clusterWord + 8u, bitBase + bx, by));
  let qz = i32(readVisBits(clusterWord + 8u, bitBase + bx + by, bz));
  let ox = bitcast<i32>(chunkBank[clusterWord + 1u]);
  let oy = bitcast<i32>(chunkBank[clusterWord + 2u]);
  let oz = bitcast<i32>(chunkBank[clusterWord + 3u]);
  let scale = bitcast<f32>(chunkBank[clusterWord + 4u]);
  return vec3f(vec3i(ox + qx, oy + qy, oz + qz)) * scale;
}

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
  let tri = decodeVisStripTriangle(rec.chunkWordOffset + stripWordOffset, triCount, triIdx);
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
  var localPos = readVisLocalPosition(rec.chunkWordOffset, hdr0, localV);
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
