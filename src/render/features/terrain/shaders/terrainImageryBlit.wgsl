// Fullscreen-triangle mip-preserving blit from a tile precomposite texture (64..512px)
// into a pooled TerrainImageryAtlas texture_2d_array layer.

struct TerrainImageryBlitParams {
  targetDim: vec4<f32>,
}

@group(0) @binding(0) var blitLinearSampler: sampler;
@group(0) @binding(1) var blitSourceTex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> blitParams: TerrainImageryBlitParams;

struct TerrainImageryBlitVertOut {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) texUv: vec2<f32>,
}

@vertex
fn mainVert(@builtin(vertex_index) vIdx: u32) -> TerrainImageryBlitVertOut {
  let u = select(0.0, 2.0, vIdx == 1u);
  let v = select(0.0, 2.0, vIdx == 2u);
  var vertOut: TerrainImageryBlitVertOut;
  vertOut.clipPos = vec4<f32>(u * 2.0 - 1.0, 1.0 - v * 2.0, 0.0, 1.0);
  vertOut.texUv = vec2<f32>(u, v);
  return vertOut;
}

@fragment
fn mainFrag(fragIn: TerrainImageryBlitVertOut) -> @location(0) vec4<f32> {
  let srcDim = f32(textureDimensions(blitSourceTex, 0).x);
  let maxSrcLod = f32(max(1u, textureNumLevels(blitSourceTex)) - 1u);
  let lod = clamp(log2(max(1.0, srcDim / max(1.0, blitParams.targetDim.x))), 0.0, maxSrcLod);
  return textureSampleLevel(blitSourceTex, blitLinearSampler, fragIn.texUv, lod);
}
