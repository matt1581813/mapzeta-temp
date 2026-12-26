// Direct hardware Visibility Buffer rasterizer with ALPHA_MASK cutout discard before r32uint visId + Reverse-Z depth writes.
// Prepended with translateHighLowRelativeToEye.wgsl, common/naniteClusterAbi.wgsl, common/naniteClusterDecode.wgsl,
// naniteFeatureStyle.wgsl, common/naniteVisRasterCommon.wgsl, and common/nanitePbrMaterialAbi.wgsl.
@group(3) @binding(0) var<uniform> pbrMaterials: NanitePbrMaterialTable;
@group(3) @binding(1) var pbrSampler: sampler;
@group(3) @binding(2) var albedoTexArray: texture_2d_array<f32>;

struct VisRasterMaskedVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) visId: u32,
  @location(1) uv: vec2f,
  // x: alphaCutoff, y: baseAlpha, z: minResidentMip, w: texSizePx
  @location(2) @interpolate(flat) maskParams: vec4f,
  // x: albedoLayer, y: bit0=isMasked, bit1=hasAlbedo
  @location(3) @interpolate(flat) maskMeta: vec2u,
}

@vertex
fn drawVisClusterMasked(
  @builtin(instance_index) instance: u32,
  @builtin(vertex_index) vertex: u32
) -> VisRasterMaskedVertex {
  let pulled = pullVisRasterVertex(instance, vertex);
  if (!pulled.valid) {
    return VisRasterMaskedVertex(pulled.clip, 0u, vec2f(0.0), vec4f(0.0), vec2u(0u));
  }

  var uv = vec2f(0.0);
  var maskParams = vec4f(0.0);
  var maskMeta = vec2u(0u);
  if ((pulled.inst.info.z & NANITE_INST_FLAG_PBR_MATERIAL) != 0u) {
    let matSlot = min((pulled.inst.info.z >> 16u) & 0xffffu, 255u);
    let mat = pbrMaterials.materials[matSlot];
    let flags = mat.layersAndFlags.w;
    if ((flags & (NANITE_PBR_FLAG_ACTIVE | NANITE_PBR_FLAG_ALPHA_MASK)) == (NANITE_PBR_FLAG_ACTIVE | NANITE_PBR_FLAG_ALPHA_MASK)) {
      let hasAlbedo = (flags & NANITE_PBR_FLAG_HAS_ALBEDO) != 0u;
      if (hasAlbedo) {
        let albedoTc = (flags >> 8u) & 3u;
        let rawUv = readLocalUvSet(pulled.chunkWordOffset, pulled.hdr0, pulled.localV, albedoTc);
        uv = rawUv * mat.uvScaleOffset.xy + mat.uvScaleOffset.zw;
      }
      let cutoff = f32((flags >> 16u) & 0xffu) * (1.0 / 255.0);
      maskParams = vec4f(cutoff, mat.baseColorFactor.a * pulled.inst.color.a, mat.pbrFactors.z, mat.pbrFactors.w);
      maskMeta = vec2u(mat.layersAndFlags.x, 1u | select(0u, 2u, hasAlbedo));
    }
  }
  return VisRasterMaskedVertex(pulled.clip, pulled.visId, uv, maskParams, maskMeta);
}

@fragment
fn writeVisIdMasked(in: VisRasterMaskedVertex) -> @location(0) u32 {
  // Compute derivatives in uniform control flow before branching on per-instance mask state.
  let dUvDx = dpdx(in.uv);
  let dUvDy = dpdy(in.uv);
  if ((in.maskMeta.y & 1u) != 0u) {
    var alpha = in.maskParams.y;
    if ((in.maskMeta.y & 2u) != 0u) {
      let grad = clampNaniteAnisoGrad(dUvDx, dUvDy, in.maskParams.z, in.maskParams.w);
      alpha *= textureSampleGrad(albedoTexArray, pbrSampler, in.uv, i32(in.maskMeta.x), grad.ddx, grad.ddy).a;
    }
    if (alpha < in.maskParams.x) {
      discard;
    }
  }
  return in.visId;
}
