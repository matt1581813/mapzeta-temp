// Sparse 2x4 GPU Virtual Texture Feedback pass directly off MapZeta's r32uint VisBuffer (0 extra geometry draws).
// Prepended with translateHighLowRelativeToEye.wgsl, common/naniteClusterAbi.wgsl, common/naniteClusterDecode.wgsl,
// common/naniteBarycentrics.wgsl, and naniteFeatureStyle.wgsl.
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

struct NaniteSvtMaterialRecord {
  baseColorFactor: vec4f,
  pbrFactors: vec4f,
  uvScaleOffset: vec4f,
  // x: tailLayer, y: svtMatIndex, z: flags (bit0=ready, bit1=hasSvt, bit4=doubleSided), w: unused
  svtMeta: vec4u,
}

struct NaniteSvtUniforms {
  // x: heatmapOverlay (0/1), y: frameSerial, z: activeMatCount, w: unused
  debugFlags: vec4u,
  // x: vtMipBias (UE GlobalVirtualTextureMipBias >=0.0), y: atlasDim (3264), z: virtualDim (4096), w: maxAnisoLog2 (2.0 = 4x)
  vtParams: vec4f,
  materials: array<NaniteSvtMaterialRecord, 256>,
}

const NANITE_SVT_FB_STRIDE: u32 = 1392u; // 1024 (4K) + 256 (2K) + 64 (1K) + 32 (vis bitset) + 16 (GPU texel histogram)
const NANITE_SVT_FLAG_HAS_SVT: u32 = 2u;

@group(0) @binding(0) var<uniform> vf: VisResolveFrame;
@group(0) @binding(1) var visBuffer: texture_2d<u32>;
@group(0) @binding(2) var<storage, read> binnedRefs: array<vec2u>;
@group(0) @binding(3) var<storage, read> clusterDirectory: array<ClusterRecord>;
@group(0) @binding(4) var<storage, read> instances: array<InstanceRecord>;
@group(0) @binding(5) var<storage, read> transforms: array<mat4x4f>;

@group(1) @binding(0) var<uniform> fbBankInfo: vec4u;
@group(1) @binding(1) var<storage, read> chunkBank: array<u32>;

@group(2) @binding(0) var<uniform> svtUniforms: NaniteSvtUniforms;
@group(2) @binding(1) var<storage, read_write> svtFeedback: array<atomic<u32>>;

@group(3) @binding(0) var<storage, read> featureStyleArena: array<u32>;

fn svtReadLocalUv(chunkWord: u32, hdr0: u32, localVertex: u32) -> vec2f {
  if (((hdr0 >> 17u) & 2u) == 0u) {
    return vec2f(0.0);
  }
  let posBitsPacked = chunkBank[chunkWord + 5u];
  let uvWordOffset = (posBitsPacked >> 21u) & 0x7ffu;
  if (uvWordOffset == 0u) {
    return vec2f(0.0);
  }
  let uvBase = chunkWord + uvWordOffset;
  let minU = bitcast<f32>(chunkBank[uvBase]);
  let minV = bitcast<f32>(chunkBank[uvBase + 1u]);
  let scaleU = bitcast<f32>(chunkBank[uvBase + 2u]);
  let scaleV = bitcast<f32>(chunkBank[uvBase + 3u]);
  let packedUv = chunkBank[uvBase + 4u + localVertex];
  let qu = f32(packedUv & 0xffffu);
  let qv = f32(packedUv >> 16u);
  return vec2f(minU + qu * scaleU, minV + qv * scaleV);
}

fn svtMipLevelAniso2D(dUVdx: vec2f, dUVdy: vec2f, vDim: f32, maxAnisoLog2: f32) -> f32 {
  let gx = dUVdx * vDim;
  let gy = dUVdy * vDim;
  let px = max(dot(gx, gx), 1e-12);
  let py = max(dot(gy, gy), 1e-12);
  let minLevel = 0.5 * log2(min(px, py));
  let maxLevel = 0.5 * log2(max(px, py));
  let anisoBias = min(maxLevel - minLevel, maxAnisoLog2);
  return maxLevel - anisoBias;
}

fn svtInterleavedGradientNoise(pixelPos: vec2f, frameMod8: f32) -> f32 {
  let uv = pixelPos + frameMod8 * (vec2f(47.0, 17.0) * 0.695);
  let magic = vec3f(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(uv, magic.xy)));
}

fn svtFbBaseForMip(mip: u32) -> u32 {
  if (mip == 0u) {
    return 0u;
  }
  if (mip == 1u) {
    return 1024u;
  }
  return 1280u;
}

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
  if ((mat.svtMeta.z & NANITE_SVT_FLAG_HAS_SVT) == 0u) {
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

  let rawUv0 = svtReadLocalUv(rec.chunkWordOffset, hdr0, tri.x);
  let rawUv1 = svtReadLocalUv(rec.chunkWordOffset, hdr0, tri.y);
  let rawUv2 = svtReadLocalUv(rec.chunkWordOffset, hdr0, tri.z);
  let uv0 = rawUv0 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
  let uv1 = rawUv1 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
  let uv2 = rawUv2 * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
  let uvDual = interpolateNaniteVec2(uv0, uv1, uv2, bary);
  let uv = fract(uvDual.value);

  // Record exact 32x32 visible cell bit for the UV Virtual Page Table white-dot overlay.
  let vx = min(u32(uv.x * 32.0), 31u);
  let vy = min(u32(uv.y * 32.0), 31u);
  let cellIdx = vy * 32u + vx;
  let fbBase = svtIdx * NANITE_SVT_FB_STRIDE;
  atomicOr(&svtFeedback[fbBase + 1344u + (cellIdx >> 5u)], 1u << (cellIdx & 31u));

  // UE 5.9 VirtualTextureCommon.ush exact MipLevelAniso2D + InterleavedGradientNoise stochastic mip selection.
  let vDim = svtUniforms.vtParams.z;
  let maxAnisoLog2 = svtUniforms.vtParams.w;
  let computedLevel = svtMipLevelAniso2D(uvDual.ddx, uvDual.ddy, vDim, maxAnisoLog2);
  let effRho = exp2(computedLevel);
  let reqTexels = clamp(vDim / max(effRho, 1e-4), 64.0, 16384.0);
  let histBin = u32(clamp(floor((log2(reqTexels) - 6.0) * 2.0), 0.0, 15.0));
  atomicAdd(&svtFeedback[fbBase + 1376u + histBin], 1u);

  let noise = svtInterleavedGradientNoise(vec2f(posX, posY), f32(frameIdx & 7u));
  let lod4k = max(0.0, computedLevel + svtUniforms.vtParams.x + noise);
  let desiredMip = u32(clamp(floor(lod4k), 0.0, 10.0));

  if (desiredMip <= 2u) {
    let g = 32u >> desiredMip;
    let tx = min(u32(uv.x * f32(g)), g - 1u);
    let ty = min(u32(uv.y * f32(g)), g - 1u);
    let idx = fbBase + svtFbBaseForMip(desiredMip) + ty * g + tx;
    atomicAdd(&svtFeedback[idx], 1u);
  }
}
