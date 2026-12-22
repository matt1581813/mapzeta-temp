// Ordinary glTF fragment shader for NVIDIA RTXNTC Inference-on-Sample real-time neural textures.
// Reuses shared gpu/shaderLibrary/pbrLighting.wgsl + gpu/shaderLibrary/ntcInference.wgsl + gpu/textures/NtcTextureBank.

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
  materialMeta: vec4u, // x: flags, y: ntcSlot, z: unused, w: frameSerial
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

struct GltfNtcMaterialRecord {
  baseColorFactor: vec4f,
  pbrFactors: vec4f, // x: rough, y: metal, z: widthPx, w: heightPx
  uvScaleOffset: vec4f,
  ntcMeta: vec4u, // x: latentBaseLayer, y: latentLayerCount, z: numColorMips | (minColorMip << 8), w: flags | (weightRow << 16)
  colorMips: array<vec4u, 12>,
}

struct GltfNtcMaterialTable {
  materials: array<GltfNtcMaterialRecord, 256>,
}

@group(0) @binding(0) var<uniform> drawU: PbrModelDrawUniforms;
@group(1) @binding(0) var<uniform> viewU: PbrModelViewUniforms;
@group(2) @binding(0) var<uniform> ntcMaterials: GltfNtcMaterialTable;
@group(2) @binding(1) var ntcLatentSampler: sampler;
@group(2) @binding(2) var ntcLatentArray: texture_2d_array<f32>;
@group(2) @binding(3) var ntcWeightsTex: texture_2d<u32>;

const NTC_BANK_FLAG_READY: u32 = 1u;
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

fn gltfNtcHash(v: vec3u) -> vec3u {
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

fn evalNtcSamplePbrColor(input: PbrFragInput) -> vec4f {
  let ntcSlot = min(drawU.materialMeta.y, 255u);
  let mat = ntcMaterials.materials[ntcSlot];
  let ntcFlags = mat.ntcMeta.w;

  let nLen = length(input.worldNormal);
  var geoN = select(vec3f(0.0, 0.0, 1.0), input.worldNormal / nLen, nLen > 1e-6);
  if ((drawU.materialMeta.x & PBR_FLAG_DOUBLE_SIDED) != 0u && !input.frontFacing) {
    geoN = -geoN;
  }
  var shadingN = geoN;
  var albedo = drawU.baseColorFactor.rgb * mat.baseColorFactor.rgb;
  var ao = 1.0;
  var rough = clamp(drawU.pbrFactors.x, 0.08, 1.0);
  var metal = clamp(drawU.pbrFactors.y, 0.0, 1.0);

  if ((ntcFlags & NTC_BANK_FLAG_READY) != 0u && (mat.ntcMeta.z & 0xffu) > 0u) {
    let uv = input.uv * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
    let dUvDx = dpdx(uv);
    let dUvDy = dpdy(uv);
    let texDim = mat.pbrFactors.zw;
    let gX = dUvDx * texDim;
    let gY = dUvDy * texDim;
    let a = dot(gX, gX);
    let c = dot(gY, gY);
    let bJac = dot(gX, gY);
    let diff = a - c;
    let disc = sqrt(max(diff * diff + 4.0 * bJac * bJac, 0.0));
    let majorAxis = sqrt(max(0.5 * (a + c + disc), 0.0));
    let det = abs(gX.x * gY.y - gX.y * gY.x);
    let minorAxis = select(majorAxis, det / majorAxis, majorAxis > 1e-5);
    let footprint = max(minorAxis, majorAxis * 0.125);
    let continuousLod = max(0.0, log2(max(footprint, 1.0)));

    let h = gltfNtcHash(vec3u(vec2u(input.clipPosition.xy), drawU.materialMeta.w & 1023u));
    let inv = 1.0 / 16777216.0;
    let rng = vec2f(f32(h.x & 0xffffffu) * inv, f32(h.y & 0xffffffu) * inv);

    let numColorMips = mat.ntcMeta.z & 0xffu;
    let minColorMip = i32((mat.ntcMeta.z >> 8u) & 0xffu);
    let maxMipIdx = i32(min(max(numColorMips, 1u) - 1u, 11u));
    let mipIdx = clamp(i32(floor(continuousLod + rng.x * 0.5)), min(minColorMip, maxMipIdx), maxMipIdx);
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
    let rawT = input.worldTangent.xyz - geoN * dot(geoN, input.worldTangent.xyz);
    let tLen = length(rawT);
    if (tLen > 1e-5) {
      let tVec = rawT / tLen;
      let bVec = cross(geoN, tVec) * input.worldTangent.w;
      shadingN = normalize(tVec * tsN.x + bVec * tsN.y + geoN * tsN.z);
    }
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
  return evalNtcSamplePbrColor(input);
}

@fragment
fn fsPbrModelNtcTemporal(input: PbrFragInput) -> PbrTemporalOutput {
  var res: PbrTemporalOutput;
  res.color = evalNtcSamplePbrColor(input);
  let currNdc = input.currClip.xy / max(abs(input.currClip.w), 1e-6);
  let prevNdc = input.prevClip.xy / max(abs(input.prevClip.w), 1e-6);
  let currUv = vec2f(currNdc.x * 0.5 + 0.5, 0.5 - currNdc.y * 0.5) - viewU.jitterParams.xy;
  let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5) - viewU.jitterParams.zw;
  res.motion = currUv - prevUv;
  res.surface = vec2f(input.clipPosition.z, 1.0);
  return res;
}
