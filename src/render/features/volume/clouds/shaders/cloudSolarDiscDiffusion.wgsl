// Single-owner cloud-mediated solar disc closure & forward corona diffusion.
//
// Clear-sky solar disc & Rayleigh/Mie aureole belong exclusively to `AtmosphereComposite`
// (`sunColor` + `atmosphereCompositeAureoles.wgsl`). Once low, mid, and high cloud layers
// are depth-sorted and merged in `cloudHighShells.wgsl`, this module is the sole pass that
// extinguishes the unattenuated 10^8 cd/m^2 background solar disc across optically thick
// clouds and replaces it with optical-depth-governed forward corona glare.
// Concatenated before `cloudHighShells.wgsl` in `CloudHighShellPass.ts`.

fn chDiffuseSolarDisc(
  composed: vec4f,
  dir: vec3f,
  uv: vec2f,
  invStorageScale: f32,
  unoccludedSky: bool
) -> vec4f {
  if (!unoccludedSky || lc.sunDirLux.w <= 0.0 || composed.a <= 0.032) {
    return composed;
  }
  let sunDir = lc.sunDirLux.xyz;
  let delta = dir - sunDir;
  let chordSq = dot(delta, delta);
  // Early-out outside ~5.6 deg solar corona cone (>99.5% of screen pixels take 3 ALU ops).
  if (chordSq >= 0.0096) {
    return composed;
  }

  let a0 = clamp(composed.a, 0.0, 1.0);
  let tau = -log(max(1e-4, 1.0 - min(a0, 0.9999)));
  let angleRad = sqrt(max(0.0, chordSq));

  // Physical optical-depth disc closure: translucent thin mist/cirrus (`a0 < 0.22`, `tau < 0.25`) transmits
  // the solar disc continuously via `1 - a0` (preventing horizontal flat-top cuts across the sun in `13_incloud`),
  // while optically thicker clouds (`0.22..0.68`) smoothly diffuse the disc into corona glare.
  let discBlock = smoothstep(0.22, 0.68, a0);
  var outRgb = composed.rgb;
  var outA = a0;

  let sunMu = dot(lc.localUp.xyz, sunDir);
  let camAltKm = max(0.0, lc.camForward.w * 0.001);
  let sunT = lcSampleTransmittance(camAltKm, sunMu);
  let beam = sunT * lc.sunColor.rgb * lc.sunDirLux.w;

  let shellPitch = chShellPitch();
  let rCore = 0.0090 + 3.2 * shellPitch;
  let rOuter = rCore + 0.015 + 2.5 * shellPitch;
  let stormMute = 1.0 - smoothstep(0.05, 0.35, lc.cloudWeather.y);
  // Close `outA` all the way to 1.0 across the solar disc even when `a0 in [0.985, 0.9999]` (prevents 1%
  // residual transmittance of the 10^8 cd/m^2 sun disc from punching a bright fleck in `04_cloud_top`).
  if (discBlock > 0.001 && angleRad < rOuter && a0 < 0.99995) {
    let discMask = 1.0 - smoothstep(rCore, rOuter, angleRad);
    let aNew = mix(a0, 1.0, discMask * discBlock);
    let dA = max(0.0, aNew - a0);
    if (dA > 1e-5) {
      let atmRay = atm_pixelRay(clamp(uv, vec2f(0.0), vec2f(1.0)));
      let skyL = max(vec3f(0.0), atm_skySample(atm_skyUv(atmRay, uv)).rgb * 65536.0);
      let lowSunAur = 1.0 - 0.72 * smoothstep(0.08, 0.55, sunMu);
      let aurW = (0.054 * exp(-chordSq / 0.00022) + 0.018 * exp(-chordSq / 0.00095)) * lowSunAur * exp(-0.92 * tau) * stormMute;
      let skyPlusAur = skyL + beam * aurW;
      let skyStored = chApplyFroxel(vec4f(skyPlusAur * invStorageScale, 1.0), 1e7, uv).rgb;
      outRgb += skyStored * dA;
      outA = aNew;
    }
  }

  // Strictly monotone soft through-cloud solar glare replacing the extinguished hard sticker disc.
  // Smoothly tapered to zero BEFORE the 0.0096 cone boundary and suppressed inside opaque rainstorms.
  let coneEdge = 1.0 - smoothstep(0.0042, 0.0094, chordSq);
  let inCloudOpaqueMute = 1.0 - smoothstep(0.75, 0.95, a0) * select(0.0, 1.0, lc.camForward.w >= lc.cloudGeom.x - 100.0 && lc.camForward.w <= lc.cloudGeom.x + lc.cloudGeom.y + 100.0);
  if (discBlock > 0.001 && tau < 5.0 && coneEdge > 0.001) {
    let spread = mix(0.012, 0.026, smoothstep(0.10, 2.4, tau));
    let wide = spread * 2.15;
    let coreLobe = exp(-chordSq / (spread * spread));
    let haloLobe = exp(-chordSq / (wide * wide));
    let cloudFwdT = exp(-0.95 * tau) * stormMute * inCloudOpaqueMute;
    let aerialCalm = mix(1.0, 0.72, smoothstep(1.6, 2.6, camAltKm));
    let coreGain = (0.22 * coreLobe + 0.020 * haloLobe) * aerialCalm * cloudFwdT * discBlock * coneEdge;
    outRgb += max(vec3f(0.0), beam * (coreGain * invStorageScale));
  }

  return vec4f(outRgb, clamp(outA, 0.0, 1.0));
}
