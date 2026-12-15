// Unified fracture shard rasterizer supporting:
// 1. Opaque surface (presentation / HDR rgba16float) with exterior + rough interior cross-section shading
// 2. 3-MRT Temporal Reconstruction (color + exact rigid-body curr/prev motion + surface mask)
// 3. Native 8x4 tiled OIT Glass collection (via prepended nativeGlassCollect.wgsl helper)
// 4. Reverse-Z Pick identity rasterization (rgba32uint with pieceIndex + surfaceKind + fractureLevel)
// Prepended with translateHighLowRelativeToEye.wgsl.

struct FractureFrameUniforms {
  currRelativeVP: mat4x4f,
  currCamHigh: vec4f,
  currCamLow: vec4f,
  prevRelativeVP: mat4x4f,
  prevCamHigh: vec4f,
  prevCamLow: vec4f,
  // xy: TAA jitter UV, z: hdrScale, w: temporal validity (0/1/2)
  options: vec4f,
  // x: currMatSlot, y: prevMatSlot, z: maxPieces, w: frameSerial
  slotInfo: vec4u,
}

struct FracturePieceRenderMeta {
  // x: groupIndex, y: aliveFlag (0=retired, 1=alive), z: localPieceId, w: fractureLevel
  info: vec4u,
  exteriorColor: vec4f,
  interiorColor: vec4f,
}

struct FractureGroupFrame {
  linearWorld: mat4x4f,
  anchorHigh: vec4f,
  anchorLow: vec4f,
}

@group(0) @binding(0) var<uniform> fracFrame: FractureFrameUniforms;
@group(0) @binding(1) var<storage, read> fracPieceMats: array<vec4f>;
@group(0) @binding(2) var<storage, read> fracPieceMeta: array<FracturePieceRenderMeta>;
@group(0) @binding(3) var<storage, read> fracGroupFrames: array<FractureGroupFrame>;

struct ShardVertexIn {
  @location(0) posLocal: vec3f,
  @location(1) normLocal: vec3f,
  // x: globalPieceIndex, y: surfaceKind (0=exterior, 1=interior)
  @location(2) vertTag: vec2u,
}

struct ShardSurfaceOut {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
  @location(1) worldNorm: vec3f,
  @location(2) localPos: vec3f,
  @location(3) @interpolate(flat) surfaceKind: u32,
}

struct ShardTemporalOut {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
  @location(1) worldNorm: vec3f,
  @location(2) localPos: vec3f,
  @location(3) @interpolate(flat) surfaceKind: u32,
  @location(4) currClip: vec4f,
  @location(5) prevClip: vec4f,
}

struct ShardTemporalFrag {
  @location(0) color: vec4f,
  @location(1) motion: vec2f,
  @location(2) surface: vec2f,
}

struct ShardGlassOut {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
}

fn transformByPieceMat(matSlot: u32, pieceIdx: u32, p: vec3f) -> vec3f {
  let maxPieces = fracFrame.slotInfo.z;
  let base = (matSlot * maxPieces + pieceIdx) * 3u;
  let r0 = fracPieceMats[base];
  let r1 = fracPieceMats[base + 1u];
  let r2 = fracPieceMats[base + 2u];
  return vec3f(
    dot(r0.xyz, p) + r0.w,
    dot(r1.xyz, p) + r1.w,
    dot(r2.xyz, p) + r2.w
  );
}

fn rotateNormalByPieceMat(matSlot: u32, pieceIdx: u32, n: vec3f) -> vec3f {
  let maxPieces = fracFrame.slotInfo.z;
  let base = (matSlot * maxPieces + pieceIdx) * 3u;
  let r0 = fracPieceMats[base].xyz;
  let r1 = fracPieceMats[base + 1u].xyz;
  let r2 = fracPieceMats[base + 2u].xyz;
  return normalize(vec3f(dot(r0, n), dot(r1, n), dot(r2, n)));
}

fn projectGroupPoint(
  grp: FractureGroupFrame,
  localPt: vec3f,
  relVP: mat4x4f,
  camHigh: vec3f,
  camLow: vec3f
) -> vec4f {
  let relOrigin = translateHighLowRelativeToEye(grp.anchorHigh.xyz, grp.anchorLow.xyz, camHigh, camLow);
  let worldOffset = (grp.linearWorld * vec4f(localPt, 0.0)).xyz;
  return relVP * vec4f(relOrigin + worldOffset, 1.0);
}

fn shadeShardColor(baseColor: vec4f, worldNorm: vec3f, localPos: vec3f, surfaceKind: u32) -> vec4f {
  let nLen = length(worldNorm);
  let n = select(vec3f(0.0, 0.0, 1.0), worldNorm / nLen, nLen > 1e-5);
  // Match unified Nanite architectural daylight rig for seamless pre/post-fracture appearance.
  let sunDir = normalize(vec3f(0.56, 0.38, 0.73));
  let fillDir = normalize(vec3f(-0.62, -0.45, 0.38));
  let viewProxy = normalize(vec3f(0.42, 0.42, 0.32));
  let ndl = max(dot(n, sunDir), 0.0);
  let ndf = max(dot(n, fillDir), 0.0);
  let hemi = 0.5 + 0.5 * clamp(n.z, -1.0, 1.0);
  let sunTint = vec3f(1.06, 1.01, 0.94);
  let skyTint = vec3f(0.76, 0.85, 0.98);
  let groundTint = vec3f(0.58, 0.59, 0.62);
  let hemiLight = mix(groundTint, skyTint, hemi);

  if (surfaceKind == 1u) {
    // Cut interior cross-section: procedural rough aggregate mineral grain + crisp relief contrast.
    let cell = floor(localPos * 14.0);
    let grainHash = fract(sin(dot(cell, vec3f(12.9898, 78.233, 37.719))) * 43758.5453);
    let grain = 0.88 + 0.24 * grainHash;
    let diffuseLight = (hemiLight * 0.48 + sunTint * (ndl * 0.56) + skyTint * (ndf * 0.16)) * grain;
    return vec4f(baseColor.rgb * diffuseLight * fracFrame.options.z, baseColor.a);
  }
  let luma = dot(baseColor.rgb, vec3f(0.2126, 0.7152, 0.0722));
  let isMetallic = luma > 0.54;
  let diffuseLight = hemiLight * 0.52 + sunTint * (ndl * 0.58) + skyTint * (ndf * 0.18);
  let halfVec = normalize(sunDir + viewProxy);
  let spec = pow(max(dot(n, halfVec), 0.0), select(18.0, 42.0, isMetallic)) * select(0.035, 0.18, isMetallic);
  return vec4f((baseColor.rgb * diffuseLight + sunTint * spec) * fracFrame.options.z, baseColor.a);
}

@vertex
fn vsFractureOpaque(v: ShardVertexIn) -> ShardSurfaceOut {
  var result: ShardSurfaceOut;
  let pieceIdx = v.vertTag.x;
  let pm = fracPieceMeta[pieceIdx];
  if (pm.info.y == 0u) {
    result.position = vec4f(0.0, 0.0, 2.0, 1.0);
    result.color = vec4f(0.0);
    result.worldNorm = vec3f(0.0, 0.0, 1.0);
    result.localPos = vec3f(0.0);
    result.surfaceKind = 0u;
    return result;
  }
  let grp = fracGroupFrames[pm.info.x];
  let currSlot = fracFrame.slotInfo.x;
  let localMoved = transformByPieceMat(currSlot, pieceIdx, v.posLocal);
  let rotNorm = rotateNormalByPieceMat(currSlot, pieceIdx, v.normLocal);
  let worldNorm = normalize((grp.linearWorld * vec4f(rotNorm, 0.0)).xyz);
  result.position = projectGroupPoint(
    grp,
    localMoved,
    fracFrame.currRelativeVP,
    fracFrame.currCamHigh.xyz,
    fracFrame.currCamLow.xyz
  );
  result.color = select(pm.exteriorColor, pm.interiorColor, v.vertTag.y == 1u);
  result.worldNorm = worldNorm;
  result.localPos = v.posLocal;
  result.surfaceKind = v.vertTag.y;
  return result;
}

@fragment
fn fsFractureOpaque(inData: ShardSurfaceOut) -> @location(0) vec4f {
  return shadeShardColor(inData.color, inData.worldNorm, inData.localPos, inData.surfaceKind);
}

@vertex
fn vsFractureTemporal(v: ShardVertexIn) -> ShardTemporalOut {
  var result: ShardTemporalOut;
  let pieceIdx = v.vertTag.x;
  let pm = fracPieceMeta[pieceIdx];
  if (pm.info.y == 0u) {
    result.position = vec4f(0.0, 0.0, 2.0, 1.0);
    result.color = vec4f(0.0);
    result.worldNorm = vec3f(0.0, 0.0, 1.0);
    result.localPos = vec3f(0.0);
    result.surfaceKind = 0u;
    result.currClip = vec4f(0.0, 0.0, 0.0, 1.0);
    result.prevClip = vec4f(0.0, 0.0, 0.0, 1.0);
    return result;
  }
  let grp = fracGroupFrames[pm.info.x];
  let currSlot = fracFrame.slotInfo.x;
  let prevSlot = fracFrame.slotInfo.y;
  let currLocal = transformByPieceMat(currSlot, pieceIdx, v.posLocal);
  let prevLocal = transformByPieceMat(prevSlot, pieceIdx, v.posLocal);
  let rotNorm = rotateNormalByPieceMat(currSlot, pieceIdx, v.normLocal);
  let worldNorm = normalize((grp.linearWorld * vec4f(rotNorm, 0.0)).xyz);

  let currClip = projectGroupPoint(
    grp,
    currLocal,
    fracFrame.currRelativeVP,
    fracFrame.currCamHigh.xyz,
    fracFrame.currCamLow.xyz
  );
  let prevClip = projectGroupPoint(
    grp,
    prevLocal,
    fracFrame.prevRelativeVP,
    fracFrame.prevCamHigh.xyz,
    fracFrame.prevCamLow.xyz
  );
  result.position = currClip;
  result.color = select(pm.exteriorColor, pm.interiorColor, v.vertTag.y == 1u);
  result.worldNorm = worldNorm;
  result.localPos = v.posLocal;
  result.surfaceKind = v.vertTag.y;
  result.currClip = currClip;
  result.prevClip = prevClip;
  return result;
}

@fragment
fn fsFractureTemporal(inData: ShardTemporalOut) -> ShardTemporalFrag {
  var frag: ShardTemporalFrag;
  frag.color = shadeShardColor(inData.color, inData.worldNorm, inData.localPos, inData.surfaceKind);
  let rawDepth = inData.position.z;
  frag.motion = vec2f(0.0);
  frag.surface = vec2f(rawDepth, -1.0);
  if (fracFrame.options.w > 0.5 && inData.currClip.w > 0.0 && inData.prevClip.w > 0.0) {
    let currUv = vec2f(
      inData.currClip.x / inData.currClip.w * 0.5 + 0.5,
      0.5 - inData.currClip.y / inData.currClip.w * 0.5
    ) - fracFrame.options.xy;
    let prevUv = vec2f(
      inData.prevClip.x / inData.prevClip.w * 0.5 + 0.5,
      0.5 - inData.prevClip.y / inData.prevClip.w * 0.5
    );
    let prevDepth = inData.prevClip.z / inData.prevClip.w;
    let valid =
      all(prevUv >= vec2f(0.0)) &&
      all(prevUv <= vec2f(1.0)) &&
      prevDepth > 0.0 &&
      prevDepth <= 1.0;
    frag.motion = select(vec2f(0.0), clamp(prevUv - currUv, vec2f(-2.0), vec2f(2.0)), valid);
    frag.surface.y = select(-1.0, prevDepth, valid);
  }
  return frag;
}

@vertex
fn vsFractureGlass(v: ShardVertexIn) -> ShardGlassOut {
  var result: ShardGlassOut;
  let pieceIdx = v.vertTag.x;
  let pm = fracPieceMeta[pieceIdx];
  if (pm.info.y == 0u) {
    result.position = vec4f(0.0, 0.0, 2.0, 1.0);
    result.color = vec4f(0.0);
    return result;
  }
  let grp = fracGroupFrames[pm.info.x];
  let currSlot = fracFrame.slotInfo.x;
  let localMoved = transformByPieceMat(currSlot, pieceIdx, v.posLocal);
  let rotNorm = rotateNormalByPieceMat(currSlot, pieceIdx, v.normLocal);
  let worldNorm = normalize((grp.linearWorld * vec4f(rotNorm, 0.0)).xyz);
  result.position = projectGroupPoint(
    grp,
    localMoved,
    fracFrame.currRelativeVP,
    fracFrame.currCamHigh.xyz,
    fracFrame.currCamLow.xyz
  );
  let baseCol = select(pm.exteriorColor, pm.interiorColor, v.vertTag.y == 1u);
  let sunDir = normalize(vec3f(0.56, 0.38, 0.73));
  let viewProxy = normalize(vec3f(0.42, 0.42, 0.32));
  let halfVec = normalize(sunDir + viewProxy);
  let glint = pow(max(abs(dot(worldNorm, halfVec)), 0.0), 32.0);
  let fresnel = 0.22 + 0.55 * pow(1.0 - abs(clamp(dot(worldNorm, viewProxy), -1.0, 1.0)), 2.4);
  if (v.vertTag.y == 1u) {
    // Bright crisp crystalline beveled glass fracture edge.
    let edgeCol = baseCol.rgb * (1.05 + 0.35 * glint) + vec3f(0.55, 0.78, 0.96) * (0.28 + 0.35 * glint);
    result.color = vec4f(edgeCol * fracFrame.options.z, min(0.88, baseCol.a + 0.2));
  } else {
    let skyGrad = mix(vec3f(0.16, 0.32, 0.48), vec3f(0.46, 0.68, 0.88), clamp(0.45 + 0.45 * worldNorm.z, 0.0, 1.0));
    let faceCol = baseCol.rgb * (0.72 + 0.34 * max(abs(dot(worldNorm, sunDir)), 0.0)) +
      skyGrad * (fresnel * 0.5) + vec3f(1.0, 0.98, 0.94) * (glint * 0.55);
    result.color = vec4f(faceCol * fracFrame.options.z, clamp(baseCol.a + fresnel * 0.14, 0.0, 0.92));
  }
  return result;
}
