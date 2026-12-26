// Deferred 8x8 tile UE5-style 8K/4K Local Tile Streaming Virtual Texture (SVT) resolve from r32uint VisBuffer.
// Prepended with translateHighLowRelativeToEye.wgsl, common/naniteClusterAbi.wgsl, common/naniteArchLighting.wgsl,
// common/naniteBarycentrics.wgsl, common/naniteDebugView.wgsl, shaderLibrary/pbrLighting.wgsl, naniteVisDecode.wgsl,
// naniteFeatureStyle.wgsl, common/naniteVisResolveCommon.wgsl, and shaderLibrary/svtSampling.wgsl.
// Strictly stays at 8/8 fragment storage buffers (group 0: 4, group 1: 3, group 2: 1; group 3 uses 0 storage buffers!).

const NANITE_SVT_FLAG_NTC_OWNED: u32 = 32u;
const NANITE_SVT_FLAG_ALPHA_MASK: u32 = 16384u;

@group(3) @binding(0) var<uniform> svtUniforms: SvtUniforms;
@group(3) @binding(1) var svtTailSampler: sampler;
@group(3) @binding(2) var svtPhysSampler: sampler;
@group(3) @binding(3) var svtPageTable: texture_2d_array<u32>;
@group(3) @binding(4) var svtPhysAlbedo: texture_2d<f32>;
@group(3) @binding(5) var svtPhysArm: texture_2d<f32>;
@group(3) @binding(6) var svtPhysNormal: texture_2d<f32>;
@group(3) @binding(7) var svtTailAlbedo: texture_2d_array<f32>;
@group(3) @binding(8) var svtTailArm: texture_2d_array<f32>;
@group(3) @binding(9) var svtTailNormal: texture_2d_array<f32>;

fn shouldResolveSvtPixel(instInfoZ: u32, resolveFlags: u32) -> bool {
  if ((instInfoZ & NANITE_INST_FLAG_PBR_MATERIAL) == 0u) {
    return (resolveFlags & 2u) == 0u;
  }
  let matSlot = min((instInfoZ >> 16u) & 0xffffu, 255u);
  let flags = svtUniforms.materials[matSlot].svtMeta.z;
  if ((flags & SVT_LIB_FLAG_HAS_SVT) != 0u) {
    return true;
  }
  if ((resolveFlags & 2u) != 0u) {
    return false;
  }
  let ownedByActiveNtc = ((flags & NANITE_SVT_FLAG_NTC_OWNED) != 0u) && ((resolveFlags & 8u) != 0u);
  return !ownedByActiveNtc;
}

fn evaluateVisSvtPixel(pos: vec4f, visId: u32, bg: u32) -> EvaluatedVisResolve {
  let geo = decodeVisGeometry(pos, visId, bg);
  var interpNorm = geo.interpNorm;
  var styleDirty = geo.styleDirty;
  var shadedColor = vec4f(0.0, 0.0, 0.0, 1.0);
  let matSlot = min((geo.inst.info.z >> 16u) & 0xffffu, 255u);
  let mat = svtUniforms.materials[matSlot];
  let flags = mat.svtMeta.z;
  if ((geo.inst.info.z & NANITE_INST_FLAG_PBR_MATERIAL) != 0u && (flags & SVT_LIB_FLAG_HAS_SVT) != 0u) {
    let surf = recoverVisWorldSurface(geo, (flags & SVT_LIB_FLAG_DOUBLE_SIDED) != 0u);

    var albedo = mat.baseColorFactor.rgb * geo.inst.color.rgb;
    var albedoAlpha = mat.baseColorFactor.a * geo.inst.color.a;
    var ao = 1.0;
    var rough = clamp(mat.pbrFactors.x, 0.08, 1.0);
    var metal = clamp(mat.pbrFactors.y, 0.0, 1.0);
    var shadingN = surf.worldN;
    var normalMinification = 0.0;
    let maxPtMip = select(4u, min(svtUniforms.debugFlags.w, 5u), svtUniforms.debugFlags.w >= 3u);
    var activePtMip = 6u;
    var borderDist = 1.0;

    if ((flags & SVT_LIB_FLAG_READY) != 0u) {
      let svtTc = (flags >> 8u) & 3u;
      let rawUv0 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.x, svtTc);
      let rawUv1 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.y, svtTc);
      let rawUv2 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.z, svtTc);
      let uv0 = rawUv0 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let uv1 = rawUv1 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let uv2 = rawUv2 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let uvDual = interpolateNaniteVec2(uv0, uv1, uv2, geo.bary);
      let tailLayer = i32(mat.svtMeta.x);
      let matVirtualDim = select(4096u, mat.svtMeta.w, mat.svtMeta.w >= 4096u);
      var albS = vec4f(1.0);
      var armS = vec4f(1.0, 1.0, 0.0, 1.0);
      var norS = vec4f(0.5, 0.5, 1.0, 1.0);
      var sampledPhys = false;

      if ((flags & SVT_LIB_FLAG_HAS_SVT) != 0u) {
        if ((svtUniforms.debugFlags.x & 2u) != 0u) {
          styleDirty = true;
        }
        let minPtMip = select(1u, 0u, matVirtualDim >= 8192u);
        let maxAnisoLog2 = svtUniforms.vtParams.w;
        let computedLevel8k = svtLibMipLevelAniso2D(uvDual.ddx, uvDual.ddy, 8192.0, maxAnisoLog2);
        let noise = svtLibInterleavedGradientNoise(pos.xy, f32(svtUniforms.debugFlags.y & 7u));
        // Narrow-band stochastic trilinear (0.30 width around 0.50): deterministic across 70% of each mip band
        // to eliminate static TAA shimmer/lag while softening hard seams at mip boundaries.
        let narrowNoise = (noise - 0.5) * 0.30 + 0.5;
        let lod8k = max(f32(minPtMip), computedLevel8k + svtUniforms.vtParams.x + narrowNoise);
        let desiredPtMip = u32(clamp(floor(lod8k), f32(minPtMip), 10.0));

        if (desiredPtMip <= maxPtMip) {
          let uvWrap = fract(uvDual.value);
          let ptGrid = 64u >> desiredPtMip;
          let ptX = min(i32(uvWrap.x * f32(ptGrid)), i32(ptGrid) - 1);
          let ptY = min(i32(uvWrap.y * f32(ptGrid)), i32(ptGrid) - 1);
          let svtIdx = i32(mat.svtMeta.y);
          let ptEntry = textureLoad(svtPageTable, vec2i(ptX, ptY), svtIdx, i32(desiredPtMip)).x;
          let resPtMip = (ptEntry >> 16u) & 0xfu;

          if (resPtMip <= maxPtMip) {
            if ((ptEntry & 0x00100000u) != 0u) {
              styleDirty = true;
            }
            let phys = svtLibResolvePhysCoords(ptEntry, uvWrap, uvDual.ddx, uvDual.ddy, svtUniforms.vtParams.y);
            albS = textureSampleGrad(svtPhysAlbedo, svtPhysSampler, phys.physUv, phys.pDx, phys.pDy);
            armS = textureSampleGrad(svtPhysArm, svtPhysSampler, phys.physUv, phys.pDx, phys.pDy);
            norS = textureSampleGrad(svtPhysNormal, svtPhysSampler, phys.physUv, phys.pDx, phys.pDy);
            activePtMip = phys.resPtMip;
            borderDist = phys.borderDist;
            sampledPhys = true;
          }
        }
      }

      if (!sampledPhys) {
        // Guaranteed resident tail fallback (256px default or 128px dense mode; 0 white model, 0 black holes).
        albS = textureSampleGrad(svtTailAlbedo, svtTailSampler, uvDual.value, tailLayer, uvDual.ddx, uvDual.ddy);
        armS = textureSampleGrad(svtTailArm, svtTailSampler, uvDual.value, tailLayer, uvDual.ddx, uvDual.ddy);
        norS = textureSampleGrad(svtTailNormal, svtTailSampler, uvDual.value, tailLayer, uvDual.ddx, uvDual.ddy);
      }

      albedo *= albS.rgb;
      albedoAlpha *= albS.a;
      ao = clamp(armS.r, 0.05, 1.0);
      rough = clamp(armS.g * mat.pbrFactors.x, 0.08, 1.0);
      metal = clamp(armS.b * mat.pbrFactors.y, 0.0, 1.0);

      let mapN = svtLibDecodeNormal(norS, (flags & SVT_LIB_FLAG_BC5_NORMAL) != 0u, 1.0);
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
      let uvFootprint = max(length(uvDual.ddx), length(uvDual.ddy)) * (f32(matVirtualDim) * 0.5);
      normalMinification = max(log2(max(uvFootprint, 1.0)), 0.0);
    }

    if ((flags & NANITE_SVT_FLAG_ALPHA_MASK) != 0u) {
      let cutoff = f32((flags >> 16u) & 0xffu) * (1.0 / 255.0);
      if (albedoAlpha < cutoff) {
        discard;
      }
    }

    let subpixelTriMetric = max(length(geo.bary.ddx), length(geo.bary.ddy));
    rough = nanitePbrSpecularAaRoughness(rough, surf.dGeoNdx, surf.dGeoNdy, subpixelTriMetric, normalMinification);

    var litRgb = shadeNanitePbrSurface(
      albedo,
      ao,
      rough,
      metal,
      shadingN,
      surf.viewDir,
      vf.enuUp.xyz,
      vf.options.z
    );

    if ((svtUniforms.debugFlags.x & 1u) != 0u) {
      litRgb = svtLibApplyHeatmapOverlay(litRgb, activePtMip, maxPtMip, borderDist, vf.options.z);
    }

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
  return EvaluatedVisResolve(vec4f(dbgRgb, shadedColor.a), geo, styleDirty);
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
fn resolveVisSvtTemporal(@builtin(position) pos: vec4f) -> ResolveTemporalOutput {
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
  return finalizeVisTemporalOutput(pos, ev.color, ev.geo, ev.styleDirty);
}
