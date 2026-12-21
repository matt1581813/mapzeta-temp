// Deferred 8x8 tile UE5-style 4K Local Tile Streaming Virtual Texture (SVT) resolve from r32uint VisBuffer.
// Prepended with translateHighLowRelativeToEye.wgsl, common/naniteClusterAbi.wgsl, common/naniteArchLighting.wgsl,
// common/naniteBarycentrics.wgsl, common/nanitePbrLighting.wgsl, naniteVisDecode.wgsl, and naniteFeatureStyle.wgsl.
// Strictly stays at 8/8 fragment storage buffers (group 0: 4, group 1: 3, group 2: 1; group 3 uses 0 storage buffers!).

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

struct NaniteSvtMaterialRecord {
  baseColorFactor: vec4f,
  pbrFactors: vec4f,
  uvScaleOffset: vec4f,
  // x: tailLayer, y: svtMatIndex, z: flags (bit0=ready, bit1=hasSvt, bit4=doubleSided), w: unused
  svtMeta: vec4u,
}

struct NaniteSvtUniforms {
  // x: heatmapOverlay (0/1), y: frameSerial, z: activeMatCount, w: unused
  debugFlags: vec4u,
  // x: vtMipBias (UE GlobalVirtualTextureMipBias >=0.0), y: atlasDim (3264), z: virtualDim (4096), w: maxAnisoLog2 (2.0 = 4x)
  vtParams: vec4f,
  materials: array<NaniteSvtMaterialRecord, 256>,
}

const NANITE_SVT_FLAG_READY: u32 = 1u;
const NANITE_SVT_FLAG_HAS_SVT: u32 = 2u;
const NANITE_SVT_FLAG_BC5_NORMAL: u32 = 8u;
const NANITE_SVT_FLAG_DOUBLE_SIDED: u32 = 16u;
const NANITE_SVT_FLAG_NTC_OWNED: u32 = 32u;

@group(0) @binding(0) var<uniform> vf: VisResolveFrame;
@group(0) @binding(1) var visBuffer: texture_2d<u32>;
@group(0) @binding(2) var<storage, read> nonEmptyTiles: array<u32>;
@group(0) @binding(3) var<storage, read> binnedRefs: array<vec2u>;
@group(0) @binding(4) var<storage, read> clusterDirectory: array<ClusterRecord>;
@group(0) @binding(5) var<storage, read> instances: array<InstanceRecord>;
@group(0) @binding(6) var<storage, read> transforms: array<mat4x4f>;
@group(2) @binding(0) var<storage, read> featureStyleArena: array<u32>;

@group(3) @binding(0) var<uniform> svtUniforms: NaniteSvtUniforms;
@group(3) @binding(1) var svtTailSampler: sampler;
@group(3) @binding(2) var svtPhysSampler: sampler;
@group(3) @binding(3) var svtPageTable: texture_2d_array<u32>;
@group(3) @binding(4) var svtPhysAlbedo: texture_2d<f32>;
@group(3) @binding(5) var svtPhysArm: texture_2d<f32>;
@group(3) @binding(6) var svtPhysNormal: texture_2d<f32>;
@group(3) @binding(7) var svtTailAlbedo: texture_2d_array<f32>;
@group(3) @binding(8) var svtTailArm: texture_2d_array<f32>;
@group(3) @binding(9) var svtTailNormal: texture_2d_array<f32>;

struct ResolveSvtTemporalOutput {
  @location(0) color: vec4f,
  @location(1) motion: vec2f,
  @location(2) surface: vec2f,
}

fn svtResolveMipLevelAniso2D(dUVdx: vec2f, dUVdy: vec2f, vDim: f32, maxAnisoLog2: f32) -> f32 {
  let gx = dUVdx * vDim;
  let gy = dUVdy * vDim;
  let px = max(dot(gx, gx), 1e-12);
  let py = max(dot(gy, gy), 1e-12);
  let minLevel = 0.5 * log2(min(px, py));
  let maxLevel = 0.5 * log2(max(px, py));
  let anisoBias = min(maxLevel - minLevel, maxAnisoLog2);
  return maxLevel - anisoBias;
}

fn svtResolveInterleavedGradientNoise(pixelPos: vec2f, frameMod8: f32) -> f32 {
  let uv = pixelPos + frameMod8 * (vec2f(47.0, 17.0) * 0.695);
  let magic = vec3f(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(uv, magic.xy)));
}

fn transformLocalNormalToWorldSvt(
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

fn shadeVisFallbackArchitecturalSvt(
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

struct EvaluatedVisSvtPixel {
  color: vec4f,
  depth: f32,
  currClip: vec4f,
  prevLocalP: vec3f,
  featMoving: bool,
  styleDirty: bool,
  instIdx: u32,
}

fn shouldResolveSvtPixel(instInfoZ: u32, resolveFlags: u32) -> bool {
  if ((instInfoZ & NANITE_INST_FLAG_PBR_MATERIAL) == 0u) {
    return (resolveFlags & 2u) == 0u;
  }
  let matSlot = min((instInfoZ >> 16u) & 0xffffu, 255u);
  let flags = svtUniforms.materials[matSlot].svtMeta.z;
  if ((flags & NANITE_SVT_FLAG_HAS_SVT) != 0u) {
    return true;
  }
  if ((resolveFlags & 2u) != 0u) {
    return false;
  }
  let ownedByActiveNtc = ((flags & NANITE_SVT_FLAG_NTC_OWNED) != 0u) && ((resolveFlags & 8u) != 0u);
  return !ownedByActiveNtc;
}

fn evaluateVisSvtPixel(pos: vec4f, visId: u32, bg: u32) -> EvaluatedVisSvtPixel {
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
  let mat = svtUniforms.materials[matSlot];
  let flags = mat.svtMeta.z;
  if ((inst.info.z & NANITE_INST_FLAG_PBR_MATERIAL) != 0u && (flags & NANITE_SVT_FLAG_HAS_SVT) != 0u) {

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
    let wn0 = transformLocalNormalToWorldSvt(n0, currFeatMat, cof0, cof1, cof2, fallbackWorldN);
    let wn1 = transformLocalNormalToWorldSvt(n1, currFeatMat, cof0, cof1, cof2, fallbackWorldN);
    let wn2 = transformLocalNormalToWorldSvt(n2, currFeatMat, cof0, cof1, cof2, fallbackWorldN);
    let worldNDual = interpolateNaniteVec3(wn0, wn1, wn2, bary);
    var worldN = worldNDual.value;
    let wnLenSq = dot(worldN, worldN);
    worldN = select(fallbackWorldN, worldN * inverseSqrt(wnLenSq), wnLenSq > 1e-12);
    var dGeoNdx = worldNDual.ddx;
    var dGeoNdy = worldNDual.ddy;
    if ((flags & NANITE_SVT_FLAG_DOUBLE_SIDED) != 0u && dot(worldN, viewDir) < 0.0) {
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
    var activeMip = 3u;
    var borderDist = 1.0;

    if ((flags & NANITE_SVT_FLAG_READY) != 0u) {
      let rawUv0 = readLocalUv3(localBank, rec.chunkWordOffset, hdr0, tri.x);
      let rawUv1 = readLocalUv3(localBank, rec.chunkWordOffset, hdr0, tri.y);
      let rawUv2 = readLocalUv3(localBank, rec.chunkWordOffset, hdr0, tri.z);
      let uv0 = rawUv0 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let uv1 = rawUv1 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let uv2 = rawUv2 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let uvDual = interpolateNaniteVec2(uv0, uv1, uv2, bary);
      let tailLayer = i32(mat.svtMeta.x);

      // Guaranteed 512px BC7+BC5 resident tail fallback (0 white model, 0 black holes).
      var albS = textureSampleGrad(svtTailAlbedo, svtTailSampler, uvDual.value, tailLayer, uvDual.ddx, uvDual.ddy);
      var armS = textureSampleGrad(svtTailArm, svtTailSampler, uvDual.value, tailLayer, uvDual.ddx, uvDual.ddy);
      var norS = textureSampleGrad(svtTailNormal, svtTailSampler, uvDual.value, tailLayer, uvDual.ddx, uvDual.ddy);

      if ((flags & NANITE_SVT_FLAG_HAS_SVT) != 0u) {
        let vDim = svtUniforms.vtParams.z;
        let maxAnisoLog2 = svtUniforms.vtParams.w;
        let computedLevel = svtResolveMipLevelAniso2D(uvDual.ddx, uvDual.ddy, vDim, maxAnisoLog2);
        let noise = svtResolveInterleavedGradientNoise(pos.xy, f32(svtUniforms.debugFlags.y & 7u));
        let lod4k = max(0.0, computedLevel + svtUniforms.vtParams.x + noise);
        let desiredMip = u32(clamp(floor(lod4k), 0.0, 10.0));

        if (desiredMip <= 2u) {
          let uvWrap = fract(uvDual.value);
          let ptGrid = 32u >> desiredMip;
          let ptX = min(i32(uvWrap.x * f32(ptGrid)), i32(ptGrid) - 1);
          let ptY = min(i32(uvWrap.y * f32(ptGrid)), i32(ptGrid) - 1);
          let svtIdx = i32(mat.svtMeta.y);
          let ptEntry = textureLoad(svtPageTable, vec2i(ptX, ptY), svtIdx, i32(desiredMip)).x;
          let resMip = (ptEntry >> 16u) & 0xfu;

          if (resMip <= 2u) {
            let slotX = ptEntry & 0xffu;
            let slotY = (ptEntry >> 8u) & 0xffu;
            let grid = f32(32u >> resMip);
            let localUv = fract(uvWrap * grid);
            let aDim = svtUniforms.vtParams.y;
            let atlasPx = vec2f(f32(slotX * 136u + 4u), f32(slotY * 136u + 4u)) + localUv * 128.0;
            let physUv = atlasPx / aDim;
            let gradScale = (grid * 128.0) / aDim;
            // Clamp hardware filter footprint inside the 4px neighbor border.
            let maxGrad = 3.5 / aDim;
            let rawDx = uvDual.ddx * gradScale;
            let rawDy = uvDual.ddy * gradScale;
            let lenDx = length(rawDx);
            let lenDy = length(rawDy);
            let pDx = select(rawDx, rawDx * (maxGrad / lenDx), lenDx > maxGrad);
            let pDy = select(rawDy, rawDy * (maxGrad / lenDy), lenDy > maxGrad);

            albS = textureSampleGrad(svtPhysAlbedo, svtPhysSampler, physUv, pDx, pDy);
            armS = textureSampleGrad(svtPhysArm, svtPhysSampler, physUv, pDx, pDy);
            norS = textureSampleGrad(svtPhysNormal, svtPhysSampler, physUv, pDx, pDy);
            activeMip = resMip;
            borderDist = min(min(localUv.x, 1.0 - localUv.x), min(localUv.y, 1.0 - localUv.y));
          }
        }
      }

      albedo *= albS.rgb;
      ao = clamp(armS.r, 0.05, 1.0);
      rough = clamp(armS.g * mat.pbrFactors.x, 0.08, 1.0);
      metal = clamp(armS.b * mat.pbrFactors.y, 0.0, 1.0);

      let nx = norS.x * 2.0 - 1.0;
      let ny = norS.y * 2.0 - 1.0;
      let mapN = select(
        normalize(norS.xyz * 2.0 - 1.0),
        vec3f(nx, ny, sqrt(max(0.0, 1.0 - nx * nx - ny * ny))),
        (flags & NANITE_SVT_FLAG_BC5_NORMAL) != 0u
      );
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

    var litRgb = shadeNanitePbrSurface(
      albedo,
      ao,
      rough,
      metal,
      shadingN,
      viewDir,
      vf.enuUp.xyz,
      vf.options.z
    );

    // Optional 3D SVT Tile Heatmap Border Overlay (Green=4K, Amber=2K, Blue=1K, unbordered=512 fallback).
    if ((svtUniforms.debugFlags.x & 1u) != 0u && activeMip <= 2u) {
      var tint = vec3f(0.025, 0.62, 0.14); // Mip 0 (4K) = vivid green (linear)
      if (activeMip == 1u) {
        tint = vec3f(0.92, 0.36, 0.008); // Mip 1 (2K) = vivid amber (linear)
      } else if (activeMip == 2u) {
        tint = vec3f(0.04, 0.24, 0.94); // Mip 2 (1K) = vivid blue (linear)
      }
      let isGridLine = borderDist < 0.024;
      let blend = select(0.14, 0.85, isGridLine);
      litRgb = mix(litRgb, tint * max(vf.options.z, 0.5), blend);
    }

    shadedColor = vec4f(litRgb, mat.baseColorFactor.a * inst.color.a);
  } else {
    if (dot(interpNorm, orientedFaceN) < 0.0) {
      interpNorm = -interpNorm;
    }
    shadedColor = shadeVisFallbackArchitecturalSvt(styleTint, interpNorm, localHitPos, vf.options.z);
  }

  let featMoving = (currFeatMat.enabled & 1u) != 0u && (currFeatMat.enabled & 2u) == 0u;
  var prevLocalP = localHitPos;
  if (featMoving) {
    let prevFeatMat = loadNaniteFeatureMatrix(inst.info.z, inst.info.w, featLocalId, true);
    prevLocalP = mulNaniteFeatureMatrix(prevFeatMat, p0 * b.x + p1 * b.y + p2 * b.z);
  }

  return EvaluatedVisSvtPixel(shadedColor, depth, currClip, prevLocalP, featMoving, styleDirty, item.y);
}

@fragment
fn resolveVisSvtColor(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let visId = textureLoad(visBuffer, vec2i(pos.xy), 0).x;
  let bg = vf.info.x;
  if (visId == 0u || ((visId >> 28u) & 7u) != bg) {
    discard;
  }
  let refIdx = (visId >> 7u) & 0x1fffffu;
  let instInfoZ = instances[binnedRefs[refIdx].y].info.z;
  if (!shouldResolveSvtPixel(instInfoZ, bitcast<u32>(vf.viewport.w))) {
    discard;
  }
  let ev = evaluateVisSvtPixel(pos, visId, bg);
  return ev.color;
}

@fragment
fn resolveVisSvtTemporal(@builtin(position) pos: vec4f) -> ResolveSvtTemporalOutput {
  let visId = textureLoad(visBuffer, vec2i(pos.xy), 0).x;
  let bg = vf.info.x;
  if (visId == 0u || ((visId >> 28u) & 7u) != bg) {
    discard;
  }
  let refIdx = (visId >> 7u) & 0x1fffffu;
  let instInfoZ = instances[binnedRefs[refIdx].y].info.z;
  if (!shouldResolveSvtPixel(instInfoZ, bitcast<u32>(vf.viewport.w))) {
    discard;
  }
  let ev = evaluateVisSvtPixel(pos, visId, bg);
  var output = ResolveSvtTemporalOutput(ev.color, vec2f(0.0), vec2f(ev.depth, -1.0));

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
