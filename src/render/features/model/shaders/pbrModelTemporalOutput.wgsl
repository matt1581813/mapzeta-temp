// Shared fragment input, TBN normal helpers, and temporal motion/surface output for ordinary PBR glTF forward variants.
// Prepended after pbrModelCommon.wgsl (which defines drawU, viewU, and PBR_FLAG_*).
// Aligns with temporalSurfaceFragment.wgsl & temporalResolve.wgsl:
//   - motion = clamp(previousUnjitteredUv - currentUnjitteredUv, -2, 2)
//   - surface = vec2f(rawDepth, previousDepth) or vec2f(rawDepth, -1.0) when invalid/dirty.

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

struct PbrTemporalOutput {
  @location(0) color: vec4f,
  @location(1) motion: vec2f,
  @location(2) surface: vec2f,
}

fn pbrModelGeoNormal(input: PbrFragInput, doubleSided: bool) -> vec3f {
  let nLen = length(input.worldNormal);
  var geoN = select(vec3f(0.0, 0.0, 1.0), input.worldNormal / nLen, nLen > 1e-6);
  if (doubleSided && !input.frontFacing) {
    geoN = -geoN;
  }
  return geoN;
}

fn pbrModelApplyTangentNormal(geoN: vec3f, worldTangent: vec4f, tsN: vec3f) -> vec3f {
  let rawT = worldTangent.xyz - geoN * dot(geoN, worldTangent.xyz);
  let tLen = length(rawT);
  if (tLen <= 1e-5) {
    return geoN;
  }
  let tVec = rawT / tLen;
  let bVec = cross(geoN, tVec) * worldTangent.w;
  return normalize(tVec * tsN.x + bVec * tsN.y + geoN * tsN.z);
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
