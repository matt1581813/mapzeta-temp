// Ordinary glTF PBR fragment shader backed by the unified Streaming Virtual Texture (SVT) pool.
// Prepended with gpu/shaderLibrary/pbrLighting.wgsl + gpu/shaderLibrary/svtSampling.wgsl.
// Inline 2x4 temporal staggered GPU feedback uses 1/8 fragment storage buffers (0 extra passes, WebGPU Core 1.0).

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
  materialMeta: vec4u, // x: flags, y: svtSlot, z: unused, w: frameSerial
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

struct SvtMaterialRecord {
  baseColorFactor: vec4f,
  pbrFactors: vec4f,
  uvScaleOffset: vec4f,
  // x: tailLayer, y: svtMatIndex, z: flags, w: unused
  svtMeta: vec4u,
}

struct SvtUniforms {
  // x: heatmapOverlay (0/1), y: frameSerial, z: activeMatCount, w: unused
  debugFlags: vec4u,
  // x: vtMipBias, y: atlasDim, z: virtualDim (4096), w: maxAnisoLog2 (2.0)
  vtParams: vec4f,
  materials: array<SvtMaterialRecord, 256>,
}

@group(0) @binding(0) var<uniform> drawU: PbrModelDrawUniforms;
@group(1) @binding(0) var<uniform> viewU: PbrModelViewUniforms;

@group(2) @binding(0) var<uniform> svtUniforms: SvtUniforms;
@group(2) @binding(1) var svtTailSampler: sampler;
@group(2) @binding(2) var svtPhysSampler: sampler;
@group(2) @binding(3) var svtPageTable: texture_2d_array<u32>;
@group(2) @binding(4) var svtPhysAlbedo: texture_2d<f32>;
@group(2) @binding(5) var svtPhysArm: texture_2d<f32>;
@group(2) @binding(6) var svtPhysNormal: texture_2d<f32>;
@group(2) @binding(7) var svtTailAlbedo: texture_2d_array<f32>;
@group(2) @binding(8) var svtTailArm: texture_2d_array<f32>;
@group(2) @binding(9) var svtTailNormal: texture_2d_array<f32>;
@group(2) @binding(10) var<storage, read_write> svtFeedback: array<atomic<u32>>;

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

struct SvtPbrEval {
  color: vec4f,
  tileFresh: bool,
}

fn evalSvtPbrColor(input: PbrFragInput) -> SvtPbrEval {
  let svtSlot = min(drawU.materialMeta.y, 255u);
  let mat = svtUniforms.materials[svtSlot];
  let flags = mat.svtMeta.z;

  // Evaluate screen-space derivatives in uniform control flow before any per-material branching.
  let uv = input.uv * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
  let dUvDx = dpdx(uv);
  let dUvDy = dpdy(uv);
  let nLen = length(input.worldNormal);
  var geoN = select(vec3f(0.0, 0.0, 1.0), input.worldNormal / nLen, nLen > 1e-6);
  if ((flags & SVT_LIB_FLAG_DOUBLE_SIDED) != 0u && !input.frontFacing) {
    geoN = -geoN;
  }
  let dGeoNdx = dpdx(geoN);
  let dGeoNdy = dpdy(geoN);

  var albedo = drawU.baseColorFactor.rgb * mat.baseColorFactor.rgb;
  var ao = 1.0;
  var rough = clamp(drawU.pbrFactors.x, 0.08, 1.0);
  var metal = clamp(drawU.pbrFactors.y, 0.0, 1.0);
  var shadingN = geoN;
  let maxPtMip = select(4u, min(svtUniforms.debugFlags.w, 5u), svtUniforms.debugFlags.w >= 3u);
  var activePtMip = 6u;
  var borderDist = 1.0;
  var tileFresh = (svtUniforms.debugFlags.x & 2u) != 0u;

  if ((flags & SVT_LIB_FLAG_READY) != 0u) {
    let tailLayer = i32(mat.svtMeta.x);
    let svtIdx = mat.svtMeta.y;
    var albS = vec4f(1.0);
    var armS = vec4f(1.0, 1.0, 0.0, 1.0);
    var norS = vec4f(0.5, 0.5, 1.0, 1.0);
    var sampledPhys = false;

    if ((flags & SVT_LIB_FLAG_HAS_SVT) != 0u && svtIdx < 16u) {
      let matVirtualDim = select(4096u, mat.svtMeta.w, mat.svtMeta.w >= 4096u);
      let minPtMip = select(1u, 0u, matVirtualDim >= 8192u);
      let maxAnisoLog2 = svtUniforms.vtParams.w;
      let computedLevel8k = svtLibMipLevelAniso2D(dUvDx, dUvDy, 8192.0, maxAnisoLog2);
      let frameIdx = svtUniforms.debugFlags.y;
      let baseLod8k = max(f32(minPtMip), computedLevel8k + svtUniforms.vtParams.x);
      let fbPtMip = u32(clamp(floor(baseLod8k + 0.5), f32(minPtMip), 10.0));
      let noise = svtLibInterleavedGradientNoise(input.clipPosition.xy, f32(frameIdx & 7u));
      let narrowNoise = (noise - 0.5) * 0.30 + 0.5;
      let desiredPtMip = u32(clamp(floor(max(f32(minPtMip), baseLod8k + narrowNoise)), f32(minPtMip), 10.0));
      let uvWrap = fract(uv);

      // Inline 2x4 staggered GPU feedback (only 1/8 pixels per frame; 0 extra passes!).
      let pix = vec2u(input.clipPosition.xy);
      if ((pix.x & 1u) == (frameIdx & 1u) && (pix.y & 3u) == ((frameIdx >> 1u) & 3u)) {
        let fbBase = svtIdx * SVT_LIB_FB_STRIDE;
        let vx = min(u32(uvWrap.x * 64.0), 63u);
        let vy = min(u32(uvWrap.y * 64.0), 63u);
        let cellIdx = vy * 64u + vx;
        atomicOr(&svtFeedback[fbBase + SVT_LIB_FB_VIS_OFF + (cellIdx >> 5u)], 1u << (cellIdx & 31u));

        let effRho = exp2(computedLevel8k);
        let reqTexels = clamp(8192.0 / max(effRho, 1e-4), 64.0, 16384.0);
        let histBin = u32(clamp(floor((log2(reqTexels) - 6.0) * 2.0), 0.0, 15.0));
        atomicAdd(&svtFeedback[fbBase + SVT_LIB_FB_HIST_OFF + histBin], 1u);

        if (fbPtMip <= maxPtMip) {
          let g = 64u >> fbPtMip;
          let tx = min(u32(uvWrap.x * f32(g)), g - 1u);
          let ty = min(u32(uvWrap.y * f32(g)), g - 1u);
          atomicAdd(&svtFeedback[fbBase + svtLibFbBaseForPtMip(fbPtMip) + ty * g + tx], 1u);
        }
      }

      if (desiredPtMip <= maxPtMip) {
        let ptGrid = 64u >> desiredPtMip;
        let ptX = min(i32(uvWrap.x * f32(ptGrid)), i32(ptGrid) - 1);
        let ptY = min(i32(uvWrap.y * f32(ptGrid)), i32(ptGrid) - 1);
        let ptEntry = textureLoad(svtPageTable, vec2i(ptX, ptY), i32(svtIdx), i32(desiredPtMip)).x;
        let resPtMip = (ptEntry >> 16u) & 0xfu;
        if (resPtMip <= maxPtMip) {
          if ((ptEntry & 0x00100000u) != 0u) {
            tileFresh = true;
          }
          let phys = svtLibResolvePhysCoords(ptEntry, uvWrap, dUvDx, dUvDy, svtUniforms.vtParams.y);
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
      albS = textureSampleGrad(svtTailAlbedo, svtTailSampler, uv, tailLayer, dUvDx, dUvDy);
      armS = textureSampleGrad(svtTailArm, svtTailSampler, uv, tailLayer, dUvDx, dUvDy);
      norS = textureSampleGrad(svtTailNormal, svtTailSampler, uv, tailLayer, dUvDx, dUvDy);
    }

    albedo *= albS.rgb;
    ao = clamp(armS.r, 0.05, 1.0);
    rough = clamp(armS.g * drawU.pbrFactors.x, 0.08, 1.0);
    metal = clamp(armS.b * drawU.pbrFactors.y, 0.0, 1.0);

    let nScale = drawU.pbrFactors.z;
    var tsN: vec3f;
    if ((flags & SVT_LIB_FLAG_BC5_NORMAL) != 0u) {
      let xy = (norS.rg * 2.0 - vec2f(1.0)) * nScale;
      let z = sqrt(max(1.0 - dot(xy, xy), 0.0));
      tsN = normalize(vec3f(xy, max(z, 1e-4)));
    } else {
      let rawN = norS.rgb * 2.0 - vec3f(1.0);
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

  rough = nanitePbrSpecularAaRoughness(rough, dGeoNdx, dGeoNdy, 0.0, 0.0);
  let viewLen = length(input.relEyePos);
  let viewDir = select(vec3f(0.0, 0.0, 1.0), -input.relEyePos / viewLen, viewLen > 1e-6);
  let enuUp = vec3f(drawU.normalMat0.w, drawU.normalMat1.w, drawU.normalMat2.w);
  var lit = shadeNanitePbrSurface(albedo, ao, rough, metal, shadingN, viewDir, enuUp, drawU.pbrFactors.w);

  if ((svtUniforms.debugFlags.x & 1u) != 0u) {
    lit = svtLibApplyHeatmapOverlay(lit, activePtMip, maxPtMip, borderDist, drawU.pbrFactors.w);
  }
  return SvtPbrEval(vec4f(lit, drawU.baseColorFactor.a * mat.baseColorFactor.a), tileFresh);
}

@fragment
fn fsPbrModelSvt(input: PbrFragInput) -> @location(0) vec4f {
  return evalSvtPbrColor(input).color;
}

@fragment
fn fsPbrModelSvtTemporal(input: PbrFragInput) -> PbrTemporalOutput {
  let ev = evalSvtPbrColor(input);
  return pbrModelBuildTemporalOutput(
    ev.color,
    input.clipPosition.z,
    input.currClip,
    input.prevClip,
    viewU.jitterParams,
    drawU.materialMeta.x,
    ev.tileFresh
  );
}
