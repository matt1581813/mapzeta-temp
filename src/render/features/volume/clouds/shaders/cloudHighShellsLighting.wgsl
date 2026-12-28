// Mid/high curved-shell radiative shading, twilight/ice transmittance, and volume marching.
// Concatenated immediately after cloudHighShellsDensity.wgsl in CloudHighShellPass.ts.

// Altitude-dependent geometric Earth-horizon twilight envelope (natural afterglow lag between CM and CH).
fn chSolarTwilight(hKm: f32, muL: f32) -> f32 {
  let dipMu = -sqrt(max(0.0, 2.0 * hKm / max(1.0, lc.planet.x * 0.001)));
  let geomTw = smoothstep(-0.014, 0.088, muL - dipMu);
  let lowSunSoft = mix(0.55, 1.0, smoothstep(-0.01, 0.22, muL));
  return geomTw * lowSunSoft;
}

// Lower-hemisphere albedo blending ground albedo with sunlit low-cloud tops.
fn chLowerAlbedo(hAltM: f32) -> vec3f {
  let lowCov = clamp(ch.extraCtrl.x, 0.0, 1.0);
  let lowWeight = select(0.0, lowCov * 0.72, ch.shellFlags.z > 0.5 && hAltM > ch.shellBounds.z);
  return mix(lc.groundAlbedo.rgb, vec3f(0.62, 0.61, 0.60), lowWeight);
}

// Single-tap transmittance through upper CH ice shell onto CM layer.
fn chUpperIceTransmittance(relPos: vec3f, hM: f32, up: vec3f, lDir: vec3f) -> f32 {
  let upper = ch.shells[1];
  if (!chIsActive(upper)) {
    return 1.0;
  }
  let hShell = upper.geom.x;
  let muL = dot(up, lDir);
  let sunGate = smoothstep(-0.025, 0.055, muL);
  if (hM >= hShell - 120.0 || sunGate <= 0.002) {
    return 1.0;
  }
  let dtSun = min((hShell - hM) / max(0.16, muL), 65000.0);
  let pSh = relPos + lDir * dtSun;
  let shUp = chUnitUpAt(pSh);
  let shPoleW = chPolarBlend(shUp);
  let shSurfD = chSurfaceDelta(pSh, hShell - lc.camForward.w);
  let uv0 = chMercUv(shSurfD, upper);
  let uv0P = chPolarUv(shSurfD, upper);
  let rot45 = chHasFlag(upper, CH_FLAG_ROT45);
  let tex = chSampleTex(
    upper.scale.w,
    chMaybeRot45(uv0, rot45),
    chMaybeRot45(uv0P, rot45),
    shPoleW,
    4.2
  );
  let chVal = chPickChannel(tex, upper.vertical.w);
  let tau = (chVal * chVal) * upper.optics.x * upper.geom.z * upper.optics.w * upper.geom.y * 0.46;
  let airSun = min(1.0 / sqrt(muL * muL + 0.05), 3.8);
  return mix(1.0, clamp(exp(-tau * airSun * 1.18), 0.34, 1.0), sunGate);
}

// Physically unified aerial perspective using MapZeta's native AtmosphereViewRenderer 3D aerial/horizon LUT
// + soft 2-point Gauss-Legendre path transmittance + native skyView tail beyond AP range.
fn chApplyAerial(
  uv: vec2f,
  dir: vec3f,
  hitDist: f32,
  premulCloudL: vec3f,
  alpha: f32
) -> vec3f {
  let distKm = max(0.0, hitDist * 0.001);
  if (distKm <= 0.02) {
    return premulCloudL;
  }
  let viewDist = max(0.0, hitDist * max(0.05, dot(dir, lc.camForward.xyz)));
  let ap = atm_aerialResolved(clamp(uv, vec2f(0.0), vec2f(1.0)), viewDist);
  let apNear = max(vec3f(0.0), ap.rgb * 65536.0);

  let h0 = max(0.0, lcHeightAt(dir * (hitDist * 0.211324865)) * 0.001);
  let h1 = max(0.0, lcHeightAt(dir * (hitDist * 0.788675135)) * 0.001);
  let extExact = (lcAtmExtinction(lcAtmDensity(h0)) + lcAtmExtinction(lcAtmDensity(h1))) * 0.5;
  let extLuma = mzLuma(extExact);
  let extSoft = mix(extExact, vec3f(extLuma), smoothstep(22.0, 88.0, distKm) * 0.46);
  let specT = exp(-extSoft * distKm);

  var inScat = apNear;
  let maxApM = max(1000.0, atmosphere.aerialPerspective.x);
  if (viewDist > maxApM) {
    let atmRay = atm_pixelRay(clamp(uv, vec2f(0.0), vec2f(1.0)));
    let skyL = max(vec3f(0.0), atm_skySample(atm_skyUv(atmRay, uv)).rgb * 65536.0);
    let remKm = (viewDist - maxApM) * 0.001;
    let farFrac = 1.0 - exp(-extLuma * remKm * 1.12);
    inScat = mix(apNear, skyL, clamp(farFrac, 0.0, 0.96));
  }
  return max(vec3f(0.0), premulCloudL * specT + inScat * alpha);
}

fn chShadeSplit(
  shell: CloudShellDesc,
  req: ChShadeRequest,
  dir: vec3f,
  isLowTier: bool,
  isUltraOrRef: bool,
  camAbove: bool,
  aboveTrans: f32
) -> ChShadeResult {
  let hKm = max(0.0, req.hAltM * 0.001);
  let isIce = chHasFlag(shell, CH_FLAG_ICE_PHASE);
  let powderVal = clamp(shell.morph.w, 0.0, 1.0);
  let msGain = clamp(shell.lightGain.x, 0.2, 2.0);
  let skyGain = clamp(shell.lightGain.y, 0.2, 2.5);
  let gndGain = clamp(shell.lightGain.z, 0.0, 2.5);
  let g1 = shell.phaseFn.x;
  let g2 = shell.phaseFn.y;
  let pBlend = shell.phaseFn.z;
  let shadowW = shell.phaseFn.w;
  let msContrib = shell.ms.x * msGain;
  let msOcc = shell.ms.y;
  let msEcc = shell.ms.z;
  let albedo = shell.ms.w;
  let sigmaM = shell.vertical.x;

  var radDirect = vec3f(0.0);
  var radAmbient = vec3f(0.0);

  if (lc.sunDirLux.w > 0.0) {
    let lDir = lc.sunDirLux.xyz;
    let muL = dot(req.up, lDir);
    let cosT = dot(dir, lDir);
    let lightT = lcSampleTransmittance(hKm, muL);
    let sunCol = lc.sunColor.rgb * lc.sunDirLux.w;

    if (any(lightT > vec3f(1e-6))) {
      let airMassL = min(1.0 / sqrt(muL * muL + 0.024), 5.6);
      var tauSun = req.tau * req.aboveFrac * airMassL * max(0.18, shadowW);
      var reliefSlope = 0.0;

      let shadowFootFade = (1.0 - smoothstep(82000.0, 110000.0, req.hitDist))
                         * (1.0 - smoothstep(42.0, 62.0, req.hitDist * chShellPitch()));
      let lHoriz = lDir - req.up * muL;
      let lhLen = length(lHoriz);
      let allowShadowTap = !isLowTier && shadowW > 0.01 && shadowFootFade > 0.02
                         && (isUltraOrRef || (!isIce && req.tau > 0.04));
      if (allowShadowTap && lhLen > 1e-4) {
        let lHDir = lHoriz / lhLen;
        let domeM = sigmaM * 1.45;
        let stepH = clamp(sigmaM / max(0.16, abs(muL)), 34.0, 880.0);
        let sinElev = max(0.10, muL);
        let tapCount = select(1u, select(2u, 1u, (camAbove && req.hitDist > 18000.0) || (isIce && req.tau < 0.35)), isUltraOrRef);
        var upstreamTau = 0.0;
        var s1MuOff = req.muOff;
        var s1Tau = req.tau;
        for (var st = 0u; st < tapCount; st++) {
          let isFirst = st == 0u;
          let dTap = stepH * select(5.2, 1.8, isFirst);
          let sTap = chEvalDensity(
            shell, req.surfD + lHDir * dTap, req.up, req.hAltM, req.hitDist, req.viewMu,
            true, false, false, req.jet, req.macroState, req.curlMid, false, vec2f(0.5, 0.0), false, -99.0
          );
          let slopeK = select(0.30, 0.25, isFirst);
          let loK = select(-2.3, -2.1, isFirst);
          let hiK = select(1.3, 1.1, isFirst);
          let wTap = smoothstep(sigmaM * loK, sigmaM * hiK, (sTap.muOff - req.muOff) * domeM - dTap * sinElev * slopeK);
          let baseW = select(0.24, 0.36, isFirst);
          let mixW = select(0.38, 0.62, isFirst);
          upstreamTau += sTap.tau * (baseW + (1.0 - baseW) * wTap) * mixW;
          if (isFirst) {
            s1MuOff = sTap.muOff;
            s1Tau = sTap.tau;
          }
        }
        let colTau = mix(req.tau * req.aboveFrac, upstreamTau * (0.25 + 0.75 * req.aboveFrac), 0.58);
        tauSun = mix(tauSun, colTau * airMassL * shadowW, shadowFootFade);
        reliefSlope = clamp((req.muOff - s1MuOff) * 1.35 + (req.tau - s1Tau) * 1.05, -0.75, 0.85) * shadowFootFade;
      }

      // Single-tap directional micro-relief slope along sun direction:
      // Ultra/Ref runs on both CM and CH up to 88m footprint; High focuses on close billowy CM (< 56m)
      // so thin CH veils stay ultra-lean while keeping full 2048^2 + chDetail3D filament crispness.
      let detUser = clamp(shell.morph.y, 0.0, 1.0);
      let footC = (req.hitDist * chShellPitch()) / max(0.08, req.viewMu);
      let microFootHi = select(56.0, 88.0, isUltraOrRef);
      let microAllowed = !isLowTier && !camAbove && (isUltraOrRef || !isIce);
      let microLitW = select(
        (1.0 - smoothstep(22.0, microFootHi, footC)) * detUser * shadowFootFade,
        0.0,
        !microAllowed
      );
      if (microLitW > 0.01 && req.tau > select(0.038, 0.018, isUltraOrRef) && lhLen > 1e-4) {
        let lHDirM = lHoriz / lhLen;
        let dMicro = clamp(footC * 9.5, 55.0, 280.0);
        let lE = dot(lHDirM, lc.localEast.xyz);
        let lS = -dot(lHDirM, lc.localNorth.xyz);
        let uvSunOff = vec2f(lE, lS) * (dMicro * shell.scale.x);
        let hSun = req.hAltM + dMicro * clamp(muL, 0.08, 0.85) * 0.55;
        let detSun = chDetail3D(req.uvFlow + uvSunOff, shell.scale.x, hSun, max(footC, 28.0), req.curlMid, isIce, false, req.viewMu).x;
        let microSlope = clamp((req.det - detSun) * 2.40, -0.80, 0.90) * microLitW;
        reliefSlope = clamp(reliefSlope + microSlope * 0.85, -0.95, 1.08);
        let microOcc = max(0.0, detSun - 0.34) * microLitW * req.tau * select(0.50, 0.28, isIce);
        tauSun += microOcc * airMassL * max(0.35, shadowW);
      }

      let p0Raw = mix(mzHenyeyGreensteinPhase(g1, cosT), mzHenyeyGreensteinPhase(g2, cosT), pBlend);
      let p1Raw = mix(mzHenyeyGreensteinPhase(g1 * msEcc, cosT), mzHenyeyGreensteinPhase(g2 * msEcc, cosT), pBlend);
      let lowSunSoft = smoothstep(-0.04, 0.18, muL);
      let grazingIso = smoothstep(0.03, 0.24, req.viewMu);
      // Soft-shoulder phase knee preserves vivid near-sun silver/gold lining without burning `04_cloud_top`
      // (`cirrostratusFibratus` at 2400 m above low clouds) or `17_ridge` into a flat R=255 fireball.
      let highCamCalm = mix(1.0, 0.36, smoothstep(1400.0, 2350.0, lc.camForward.w));
      let lowSunGlareCalm = mix(0.46, 1.0, smoothstep(0.04, 0.22, muL));
      let pKnee = select(
        mix(2.60, 2.20, lowSunSoft) * mix(0.62, 1.0, grazingIso) * highCamCalm * lowSunGlareCalm,
        mix(0.34, 0.68, lowSunSoft),
        camAbove
      );
      let p0 = (p0Raw * pKnee) / (p0Raw + pKnee);
      let p1 = (p1Raw * pKnee * 0.85) / (p1Raw + pKnee * 0.85);
      let p2 = MZ_INV_4PI;

      var halo = 0.0;
      if (shell.veilCtrl.w > 0.001 && !camAbove) {
        let haloD = (cosT - 0.92718) / 0.024;
        halo = exp(-haloD * haloD) * shell.veilCtrl.w * exp(-req.tau * 1.4) * grazingIso;
      }

      let o0 = exp(-tauSun) * (p0 + halo);
      let o1 = exp(-tauSun * msOcc) * p1 * msContrib;
      let o2 = exp(-tauSun * (msOcc * msOcc)) * p2 * (msContrib * msContrib * 0.62);
      let sideLift = select(
        mix(0.76, 1.24, smoothstep(-0.62, 0.65, reliefSlope * mix(0.35, 1.45, powderVal))),
        mix(0.58, 1.06, smoothstep(-0.62, 0.65, reliefSlope * mix(0.55, 1.45, powderVal))),
        camAbove
      );

      let dayMix = smoothstep(0.06, 0.28, muL);
      let tauRamp = smoothstep(0.04, max(0.08, shell.sunDusk.w), req.tau);
      let rawRelief = mix(shell.sunGain.z, shell.sunGain.w, tauRamp * select(0.35 + 0.65 * req.aboveFrac, 1.0, isIce));
      let belowTone = select(mix(1.0, rawRelief, mix(0.30, 1.0, powderVal)), rawRelief, isIce);
      let hasMidBillow = !isIce && abs(shell.sunGain.z - shell.sunGain.w) > 0.01;
      let aboveTone = select(belowTone, mix(0.76, 1.02, smoothstep(-0.4, 0.6, reliefSlope)), hasMidBillow);
      let backlitAureoleContrast = mix(
        1.0,
        mix(1.14, 0.56, smoothstep(0.08, 1.25, req.tau)),
        smoothstep(0.86, 0.994, cosT) * (1.0 - smoothstep(0.06, 0.24, muL))
      );
      let toneFactor = select(belowTone, aboveTone, camAbove) * backlitAureoleContrast;

      let veilGrazingDamp = mix(shell.veilCtrl.z, 1.0, smoothstep(0.04, 0.30, req.viewMu));
      var baseGain = mix(shell.sunGain.x, shell.sunGain.y, dayMix) * select(veilGrazingDamp, 1.0, camAbove);
      if (camAbove) {
        baseGain *= select(mix(0.42, 0.58, dayMix), mix(0.38, 0.48, dayMix), isIce);
      }
      // Harmonize mid/high cloud illumination with the ground-level twilight/dawn Rayleigh-ozone palette
      // below +2 deg sun so distant mid/high patches peeking through low-cloud gaps never flash cold
      // blue-white against a warm amber-gold dawn/twilight sky (`12_twilight` / `20_sunrise` floating bar).
      let camSunMu = dot(lc.localUp.xyz, lDir);
      let twiLowZone = 1.0 - smoothstep(-0.022, 0.036, camSunMu);
      let twiBelowW = smoothstep(0.006, -0.020, camSunMu);
      let antiSolarDawnW = twiLowZone * smoothstep(-0.05, -0.65, cosT);
      let twiFarCalm = mix(
        1.0,
        1.0 - 0.90 * smoothstep(12000.0, 46000.0, req.hitDist),
        max(twiBelowW, antiSolarDawnW * 0.92)
      );
      let twiGlobalDamp = mix(1.0, mix(0.16, 0.62, smoothstep(-0.045, 0.018, camSunMu)), twiLowZone);
      let twilightScale = chSolarTwilight(hKm, muL) * twiFarCalm * twiGlobalDamp;
      let duskRamp = 1.0 - smoothstep(-0.04, 0.16, muL);
      let duskChroma = clamp(duskRamp * shell.lightGain.w * (0.28 + (1.0 - exp(-tauSun * 0.45)) * 0.14), 0.0, 0.44);
      let warmGold = vec3f(lightT.r * 1.12, lightT.g * 0.94, lightT.b * 0.80);
      let effLightT = mix(lightT, warmGold, duskChroma * (1.0 - dayMix));
      // Blend antisolar +1 deg dawn mid/high shells toward soft Belt-of-Venus lavender-rose instead of brick red (`25_dawn` y=695..790).
      let dawnForwardTint = mix(vec3f(1.16, 0.76, 0.48), vec3f(0.86, 0.76, 0.92), smoothstep(-0.05, -0.65, cosT));
      let warmDawnHarmony = mix(dawnForwardTint, vec3f(0.62, 0.72, 1.05), twiBelowW);
      let styleSunTint = mix(mix(shell.sunDusk.xyz, warmDawnHarmony, twiLowZone * 0.85), shell.sunDay.xyz, dayMix);
      let directScatter = albedo * (o0 * sideLift + o1 * mix(0.85, 1.08, sideLift) + o2) * toneFactor;
      let exposureScale = mix(0.46, 0.38, dayMix);
      var shellDirect = effLightT * sunCol * styleSunTint * directScatter * (baseGain * exposureScale * twilightScale * aboveTrans);
      // Hue-preserving forward-glare soft shoulder keeps stratospheric/upper-tropospheric `cirrostratusFibratus`
      // (`04_cloud_top` at EV100=12.5, `17_ridge`, `20_sunrise`) from clipping R=255 across the solar sky dome
      // while preserving 100% of fibrous `sideLift` / `microSlope` wave contrast!
      let chGlareEnv = smoothstep(0.36, 0.96, cosT) * (1.0 - smoothstep(0.04, 0.30, muL))
                     * mix(0.48, 1.0, smoothstep(1100.0, 2350.0, lc.camForward.w));
      let chGlareKnee = chGlareEnv * 0.00008;
      shellDirect /= (1.0 + max(max(shellDirect.r, shellDirect.g), shellDirect.b) * chGlareKnee);
      radDirect += shellDirect;
    }

    let skyIrrRaw = lcSampleSkyIrradiance(hKm, muL);
    let upperOver = clamp((1.0 - aboveTrans) / 0.70, 0.0, 1.0);
    let skyIrr = mix(skyIrrRaw, vec3f(mzLuma(skyIrrRaw)), upperOver * 0.50) * (1.0 + upperOver * 0.20);
    let daySkyMix = smoothstep(0.06, 0.28, muL);
    let camSunMuAmb = dot(lc.localUp.xyz, lDir);
    let twiAmbLow = 1.0 - smoothstep(-0.022, 0.036, camSunMuAmb);
    let twiAmbBelow = smoothstep(0.008, -0.022, camSunMuAmb);
    let skyTintRaw = mix(shell.skyDusk.xyz, shell.skyDay.xyz, daySkyMix);
    // Warm amber sky harmony at +0.5..+2 deg sunrise (`20_sunrise`), transitioning to authentic
    // cool Blue Hour ozone cobalt below 0 deg (`12_civil_twilight`) so upper mid/high clouds never turn brown.
    let twiTargetTint = mix(vec3f(1.06, 0.74, 0.56), vec3f(0.42, 0.66, 1.24), twiAmbBelow);
    let skyTint = mix(skyTintRaw, twiTargetTint, twiAmbLow * 0.85);
    let selfOcc = exp(-req.tau * req.aboveFrac * shell.sunDay.w);
    let skyVis = select(mix(shell.skyDusk.w, 1.0, selfOcc), mix(0.66, 0.90, selfOcc), camAbove);
    let skyTwScale = mix(0.32, 1.0, smoothstep(-0.04, 0.14, muL))
                   * mix(1.0, 0.32, twiAmbLow)
                   * mix(1.0, 1.0 - 0.78 * smoothstep(12000.0, 48000.0, req.hitDist), twiAmbBelow);
    radAmbient += skyIrr * sunCol * skyTint * MZ_INV_PI * skyVis * shell.moonCtrl.w * skyGain * skyTwScale * 0.46;
    if (gndGain > 0.01) {
      let lowerAlbedo = chLowerAlbedo(req.hAltM);
      let gndEst = lightT * max(0.0, muL) * aboveTrans * 0.62 + skyIrr * 0.68;
      let bounceVis = select(shell.skyDay.w, 0.22, camAbove);
      radAmbient += lowerAlbedo * gndEst * sunCol * (MZ_INV_PI * 0.14 * bounceVis * gndGain * skyTwScale);
    }
  }

  if (lc.moonDirLux.w > 0.0) {
    let mDir = lc.moonDirLux.xyz;
    let muM = dot(req.up, mDir);
    let cosM = dot(dir, mDir);
    let mT = lcSampleTransmittance(hKm, muM);
    let moonCol = lc.moonColor.rgb * lc.moonDirLux.w;
    let aboveMoonT = select(aboveTrans, 1.0, lc.sunDirLux.w > 0.0);
    if (any(mT > vec3f(1e-6))) {
      let rawPhaseM = mix(mzHenyeyGreensteinPhase(g1, cosM), mzHenyeyGreensteinPhase(g2, cosM), pBlend);
      let phaseM = (rawPhaseM * 2.20) / (rawPhaseM + 2.20);
      var moonHalo = 0.0;
      if (shell.veilCtrl.w > 0.001 && !camAbove) {
        let aureole = exp(-max(0.0, 1.0 - cosM) * 42.0) * 0.36;
        let ringD = (cosM - 0.92718) / 0.026;
        let ring22 = exp(-ringD * ringD) * shell.veilCtrl.w * 1.45;
        moonHalo = (aureole + ring22) * exp(-req.tau * 1.3) * smoothstep(0.03, 0.24, req.viewMu);
      }
      let mTau = req.tau * req.aboveFrac / sqrt(muM * muM + 0.03);
      let moonGain = shell.moonCtrl.x * select(1.0, 0.65, camAbove);
      let msM = albedo * (exp(-mTau * 0.80) * (phaseM + moonHalo) + exp(-mTau * 0.28) * MZ_INV_4PI * 0.82 * msGain) * moonGain;
      radDirect += mT * moonCol * vec3f(0.86, 0.95, 1.16) * msM * (0.40 * aboveMoonT);
    }
    let mSky = lcSampleSkyIrradiance(hKm, muM);
    radAmbient += mSky * moonCol * vec3f(0.76, 0.90, 1.24) * MZ_INV_PI * shell.moonCtrl.y * skyGain * 0.40;
  }
  return ChShadeResult(max(vec3f(0.0), radDirect), max(vec3f(0.0), radAmbient));
}

fn chShadeBacklitWave(
  shell: CloudShellDesc,
  up: vec3f,
  dir: vec3f,
  hAltM: f32,
  tauSlant: f32,
  hitDist: f32,
  viewMu: f32,
  aboveTrans: f32
) -> vec3f {
  let hKm = max(0.0, hAltM * 0.001);
  let skyGain = clamp(shell.lightGain.y, 0.2, 2.5);
  let gndGain = clamp(shell.lightGain.z, 0.0, 2.5);
  let powderVal = clamp(shell.morph.w, 0.0, 1.0);
  let g1 = shell.phaseFn.x;
  let g2 = shell.phaseFn.y;
  let pBlend = shell.phaseFn.z;
  let msEcc = shell.ms.z;
  let albedo = shell.ms.w;
  let tRib = exp(-tauSlant);

  var slitL = vec3f(0.0);
  var ribL = vec3f(0.0);
  if (lc.sunDirLux.w > 0.0) {
    let lDir = lc.sunDirLux.xyz;
    let muL = dot(up, lDir);
    let cosT = dot(dir, lDir);
    let lightT = lcSampleTransmittance(hKm, muL);
    let sunCol = lc.sunColor.rgb * lc.sunDirLux.w;
    let dayMix = smoothstep(0.06, 0.28, muL);
    if (any(lightT > vec3f(1e-6))) {
      let lowSunSoft = smoothstep(-0.04, 0.18, muL);
      let pKnee = mix(3.40, 2.20, lowSunSoft);
      let p0Raw = mix(mzHenyeyGreensteinPhase(g1, cosT), mzHenyeyGreensteinPhase(g2, cosT), pBlend);
      let p1Raw = mix(mzHenyeyGreensteinPhase(g1 * msEcc, cosT), mzHenyeyGreensteinPhase(g2 * msEcc, cosT), pBlend);
      let p0 = (p0Raw * pKnee) / (p0Raw + pKnee);
      let p1 = (p1Raw * pKnee * 0.85) / (p1Raw + pKnee * 0.85);
      let twilightScale = chSolarTwilight(hKm, muL);
      let duskChroma = clamp((1.0 - smoothstep(-0.04, 0.16, muL)) * 0.36, 0.0, 0.40);
      let warmGold = vec3f(lightT.r * 1.18, lightT.g * 0.92, lightT.b * 0.74);
      let effLightT = mix(lightT, warmGold, duskChroma * (1.0 - dayMix));
      let slitPhase = MZ_INV_4PI * 0.52 + p0 * 0.28 + p1 * 0.20;
      let slitTint = mix(vec3f(1.16, 0.86, 0.66), vec3f(0.96, 0.99, 1.04), dayMix);
      let waveGain = mix(7.20, 4.30, dayMix) * twilightScale * aboveTrans;
      slitL += effLightT * sunCol * slitTint * slitPhase * waveGain;
      let ribPhase = MZ_INV_4PI * 0.40 + p0 * 0.26 + p1 * 0.34;
      let ribTint = mix(vec3f(0.52, 0.58, 0.86), vec3f(0.62, 0.78, 1.12), dayMix);
      let ribRatio = mix(0.10, 0.018, powderVal);
      ribL += effLightT * sunCol * ribTint * (albedo * ribPhase) * (waveGain * ribRatio);
    }
    let skyIrr = lcSampleSkyIrradiance(hKm, muL);
    let skyTwScale = mix(0.45, 1.0, smoothstep(-0.04, 0.14, muL));
    let slitSkyTint = mix(vec3f(1.06, 0.90, 0.78), vec3f(0.94, 0.98, 1.04), dayMix);
    slitL += skyIrr * sunCol * slitSkyTint * MZ_INV_PI * (0.30 * skyGain * skyTwScale);
    ribL += skyIrr * sunCol * vec3f(0.56, 0.70, 1.12) * MZ_INV_PI * (0.048 * skyGain * skyTwScale);
    if (gndGain > 0.01) {
      let lowerAlbedo = chLowerAlbedo(hAltM);
      let gndEst = lightT * max(0.0, muL) * aboveTrans * 0.62 + skyIrr * 0.68;
      ribL += lowerAlbedo * gndEst * sunCol * (MZ_INV_PI * 0.028 * gndGain * skyTwScale);
    }
  }
  if (lc.moonDirLux.w > 0.0) {
    let mDir = lc.moonDirLux.xyz;
    let muM = dot(up, mDir);
    let cosM = dot(dir, mDir);
    let mT = lcSampleTransmittance(hKm, muM);
    let moonCol = lc.moonColor.rgb * lc.moonDirLux.w;
    let aboveMoonT = select(aboveTrans, 1.0, lc.sunDirLux.w > 0.0);
    if (any(mT > vec3f(1e-6))) {
      let rawPhaseM = mix(mzHenyeyGreensteinPhase(g1, cosM), mzHenyeyGreensteinPhase(g2, cosM), pBlend);
      let phaseM = (rawPhaseM * 2.0) / (rawPhaseM + 2.0);
      let mBase = mT * moonCol * vec3f(0.86, 0.95, 1.16) * (MZ_INV_4PI * 0.45 + phaseM * 0.55) * 2.35 * aboveMoonT;
      slitL += mBase;
      ribL += mBase * vec3f(0.18, 0.25, 0.42);
    }
    let mSky = lcSampleSkyIrradiance(hKm, muM);
    slitL += mSky * moonCol * vec3f(0.82, 0.92, 1.14) * MZ_INV_PI * 0.24 * skyGain;
    ribL += mSky * moonCol * vec3f(0.56, 0.72, 1.14) * MZ_INV_PI * 0.08 * skyGain;
  }
  let directWaveL = mix(ribL, slitL, tRib);
  let grazingSubPx = smoothstep(26000.0, 72000.0, hitDist) * (1.0 - smoothstep(0.06, 0.22, viewMu));
  let horizonMist = max(smoothstep(38000.0, 98000.0, hitDist) * 0.36, grazingSubPx * 0.38);
  return max(vec3f(0.0), mix(directWaveL, mix(ribL, slitL, 0.64), horizonMist));
}

fn chMarchVolumeSegment(
  shell: CloudShellDesc,
  dir: vec3f,
  segEnter: f32,
  segExit: f32,
  fadeEnd: f32,
  isLowTier: bool,
  isUltraOrRef: bool
) -> ChShadeRequest {
  var emptyReq: ChShadeRequest;
  emptyReq.valid = false;
  let shellH = shell.geom.x;
  let halfThick = chBandHalfThickM(shell);
  let h0 = lc.camForward.w;
  let isIce = chHasFlag(shell, CH_FLAG_ICE_PHASE);
  let kernel = i32(shell.geom.w + 0.5);
  let isWaveKernel = kernel == CH_KERNEL_BACKLIT_WAVE;
  let tEnter = max(0.0, segEnter);
  let maxSpan = select(select(36000.0, 24000.0, isWaveKernel), 46000.0, isIce);
  let tExit = min(min(segExit, fadeEnd), tEnter + maxSpan);
  let span = tExit - tEnter;
  if (span <= 1.0) {
    return emptyReq;
  }

  let tMid = 0.5 * (tEnter + tExit);
  let pMid = dir * tMid;
  let midDh = chHeightDelta(pMid);
  let midUp = chUnitUpAt(pMid);
  let midViewMu = abs(dot(midUp, dir));
  let midPoleW = chPolarBlend(midUp);
  let midSurfD = chSurfaceDelta(pMid, midDh);
  let mUvMid = chEffectiveMacroUv(midSurfD, shell, midPoleW);
  let cov = shell.geom.y;
  let highOrbView = h0 > 22000.0;

  // Dual-point macro patch split runs on Ultra/Ref; High/Med/Low use single midpoint patch evaluation
  // (macro periods are >= 185 km, saving ~45% of 9-cell ISSR patch loops with zero visible change).
  let splitFrac = select(
    0.0,
    smoothstep(14000.0, 28000.0, span) * 0.28,
    isUltraOrRef && !highOrbView && kernel != CH_KERNEL_FEATHERED_PLUMES && cov > 0.002
  );
  var macroA: vec4f;
  var macroB: vec4f;
  if (splitFrac > 0.005) {
    let tA = tMid - splitFrac * span;
    let pA = dir * tA;
    let upA = chUnitUpAt(pA);
    let surfA = chSurfaceDelta(pA, chHeightDelta(pA));
    let mUvA = chEffectiveMacroUv(surfA, shell, chPolarBlend(upA));
    macroA = chEvalMacroState(shell, mUvA, cov);
    if (macroA.x < 0.92) {
      let tB = tMid + splitFrac * span;
      let pB = dir * tB;
      let upB = chUnitUpAt(pB);
      let surfB = chSurfaceDelta(pB, chHeightDelta(pB));
      let mUvB = chEffectiveMacroUv(surfB, shell, chPolarBlend(upB));
      let macroBRaw = chEvalMacroState(shell, mUvB, cov);
      macroB = mix(macroBRaw, macroA, smoothstep(0.76, 0.92, macroA.x));
    } else {
      macroB = macroA;
    }
  } else {
    macroA = chEvalMacroState(shell, mUvMid, cov);
    macroB = macroA;
  }
  // Smooth foreshortened low-elevation (< 15 deg) macro patch contrast into a continuous horizon cloud veil
  // so 50..110 km shells never squash into 2-px horizontal zebra stripes (`11_noon`, `26_near`, `28_sunny`, `25_dawn`).
  let grazeMacroCalm = (1.0 - smoothstep(0.065, 0.26, midViewMu)) * (1.0 - 0.70 * smoothstep(2200.0, 9000.0, h0));
  if (grazeMacroCalm > 0.005) {
    let veilMean = cov * 0.42;
    macroA.x = select(0.0, mix(macroA.x, veilMean, grazeMacroCalm * 0.84), macroA.x > 0.002);
    macroB.x = select(0.0, mix(macroB.x, veilMean, grazeMacroCalm * 0.84), macroB.x > 0.002);
  }
  let maxMacroEnv = max(macroA.x, macroB.x);
  if (maxMacroEnv <= 0.002) {
    return emptyReq;
  }

  var synWeights = macroA.yzw;
  if (kernel == CH_KERNEL_SYNOPTIC_MIXED) {
    let wA = select(0.0, macroA.x, macroA.x > 0.002);
    let wB = select(0.0, macroB.x, macroB.x > 0.002);
    let wTot = wA + wB;
    if (wTot > 1e-4) {
      synWeights = (macroA.yzw * wA + macroB.yzw * wB) / wTot;
    } else {
      synWeights = vec3f(0.45, 0.35, 0.20);
    }
  }
  let macroRep = vec4f(maxMacroEnv, synWeights.x, synWeights.y, synWeights.z);
  let jetMid = chEvalJet(shell, mUvMid);

  let shellPxStride = ch.earthGeo.z;
  let lateralW = 1.0 - smoothstep(0.14, 0.48, midViewMu);
  let inBandW = 1.0 - smoothstep(1000.0, 2600.0, abs(h0 - shellH));
  let nearInBandW = inBandW * (1.0 - smoothstep(5000.0, 18000.0, tMid));
  let inBandMuFloor = mix(select(0.032, 0.025, isWaveKernel), 0.22, nearInBandW);
  let insideBand = abs(h0 - shellH) <= halfThick + 180.0;

  // Mass-conserving analytical CDF integration:
  // - Outside the band on High/Med/Low, thin ice clouds (CH) and top-down aerial CM views well
  //   above the shell use 1 exact analytical CDF step (`Cdf(1) - Cdf(0) == 1.0`, zero mass loss).
  // - Ultra uses lean 3/2 outside-band and 4/3 inside-band steps to stay crisp and TDR-safe at 720p.
  let farAboveShell = h0 > shellH + halfThick + 1200.0;
  let ultraSteps = select(select(3u, 2u, isIce), select(4u, 3u, isIce), insideBand);
  let highSteps = select(select(select(2u, 1u, farAboveShell), 1u, isIce), select(4u, 3u, isIce), insideBand);
  let lowSteps = select(select(select(2u, 1u, farAboveShell), 1u, isIce), select(3u, 2u, isIce), !highOrbView && insideBand);
  let stepCount = select(
    select(highSteps, ultraSteps, isUltraOrRef),
    lowSteps,
    isLowTier || highOrbView
  );

  let chordPow = select(1.0, mix(1.0, 1.38, smoothstep(5000.0, 26000.0, span) * lateralW), !highOrbView);
  let smoothStepEst = span / f32(stepCount);
  let allowMicroStep = !highOrbView && !isLowTier;
  let dupFamilyAmp = select(
    select(0.88, 0.56, isWaveKernel),
    select(0.72, 0.58, kernel == CH_KERNEL_FEATHERED_PLUMES),
    isIce
  );

  let jetEast = lc.localEast.xyz * jetMid.z - lc.localNorth.xyz * jetMid.w;
  let jetOrtho = lc.localEast.xyz * jetMid.w + lc.localNorth.xyz * jetMid.z;
  let effPeriod = 1.0 / max(1e-6, shell.scale.x);
  let dupShiftM = effPeriod * select(0.29, 0.34, isIce);
  let dupShiftVec = jetOrtho * dupShiftM + jetEast * (dupShiftM * 0.42);
  let fallShearPerM = select(0.24, 1.42, isIce);

  let uvMid = chMercUv(midSurfD, shell) + jetMid.xy;
  let uvMidP = chPolarUv(midSurfD, shell) + jetMid.xy;
  let uvDetailMid = select(uvMid, uvMidP, midPoleW > 0.5);
  let footMid = (tMid * chShellPitch() * select(1.0, 1.35, isWaveKernel) * shellPxStride) / max(select(0.08, 0.045, isWaveKernel), midViewMu);
  let detUserMid = clamp(shell.morph.y, 0.0, 1.0);
  let detDistFade = 1.0 - smoothstep(105.0, 195.0, footMid);
  var farNoise = 0.50;
  if (maxMacroEnv < 0.995 || detDistFade < 0.999) {
    farNoise = chFarEdgeNoise(mUvMid);
  }
  let needCurl = !isLowTier && !highOrbView && detDistFade > 0.005 && (detUserMid > 0.01 || maxMacroEnv < 0.995);
  var curlMid = vec4f(0.0, 0.0, 0.0, farNoise);
  if (needCurl) {
    curlMid = chSampleCurlMid(uvDetailMid, shell.scale.x, shellH);
  }
  var detMid = vec2f(farNoise, 0.0);
  let allowDetailMid = isUltraOrRef || (footMid < 92.0 && !farAboveShell && !(isIce && h0 > shellH + halfThick));
  if (needCurl) {
    if (detUserMid > 0.01) {
      if (allowDetailMid) {
        let d3 = chDetail3D(uvDetailMid, shell.scale.x, shellH, footMid, curlMid, isIce, isUltraOrRef, midViewMu);
        detMid = vec2f(mix(farNoise, d3.x, detDistFade), d3.y * detDistFade);
      } else {
        detMid = vec2f(mix(farNoise, curlMid.w, detDistFade), 0.0);
      }
    } else if (maxMacroEnv < 0.995) {
      detMid = vec2f(mix(farNoise, curlMid.w, detDistFade), 0.50 * detDistFade);
    }
  }

  var reliefMid = -99.0;
  let rot45 = chHasFlag(shell, CH_FLAG_ROT45);
  let useSilk = kernel == CH_KERNEL_ICE_VEIL && shell.macroCtrl.y > 0.01;
  if (kernel == CH_KERNEL_SYNOPTIC_MIXED || useSilk) {
    let texDimsM = f32(textureDimensions(chShellAtlasArray, 0).x);
    let lodM = chComputeLod(tMid, chEffectiveInvPeriod(shell, midPoleW), max(midViewMu, inBandMuFloor), texDimsM, select(1.00, 1.18, isWaveKernel) * shellPxStride);
    let loTex = chSampleTex(shell.scale.w, chMaybeRot45(uvMid, rot45), chMaybeRot45(uvMidP, rot45), midPoleW, clamp(lodM + 2.1, 2.0, 7.2));
    if (kernel == CH_KERNEL_SYNOPTIC_MIXED) {
      let loMix = loTex.r * synWeights.x + loTex.g * synWeights.y * 1.15 + loTex.b * synWeights.z * 0.65;
      reliefMid = clamp(loMix * 1.60 - 0.44, -1.0, 1.0);
    } else {
      let aLo = clamp((chPickChannel(loTex, shell.vertical.w) - shell.macroCtrl.y) * 1.25, 0.0, 1.0);
      reliefMid = clamp(aLo * 1.55 - 0.55, -1.0, 1.0);
    }
  }

  let longChordT = smoothstep(3200.0, 18000.0, span);
  let horizExtScale = mix(
    1.0,
    select(select(0.28, 0.16, isWaveKernel), 0.22, isIce),
    lateralW * longChordT
  );
  let extBase = select(1.0, shell.veilCtrl.y, isIce) * horizExtScale;
  // Camera-altitude-only C1 fade for secondary duplicatus sub-layer (zero view-angle circular arc seam!).
  let subFade = 1.0 - smoothstep(halfThick + 120.0, halfThick + 900.0, abs(h0 - shellH));
  let allowSubLayer = !highOrbView && !isLowTier && (subFade > 0.005);
  let invSteps = 1.0 / f32(stepCount);

  var trans = 1.0;
  var wDist = 0.0;
  var wAbove = 0.0;
  var wTau = 0.0;
  var wRel = 0.0;
  var wMacro = 0.0;
  var wDet = 0.0;
  var wLitDir = 0.0;
  var wLitAmb = 0.0;
  var wSum = 0.0;
  var colTauAcc = 0.0;
  var hStepPrev = h0 + chHeightDelta(dir * tEnter);
  var tPrev = tEnter;
  let nonLinearChord = abs(chordPow - 1.0) > 1e-4;

  for (var i = 0u; i < stepCount; i++) {
    let t0 = tPrev;
    let u1 = f32(i + 1u) * invSteps;
    let t1 = tEnter + span * select(u1, pow(max(1e-6, u1), chordPow), nonLinearChord);
    tPrev = t1;
    let dt = max(1.0, t1 - t0);
    let t = t0 + 0.5 * dt;
    let p = dir * t;
    let dh = chHeightDelta(p);
    let h = h0 + dh;
    let hStep0 = hStepPrev;
    let hStep1 = h0 + chHeightDelta(dir * t1);
    hStepPrev = hStep1;
    let hLo = min(hStep0, hStep1);
    let hHi = max(hStep0, hStep1);
    let dhSpan = hHi - hLo;
    let up = chUnitUpAt(p);
    let viewMu = abs(dot(up, dir));
    let surfBase = chSurfaceDelta(p, dh);
    let poleW = chPolarBlend(up);
    let mUvStep = chEffectiveMacroUv(surfBase, shell, poleW);
    let effLodDist = max(t, smoothStepEst * 1.45);
    let effLodMu = max(viewMu, inBandMuFloor);

    var macroStep = vec4f(macroA.x, synWeights.x, synWeights.y, synWeights.z);
    if (splitFrac > 0.005) {
      let uChord = clamp((t - tEnter) / span, 0.0, 1.0);
      let mixT = clamp((uChord - (0.5 - splitFrac)) / max(0.01, 2.0 * splitFrac), 0.0, 1.0);
      let envInterp = mix(macroA.x, macroB.x, mixT);
      if (envInterp <= 0.002) {
        continue;
      }
      macroStep.x = envInterp;
    }

    let farUndulKeep = 1.0 - smoothstep(24000.0, 68000.0, t);
    let wA = sin(mUvStep.x * 12.5663706 + mUvStep.y * 6.2831853 + 0.7);
    let wB = cos(mUvStep.x * 6.2831853 - mUvStep.y * 18.8495559 + 2.1);
    let bankAltOff = (wA * 0.60 + wB * 0.40) * select(select(160.0, 95.0, isWaveKernel), 195.0, isIce) * farUndulKeep;
    var dupPresence = 0.0;
    if (allowSubLayer) {
      let dupSig = 0.5 + 0.5 * sin(mUvStep.x * 25.1327412 + mUvStep.y * 18.8495559 - 1.35);
      let dupRaw = mix(0.45, smoothstep(0.16, 0.78, dupSig), farUndulKeep) * dupFamilyAmp * subFade;
      dupPresence = dupRaw * smoothstep(0.002, 0.14, dupRaw);
    }

    let hMain0 = shellH + select(select(-250.0, -120.0, isWaveKernel), 300.0, isIce) + bankAltOff;
    let hSub0 = shellH + select(select(340.0, 225.0, isWaveKernel), -460.0, isIce) - bankAltOff * 0.42;

    let nearMain = select(
      (hHi > hMain0 - 240.0) && (hLo < hMain0 + 510.0),
      (hHi > hMain0 - 680.0) && (hLo < hMain0 + 340.0),
      isIce
    );
    let nearSub = dupPresence > 0.0005 && (hHi > hSub0 - select(select(190.0, 140.0, isWaveKernel), 240.0, isIce)) && (hLo < hSub0 + select(select(295.0, 190.0, isWaveKernel), 260.0, isIce));
    if (!nearMain && !nearSub) {
      continue;
    }

    var stepTau = 0.0;
    var stepRel = 0.0;
    var stepDet = 0.5;
    var stepMacro = macroStep.x;
    var stepLocalZ = 0.5;
    var stepSampleTau = 0.0;

    if (nearMain) {
      let fallM = max(0.0, hMain0 - h);
      let surfMain = surfBase + jetEast * (fallM * fallShearPerM);
      let samp = chEvalDensity(
        shell, surfMain, up, h, effLodDist, effLodMu, isLowTier, isUltraOrRef, allowMicroStep,
        jetMid, macroStep, curlMid, needCurl, detMid, true, reliefMid
      );
      var tauEff = samp.tau;
      if (isWaveKernel) {
        if (macroStep.x < 0.995) {
          tauEff = chApplyPatchEnvelope3D(tauEff, macroStep.x, shell.optics.x * shell.optics.w * 0.65, samp.det);
        }
        tauEff = mix(tauEff, min(tauEff, 1.15), lateralW * longChordT);
      }
      if (tauEff > 0.0004) {
        let thickFill = smoothstep(0.02, 0.54, tauEff);
        var prof = 0.0;
        var localZ = 0.5;
        if (isIce) {
          let botHalf = mix(220.0, 560.0, thickFill);
          let topHalf = mix(105.0, 235.0, thickFill);
          let spanZ = max(100.0, botHalf + topHalf);
          let hBot = hMain0 + samp.muOff * 85.0 - botHalf;
          let duRaw = dhSpan / spanZ;
          if (duRaw > 1e-4) {
            let uLo = clamp((hLo - hBot) / spanZ, 0.0, 1.0);
            let uHi = clamp((hHi - hBot) / spanZ, 0.0, 1.0);
            if (uHi > uLo) {
              prof = (chCdfIce(uHi) - chCdfIce(uLo)) / dhSpan;
              localZ = 0.5 * (uLo + uHi);
            }
          } else {
            let uMid = (h - hBot) / spanZ;
            if (uMid > 0.0 && uMid < 1.0) {
              prof = chPdfIce(uMid) / spanZ;
              localZ = uMid;
            }
          }
        } else {
          let botHalf = mix(select(72.0, 48.0, isWaveKernel), select(145.0, 92.0, isWaveKernel), thickFill);
          let domeAmp = 0.86 + 0.30 * max(0.0, samp.muOff);
          let topHalf = mix(select(110.0, 68.0, isWaveKernel), select(275.0, 150.0, isWaveKernel), thickFill) * domeAmp;
          let spanZ = max(90.0, botHalf + topHalf);
          let hBot = hMain0 + samp.muOff * 60.0 - botHalf;
          let duRaw = dhSpan / spanZ;
          var avgPdf = 0.0;
          if (duRaw > 1e-4) {
            let uLo = clamp((hLo - hBot) / spanZ, 0.0, 1.0);
            let uHi = clamp((hHi - hBot) / spanZ, 0.0, 1.0);
            if (uHi > uLo) {
              avgPdf = (chCdfMid(uHi) - chCdfMid(uLo)) / duRaw;
              localZ = 0.5 * (uLo + uHi);
            }
          } else {
            let uMid = (h - hBot) / spanZ;
            if (uMid > 0.0 && uMid < 1.0) {
              avgPdf = chPdfMid(uMid);
              localZ = uMid;
            }
          }
          if (avgPdf > 1e-6) {
            prof = avgPdf / spanZ;
          }
        }
        if (prof > 1e-7) {
          let mainShare = mix(1.0, 0.76, dupPresence);
          let tM = tauEff * mainShare * prof * dt * extBase;
          stepTau += tM;
          stepSampleTau += tauEff * mainShare;
          stepRel = samp.muOff;
          stepDet = samp.det;
          stepMacro = samp.macroEnv;
          stepLocalZ = localZ;
        }
      }
    }

    if (nearSub) {
      let fallSub = max(0.0, hSub0 - h);
      let surfSub = surfBase + dupShiftVec + jetEast * (fallSub * fallShearPerM * 0.65);
      let sampS = chEvalDensity(
        shell, surfSub, up, h, effLodDist, effLodMu, true, false, false,
        jetMid, macroStep, curlMid, false, vec2f(0.5, 0.0), false, -99.0
      );
      var tauSubEff = sampS.tau;
      if (isWaveKernel) {
        if (macroStep.x < 0.995) {
          tauSubEff = chApplyPatchEnvelope3D(tauSubEff, macroStep.x, shell.optics.x * shell.optics.w * 0.65, 0.5);
        }
        tauSubEff = mix(tauSubEff, min(tauSubEff, 0.95), lateralW * longChordT);
      }
      if (tauSubEff > 0.0005) {
        let thickSub = smoothstep(0.02, 0.50, tauSubEff);
        let botS = mix(select(55.0, 38.0, isWaveKernel), select(112.0, 72.0, isWaveKernel), thickSub) * select(1.0, 1.55, isIce);
        let topS = mix(select(85.0, 56.0, isWaveKernel), select(185.0, 112.0, isWaveKernel), thickSub) * select(1.0, 1.05, isIce);
        let spanS = max(80.0, botS + topS);
        let hBotS = hSub0 + sampS.muOff * 50.0 - botS;
        let duRawS = dhSpan / spanS;
        var avgPdfS = 0.0;
        var localZs = 0.5;
        if (duRawS > 1e-4) {
          let uLoS = clamp((hLo - hBotS) / spanS, 0.0, 1.0);
          let uHiS = clamp((hHi - hBotS) / spanS, 0.0, 1.0);
          if (uHiS > uLoS) {
            avgPdfS = (chCdfSub(uHiS) - chCdfSub(uLoS)) / duRawS;
            localZs = 0.5 * (uLoS + uHiS);
          }
        } else {
          let uMidS = (h - hBotS) / spanS;
          if (uMidS > 0.0 && uMidS < 1.0) {
            avgPdfS = chPdfSub(uMidS);
            localZs = uMidS;
          }
        }
        if (avgPdfS > 1e-6) {
          let profS = avgPdfS / spanS;
          let subShare = select(0.68, 0.52, isIce) * dupPresence;
          let tS = tauSubEff * subShare * profS * dt * extBase;
          if (tS > 1e-6) {
            let subZ = clamp(localZs + select(0.18, -0.14, isIce), 0.0, 1.0);
            let totalT = stepTau + tS;
            let sw = tS / max(1e-6, totalT);
            stepRel = mix(stepRel, sampS.muOff, sw);
            stepLocalZ = mix(stepLocalZ, subZ, sw);
            stepSampleTau += tauSubEff * subShare;
            stepTau = totalT;
          }
        }
      }
    }

    let nearFade = select(1.0, smoothstep(select(90.0, 260.0, isWaveKernel), select(720.0, 1450.0, isWaveKernel), t), insideBand);
    let chordEndFade = 1.0 - smoothstep(maxSpan * 0.68, maxSpan, t - tEnter);
    let bandEdgeFade = mix(1.0, 1.0 - smoothstep(halfThick * 0.74, halfThick, abs(h - shellH)), lateralW);
    stepTau *= nearFade * chordEndFade * bandEdgeFade;
    if (stepTau <= 0.0003) {
      continue;
    }

    let stepT = exp(-stepTau);
    let wt = trans * (1.0 - stepT);
    let relBandH = clamp((h - (shellH - halfThick)) / max(200.0, 2.0 * halfThick), 0.0, 1.0);
    let litHeight = mix(stepLocalZ, relBandH, 0.30);
    let crownLit = clamp(litHeight + stepRel * 0.16, 0.0, 1.0);
    let selfAtten = exp(-colTauAcc * select(0.58, 0.22, isIce));
    let dirScaleStep = mix(select(0.32, 0.72, isIce), select(1.28, 1.14, isIce), smoothstep(0.06, 0.86, crownLit))
                     * mix(select(0.62, 0.80, isIce), 1.0, selfAtten);
    let ambScaleStep = mix(select(0.76, 0.86, isIce), select(1.12, 1.08, isIce), smoothstep(0.08, 0.85, crownLit));
    let aboveStep = clamp(1.0 - litHeight, 0.06, 0.94);

    wDist += wt * t;
    wAbove += wt * aboveStep;
    wTau += wt * stepSampleTau;
    wRel += wt * stepRel;
    wMacro += wt * stepMacro;
    wDet += wt * stepDet;
    wLitDir += wt * dirScaleStep;
    wLitAmb += wt * ambScaleStep;
    wSum += wt;
    colTauAcc += stepTau;
    trans *= stepT;
    if (trans < 0.015) {
      break;
    }
  }

  if (wSum <= 1e-5) {
    return emptyReq;
  }
  let invW = 1.0 / wSum;
  let repDist = wDist * invW;
  let fadeR = chFarFadeRange(h0, shellH);
  let linFade = 1.0 - smoothstep(fadeR.x, fadeR.y, repDist);
  var alpha = (1.0 - trans) * linFade * sqrt(linFade);
  if (isIce) {
    alpha *= smoothstep(0.0, 0.008, alpha);
    if (alpha <= 0.000005) {
      return emptyReq;
    }
  } else if (alpha <= 0.001) {
    return emptyReq;
  }

  let repP = dir * repDist;
  let repDh = chHeightDelta(repP);
  let repUp = chUnitUpAt(repP);
  let repViewMu = abs(dot(repUp, dir));
  let grazeAlphaTaper = mix(smoothstep(0.032, 0.165, repViewMu), 1.0, smoothstep(2200.0, 9000.0, h0) * 0.78);
  alpha *= grazeAlphaTaper;
  if (alpha <= select(0.001, 0.000005, isIce)) {
    return emptyReq;
  }
  let repSurfD = chSurfaceDelta(repP, repDh);
  let repUv = select(chMercUv(repSurfD, shell), chPolarUv(repSurfD, shell), chPolarBlend(repUp) > 0.5) + jetMid.xy;
  let litReliefW = smoothstep(0.06, 0.72, lateralW);
  let outLitDir = mix(1.0, wLitDir * invW, litReliefW);
  let outLitAmb = mix(1.0, wLitAmb * invW, litReliefW);
  return ChShadeRequest(
    true, repSurfD, repUp, repDist, h0 + repDh, repViewMu,
    wTau * invW, wRel * invW, wMacro * invW, wAbove * invW, wDet * invW, repUv, curlMid, alpha,
    macroRep, jetMid, outLitDir, outLitAmb
  );
}

fn chEvalBandSegment(
  shell: CloudShellDesc,
  uv: vec2f,
  dir: vec3f,
  segEnter: f32,
  segExit: f32,
  isLowTier: bool,
  isUltraOrRef: bool,
  camAbove: bool
) -> ChShellHit {
  let empty = ChShellHit(vec3f(0.0), 0.0, -1.0);
  let shellH = shell.geom.x;
  let fadeR = chFarFadeRange(lc.camForward.w, shellH);
  if (segExit <= segEnter || segEnter >= fadeR.y) {
    gFgBandScatter = 0.0;
    return empty;
  }
  gFgBandScatter = select(0.0, gFgLowScatter, gFgLowDist > 0.0 && segEnter > gFgLowDist);
  let isIce = chHasFlag(shell, CH_FLAG_ICE_PHASE);
  let kernel = i32(shell.geom.w + 0.5);

  var backlitHit = empty;
  var backlitW = 0.0;
  if (kernel == CH_KERNEL_BACKLIT_WAVE && !camAbove) {
    let midT = 0.5 * (segEnter + min(segExit, fadeR.y));
    let pMid = dir * midT;
    let muMid = abs(dot(chUnitUpAt(pMid), dir));
    let insideWave = abs(lc.camForward.w - shellH) <= chBandHalfThickM(shell) + 180.0;
    backlitW = select(smoothstep(0.14, 0.30, muMid), 0.0, insideWave);
    if (backlitW > 0.005) {
      let rootsC = lcSphereRoots(dir, shellH);
      let hitDist = rootsC.y;
      if (hitDist > 0.0 && hitDist < fadeR.y) {
        let linFade = 1.0 - smoothstep(fadeR.x, fadeR.y, hitDist);
        let horizFade = linFade * sqrt(linFade);
        if (horizFade > 0.002) {
          let p = dir * hitDist;
          let up = chUnitUpAt(p);
          let viewMu = abs(dot(up, dir));
          let surfD = chSurfaceDelta(p, shellH - lc.camForward.w);
          let poleW = chPolarBlend(up);
          let uvRef = select(chMercUv(surfD, shell), chPolarUv(surfD, shell), poleW > 0.5);
          let mUvS = chEffectiveMacroUv(surfD, shell, poleW);
          let macroS = chEvalMacroState(shell, mUvS, shell.geom.y);
          if (macroS.x > 0.002) {
            let jetS = chEvalJet(shell, mUvS);
            var curlS = vec4f(0.0, 0.0, 0.0, 0.5);
            if (!isLowTier) {
              curlS = chSampleCurlMid(uvRef + jetS.xy, shell.scale.x, shellH);
            }
            let uSamp = chEvalDensity(
              shell, surfD, up, shellH, hitDist, viewMu, isLowTier, isUltraOrRef, true,
              jetS, macroS, curlS, !isLowTier, vec2f(0.5, 0.0), false, -99.0
            );
            if (uSamp.tau > 0.0005) {
              let env = clamp(uSamp.macroEnv, 0.0, 1.0);
              let ribNorm = clamp(uSamp.tau / max(0.12, shell.optics.x * shell.optics.w * 0.38), 0.0, 1.0);
              let edgeZone = pow(max(1e-6, env), 0.72) * (1.0 - env) * 3.45;
              let softPatch = smoothstep(0.05, 0.94, clamp(env + (uSamp.det - 0.48) * 0.56 * edgeZone + (ribNorm - 0.36) * 0.44 * edgeZone, 0.0, 1.0));
              let tauFadeHi = mix(0.085, 0.018, smoothstep(0.60, 1.0, env));
              let waveGrazeFade = mix(smoothstep(0.032, 0.165, viewMu), 1.0, smoothstep(2200.0, 9000.0, lc.camForward.w) * 0.78);
              let sheetAlpha = select(0.0, pow(max(1e-6, softPatch), 1.32), softPatch > 0.0) * smoothstep(0.0, tauFadeHi, uSamp.tau) * horizFade * waveGrazeFade;
              if (sheetAlpha > 0.001) {
                let rimSoften = 1.0 - smoothstep(0.18, 0.86, softPatch);
                let tauWave = uSamp.tau * mix(1.0, 0.48, rimSoften) * min(1.0 / sqrt(viewMu * viewMu + 0.014), 4.6) * 2.30;
                var aboveT = 1.0;
                if (!isLowTier && ch.shellFlags.y > 1.5) {
                  let lDir = select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0);
                  aboveT = chUpperIceTransmittance(p, shellH, up, lDir);
                }
                let waveL = chShadeBacklitWave(shell, up, dir, shellH, tauWave, hitDist, viewMu, aboveT);
                let camSunMuW = select(1.0, dot(lc.localUp.xyz, lc.sunDirLux.xyz), lc.sunDirLux.w > 0.0);
                let waveTwCalm = 1.0 - 0.94 * smoothstep(22000.0, 62000.0, hitDist) * (1.0 - smoothstep(-0.036, 0.024, camSunMuW));
                backlitHit = ChShellHit(chApplyAerial(uv, dir, hitDist, waveL * waveTwCalm * sheetAlpha, sheetAlpha), sheetAlpha, hitDist);
              }
            }
          }
        }
      }
      if (backlitW >= 0.995) {
        return backlitHit;
      }
    }
  }

  let req = chMarchVolumeSegment(shell, dir, segEnter, segExit, fadeR.y, isLowTier, isUltraOrRef);
  var volHit = empty;
  if (req.valid) {
    var aboveT = 1.0;
    if (!isIce && !isLowTier && ch.shellFlags.y > 1.5 && (isUltraOrRef || (!camAbove && req.hitDist < 36000.0))) {
      let lDir = select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0);
      aboveT = chUpperIceTransmittance(dir * req.hitDist, req.hAltM, req.up, lDir);
    }
    let sp = chShadeSplit(shell, req, dir, isLowTier, isUltraOrRef, camAbove, aboveT);
    // Attenuate >34..82 km high-shell direct/sky glare when observer sun is below/at horizon (`12_twilight`
    // [1004,814] & `20_sunrise` [57,809]) so distant high shells seen through low-cloud gaps match twilight haze.
    let camSunMuSh = select(1.0, dot(lc.localUp.xyz, lc.sunDirLux.xyz), lc.sunDirLux.w > 0.0);
    let obsHorizonTwCalm = 1.0 - 0.94 * smoothstep(22000.0, 62000.0, req.hitDist) * (1.0 - smoothstep(-0.036, 0.024, camSunMuSh));
    let scatterL = max(vec3f(0.0), (sp.direct * req.litDirScale + sp.ambient * req.litAmbScale) * obsHorizonTwCalm);
    volHit = ChShellHit(chApplyAerial(uv, dir, req.hitDist, scatterL * req.alpha, req.alpha), req.alpha, req.hitDist);
  }
  if (backlitW > 0.005) {
    let blendDist = select(volHit.dist, backlitHit.dist, backlitHit.dist > 0.0 && (volHit.dist < 0.0 || backlitW > 0.5));
    return ChShellHit(mix(volHit.rad, backlitHit.rad, backlitW), mix(volHit.alpha, backlitHit.alpha, backlitW), blendDist);
  }
  return volHit;
}

fn chEvalShell(
  shell: CloudShellDesc,
  uv: vec2f,
  dir: vec3f,
  hitsGround: bool,
  groundT: f32,
  lowFullyOpaque: bool,
  isLowTier: bool,
  isUltraOrRef: bool
) -> ChShellPair {
  let empty = ChShellHit(vec3f(0.0), 0.0, -1.0);
  if (!chIsActive(shell)) {
    return ChShellPair(empty, empty);
  }
  let shellH = shell.geom.x;
  let halfThick = chBandHalfThickM(shell);
  let botH = max(400.0, shellH - halfThick);
  let topH = shellH + halfThick;
  let camH = lc.camForward.w;
  let maxDist = select(2000000.0, groundT, hitsGround);
  if (lowFullyOpaque && camH < botH) {
    return ChShellPair(empty, empty);
  }

  let botR = lcSphereRoots(dir, botH);
  let topR = lcSphereRoots(dir, topH);
  var seg0 = vec2f(-1.0, -1.0);
  var seg1 = vec2f(-1.0, -1.0);
  var above0 = false;
  var above1 = false;
  var segCount = 0u;

  if (camH < botH) {
    if (botR.y > 0.0 && topR.y > botR.y && botR.y < maxDist) {
      seg0 = vec2f(botR.y, min(topR.y, maxDist));
      above0 = false;
      segCount = 1u;
    }
  } else if (camH <= topH) {
    let hitsBot = botR.x > 0.0;
    let firstExit = select(topR.y, botR.x, hitsBot);
    if (firstExit > 1.0) {
      seg0 = vec2f(0.0, min(firstExit, maxDist));
      above0 = camH > shellH;
      segCount = 1u;
    }
    if (hitsBot && !hitsGround && !lowFullyOpaque && botR.y > botR.x + 120.0 && topR.y > botR.y && botR.y < maxDist) {
      seg1 = vec2f(botR.y, min(topR.y, maxDist));
      above1 = false;
      segCount = 2u;
    }
  } else {
    if (topR.x > 0.0 && topR.x < maxDist) {
      let hitsBot = botR.x > topR.x;
      let firstExit = select(topR.y, botR.x, hitsBot);
      if (firstExit > topR.x + 1.0) {
        seg0 = vec2f(topR.x, min(firstExit, maxDist));
        above0 = true;
        segCount = 1u;
      }
      if (isUltraOrRef && hitsBot && !hitsGround && !lowFullyOpaque && camH <= 22000.0 && botR.y > botR.x + 120.0 && topR.y > botR.y && botR.y < maxDist) {
        seg1 = vec2f(botR.y, min(topR.y, maxDist));
        above1 = false;
        segCount = 2u;
      }
    }
  }

  var out0 = empty;
  var out1 = empty;
  if (segCount >= 1u) {
    out0 = chEvalBandSegment(shell, uv, dir, seg0.x, seg0.y, isLowTier, isUltraOrRef, above0);
  }
  if (segCount >= 2u && out0.alpha < 0.96) {
    out1 = chEvalBandSegment(shell, uv, dir, seg1.x, seg1.y, isLowTier, isUltraOrRef, above1);
  }
  return ChShellPair(out0, out1);
}
