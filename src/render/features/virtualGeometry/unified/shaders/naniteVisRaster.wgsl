// Direct hardware Visibility Buffer rasterizer from binnedRefs (writes r32uint visId + Reverse-Z depth).
// Prepended with translateHighLowRelativeToEye.wgsl, common/naniteClusterAbi.wgsl, common/naniteClusterDecode.wgsl,
// naniteFeatureStyle.wgsl, and common/naniteVisRasterCommon.wgsl.
struct VisRasterVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) visId: u32,
}

@vertex
fn drawVisCluster(
  @builtin(instance_index) instance: u32,
  @builtin(vertex_index) vertex: u32
) -> VisRasterVertex {
  let pulled = pullVisRasterVertex(instance, vertex);
  return VisRasterVertex(pulled.clip, pulled.visId);
}

@fragment
fn writeVisId(@location(0) @interpolate(flat) visId: u32) -> @location(0) u32 {
  return visId;
}
