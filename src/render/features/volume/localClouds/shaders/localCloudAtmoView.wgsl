// Clean-slate MapZeta atmosphere view LUT compute passes (skyView 128x64 + aerialPerspective 32x32x32).
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl, localCloudAtmo.wgsl.

@group(2) @binding(0) var lcSkyOut: texture_storage_2d<rgba16float, write>;
@group(2) @binding(1) var lcAerialOut: texture_storage_3d<rgba16float, write>;

fn lcAtmViewSegmentKm(dir: vec3f, allowGround: bool) -> vec2f {
  let hKm = lc.camForward.w * 0.001;
  let rBot = lc.planet.x * 0.001;
  let rTop = lc.planet.y * 0.001;
  let r0 = rBot + hKm;
  let b = r0 * dot(lc.localUp.xyz, dir);
  let cTop = (r0 - rTop) * (r0 + rTop);
  let dTop = b * b - cTop;
  if (dTop <= 0.0) {
    return vec2f(0.0, 0.0);
  }
  let sTop = sqrt(dTop);
  let tEnter = max(0.0, -b - sTop);
  var tExit = max(0.0, -b + sTop);
  if (allowGround) {
    let cBot = hKm * (2.0 * rBot + hKm);
    let dBot = b * b - cBot;
    if (dBot >= 0.0) {
      let tGnd = -b - sqrt(dBot);
      if (tGnd >= 0.0) {
        tExit = min(tExit, tGnd);
      }
    }
  }
  return vec2f(tEnter, max(tEnter, tExit));
}

fn lcAtmScatteringSource(
  relPosKm: vec3f,
  hKm: f32,
  den: vec3f,
  rPhaseS: f32,
  mPhaseS: f32,
  rPhaseM: f32,
  mPhaseM: f32
) -> vec3f {
  let r0Km = (lc.planet.x + lc.camForward.w) * 0.001;
  let up = normalize(lc.localUp.xyz + relPosKm / r0Km);
  let sigS = lc.rayleigh.rgb * den.x + lc.mieScatter.rgb * den.y;
  var src = vec3f(0.0);
  if (lc.sunDirLux.w > 0.0) {
    let muS = dot(up, lc.sunDirLux.xyz);
    let ph = lc.rayleigh.rgb * den.x * rPhaseS + lc.mieScatter.rgb * den.y * mPhaseS;
    let tS = lcSampleTransmittance(hKm, muS);
    let msS = lcSampleMultiScatter(hKm, muS);
    src += (ph * tS + sigS * msS) * lc.sunColor.rgb * lc.sunDirLux.w;
  }
  if (lc.moonDirLux.w > 0.0) {
    let muM = dot(up, lc.moonDirLux.xyz);
    let ph = lc.rayleigh.rgb * den.x * rPhaseM + lc.mieScatter.rgb * den.y * mPhaseM;
    let tM = lcSampleTransmittance(hKm, muM);
    let msM = lcSampleMultiScatter(hKm, muM);
    src += (ph * tM + sigS * msM) * lc.moonColor.rgb * lc.moonDirLux.w;
  }
  return src;
}

@compute @workgroup_size(8, 8, 1)
fn lcSkyViewMain(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(lcSkyOut);
  if (any(id.xy >= size)) {
    return;
  }
  let uv = vec2f(id.xy) / vec2f(size - vec2u(1u));
  let hKm = max(0.0, lc.camForward.w * 0.001);
  let rBot = lc.planet.x * 0.001;
  let r0 = rBot + hKm;
  let horizon = -sqrt(max(0.0, hKm * (2.0 * rBot + hKm))) / r0;
  let halfH = size.y / 2u;
  let isSkyRow = id.y >= halfH;
  var mu: f32;
  if (isSkyRow) {
    let t = f32(id.y - halfH) / max(1.0, f32(size.y - 1u - halfH));
    mu = clamp(horizon + 1e-6 + (1.0 - horizon) * t * t, -1.0, 1.0);
  } else {
    let t = f32(halfH - 1u - id.y) / max(1.0, f32(halfH - 1u));
    mu = clamp(horizon - 1e-6 - (1.0 + horizon) * t * t, -1.0, 1.0);
  }
  let phi = 2.0 * MZ_PI * uv.x;
  let horiz = sqrt(max(0.0, 1.0 - mu * mu));
  let dir = normalize(lc.localUp.xyz * mu + (lc.localEast.xyz * cos(phi) + lc.localNorth.xyz * sin(phi)) * horiz);
  let seg = lcAtmViewSegmentKm(dir, !isSkyRow);
  let span = seg.y - seg.x;
  if (span <= 0.0) {
    textureStore(lcSkyOut, vec2i(id.xy), vec4f(0.0, 0.0, 0.0, 1.0));
    return;
  }
  let cosS = dot(dir, lc.sunDirLux.xyz);
  let rPhaseS = mzRayleighPhase(cosS);
  let mPhaseS = mzCornetteShanksPhase(lc.rayleigh.w, cosS);
  let cosM = dot(dir, lc.moonDirLux.xyz);
  let rPhaseM = mzRayleighPhase(cosM);
  let mPhaseM = mzCornetteShanksPhase(lc.rayleigh.w, cosM);

  const STEPS: u32 = 24u;
  var T = vec3f(1.0);
  var L = vec3f(0.0);
  for (var i = 0u; i < STEPS; i++) {
    let a = span * (1.0 - cos(MZ_PI * f32(i) / f32(STEPS))) * 0.5;
    let b = span * (1.0 - cos(MZ_PI * f32(i + 1u) / f32(STEPS))) * 0.5;
    let ds = b - a;
    let tMid = seg.x + (a + b) * 0.5;
    let relKm = dir * tMid;
    let hk = lcHeightAt(relKm * 1000.0) * 0.001;
    let den = lcAtmDensity(hk);
    let ext = lcAtmExtinction(den);
    let src = lcAtmScatteringSource(relKm, hk, den, rPhaseS, mPhaseS, rPhaseM, mPhaseM);
    L += T * src * atm_sourceIntegral(ext, ds);
    T *= exp(-ext * ds);
  }
  let greyT = (T.x + T.y + T.z) * (1.0 / 3.0);
  textureStore(lcSkyOut, vec2i(id.xy), vec4f(L / max(1e-6, lc.mieExtinction.w), greyT));
}

@compute @workgroup_size(8, 8, 1)
fn lcAerialPerspectiveMain(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(lcAerialOut);
  if (any(id.xy >= size.xy)) {
    return;
  }
  let uv = vec2f(id.xy) / vec2f(size.xy - vec2u(1u));
  let dir = lcPixelDir(uv * lc.viewport.xy);
  // Aerial perspective LUT is sampled exclusively by clouds (ground uses skyViewTex directly),
  // so allowGround = false prevents horizon texels from blending with ground-truncated rays and eliminates red-brown horizon speckles!
  let seg = lcAtmViewSegmentKm(dir, false);
  let maxKm = lc.mieScatter.w;
  let invScale = 1.0 / max(1e-6, lc.mieExtinction.w);
  let cosS = dot(dir, lc.sunDirLux.xyz);
  let rPhaseS = mzRayleighPhase(cosS);
  let mPhaseS = mzCornetteShanksPhase(lc.rayleigh.w, cosS);
  let cosM = dot(dir, lc.moonDirLux.xyz);
  let rPhaseM = mzRayleighPhase(cosM);
  let mPhaseM = mzCornetteShanksPhase(lc.rayleigh.w, cosM);

  var prevT = seg.x;
  var T = vec3f(1.0);
  var L = vec3f(0.0);
  textureStore(lcAerialOut, vec3i(vec2i(id.xy), 0), vec4f(0.0, 0.0, 0.0, 1.0));
  for (var z = 1u; z < size.z; z++) {
    let frac = f32(z) / f32(size.z - 1u);
    let targetDist = maxKm * frac * frac;
    let endT = max(seg.x, min(seg.y, targetDist));
    let span = endT - prevT;
    if (span > 0.0) {
      let g0 = span * 0.211324865;
      let g1 = span * 0.788675135;
      let ds = span * 0.5;
      for (var k = 0u; k < 2u; k++) {
        let tk = prevT + select(g0, g1, k == 1u);
        let relKm = dir * tk;
        let hk = lcHeightAt(relKm * 1000.0) * 0.001;
        let den = lcAtmDensity(hk);
        let ext = lcAtmExtinction(den);
        let src = lcAtmScatteringSource(relKm, hk, den, rPhaseS, mPhaseS, rPhaseM, mPhaseM);
        L += T * src * atm_sourceIntegral(ext, ds);
        T *= exp(-ext * ds);
      }
    }
    prevT = endT;
    let greyT = (T.x + T.y + T.z) * (1.0 / 3.0);
    textureStore(lcAerialOut, vec3i(vec2i(id.xy), i32(z)), vec4f(L * invScale, greyT));
  }
}
