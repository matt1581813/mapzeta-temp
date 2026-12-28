// Ordinary glTF fragment shader for NVIDIA RTXNTC Inference-on-Sample real-time neural textures.
// Prepended with pbrModelCommon.wgsl, pbrModelTemporalOutput.wgsl, gpu/shaderLibrary/pbrLighting.wgsl,
// and gpu/shaderLibrary/ntcInference.wgsl.

@group(2) @binding(0) var<uniform> ntcMaterials: NtcMaterialTable;
@group(2) @binding(1) var ntcLatentSampler: sampler;
@group(2) @binding(2) var ntcLatentArray: texture_2d_array<f32>;
@group(2) @binding(3) var ntcWeightsTex: texture_2d<u32>;

fn evalNtcSamplePbrColor(input: PbrFragInput) -> vec4f {
  let ntcSlot = min(drawU.materialMeta.y, 255u);
  let mat = ntcMaterials.materials[ntcSlot];
  let ntcFlags = mat.ntcMeta.w;

  let geoN = pbrModelGeoNormal(input, (drawU.materialMeta.x & PBR_FLAG_DOUBLE_SIDED) != 0u);
  var shadingN = geoN;
  var albedo = drawU.baseColorFactor.rgb * mat.baseColorFactor.rgb;
  var ao = 1.0;
  var rough = clamp(drawU.pbrFactors.x, 0.08, 1.0);
  var metal = clamp(drawU.pbrFactors.y, 0.0, 1.0);

  if ((ntcFlags & NTC_FLAG_READY) != 0u && (mat.ntcMeta.z & 0xffu) > 0u) {
    let uv = input.uv * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
    let dUvDx = dpdx(uv);
    let dUvDy = dpdy(uv);
    let fp = ntcComputeAnisoFootprint(dUvDx, dUvDy, mat.pbrFactors.zw);
    let rng4 = ntcStochasticRng(vec2u(input.clipPosition.xy), drawU.materialMeta.w);
    let rng = rng4.xy;

    let numColorMips = mat.ntcMeta.z & 0xffu;
    let minColorMip = i32((mat.ntcMeta.z >> 8u) & 0xffu);
    let maxMipIdx = i32(min(max(numColorMips, 1u) - 1u, 11u));
    let mipIdx = clamp(i32(floor(fp.continuousLod + rng.x * 0.5)), min(minColorMip, maxMipIdx), maxMipIdx);
    let cm = mat.colorMips[mipIdx];
    let mipW = i32(cm.w & 0xffffu);
    let mipH = i32((cm.w >> 16u) & 0xffffu);
    let mipDim = vec2i(max(mipW, 1), max(mipH, 1));

    let texCoord = fract(uv) * vec2f(mipDim) - vec2f(0.5);
    let baseTexel = floor(texCoord);
    let f = texCoord - baseTexel;
    let rawTexel = vec2i(baseTexel + vec2f(select(0.0, 1.0, rng.y < f.x), select(0.0, 1.0, rng.x < f.y)));
    let texel = ((rawTexel % mipDim) + mipDim) % mipDim;
    let latentUv = (vec2f(texel) + vec2f(0.5)) / vec2f(mipDim);

    let ntcInputs = ntcPrepareInputs(
      ntcLatentArray,
      ntcLatentSampler,
      latentUv,
      texel,
      i32(cm.x),
      mat.ntcMeta.x,
      mat.ntcMeta.y,
      bitcast<f32>(cm.z),
      bitcast<f32>(cm.y)
    );
    let weightRow = i32((ntcFlags >> 16u) & 0xffffu);
    let samplePbr = ntcEvaluatePbrFromWeightTexture(ntcWeightsTex, weightRow, ntcInputs);

    albedo *= ntcSrgbToLinear(samplePbr.albedoSrgb);
    ao = clamp(samplePbr.arm.r, 0.05, 1.0);
    rough = clamp(samplePbr.arm.g * drawU.pbrFactors.x, 0.08, 1.0);
    metal = clamp(samplePbr.arm.b * drawU.pbrFactors.y, 0.0, 1.0);

    let xy = (samplePbr.normalXY * 2.0 - vec2f(1.0)) * drawU.pbrFactors.z;
    let z = sqrt(max(1.0 - dot(xy, xy), 0.0));
    let tsN = normalize(vec3f(xy, max(z, 1e-4)));
    shadingN = pbrModelApplyTangentNormal(geoN, input.worldTangent, tsN);
  }

  rough = nanitePbrSpecularAaRoughness(rough, dpdx(geoN), dpdy(geoN), 0.0, 0.0);
  let viewLen = length(input.relEyePos);
  let viewDir = select(vec3f(0.0, 0.0, 1.0), -input.relEyePos / viewLen, viewLen > 1e-6);
  let enuUp = vec3f(drawU.normalMat0.w, drawU.normalMat1.w, drawU.normalMat2.w);
  let lit = shadeNanitePbrSurface(albedo, ao, rough, metal, shadingN, viewDir, enuUp, drawU.pbrFactors.w);
  return vec4f(lit, drawU.baseColorFactor.a);
}

@fragment
fn fsPbrModelNtc(input: PbrFragInput) -> @location(0) vec4f {
  let color = evalNtcSamplePbrColor(input);
  if ((drawU.materialMeta.x & PBR_FLAG_ALPHA_MASK) != 0u && color.a < drawU.anchorHigh.w) {
    discard;
  }
  return vec4f(color.rgb, 1.0);
}

@fragment
fn fsPbrModelNtcTemporal(input: PbrFragInput) -> PbrTemporalOutput {
  let color = evalNtcSamplePbrColor(input);
  if ((drawU.materialMeta.x & PBR_FLAG_ALPHA_MASK) != 0u && color.a < drawU.anchorHigh.w) {
    discard;
  }
  return pbrModelBuildTemporalOutput(
    vec4f(color.rgb, 1.0),
    input.clipPosition.z,
    input.currClip,
    input.prevClip,
    viewU.jitterParams,
    drawU.materialMeta.x,
    false
  );
}
