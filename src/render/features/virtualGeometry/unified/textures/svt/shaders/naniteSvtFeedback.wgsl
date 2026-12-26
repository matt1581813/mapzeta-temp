// Sparse 2x4 GPU Virtual Texture Feedback pass directly off MapZeta's r32uint VisBuffer (0 extra geometry draws).
// Prepended with translateHighLowRelativeToEye.wgsl, common/naniteClusterAbi.wgsl, common/naniteClusterDecode.wgsl,
// common/naniteBarycentrics.wgsl, naniteFeatureStyle.wgsl, and shaderLibrary/svtSampling.wgsl.
// Strictly stays at 7/8 compute storage buffers (group 0: 4, group 1: 1, group 2: 1, group 3: 1).

struct VisResolveFrame {
  currRelativeVP: mat4x4f,
  currCamHigh: vec4f,
  currCamLow: vec4f,
  prevRelativeVP: mat4x4f,
  prevCamHigh: vec4f,
  prevCamLow: vec4f,
  options: vec4f,
  viewport: vec4f,
  info: vec4u,
  invCurrRelativeVP: mat4x4f,
  enuUp: vec4f,
}

@group(0) @binding(0) var<uniform> vf: VisResolveFrame;
@group(0) @binding(1) var visBuffer: texture_2d<u32>;
@group(0) @binding(2) var<storage, read> binnedRefs: array<vec2u>;
@group(0) @binding(3) var<storage, read> clusterDirectory: array<ClusterRecord>;
@group(0) @binding(4) var<storage, read> instances: array<InstanceRecord>;
@group(0) @binding(5) var<storage, read> transforms: array<mat4x4f>;

@group(1) @binding(0) var<uniform> fbBankInfo: vec4u;
@group(1) @binding(1) var<storage, read> chunkBank: array<u32>;

@group(2) @binding(0) var<uniform> svtUniforms: SvtUniforms;
@group(2) @binding(1) var<storage, read_write> svtFeedback: array<atomic<u32>>;

@group(3) @binding(0) var<storage, read> featureStyleArena: array<u32>;

@compute @workgroup_size(8, 8, 1)
fn collectSvtFeedback(@builtin(global_invocation_id) gid: vec3u) {
  let width = vf.info.w & 0xffffu;
  let height = (vf.info.w >> 16u) & 0xffffu;
  let frameIdx = svtUniforms.debugFlags.y;
  let jx = frameIdx & 1u;
  let jy = (frameIdx >> 1u) & 3u;
  let px = gid.x * 2u + jx;
  let py = gid.y * 4u + jy;
  if (px >= width || py >= height) {
    return;
  }

  let visId = textureLoad(visBuffer, vec2i(i32(px), i32(py)), 0).x;
  let bg = vf.info.x;
  if (visId == 0u || ((visId >> 28u) & 7u) != bg) {
    return;
  }

  let triIdx = visId & 0x7fu;
  let refIdx = (visId >> 7u) & 0x1fffffu;
  let item = binnedRefs[refIdx];
  let rec = clusterDirectory[item.x & 0x7fffffffu];
  let bank = rec.packedBankCounts & 0xffu;
  if (bank != fbBankInfo.x) {
    return;
  }
  let inst = instances[item.y];
  if ((inst.info.z & NANITE_INST_FLAG_PBR_MATERIAL) == 0u) {
    return;
  }

  let matSlot = min((inst.info.z >> 16u) & 0xffffu, 255u);
  let mat = svtUniforms.materials[matSlot];
  if ((mat.svtMeta.z & SVT_LIB_FLAG_HAS_SVT) == 0u) {
    return;
  }
  let svtIdx = mat.svtMeta.y;
  if (svtIdx >= 16u) {
    return;
  }

  let hdr0 = chunkBank[rec.chunkWordOffset];
  let triCount = (hdr0 >> 9u) & 0xffu;
  let stripWordOffset = chunkBank[rec.chunkWordOffset + 7u];
  let tri = decodeClusterTriangle(hdr0, rec.chunkWordOffset + stripWordOffset, triCount, triIdx);

  let p0 = readLocalPosition(rec.chunkWordOffset, hdr0, tri.x);
  let p1 = readLocalPosition(rec.chunkWordOffset, hdr0, tri.y);
  let p2 = readLocalPosition(rec.chunkWordOffset, hdr0, tri.z);

  var tp0 = p0;
  var tp1 = p1;
  var tp2 = p2;
  if (
    (inst.info.z & NANITE_INST_FLAG_FEATURE_TRANSFORM) != 0u &&
    inst.info.w != 0u &&
    (rec.featureMeta & 0x80000000u) != 0u
  ) {
    let featLocalId = decodeClusterFeatureId(rec.featureMeta, rec.featureDataByteOffset, triIdx, tri.x);
    let currFeatMat = loadNaniteFeatureMatrix(inst.info.z, inst.info.w, featLocalId, false);
    if ((currFeatMat.enabled & 1u) != 0u) {
      tp0 = mulNaniteFeatureMatrix(currFeatMat, p0);
      tp1 = mulNaniteFeatureMatrix(currFeatMat, p1);
      tp2 = mulNaniteFeatureMatrix(currFeatMat, p2);
    }
  }

  let currRelOrigin = translateHighLowRelativeToEye(
    inst.anchorHigh.xyz,
    inst.anchorLow.xyz,
    vf.currCamHigh.xyz,
    vf.currCamLow.xyz
  );
  let currBaseClip = vf.currRelativeVP * vec4f(currRelOrigin, 1.0);
  let currMat = transforms[inst.info.x];
  let c0 = currMat[0] * tp0.x + currMat[1] * tp0.y + currMat[2] * tp0.z + currBaseClip;
  let c1 = currMat[0] * tp1.x + currMat[1] * tp1.y + currMat[2] * tp1.z + currBaseClip;
  let c2 = currMat[0] * tp2.x + currMat[1] * tp2.y + currMat[2] * tp2.z + currBaseClip;

  let posX = f32(px) + 0.5;
  let posY = f32(py) + 0.5;
  let ndc = vec2f(posX * vf.viewport.x * 2.0 - 1.0, 1.0 - posY * vf.viewport.y * 2.0);
  let bary = computeNaniteBarycentrics(c0, c1, c2, ndc, vf.viewport.xy);

  let svtTc = (mat.svtMeta.z >> 8u) & 3u;
  let rawUv0 = readLocalUvSet(rec.chunkWordOffset, hdr0, tri.x, svtTc);
  let rawUv1 = readLocalUvSet(rec.chunkWordOffset, hdr0, tri.y, svtTc);
  let rawUv2 = readLocalUvSet(rec.chunkWordOffset, hdr0, tri.z, svtTc);
  let uv0 = rawUv0 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
  let uv1 = rawUv1 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
  let uv2 = rawUv2 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
  let uvDual = interpolateNaniteVec2(uv0, uv1, uv2, bary);
  let uv = fract(uvDual.value);

  // UE 5.9 VirtualTextureCommon.ush exact MipLevelAniso2D anchored to unified 8K (64x64) virtual space.
  // 4K materials clamp minPtMip = 1u (32x32).
  let matVirtualDim = select(4096u, mat.svtMeta.w, mat.svtMeta.w >= 4096u);
  let minPtMip = select(1u, 0u, matVirtualDim >= 8192u);
  let maxPtMip = select(4u, min(svtUniforms.debugFlags.w, 5u), svtUniforms.debugFlags.w >= 3u);
  let computedLevel8k = svtLibMipLevelAniso2D(uvDual.ddx, uvDual.ddy, 8192.0, svtUniforms.vtParams.w);
  let plan = svtLibPlanFeedbackWrite(svtIdx, uv, computedLevel8k, svtUniforms.vtParams.x, minPtMip, maxPtMip);
  atomicOr(&svtFeedback[plan.visWordIdx], plan.visMask);
  atomicAdd(&svtFeedback[plan.histWordIdx], 1u);
  if (plan.hasTile) {
    atomicAdd(&svtFeedback[plan.tileWordIdx], 1u);
  }
}
