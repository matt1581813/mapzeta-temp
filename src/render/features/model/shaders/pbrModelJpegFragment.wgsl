// Ordinary glTF PBR fragment shader backed by GPU On-Demand JPEG MCU Block-Cache (`jpeg_textures`).
// Prepended with pbrModelCommon.wgsl, pbrModelTemporalOutput.wgsl, gpu/shaderLibrary/pbrLighting.wgsl,
// and gpu/shaderLibrary/jpegBlockSample.wgsl.
// Uses only 3 storage bindings in fragment stage (WebGPU 1.0 Core compliant).

@group(2) @binding(0) var<uniform> jpegCfg: JpegSampleAtlasParams;
@group(2) @binding(1) var<storage, read> jpegSrcMeta: array<u32>;
@group(2) @binding(2) var<storage, read> jpegState: array<u32>;
@group(2) @binding(3) var<storage, read_write> jpegAtomics: array<atomic<u32>>;
@group(2) @binding(4) var jpegAtlasTex: texture_2d_array<f32>;
@group(2) @binding(5) var jpegAtlasSampler: sampler;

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

  let geoN = pbrModelGeoNormal(input, (drawU.materialMeta.x & PBR_FLAG_DOUBLE_SIDED) != 0u);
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
  let color = evalJpegBlockPbrColor(input);
  if ((drawU.materialMeta.x & PBR_FLAG_ALPHA_MASK) != 0u && color.a < drawU.anchorHigh.w) {
    discard;
  }
  return vec4f(color.rgb, 1.0);
}

@fragment
fn fsPbrModelJpegTemporal(input: PbrFragInput) -> PbrTemporalOutput {
  let color = evalJpegBlockPbrColor(input);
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
