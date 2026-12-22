// Ordinary textured PBR glTF fragment shader supporting ALL 2D GPU texture backends:
// WebP/JPEG/PNG RGBA8, DDS & DDS+Zstd (BC1/BC4/BC5/BC6H/BC7), KTX2 Raw/BasisU (BC/ASTC/ETC2), and NV NTC Decode.
// Prepended with gpu/shaderLibrary/pbrLighting.wgsl.

struct PbrModelDrawUniforms {
  anchorHigh: vec4f,
  anchorLow: vec4f,
  mvp: mat4x4f,
  prevAnchorHigh: vec4f,
  prevAnchorLow: vec4f,
  prevMvp: mat4x4f,
  normalMat0: vec4f,
  normalMat1: vec4f,
  normalMat2: vec4f,
  baseColorFactor: vec4f,
  pbrFactors: vec4f,
  materialMeta: vec4u,
}

struct PbrModelViewUniforms {
  relativeViewProjection: mat4x4f,
  cameraHigh: vec4f,
  cameraLow: vec4f,
  prevRelativeViewProjection: mat4x4f,
  prevCameraHigh: vec4f,
  prevCameraLow: vec4f,
  jitterParams: vec4f,
}

@group(0) @binding(0) var<uniform> drawU: PbrModelDrawUniforms;
@group(1) @binding(0) var<uniform> viewU: PbrModelViewUniforms;
@group(2) @binding(0) var pbrSampler: sampler;
@group(2) @binding(1) var albedoTex: texture_2d<f32>;
@group(2) @binding(2) var armTex: texture_2d<f32>;
@group(2) @binding(3) var normalTex: texture_2d<f32>;

const PBR_FLAG_HAS_ALBEDO: u32 = 1u;
const PBR_FLAG_HAS_ARM: u32 = 2u;
const PBR_FLAG_HAS_NORMAL: u32 = 4u;
const PBR_FLAG_NORMAL_BC5: u32 = 8u;
const PBR_FLAG_ARM_BC4: u32 = 16u;
const PBR_FLAG_DOUBLE_SIDED: u32 = 32u;

struct PbrFragInput {
  @builtin(position) clipPosition: vec4f,
  @builtin(front_facing) frontFacing: bool,
  @location(0) uv: vec2f,
  @location(1) worldNormal: vec3f,
  @location(2) worldTangent: vec4f,
  @location(3) relEyePos: vec3f,
  @location(4) currClip: vec4f,
  @location(5) prevClip: vec4f,
}

struct PbrTemporalOutput {
  @location(0) color: vec4f,
  @location(1) motion: vec2f,
  @location(2) surface: vec2f,
}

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

  let nLen = length(input.worldNormal);
  var geoN = select(vec3f(0.0, 0.0, 1.0), input.worldNormal / nLen, nLen > 1e-6);
  if ((flags & PBR_FLAG_DOUBLE_SIDED) != 0u && !input.frontFacing) {
    geoN = -geoN;
  }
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
    let rawT = input.worldTangent.xyz - geoN * dot(geoN, input.worldTangent.xyz);
    let tLen = length(rawT);
    if (tLen > 1e-5) {
      let tVec = rawT / tLen;
      let bVec = cross(geoN, tVec) * input.worldTangent.w;
      shadingN = normalize(tVec * tsN.x + bVec * tsN.y + geoN * tsN.z);
    }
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
  return evalStandardPbrColor(input);
}

@fragment
fn fsPbrModelTemporal(input: PbrFragInput) -> PbrTemporalOutput {
  var res: PbrTemporalOutput;
  res.color = evalStandardPbrColor(input);
  let currNdc = input.currClip.xy / max(abs(input.currClip.w), 1e-6);
  let prevNdc = input.prevClip.xy / max(abs(input.prevClip.w), 1e-6);
  let currUv = vec2f(currNdc.x * 0.5 + 0.5, 0.5 - currNdc.y * 0.5) - viewU.jitterParams.xy;
  let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5) - viewU.jitterParams.zw;
  res.motion = currUv - prevUv;
  res.surface = vec2f(input.clipPosition.z, 1.0);
  return res;
}
