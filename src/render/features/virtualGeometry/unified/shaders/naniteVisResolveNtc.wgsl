// Deferred 8x8 tile NVIDIA RTXNTC Inference-on-Sample resolve from r32uint VisBuffer.
// Prepended with translateHighLowRelativeToEye.wgsl, common/naniteClusterAbi.wgsl, common/naniteArchLighting.wgsl,
// common/naniteBarycentrics.wgsl, common/nanitePbrLighting.wgsl, common/naniteNtcInference.wgsl,
// naniteVisDecode.wgsl, and naniteFeatureStyle.wgsl.
// Strictly stays at 8/8 fragment storage buffers (group 0: 4, group 1: 3, group 2: 1;
// group 3 uses 1 uniform + 1 sampler + 1 latent texture_2d_array + 1 rgba32uint weights texture_2d = 0 storage buffers!).

struct VisResolveFrame {
  currRelativeVP: mat4x4f,
  currCamHigh: vec4f,
  currCamLow: vec4f,
  prevRelativeVP: mat4x4f,
  prevCamHigh: vec4f,
  prevCamLow: vec4f,
  options: vec4f,
  viewport: vec4f,
  info: vec4u,
  invCurrRelativeVP: mat4x4f,
  enuUp: vec4f,
}

// 256 bytes per NTC material (256 shared slots = 64 KiB uniform buffer; weightRow packed in ntcMeta.w >> 16).
struct NaniteNtcMaterialRecord {
  // rgb: linear baseColorFactor, a: opacity
  baseColorFactor: vec4f,
  // x: roughnessFactor, y: metallicFactor, z: widthPx, w: heightPx
  pbrFactors: vec4f,
  // xy: uv scale, zw: uv offset
  uvScaleOffset: vec4f,
  // x: latentBaseLayer, y: latentLayerCount, z: numColorMips, w: flags (bit0=ready, bit1=active, bit4=doubleSided) | (weightRow << 16)
  ntcMeta: vec4u,
  // Mips 0..11 packed as:
  // x: neuralMip (u32), y: bitcast<u32>(positionLod), z: bitcast<u32>(positionScale), w: width | (height << 16)
  colorMips: array<vec4u, 12>,
}

struct NaniteNtcMaterialTable {
  materials: array<NaniteNtcMaterialRecord, 256>,
}

const NANITE_NTC_FLAG_READY: u32 = 1u;
const NANITE_NTC_FLAG_ACTIVE: u32 = 2u;
const NANITE_NTC_FLAG_DOUBLE_SIDED: u32 = 16u;

@group(0) @binding(0) var<uniform> vf: VisResolveFrame;
@group(0) @binding(1) var visBuffer: texture_2d<u32>;
@group(0) @binding(2) var<storage, read> nonEmptyTiles: array<u32>;
@group(0) @binding(3) var<storage, read> binnedRefs: array<vec2u>;
@group(0) @binding(4) var<storage, read> clusterDirectory: array<ClusterRecord>;
@group(0) @binding(5) var<storage, read> instances: array<InstanceRecord>;
@group(0) @binding(6) var<storage, read> transforms: array<mat4x4f>;
@group(2) @binding(0) var<storage, read> featureStyleArena: array<u32>;

@group(3) @binding(0) var<uniform> ntcMaterials: NaniteNtcMaterialTable;
@group(3) @binding(1) var ntcLatentSampler: sampler;
@group(3) @binding(2) var ntcLatentArray: texture_2d_array<f32>;
@group(3) @binding(3) var ntcWeightsTex: texture_2d<u32>;

struct ResolveNtcTemporalOutput {
  @location(0) color: vec4f,
  @location(1) motion: vec2f,
  @location(2) surface: vec2f,
}

fn ntcPcgHash(v: vec3u) -> vec3u {
  var h = v * 1664525u + vec3u(1013904223u);
  h.x += h.y * h.z;
  h.y += h.z * h.x;
  h.z += h.x * h.y;
  h = h ^ (h >> vec3u(16u));
  h.x += h.y * h.z;
  h.y += h.z * h.x;
  h.z += h.x * h.y;
  return h;
}

fn ntcStochasticRng(pixelCoord: vec2u, frameSerial: u32) -> vec4f {
  // Low-discrepancy R2 temporal offset combined with screen-space interleaved hash for clean TAA convergence.
  let h = ntcPcgHash(vec3u(pixelCoord.x, pixelCoord.y, frameSerial & 1023u));
  let h2 = ntcPcgHash(vec3u(h.x, h.y ^ 0x9e3779b9u, frameSerial & 1023u));
  let inv = 1.0 / 16777216.0;
  return vec4f(
    f32(h.x & 0xffffffu) * inv,
    f32(h.y & 0xffffffu) * inv,
    f32(h.z & 0xffffffu) * inv,
    f32(h2.x & 0xffffffu) * inv
  );
}

fn transformLocalNormalToWorldNtc(
  localN: vec3f,
  featMat: NaniteFeatureMatrix,
  cof0: vec3f,
  cof1: vec3f,
  cof2: vec3f,
  fallbackWorldN: vec3f
) -> vec3f {
  var ln = localN;
  if (dot(ln, ln) <= 1e-10) {
    return fallbackWorldN;
  }
  if ((featMat.enabled & 1u) != 0u) {
    ln = vec3f(dot(featMat.r0.xyz, ln), dot(featMat.r1.xyz, ln), dot(featMat.r2.xyz, ln));
  }
  let wn = cof0 * ln.x + cof1 * ln.y + cof2 * ln.z;
  let lenSq = dot(wn, wn);
  return select(fallbackWorldN, wn * inverseSqrt(lenSq), lenSq > 1e-12);
}

fn shadeVisFallbackArchitecturalNtc(
  litBase: vec4f,
  rawNormal: vec3f,
  localPos: vec3f,
  hdrScale: f32
) -> vec4f {
  let n = mzSafeNormal(rawNormal);
  let sunDir = mzArchSunDir();
  let fillDir = mzArchFillDir();
  let viewProxy = mzArchViewProxy();
  let ndl = max(dot(n, sunDir), 0.0);
  let ndf = max(dot(n, fillDir), 0.0);
  let hemi = 0.5 + 0.5 * clamp(n.z, -1.0, 1.0);
  let sunTint = vec3f(1.12, 1.08, 1.00);
  let skyTint = vec3f(0.84, 0.92, 1.04);
  let groundTint = vec3f(0.66, 0.68, 0.72);
  let hemiLight = mix(groundTint, skyTint, hemi);
  let diffuseLight = hemiLight * 0.58 + sunTint * (ndl * 0.62) + skyTint * (ndf * 0.22);
  let halfVec = normalize(sunDir + viewProxy);
  let spec = pow(max(dot(n, halfVec), 0.0), 18.0) * 0.07;
  let _unusedLocal = localPos.x * 0.0;
  return vec4f(litBase.rgb * diffuseLight + sunTint * (spec * hdrScale) + vec3f(_unusedLocal), litBase.a);
}

struct EvaluatedVisNtcPixel {
  color: vec4f,
  depth: f32,
  currClip: vec4f,
  prevLocalP: vec3f,
  featMoving: bool,
  styleDirty: bool,
  instIdx: u32,
}

fn shouldResolveNtcPixel(instInfoZ: u32, resolveFlags: u32) -> bool {
  let priorPassActive = (resolveFlags & 6u) != 0u;
  if ((instInfoZ & NANITE_INST_FLAG_PBR_MATERIAL) == 0u) {
    return !priorPassActive;
  }
  let matSlot = min((instInfoZ >> 16u) & 0xffffu, 255u);
  let flags = ntcMaterials.materials[matSlot].ntcMeta.w;
  if ((flags & NANITE_NTC_FLAG_ACTIVE) != 0u) {
    return true;
  }
  return !priorPassActive;
}

fn evaluateVisNtcPixel(pos: vec4f, visId: u32, bg: u32) -> EvaluatedVisNtcPixel {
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

  var featLocalId = NANITE_FEATURE_NONE;
  var currFeatMat = NaniteFeatureMatrix(
    vec4f(1.0, 0.0, 0.0, 0.0),
    vec4f(0.0, 1.0, 0.0, 0.0),
    vec4f(0.0, 0.0, 1.0, 0.0),
    0u
  );
  if (
    (inst.info.z & NANITE_INST_FLAG_FEATURE_TRANSFORM) != 0u &&
    inst.info.w != 0u &&
    (rec.featureMeta & 0x80000000u) != 0u
  ) {
    featLocalId = decodeClusterFeatureId(rec.featureMeta, rec.featureDataByteOffset, triIdx, tri.x);
    currFeatMat = loadNaniteFeatureMatrix(inst.info.z, inst.info.w, featLocalId, false);
  }
  var tp0 = p0;
  var tp1 = p1;
  var tp2 = p2;
  if ((currFeatMat.enabled & 1u) != 0u) {
    tp0 = mulNaniteFeatureMatrix(currFeatMat, p0);
    tp1 = mulNaniteFeatureMatrix(currFeatMat, p1);
    tp2 = mulNaniteFeatureMatrix(currFeatMat, p2);
  }

  let currRelOrigin = translateHighLowRelativeToEye(
    inst.anchorHigh.xyz,
    inst.anchorLow.xyz,
    vf.currCamHigh.xyz,
    vf.currCamLow.xyz
  );
  let currBaseClip = vf.currRelativeVP * vec4f(currRelOrigin, 1.0);
  let currMat = transforms[inst.info.x];
  let c0 = currMat[0] * tp0.x + currMat[1] * tp0.y + currMat[2] * tp0.z + currBaseClip;
  let c1 = currMat[0] * tp1.x + currMat[1] * tp1.y + currMat[2] * tp1.z + currBaseClip;
  let c2 = currMat[0] * tp2.x + currMat[1] * tp2.y + currMat[2] * tp2.z + currBaseClip;

  let ndc = vec2f(pos.x * vf.viewport.x * 2.0 - 1.0, 1.0 - pos.y * vf.viewport.y * 2.0);
  let bary = computeNaniteBarycentrics(c0, c1, c2, ndc, vf.viewport.xy);
  let b = bary.value;

  let currClip = c0 * b.x + c1 * b.y + c2 * b.z;
  let depth = select(0.0, currClip.z / currClip.w, currClip.w != 0.0);

  let n0 = readLocalNormal3(localBank, rec.chunkWordOffset, hdr0, tri.x);
  let n1 = readLocalNormal3(localBank, rec.chunkWordOffset, hdr0, tri.y);
  let n2 = readLocalNormal3(localBank, rec.chunkWordOffset, hdr0, tri.z);
  let faceSign = select(1.0, -1.0, bary.det < 0.0);
  let orientedFaceN = cross(tp1 - tp0, tp2 - tp0) * faceSign;
  var interpNorm = n0 * b.x + n1 * b.y + n2 * b.z;
  if (length(interpNorm) <= 1e-5) {
    interpNorm = orientedFaceN;
  } else if ((currFeatMat.enabled & 1u) != 0u) {
    interpNorm = vec3f(
      dot(currFeatMat.r0.xyz, interpNorm),
      dot(currFeatMat.r1.xyz, interpNorm),
      dot(currFeatMat.r2.xyz, interpNorm)
    );
  }
  let localHitPos = tp0 * b.x + tp1 * b.y + tp2 * b.z;

  var styleTint = vec4f(inst.color.rgb * vf.options.z, inst.color.a);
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
      styleTint = evaluateNaniteStyleColor(inst.color, styleOff, vf.options.z);
      let frameSerial = bitcast<u32>(vf.viewport.z);
      styleDirty = frameSerial != 0u && featureStyleArena[styleOff + 10u] == frameSerial;
    }
  }

  var shadedColor = vec4f(0.0, 0.0, 0.0, 1.0);
  let matSlot = min((inst.info.z >> 16u) & 0xffffu, 255u);
  let mat = ntcMaterials.materials[matSlot];
  let flags = mat.ntcMeta.w;
  if ((inst.info.z & NANITE_INST_FLAG_PBR_MATERIAL) != 0u && (flags & NANITE_NTC_FLAG_ACTIVE) != 0u) {

    let col0 = (vf.invCurrRelativeVP * currMat[0]).xyz;
    let col1 = (vf.invCurrRelativeVP * currMat[1]).xyz;
    let col2 = (vf.invCurrRelativeVP * currMat[2]).xyz;
    let w0 = col0 * tp0.x + col1 * tp0.y + col2 * tp0.z + currRelOrigin;
    let w1 = col0 * tp1.x + col1 * tp1.y + col2 * tp1.z + currRelOrigin;
    let w2 = col0 * tp2.x + col1 * tp2.y + col2 * tp2.z + currRelOrigin;
    let worldPosDual = interpolateNaniteVec3(w0, w1, w2, bary);
    let viewDir = normalize(-worldPosDual.value);

    let cof0 = cross(col1, col2);
    let cof1 = cross(col2, col0);
    let cof2 = cross(col0, col1);
    let rawFaceW = cross(w1 - w0, w2 - w0) * faceSign;
    let faceWLenSq = dot(rawFaceW, rawFaceW);
    let fallbackWorldN = select(viewDir, rawFaceW * inverseSqrt(faceWLenSq), faceWLenSq > 1e-12);
    let wn0 = transformLocalNormalToWorldNtc(n0, currFeatMat, cof0, cof1, cof2, fallbackWorldN);
    let wn1 = transformLocalNormalToWorldNtc(n1, currFeatMat, cof0, cof1, cof2, fallbackWorldN);
    let wn2 = transformLocalNormalToWorldNtc(n2, currFeatMat, cof0, cof1, cof2, fallbackWorldN);
    let worldNDual = interpolateNaniteVec3(wn0, wn1, wn2, bary);
    var worldN = worldNDual.value;
    let wnLenSq = dot(worldN, worldN);
    worldN = select(fallbackWorldN, worldN * inverseSqrt(wnLenSq), wnLenSq > 1e-12);
    var dGeoNdx = worldNDual.ddx;
    var dGeoNdy = worldNDual.ddy;
    if ((flags & NANITE_NTC_FLAG_DOUBLE_SIDED) != 0u && dot(worldN, viewDir) < 0.0) {
      worldN = -worldN;
      dGeoNdx = -dGeoNdx;
      dGeoNdy = -dGeoNdy;
    }

    var albedo = mat.baseColorFactor.rgb * inst.color.rgb;
    var ao = 1.0;
    var rough = clamp(mat.pbrFactors.x, 0.08, 1.0);
    var metal = clamp(mat.pbrFactors.y, 0.0, 1.0);
    var shadingN = worldN;
    var normalMinification = 0.0;

    if ((flags & NANITE_NTC_FLAG_READY) != 0u && mat.ntcMeta.z > 0u) {
      let ntcTc = (flags >> 8u) & 3u;
      let rawUv0 = readLocalUvSet3(localBank, rec.chunkWordOffset, hdr0, tri.x, ntcTc);
      let rawUv1 = readLocalUvSet3(localBank, rec.chunkWordOffset, hdr0, tri.y, ntcTc);
      let rawUv2 = readLocalUvSet3(localBank, rec.chunkWordOffset, hdr0, tri.z, ntcTc);
      let uv0 = rawUv0 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let uv1 = rawUv1 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let uv2 = rawUv2 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let uvDual = interpolateNaniteVec2(uv0, uv1, uv2, bary);

      // Stochastic Texture Filtering (STF): 1 neural MLP eval per visible pixel with stochastic
      // anisotropic Jacobian tap + trilinear mip + bilinear texel selection, resolved by MapZeta TAA.
      let texDim = mat.pbrFactors.zw;
      let gX = uvDual.ddx * texDim;
      let gY = uvDual.ddy * texDim;
      let a = dot(gX, gX);
      let c = dot(gY, gY);
      let bJac = dot(gX, gY);
      let diff = a - c;
      let disc = sqrt(max(diff * diff + 4.0 * bJac * bJac, 0.0));
      let majorAxis = sqrt(max(0.5 * (a + c + disc), 0.0));
      let det = abs(gX.x * gY.y - gX.y * gY.x);
      let minorAxis = select(majorAxis, det / majorAxis, majorAxis > 1e-5);
      // Cap anisotropy at 8:1, matching hardware BC7/RGBA8 sampler.
      let anisoFootprint = max(minorAxis, majorAxis * 0.125);
      let continuousLod = max(0.0, log2(max(anisoFootprint, 1.0)));

      let frameSerial = bitcast<u32>(vf.viewport.z);
      let rng = ntcStochasticRng(vec2u(pos.xy), frameSerial);

      // Pick major Jacobian gradient direction for 1-tap stochastic anisotropic offset.
      let majorGrad = select(uvDual.ddy, uvDual.ddx, a >= c);
      let anisoRatio = clamp(majorAxis / max(anisoFootprint, 1e-5), 1.0, 8.0);
      let anisoOffsetScale = (anisoRatio - 1.0) / max(anisoRatio, 1.0);
      let uvStoch = uvDual.value + majorGrad * ((rng.x - 0.5) * anisoOffsetScale);

      // x: latentBaseLayer, y: latentLayerCount, z: (numColorMips & 0xff) | ((minResidentColorMip & 0xff) << 8), w: flags
      let numColorMips = mat.ntcMeta.z & 0xffu;
      let minColorMip = i32((mat.ntcMeta.z >> 8u) & 0xffu);
      let maxMipIdx = i32(min(max(numColorMips, 1u) - 1u, 11u));
      let mipIdx = clamp(i32(floor(continuousLod + rng.y)), min(minColorMip, maxMipIdx), maxMipIdx);
      let cm = mat.colorMips[mipIdx];
      let mipW = i32(cm.w & 0xffffu);
      let mipH = i32((cm.w >> 16u) & 0xffffu);
      let mipDim = vec2i(max(mipW, 1), max(mipH, 1));

      // Exact 1-sample stochastic bilinear texel selection with seamless wrap tiling.
      let texCoord = fract(uvStoch) * vec2f(mipDim) - vec2f(0.5);
      let baseTexel = floor(texCoord);
      let f = texCoord - baseTexel;
      let step = vec2f(select(0.0, 1.0, rng.z < f.x), select(0.0, 1.0, rng.w < f.y));
      let rawTexel = vec2i(baseTexel + step);
      let texel = ((rawTexel % mipDim) + mipDim) % mipDim;
      let latentUv = (vec2f(texel) + vec2f(0.5)) / vec2f(mipDim);

      let neuralMip = i32(cm.x);
      let posLod = bitcast<f32>(cm.y);
      let posScale = bitcast<f32>(cm.z);

      let ntcInputs = ntcPrepareInputs(
        ntcLatentArray,
        ntcLatentSampler,
        latentUv,
        texel,
        neuralMip,
        mat.ntcMeta.x,
        mat.ntcMeta.y,
        posScale,
        posLod
      );
      let weightRow = i32((flags >> 16u) & 0xffffu);
      let samplePbr = ntcEvaluatePbrFromWeightTexture(ntcWeightsTex, weightRow, ntcInputs);

      albedo *= ntcSrgbToLinear(samplePbr.albedoSrgb);
      ao = clamp(samplePbr.arm.r, 0.05, 1.0);
      rough = clamp(samplePbr.arm.g * mat.pbrFactors.x, 0.08, 1.0);
      metal = clamp(samplePbr.arm.b * mat.pbrFactors.y, 0.0, 1.0);

      let nx = samplePbr.normalXY.x * 2.0 - 1.0;
      let ny = samplePbr.normalXY.y * 2.0 - 1.0;
      let mapN = vec3f(nx, ny, sqrt(max(0.0, 1.0 - nx * nx - ny * ny)));
      shadingN = perturbNormalImplicitTangent(
        worldN,
        worldPosDual.ddx,
        worldPosDual.ddy,
        uvDual.ddx,
        uvDual.ddy,
        mapN
      );
      let ndv = dot(shadingN, viewDir);
      if (ndv < 0.05) {
        shadingN = normalize(shadingN + viewDir * (0.05 - ndv));
      }
      let uvFootprint = max(length(uvDual.ddx), length(uvDual.ddy)) * 2048.0;
      normalMinification = max(log2(max(uvFootprint, 1.0)), 0.0);
    }

    let subpixelTriMetric = max(length(bary.ddx), length(bary.ddy));
    rough = nanitePbrSpecularAaRoughness(rough, dGeoNdx, dGeoNdy, subpixelTriMetric, normalMinification);

    let litRgb = shadeNanitePbrSurface(
      albedo,
      ao,
      rough,
      metal,
      shadingN,
      viewDir,
      vf.enuUp.xyz,
      vf.options.z
    );
    shadedColor = vec4f(litRgb, mat.baseColorFactor.a * inst.color.a);
  } else {
    if (dot(interpNorm, orientedFaceN) < 0.0) {
      interpNorm = -interpNorm;
    }
    shadedColor = shadeVisFallbackArchitecturalNtc(styleTint, interpNorm, localHitPos, vf.options.z);
  }

  let dbgRgb = naniteApplyGeometryDebug(
    shadedColor.rgb,
    bitcast<u32>(vf.viewport.w),
    item.x & 0x7fffffffu,
    triIdx,
    rec.packedBankCounts,
    rec.ownerPageSlot,
    rec.pageLocalCluster,
    interpNorm,
    b,
    bary.ddx,
    bary.ddy,
    pos.xy,
    vf.options.z
  );
  shadedColor = vec4f(dbgRgb, shadedColor.a);

  let featMoving = (currFeatMat.enabled & 1u) != 0u && (currFeatMat.enabled & 2u) == 0u;
  var prevLocalP = localHitPos;
  if (featMoving) {
    let prevFeatMat = loadNaniteFeatureMatrix(inst.info.z, inst.info.w, featLocalId, true);
    prevLocalP = mulNaniteFeatureMatrix(prevFeatMat, p0 * b.x + p1 * b.y + p2 * b.z);
  }

  return EvaluatedVisNtcPixel(shadedColor, depth, currClip, prevLocalP, featMoving, styleDirty, item.y);
}

@fragment
fn resolveVisNtcColor(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let visId = textureLoad(visBuffer, vec2i(pos.xy), 0).x;
  let bg = vf.info.x;
  if (visId == 0u || ((visId >> 28u) & 7u) != bg) {
    discard;
  }
  let refIdx = (visId >> 7u) & 0x1fffffu;
  let instInfoZ = instances[binnedRefs[refIdx].y].info.z;
  if (!shouldResolveNtcPixel(instInfoZ, bitcast<u32>(vf.viewport.w))) {
    discard;
  }
  let ev = evaluateVisNtcPixel(pos, visId, bg);
  return ev.color;
}

@fragment
fn resolveVisNtcTemporal(@builtin(position) pos: vec4f) -> ResolveNtcTemporalOutput {
  let visId = textureLoad(visBuffer, vec2i(pos.xy), 0).x;
  let bg = vf.info.x;
  if (visId == 0u || ((visId >> 28u) & 7u) != bg) {
    discard;
  }
  let refIdx = (visId >> 7u) & 0x1fffffu;
  let instInfoZ = instances[binnedRefs[refIdx].y].info.z;
  if (!shouldResolveNtcPixel(instInfoZ, bitcast<u32>(vf.viewport.w))) {
    discard;
  }
  let ev = evaluateVisNtcPixel(pos, visId, bg);
  var output = ResolveNtcTemporalOutput(ev.color, vec2f(0.0), vec2f(ev.depth, -1.0));

  if (!ev.styleDirty && vf.options.w > 0.0) {
    let cameraStationary = (bitcast<u32>(vf.viewport.w) & 1u) != 0u;
    if (cameraStationary && !ev.featMoving) {
      if (ev.currClip.w > 0.0 && ev.depth > 0.0 && ev.depth <= 1.0) {
        output.motion = vec2f(0.0);
        output.surface.y = ev.depth;
      }
    } else {
      let inst = instances[ev.instIdx];
      let prevRelOrigin = translateHighLowRelativeToEye(
        inst.anchorHigh.xyz,
        inst.anchorLow.xyz,
        vf.prevCamHigh.xyz,
        vf.prevCamLow.xyz
      );
      let prevMat = transforms[vf.info.y + inst.info.x];
      let prevClip = prevMat[0] * ev.prevLocalP.x + prevMat[1] * ev.prevLocalP.y + prevMat[2] * ev.prevLocalP.z +
        vf.prevRelativeVP * vec4f(prevRelOrigin, 1.0);
      if (ev.currClip.w > 0.0 && prevClip.w > 0.0) {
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
  }
  return output;
}
