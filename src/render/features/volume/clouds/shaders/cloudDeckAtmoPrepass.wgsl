// Per-frame 1-thread pre-sampler for low-cloud deck atmosphere LUTs (240 bytes, 0 arrays / 0 dynamic indexing).
// Fits exact 3x3 Lagrange biquadratic in curved-Earth `(h, mu)` around `camSunMu` (`h = 0, 0.5, 1`, `dMu = 0.032`)
// for solar transmittance (without limb step, applied analytically via quadratic `parcelHoriz`), plus linear fit for
// sky irradiance and exact base/top `groundAir`. Replaces 5x sqrt + 5x exp + 2x LUT texture fetches per light sample.
// Requires: scatteringUtils.wgsl + cloudSceneCommon.wgsl.

@group(2) @binding(0) var<storage, read_write> lcDeckAtmoOut: LcDeckAtmoLut;

fn lcSampleTransmittanceNoLimb(hKm: f32, mu: f32) -> vec3f {
  let rBot = lc.planet.x * 0.001;
  let rTop = lc.planet.y * 0.001;
  let h = max(0.0, hKm);
  let r = rBot + h;
  let horizon = -sqrt(max(0.0, h * (2.0 * rBot + h))) / r;
  let muSafe = max(mu, horizon + 0.0004);
  let bigH = sqrt((rTop - rBot) * (rTop + rBot));
  let rho = sqrt(max(0.0, h * (2.0 * rBot + h)));
  let d = lcAtmTopDistKm(h, muSafe);
  let dMin = rTop - r;
  let uv = vec2f((d - dMin) / max(rho + bigH - dMin, 1e-6), rho / bigH);
  let dims = vec2f(textureDimensions(lcTransmittanceTex));
  return textureSampleLevel(lcTransmittanceTex, lcClampLinear, mzHalfTexelUv2(uv, dims), 0.0).rgb;
}

@compute @workgroup_size(1)
fn lcBuildDeckAtmoLutMain() {
  let isDaySun = lc.sunDirLux.w > 0.0;
  let sun = normalize(select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, isDaySun));
  let flux = select(
    lc.moonColor.rgb * vec3f(0.88, 0.95, 1.12) * lc.moonDirLux.w,
    lc.sunColor.rgb * lc.sunDirLux.w,
    isDaySun
  );
  let camSunMu = dot(lc.localUp.xyz, sun);
  let dMu = 0.032;
  let invD = 1.0 / dMu;
  let inv2D = 0.5 * invD;
  let inv2D2 = 0.5 * invD * invD;

  let rBotKm = lc.planet.x * 0.001;
  let hBotKm = max(0.0, lc.cloudGeom.x * 0.001);
  let hMidKm = max(0.0, (lc.cloudGeom.x + 0.5 * lc.cloudGeom.y) * 0.001);
  let hTopKm = max(0.0, (lc.cloudGeom.x + lc.cloudGeom.y) * 0.001);
  let horizBot = -sqrt(max(0.0, hBotKm * (2.0 * rBotKm + hBotKm))) / (rBotKm + hBotKm);
  let horizMid = -sqrt(max(0.0, hMidKm * (2.0 * rBotKm + hMidKm))) / (rBotKm + hMidKm);
  let horizTop = -sqrt(max(0.0, hTopKm * (2.0 * rBotKm + hTopKm))) / (rBotKm + hTopKm);

  // Center each altitude's 3-point stencil strictly inside `[horiz + 0.0004 + dMu, 1 - dMu]` so twilight /
  // zenith grazing scenes never clip a stencil endpoint against the Earth limb or mu = +-1.
  let muCBot = clamp(camSunMu, horizBot + 0.0004 + dMu, 1.0 - dMu);
  let muCMid = clamp(camSunMu, horizMid + 0.0004 + dMu, 1.0 - dMu);
  let muCTop = clamp(camSunMu, horizTop + 0.0004 + dMu, 1.0 - dMu);
  let muCSky = clamp(camSunMu, -1.0 + dMu, 1.0 - dMu);

  let bBotM = lcSampleTransmittanceNoLimb(hBotKm, muCBot - dMu) * flux;
  let bBot0 = lcSampleTransmittanceNoLimb(hBotKm, muCBot) * flux;
  let bBotP = lcSampleTransmittanceNoLimb(hBotKm, muCBot + dMu) * flux;
  let bBot1 = (bBotP - bBotM) * inv2D;
  let bBot2 = (bBotP - 2.0 * bBot0 + bBotM) * inv2D2;

  let bMidM = lcSampleTransmittanceNoLimb(hMidKm, muCMid - dMu) * flux;
  let bMid0 = lcSampleTransmittanceNoLimb(hMidKm, muCMid) * flux;
  let bMidP = lcSampleTransmittanceNoLimb(hMidKm, muCMid + dMu) * flux;
  let bMid1 = (bMidP - bMidM) * inv2D;
  let bMid2 = (bMidP - 2.0 * bMid0 + bMidM) * inv2D2;

  let bTopM = lcSampleTransmittanceNoLimb(hTopKm, muCTop - dMu) * flux;
  let bTop0 = lcSampleTransmittanceNoLimb(hTopKm, muCTop) * flux;
  let bTopP = lcSampleTransmittanceNoLimb(hTopKm, muCTop + dMu) * flux;
  let bTop1 = (bTopP - bTopM) * inv2D;
  let bTop2 = (bTopP - 2.0 * bTop0 + bTopM) * inv2D2;

  let sBotM = lcSampleSkyIrradiance(hBotKm, muCSky - dMu) * flux;
  let sBot0 = lcSampleSkyIrradiance(hBotKm, muCSky) * flux;
  let sBotP = lcSampleSkyIrradiance(hBotKm, muCSky + dMu) * flux;
  let sBot1 = (sBotP - sBotM) * inv2D;

  let sTopM = lcSampleSkyIrradiance(hTopKm, muCSky - dMu) * flux;
  let sTop0 = lcSampleSkyIrradiance(hTopKm, muCSky) * flux;
  let sTopP = lcSampleSkyIrradiance(hTopKm, muCSky + dMu) * flux;
  let sTop1 = (sTopP - sTopM) * inv2D;

  let gBot = exp(-lcAtmExtinction(lcAtmDensity(hBotKm * 0.5)) * hBotKm);
  let gTop = exp(-lcAtmExtinction(lcAtmDensity(hTopKm * 0.5)) * hTopKm);

  lcDeckAtmoOut.beamBot0 = vec4f(bBot0, horizBot);
  lcDeckAtmoOut.beamBot1 = vec4f(bBot1, horizMid);
  lcDeckAtmoOut.beamBot2 = vec4f(bBot2, horizTop);
  lcDeckAtmoOut.beamMid0 = vec4f(bMid0, camSunMu);
  lcDeckAtmoOut.beamMid1 = vec4f(bMid1, muCBot);
  lcDeckAtmoOut.beamMid2 = vec4f(bMid2, muCMid);
  lcDeckAtmoOut.beamTop0 = vec4f(bTop0, muCTop);
  lcDeckAtmoOut.beamTop1 = vec4f(bTop1, muCSky);
  lcDeckAtmoOut.beamTop2 = vec4f(bTop2, 0.0);
  lcDeckAtmoOut.skyBot0 = vec4f(sBot0, 0.0);
  lcDeckAtmoOut.skyBot1 = vec4f(sBot1, 0.0);
  lcDeckAtmoOut.skyTop0 = vec4f(sTop0, 0.0);
  lcDeckAtmoOut.skyTop1 = vec4f(sTop1, 0.0);
  lcDeckAtmoOut.groundAirBot = vec4f(gBot, 0.0);
  lcDeckAtmoOut.groundAirTop = vec4f(gTop, 0.0);
}
