// Deferred 8x8 tile resolve from r32uint VisBuffer directly backed by binnedRefs + 3 banks per batch.
// Prepended with translateHighLowRelativeToEye.wgsl, common/naniteClusterAbi.wgsl, common/naniteArchLighting.wgsl,
// common/naniteBarycentrics.wgsl, common/naniteDebugView.wgsl, naniteVisDecode.wgsl, naniteFeatureStyle.wgsl,
// and common/naniteVisResolveCommon.wgsl.
fn shadeNaniteArchitectural(
  litBase: vec4f,
  rawNormal: vec3f,
  localPos: vec3f,
  hdrScale: f32
) -> vec4f {
  let n = mzSafeNormal(rawNormal);

  // Cohesive architectural daylight rig (local +Z = architectural Up): warm afternoon sun + cool sky hemisphere + fill.
  let sunDir = mzArchSunDir();
  let fillDir = mzArchFillDir();
  let viewProxy = mzArchViewProxy();
  let ndl = max(dot(n, sunDir), 0.0);
  let ndf = max(dot(n, fillDir), 0.0);
  let hemi = 0.5 + 0.5 * clamp(n.z, -1.0, 1.0);
  let rim = pow(1.0 - abs(clamp(dot(n, viewProxy), -1.0, 1.0)), 2.2);

  // Classify architectural finish from linear albedo (metallic silver mullions vs matte stone/concrete).
  let unitRgb = litBase.rgb / max(hdrScale, 1e-4);
  let maxC = max(unitRgb.r, max(unitRgb.g, unitRgb.b));
  let minC = min(unitRgb.r, min(unitRgb.g, unitRgb.b));
  let chroma = maxC - minC;
  let luma = dot(unitRgb, vec3f(0.2126, 0.7152, 0.0722));
  let isMetallic = luma > 0.54 && luma < 1.15 && chroma < 0.14;

  // Smooth procedural architectural micro-texture (zero texture fetches, TAA-stable without high-freq sparkle).
  let brushed = 0.97 + 0.03 * sin(localPos.z * 2.6 + sin((localPos.x + localPos.y) * 0.45) * 1.4);
  let stoneGrain =
    0.96 +
    0.025 * sin(localPos.x * 1.9 + localPos.y * 1.7) * cos(localPos.z * 2.1) +
    0.015 * sin((localPos.x - localPos.y) * 5.3 + localPos.z * 4.7);
  let microTex = select(stoneGrain, brushed, isMetallic);

  // Warm sun + cool sky ambient tinting for crisp, bright architectural readability across all 9 sections.
  let sunTint = vec3f(1.12, 1.08, 1.00);
  let skyTint = vec3f(0.84, 0.92, 1.04);
  let groundTint = vec3f(0.66, 0.68, 0.72);
  let hemiLight = mix(groundTint, skyTint, hemi);
  let diffuseLight = (hemiLight * 0.58 + sunTint * (ndl * 0.62) + skyTint * (ndf * 0.22)) * microTex;

  // Subtle architectural metallic sheen & grazing sky reflection on aluminum/steel ribs
  // (broadened specular lobe avoids subpixel bevel fireflies that break TAA variance bounds during zoom).
  let halfVec = normalize(sunDir + viewProxy);
  let specPow = select(16.0, 22.0, isMetallic);
  let specStrength = select(0.04, 0.13, isMetallic);
  let spec = pow(max(dot(n, halfVec), 0.0), specPow) * specStrength;
  let skySheen = select(0.015, 0.06, isMetallic) * rim * (0.45 + 0.55 * hemi);
  let additive = (sunTint * spec + skyTint * skySheen) * hdrScale;

  return vec4f(litBase.rgb * diffuseLight + additive, litBase.a);
}

// Recover exact world-space normal via cofactor of the instance's 3x3 linear basis (handling
// arbitrary instance rotations and non-uniform scales accurately) and express it in local ENU.
fn localNormalToArchEnu(localN: vec3f, currMat: mat4x4f) -> vec3f {
  let col0 = (vf.invCurrRelativeVP * currMat[0]).xyz;
  let col1 = (vf.invCurrRelativeVP * currMat[1]).xyz;
  let col2 = (vf.invCurrRelativeVP * currMat[2]).xyz;
  let cof0 = cross(col1, col2);
  let cof1 = cross(col2, col0);
  let cof2 = cross(col0, col1);
  let worldN = cof0 * localN.x + cof1 * localN.y + cof2 * localN.z;
  let lenSq = dot(worldN, worldN);
  if (lenSq <= 1e-12) {
    return vec3f(0.0, 0.0, 1.0);
  }
  let wn = worldN * inverseSqrt(lenSq);
  let up = mzSafeNormal(vf.enuUp.xyz);
  let eastRaw = cross(vec3f(0.0, 0.0, 1.0), up);
  let eastLenSq = dot(eastRaw, eastRaw);
  let east = select(vec3f(1.0, 0.0, 0.0), eastRaw * inverseSqrt(eastLenSq), eastLenSq > 1e-8);
  let north = cross(up, east);
  return vec3f(dot(wn, east), dot(wn, north), dot(wn, up));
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
  let triIdx = visId & 0x7fu;
  let refIdx = (visId >> 7u) & 0x1fffffu;
  let item = binnedRefs[refIdx];
  let rec = clusterDirectory[item.x & 0x7fffffffu];
  let inst = instances[item.y];

  let bank = rec.packedBankCounts & 0xffu;
  let localBank = bank - bg * 3u;
  let hdr0 = readBankWord3(localBank, rec.chunkWordOffset);
  let triCount = (hdr0 >> 9u) & 0xffu;
  let stripWordOffset = readBankWord3(localBank, rec.chunkWordOffset + 7u);
  let tri = decodeClusterTriangle3(localBank, hdr0, rec.chunkWordOffset + stripWordOffset, triCount, triIdx);

  let p0 = readLocalPosition3(localBank, rec.chunkWordOffset, hdr0, tri.x);
  let p1 = readLocalPosition3(localBank, rec.chunkWordOffset, hdr0, tri.y);
  let p2 = readLocalPosition3(localBank, rec.chunkWordOffset, hdr0, tri.z);
  let n0 = readLocalNormal3(localBank, rec.chunkWordOffset, hdr0, tri.x);
  let n1 = readLocalNormal3(localBank, rec.chunkWordOffset, hdr0, tri.y);
  let n2 = readLocalNormal3(localBank, rec.chunkWordOffset, hdr0, tri.z);
  var surfNorm = n0 + n1 + n2;
  if (length(surfNorm) <= 1e-5) {
    surfNorm = cross(p1 - p0, p2 - p0);
  }
  let localCenter = (p0 + p1 + p2) * (1.0 / 3.0);

  var baseColor = vec4f(inst.color.rgb * vf.options.z, inst.color.a);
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
    baseColor = evaluateNaniteStyleColor(inst.color, styleOff, vf.options.z);
  }
  let isYUp = (inst.info.z & NANITE_INST_FLAG_Y_UP) != 0u;
  let enuNorm = localNormalToArchEnu(surfNorm, transforms[inst.info.x]);
  var outColor = shadeNaniteArchitectural(
    baseColor,
    enuNorm,
    mzArchToZUp(localCenter, isYUp),
    vf.options.z
  );
  let dbgRgb = naniteApplyGeometryDebug(
    outColor.rgb,
    bitcast<u32>(vf.viewport.w),
    item.x & 0x7fffffffu,
    triIdx,
    rec.packedBankCounts,
    rec.ownerPageSlot,
    rec.pageLocalCluster,
    surfNorm,
    vec3f(1.0 / 3.0),
    vec3f(0.0),
    vec3f(0.0),
    pos.xy,
    vf.options.z
  );
  return vec4f(dbgRgb, outColor.a);
}

@fragment
fn resolveVisTemporal(@builtin(position) pos: vec4f) -> ResolveTemporalOutput {
  let visId = textureLoad(visBuffer, vec2i(pos.xy), 0).x;
  let bg = vf.info.x;
  if (visId == 0u || ((visId >> 28u) & 7u) != bg) {
    discard;
  }
  let geo = decodeVisGeometry(pos, visId, bg);
  var interpNorm = geo.interpNorm;
  // Flip double-sided / inconsistent-winding BIM normals consistently toward the camera-facing hemisphere.
  if (dot(interpNorm, geo.orientedFaceN) < 0.0) {
    interpNorm = -interpNorm;
  }
  let isYUp = (geo.inst.info.z & NANITE_INST_FLAG_Y_UP) != 0u;
  let enuNorm = localNormalToArchEnu(interpNorm, geo.currMat);
  var outColor = shadeNaniteArchitectural(
    geo.styleTint,
    enuNorm,
    mzArchToZUp(geo.localHitPos, isYUp),
    vf.options.z
  );
  let dbgRgb = naniteApplyGeometryDebug(
    outColor.rgb,
    bitcast<u32>(vf.viewport.w),
    geo.item.x & 0x7fffffffu,
    geo.triIdx,
    geo.rec.packedBankCounts,
    geo.rec.ownerPageSlot,
    geo.rec.pageLocalCluster,
    interpNorm,
    geo.bary.value,
    vec3f(0.0),
    vec3f(0.0),
    pos.xy,
    vf.options.z
  );
  outColor = vec4f(dbgRgb, outColor.a);
  return finalizeVisTemporalOutput(pos, outColor, geo, geo.styleDirty);
}
