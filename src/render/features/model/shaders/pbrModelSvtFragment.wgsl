// Ordinary glTF PBR fragment shader backed by the unified Streaming Virtual Texture (SVT) pool.
// Prepended with pbrModelCommon.wgsl, pbrModelTemporalOutput.wgsl, gpu/shaderLibrary/pbrLighting.wgsl,
// and gpu/shaderLibrary/svtSampling.wgsl.
// Inline 2x4 temporal staggered GPU feedback uses 1/8 fragment storage buffers (0 extra passes, WebGPU Core 1.0).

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
  let geoN = pbrModelGeoNormal(input, (flags & SVT_LIB_FLAG_DOUBLE_SIDED) != 0u);
  let dGeoNdx = dpdx(geoN);
  let dGeoNdy = dpdy(geoN);

  var albedo = drawU.baseColorFactor.rgb * mat.baseColorFactor.rgb;
  var alpha = drawU.baseColorFactor.a * mat.baseColorFactor.a;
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
      let computedLevel8k = svtLibMipLevelAniso2D(dUvDx, dUvDy, 8192.0, svtUniforms.vtParams.w);
      let frameIdx = svtUniforms.debugFlags.y;
      let baseLod8k = max(f32(minPtMip), computedLevel8k + svtUniforms.vtParams.x);
      let noise = svtLibInterleavedGradientNoise(input.clipPosition.xy, f32(frameIdx & 7u));
      let narrowNoise = (noise - 0.5) * 0.30 + 0.5;
      let desiredPtMip = u32(clamp(floor(max(f32(minPtMip), baseLod8k + narrowNoise)), f32(minPtMip), 10.0));
      let uvWrap = fract(uv);

      // Inline 2x4 staggered GPU feedback (only 1/8 pixels per frame; 0 extra passes!).
      let pix = vec2u(input.clipPosition.xy);
      if ((pix.x & 1u) == (frameIdx & 1u) && (pix.y & 3u) == ((frameIdx >> 1u) & 3u)) {
        let plan = svtLibPlanFeedbackWrite(
          svtIdx,
          uvWrap,
          computedLevel8k,
          svtUniforms.vtParams.x,
          minPtMip,
          maxPtMip
        );
        atomicOr(&svtFeedback[plan.visWordIdx], plan.visMask);
        atomicAdd(&svtFeedback[plan.histWordIdx], 1u);
        if (plan.hasTile) {
          atomicAdd(&svtFeedback[plan.tileWordIdx], 1u);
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
    alpha *= albS.a;
    ao = clamp(armS.r, 0.05, 1.0);
    rough = clamp(armS.g * drawU.pbrFactors.x, 0.08, 1.0);
    metal = clamp(armS.b * drawU.pbrFactors.y, 0.0, 1.0);

    let tsN = svtLibDecodeNormal(norS, (flags & SVT_LIB_FLAG_BC5_NORMAL) != 0u, drawU.pbrFactors.z);
    shadingN = pbrModelApplyTangentNormal(geoN, input.worldTangent, tsN);
  }

  rough = nanitePbrSpecularAaRoughness(rough, dGeoNdx, dGeoNdy, 0.0, 0.0);
  let viewLen = length(input.relEyePos);
  let viewDir = select(vec3f(0.0, 0.0, 1.0), -input.relEyePos / viewLen, viewLen > 1e-6);
  let enuUp = vec3f(drawU.normalMat0.w, drawU.normalMat1.w, drawU.normalMat2.w);
  var lit = shadeNanitePbrSurface(albedo, ao, rough, metal, shadingN, viewDir, enuUp, drawU.pbrFactors.w);

  if ((svtUniforms.debugFlags.x & 1u) != 0u) {
    lit = svtLibApplyHeatmapOverlay(lit, activePtMip, maxPtMip, borderDist, drawU.pbrFactors.w);
  }
  return SvtPbrEval(vec4f(lit, alpha), tileFresh);
}

@fragment
fn fsPbrModelSvt(input: PbrFragInput) -> @location(0) vec4f {
  let color = evalSvtPbrColor(input).color;
  if ((drawU.materialMeta.x & PBR_FLAG_ALPHA_MASK) != 0u && color.a < drawU.anchorHigh.w) {
    discard;
  }
  return vec4f(color.rgb, 1.0);
}

@fragment
fn fsPbrModelSvtTemporal(input: PbrFragInput) -> PbrTemporalOutput {
  let ev = evalSvtPbrColor(input);
  if ((drawU.materialMeta.x & PBR_FLAG_ALPHA_MASK) != 0u && ev.color.a < drawU.anchorHigh.w) {
    discard;
  }
  return pbrModelBuildTemporalOutput(
    vec4f(ev.color.rgb, 1.0),
    input.clipPosition.z,
    input.currClip,
    input.prevClip,
    viewU.jitterParams,
    drawU.materialMeta.x,
    ev.tileFresh
  );
}
