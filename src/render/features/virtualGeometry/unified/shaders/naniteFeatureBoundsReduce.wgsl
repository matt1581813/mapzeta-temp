// GPU-driven per-feature local AABB & centroid reduction from resident Nanite clusters (WebGPU 1.0 Core).
// Prepended with naniteFeatureStyle.wgsl.
struct ReduceParams {
  // x: itemCount, y: localCount, z: bankIndex, w: itemStart
  info: vec4u,
}

struct ReduceClusterRecord {
  aabbMin: vec3f,
  chunkWordOffset: u32,
  aabbMax: vec3f,
  packedBankCounts: u32,
  ownerPageSlot: u32,
  pageLocalCluster: u32,
  featureMeta: u32,
  featureDataByteOffset: u32,
}

@group(0) @binding(0) var<uniform> rp: ReduceParams;
@group(0) @binding(1) var<storage, read> clusterDirectory: array<ReduceClusterRecord>;
@group(0) @binding(2) var<storage, read> chunkBank: array<u32>;
@group(0) @binding(3) var<storage, read> featureStyleArena: array<u32>;
// Each entry: x = clusterSlot, y = representative component index, z = reserved, w = reserved
@group(0) @binding(4) var<storage, read> clusterList: array<vec4u>;
// Per-feature 8 words: [minX, minY, minZ, maxX, maxY, maxZ (ordered u32), repCompIndex, validFlag]
@group(0) @binding(5) var<storage, read_write> featureBounds: array<atomic<u32>>;

fn floatToOrderedU32(v: f32) -> u32 {
  let u = bitcast<u32>(v);
  return select(u | 0x80000000u, ~u, (u & 0x80000000u) != 0u);
}

fn readReduceBits(baseWord: u32, bitOffset: u32, bitWidth: u32) -> u32 {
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

fn stripBit(value: u32, index: u32) -> i32 {
  return -i32((value >> (index & 31u)) & 1u);
}

// Signed offsets intentionally read into the dword immediately before indexBaseWord (trailing stripBitmasks).
fn stripIndexBits(indexBaseWord: u32, offset: i32) -> u32 {
  let wordIdx = u32(i32(indexBaseWord) + (offset >> 5u));
  let shift = u32(offset & 31);
  let lo = chunkBank[wordIdx];
  if (shift == 0u) {
    return lo;
  }
  return (lo >> shift) | (chunkBank[wordIdx + 1u] << (32u - shift));
}

// UE5.9 native triangle strip decoder (NaniteTranscode.usf, commit 726c6b8ecaf688541ecab4dac2c4829a86afec84).
// Copyright Epic Games, Inc. All Rights Reserved.
fn decodeReduceStripTriangle(stripBase: u32, triCount: u32, triangle: u32) -> vec3u {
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
  let start = stripBit(s, b);
  let left = stripBit(l, b);
  let reference = stripBit(w, b);
  let previous = news - 1u;
  var data = stripIndexBits(indexBaseWord, (i32(refs) + ~start) * 5);
  var result: vec3u;
  if (start != 0) {
    let minus = (left << 1u) + reference;
    var next = news;
    if (minus <= -1) { result.x = previous - (data & 31u); data >>= 5u; } else { result.x = next; next++; }
    if (minus <= -2) { result.y = previous - (data & 31u); data >>= 5u; } else { result.y = next; next++; }
    if (minus <= -3) { result.z = previous - (data & 31u); } else { result.z = next; }
  } else {
    let prev = b - 1u;
    let prevStart = stripBit(s, prev);
    let prevHead = stripBit(heads, prev);
    let prevNew = prevStart & (3 - i32((((l >> prev) & 1u) * 2u) | ((w >> prev) & 1u)));
    result.y = u32(i32(previous) + (prevHead & (prevNew - i32(data & 31u))));
    result.z = u32(i32(news) + (reference & (-1 - i32((data >> 5u) & 31u))));
    let search = (s | (l ^ u32(left))) & before;
    let found = 31u - countLeadingZeros(search);
    let foundStart = stripBit(s, found);
    let foundBefore = (1u << found) - 1u;
    let foundRefs = refBefore + countOneBits(sl & foundBefore) * 2u + countOneBits(w & foundBefore);
    let foundNews = newBefore + countOneBits(s & foundBefore) * 2u + found - (foundRefs - refBefore);
    let foundCount = ((l >> found) & 1u) * 2u + ((w >> found) & 1u);
    let readOffset = select(1, left, foundStart != 0);
    let foundIndex = foundNews - 1u - (stripIndexBits(indexBaseWord, (i32(foundRefs) - readOffset) * 5) & 31u);
    let condition = select(stripBit(heads, found - 1u) != 0, i32(foundCount) >= 1 - left, foundStart != 0);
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

fn readReduceLocalPos(clusterWord: u32, hdr0: u32, localVertex: u32) -> vec3f {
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
  let qx = i32(readReduceBits(clusterWord + 8u, bitBase, bx));
  let qy = i32(readReduceBits(clusterWord + 8u, bitBase + bx, by));
  let qz = i32(readReduceBits(clusterWord + 8u, bitBase + bx + by, bz));
  let ox = bitcast<i32>(chunkBank[clusterWord + 1u]);
  let oy = bitcast<i32>(chunkBank[clusterWord + 2u]);
  let oz = bitcast<i32>(chunkBank[clusterWord + 3u]);
  let scale = bitcast<f32>(chunkBank[clusterWord + 4u]);
  return vec3f(vec3i(ox + qx, oy + qy, oz + qz)) * scale;
}

fn expandFeatureBounds(localId: u32, pMin: vec3f, pMax: vec3f, compIndex: u32) {
  if (localId >= rp.info.y) {
    return;
  }
  let base = localId * 8u;
  // Once a feature's initial bounds are locked (flag == 2), streaming finer detail pages must not
  // drift its centroid or jitter its exploded position.
  if (atomicLoad(&featureBounds[base + 7u]) == 2u) {
    return;
  }
  atomicMin(&featureBounds[base], floatToOrderedU32(pMin.x));
  atomicMin(&featureBounds[base + 1u], floatToOrderedU32(pMin.y));
  atomicMin(&featureBounds[base + 2u], floatToOrderedU32(pMin.z));
  atomicMax(&featureBounds[base + 3u], floatToOrderedU32(pMax.x));
  atomicMax(&featureBounds[base + 4u], floatToOrderedU32(pMax.y));
  atomicMax(&featureBounds[base + 5u], floatToOrderedU32(pMax.z));
  atomicMin(&featureBounds[base + 6u], compIndex);
  atomicStore(&featureBounds[base + 7u], 1u);
}

@compute @workgroup_size(64)
fn initFeatureBounds(@builtin(global_invocation_id) gid: vec3u) {
  let localId = gid.x;
  if (localId >= rp.info.y) {
    return;
  }
  let base = localId * 8u;
  atomicStore(&featureBounds[base], 0xffffffffu);
  atomicStore(&featureBounds[base + 1u], 0xffffffffu);
  atomicStore(&featureBounds[base + 2u], 0xffffffffu);
  atomicStore(&featureBounds[base + 3u], 0u);
  atomicStore(&featureBounds[base + 4u], 0u);
  atomicStore(&featureBounds[base + 5u], 0u);
  atomicStore(&featureBounds[base + 6u], 0xffffffffu);
  atomicStore(&featureBounds[base + 7u], 0u);
}

@compute @workgroup_size(64)
fn reduceFeatureBounds(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= rp.info.x) {
    return;
  }
  let item = clusterList[rp.info.w + idx];
  let clusterSlot = item.x;
  let compIndex = item.y;
  let rec = clusterDirectory[clusterSlot];
  if ((rec.packedBankCounts & 0xffu) != rp.info.z) {
    return;
  }
  if ((rec.featureMeta & 0x80000000u) == 0u) {
    return;
  }
  let mode = (rec.featureMeta >> 29u) & 3u;
  if (mode == 0u) {
    let constantId = rec.featureMeta & 0x1fffffffu;
    if (constantId != 0x1fffffffu) {
      expandFeatureBounds(constantId, rec.aabbMin, rec.aabbMax, compIndex);
    }
    return;
  }
  let hdr0 = chunkBank[rec.chunkWordOffset];
  let triCount = (hdr0 >> 9u) & 0xffu;
  let stripWordOffset = chunkBank[rec.chunkWordOffset + 7u];
  let stripBase = rec.chunkWordOffset + stripWordOffset;
  // Both mode 1 (per-triangle) and mode 2 (per-vertex via provoking first vertex tri.x) decode exact
  // triangle vertices to match Raster / VisRaster / VisResolve / Pick / Outline attribution bit-for-bit.
  for (var t = 0u; t < triCount; t++) {
    let tri = decodeReduceStripTriangle(stripBase, triCount, t);
    let localId = decodeClusterFeatureId(rec.featureMeta, rec.featureDataByteOffset, t, tri.x);
    if (localId < rp.info.y) {
      let p0 = readReduceLocalPos(rec.chunkWordOffset, hdr0, tri.x);
      let p1 = readReduceLocalPos(rec.chunkWordOffset, hdr0, tri.y);
      let p2 = readReduceLocalPos(rec.chunkWordOffset, hdr0, tri.z);
      let tMin = min(p0, min(p1, p2));
      let tMax = max(p0, max(p1, p2));
      expandFeatureBounds(localId, tMin, tMax, compIndex);
    }
  }
}

@compute @workgroup_size(64)
fn lockFeatureBounds(@builtin(global_invocation_id) gid: vec3u) {
  let localId = gid.x;
  if (localId >= rp.info.y) {
    return;
  }
  let base = localId * 8u;
  if (atomicLoad(&featureBounds[base + 7u]) == 1u) {
    atomicStore(&featureBounds[base + 7u], 2u);
  }
}
