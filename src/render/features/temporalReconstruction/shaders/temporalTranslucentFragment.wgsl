struct TemporalTranslucentOutput {
  @location(0) color: vec4f,
  @location(1) motion: vec2f,
}

fn temporalStaticGlassOutput(color:vec4f, depth:f32)->TemporalTranslucentOutput {
  let parts=frexp(depth);
  return TemporalTranslucentOutput(color,vec2f(f32(parts.exp-temporalGlassExponentBias),parts.fract));
}

fn temporalTranslucentOutput(color: vec4f) -> TemporalTranslucentOutput {
  if (color.a <= 0.0) {
    discard;
  }
  // The raster depth test has already selected the contributing fragment. Preserve the opaque depth ABI.
  return TemporalTranslucentOutput(color, vec2f(temporalTranslucentCoverage, 0.0));
}
