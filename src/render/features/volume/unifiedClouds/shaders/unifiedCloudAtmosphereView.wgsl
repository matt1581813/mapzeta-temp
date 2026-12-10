// Standard-quality atmosphere view LUT producers (skyView 128x64x24 & aerialPerspective 64x64x64)
// using hardware-filtered T/MS textures and automatic daytime lunar branch culling (~0.3-0.8 ms).

@group(2) @binding(0) var ucSkyOut: texture_storage_2d<rgba16float, write>;
@group(2) @binding(1) var ucAerialOut: texture_storage_3d<rgba16float, write>;

fn ucAtmViewSegmentKm(dir: vec3f, allowGround: bool) -> vec2f {
  let hKm = uc.cameraUp.w * 0.001;
  let rBot = uc.planet.x * 0.001;
  let rTop = uc.planet.y * 0.001;
  let r0 = rBot + hKm;
  let b = r0 * dot(uc.cameraUp.xyz, dir);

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

fn ucAtmScatteringSource(
  relPosKm: vec3f,
  hKm: f32,
  dir: vec3f,
  den: vec3f,
  rPhaseS: f32,
  mPhaseS: f32,
  rPhaseM: f32,
  mPhaseM: f32
) -> vec3f {
  let r0Km = (uc.planet.x + uc.cameraUp.w) * 0.001;
  let up = normalize(uc.cameraUp.xyz + relPosKm / r0Km);
  let sigS = uc.rayleigh.rgb * den.x + uc.mieScatter.rgb * den.y;
  var src = vec3f(0.0);
  if (uc.sunDirLux.w > 0.0) {
    let muS = dot(up, uc.sunDirLux.xyz);
    let ph = uc.rayleigh.rgb * den.x * rPhaseS + uc.mieScatter.rgb * den.y * mPhaseS;
    let tS = ucSampleTransmittance(hKm, muS);
    let msS = ucSampleMultiScatter(hKm, muS);
    src += (ph * tS + sigS * msS) * uc.sunColor.rgb * uc.sunDirLux.w;
  }
  if (uc.moonDirLux.w > 0.0) {
    let muM = dot(up, uc.moonDirLux.xyz);
    let ph = uc.rayleigh.rgb * den.x * rPhaseM + uc.mieScatter.rgb * den.y * mPhaseM;
    let tM = ucSampleTransmittance(hKm, muM);
    let msM = ucSampleMultiScatter(hKm, muM);
    src += (ph * tM + sigS * msM) * uc.moonColor.rgb * uc.moonDirLux.w;
  }
  return src;
}

@compute @workgroup_size(8, 8, 1)
fn ucSkyViewMain(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(ucSkyOut);
  if (any(id.xy >= size)) {
    return;
  }
  let uv = vec2f(id.xy) / vec2f(size - vec2u(1u));
  let hKm = max(0.0, uc.cameraUp.w * 0.001);
  let rBot = uc.planet.x * 0.001;
  let r0 = rBot + hKm;
  let horizon = -sqrt(max(0.0, hKm * (2.0 * rBot + hKm))) / r0;
  let halfH = size.y / 2u;
  let isSkyRow = id.y >= halfH;
  var mu: f32;
  if (isSkyRow) {
    let t = f32(id.y - halfH) / max(1.0, f32(size.y - 1u - halfH));
    mu = clamp(horizon + 1e-5 + (1.0 - horizon) * t * t, -1.0, 1.0);
  } else {
    let t = f32(halfH - 1u - id.y) / max(1.0, f32(halfH - 1u));
    mu = clamp(horizon - 1e-5 - (1.0 + horizon) * t * t, -1.0, 1.0);
  }
  let phi = 2.0 * UC_PI * uv.x;
  let horiz = sqrt(max(0.0, 1.0 - mu * mu));
  let dir = normalize(uc.cameraUp.xyz * mu + (uc.localEast.xyz * cos(phi) + uc.localNorth.xyz * sin(phi)) * horiz);

  let seg = ucAtmViewSegmentKm(dir, !isSkyRow);
  let span = seg.y - seg.x;
  if (span <= 0.0) {
    textureStore(ucSkyOut, vec2i(id.xy), vec4f(0.0, 0.0, 0.0, 1.0));
    return;
  }

  let cosS = dot(dir, uc.sunDirLux.xyz);
  let rPhaseS = mzRayleighPhase(cosS);
  let mPhaseS = mzCornetteShanksPhase(uc.rayleigh.w, cosS);
  let cosM = dot(dir, uc.moonDirLux.xyz);
  let rPhaseM = mzRayleighPhase(cosM);
  let mPhaseM = mzCornetteShanksPhase(uc.rayleigh.w, cosM);

  const STEPS: u32 = 24u;
  var T = vec3f(1.0);
  var L = vec3f(0.0);
  for (var i = 0u; i < STEPS; i++) {
    let a = span * (1.0 - cos(UC_PI * f32(i) / f32(STEPS))) * 0.5;
    let b = span * (1.0 - cos(UC_PI * f32(i + 1u) / f32(STEPS))) * 0.5;
    let ds = b - a;
    let tMid = seg.x + (a + b) * 0.5;
    let relKm = dir * tMid;
    let hk = ucHeightAt(relKm * 1000.0) * 0.001;
    let den = ucAtmDensity(hk);
    let ext = ucAtmExtinction(den);
    let src = ucAtmScatteringSource(relKm, hk, dir, den, rPhaseS, mPhaseS, rPhaseM, mPhaseM);
    L += T * src * atm_sourceIntegral(ext, ds);
    T *= exp(-ext * ds);
  }
  let greyT = (T.x + T.y + T.z) * (1.0 / 3.0);
  textureStore(ucSkyOut, vec2i(id.xy), vec4f(L / max(1e-6, uc.mieExtinction.w), greyT));
}

@compute @workgroup_size(8, 8, 1)
fn ucAerialPerspectiveMain(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(ucAerialOut);
  if (any(id.xy >= size.xy)) {
    return;
  }
  let uv = vec2f(id.xy) / vec2f(size.xy - vec2u(1u));
  let ray = ucPixelRay(uv * uc.viewport.xy);
  let dir = ray.dirMapped;
  let seg = ucAtmViewSegmentKm(dir, true);
  let maxKm = uc.mieScatter.w;
  let invScale = 1.0 / max(1e-6, uc.mieExtinction.w);

  let cosS = dot(dir, uc.sunDirLux.xyz);
  let rPhaseS = mzRayleighPhase(cosS);
  let mPhaseS = mzCornetteShanksPhase(uc.rayleigh.w, cosS);
  let cosM = dot(dir, uc.moonDirLux.xyz);
  let rPhaseM = mzRayleighPhase(cosM);
  let mPhaseM = mzCornetteShanksPhase(uc.rayleigh.w, cosM);

  var prevT = seg.x;
  var T = vec3f(1.0);
  var L = vec3f(0.0);
  textureStore(ucAerialOut, vec3i(vec2i(id.xy), 0), vec4f(0.0, 0.0, 0.0, 1.0));
  for (var z = 1u; z < size.z; z++) {
    let frac = f32(z) / f32(size.z - 1u);
    let targetDist = maxKm * frac * frac;
    let endT = max(seg.x, min(seg.y, targetDist));
    let span = endT - prevT;
    if (span > 0.0) {
      // 2-point Gauss-Legendre quadrature per depth slice (smooth & fast).
      let g0 = span * 0.211324865;
      let g1 = span * 0.788675135;
      let ds = span * 0.5;
      for (var k = 0u; k < 2u; k++) {
        let tk = prevT + select(g0, g1, k == 1u);
        let relKm = dir * tk;
        let hk = ucHeightAt(relKm * 1000.0) * 0.001;
        let den = ucAtmDensity(hk);
        let ext = ucAtmExtinction(den);
        let src = ucAtmScatteringSource(relKm, hk, dir, den, rPhaseS, mPhaseS, rPhaseM, mPhaseM);
        L += T * src * atm_sourceIntegral(ext, ds);
        T *= exp(-ext * ds);
      }
    }
    prevT = endT;
    let greyT = (T.x + T.y + T.z) * (1.0 / 3.0);
    textureStore(ucAerialOut, vec3i(vec2i(id.xy), i32(z)), vec4f(L * invScale, greyT));
  }
}
