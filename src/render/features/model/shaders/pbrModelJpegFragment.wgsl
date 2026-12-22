// Ordinary glTF PBR fragment shader backed by GPU On-Demand JPEG MCU Block-Cache (`jpeg_textures`).
// Prepended with gpu/shaderLibrary/pbrLighting.wgsl + gpu/shaderLibrary/jpegBlockSample.wgsl.
// Uses only 3 storage bindings in fragment stage (WebGPU 1.0 Core compliant).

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
  materialMeta: vec4u, // x: flags, y: unused, z: jpegTexId, w: frameSerial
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

@group(2) @binding(0) var<uniform> jpegCfg: JpegSampleAtlasParams;
@group(2) @binding(1) var<storage, read> jpegSrcMeta: array<u32>;
@group(2) @binding(2) var<storage, read> jpegState: array<u32>;
@group(2) @binding(3) var<storage, read_write> jpegAtomics: array<atomic<u32>>;
@group(2) @binding(4) var jpegAtlasTex: texture_2d_array<f32>;
@group(2) @binding(5) var jpegAtlasSampler: sampler;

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

fn sampleJpegTextureOnDemand(texId: u32, rawUv: vec2f, dUvDx: vec2f, dUvDy: vec2f) -> vec3f {
  if (texId >= jpegCfg.texCount) {
    return vec3f(1.0);
  }
  let texMetaBase = jpegCfg.texMetaWordOffset + texId * JPEG_SAMPLE_TEX_STRIDE;
  let firstMip = jpegSrcMeta[texMetaBase];
  let mipCount = jpegSrcMeta[texMetaBase + 1u];
  let baseW = f32(max(jpegSrcMeta[texMetaBase + 2u], 1u));
  let baseH = f32(max(jpegSrcMeta[texMetaBase + 3u], 1u));
  if (mipCount == 0u) {
    return vec3f(1.0);
  }

  let dx = dUvDx * vec2f(baseW, baseH);
  let dy = dUvDy * vec2f(baseW, baseH);
  let rho = max(length(dx), length(dy));
  let desiredMip = u32(clamp(floor(log2(max(rho, 1.0))), 0.0, f32(mipCount - 1u)));
  let uv = fract(rawUv);

  // Request the desired mip block immediately if not yet decoded, then walk up to first resident mip.
  var chosenColor = vec3f(0.5);
  var found = false;
  for (var m = desiredMip; m < mipCount; m = m + 1u) {
    let mipIdx = firstMip + m;
    let mipBase = jpegCfg.mipInfoWordOffset + mipIdx * JPEG_SAMPLE_MIP_STRIDE;
    let mw = max(jpegSrcMeta[mipBase], 1u);
    let mh = max(jpegSrcMeta[mipBase + 1u], 1u);
    let keyGridW = max(jpegSrcMeta[mipBase + 2u], 1u);
    let keyGridH = max(jpegSrcMeta[mipBase + 3u], 1u);
    let keyBase = jpegSrcMeta[mipBase + 9u];

    let px = uv * vec2f(f32(mw), f32(mh));
    let blockX = min(u32(floor(px.x)) / jpegCfg.innerSize, keyGridW - 1u);
    let blockY = min(u32(floor(px.y)) / jpegCfg.innerSize, keyGridH - 1u);
    let key = keyBase + blockY * keyGridW + blockX;

    let slotIdx = jpegState[key];
    if (slotIdx != JPEG_SAMPLE_INVALID_SLOT) {
      let localPx = px - vec2f(f32(blockX * jpegCfg.innerSize), f32(blockY * jpegCfg.innerSize));
      let atlasCoord = jpegAtlasUvForSlot(jpegCfg, slotIdx, localPx);
      let srgb = textureSampleLevel(
        jpegAtlasTex,
        jpegAtlasSampler,
        atlasCoord.xy,
        i32(atlasCoord.z),
        0.0
      ).rgb;
      chosenColor = jpegSrgbToLinear(srgb);
      found = true;
      break;
    } else if (m == desiredMip) {
      let wordIdx = key >> 5u;
      let mask = 1u << (key & 31u);
      atomicOr(&jpegAtomics[4u + wordIdx], mask);
    }
  }
  return select(vec3f(0.35), chosenColor, found);
}

fn evalJpegBlockPbrColor(input: PbrFragInput) -> vec4f {
  let dUvDx = dpdx(input.uv);
  let dUvDy = dpdy(input.uv);
  let albedoTex = sampleJpegTextureOnDemand(drawU.materialMeta.z, input.uv, dUvDx, dUvDy);
  let albedo = drawU.baseColorFactor.rgb * albedoTex;

  let nLen = length(input.worldNormal);
  var geoN = select(vec3f(0.0, 0.0, 1.0), input.worldNormal / nLen, nLen > 1e-6);
  if ((drawU.materialMeta.x & PBR_FLAG_DOUBLE_SIDED) != 0u && !input.frontFacing) {
    geoN = -geoN;
  }
  let rough = nanitePbrSpecularAaRoughness(clamp(drawU.pbrFactors.x, 0.12, 1.0), dpdx(geoN), dpdy(geoN), 0.0, 0.0);
  let metal = clamp(drawU.pbrFactors.y, 0.0, 1.0);
  let viewLen = length(input.relEyePos);
  let viewDir = select(vec3f(0.0, 0.0, 1.0), -input.relEyePos / viewLen, viewLen > 1e-6);
  let enuUp = vec3f(drawU.normalMat0.w, drawU.normalMat1.w, drawU.normalMat2.w);
  let lit = shadeNanitePbrSurface(albedo, 1.0, rough, metal, geoN, viewDir, enuUp, drawU.pbrFactors.w);
  return vec4f(lit, drawU.baseColorFactor.a);
}

@fragment
fn fsPbrModelJpeg(input: PbrFragInput) -> @location(0) vec4f {
  return evalJpegBlockPbrColor(input);
}

@fragment
fn fsPbrModelJpegTemporal(input: PbrFragInput) -> PbrTemporalOutput {
  var res: PbrTemporalOutput;
  res.color = evalJpegBlockPbrColor(input);
  let currNdc = input.currClip.xy / max(abs(input.currClip.w), 1e-6);
  let prevNdc = input.prevClip.xy / max(abs(input.prevClip.w), 1e-6);
  let currUv = vec2f(currNdc.x * 0.5 + 0.5, 0.5 - currNdc.y * 0.5) - viewU.jitterParams.xy;
  let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5) - viewU.jitterParams.zw;
  res.motion = currUv - prevUv;
  res.surface = vec2f(input.clipPosition.z, 1.0);
  return res;
}
