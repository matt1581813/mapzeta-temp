// GPU-driven Nanite selection outline mask rasterizer (writes rg8unorm: R=visibleGroup, G=occludedGroup, blend=max).
// Prepended with translateHighLowRelativeToEye.wgsl and naniteFeatureStyle.wgsl.
struct OutlineClusterRecord {
  aabbMin: vec3f,
  chunkWordOffset: u32,
  aabbMax: vec3f,
  packedBankCounts: u32,
  ownerPageSlot: u32,
  pageLocalCluster: u32,
  featureMeta: u32,
  featureDataByteOffset: u32,
}

struct OutlineInstanceRecord {
  color: vec4f,
  anchorHigh: vec4f,
  anchorLow: vec4f,
  info: vec4u,
}

struct OutlineModelView {
  relativeViewProjection: mat4x4f,
  cameraHigh: vec4f,
  cameraLow: vec4f,
}

struct OutlineMaskParams {
  // x: bankIndex, y: outlineRefsBufferWordOffset (in workArenaWords), z: reserved, w: reserved
  info: vec4u,
}

@group(0) @binding(0) var<storage, read> chunkBank: array<u32>;
@group(0) @binding(1) var<storage, read> clusterDirectory: array<OutlineClusterRecord>;
@group(0) @binding(2) var<storage, read> workArenaWords: array<u32>;
@group(0) @binding(3) var<storage, read> instances: array<OutlineInstanceRecord>;
@group(0) @binding(4) var<storage, read> transforms: array<mat4x4f>;
@group(0) @binding(5) var<storage, read> featureStyleArena: array<u32>;
@group(1) @binding(0) var<uniform> modelView: OutlineModelView;
@group(2) @binding(0) var<uniform> maskParams: OutlineMaskParams;
@group(2) @binding(1) var opaqueDepth: texture_depth_2d;
@group(2) @binding(2) var<storage, read_write> tileActive: array<atomic<u32>>;

struct OutlineMaskVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) groupNorm: f32,
}

fn readOutlineBits(baseWord: u32, bitOffset: u32, bitWidth: u32) -> u32 {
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

fn outlineStripBit(value: u32, index: u32) -> i32 {
  return -i32((value >> (index & 31u)) & 1u);
}

fn outlineStripIndexBits(indexBaseWord: u32, offset: i32) -> u32 {
  let wordIdx = u32(i32(indexBaseWord) + (offset >> 5u));
  let shift = u32(offset & 31);
  let lo = chunkBank[wordIdx] >> shift;
  let hi = chunkBank[wordIdx + 1u];
  let hiPart = select(hi << (32u - shift), 0u, shift == 0u);
  return lo | hiPart;
}

// UE5.9 native triangle strip decoder (NaniteTranscode.usf, commit 726c6b8ecaf688541ecab4dac2c4829a86afec84).
// Copyright Epic Games, Inc. All Rights Reserved.
fn decodeOutlineStripTriangle(stripBase: u32, triCount: u32, triangle: u32) -> vec3u {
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
  let start = outlineStripBit(s, b);
  let left = outlineStripBit(l, b);
  let reference = outlineStripBit(w, b);
  let previous = news - 1u;
  var data = outlineStripIndexBits(indexBaseWord, (i32(refs) + ~start) * 5);
  var result: vec3u;
  if (start != 0) {
    let minus = (left << 1u) + reference;
    var next = news;
    if (minus <= -1) { result.x = previous - (data & 31u); data >>= 5u; } else { result.x = next; next++; }
    if (minus <= -2) { result.y = previous - (data & 31u); data >>= 5u; } else { result.y = next; next++; }
    if (minus <= -3) { result.z = previous - (data & 31u); } else { result.z = next; }
  } else {
    let prev = b - 1u;
    let prevStart = outlineStripBit(s, prev);
    let prevHead = outlineStripBit(heads, prev);
    let prevNew = prevStart & (3 - i32((((l >> prev) & 1u) * 2u) | ((w >> prev) & 1u)));
    result.y = u32(i32(previous) + (prevHead & (prevNew - i32(data & 31u))));
    result.z = u32(i32(news) + (reference & (-1 - i32((data >> 5u) & 31u))));
    let search = (s | (l ^ u32(left))) & before;
    let found = 31u - countLeadingZeros(search);
    let foundStart = outlineStripBit(s, found);
    let foundBefore = (1u << found) - 1u;
    let foundRefs = refBefore + countOneBits(sl & foundBefore) * 2u + countOneBits(w & foundBefore);
    let foundNews = newBefore + countOneBits(s & foundBefore) * 2u + found - (foundRefs - refBefore);
    let foundCount = ((l >> found) & 1u) * 2u + ((w >> found) & 1u);
    let readOffset = select(1, left, foundStart != 0);
    let foundIndex = foundNews - 1u - (outlineStripIndexBits(indexBaseWord, (i32(foundRefs) - readOffset) * 5) & 31u);
    let condition = select(outlineStripBit(heads, found - 1u) != 0, i32(foundCount) >= 1 - left, foundStart != 0);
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

fn readOutlineLocalPosition(clusterWord: u32, hdr0: u32, localVertex: u32) -> vec3f {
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
  let qx = i32(readOutlineBits(clusterWord + 8u, bitBase, bx));
  let qy = i32(readOutlineBits(clusterWord + 8u, bitBase + bx, by));
  let qz = i32(readOutlineBits(clusterWord + 8u, bitBase + bx + by, bz));
  let ox = bitcast<i32>(chunkBank[clusterWord + 1u]);
  let oy = bitcast<i32>(chunkBank[clusterWord + 2u]);
  let oz = bitcast<i32>(chunkBank[clusterWord + 3u]);
  let scale = bitcast<f32>(chunkBank[clusterWord + 4u]);
  return vec3f(vec3i(ox + qx, oy + qy, oz + qz)) * scale;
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
  let tri = decodeOutlineStripTriangle(rec.chunkWordOffset + stripWordOffset, triCount, triIdx);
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
  var localPos = readOutlineLocalPosition(rec.chunkWordOffset, hdr0, localV);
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
