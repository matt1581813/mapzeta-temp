// Ordinary textured PBR glTF fragment shader supporting ALL 2D GPU texture backends:
// WebP/JPEG/PNG RGBA8, DDS & DDS+Zstd (BC1/BC4/BC5/BC6H/BC7), KTX2 Raw/BasisU (BC/ASTC/ETC2), and NV NTC Decode.
// Prepended with pbrModelCommon.wgsl, pbrModelTemporalOutput.wgsl, and gpu/shaderLibrary/pbrLighting.wgsl.

@group(2) @binding(0) var pbrSampler: sampler;
@group(2) @binding(1) var albedoTex: texture_2d<f32>;
@group(2) @binding(2) var armTex: texture_2d<f32>;
@group(2) @binding(3) var normalTex: texture_2d<f32>;

fn evalStandardPbrColor(input: PbrFragInput) -> vec4f {
  let flags = drawU.materialMeta.x;
  let albedoSample = textureSample(albedoTex, pbrSampler, input.uv);
  let armSample = textureSample(armTex, pbrSampler, input.uv);
  let normalSample = textureSample(normalTex, pbrSampler, input.uv);

  var albedo = drawU.baseColorFactor.rgb;
  var alpha = drawU.baseColorFactor.a;
  if ((flags & PBR_FLAG_HAS_ALBEDO) != 0u) {
    albedo *= albedoSample.rgb;
    alpha *= albedoSample.a;
  }

  var ao = 1.0;
  var rough = clamp(drawU.pbrFactors.x, 0.08, 1.0);
  var metal = clamp(drawU.pbrFactors.y, 0.0, 1.0);
  if ((flags & PBR_FLAG_HAS_ARM) != 0u) {
    if ((flags & PBR_FLAG_ARM_BC4) != 0u) {
      rough = clamp(armSample.r * drawU.pbrFactors.x, 0.08, 1.0);
    } else {
      ao = clamp(armSample.r, 0.05, 1.0);
      rough = clamp(armSample.g * drawU.pbrFactors.x, 0.08, 1.0);
      metal = clamp(armSample.b * drawU.pbrFactors.y, 0.0, 1.0);
    }
  }

  let geoN = pbrModelGeoNormal(input, (flags & PBR_FLAG_DOUBLE_SIDED) != 0u);
  var shadingN = geoN;

  if ((flags & PBR_FLAG_HAS_NORMAL) != 0u) {
    let nScale = drawU.pbrFactors.z;
    var tsN: vec3f;
    if ((flags & PBR_FLAG_NORMAL_BC5) != 0u) {
      let xy = (normalSample.rg * 2.0 - vec2f(1.0)) * nScale;
      let z = sqrt(max(1.0 - dot(xy, xy), 0.0));
      tsN = normalize(vec3f(xy, max(z, 1e-4)));
    } else {
      let rawN = normalSample.rgb * 2.0 - vec3f(1.0);
      tsN = normalize(vec3f(rawN.xy * nScale, max(rawN.z, 1e-4)));
    }
    shadingN = pbrModelApplyTangentNormal(geoN, input.worldTangent, tsN);
  }

  let dGeoNdx = dpdx(geoN);
  let dGeoNdy = dpdy(geoN);
  rough = nanitePbrSpecularAaRoughness(rough, dGeoNdx, dGeoNdy, 0.0, 0.0);

  let viewLen = length(input.relEyePos);
  let viewDir = select(vec3f(0.0, 0.0, 1.0), -input.relEyePos / viewLen, viewLen > 1e-6);
  let enuUp = vec3f(drawU.normalMat0.w, drawU.normalMat1.w, drawU.normalMat2.w);
  let lit = shadeNanitePbrSurface(albedo, ao, rough, metal, shadingN, viewDir, enuUp, drawU.pbrFactors.w);
  return vec4f(lit, alpha);
}

@fragment
fn fsPbrModel(input: PbrFragInput) -> @location(0) vec4f {
  let color = evalStandardPbrColor(input);
  if ((drawU.materialMeta.x & PBR_FLAG_ALPHA_MASK) != 0u && color.a < drawU.anchorHigh.w) {
    discard;
  }
  return vec4f(color.rgb, 1.0);
}

@fragment
fn fsPbrModelTemporal(input: PbrFragInput) -> PbrTemporalOutput {
  let color = evalStandardPbrColor(input);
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
