// Shared 3-bank chunk decoder for unified Nanite Opaque-2 deferred tile resolve.
// Bound at @group(1) bindings 0..2 so fragment stage stays within the 7 storage-buffer WebGPU 1.0 Core budget.
@group(1) @binding(0) var<storage, read> bank0: array<u32>;
@group(1) @binding(1) var<storage, read> bank1: array<u32>;
@group(1) @binding(2) var<storage, read> bank2: array<u32>;

fn readBankWord3(localBank: u32, wordIdx: u32) -> u32 {
  switch (localBank) {
    case 0u: { return bank0[wordIdx]; }
    case 1u: { return bank1[wordIdx]; }
    default: { return bank2[wordIdx]; }
  }
}

fn readBits3(localBank: u32, baseWord: u32, bitOffset: u32, bitWidth: u32) -> u32 {
  if (bitWidth == 0u) {
    return 0u;
  }
  let wordIdx = baseWord + (bitOffset >> 5u);
  let shift = bitOffset & 31u;
  let mask = (1u << bitWidth) - 1u;
  let lo = readBankWord3(localBank, wordIdx) >> shift;
  let hi = readBankWord3(localBank, wordIdx + 1u);
  let hiPart = select(hi << (32u - shift), 0u, shift == 0u);
  return (lo | hiPart) & mask;
}

fn stripBit3(value: u32, index: u32) -> i32 {
  return -i32((value >> (index & 31u)) & 1u);
}

fn stripIndexBits3(localBank: u32, indexBaseWord: u32, offset: i32) -> u32 {
  let wordIdx = u32(i32(indexBaseWord) + (offset >> 5u));
  let shift = u32(offset & 31);
  let lo = readBankWord3(localBank, wordIdx) >> shift;
  let hi = readBankWord3(localBank, wordIdx + 1u);
  let hiPart = select(hi << (32u - shift), 0u, shift == 0u);
  return lo | hiPart;
}

// UE5.9 native triangle strip decoder (NaniteTranscode.usf, commit 726c6b8ecaf688541ecab4dac2c4829a86afec84).
// Copyright Epic Games, Inc. All Rights Reserved.
fn decodeStripTriangle3(localBank: u32, stripBase: u32, triCount: u32, triangle: u32) -> vec3u {
  let stripDwords = (triCount + 31u) >> 5u;
  let indexBaseWord = stripBase + 2u + stripDwords * 3u;
  let refPrefixes = readBankWord3(localBank, stripBase);
  let newPrefixes = readBankWord3(localBank, stripBase + 1u);
  let dword = triangle >> 5u;
  let b = triangle & 31u;
  let maskBase = stripBase + 2u + dword * 3u;
  let s = readBankWord3(localBank, maskBase);
  let l = readBankWord3(localBank, maskBase + 1u);
  let w = readBankWord3(localBank, maskBase + 2u);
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
  let start = stripBit3(s, b);
  let left = stripBit3(l, b);
  let reference = stripBit3(w, b);
  let previous = news - 1u;
  var data = stripIndexBits3(localBank, indexBaseWord, (i32(refs) + ~start) * 5);
  var result: vec3u;
  if (start != 0) {
    let minus = (left << 1u) + reference;
    var next = news;
    if (minus <= -1) { result.x = previous - (data & 31u); data >>= 5u; } else { result.x = next; next++; }
    if (minus <= -2) { result.y = previous - (data & 31u); data >>= 5u; } else { result.y = next; next++; }
    if (minus <= -3) { result.z = previous - (data & 31u); } else { result.z = next; }
  } else {
    let prev = b - 1u;
    let prevStart = stripBit3(s, prev);
    let prevHead = stripBit3(heads, prev);
    let prevNew = prevStart & (3 - i32((((l >> prev) & 1u) * 2u) | ((w >> prev) & 1u)));
    result.y = u32(i32(previous) + (prevHead & (prevNew - i32(data & 31u))));
    result.z = u32(i32(news) + (reference & (-1 - i32((data >> 5u) & 31u))));
    let search = (s | (l ^ u32(left))) & before;
    let found = 31u - countLeadingZeros(search);
    let foundStart = stripBit3(s, found);
    let foundBefore = (1u << found) - 1u;
    let foundRefs = refBefore + countOneBits(sl & foundBefore) * 2u + countOneBits(w & foundBefore);
    let foundNews = newBefore + countOneBits(s & foundBefore) * 2u + found - (foundRefs - refBefore);
    let foundCount = ((l >> found) & 1u) * 2u + ((w >> found) & 1u);
    let readOffset = select(1, left, foundStart != 0);
    let foundIndex = foundNews - 1u - (stripIndexBits3(localBank, indexBaseWord, (i32(foundRefs) - readOffset) * 5) & 31u);
    let condition = select(stripBit3(heads, found - 1u) != 0, i32(foundCount) >= 1 - left, foundStart != 0);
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

fn decodeClusterTriangle3(localBank: u32, hdr0: u32, stripBase: u32, triCount: u32, triangle: u32) -> vec3u {
  if (((hdr0 >> 17u) & 4u) != 0u) {
    let packed = readBankWord3(localBank, stripBase + triangle);
    return vec3u(packed & 0xffu, (packed >> 8u) & 0xffu, (packed >> 16u) & 0xffu);
  }
  return decodeStripTriangle3(localBank, stripBase, triCount, triangle);
}

fn readLocalUvSet3(localBank: u32, chunkWord: u32, hdr0: u32, localVertex: u32, uvSetIdx: u32) -> vec2f {
  if (((hdr0 >> 17u) & 2u) == 0u) {
    return vec2f(0.0);
  }
  let rawCount = (hdr0 >> 25u) & 7u;
  let uvSetCount = select(rawCount, 1u, rawCount == 0u);
  if (uvSetIdx >= uvSetCount) {
    return vec2f(0.0);
  }
  let posBitsPacked = readBankWord3(localBank, chunkWord + 5u);
  let uvWordOffset = (posBitsPacked >> 21u) & 0x7ffu;
  if (uvWordOffset == 0u) {
    return vec2f(0.0);
  }
  let vertexCount = hdr0 & 0x1ffu;
  let uvSetStride = 4u + vertexCount;
  let uvBase = chunkWord + uvWordOffset + uvSetIdx * uvSetStride;
  let minU = bitcast<f32>(readBankWord3(localBank, uvBase));
  let minV = bitcast<f32>(readBankWord3(localBank, uvBase + 1u));
  let scaleU = bitcast<f32>(readBankWord3(localBank, uvBase + 2u));
  let scaleV = bitcast<f32>(readBankWord3(localBank, uvBase + 3u));
  let packedUv = readBankWord3(localBank, uvBase + 4u + localVertex);
  let qu = f32(packedUv & 0xffffu);
  let qv = f32(packedUv >> 16u);
  return vec2f(minU + qu * scaleU, minV + qv * scaleV);
}

fn readLocalUv3(localBank: u32, chunkWord: u32, hdr0: u32, localVertex: u32) -> vec2f {
  return readLocalUvSet3(localBank, chunkWord, hdr0, localVertex, 0u);
}

fn readLocalPosition3(localBank: u32, chunkWord: u32, hdr0: u32, localVertex: u32) -> vec3f {
  if (((hdr0 >> 17u) & 1u) != 0u) {
    let posBase = chunkWord + 8u + localVertex * 3u;
    return vec3f(
      bitcast<f32>(readBankWord3(localBank, posBase)),
      bitcast<f32>(readBankWord3(localBank, posBase + 1u)),
      bitcast<f32>(readBankWord3(localBank, posBase + 2u))
    );
  }
  let posBitsPacked = readBankWord3(localBank, chunkWord + 5u);
  let bx = posBitsPacked & 0x1fu;
  let by = (posBitsPacked >> 5u) & 0x1fu;
  let bz = (posBitsPacked >> 10u) & 0x1fu;
  let sumBits = (posBitsPacked >> 15u) & 0x3fu;
  let bitBase = localVertex * sumBits;
  let qx = i32(readBits3(localBank, chunkWord + 8u, bitBase, bx));
  let qy = i32(readBits3(localBank, chunkWord + 8u, bitBase + bx, by));
  let qz = i32(readBits3(localBank, chunkWord + 8u, bitBase + bx + by, bz));
  let ox = bitcast<i32>(readBankWord3(localBank, chunkWord + 1u));
  let oy = bitcast<i32>(readBankWord3(localBank, chunkWord + 2u));
  let oz = bitcast<i32>(readBankWord3(localBank, chunkWord + 3u));
  let scale = bitcast<f32>(readBankWord3(localBank, chunkWord + 4u));
  return vec3f(vec3i(ox + qx, oy + qy, oz + qz)) * scale;
}

fn readLocalNormal3(localBank: u32, chunkWord: u32, hdr0: u32, localVertex: u32) -> vec3f {
  let normBits = (hdr0 >> 20u) & 0x1fu;
  if (normBits == 0u) {
    return vec3f(0.0);
  }
  let normalWordOffset = readBankWord3(localBank, chunkWord + 6u);
  let bitBase = localVertex * normBits * 2u;
  let qx = readBits3(localBank, chunkWord + normalWordOffset, bitBase, normBits);
  let qy = readBits3(localBank, chunkWord + normalWordOffset, bitBase + normBits, normBits);
  let mask = (1u << normBits) - 1u;
  let scale = 2.0 / f32(mask);
  var x = f32(qx & mask) * scale - 1.0;
  var y = f32(qy & mask) * scale - 1.0;
  let z = 1.0 - abs(x) - abs(y);
  let fold = clamp(-z, 0.0, 1.0);
  x += select(fold, -fold, x >= 0.0);
  y += select(fold, -fold, y >= 0.0);
  let v = vec3f(x, y, z);
  let len = length(v);
  return select(vec3f(0.0), v / len, len > 1e-6);
}
