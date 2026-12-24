// Shared temporal motion & surface output for ordinary PBR glTF forward variants.
// Aligns with temporalSurfaceFragment.wgsl & temporalResolve.wgsl:
//   - motion = clamp(previousUnjitteredUv - currentUnjitteredUv, -2, 2)
//   - surface = vec2f(rawDepth, previousDepth) or vec2f(rawDepth, -1.0) when invalid/dirty.

const PBR_FLAG_PREV_VALID: u32 = 64u;
const PBR_FLAG_STATIONARY: u32 = 128u;

struct PbrTemporalOutput {
  @location(0) color: vec4f,
  @location(1) motion: vec2f,
  @location(2) surface: vec2f,
}

fn pbrModelBuildTemporalOutput(
  color: vec4f,
  rawDepth: f32,
  currClip: vec4f,
  prevClip: vec4f,
  jitterParams: vec4f,
  drawFlags: u32,
  historyDirty: bool
) -> PbrTemporalOutput {
  var res: PbrTemporalOutput;
  res.color = color;
  res.motion = vec2f(0.0);
  res.surface = vec2f(rawDepth, -1.0);
  let historyValid = !historyDirty && jitterParams.z > 0.0 && (drawFlags & PBR_FLAG_PREV_VALID) != 0u;
  if (historyValid && currClip.w > 0.0) {
    let stationary = jitterParams.w > 0.0 && (drawFlags & PBR_FLAG_STATIONARY) != 0u;
    if (stationary && rawDepth > 0.0 && rawDepth <= 1.0) {
      res.motion = vec2f(0.0);
      res.surface.y = rawDepth;
    } else if (prevClip.w > 0.0) {
      let currNdc = currClip.xy / currClip.w;
      let prevNdc = prevClip.xyz / prevClip.w;
      let currUv = vec2f(currNdc.x * 0.5 + 0.5, 0.5 - currNdc.y * 0.5) - jitterParams.xy;
      let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      let prevDepth = prevNdc.z;
      let valid =
        all(prevUv >= vec2f(0.0)) &&
        all(prevUv <= vec2f(1.0)) &&
        prevDepth > 0.0 &&
        prevDepth <= 1.0;
      res.motion = select(vec2f(0.0), clamp(prevUv - currUv, vec2f(-2.0), vec2f(2.0)), valid);
      res.surface.y = select(-1.0, prevDepth, valid);
    }
  }
  return res;
}
