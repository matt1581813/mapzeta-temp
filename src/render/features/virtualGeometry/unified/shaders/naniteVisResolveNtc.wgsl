// Deferred 8x8 tile NVIDIA RTXNTC Inference-on-Sample resolve from r32uint VisBuffer.
// Prepended with translateHighLowRelativeToEye.wgsl, common/naniteClusterAbi.wgsl, common/naniteArchLighting.wgsl,
// common/naniteBarycentrics.wgsl, common/naniteDebugView.wgsl, shaderLibrary/pbrLighting.wgsl,
// shaderLibrary/ntcInference.wgsl, naniteVisDecode.wgsl, naniteFeatureStyle.wgsl, and common/naniteVisResolveCommon.wgsl.
// Strictly stays at 8/8 fragment storage buffers (group 0: 4, group 1: 3, group 2: 1;
// group 3 uses 1 uniform + 1 sampler + 1 latent texture_2d_array + 1 rgba32uint weights texture_2d = 0 storage buffers!).

@group(3) @binding(0) var<uniform> ntcMaterials: NtcMaterialTable;
@group(3) @binding(1) var ntcLatentSampler: sampler;
@group(3) @binding(2) var ntcLatentArray: texture_2d_array<f32>;
@group(3) @binding(3) var ntcWeightsTex: texture_2d<u32>;

fn shouldResolveNtcPixel(instInfoZ: u32, resolveFlags: u32) -> bool {
  let priorPassActive = (resolveFlags & 6u) != 0u;
  if ((instInfoZ & NANITE_INST_FLAG_PBR_MATERIAL) == 0u) {
    return !priorPassActive;
  }
  let matSlot = min((instInfoZ >> 16u) & 0xffffu, 255u);
  let flags = ntcMaterials.materials[matSlot].ntcMeta.w;
  if ((flags & NTC_FLAG_ACTIVE) != 0u) {
    return true;
  }
  return !priorPassActive;
}

fn evaluateVisNtcPixel(pos: vec4f, visId: u32, bg: u32) -> EvaluatedVisResolve {
  let geo = decodeVisGeometry(pos, visId, bg);
  var interpNorm = geo.interpNorm;
  var shadedColor = vec4f(0.0, 0.0, 0.0, 1.0);
  let matSlot = min((geo.inst.info.z >> 16u) & 0xffffu, 255u);
  let mat = ntcMaterials.materials[matSlot];
  let flags = mat.ntcMeta.w;
  if ((geo.inst.info.z & NANITE_INST_FLAG_PBR_MATERIAL) != 0u && (flags & NTC_FLAG_ACTIVE) != 0u) {
    let surf = recoverVisWorldSurface(geo, (flags & NTC_FLAG_DOUBLE_SIDED) != 0u);

    var albedo = mat.baseColorFactor.rgb * geo.inst.color.rgb;
    var ao = 1.0;
    var rough = clamp(mat.pbrFactors.x, 0.08, 1.0);
    var metal = clamp(mat.pbrFactors.y, 0.0, 1.0);
    var shadingN = surf.worldN;
    var normalMinification = 0.0;

    if ((flags & NTC_FLAG_ALPHA_MASK) != 0u) {
      let cutoff = f32((mat.ntcMeta.z >> 16u) & 0xffu) * (1.0 / 255.0);
      if (mat.baseColorFactor.a * geo.inst.color.a < cutoff) {
        discard;
      }
    }

    if ((flags & NTC_FLAG_READY) != 0u && (mat.ntcMeta.z & 0xffu) > 0u) {
      let ntcTc = (flags >> 8u) & 3u;
      let rawUv0 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.x, ntcTc);
      let rawUv1 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.y, ntcTc);
      let rawUv2 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.z, ntcTc);
      let uv0 = rawUv0 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let uv1 = rawUv1 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let uv2 = rawUv2 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let uvDual = interpolateNaniteVec2(uv0, uv1, uv2, geo.bary);

      // Stochastic Texture Filtering (STF): 1 neural MLP eval per visible pixel with stochastic
      // anisotropic Jacobian tap + trilinear mip + bilinear texel selection, resolved by MapZeta TAA.
      let fp = ntcComputeAnisoFootprint(uvDual.ddx, uvDual.ddy, mat.pbrFactors.zw);
      let frameSerial = bitcast<u32>(vf.viewport.z);
      let rng = ntcStochasticRng(vec2u(pos.xy), frameSerial);

      // Pick major Jacobian gradient direction for 1-tap stochastic anisotropic offset.
      let majorGrad = select(uvDual.ddy, uvDual.ddx, fp.xDominant);
      let anisoRatio = clamp(fp.majorAxis / max(fp.anisoFootprint, 1e-5), 1.0, 8.0);
      let anisoOffsetScale = (anisoRatio - 1.0) / max(anisoRatio, 1.0);
      let uvStoch = uvDual.value + majorGrad * ((rng.x - 0.5) * anisoOffsetScale);

      // x: latentBaseLayer, y: latentLayerCount, z: (numColorMips & 0xff) | ((minResidentColorMip & 0xff) << 8), w: flags
      let numColorMips = mat.ntcMeta.z & 0xffu;
      let minColorMip = i32((mat.ntcMeta.z >> 8u) & 0xffu);
      let maxMipIdx = i32(min(max(numColorMips, 1u) - 1u, 11u));
      let mipIdx = clamp(i32(floor(fp.continuousLod + rng.y)), min(minColorMip, maxMipIdx), maxMipIdx);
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
        surf.worldN,
        surf.worldPosDual.ddx,
        surf.worldPosDual.ddy,
        uvDual.ddx,
        uvDual.ddy,
        mapN
      );
      let ndv = dot(shadingN, surf.viewDir);
      if (ndv < 0.05) {
        shadingN = normalize(shadingN + surf.viewDir * (0.05 - ndv));
      }
      let uvFootprint = max(length(uvDual.ddx), length(uvDual.ddy)) * 2048.0;
      normalMinification = max(log2(max(uvFootprint, 1.0)), 0.0);
    }

    let subpixelTriMetric = max(length(geo.bary.ddx), length(geo.bary.ddy));
    rough = nanitePbrSpecularAaRoughness(rough, surf.dGeoNdx, surf.dGeoNdy, subpixelTriMetric, normalMinification);

    let litRgb = shadeNanitePbrSurface(
      albedo,
      ao,
      rough,
      metal,
      shadingN,
      surf.viewDir,
      vf.enuUp.xyz,
      vf.options.z
    );
    shadedColor = vec4f(litRgb, mat.baseColorFactor.a * geo.inst.color.a);
  } else {
    if (dot(interpNorm, geo.orientedFaceN) < 0.0) {
      interpNorm = -interpNorm;
    }
    shadedColor = shadeVisFallbackArchitectural(geo.styleTint, interpNorm, geo.localHitPos, vf.options.z);
  }

  let dbgRgb = naniteApplyGeometryDebug(
    shadedColor.rgb,
    bitcast<u32>(vf.viewport.w),
    geo.item.x & 0x7fffffffu,
    geo.triIdx,
    geo.rec.packedBankCounts,
    geo.rec.ownerPageSlot,
    geo.rec.pageLocalCluster,
    interpNorm,
    geo.bary.value,
    geo.bary.ddx,
    geo.bary.ddy,
    pos.xy,
    vf.options.z
  );
  return EvaluatedVisResolve(vec4f(dbgRgb, shadedColor.a), geo, geo.styleDirty);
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
fn resolveVisNtcTemporal(@builtin(position) pos: vec4f) -> ResolveTemporalOutput {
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
  return finalizeVisTemporalOutput(pos, ev.color, ev.geo, ev.styleDirty);
}
