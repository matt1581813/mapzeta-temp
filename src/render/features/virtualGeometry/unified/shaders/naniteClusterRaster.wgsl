// Unified Nanite cluster vertex puller for compact bit-packed/f32 + UE5.9 native strip chunks.
// Prepended with translateHighLowRelativeToEye.wgsl and naniteFeatureStyle.wgsl.
struct ClusterRecord {
  aabbMin: vec3f,
  chunkWordOffset: u32,
  aabbMax: vec3f,
  packedBankCounts: u32,
  ownerPageSlot: u32,
  pageLocalCluster: u32,
  featureMeta: u32,
  featureDataByteOffset: u32,
}

struct InstanceRecord {
  color: vec4f,
  anchorHigh: vec4f,
  anchorLow: vec4f,
  info: vec4u,
}

struct ModelView {
  relativeViewProjection: mat4x4f,
  cameraHigh: vec4f,
  cameraLow: vec4f,
}

struct RasterFrame {
  previousRelativeViewProjection: mat4x4f,
  previousCameraHigh: vec4f,
  previousCameraLow: vec4f,
  // XY: current raster jitter, Z: HDR scale, W: 0/1/2 for invalid/stable/rebuilt.
  options: vec4f,
  // X: transformStride (previous transforms live at [X, 2*X)), Y: totalBins per phase, Z: frameSerial.
  frameInfo: vec4u,
}

@group(0) @binding(0) var<storage, read> chunkBank: array<u32>;
@group(0) @binding(1) var<storage, read> clusterDirectory: array<ClusterRecord>;
@group(0) @binding(2) var<storage, read> binnedRefs: array<vec2u>;
@group(0) @binding(3) var<storage, read> binWords: array<u32>;
@group(0) @binding(4) var<storage, read> instances: array<InstanceRecord>;
@group(0) @binding(5) var<storage, read> transforms: array<mat4x4f>;
@group(1) @binding(0) var<uniform> modelView: ModelView;
@group(2) @binding(0) var<uniform> rasterFrame: RasterFrame;
@group(2) @binding(1) var<storage, read> featureStyleArena: array<u32>;

struct RasterVertex {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
  @location(1) dynamicFlag: f32,
}

struct TemporalRasterVertex {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
  @location(1) currentClip: vec4f,
  @location(2) previousClip: vec4f,
}

struct ClusterTemporalOutput {
  @location(0) color: vec4f,
  @location(1) motion: vec2f,
  @location(2) surface: vec2f,
}

fn readBits(baseWord: u32, bitOffset: u32, bitWidth: u32) -> u32 {
  if (bitWidth == 0u) {
    return 0u;
  }
  let wordIdx = baseWord + (bitOffset >> 5u);
  let shift = bitOffset & 31u;
  let mask = (1u << bitWidth) - 1u;
  var val = chunkBank[wordIdx] >> shift;
  if (shift + bitWidth > 32u) {
    val |= chunkBank[wordIdx + 1u] << (32u - shift);
  }
  return val & mask;
}

fn stripBit(value: u32, index: u32) -> i32 {
  return -i32((value >> (index & 31u)) & 1u);
}

// Signed offsets intentionally read into the dword immediately before indexBaseWord (landing in trailing stripBitmasks).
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
fn decodeStripTriangle(stripBase: u32, triCount: u32, triangle: u32) -> vec3u {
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

fn readLocalPosition(clusterWord: u32, hdr0: u32, localVertex: u32) -> vec3f {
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
  let qx = i32(readBits(clusterWord + 8u, bitBase, bx));
  let qy = i32(readBits(clusterWord + 8u, bitBase + bx, by));
  let qz = i32(readBits(clusterWord + 8u, bitBase + bx + by, bz));
  let ox = bitcast<i32>(chunkBank[clusterWord + 1u]);
  let oy = bitcast<i32>(chunkBank[clusterWord + 2u]);
  let oz = bitcast<i32>(chunkBank[clusterWord + 3u]);
  let scale = bitcast<f32>(chunkBank[clusterWord + 4u]);
  return vec3f(vec3i(ox + qx, oy + qy, oz + qz)) * scale;
}

fn readLocalNormal(clusterWord: u32, hdr0: u32, localVertex: u32) -> vec3f {
  let normBits = (hdr0 >> 20u) & 0x1fu;
  if (normBits == 0u) {
    return vec3f(0.0, 0.0, 1.0);
  }
  let normalWordOffset = chunkBank[clusterWord + 6u];
  let bitBase = localVertex * normBits * 2u;
  let qx = readBits(clusterWord + normalWordOffset, bitBase, normBits);
  let qy = readBits(clusterWord + normalWordOffset, bitBase + normBits, normBits);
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
  return select(vec3f(0.0, 0.0, 1.0), v / len, len > 1e-6);
}

fn shadeClusterArchitectural(
  litBase: vec4f,
  rawNormal: vec3f,
  localPos: vec3f,
  hdrScale: f32,
  isGlass: bool
) -> vec4f {
  let nLen = length(rawNormal);
  let n = select(vec3f(0.0, 0.0, 1.0), rawNormal / nLen, nLen > 1e-5);
  let sunDir = normalize(vec3f(0.56, 0.38, 0.73));
  let fillDir = normalize(vec3f(-0.62, -0.45, 0.38));
  let viewProxy = normalize(vec3f(0.42, 0.42, 0.32));
  let ndl = max(dot(n, sunDir), 0.0);
  let ndf = max(dot(n, fillDir), 0.0);
  let hemi = 0.5 + 0.5 * clamp(n.z, -1.0, 1.0);

  if (isGlass) {
    // Low-E coated curtain-wall glass: double-sided symmetric daylight & sky-gradient reflection + crisp sun specular.
    let absNdl = abs(dot(n, sunDir));
    let absNdf = abs(dot(n, fillDir));
    let absNz = abs(n.z);
    let skyT = clamp(0.42 + 0.36 * absNz + 0.10 * sin(localPos.z * 0.22), 0.0, 1.0);
    let skyGrad = mix(vec3f(0.16, 0.32, 0.48), vec3f(0.46, 0.68, 0.88), skyT);
    let fresnel = 0.22 + 0.52 * pow(1.0 - abs(clamp(dot(n, viewProxy), -1.0, 1.0)), 2.4);
    let halfVec = normalize(sunDir + viewProxy);
    let sunSpec = pow(max(abs(dot(n, halfVec)), 0.0), 48.0) * 0.48;
    let glassLit = litBase.rgb * (0.72 + 0.34 * absNdl + 0.14 * absNdf) + (skyGrad * (fresnel * 0.50) + vec3f(1.0, 0.98, 0.94) * sunSpec) * hdrScale;
    let outAlpha = clamp(litBase.a + fresnel * 0.14, 0.0, 0.90);
    return vec4f(glassLit, outAlpha);
  }

  let sunTint = vec3f(1.06, 1.01, 0.94);
  let skyTint = vec3f(0.76, 0.85, 0.98);
  let groundTint = vec3f(0.58, 0.59, 0.62);
  let diffuseLight = mix(groundTint, skyTint, hemi) * 0.52 + sunTint * (ndl * 0.58) + skyTint * (ndf * 0.18);
  let halfVec = normalize(sunDir + viewProxy);
  let spec = pow(max(dot(n, halfVec), 0.0), 28.0) * 0.09;
  return vec4f(litBase.rgb * diffuseLight + sunTint * (spec * hdrScale), litBase.a);
}

fn clusterClip(instance: InstanceRecord, localPos: vec3f) -> vec4f {
  let relativeOrigin = translateHighLowRelativeToEye(
    instance.anchorHigh.xyz,
    instance.anchorLow.xyz,
    modelView.cameraHigh.xyz,
    modelView.cameraLow.xyz
  );
  return transforms[instance.info.x] * vec4f(localPos, 0.0) +
    modelView.relativeViewProjection * vec4f(relativeOrigin, 1.0);
}

fn clusterColor(instance: InstanceRecord) -> vec4f {
  return vec4f(instance.color.rgb * rasterFrame.options.z, instance.color.a);
}

fn fetchClusterItem(instance: u32, vertex: u32) -> vec2u {
  let bin = vertex >> 9u;
  return binnedRefs[binWords[bin] + instance];
}

@vertex
fn drawCluster(@builtin(instance_index) instance: u32, @builtin(vertex_index) vertex: u32) -> RasterVertex {
  let corner = vertex & 511u;
  let item = fetchClusterItem(instance, vertex);
  let clusterSlot = item.x & 0x7fffffffu;
  let rec = clusterDirectory[clusterSlot];
  let hdr0 = chunkBank[rec.chunkWordOffset];
  let triCount = (hdr0 >> 9u) & 0xffu;
  if (corner >= triCount * 3u) {
    return RasterVertex(vec4f(2.0, 0.0, 0.0, 1.0), vec4f(0.0), 0.0);
  }
  let inst = instances[item.y];
  let stripWordOffset = chunkBank[rec.chunkWordOffset + 7u];
  let triIdx = corner / 3u;
  let tri = decodeStripTriangle(rec.chunkWordOffset + stripWordOffset, triCount, triIdx);
  let isGlassBin = (vertex >> 9u) >= rasterFrame.frameInfo.y * 2u;
  var styleOff = 0u;
  if (
    (inst.info.z & (NANITE_INST_FLAG_INSTANCE_STYLE | NANITE_INST_FLAG_FEATURE_STYLE | NANITE_INST_FLAG_MIXED_TRANSLUCENT)) != 0u
  ) {
    styleOff = resolveNaniteStyleOffset(
      inst.info.y,
      inst.info.z,
      inst.info.w,
      rec.featureMeta,
      rec.featureDataByteOffset,
      triIdx,
      tri.x
    );
    let keep = select(
      isNaniteStyleOpaqueDrawable(inst.info.z, styleOff),
      isNaniteStyleGlassDrawable(inst.info.z, inst.color.a, styleOff),
      isGlassBin
    );
    if (!keep) {
      return RasterVertex(vec4f(2.0, 0.0, 0.0, 1.0), vec4f(0.0), 0.0);
    }
  }
  let localV = tri[corner - triIdx * 3u];
  let rawLocalPos = readLocalPosition(rec.chunkWordOffset, hdr0, localV);
  let localNorm = readLocalNormal(rec.chunkWordOffset, hdr0, localV);
  let localPos = applyNaniteFeatureTransform(
    inst.info.z,
    inst.info.w,
    rec.featureMeta,
    rec.featureDataByteOffset,
    triIdx,
    tri.x,
    rawLocalPos,
    false
  );
  var dynamicFlag = 0.0;
  if (isGlassBin && (inst.info.z & NANITE_INST_FLAG_FEATURE_TRANSFORM) != 0u) {
    let prevLocalPos = applyNaniteFeatureTransform(
      inst.info.z,
      inst.info.w,
      rec.featureMeta,
      rec.featureDataByteOffset,
      triIdx,
      tri.x,
      rawLocalPos,
      true
    );
    let deltaPos = localPos - prevLocalPos;
    if (dot(deltaPos, deltaPos) > 1e-6) {
      dynamicFlag = 1.0;
    }
  }
  let styledColor = evaluateNaniteStyleColor(inst.color, styleOff, rasterFrame.options.z);
  return RasterVertex(
    clusterClip(inst, localPos),
    shadeClusterArchitectural(styledColor, localNorm, localPos, rasterFrame.options.z, isGlassBin),
    dynamicFlag
  );
}

@fragment
fn shadeCluster(input: RasterVertex) -> @location(0) vec4f {
  return input.color;
}

@vertex
fn drawTemporalCluster(
  @builtin(instance_index) instance: u32,
  @builtin(vertex_index) vertex: u32
) -> TemporalRasterVertex {
  let corner = vertex & 511u;
  let item = fetchClusterItem(instance, vertex);
  let newlySelected = (item.x & 0x80000000u) != 0u;
  let clusterSlot = item.x & 0x7fffffffu;
  let rec = clusterDirectory[clusterSlot];
  let hdr0 = chunkBank[rec.chunkWordOffset];
  let triCount = (hdr0 >> 9u) & 0xffu;
  if (corner >= triCount * 3u) {
    return TemporalRasterVertex(vec4f(2.0, 0.0, 0.0, 1.0), vec4f(0.0), vec4f(0.0), vec4f(0.0));
  }
  let inst = instances[item.y];
  let stripWordOffset = chunkBank[rec.chunkWordOffset + 7u];
  let triIdx = corner / 3u;
  let tri = decodeStripTriangle(rec.chunkWordOffset + stripWordOffset, triCount, triIdx);
  var styleOff = 0u;
  var styleDirty = false;
  if (
    (inst.info.z & (NANITE_INST_FLAG_INSTANCE_STYLE | NANITE_INST_FLAG_FEATURE_STYLE | NANITE_INST_FLAG_MIXED_TRANSLUCENT)) != 0u
  ) {
    styleOff = resolveNaniteStyleOffset(
      inst.info.y,
      inst.info.z,
      inst.info.w,
      rec.featureMeta,
      rec.featureDataByteOffset,
      triIdx,
      tri.x
    );
    if (!isNaniteStyleOpaqueDrawable(inst.info.z, styleOff)) {
      return TemporalRasterVertex(vec4f(2.0, 0.0, 0.0, 1.0), vec4f(0.0), vec4f(0.0), vec4f(0.0));
    }
    if (styleOff != 0u && rasterFrame.frameInfo.z != 0u) {
      styleDirty = featureStyleArena[styleOff + 10u] == rasterFrame.frameInfo.z;
    }
  }
  let localV = tri[corner - triIdx * 3u];
  let rawLocalPos = readLocalPosition(rec.chunkWordOffset, hdr0, localV);
  let localNorm = readLocalNormal(rec.chunkWordOffset, hdr0, localV);
  let currLocalPos = applyNaniteFeatureTransform(
    inst.info.z,
    inst.info.w,
    rec.featureMeta,
    rec.featureDataByteOffset,
    triIdx,
    tri.x,
    rawLocalPos,
    false
  );
  let clip = clusterClip(inst, currLocalPos);
  var prior = vec4f(0.0);
  if (!styleDirty && rasterFrame.options.w > 0.0) {
    let prevLocalPos = applyNaniteFeatureTransform(
      inst.info.z,
      inst.info.w,
      rec.featureMeta,
      rec.featureDataByteOffset,
      triIdx,
      tri.x,
      rawLocalPos,
      true
    );
    let relativeOrigin = translateHighLowRelativeToEye(
      inst.anchorHigh.xyz,
      inst.anchorLow.xyz,
      rasterFrame.previousCameraHigh.xyz,
      rasterFrame.previousCameraLow.xyz
    );
    prior = transforms[rasterFrame.frameInfo.x + inst.info.x] * vec4f(prevLocalPos, 0.0) +
      rasterFrame.previousRelativeViewProjection * vec4f(relativeOrigin, 1.0);
  }
  let styledColor = evaluateNaniteStyleColor(inst.color, styleOff, rasterFrame.options.z);
  return TemporalRasterVertex(
    clip,
    shadeClusterArchitectural(styledColor, localNorm, currLocalPos, rasterFrame.options.z, false),
    clip,
    prior
  );
}

@fragment
fn shadeTemporalCluster(input: TemporalRasterVertex) -> ClusterTemporalOutput {
  var output = ClusterTemporalOutput(input.color, vec2f(0.0), vec2f(input.position.z, -1.0));
  if (input.currentClip.w > 0.0 && input.previousClip.w > 0.0) {
    let current = input.currentClip.xy / input.currentClip.w;
    let previous = input.previousClip.xyz / input.previousClip.w;
    let currentUv = vec2f(current.x * 0.5 + 0.5, 0.5 - current.y * 0.5) - rasterFrame.options.xy;
    let previousUv = vec2f(previous.x * 0.5 + 0.5, 0.5 - previous.y * 0.5);
    if (
      all(previousUv >= vec2f(0.0)) &&
      all(previousUv <= vec2f(1.0)) &&
      previous.z > 0.0 &&
      previous.z <= 1.0
    ) {
      output.motion = clamp(previousUv - currentUv, vec2f(-2.0), vec2f(2.0));
      output.surface.y = previous.z;
    }
  }
  return output;
}
