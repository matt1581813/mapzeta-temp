// Numerical 2D box-linear mipmap downsampler (preserves raw values with zero sRGB conversion).
@group(0) @binding(0) var ucMipSampler: sampler;
@group(0) @binding(1) var ucMipSrc: texture_2d<f32>;

@fragment fn ucMipBlitMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let srcDims = vec2f(textureDimensions(ucMipSrc, 0));
  let uv = (pos.xy * 2.0) / srcDims;
  return textureSampleLevel(ucMipSrc, ucMipSampler, uv, 0.0);
}
