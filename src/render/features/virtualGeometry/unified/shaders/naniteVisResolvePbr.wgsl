// Deferred 8x8 tile PBR resolve from r32uint VisBuffer using analytic barycentric derivatives & @group(3) texture bank.
// Prepended with translateHighLowRelativeToEye.wgsl, common/naniteClusterAbi.wgsl, common/naniteArchLighting.wgsl,
// common/naniteBarycentrics.wgsl, common/naniteDebugView.wgsl, shaderLibrary/pbrLighting.wgsl,
// naniteVisDecode.wgsl, naniteFeatureStyle.wgsl, common/naniteVisResolveCommon.wgsl, and common/nanitePbrMaterialAbi.wgsl.
// Strictly stays at 8/8 fragment storage buffers (group 0: 4, group 1: 3, group 2: 1; group 3 uses 1 uniform + 3 sampled arrays + 1 sampler).

@group(3) @binding(0) var<uniform> pbrMaterials: NanitePbrMaterialTable;
@group(3) @binding(1) var pbrSampler: sampler;
@group(3) @binding(2) var albedoTexArray: texture_2d_array<f32>;
@group(3) @binding(3) var armTexArray: texture_2d_array<f32>;
@group(3) @binding(4) var normalTexArray: texture_2d_array<f32>;

fn samplePbrArraySafe(
  tex: texture_2d_array<f32>,
  layer: i32,
  uv: vec2f,
  dUvDx: vec2f,
  dUvDy: vec2f,
  minResidentMip: f32,
  texSizePx: f32
) -> vec4f {
  let grad = clampNaniteAnisoGrad(dUvDx, dUvDy, minResidentMip, texSizePx);
  return textureSampleGrad(tex, pbrSampler, uv, layer, grad.ddx, grad.ddy);
}

fn shouldResolvePbrPixel(instInfoZ: u32, resolveFlags: u32) -> bool {
  if ((instInfoZ & NANITE_INST_FLAG_PBR_MATERIAL) == 0u) {
    return true;
  }
  let matSlot = min((instInfoZ >> 16u) & 0xffffu, 255u);
  let flags = pbrMaterials.materials[matSlot].layersAndFlags.w;
  if ((flags & NANITE_PBR_FLAG_ACTIVE) != 0u) {
    return true;
  }
  let ownedByActiveSvt = ((flags & NANITE_PBR_FLAG_SVT_OWNED) != 0u) && ((resolveFlags & 4u) != 0u);
  let ownedByActiveNtc = ((flags & NANITE_PBR_FLAG_NTC_OWNED) != 0u) && ((resolveFlags & 8u) != 0u);
  return !ownedByActiveSvt && !ownedByActiveNtc;
}

fn evaluateVisPbrPixel(pos: vec4f, visId: u32, bg: u32) -> EvaluatedVisResolve {
  let geo = decodeVisGeometry(pos, visId, bg);
  var interpNorm = geo.interpNorm;
  var shadedColor = vec4f(0.0, 0.0, 0.0, 1.0);
  let matSlot = min((geo.inst.info.z >> 16u) & 0xffffu, 255u);
  let mat = pbrMaterials.materials[matSlot];
  let flags = mat.layersAndFlags.w;
  if ((geo.inst.info.z & NANITE_INST_FLAG_PBR_MATERIAL) != 0u && (flags & NANITE_PBR_FLAG_ACTIVE) != 0u) {
    let surf = recoverVisWorldSurface(geo, (flags & NANITE_PBR_FLAG_DOUBLE_SIDED) != 0u);

    let albedoTc = (flags >> 8u) & 3u;
    let armTc = (flags >> 10u) & 3u;
    let normalTc = (flags >> 12u) & 3u;
    let rawUv0 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.x, albedoTc);
    let rawUv1 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.y, albedoTc);
    let rawUv2 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.z, albedoTc);
    let uv0 = rawUv0 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
    let uv1 = rawUv1 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
    let uv2 = rawUv2 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
    let uvDual = interpolateNaniteVec2(uv0, uv1, uv2, geo.bary);

    let minMip = mat.pbrFactors.z;
    let texSize = mat.pbrFactors.w;

    var albedo = mat.baseColorFactor.rgb * geo.inst.color.rgb;
    var albedoAlpha = mat.baseColorFactor.a * geo.inst.color.a;
    if ((flags & NANITE_PBR_FLAG_HAS_ALBEDO) != 0u) {
      let albS = samplePbrArraySafe(
        albedoTexArray,
        i32(mat.layersAndFlags.x),
        uvDual.value,
        uvDual.ddx,
        uvDual.ddy,
        minMip,
        texSize
      );
      albedo *= albS.rgb;
      albedoAlpha *= albS.a;
    }
    if ((flags & NANITE_PBR_FLAG_ALPHA_MASK) != 0u) {
      let cutoff = f32((flags >> 16u) & 0xffu) * (1.0 / 255.0);
      if (albedoAlpha < cutoff) {
        discard;
      }
    }

    var armUvDual = uvDual;
    if (armTc != albedoTc && (flags & NANITE_PBR_FLAG_HAS_ARM) != 0u) {
      let aUv0 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.x, armTc) * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let aUv1 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.y, armTc) * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      let aUv2 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.z, armTc) * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      armUvDual = interpolateNaniteVec2(aUv0, aUv1, aUv2, geo.bary);
    }

    var ao = 1.0;
    var rough = clamp(mat.pbrFactors.x, 0.08, 1.0);
    var metal = clamp(mat.pbrFactors.y, 0.0, 1.0);
    if ((flags & NANITE_PBR_FLAG_HAS_ARM) != 0u) {
      let armS = samplePbrArraySafe(
        armTexArray,
        i32(mat.layersAndFlags.y),
        armUvDual.value,
        armUvDual.ddx,
        armUvDual.ddy,
        minMip,
        texSize
      );
      ao = clamp(armS.r, 0.05, 1.0);
      rough = clamp(armS.g * mat.pbrFactors.x, 0.08, 1.0);
      metal = clamp(armS.b * mat.pbrFactors.y, 0.0, 1.0);
    }

    var shadingN = surf.worldN;
    var normalMinification = 0.0;
    if ((flags & NANITE_PBR_FLAG_HAS_NORMAL) != 0u) {
      var norUvDual = uvDual;
      if (normalTc == armTc && armTc != albedoTc) {
        norUvDual = armUvDual;
      } else if (normalTc != albedoTc) {
        let nUv0 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.x, normalTc) * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
        let nUv1 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.y, normalTc) * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
        let nUv2 = readLocalUvSet3(geo.localBank, geo.rec.chunkWordOffset, geo.hdr0, geo.tri.z, normalTc) * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
        norUvDual = interpolateNaniteVec2(nUv0, nUv1, nUv2, geo.bary);
      }
      let norS = samplePbrArraySafe(
        normalTexArray,
        i32(mat.layersAndFlags.z),
        norUvDual.value,
        norUvDual.ddx,
        norUvDual.ddy,
        minMip,
        texSize
      );
      var mapN: vec3f;
      if ((flags & NANITE_PBR_FLAG_BC5_NORMAL) != 0u) {
        let nx = norS.x * 2.0 - 1.0;
        let ny = norS.y * 2.0 - 1.0;
        mapN = vec3f(nx, ny, sqrt(max(0.0, 1.0 - nx * nx - ny * ny)));
      } else {
        mapN = normalize(norS.rgb * 2.0 - 1.0);
      }
      shadingN = perturbNormalImplicitTangent(
        surf.worldN,
        surf.worldPosDual.ddx,
        surf.worldPosDual.ddy,
        norUvDual.ddx,
        norUvDual.ddy,
        mapN
      );
      // Horizon clamping: gently bend grazing normal-mapped shading normals back toward viewDir
      // instead of negating them by 180 degrees (which caused binary grazing fireflies under TAA).
      let ndv = dot(shadingN, surf.viewDir);
      if (ndv < 0.05) {
        shadingN = normalize(shadingN + surf.viewDir * (0.05 - ndv));
      }
      // Screen-space UV footprint invariant to resident mip level, approximating sub-pixel normal variance.
      let uvFootprint = max(length(norUvDual.ddx), length(norUvDual.ddy)) * 2048.0;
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
fn resolveVisPbrColor(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let visId = textureLoad(visBuffer, vec2i(pos.xy), 0).x;
  let bg = vf.info.x;
  if (visId == 0u || ((visId >> 28u) & 7u) != bg) {
    discard;
  }
  let refIdx = (visId >> 7u) & 0x1fffffu;
  let instInfoZ = instances[binnedRefs[refIdx].y].info.z;
  if (!shouldResolvePbrPixel(instInfoZ, bitcast<u32>(vf.viewport.w))) {
    discard;
  }
  let ev = evaluateVisPbrPixel(pos, visId, bg);
  return ev.color;
}

@fragment
fn resolveVisPbrTemporal(@builtin(position) pos: vec4f) -> ResolveTemporalOutput {
  let visId = textureLoad(visBuffer, vec2i(pos.xy), 0).x;
  let bg = vf.info.x;
  if (visId == 0u || ((visId >> 28u) & 7u) != bg) {
    discard;
  }
  let refIdx = (visId >> 7u) & 0x1fffffu;
  let instInfoZ = instances[binnedRefs[refIdx].y].info.z;
  if (!shouldResolvePbrPixel(instInfoZ, bitcast<u32>(vf.viewport.w))) {
    discard;
  }
  let ev = evaluateVisPbrPixel(pos, visId, bg);
  return finalizeVisTemporalOutput(pos, ev.color, ev.geo, ev.styleDirty);
}
