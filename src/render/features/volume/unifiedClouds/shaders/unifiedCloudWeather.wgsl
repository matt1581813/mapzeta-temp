// Shared local macro weather, analytic hero-VDB ground/skip envelope, and high-altitude ISSR
// patch & shadow-coupling interface shared by low-cloud march/teacher and scene composite.
// Requires: scatteringUtils.wgsl, unifiedCloudCommon.wgsl, unifiedCloudAtmoLut.wgsl, unifiedCloudGlobalWeather.wgsl.

// Cheap scalar deck signal evaluated at a single 2D dominant-face position (used at hero VDB cell centers
// so each towering cumulus congestus spawns WHOLE inside cloud banks and is NEVER sliced by a coastline).
fn ucSampleFaceDeckAt(delta2: vec2f, faceAxis: u32) -> f32 {
  let d = delta2 / uc.shell.z;
  var uv: vec2f;
  if (faceAxis == 0u) {
    uv = uc.weatherRotX.xy + mzRotate2(d, vec2f(0.92387953, 0.38268343));
  } else if (faceAxis == 1u) {
    uv = uc.weatherRotY.xy + mzRotate2(d, vec2f(0.70710678, -0.70710678));
  } else {
    uv = uc.weatherRotZ.xy + mzRotate2(d, vec2f(0.38268343, 0.92387953));
  }
  let rg = ucSampleWeather(uv, 3.2).rg;
  return clamp(rg.x * 0.78 + rg.y * 0.42, 0.0, 1.0);
}

// Smooth blend weight transitioning from conformal Mercator (|lat| <= 45 deg) to isometric ECEF (x, y) polar caps
// (|lat| >= 58 deg) so physical cloud wavelengths stay within 1.0x..1.41x worldwide without polar compression.
fn ucPolarBlend(unitN: vec3f) -> f32 {
  return smoothstep(0.707, 0.848, abs(unitN.z));
}

fn ucHighPolarUv(surfD: vec3f, polarXY: vec2f, invPeriod: f32) -> vec2f {
  return polarXY + surfD.xy * invPeriod;
}

fn ucHighEffectiveInvPeriod(phaseVec: vec4f, poleW: f32) -> f32 {
  return phaseVec.w * mix(phaseVec.z, 1.0, poleW);
}

fn ucShellHasFlag(shell: UcCloudShell, bit: u32) -> bool {
  return (u32(shell.scale.z + 0.5) & bit) != 0u;
}

fn ucShellIsActive(shell: UcCloudShell) -> bool {
  return ucShellHasFlag(shell, UC_SHELL_FLAG_READY) &&
    i32(shell.geom.w + 0.5) != UC_SHELL_KERNEL_NONE &&
    shell.geom.y > 0.002 &&
    shell.geom.z > 0.002 &&
    shell.optics.w > 0.001;
}

fn ucShellPickChannel(tex: vec4f, chIdx: f32) -> f32 {
  let c = i32(chIdx + 0.5);
  return select(select(select(tex.r, tex.g, c == 1), tex.b, c == 2), tex.a, c >= 3);
}

fn ucShellTexDimsX(_texSlot: f32) -> f32 {
  return f32(textureDimensions(ucShellCloudArray, 0).x);
}

fn ucShellSampleSlot(texSlot: f32, uv: vec2f, lod: f32) -> vec4f {
  return textureSampleLevel(ucShellCloudArray, ucRepeatLinear, uv, select(0i, 1i, texSlot >= 0.5), lod);
}

fn ucShellSampleTex(texSlot: f32, uvMerc: vec2f, uvPolar: vec2f, poleW: f32, lod: f32) -> vec4f {
  if (poleW <= 0.001) {
    return ucShellSampleSlot(texSlot, uvMerc, lod);
  }
  if (poleW >= 0.999) {
    return ucShellSampleSlot(texSlot, uvPolar, lod);
  }
  return mix(ucShellSampleSlot(texSlot, uvMerc, lod), ucShellSampleSlot(texSlot, uvPolar, lod), poleW);
}

fn ucShellMercPhase(shell: UcCloudShell) -> vec4f {
  return vec4f(shell.phaseMerc.xyz, shell.scale.x);
}

fn ucShellMacroMercPhase(shell: UcCloudShell) -> vec4f {
  return vec4f(shell.macroMerc.xy, shell.phaseMerc.z, shell.scale.y);
}

fn ucShellMercUv(surfD: vec3f, shell: UcCloudShell) -> vec2f {
  let dE = dot(surfD, uc.localEast.xyz);
  let dS = -dot(surfD, uc.localNorth.xyz);
  let locScale = shell.phaseMerc.z * clamp(1.0 - 0.5 * uc.localNorth.w * dS, 0.72, 1.38);
  return shell.phaseMerc.xy + mzRotate2(vec2f(dE, dS), shell.reserved.xy) * (locScale * shell.scale.x);
}

fn ucShellPolarUv(surfD: vec3f, shell: UcCloudShell) -> vec2f {
  return shell.polarPhase.xy + mzRotate2(surfD.xy, shell.reserved.xy) * shell.scale.x;
}

fn ucShellEffectiveMacroUv(surfD: vec3f, shell: UcCloudShell, poleW: f32) -> vec2f {
  if (poleW > 0.5) {
    return ucHighPolarUv(surfD, shell.polarPhase.zw, shell.scale.y);
  }
  return ucHighUe59Uv(surfD, ucShellMacroMercPhase(shell));
}

// Strictly world-locked single-fetch dominant-face synoptic warp (exact same Float64 phase & rotation angle
// as uc.weatherRot*.zw -> mathematically 100% invariant under arbitrary camera translation and rotation).
fn ucSampleSynopticWarp(surfD: vec3f, n: vec3f) -> vec2f {
  let an = abs(n);
  let invP = 0.43 / max(1.0, uc.shell.z);
  var uv: vec2f;
  if (an.x >= an.y && an.x >= an.z) {
    uv = uc.weatherRotX.zw + mzRotate2(surfD.yz * invP, vec2f(0.8, -0.6)) + vec2f(0.37, 0.61);
  } else if (an.y >= an.x && an.y >= an.z) {
    uv = uc.weatherRotY.zw + mzRotate2(surfD.zx * invP, vec2f(-0.6, 0.8)) + vec2f(0.37, 0.61);
  } else {
    uv = uc.weatherRotZ.zw + mzRotate2(surfD.xy * invP, vec2f(0.6, 0.8)) + vec2f(0.37, 0.61);
  }
  let raw = ucSampleWeather(uv, 3.8).rg;
  return clamp((raw - vec2f(0.28)) * 2.35, vec2f(0.0), vec2f(1.0));
}

fn ucEvalLowLattice(mUv: vec2f, synRg: vec2f) -> vec2f {
  let warpAmt = uc.lowWaveC.w;
  let aperiodicScale = select(0.74, 0.28, warpAmt < 0.05);
  let aperiodicOff = (synRg - vec2f(0.5)) * aperiodicScale;
  let baseUv = mUv + aperiodicOff;
  let wx = baseUv.x + warpAmt * (mzSmoothWave(baseUv.y + 0.08) - 0.5);
  let wy = baseUv.y + warpAmt * (mzSmoothWave(baseUv.x + 0.34) - 0.5);
  let w = vec2f(wx, wy);
  let w2 = mzSmoothWave(dot(uc.lowWaveB.xy, w) + 0.37);
  let meander = select(0.0, 0.24 * (w2 - 0.5) + 0.26 * (synRg.x - 0.5), warpAmt < 0.05);
  let w0 = mzSmoothWave(dot(uc.lowWaveA.xy, w) + uc.lowWaveB.z + meander);
  let w1 = mzSmoothWave(dot(uc.lowWaveA.zw, w) + uc.lowWaveB.w);
  let linPot = abs(uc.lowWaveC.x) * w0 + abs(uc.lowWaveC.y) * w1 + uc.lowWaveC.z * w2;
  let slabPot = (w0 * w1 * 0.26 + w2 * 0.18 + mzSmoothWave(wx - wy + 0.61 + synRg.y * 0.65) * 0.14) + synRg.x * 0.30 + synRg.y * 0.12;
  let streetEnvelope = smoothstep(0.12, 0.84, synRg.x * 0.68 + synRg.y * 0.32);
  let streetPot = w0 * (0.46 + 0.20 * w1 + 0.12 * w2) * mix(0.36, 1.28, streetEnvelope) + (synRg.y - 0.45) * 0.22;
  let pot = select(select(linPot, slabPot, uc.lowWaveC.x < 0.0), streetPot, uc.lowWaveC.y < 0.0);
  return vec2f(clamp(pot, 0.0, 1.0), clamp(mix(w2, synRg.y, 0.38), 0.0, 1.0));
}

// Singularity-free, aperiodic spherical mesoscale potential: isometric polar caps eliminate sec(lat) compression,
// synoptic warp breaks low-altitude tiling, and global 4K satellite cloud probability dominates from stratosphere to orbit
// (bypassed entirely in the near low-altitude hot path to avoid per-step atan2/asin cost).
fn ucLowMercUv(surfD: vec3f, phaseVec: vec4f) -> vec2f {
  let dE = dot(surfD, uc.localEast.xyz);
  let dS = -dot(surfD, uc.localNorth.xyz);
  let locScale = phaseVec.z * clamp(1.0 - 0.5 * uc.localNorth.w * dS, 0.72, 1.38);
  return phaseVec.xy + mzRotate2(vec2f(dE, dS), uc.sunOpticsB.zw) * (locScale * phaseVec.w);
}

fn ucLowPolarUv(surfD: vec3f, polarXY: vec2f, invPeriod: f32) -> vec2f {
  return polarXY + mzRotate2(surfD.xy, uc.sunOpticsB.zw) * invPeriod;
}

fn ucLowMacroPotential(surfD: vec3f, n: vec3f, clRaw: f32, dryScale: f32) -> vec2f {
  let poleW = ucPolarBlend(n);
  let synRg = ucSampleSynopticWarp(surfD, n);
  var latPot: vec2f;
  if (poleW <= 0.001) {
    latPot = ucEvalLowLattice(ucLowMercUv(surfD, uc.lowMacroPhase), synRg);
  } else if (poleW >= 0.999) {
    latPot = ucEvalLowLattice(ucLowPolarUv(surfD, uc.lowPolarPhase.xy, uc.lowMacroPhase.w), synRg);
  } else {
    let pMerc = ucEvalLowLattice(ucLowMercUv(surfD, uc.lowMacroPhase), synRg);
    let pPole = ucEvalLowLattice(ucLowPolarUv(surfD, uc.lowPolarPhase.xy, uc.lowMacroPhase.w), synRg);
    latPot = mix(pMerc, pPole, poleW);
  }
  // When globalClimateDrive is enabled, real satellite/NWP effCov already owns the 20-60 km macro distribution.
  // Keep the 60 km random procedural wave latPot centered at ALL altitudes (0 m -> 64 km) BEFORE any orbW early-out
  // so descending through 72 -> 29 -> 16 -> 4 km NEVER unleashes a synthetic 30 km clear-sky trough.
  if (uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5) {
    let centeredPot = 0.50 + (latPot.x - 0.50) * 0.28;
    return vec2f(centeredPot, mix(latPot.y, clRaw, 0.45));
  }
  if (!UC_ENABLE_GLOBAL_DRIVE || uc.globalCloud.x < 0.5 || uc.globalCloud.y <= 0.005) {
    return latPot;
  }
  // In pure local analytic mode (globalClimateDrive == false), stay 100% locked to the world-anchored local
  // weather field at low altitudes (< 12 km) instead of morphing distant clouds into a different satellite map
  // as the camera translates past 52 km.
  if (uc.cameraUp.w <= 12000.0) {
    return latPot;
  }
  let surfDist = length(surfD);
  let orbW = ucGlobalOrbitalMacroWeight(surfDist) * smoothstep(12000.0, 26000.0, uc.cameraUp.w);
  if (orbW <= 0.001) {
    return latPot;
  }
  let isStreet = uc.lowWaveC.y < 0.0;
  let satDetail = mix(synRg.x * 0.65 + synRg.y * 0.35, latPot.x, select(0.18, 0.32, isStreet));
  let userLowCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  let satPot = ucGlobalMapLayerCov(clRaw, userLowCov);
  let orbPot = clamp(satPot * 0.86 + satDetail * 0.18 - 0.02, 0.0, 1.0);
  return vec2f(mix(latPot.x, orbPot, orbW), mix(latPot.y, clRaw, orbW * 0.5));
}

fn ucBuildMacroWeather(
  effCov: f32,
  regime: i32,
  isLargeDeck: bool,
  crit: f32,
  rampW: f32,
  ruffleSpan: f32,
  macroPot: vec2f,
  raw: vec2f,
  macroRaw: vec2f,
  globalConv: f32
) -> UcMacroWeather {
  let macroMod = macroRaw.x;
  let deckSignal = clamp(raw.x * 0.82 + raw.y * 0.34 + (macroMod - 0.42) * 0.30, 0.0, 1.0);
  // Broad mesoscale tower envelope (ZERO sharp high-freq raw.y pin-spikes -> completely eliminates vertical stalagmites!).
  let towerSignal = clamp(macroRaw.x * 0.46 + macroRaw.y * 0.40 + macroPot.x * 0.14, 0.0, 1.0);

  // Stepped mesoscale LCL variation (terrace-quantized moisture pools + cloud-size moisture correlation):
  // breaks the ruler-flat horizon base plane into naturally staggered multi-level cloud bases across 300-550 m.
  let lclRaw = clamp(macroMod * 0.56 + macroPot.y * 0.44, 0.0, 1.0);
  let lclTerrace = mix(lclRaw, smoothstep(0.28, 0.72, lclRaw), 0.55);
  let sizeDropM = -(towerSignal - 0.42) * 180.0;
  let tierStepM = uc.lowRegime.w;

  if (!UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || isLargeDeck)) {
    var sheetCov = 1.0;
    var bayPuffCov = 0.0;
    let globalDriven = UC_DRIVEN_DECK || (uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5);
    if (effCov < 0.96) {
      if (globalDriven) {
        // Shared probability-conserving column cover locked to ucSharedGeoMeso (passed via macroPot.x in [0, 1]):
        // 3D cloud patches and ocean bays match 2D orbital silhouettes 1:1 in both area fraction and geographic phase,
        // while thick overcast/storm interiors (effCov >= 0.86) close solidly to 1.0 with zero blue pinholes.
        let geoMesoSigned = macroPot.x * 2.0 - 1.0;
        sheetCov = ucSharedColumnSheetCov(effCov, geoMesoSigned);
      } else {
        let organicPot = macroPot.x + (deckSignal - 0.45) * ruffleSpan;
        let rawSheet = smoothstep(crit, crit + rampW, organicPot);
        // Blend smoothly to solid overcast across [0.84, 0.96] so spatially varying global maps never stamp a step seam at 0.96.
        sheetCov = mix(rawSheet, 1.0, smoothstep(0.84, 0.96, effCov));
        // Natural power-law bay transition (Stratocumulus fractus / trailing cumulus chains) along open bay margins:
        // organized along mesoscale moisture corridors using sculpted R/G cloud islands with generous breathing room.
        if (regime == 3 && effCov > 0.14 && effCov < 0.90) {
          let bayReach = 1.0 - smoothstep(-0.02, 0.24, crit - macroPot.x);
          if (bayReach > 0.005) {
            let puffSig = clamp(raw.x * 0.72 + raw.y * 0.46, 0.0, 1.0);
            let bandMask = smoothstep(0.24, 0.76, macroRaw.x * 0.62 + macroPot.y * 0.38);
            let puffDrive = puffSig * mix(0.55, 1.24, bandMask);
            let puffThresh = mix(0.46, 0.24, bayReach);
            let puffCovGate = smoothstep(0.14, 0.42, effCov) * (1.0 - smoothstep(0.78, 0.90, effCov));
            let rawPuff = smoothstep(puffThresh, puffThresh + 0.28, puffDrive);
            bayPuffCov = rawPuff * mix(0.54, 0.76, bayReach) * puffCovGate;
          }
        }
      }
      if (max(sheetCov, bayPuffCov) <= 0.001) {
        return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
      }
    }
    let puffOnlyW = select(0.0, smoothstep(0.02, 0.22, bayPuffCov - sheetCov), bayPuffCov > 0.001);
    sheetCov = max(sheetCov, bayPuffCov);
    let interiorFloor = select(select(0.56, 0.50, regime == 4), 0.62, regime == 5);
    let broadSc = clamp(macroPot.x * 0.50 + macroPot.y * 0.30 + macroMod * 0.20, 0.0, 1.0);
    let waveDriver = select(
      mix(deckSignal, macroPot.y, 0.38),
      mix(broadSc, deckSignal, 0.32),
      regime == 3
    );
    let innerWave = mix(interiorFloor, 1.0, smoothstep(0.08, 0.84, waveDriver));
    let puffWave = mix(0.68, 1.0, smoothstep(0.15, 0.85, raw.x * 0.72 + raw.y * 0.28));
    let cov = sheetCov * mix(innerWave, puffWave, puffOnlyW);
    // Majestic broad rolling stratocumulus swells: wide mesoscale waves drive sweeping 2-8 km cloud-sea
    // ridges and deep shadowed valleys (0.20..0.96 vertical range) without creating narrow isolated spires.
    let scSwell = smoothstep(0.12, 0.88, broadSc);
    let scBaseType = clamp(0.20 + scSwell * 0.64 + deckSignal * 0.12, 0.18, 0.96);
    let scPuffType = clamp(0.22 + raw.x * 0.28 + raw.y * 0.12, 0.20, 0.50);
    let scType = mix(scBaseType, scPuffType, puffOnlyW);
    var cloudType = select(
      select(
        scType,
        clamp(0.42 + towerSignal * 0.38 + deckSignal * 0.22, 0.0, 1.0),
        regime == 4
      ),
      clamp(0.32 + macroPot.y * 0.34 + macroMod * 0.28, 0.0, 1.0),
      regime == 5
    );
    // Thin perlucidus zones drop to 0.58..0.64 densityBias so upper canopy glows luminous silvery-white,
    // while dense hanging bolsters reach 1.18..1.22 for brooding maritime 3D volume contrast (<= 1.24 Teacher majorant).
    var densityBias = select(
      mix(0.62, 1.18, smoothstep(0.10, 0.86, select(mix(deckSignal, macroPot.y, 0.36), mix(broadSc, deckSignal, 0.36), regime == 3))),
      mix(0.58, 1.22, smoothstep(0.10, 0.86, mix(macroPot.y, deckSignal, 0.48))),
      regime == 5
    );
    densityBias = mix(densityBias, clamp(densityBias * 0.94 + 0.08, 0.72, 1.06), puffOnlyW);
    if (globalConv >= 0.0) {
      let convMix = select(0.62, 0.42, regime == 3);
      cloudType = mix(cloudType, mix(cloudType * 0.68, clamp(cloudType * 1.24 + 0.14, 0.0, 1.0), globalConv), convMix);
      densityBias = clamp(densityBias * mix(0.84, 1.18, globalConv), 0.64, 1.24);
    }
    // Physically layered large-deck underside (9091d04 motherbase bold attached bolsters):
    //   - Tier 0 (higher continuous luminous canopy): rides at +|tierStepM| (~310-380 m above shell.x);
    //     thinner bright patches arch higher, thicker zones dip lower (-deckSignal sign).
    //   - Tier 1 (seamlessly ATTACHED lower 3D hanging billow bolsters): driven by 2.5-7 km weather rolls
    //     (raw.x + raw.y), protruding 240-440 m BELOW Tier 0 and overlapping 450+ m UPWARD into Tier 0
    //     for dramatic brooding maritime undersides without detached floating pancakes.
    let deckConvCalm = select(1.0, 1.0 - smoothstep(0.24, 0.64, globalConv), globalConv >= 0.0);
    let deckContinuity = smoothstep(0.45, 0.88, sheetCov) * deckConvCalm * (1.0 - puffOnlyW);
    let canopyLiftM = abs(tierStepM) * deckContinuity;
    let lclBroad = macroMod * 0.55 + macroPot.y * 0.45;
    let scBaseWave = (lclBroad - 0.50) * 165.0;
    let mainBaseM = select(
      canopyLiftM + (lclTerrace - 0.48) * 165.0 - (deckSignal - 0.48) * (135.0 * mix(0.35, 1.0, deckContinuity)),
      canopyLiftM + scBaseWave * 0.85 + (lclTerrace - 0.48) * 85.0 - (broadSc - 0.50) * 65.0 + 60.0 * puffOnlyW,
      regime == 3
    );
    let bolsterSig = select(
      clamp(raw.x * 0.56 + raw.y * 0.34 + (macroPot.y - 0.45) * 0.26, 0.0, 1.0),
      clamp(raw.x * 0.48 + raw.y * 0.40 + (macroRaw.x - 0.45) * 0.24, 0.0, 1.0),
      regime == 5
    );
    let bolsterLo = select(0.30, 0.34, regime == 5);
    let subGate = smoothstep(bolsterLo, bolsterLo + 0.46, bolsterSig) * smoothstep(0.18, 0.68, sheetCov) * deckConvCalm * (1.0 - puffOnlyW);
    let subBaseM = (1.0 - smoothstep(bolsterLo, 0.88, bolsterSig)) * (canopyLiftM * 0.72) +
      (lclTerrace - 0.50) * 115.0 - 20.0;
    return UcMacroWeather(cov, cloudType, densityBias, mainBaseM, subGate * 0.92, subBaseM);
  }

  // Small convective cumulus regimes (0=humilis, 1=mediocris, 2=congestus):
  // Continuous weather-driven Nubis^3 macro hierarchy (ZERO VDB stacking!):
  //   - Continental synoptic super-clusters fuse sweeping interconnected multi-km cumulus ranges & flat-bottomed decks
  //   - Genuine zero-coverage sky canyons (no floor clamp!) open ~45-55% clear sky between billowing cloud systems
  //   - Wind-torn medium cumulus & trailing fractus wisps drift organically off massif flanks.
  let globalDrivenConv = UC_ENABLE_GLOBAL_DRIVE && (uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5);
  let superRaw = clamp(macroPot.x * 0.56 + macroRaw.x * 0.44, 0.0, 1.0);
  let superMassif = smoothstep(0.24, 0.78, superRaw);
  let bankDetail = clamp(raw.x * 0.66 + raw.y * 0.34, 0.0, 1.0);
  let flankFractus = pow(clamp(raw.y * 0.70 + raw.x * 0.30, 0.0, 1.0), 1.48) * 0.34;
  let multiScaleDeck = clamp(
    mix(
      flankFractus + bankDetail * 0.46,
      0.44 + raw.x * 0.44 + (macroRaw.x - 0.36) * 0.46 + raw.y * 0.14,
      superMassif
    ),
    0.0,
    1.0
  );
  let isHumilis = UC_HUMILIS_ONLY || (regime == 0);
  let clusterCenter = select(select(0.48, 0.49, regime == 2), 0.48, UC_HUMILIS_ONLY);
  let clusterBias = select(select(select(0.40, 0.48, regime == 1), 0.56, regime == 2), 0.38, UC_HUMILIS_ONLY);
  let clusteredDeck = clamp(multiScaleDeck + (superRaw - clusterCenter) * clusterBias, 0.0, 1.0);
  let effConvCov = select(
    effCov,
    mix(effCov * 0.78, effCov, smoothstep(0.82, 1.0, effCov)),
    isHumilis
  );
  var cov = 0.0;
  if (globalDrivenConv) {
    let geoMesoSigned = macroPot.x * 2.0 - 1.0;
    let satSheet = ucSharedColumnSheetCov(effCov, geoMesoSigned);
    if (satSheet <= 0.002) {
      return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
    }
    let orbLockW = smoothstep(8000.0, 26000.0, max(0.0, uc.cameraUp.w));
    let convInner = mix(0.66, 1.0, smoothstep(0.14, 0.84, multiScaleDeck));
    cov = satSheet * mix(convInner, mix(0.84, 1.0, satSheet), orbLockW);
  } else {
    // Smooth wide moisture gradient (rampW 0.46..0.52) with ZERO floor lift -> natural sloping cumulus banks & open sky canyons!
    let rampW = select(select(0.50, 0.46, regime == 2), 0.44, isHumilis);
    let convCurve = mix(effConvCov, effConvCov * effConvCov, 0.10);
    let threshold = mix(0.86, -0.06, convCurve);
    cov = mzRemap(clusteredDeck, threshold, threshold + rampW);
    if (cov <= 0.002) {
      return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
    }
  }

  // Broad monumental dome hierarchy coupled to massif coherence (prevents skinny stalagmites while keeping tall majestic massifs):
  let rawType = clamp(smoothstep(0.10, 0.80, towerSignal) * mix(0.62, 1.12, effConvCov), 0.0, 1.0);
  let massifCore = smoothstep(0.18, 0.78, superMassif * 0.58 + cov * 0.42);
  let humilisType = clamp(rawType * 0.58 * mix(0.58, 1.15, massifCore) + 0.16, 0.16, 0.74);
  let congestusType = clamp(mix(0.26, 0.98, rawType * mix(0.52, 1.10, massifCore)), 0.24, 0.98);
  var cloudType = select(
    select(rawType * mix(0.58, 1.10, massifCore), congestusType, regime == 2),
    humilisType,
    isHumilis
  );
  var densityBias = mix(0.76, 1.24, smoothstep(0.14, 0.82, max(clusteredDeck, towerSignal)));
  if (UC_ENABLE_GLOBAL_DRIVE && globalConv >= 0.0) {
    cloudType = mix(cloudType, mix(cloudType * 0.62, clamp(cloudType * 1.32 + 0.16, 0.0, 1.0), globalConv), 0.62);
    densityBias = clamp(densityBias * mix(0.84, 1.18, globalConv), 0.64, 1.24);
  }
  // Flat realistic LCL condensation base (tighter spread -> cohesive monumental flat-bottomed cumulus architecture,
  // avoiding sagging rubber bowls). Upper shelf tier sits strictly ABOVE mainBaseM only inside mature massifs
  // (eliminating the concentric inner grey donut ring visible when looking up from the ground!).
  let baseSpread = select(175.0, 115.0, isHumilis);
  let baseSizeDrop = select(sizeDropM * 0.55, sizeDropM * 0.35, isHumilis);
  let thinLiftM = select(95.0, 60.0, isHumilis);
  let mainBaseM = (lclTerrace - 0.42) * baseSpread + baseSizeDrop + (1.0 - smoothstep(0.18, 0.72, cov)) * thinLiftM;
  // Upper terraced shoulder / detrained anvil ledge gated strictly inside strong convective cores (never a floating lower ring).
  let subSig = clamp(macroRaw.y * 0.56 + macroRaw.x * 0.44, 0.0, 1.0);
  let subThresh = 1.0 - mix(0.0, 0.64, mix(effConvCov, sqrt(effConvCov), 0.14));
  let subCov = mzRemap(subSig, subThresh, subThresh + 0.34) * smoothstep(0.36, 0.82, cov) * select(0.58, 0.24, isHumilis);
  let subBaseM = mainBaseM + max(360.0, tierStepM * 0.72) + (macroPot.y - 0.50) * 110.0;
  return UcMacroWeather(cov, cloudType, densityBias, mainBaseM, subCov, subBaseM);
}

// Horizontal ground-arc & altitude horizon fade:
//   - Broken low-altitude decks roll off across 75-205 km; closed overcast decks push to 160-340 km near the ground;
//   - When the global 4K state map is active, hand off smoothly across 32-72 km altitude (matching orbital shell altInL)
//     and tighten stratospheric horizontal arc distance to avoid triple-layer overlap cost above 74 km.
fn ucLowHorizonFade(surfDelta: vec3f, targetCov: f32) -> f32 {
  let surfDist = length(surfDelta);
  let camH = max(0.0, uc.cameraUp.w);
  let globalReady = uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01;
  let overcastClose = smoothstep(0.76, 0.94, targetCov);
  let lowStart = mix(75000.0, 160000.0, overcastClose);
  let lowEnd = mix(205000.0, 340000.0, overcastClose);
  let highBoost = smoothstep(8000.0, select(60000.0, 48000.0, globalReady), camH);
  let hiStart = select(max(165000.0, camH * 1.90), max(82000.0, camH * 1.40), globalReady);
  let hiEnd = select(max(440000.0, camH * 4.40), max(168000.0, camH * 2.50), globalReady);
  let startM = mix(lowStart, hiStart, highBoost);
  let endM = mix(lowEnd, hiEnd, highBoost);
  // Altitude cross-fade is applied purely to premultiplied radiance/alpha via ucLowOrbitalFade() in composite
  // so descending through 66..30 km dissolves smoothly in place without shrinking horizontal cloud footprints.
  return 1.0 - smoothstep(startM, endM, surfDist);
}

// Shared large-deck threshold gate; gently widens the feather band above 10 km when global hand-off is enabled
// so stratospheric top-down clouds dissolve softly into the orbital shell instead of stamping crisp coastline cutouts.
fn ucLargeDeckGateParams(effCov: f32, regime: i32, orbDryScale: f32) -> vec3f {
  let cNorm = clamp(effCov / 0.96, 0.0, 1.0);
  let cCurve = mix(cNorm, sqrt(cNorm), 0.16);
  let critLo = select(select(0.66, 0.78, regime == 4), 0.84, regime == 5);
  var crit = mix(critLo, -0.06, cCurve);
  var rampW = select(select(0.32, 0.42, regime == 4), 0.24, regime == 5);
  var ruffleSpan = select(select(0.20, 0.40, regime == 4), 0.20, regime == 5);
  if (uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01) {
    let camAlt = max(0.0, uc.cameraUp.w);
    let orbSoft = smoothstep(10000.0, 34000.0, camAlt) * orbDryScale;
    let handoffSoft = smoothstep(22000.0, 52000.0, camAlt);
    rampW += 0.36 * orbSoft + 0.24 * handoffSoft;
    crit -= 0.08 * orbSoft + 0.04 * handoffSoft;
    ruffleSpan *= mix(1.0, 0.68, orbSoft) * mix(1.0, 0.52, handoffSoft);
  }
  return vec3f(crit, rampW, ruffleSpan);
}

fn ucSampleMacroWeatherWithCtx(
  surfDelta: vec3f,
  n: vec3f,
  footprintM: f32,
  distM: f32,
  gCtx: UcGlobalLowCtx
) -> UcMacroWeather {
  let targetCov = gCtx.macroA.x;
  let horizonFade = ucLowHorizonFade(surfDelta, targetCov);
  let effCov = clamp(targetCov * horizonFade, 0.0, 1.0);
  if (effCov <= 0.002) {
    return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
  }
  let _unusedDist = distM * 0.0;

  let regime = select(i32(uc.lowRegime.x + 0.5), 0, UC_HUMILIS_ONLY);
  let isLargeDeck = !UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || (regime >= 3));
  let globalDriven = UC_ENABLE_GLOBAL_DRIVE && !UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || (uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5));
  var macroPot: vec2f;
  var crit = 0.0;
  var rampW = 0.28;
  var ruffleSpan = 0.28;
  if (!UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || globalDriven)) {
    // Provable early cull BEFORE triplanar/lattice fetches:
    // Since geoMesoSigned <= 1.0, if effCov + 0.40 * edgeBreak <= 0.26, ucSharedColumnSheetCov is identically 0.
    if (effCov < 0.26) {
      let edgeBreakMax = smoothstep(0.02, 0.16, effCov);
      if (effCov + 0.40 * edgeBreakMax <= 0.262) {
        return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
      }
    }
    let geoSigned = ucSharedGeoMesoFast(n, footprintM, UC_SHARED_MESO_TILE_L);
    if (effCov < 0.90 && ucSharedColumnSheetCov(effCov, geoSigned) <= 0.018) {
      return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
    }
    let geo01 = geoSigned * 0.5 + 0.5;
    macroPot = vec2f(geo01, mix(geo01, gCtx.macroA.y, 0.45));
  } else {
    macroPot = ucLowMacroPotential(surfDelta, n, gCtx.macroA.y, gCtx.macroA.w);
    // Conservative clear-sky early-out for large mesoscale decks BEFORE touching triplanar weather textures.
    if (!UC_HUMILIS_ONLY && isLargeDeck && effCov < 0.96) {
      let gate = ucLargeDeckGateParams(effCov, regime, gCtx.macroA.w);
      crit = gate.x;
      rampW = gate.y;
      ruffleSpan = gate.z;
      let bayCullPad = select(0.56 * ruffleSpan, max(0.56 * ruffleSpan, 0.24), regime == 3 && effCov > 0.14);
      if (effCov <= 0.84 && macroPot.x + bayCullPad <= crit) {
        return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
      }
    }
  }

  let period = uc.shell.z;
  let invPeriod = 1.0 / period;
  let dScaled = surfDelta * invPeriod;
  let dMacro = dScaled * 0.43;
  let texDims = f32(textureDimensions(ucLocalWeatherArray, 0).x);
  let orbLodBias = select(
    0.0,
    smoothstep(10000.0, 42000.0, max(0.0, uc.cameraUp.w)) * 1.15,
    !UC_LOW_ALT_MARCH && uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01
  );
  let lod = clamp(log2(max(1.25, footprintM * texDims * invPeriod * 1.15)) + orbLodBias, 0.25, 6.0);
  let macroLod = clamp(lod + 1.8, 1.8, 7.0);
  var raw = vec2f(0.0);
  var macroRaw = vec2f(0.0);
  if (!UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || globalDriven)) {
    // Lean dominant-face detail lookup for global-driven decks (ucSharedGeoMeso already owns seamless macro boundaries):
    // at high altitude (> 14 km) derives smooth wave signals directly from macroPot with 0 extra fetches.
    if (UC_HIGH_ALT_MARCH || (!UC_LOW_ALT_MARCH && uc.cameraUp.w > 14000.0)) {
      let gp = macroPot.x;
      raw = vec2f(gp * 0.55, gp * 0.36);
      macroRaw = vec2f(gp * 0.58, macroPot.y * 0.48);
    } else {
      let an = abs(n);
      var u: vec2f;
      var u2: vec2f;
      if (an.x >= an.y && an.x >= an.z) {
        u = uc.weatherRotX.xy + mzRotate2(dScaled.yz, vec2f(0.92387953, 0.38268343));
        u2 = uc.weatherRotX.zw + mzRotate2(dMacro.yz, vec2f(0.8, -0.6));
      } else if (an.y >= an.x && an.y >= an.z) {
        u = uc.weatherRotY.xy + mzRotate2(dScaled.zx, vec2f(0.70710678, -0.70710678));
        u2 = uc.weatherRotY.zw + mzRotate2(dMacro.zx, vec2f(-0.6, 0.8));
      } else {
        u = uc.weatherRotZ.xy + mzRotate2(dScaled.xy, vec2f(0.38268343, 0.92387953));
        u2 = uc.weatherRotZ.zw + mzRotate2(dMacro.xy, vec2f(0.6, 0.8));
      }
      raw = ucSampleWeather(u, lod).rg;
      macroRaw = ucSampleWeather(u2, macroLod).rg;
    }
  } else if (distM > 9500.0) {
    // Dominant-face 2-fetch macro weather for mid/far cloud sea (> 9.5 km) eliminates 3-axis triplanar divergence
    // while staying 100% identical between ucEvaluateShallowEnvelope and ucEvaluatePrimaryDensity.
    let an = abs(n);
    var u: vec2f;
    var u2: vec2f;
    if (an.x >= an.y && an.x >= an.z) {
      u = uc.weatherRotX.xy + mzRotate2(dScaled.yz, vec2f(0.92387953, 0.38268343));
      u2 = uc.weatherRotX.zw + mzRotate2(dMacro.yz, vec2f(0.8, -0.6));
    } else if (an.y >= an.x && an.y >= an.z) {
      u = uc.weatherRotY.xy + mzRotate2(dScaled.zx, vec2f(0.70710678, -0.70710678));
      u2 = uc.weatherRotY.zw + mzRotate2(dMacro.zx, vec2f(-0.6, 0.8));
    } else {
      u = uc.weatherRotZ.xy + mzRotate2(dScaled.xy, vec2f(0.38268343, 0.92387953));
      u2 = uc.weatherRotZ.zw + mzRotate2(dMacro.xy, vec2f(0.6, 0.8));
    }
    raw = ucSampleWeather(u, lod).rg;
    macroRaw = ucSampleWeather(u2, macroLod).rg;
  } else {
    // Smoothly converge triplanar weights to dominant face across 6.5..9.5 km alongside warpAmp -> 0
    // so mid-latitude views never exhibit a 9.5 km camera-locked triplanar-to-single-face seam ring.
    let an = abs(n);
    let domVec = select(
      select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), an.y >= an.z),
      vec3f(1.0, 0.0, 0.0),
      an.x >= an.y && an.x >= an.z
    );
    let wRaw = max(mzTriplanarWeights(n) - vec3f(0.04), vec3f(0.0));
    let wSum = wRaw.x + wRaw.y + wRaw.z;
    let wTri = select(domVec, wRaw / max(1e-5, wSum), wSum > 1e-4);
    let domFade = smoothstep(6500.0, 9500.0, distM);
    let w = mix(wTri, domVec, domFade);
    let warpUvBase = uc.warpPhase.xyz + surfDelta * uc.warpPhase.w;
    let warpAmp = 0.008 * (1.0 - domFade);
    let useWarp = warpAmp > 1e-5;
    if (w.x > 0.0) {
      let ws = select(vec2f(0.0), (ucSampleTurbulence(warpUvBase.yz, 4.0).rg * 2.0 - 1.0) * warpAmp, useWarp);
      let u = uc.weatherRotX.xy + mzRotate2(dScaled.yz, vec2f(0.92387953, 0.38268343)) + ws;
      let u2 = uc.weatherRotX.zw + mzRotate2(dMacro.yz, vec2f(0.8, -0.6));
      raw += w.x * ucSampleWeather(u, lod).rg;
      macroRaw += w.x * ucSampleWeather(u2, macroLod).rg;
    }
    if (w.y > 0.0) {
      let ws = select(vec2f(0.0), (ucSampleTurbulence(warpUvBase.zx, 4.0).rg * 2.0 - 1.0) * warpAmp, useWarp);
      let u = uc.weatherRotY.xy + mzRotate2(dScaled.zx, vec2f(0.70710678, -0.70710678)) + ws;
      let u2 = uc.weatherRotY.zw + mzRotate2(dMacro.zx, vec2f(-0.6, 0.8));
      raw += w.y * ucSampleWeather(u, lod).rg;
      macroRaw += w.y * ucSampleWeather(u2, macroLod).rg;
    }
    if (w.z > 0.0) {
      let ws = select(vec2f(0.0), (ucSampleTurbulence(warpUvBase.xy, 4.0).rg * 2.0 - 1.0) * warpAmp, useWarp);
      let u = uc.weatherRotZ.xy + mzRotate2(dScaled.xy, vec2f(0.38268343, 0.92387953)) + ws;
      let u2 = uc.weatherRotZ.zw + mzRotate2(dMacro.xy, vec2f(0.6, 0.8));
      raw += w.z * ucSampleWeather(u, lod).rg;
      macroRaw += w.z * ucSampleWeather(u2, macroLod).rg;
    }
  }
  let mw = ucBuildMacroWeather(effCov, regime, isLargeDeck, crit, rampW, ruffleSpan, macroPot, raw, macroRaw, gCtx.macroA.z);
  return ucApplyGlobalHydroToMacro(mw, gCtx.hydroMod);
}

fn ucSampleMacroWeather(surfDelta: vec3f, n: vec3f, footprintM: f32, distM: f32) -> UcMacroWeather {
  return ucSampleMacroWeatherWithCtx(surfDelta, n, footprintM, distM, ucFetchGlobalLowCtx(n));
}

// Lean 2-fetch dominant-face macro weather for far shadow-cone taps (155..2150 m):
// reuses the ray-cached UcGlobalLowCtx and skips turbulence warp + 3-axis triplanar branching -> 2 L1-friendly fetches.
fn ucSampleShadowWeather(
  surfDelta: vec3f,
  n: vec3f,
  footprintM: f32,
  gCtx: UcGlobalLowCtx
) -> UcMacroWeather {
  let targetCov = gCtx.macroA.x;
  let horizonFade = ucLowHorizonFade(surfDelta, targetCov);
  let effCov = clamp(targetCov * horizonFade, 0.0, 1.0);
  if (effCov <= 0.002) {
    return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
  }
  let regime = select(i32(uc.lowRegime.x + 0.5), 0, UC_HUMILIS_ONLY);
  let isLargeDeck = !UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || (regime >= 3));
  let globalDriven = UC_ENABLE_GLOBAL_DRIVE && !UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || (uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5));
  var macroPot: vec2f;
  var crit = 0.0;
  var rampW = 0.28;
  var ruffleSpan = 0.28;
  if (!UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || globalDriven)) {
    if (effCov < 0.26) {
      let edgeBreakMax = smoothstep(0.02, 0.16, effCov);
      if (effCov + 0.40 * edgeBreakMax <= 0.262) {
        return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
      }
    }
    let geoSigned = ucSharedGeoMesoFast(n, footprintM, UC_SHARED_MESO_TILE_L);
    if (effCov < 0.90 && ucSharedColumnSheetCov(effCov, geoSigned) <= 0.018) {
      return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
    }
    let geo01 = geoSigned * 0.5 + 0.5;
    macroPot = vec2f(geo01, mix(geo01, gCtx.macroA.y, 0.45));
  } else {
    macroPot = ucLowMacroPotential(surfDelta, n, gCtx.macroA.y, gCtx.macroA.w);
    if (!UC_HUMILIS_ONLY && isLargeDeck && effCov < 0.96) {
      let gate = ucLargeDeckGateParams(effCov, regime, gCtx.macroA.w);
      crit = gate.x;
      rampW = gate.y;
      ruffleSpan = gate.z;
      let bayCullPad = select(0.56 * ruffleSpan, max(0.56 * ruffleSpan, 0.24), regime == 3 && effCov > 0.14);
      if (effCov <= 0.84 && macroPot.x + bayCullPad <= crit) {
        return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
      }
    }
  }
  let invPeriod = 1.0 / uc.shell.z;
  let dScaled = surfDelta * invPeriod;
  let dMacro = dScaled * 0.43;
  let texDimsS = f32(textureDimensions(ucLocalWeatherArray, 0).x);
  let orbLodBias = select(
    0.0,
    smoothstep(10000.0, 42000.0, max(0.0, uc.cameraUp.w)) * 1.15,
    !UC_LOW_ALT_MARCH && uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01
  );
  let lod = clamp(log2(max(1.25, footprintM * texDimsS * invPeriod * 1.15)) + orbLodBias, 1.0, 6.0);
  let macroLod = clamp(lod + 1.8, 2.8, 7.0);
  let an = abs(n);
  var u: vec2f;
  var u2: vec2f;
  if (an.x >= an.y && an.x >= an.z) {
    u = uc.weatherRotX.xy + mzRotate2(dScaled.yz, vec2f(0.92387953, 0.38268343));
    u2 = uc.weatherRotX.zw + mzRotate2(dMacro.yz, vec2f(0.8, -0.6));
  } else if (an.y >= an.x && an.y >= an.z) {
    u = uc.weatherRotY.xy + mzRotate2(dScaled.zx, vec2f(0.70710678, -0.70710678));
    u2 = uc.weatherRotY.zw + mzRotate2(dMacro.zx, vec2f(-0.6, 0.8));
  } else {
    u = uc.weatherRotZ.xy + mzRotate2(dScaled.xy, vec2f(0.38268343, 0.92387953));
    u2 = uc.weatherRotZ.zw + mzRotate2(dMacro.xy, vec2f(0.6, 0.8));
  }
  let raw = ucSampleWeather(u, lod).rg;
  let macroRaw = ucSampleWeather(u2, macroLod).rg;
  let mwS = ucBuildMacroWeather(effCov, regime, isLargeDeck, crit, rampW, ruffleSpan, macroPot, raw, macroRaw, gCtx.macroA.z);
  return ucApplyGlobalHydroToMacro(mwS, gCtx.hydroMod);
}

// --- Analytic hero-VDB cell lookup shared by volume field marching and composite ground shadows ---

fn ucHashCell2(cellId: vec2i, faceId: u32) -> vec4f {
  let cx = u32(cellId.x & 1023);
  let cy = u32(cellId.y & 1023);
  var h0 = (cx * 73856093u) ^ (cy * 19349663u) ^ (faceId * 83492791u) ^ 0x9e3779b9u;
  h0 = (h0 ^ (h0 >> 16u)) * 0x45d9f3bu;
  h0 = (h0 ^ (h0 >> 16u)) * 0x45d9f3bu;
  h0 = h0 ^ (h0 >> 16u);
  var h1 = h0 * 1664525u + 1013904223u;
  h1 = (h1 ^ (h1 >> 15u)) * 0x2c1b3c6du;
  var h2 = h1 * 2246822519u + 3266489917u;
  h2 = (h2 ^ (h2 >> 13u)) * 0x27d4eb2du;
  var h3 = h2 * 747796405u + 2891336453u;
  h3 = (h3 ^ (h3 >> 16u)) * 277803737u;
  let inv = 1.0 / 4294967296.0;
  return vec4f(f32(h0) * inv, f32(h1) * inv, f32(h2) * inv, f32(h3) * inv);
}

struct UcHeroFace {
  frac2: vec2f,
  delta2: vec2f,
  baseId2: vec2f,
  light2: vec2f,
  faceId: u32,
  faceAxis: u32,
  domW: f32,
};

fn ucResolveHeroFace(surfDelta: vec3f, n: vec3f, lightDir: vec3f) -> UcHeroFace {
  let an = abs(n);
  if (an.x >= an.y && an.x >= an.z) {
    let domW = smoothstep(0.02, 0.16, an.x - max(an.y, an.z));
    return UcHeroFace(
      uc.vdbCellFrac.yz,
      surfDelta.yz,
      uc.vdbCellOrigin.yz,
      lightDir.yz,
      select(1u, 0u, n.x >= 0.0),
      0u,
      domW
    );
  }
  if (an.y >= an.x && an.y >= an.z) {
    let domW = smoothstep(0.02, 0.16, an.y - max(an.x, an.z));
    return UcHeroFace(
      uc.vdbCellFrac.zx,
      surfDelta.zx,
      uc.vdbCellOrigin.zx,
      lightDir.zx,
      select(3u, 2u, n.y >= 0.0),
      1u,
      domW
    );
  }
  let domW = smoothstep(0.02, 0.16, an.z - max(an.x, an.y));
  return UcHeroFace(
    uc.vdbCellFrac.xy,
    surfDelta.xy,
    uc.vdbCellOrigin.xy,
    lightDir.xy,
    select(5u, 4u, n.z >= 0.0),
    2u,
    domW
  );
}

fn ucHeroTileHeightScale(tIdx: u32) -> f32 {
  // Matches exact native horizontal:vertical simulation proportions:
  //   - When 16-tile 4x4 Nubis^3 NVDF atlas is loaded: exact measured height/width per archetype (0.38..0.66)
  //   - Legacy 4-tile 2x2 RG8 fallback: Disney + Phoenix Cumulus_A/B/C
  if (ucHasNubis16Atlas()) {
    switch (tIdx) {
      case 0u: { return 0.44; }  // JangaFX_02_OverhangCitadel (aspect 2.77)
      case 1u: { return 0.43; }  // JangaFX_03_SweepingTower (aspect 2.86)
      case 2u: { return 0.60; }  // Disney_WDAS_Massif (aspect 1.82)
      case 3u: { return 0.62; }  // Guerrilla_StormbirdCloud (aspect 1.82)
      case 4u: { return 0.44; }  // JangaFX_05_GiantBillowDome (aspect 2.86)
      case 5u: { return 0.45; }  // JangaFX_08_CanyonBastion (aspect 2.72)
      case 6u: { return 0.47; }  // JangaFX_09_TwinCrownSpire (aspect 2.58)
      case 7u: { return 0.49; }  // Guerrilla_ParkouringCloud (aspect 2.35)
      case 8u: { return 0.39; }  // JangaFX_01_SteppedRidge (aspect 3.04)
      case 9u: { return 0.40; }  // JangaFX_06_TwinTurretArch (aspect 2.97)
      case 10u: { return 0.43; } // JangaFX_07_FlatBaseFleet (aspect 2.65)
      case 11u: { return 0.38; } // JangaFX_04_WindShearedBank (aspect 3.22)
      case 12u: { return 0.38; } // JangaFX_10_FloatingBridge (aspect 3.28)
      case 13u: { return 0.65; } // Phoenix_Cumulus_A (aspect 1.57)
      case 14u: { return 0.56; } // Phoenix_Anvil_Cloud (aspect 1.89)
      default: { return 0.66; }  // CGHEVEN_Hero_Congestus (aspect 1.53)
    }
  }
  if (tIdx == 0u) {
    return 0.84;
  }
  if (tIdx == 2u) {
    return 0.72;
  }
  if (tIdx == 3u) {
    return 1.00;
  }
  return 0.94;
}

fn ucEffectiveVdbWeight() -> f32 {
  let altFade = 1.0 - smoothstep(11000.0, 22000.0, max(0.0, uc.cameraUp.w));
  return uc.cloudExtra.y * select(0.0, 1.0, uc.vdbCellOrigin.w > 0.5) * altFade;
}

fn ucHeroHalfSpanLayer(hBx: f32, layerId: u32) -> f32 {
  if (ucHasNubis16Atlas()) {
    return select(mix(0.41, 0.492, hBx), mix(0.40, 0.488, hBx), layerId == 1u);
  }
  return mix(0.32, 0.45, hBx);
}

// Mesoscale synoptic clustering cap shared identically across ucSampleVdbHero, ucHeroUpperSkip,
// and ucHeroEnvelopeActiveWithCtx: high density inside weather-map cloud mountain ranges,
// while local_weather.png continents carve wide open blue/golden sky canyons between ranges!
fn ucHeroCellSpawnCapLayer(cid: vec2i, layerId: u32, targetCov: f32) -> f32 {
  let cidF = vec2f(f32(cid.x), f32(cid.y));
  let covScale = smoothstep(0.06, 0.48, targetCov);
  if (layerId == 1u) {
    let wave1 = 0.5 + 0.5 * sin(cidF.x * 0.37 - cidF.y * 0.41 + 1.35 * cos(cidF.x * 0.19 + cidF.y * 0.31));
    return mix(0.46, 0.88, smoothstep(0.18, 0.74, wave1)) * covScale;
  }
  let clusterWave = 0.5 + 0.5 * sin(cidF.x * 0.43 + cidF.y * 0.29 + 1.45 * cos(cidF.x * 0.21 - cidF.y * 0.37));
  if (ucHasNubis16Atlas()) {
    return mix(0.56, 0.94, smoothstep(0.16, 0.72, clusterWave)) * covScale;
  }
  return mix(0.24, 0.58, smoothstep(0.22, 0.80, clusterWave));
}

fn ucHeroCellSpawnCap(cid: vec2i) -> f32 {
  return ucHeroCellSpawnCapLayer(cid, 0u, 0.6);
}

// Per-cell deterministic tile selector (constant within each cell so no cloud ever splits across weather isolines).
// Supports both 16-tile Nubis^3 NVDF atlas (4 archetypes x 4 variants) and legacy 4-tile RG8 fallback.
fn ucHeroSelectTileLayer(hA_w: f32, hB_z: f32, layerId: u32) -> u32 {
  let r = fract(hA_w * 17.31 + hB_z * 5.71 + f32(layerId) * 0.371);
  if (ucHasNubis16Atlas()) {
    if (layerId == 0u) {
      // Layer 0 (Colossal Citadels & Giant Baroque Boulders): weighted toward tall overhanging sculptures (T00..T07, T13..T15).
      let idx = u32(min(15.0, floor(r * 16.0)));
      if (idx == 8u) { return 2u; }   // extra Disney WDAS massif
      if (idx == 10u) { return 3u; }  // extra Guerrilla StormbirdCloud
      if (idx == 11u) { return 15u; } // extra CGHEVEN Hero Congestus
      if (idx == 12u) { return 0u; }  // extra JangaFX_02 Overhang Citadel
      return idx;
    }
    // Layer 1 (Staggered Mid/Low 3D Cumuli, Ridges & Floating Bridges): rich variety across T04..T12 + Parkouring + JangaFX_02/03!
    let idx1 = u32(min(11.0, floor(r * 12.0)));
    return select(idx1 + 4u, select(0u, select(1u, 7u, idx1 == 11u), idx1 >= 10u), idx1 >= 9u);
  }
  return u32(min(3.0, floor(r * 4.0)));
}

fn ucHeroSelectTile(hA_w: f32, hB_z: f32) -> u32 {
  return ucHeroSelectTileLayer(hA_w, hB_z, 0u);
}

// Real-weather convective archetype gate in [0, 1] (zero extra texture fetches, reuses ray-cached UcGlobalLowCtx):
// Returns 1.0 for convective analytic presets while suppressing isolated VDB mushrooms on stratocumulus/stratus decks.
fn ucHeroConvectiveGate(tIdx: u32, gCtx: UcGlobalLowCtx) -> f32 {
  if (!UC_ENABLE_GLOBAL_DRIVE || uc.globalCloud.x < 0.5 || uc.globalCloud.z < 0.5) {
    let regime = select(i32(uc.lowRegime.x + 0.5), 0, UC_HUMILIS_ONLY);
    if (regime == 3 || regime == 5) {
      return 0.0;
    }
    return 1.0;
  }
  let synEyeGuard = uc.synopticD.w > 0.5;
  let covW = smoothstep(select(0.14, 0.46, synEyeGuard), select(0.42, 0.80, synEyeGuard), gCtx.macroA.x);
  if (covW <= 0.004) {
    return 0.0;
  }
  let conv = max(0.0, gCtx.macroA.z);
  let tileTier = select(tIdx, tIdx & 3u, ucHasNubis16Atlas());
  let lo = select(select(0.14, 0.30, tileTier == 1u), 0.46, tileTier == 2u);
  let hi = select(select(0.42, 0.60, tileTier == 1u), 0.76, tileTier == 2u);
  return covW * smoothstep(lo, hi, conv);
}

// Fast SFU-free approximation of mix(0.62, 0.04, pow(clamp(cov, 0, 1), 0.72)) (max error < 0.01).
fn ucHeroSpawnThresh(targetCov: f32) -> f32 {
  let tc = clamp(targetCov, 0.0, 1.0);
  return mix(0.62, 0.04, mix(tc, sqrt(tc), 0.56));
}

fn ucHeroDeckGateLayer(cellDeck: f32, targetCov: f32, layerId: u32) -> f32 {
  let spawnThresh = ucHeroSpawnThresh(targetCov);
  if (ucHasNubis16Atlas()) {
    let lo = max(0.06, spawnThresh - select(0.12, 0.08, layerId == 1u));
    let hi = lo + 0.17;
    return smoothstep(lo, hi, cellDeck);
  }
  return smoothstep(spawnThresh + 0.04, spawnThresh + 0.18, cellDeck);
}

// Shared hero vertical bounds helper (100% locked across ucHeroEnvelopeActiveWithCtx, ucSampleVdbHero, and ucHeroUpperSkip):
// enforces true native physical aspect ratio per tile so NO cloud ever stretches into a vertical pillar, while creating
// authentic Horizon Forbidden West multi-altitude cloud canyons (low fleets + floating mid-level clouds + colossal citadels).
fn ucHeroBoundsLayerM(
  tIdx: u32,
  hBx: f32,
  hBz: f32,
  hBw: f32,
  vdbW: f32,
  invCell: f32,
  surfDist: f32,
  layerId: u32
) -> vec2f {
  let farHeightCalm = mix(1.0, 0.82, smoothstep(42000.0, 92000.0, surfDist));
  if (ucHasNubis16Atlas()) {
    let hOverW = ucHeroTileHeightScale(tIdx);
    let halfSpan = ucHeroHalfSpanLayer(hBx, layerId);
    if (layerId == 1u) {
      // Layer 1: exact sqrt(5) rotated Gaussian-integer lattice (~3.40 km cells -> 2.7..3.3 km wide 3D clouds)
      // Split across low cumulus companions (55%) AND floating mid-altitude overhanging clouds (45%)!
      let widthM1 = (2.0 * halfSpan) / max(1e-7, invCell * 2.23606798);
      let physH1 = clamp(widthM1 * hOverW * mix(0.90, 1.18, hBw) * farHeightCalm, 900.0, 2350.0);
      let isFloatingMid = hBz >= 0.55;
      let base1 = select(
        uc.shell.x + mix(-40.0, 340.0, hBz / 0.55),
        uc.shell.x + mix(820.0, 1850.0, (hBz - 0.55) / 0.45),
        isFloatingMid
      );
      let top1 = min(ucCloudTopAlt(), base1 + physH1);
      return vec2f(base1, max(base1 + 350.0, top1));
    }
    // Layer 0: colossal 6.2..7.5 km wide Hero Cloud Citadels & Giant Baroque Cumulus Massifs forming sweeping ranges
    let widthM0 = (2.0 * halfSpan) / max(1e-7, invCell);
    let physH0 = clamp(widthM0 * hOverW * mix(0.92, 1.16, hBw) * farHeightCalm, 1600.0, 4450.0);
    let base0 = uc.shell.x + mix(-40.0, 420.0, hBz);
    let top0 = min(ucCloudTopAlt(), base0 + physH0 * mix(0.80, 1.06, clamp(vdbW, 0.0, 1.0)));
    return vec2f(base0, max(base0 + 700.0, top0));
  }
  let halfSpan = mix(0.32, 0.45, hBx);
  let widthM = (2.0 * halfSpan) / max(1e-7, invCell);
  let nativeHOverW = ucHeroTileHeightScale(tIdx) * 0.68;
  let maxPhysicalH = widthM * nativeHOverW;
  let desiredTop = uc.shell.y + mix(0.22, 0.96, hBw) * farHeightCalm * ucHeroTileHeightScale(tIdx) * (1450.0 * vdbW);
  let floorBase = uc.shell.x + mix(-20.0, 260.0, hBz);
  let heroH = clamp(desiredTop - floorBase, 950.0, max(1250.0, maxPhysicalH));
  let heroBase = max(floorBase, desiredTop - heroH);
  let heroTop = min(ucCloudTopAlt(), heroBase + heroH);
  return vec2f(heroBase, heroTop);
}

fn ucHeroBoundsM(tIdx: u32, hBx: f32, hBz: f32, hBw: f32, vdbW: f32, invCell: f32, surfDist: f32) -> vec2f {
  return ucHeroBoundsLayerM(tIdx, hBx, hBz, hBw, vdbW, invCell, surfDist, 0u);
}

// Fast 1-cell non-overlapping analytic bounding check per layer (ZERO 3D texture reads).
// Evaluates Layer 0 (colossal citadels) and Layer 1 (rotated 3.4 km staggered mid/low clouds) identically to ucSampleVdbHero.
fn ucHeroEnvelopeLayer(
  f: UcHeroFace,
  h: f32,
  surfDist: f32,
  targetCov: f32,
  vdbW: f32,
  gCtx: UcGlobalLowCtx,
  layerId: u32
) -> f32 {
  let invCell = uc.vdbCellFrac.w;
  let p0 = f.frac2 + f.delta2 * invCell;
  let isL1 = layerId == 1u;
  // Exact Gaussian integer matrix M2 = [[2, -1], [1, 2]] (det=5, 26.565 deg rotation, 100% Float64-locked mod 1024!).
  let p = select(p0, vec2f(2.0 * p0.x - p0.y, p0.x + 2.0 * p0.y), isL1);
  let cell = floor(p);
  let b0 = vec2i(f.baseId2);
  let baseInt = select(b0, vec2i(2 * b0.x - b0.y, b0.x + 2 * b0.y), isL1);
  let cid = (baseInt + vec2i(cell)) & vec2i(1023);
  let saltFace = select(f.faceId, f.faceId ^ 19u, isL1);
  let hA = ucHashCell2(cid, saltFace);
  if (hA.w > ucHeroCellSpawnCapLayer(cid, layerId, targetCov)) {
    return 0.0;
  }
  let hB = ucHashCell2(cid + vec2i(317, 613), saltFace ^ 7u);
  let halfSpan = ucHeroHalfSpanLayer(hB.x, layerId);
  let jitterSpan = max(0.014, 0.985 - 2.0 * halfSpan);
  let center = cell + vec2f(0.5) + (hA.xy - vec2f(0.5)) * jitterSpan;
  let diff = p - center;
  let maxR = halfSpan * 0.97;
  let d2 = dot(diff, diff);
  if (d2 >= maxR * maxR) {
    return 0.0;
  }
  let tIdx = ucHeroSelectTileLayer(hA.w, hB.z, layerId);
  let weatherConvW = ucHeroConvectiveGate(tIdx, gCtx);
  if (weatherConvW <= 0.004) {
    return 0.0;
  }
  let hBounds = ucHeroBoundsLayerM(tIdx, hB.x, hB.z, hB.w, vdbW, invCell, surfDist, layerId);
  if (h <= hBounds.x || h >= hBounds.y) {
    return 0.0;
  }
  let centerP0 = select(center, vec2f(2.0 * center.x + center.y, -center.x + 2.0 * center.y) * 0.2, isL1);
  let centerDelta2 = (centerP0 - f.frac2) / invCell;
  let cellDeck = ucSampleFaceDeckAt(centerDelta2, f.faceAxis);
  let deckGate = ucHeroDeckGateLayer(cellDeck, targetCov, layerId);
  if (deckGate <= 0.004) {
    return 0.0;
  }
  let radialSoft = smoothstep(maxR, maxR * 0.18, sqrt(d2));
  let distFade = 1.0 - smoothstep(select(58000.0, 38000.0, isL1), select(90000.0, 62000.0, isL1), surfDist);
  return radialSoft * radialSoft * deckGate * weatherConvW * f.domW * distFade;
}

fn ucHeroEnvelopeActiveWithCtx(surfDelta: vec3f, n: vec3f, h: f32, distM: f32, gCtx: UcGlobalLowCtx) -> f32 {
  let vdbW = ucEffectiveVdbWeight();
  if (vdbW <= 0.001 || distM >= 104000.0 || h < uc.shell.x - 100.0 || h > ucCloudTopAlt()) {
    return 0.0;
  }
  let targetCov = gCtx.macroA.x;
  if (targetCov <= 0.04) {
    return 0.0;
  }
  let f = ucResolveHeroFace(surfDelta, n, vec3f(0.0, 1.0, 0.0));
  if (f.domW <= 0.002) {
    return 0.0;
  }
  let surfDist = length(surfDelta);
  var env = ucHeroEnvelopeLayer(f, h, surfDist, targetCov, vdbW, gCtx, 0u);
  if (ucHasNubis16Atlas() && surfDist < 62000.0) {
    env = max(env, ucHeroEnvelopeLayer(f, h, surfDist, targetCov, vdbW, gCtx, 1u));
  }
  return env;
}

fn ucHeroEnvelopeActive(surfDelta: vec3f, n: vec3f, h: f32, distM: f32) -> f32 {
  var gCtx = ucDefaultGlobalLowCtx();
  if (UC_ENABLE_GLOBAL_DRIVE && uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5) {
    gCtx = ucFetchGlobalLowCtx(n);
  }
  return ucHeroEnvelopeActiveWithCtx(surfDelta, n, h, distM, gCtx);
}

// --- High-altitude conformal Mercator UV, Rossby flow, ISSR patch field & shadow transmittance ---

// Exact world-locked conformal Mercator UV (+East -> U, +South -> V, matching UE 5.9 +X/+Y 1:1).
fn ucHighUe59Uv(surfD: vec3f, phaseVec: vec4f) -> vec2f {
  let dE = dot(surfD, uc.localEast.xyz);
  let dS = -dot(surfD, uc.localNorth.xyz);
  let locScale = phaseVec.z * clamp(1.0 - 0.5 * uc.localNorth.w * dS, 0.72, 1.38);
  return phaseVec.xy + vec2f(dE, dS) * (locScale * phaseVec.w);
}

// Strictly divergence-free (C-infinity analytic periodic streamfunction) curved Rossby jet-stream flow.
fn ucHighJetStream(mUv: vec2f, curlMetres: f32) -> vec4f {
  let curlNorm = clamp(curlMetres * (1.0 / 320.0), 0.0, 1.4);
  let a = mUv.x * 6.2831853;
  let b = mUv.y * 6.2831853;
  let p1 = b + 0.65 * cos(a);
  let c1 = cos(p1);
  let p2 = a - b + 0.85;
  let c2 = cos(p2);
  let p3 = 2.0 * a + b - 0.55;
  let s3 = sin(p3);
  let p4 = a + 2.0 * b + 1.40;
  let c4 = cos(p4);
  let dPsiDb = 0.52 * c1 - 0.28 * c2 - 0.16 * s3 + 0.24 * c4;
  let dPsiDa = -0.338 * sin(a) * c1 + 0.28 * c2 - 0.32 * s3 + 0.12 * c4;
  let flow = vec2f(dPsiDb, -dPsiDa);
  let warpUv = flow * (0.095 * curlNorm);
  let shearRaw = vec2f(0.92, 0.34) + flow * 0.48;
  let shearLen = max(1e-4, length(shearRaw));
  return vec4f(warpUv.x, warpUv.y, shearRaw.x / shearLen, shearRaw.y / shearLen);
}

// Torus-periodic 2D integer cell hash in [0, 1)^3 (100% seamless wrap across the entire Earth).
fn ucHighCellHash3(cell: vec2i, period: vec2i, seed: f32) -> vec3f {
  let wx = ((cell.x % period.x) + period.x) % period.x;
  let wy = ((cell.y % period.y) + period.y) % period.y;
  let p = vec3f(f32(wx), f32(wy), seed);
  let q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  let d = q + dot(q, q.yzx + vec3f(33.33));
  return fract((d.xxy + d.yzz) * d.zyx);
}

// Two-octave diffeomorphic wind-flow warp for organic ISSR cloud-patch silhouettes.
fn ucHighIssrWarp(mUv: vec2f, seed: f32, amp: f32) -> vec2f {
  let off = vec2f(seed * 0.13, seed * 0.29);
  let w0 = ucSampleTurbulence(mUv * 1.15 + off, 3.8).rg - vec2f(0.5);
  let w1 = ucSampleTurbulence(mUv * 3.25 - off * 1.7, 3.2).rg - vec2f(0.5);
  return (w0 * 1.18 + w1 * 0.24) * amp;
}

// Monotonic mesoscale Ice Supersaturated Region (ISSR) coherent patch potential in [0, 1].
fn ucHighIssrPatchField(mUv: vec2f, gridN: vec2f, seed: f32, warpAmp: f32) -> f32 {
  let period = vec2i(i32(gridN.x + 0.5), i32(gridN.y + 0.5));
  let p = (mUv + ucHighIssrWarp(mUv, seed, warpAmp)) * gridN;
  let baseCell = vec2i(floor(p));
  let f = fract(p);

  var phi = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let cell = baseCell + vec2i(dx, dy);
      let h = ucHighCellHash3(cell, period, seed);
      let h2 = ucHighCellHash3(cell, period, seed + 17.3);
      let center = vec2f(f32(dx), f32(dy)) + vec2f(0.24, 0.24) + h.xy * 0.52;
      let rel = f - center;

      let tilt = (h.z - 0.5) * 0.34;
      let rx = rel.x + rel.y * tilt;
      let ry = rel.y - rel.x * (tilt * 0.32);
      let rad = mix(0.72, 0.96, h2.x);
      let aspect = mix(0.88, 1.10, h2.y);
      let dist2 = (rx * rx) / (rad * rad) + (ry * ry) / (rad * rad * aspect * aspect);
      if (dist2 < 1.0) {
        let wx = f32(((cell.x % period.x) + period.x) % period.x);
        let wy = f32(((cell.y % period.y) + period.y) % period.y);
        let rank = fract(wx * 0.38196601 + wy * 0.75487767 + seed * 0.193);
        let peak = 0.30 + 0.70 * rank;
        let t = 1.0 - sqrt(dist2);
        let hill = peak * t * t * (3.0 - 2.0 * t);
        let k = min(0.14, min(phi, hill) * 1.5);
        phi = select(max(phi, hill), mzSmoothMax(phi, hill, k), k > 1e-4);
      }
    }
  }
  return clamp(phi, 0.0, 1.0);
}

// Convert smooth ISSR patch potential `phi` + user coverage `cov` into an intact-patch envelope in [0, 1].
fn ucHighPatchCoverageMask(phi: f32, cov: f32) -> f32 {
  if (cov <= 0.002) {
    return 0.0;
  }
  if (cov >= 0.95) {
    return 1.0;
  }
  let cNorm = clamp(cov / 0.95, 0.0, 1.0);
  let crit = mix(0.88, -0.04, pow(cNorm, 0.88));
  let edgeW = mix(0.22, 0.34, cNorm);
  let mask = smoothstep(crit, crit + edgeW, phi);
  return mix(mask, 1.0, smoothstep(0.84, 0.95, cov));
}

// High-resolution 3D-feathered perimeter dissolve strictly along the outer margin of a coherent ISSR patch.
fn ucHighApplyPatchEnvelope3D(rawTau: f32, patchEnv: f32, tauNormScale: f32, detailFbm: f32) -> f32 {
  if (patchEnv >= 0.999) {
    return rawTau;
  }
  if (patchEnv <= 0.001 || rawTau <= 0.0) {
    return 0.0;
  }
  let normT = clamp(rawTau / max(0.05, tauNormScale), 0.0, 1.0);
  let edgeZone = pow(patchEnv, 0.85) * (1.0 - patchEnv) * 3.60;
  let wispShift = (detailFbm - 0.48) * 0.56 + (normT - 0.36) * 0.32;
  let organic = clamp(patchEnv + wispShift * edgeZone, 0.0, 1.0);
  let feather = smoothstep(0.05, 0.94, organic);
  return rawTau * mix(feather, patchEnv, patchEnv * patchEnv * 0.58);
}

// Unified coherent mid-layer synoptic ISSR patch envelope + broad synoptic frontal species weights.
fn ucHighSynopticMidState(mUv: vec2f, covMid: f32) -> vec4f {
  let phiMid = ucHighIssrPatchField(mUv, vec2f(3.0, 4.0), 3.1, 0.125);
  let envMid = ucHighPatchCoverageMask(phiMid, covMid);
  if (envMid <= 0.002) {
    return vec4f(0.0);
  }
  let sw = ucSampleWeather(mUv * 0.72 + vec2f(0.17, 0.31), 4.6);
  let sw2 = ucSampleTurbulence(mUv * 0.55 - vec2f(0.23, 0.11), 4.2);
  let frontBand = 0.5 + 0.5 * sin(mUv.y * 6.2831853 + (sw2.r - 0.5) * 2.4);
  let rawBank = smoothstep(0.38, 0.82, frontBand * 0.62 + sw.r * 0.50);
  let rawWave = smoothstep(0.56, 0.88, sw.g * 0.72 + (1.0 - frontBand) * 0.36) * (1.0 - smoothstep(0.22, 0.64, rawBank));
  let rawSea = max(0.18, 1.0 - rawBank * 0.72 - rawWave * 0.68);
  let invS = 1.0 / max(1e-4, rawSea + rawBank + rawWave);
  return vec4f(envMid, rawSea * invS, rawBank * invS, rawWave * invS);
}

// Fast 2x2 nearest-cell ISSR shadow envelope for low-cloud & ground sunlight coupling.
fn ucHighShadowPatchEnv(mUv: vec2f, gridN: vec2f, seed: f32, cov: f32) -> f32 {
  if (cov <= 0.002) {
    return 0.0;
  }
  if (cov >= 0.95) {
    return 1.0;
  }
  let period = vec2i(i32(gridN.x + 0.5), i32(gridN.y + 0.5));
  let w0 = ucSampleTurbulence(mUv * 1.15 + vec2f(seed * 0.13, seed * 0.29), 4.2).rg - vec2f(0.5);
  let p = (mUv + w0 * 0.12) * gridN;
  let baseCell = vec2i(floor(p - vec2f(0.5)));
  let f = p - vec2f(baseCell);
  var phi = 0.0;
  for (var dy = 0; dy <= 1; dy++) {
    for (var dx = 0; dx <= 1; dx++) {
      let cell = baseCell + vec2i(dx, dy);
      let h = ucHighCellHash3(cell, period, seed);
      let center = vec2f(f32(dx), f32(dy)) + vec2f(0.24, 0.24) + h.xy * 0.52;
      let rel = f - center;
      let dist2 = dot(rel, rel) * (1.0 / 0.78);
      if (dist2 < 1.0) {
        let wx = f32(((cell.x % period.x) + period.x) % period.x);
        let wy = f32(((cell.y % period.y) + period.y) % period.y);
        let rank = fract(wx * 0.38196601 + wy * 0.75487767 + seed * 0.193);
        let peak = 0.30 + 0.70 * rank;
        let t = 1.0 - sqrt(dist2);
        phi = max(phi, peak * t * t * (3.0 - 2.0 * t));
      }
    }
  }
  return ucHighPatchCoverageMask(phi, cov);
}

// C-infinity analytic planetary-scale Rossby ISSR moisture ribbon for upper-troposphere cirrus (`packMode == 8`).
fn ucHighCirrusMoisture(mUv: vec2f) -> f32 {
  let a = mUv * 6.28318530718;
  let w1 = 0.5 + 0.5 * sin(a.x * 2.0 + a.y * 2.0 + 0.5 + 0.65 * sin(a.x * 2.0 - a.y * 3.0 + 1.1));
  let w2 = 0.5 + 0.5 * cos(a.x * 3.0 - a.y * 2.0 + 2.3 + 0.50 * sin(a.y * 3.0 + 0.4));
  let w3 = 0.5 + 0.5 * sin(a.x * 1.0 - a.y * 2.0 - 1.2);
  return clamp(w1 * 0.50 + w2 * 0.32 + w3 * 0.18, 0.0, 1.0);
}

// Ultra-fast mip-4.0 overlying curved-shell sunlight transmittance aggregated across all active shells (CM + CH).
fn ucHighSunTransmittance(relPos: vec3f, hM: f32, up: vec3f, lightDir: vec3f) -> f32 {
  if (uc.highFlags.y < 0.5 || uc.highFlags.w < 0.5) {
    return 1.0;
  }
  let muL = dot(up, lightDir);
  let sunGate = smoothstep(-0.025, 0.055, muL);
  if (sunGate <= 0.002) {
    return 1.0;
  }
  let orbFade = ucHighOrbitalFade();
  if (orbFade <= 0.002) {
    return 1.0;
  }
  var totalTau = 0.0;
  for (var sh = 0u; sh < UC_SHELL_COUNT; sh++) {
    let shell = uc.shells[sh];
    if (!ucShellIsActive(shell)) {
      continue;
    }
    let hShell = shell.geom.x;
    if (hM >= hShell - 120.0) {
      continue;
    }
    let dtSun = min((hShell - hM) / max(0.16, muL), 65000.0);
    let pSh = relPos + lightDir * dtSun;
    let shUp = ucUnitUpAt(pSh);
    let shPoleW = ucPolarBlend(shUp);
    let shSurfD = ucSurfaceDelta(pSh, hShell - uc.cameraUp.w);
    let uv0 = ucShellMercUv(shSurfD, shell);
    let uv0P = ucShellPolarUv(shSurfD, shell);
    let rot45 = ucShellHasFlag(shell, UC_SHELL_FLAG_ROT45);
    let sUv = select(uv0, vec2f(uv0.x + uv0.y, uv0.y - uv0.x), rot45);
    let sUvP = select(uv0P, vec2f(uv0P.x + uv0P.y, uv0P.y - uv0P.x), rot45);
    let tex = ucShellSampleTex(shell.scale.w, sUv, sUvP, shPoleW, 4.0);
    let mUv = ucShellEffectiveMacroUv(shSurfD, shell, shPoleW);
    let isIce = ucShellHasFlag(shell, UC_SHELL_FLAG_ICE_PHASE);
    let gSh = ucShellGlobalFetch(shUp, shell.geom.y, isIce);
    let effCov = gSh.x;
    let kernel = i32(shell.geom.w + 0.5);
    let gain = shell.geom.z * shell.optics.w;

    var layerTau = 0.0;
    if (kernel == UC_SHELL_KERNEL_SYNOPTIC_MIXED) {
      let envMid = ucHighShadowPatchEnv(mUv, shell.macroMerc.zw, shell.macroCtrl.x, effCov);
      let seaT = (tex.r * tex.r) * shell.optics.x * 0.48;
      let bankT = (tex.g * tex.g) * shell.optics.y * 0.78;
      let waveT = max(0.0, (tex.b * tex.b) * shell.optics.z - 0.045) * 0.28;
      var asBaseT = 0.0;
      if (UC_ENABLE_GLOBAL_DRIVE && uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5 && effCov > 0.42) {
        let hydroNorm = mix(0.28, 1.42, clamp(gSh.y, 0.0, 1.48) / 1.48);
        asBaseT = pow(smoothstep(0.42, 0.94, effCov), 1.30) * 0.62 * hydroNorm;
      }
      layerTau = (seaT + bankT + waveT + asBaseT) * envMid * gain;
    } else if (kernel == UC_SHELL_KERNEL_FEATHERED_PLUMES) {
      let synRHi = ucHighCirrusMoisture(mUv * 0.55 + vec2f(0.14, 0.29));
      let synSpan = smoothstep(0.0, 0.20, effCov) * (1.0 - smoothstep(0.84, 1.0, effCov));
      let covLoc = clamp(effCov + (synRHi - 0.50) * 0.30 * synSpan, 0.0, 1.0);
      let rG = mzRemap(tex.r, mix(0.46, 0.0, smoothstep(0.04, 0.36, covLoc)), 1.0) * smoothstep(0.01, 0.14, covLoc);
      let gG = mzRemap(tex.g, mix(0.52, 0.0, smoothstep(0.32, 0.68, covLoc)), 1.0) * smoothstep(0.28, 0.44, covLoc);
      let veilGrow = pow(smoothstep(0.34, 0.86, covLoc), 1.35);
      let spineT = (rG * rG) * shell.optics.x + (gG * gG) * shell.optics.y;
      let veilT = (tex.b * tex.b) * shell.optics.z * veilGrow + pow(smoothstep(0.78, 1.0, covLoc), 1.75) * shell.optics.z * 1.1;
      layerTau = (spineT * 0.62 + veilT * 0.42) * gain * 0.48;
    } else if (kernel == UC_SHELL_KERNEL_ICE_VEIL) {
      let env = ucHighShadowPatchEnv(mUv, shell.macroMerc.zw, shell.macroCtrl.x, effCov);
      let chVal = ucShellPickChannel(tex, shell.vertical.w);
      let cut = select(0.022, 0.0, shell.macroCtrl.y > 0.01);
      let normCh = select(chVal, clamp((chVal - shell.macroCtrl.y) * 1.25, 0.0, 1.0), shell.macroCtrl.y > 0.01);
      layerTau = max(0.0, (normCh * normCh) * shell.optics.x - cut) * env * gain * 0.45;
    } else {
      let env = ucHighShadowPatchEnv(mUv, shell.macroMerc.zw, shell.macroCtrl.x, effCov);
      let chVal = ucShellPickChannel(tex, shell.vertical.w);
      layerTau = (chVal * chVal) * shell.optics.x * env * gain;
    }

    let orbShHighW = ucGlobalOrbitalMacroWeight(length(shSurfD));
    if (UC_ENABLE_GLOBAL_DRIVE && orbShHighW > 0.005 && uc.globalCloud.z < 0.5) {
      let stShH = ucSampleGlobalState(shUp, 2.2);
      let satShH = smoothstep(0.05, 0.52, select(stShH.g, stShH.b, isIce));
      layerTau *= mix(1.0, satShH, orbShHighW);
    }
    totalTau += layerTau;
  }
  totalTau *= orbFade;
  let airSun = min(1.0 / sqrt(muL * muL + 0.05), 3.8);
  let rawT = clamp(exp(-totalTau * airSun * 1.18), 0.30, 1.0);
  return mix(1.0, rawT, sunGate);
}

// Ultra-light 1-tap macro low-cloud coverage helper shared by march overcast occlusion and curved-shell coupling
// (1 weather texture fetch + analytic macro wave, ZERO triplanar loop / turbulence / 3D textures).
fn ucFarDeckCoverage(qFar: vec3f, dhFar: f32, gCtx: UcGlobalLowCtx) -> f32 {
  let n = ucUnitUpAt(qFar);
  let targetCov = gCtx.macroA.x;
  let surfD = ucSurfaceDelta(qFar, dhFar);
  let effCov = clamp(targetCov * ucLowHorizonFade(surfD, targetCov), 0.0, 1.0);
  if (effCov <= 0.04) {
    return 0.0;
  }
  let an = abs(n);
  var faceAxis = 2u;
  var delta2 = surfD.xy;
  if (an.x >= an.y && an.x >= an.z) {
    faceAxis = 0u;
    delta2 = surfD.yz;
  } else if (an.y >= an.x && an.y >= an.z) {
    faceAxis = 1u;
    delta2 = surfD.zx;
  }
  let deck = ucSampleFaceDeckAt(delta2, faceAxis);
  let regime = select(i32(uc.lowRegime.x + 0.5), 0, UC_HUMILIS_ONLY);
  if (!UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || regime >= 3)) {
    let closedCov = mix(0.62, 1.0, deck);
    if (effCov >= 0.96) {
      return closedCov;
    }
    // Defer ucLowMacroPotential (weather texture fetch + lattice) until strictly needed (effCov < 0.96).
    let macroPot = ucLowMacroPotential(surfD, n, gCtx.macroA.y, gCtx.macroA.w).x;
    let cNorm = clamp(effCov / 0.96, 0.0, 1.0);
    let cCurve = mix(cNorm, sqrt(cNorm), 0.16);
    let critLo = select(select(0.76, 0.78, regime == 4), 0.84, regime == 5);
    let crit = mix(critLo, -0.06, cCurve);
    let rampW = select(select(0.28, 0.42, regime == 4), 0.24, regime == 5);
    let ruffleSpan = select(select(0.30, 0.40, regime == 4), 0.20, regime == 5);
    let rawFar = smoothstep(crit, crit + rampW, macroPot + (deck - 0.45) * ruffleSpan);
    return mix(rawFar, closedCov, smoothstep(0.84, 0.96, effCov));
  }
  let macroPot = ucLowMacroPotential(surfD, n, gCtx.macroA.y, gCtx.macroA.w).x;
  let clustered = clamp(deck + (macroPot - 0.50) * 0.44, 0.0, 1.0);
  let convCurve = mix(effCov, effCov * effCov, 0.10);
  let thresh = mix(0.86, -0.06, convCurve);
  return mzRemap(clustered, thresh, thresh + 0.48);
}

// Ultra-lean single-layer transmittance through upper ice shell `uc.shells[1]` (CH -> CM coupling).
// Avoids inlining the multi-shell kernel loop + 2x2 Voronoi shadow field into composite fragment registers (1 texture tap).
fn ucUpperIceShellTransmittance(relPos: vec3f, hM: f32, up: vec3f, lightDir: vec3f) -> f32 {
  let shell = uc.shells[1];
  if (!ucShellIsActive(shell)) {
    return 1.0;
  }
  let hShell = shell.geom.x;
  let muL = dot(up, lightDir);
  let sunGate = smoothstep(-0.025, 0.055, muL);
  if (hM >= hShell - 120.0 || sunGate <= 0.002) {
    return 1.0;
  }
  let dtSun = min((hShell - hM) / max(0.16, muL), 65000.0);
  let pSh = relPos + lightDir * dtSun;
  let shUp = ucUnitUpAt(pSh);
  let shPoleW = ucPolarBlend(shUp);
  let shSurfD = ucSurfaceDelta(pSh, hShell - uc.cameraUp.w);
  let uv0 = ucShellMercUv(shSurfD, shell);
  let uv0P = ucShellPolarUv(shSurfD, shell);
  let rot45 = ucShellHasFlag(shell, UC_SHELL_FLAG_ROT45);
  let tex = ucShellSampleTex(
    shell.scale.w,
    select(uv0, vec2f(uv0.x + uv0.y, uv0.y - uv0.x), rot45),
    select(uv0P, vec2f(uv0P.x + uv0P.y, uv0P.y - uv0P.x), rot45),
    shPoleW,
    4.2
  );
  let chVal = ucShellPickChannel(tex, shell.vertical.w);
  let effCov = ucShellTargetCoverage(shUp, shell.geom.y, true);
  let tau = (chVal * chVal) * shell.optics.x * shell.geom.z * shell.optics.w * effCov * 0.46;
  let airSun = min(1.0 / sqrt(muL * muL + 0.05), 3.8);
  return mix(1.0, clamp(exp(-tau * airSun * 1.18), 0.34, 1.0), sunGate * ucHighOrbitalFade());
}

// Lean spherical-limb grazing transmittance through the distant low-cloud shell (CL -> CM/CH twilight shadow).
// Single face-projected weather fetch (no macro harmonic table inline), strictly skipped whenever muL >= -0.006.
fn ucLowLimbSunTransmittance(relPos: vec3f, hAltM: f32, muL: f32, lDir: vec3f) -> f32 {
  let targetCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  if (uc.highFlags.x < 0.5 || muL >= -0.006 || targetCov <= 0.05 || hAltM <= uc.shell.y + 150.0) {
    return 1.0;
  }
  let rBot = uc.planet.x;
  let rCloud = rBot + hAltM;
  let bPerp2 = rCloud * rCloud * max(0.0, 1.0 - muL * muL);
  let rLowTop = rBot + uc.shell.y;
  if (bPerp2 >= rLowTop * rLowTop) {
    return 1.0;
  }
  let rLowMid = rBot + mix(uc.shell.x, uc.shell.y, 0.62);
  let hitR2 = max(bPerp2, rLowMid * rLowMid);
  let dLow = min(max(0.0, -rCloud * muL - sqrt(max(0.0, hitR2 - bPerp2))), 260000.0);
  let qLow = relPos + lDir * dLow;
  let n = ucUnitUpAt(qLow);
  let surfD = ucSurfaceDelta(qLow, ucHeightDelta(qLow));
  let an = abs(n);
  let useX = an.x >= an.y && an.x >= an.z;
  let useY = !useX && an.y >= an.z;
  let faceAxis = select(select(2u, 1u, useY), 0u, useX);
  let delta2 = select(select(surfD.xy, surfD.zx, useY), surfD.yz, useX);
  let covLow = clamp(ucSampleFaceDeckAt(delta2, faceAxis) * targetCov * 1.45, 0.0, 1.0);
  let penDepth = smoothstep(0.0, 900.0, rLowTop - sqrt(bPerp2));
  let occ = smoothstep(0.18, 0.84, covLow) * penDepth * smoothstep(-0.006, -0.022, muL);
  return mix(1.0, 0.42, occ);
}
