// World-grid-snapped 3D Cloud Light-Field Froxel Compute Pass + Distilled Tiny MLP Multi-Scattering:
//   - Anchored to a fixed Earth-tangent world grid (snapped to integer cell multiples on CPU Float64)
//     so camera rotation, pitching, rolling, and sub-cell motion produce ZERO light swimming or flicker.
//   - Evaluates 3D local optical neighborhood once per voxel (sun short/long + Hero tower occlusion +
//     far overcast ceiling + zenith up + nadir down + lateral side walls) and invokes the 484-weight
//     Monte Carlo distilled Tiny MLP `ucEvalMultiScatterMlp`.
//   - Stores RGBA16F per voxel:
//       R = tauSunMacro  (long-range >=120 m solar optical depth including far overcast & Hero shadows)
//       G = msSunIso     (32-bounce MC distilled isotropic high-order solar multi-scattering flux ratio)
//       B = msSunFwd     (32-bounce MC distilled forward subsurface anisotropy boost)
//       A = skyVis       (32-bounce MC distilled 3D sky hemisphere escape probability; gndVis ~= 0.985 - A)
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl, unifiedCloudCommon.wgsl,
//           unifiedCloudAtmoLut.wgsl, unifiedCloudGlobalWeather.wgsl, unifiedCloudWeather.wgsl,
//           unifiedCloudField.wgsl, unifiedCloudMsMlp.wgsl.

@group(2) @binding(0) var ucLightGridOut: texture_storage_3d<rgba16float, write>;

// Ultra-lean single-sample density probe for the world-locked light grid (skips curl & fine detail,
// uses mip-filtered single-channel ucShapeTex + optional pure-2D far macro fallback).
fn ucLightGridProbeSigma(
  p: vec3f,
  dh: f32,
  h: f32,
  footprintM: f32,
  sample3d: bool,
  baseWeather: UcMacroWeather,
  reuseWeather: bool,
  convSupp: f32,
  gCtx: UcGlobalLowCtx
) -> f32 {
  if (h <= uc.shell.x + ucBaseFloorOffsetM() || h > ucCloudTopAlt() || uc.cloudShape.y <= 0.0) {
    return 0.0;
  }
  var sig = 0.0;
  if (h <= uc.shell.y) {
    sig = ucEvaluateShadowSigma(
      p, h, dh, footprintM, false, false, sample3d,
      baseWeather, reuseWeather, convSupp, gCtx
    );
  }
  if (UC_ENABLE_VDB && uc.cloudExtra.y > 0.001 && uc.vdbCellOrigin.w > 0.5) {
    let n = ucUnitUpAt(p);
    let sd = ucSurfaceDelta(p, dh);
    let heroEnv = ucHeroEnvelopeActiveWithCtx(sd, n, h, length(p), gCtx);
    if (heroEnv > 0.01) {
      let heroSig = heroEnv * (UC_PEAK_SIGMA_BASE * uc.cloudShape.y * 0.68);
      sig = max(sig, heroSig);
    }
  }
  return sig;
}

@compute @workgroup_size(8, 8, 2)
fn ucLightGridMain(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(ucLightGridOut);
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) {
    return;
  }

  let invDims = vec3f(1.0) / vec3f(dims);
  let uvw = (vec3f(gid) + vec3f(0.5)) * invDims;

  // World-locked horizontal coordinates relative to current observer on the locked anchor tangent plane.
  let spanX = 1.0 / max(1e-8, uc.lightGridAxisX.w);
  let spanY = 1.0 / max(1e-8, uc.lightGridAxisY.w);
  let uRel = (uvw.x - 0.5) * spanX + uc.lightGridOrigin.x;
  let vRel = (uvw.y - 0.5) * spanY + uc.lightGridOrigin.y;
  let heightSpan = 1.0 / max(1e-8, uc.lightGridMeta.y);
  let targetH = uc.lightGridMeta.x + uvw.z * heightSpan;

  // Reconstruct exact spherical relPos at altitude targetH above mapped bottomRadius.
  let horizVec = uc.lightGridAxisX.xyz * uRel + uc.lightGridAxisY.xyz * vRel;
  let dhH = ucHeightDelta(horizVec);
  let upH = ucUnitUpAt(horizVec);
  let relPos = horizVec + upH * (targetH - (uc.cameraUp.w + dhH));
  let dh = ucHeightDelta(relPos);
  let h = uc.cameraUp.w + dh;
  let up = ucUnitUpAt(relPos);

  let useSun = uc.sunDirLux.w > 0.0;
  let hasLight = useSun || (uc.moonDirLux.w > 0.0);
  let lightDir = select(uc.moonDirLux.xyz, uc.sunDirLux.xyz, useSun);
  let muLight = select(0.5, dot(up, lightDir), hasLight);

  if (!hasLight || uc.groundAlbedo.w < 0.5 || uc.cloudShape.x <= 0.001 || uc.cloudShape.y <= 0.001) {
    textureStore(ucLightGridOut, gid, vec4f(0.0, 0.35, 0.04, 0.96));
    return;
  }

  let surfDelta = ucSurfaceDelta(relPos, dh);
  let gCtx = ucFetchGlobalLowCtx(up);
  let cellM = uc.lightGridMeta.z;
  let baseFp = max(85.0, cellM * 0.26);
  let localWeather = ucSampleShadowWeather(surfDelta, up, baseFp, gCtx);
  let convSupp = 0.0;

  let sigmaLoc = ucLightGridProbeSigma(relPos, dh, h, baseFp, true, localWeather, true, convSupp, gCtx);

  // Horizontal sun-aligned orthonormal basis for lateral side-wall optical depth probes.
  let rawHSun = lightDir - up * muLight;
  let hSunLen = length(rawHSun);
  let hSun = select(uc.lightGridAxisX.xyz, rawHSun / max(1e-5, hSunLen), hSunLen > 1e-4);
  let hSide = normalize(cross(up, hSun));

  // 1) Sun optical depth taps matching train_ms_mlp.py calibration:
  //    - tap0 (75 m, w=120 m): near self-occlusion for MLP x0 feature only (primary ray adds real near taps!)
  //    - tap1..4 (220/540/1350/3000 m): long-range macro solar shadow stored directly in output.r!
  var tauSunShort = 0.0;
  var tauSunMacro = 0.0;
  var exitedTop = false;
  var lastH = h;
  let topAlt = ucCloudTopAlt();

  // Near tap (75 m, reuses localWeather)
  {
    let q0 = relPos + lightDir * 75.0;
    let dh0 = ucHeightDelta(q0);
    let h0 = uc.cameraUp.w + dh0;
    if (h0 > topAlt) {
      exitedTop = true;
    } else {
      lastH = h0;
      tauSunShort = ucLightGridProbeSigma(q0, dh0, h0, baseFp, true, localWeather, true, convSupp, gCtx) * 120.0;
    }
  }

  // Long taps: 220 m (w=210), 540 m (w=480), 1350 m (w=1080), 3000 m (w=2100, pure 2D macro)
  if (!exitedTop) {
    for (var s = 0u; s < 4u; s++) {
      var dM = 220.0;
      var wM = 210.0;
      if (s == 1u) {
        dM = 540.0;
        wM = 480.0;
      } else if (s == 2u) {
        dM = 1350.0;
        wM = 1080.0;
      } else if (s == 3u) {
        dM = 3000.0;
        wM = 2100.0;
      }
      let q = relPos + lightDir * dM;
      let dhQ = ucHeightDelta(q);
      let hQ = uc.cameraUp.w + dhQ;
      lastH = hQ;
      if (hQ > topAlt) {
        exitedTop = true;
        break;
      }
      if (hQ < uc.shell.x + ucBaseFloorOffsetM() - 40.0) {
        continue;
      }
      let sample3d = s < 3u;
      let reuseW = s == 0u;
      let fpQ = max(baseFp, 45.0 + dM * 0.08);
      let sigQ = ucLightGridProbeSigma(q, dhQ, hQ, fpQ, sample3d, localWeather, reuseW, convSupp, gCtx);
      let dt = sigQ * wM;
      tauSunMacro += dt;
      if (s == 0u) {
        tauSunShort += dt;
      }
      if (tauSunMacro > 28.0) {
        break;
      }
    }
  }

  // Far low-sun overcast ceiling occlusion (zero 3D fetches, captures 4-12 km low-angle overcast shading).
  if (useSun && !exitedTop && tauSunMacro < 24.0) {
    let midCloudH = mix(uc.shell.x, uc.shell.y, 0.50);
    if (h < midCloudH && lastH < uc.shell.y - 160.0 && muLight > 0.015) {
      let targetFarH = mix(uc.shell.x, uc.shell.y, 0.54);
      let dFar = clamp((targetFarH - h) / max(0.05, muLight), 3600.0, 12500.0);
      let qFar = relPos + lightDir * dFar;
      let dhFar = ucHeightDelta(qFar);
      let hFar = uc.cameraUp.w + dhFar;
      let deckTopH = mix(uc.shell.x, uc.shell.y, 0.84);
      if (hFar >= uc.shell.x - 120.0 && hFar < deckTopH) {
        let deckBaseH = uc.shell.x + select(80.0, abs(uc.lowRegime.w) * 0.65, uc.lowRegime.w < 0.0);
        let vertGate = smoothstep(deckBaseH, deckBaseH + 240.0, hFar) *
          smoothstep(deckTopH, deckTopH - 220.0, hFar) *
          smoothstep(midCloudH, midCloudH - 220.0, h);
        let covFar = ucFarDeckCoverage(qFar, dhFar, gCtx);
        let solidDeck = smoothstep(0.38, 0.80, covFar) * vertGate;
        if (solidDeck > 0.01) {
          let farSpanM = min(5600.0, (deckTopH - hFar) / max(0.08, muLight));
          tauSunMacro += solidDeck * solidDeck * farSpanM * (UC_PEAK_SIGMA_BASE * uc.cloudShape.y * 0.36);
        }
      }
    }
  }

  let tauSunLongTotal = tauSunShort + max(0.0, tauSunMacro - (tauSunShort * 0.60));

  // 2) Upward zenith optical depth (2 taps: +240 m, +760 m; reuses localWeather).
  var tauUp = 0.0;
  {
    let qU0 = relPos + up * 240.0;
    let dhU0 = ucHeightDelta(qU0);
    let hU0 = uc.cameraUp.w + dhU0;
    if (hU0 <= topAlt) {
      tauUp += ucLightGridProbeSigma(qU0, dhU0, hU0, baseFp, true, localWeather, true, convSupp, gCtx) * 360.0;
      let qU1 = relPos + up * 760.0;
      let dhU1 = ucHeightDelta(qU1);
      let hU1 = uc.cameraUp.w + dhU1;
      if (hU1 <= topAlt) {
        tauUp += ucLightGridProbeSigma(qU1, dhU1, hU1, baseFp * 1.4, true, localWeather, true, convSupp, gCtx) * 760.0;
      }
    }
  }

  // 3) Downward nadir optical depth (2 taps: -240 m, -760 m; reuses localWeather).
  var tauDown = 0.0;
  {
    let qD0 = relPos - up * 240.0;
    let dhD0 = ucHeightDelta(qD0);
    let hD0 = uc.cameraUp.w + dhD0;
    if (hD0 >= uc.shell.x + ucBaseFloorOffsetM()) {
      tauDown += ucLightGridProbeSigma(qD0, dhD0, hD0, baseFp, true, localWeather, true, convSupp, gCtx) * 360.0;
      let qD1 = relPos - up * 760.0;
      let dhD1 = ucHeightDelta(qD1);
      let hD1 = uc.cameraUp.w + dhD1;
      if (hD1 >= uc.shell.x + ucBaseFloorOffsetM()) {
        tauDown += ucLightGridProbeSigma(qD1, dhD1, hD1, baseFp * 1.4, true, localWeather, true, convSupp, gCtx) * 760.0;
      }
    }
  }

  // 4) Lateral + anti-sun side-wall optical depth (3 lean probes at 620 m -> distinguishes isolated
  //    towering congestus from wide stratocumulus sheets & deep valleys!).
  var tauSide = 0.0;
  {
    let qL = relPos + hSide * 620.0;
    let dhL = ucHeightDelta(qL);
    let sL = ucLightGridProbeSigma(qL, dhL, uc.cameraUp.w + dhL, baseFp * 1.5, true, localWeather, false, convSupp, gCtx);

    let qR = relPos - hSide * 620.0;
    let dhR = ucHeightDelta(qR);
    let sR = ucLightGridProbeSigma(qR, dhR, uc.cameraUp.w + dhR, baseFp * 1.5, true, localWeather, false, convSupp, gCtx);

    let qB = relPos - hSun * 620.0;
    let dhB = ucHeightDelta(qB);
    let sB = ucLightGridProbeSigma(qB, dhB, uc.cameraUp.w + dhB, baseFp * 1.5, true, localWeather, false, convSupp, gCtx);

    tauSide = (sL + sR + sB) * (1520.0 / 3.0);
  }

  // Pack exact normalized 8-D feature vector matching train_ms_mlp.py and evaluate the distilled Tiny MLP!
  let hf = clamp((h - uc.shell.x) / max(300.0, topAlt - uc.shell.x), 0.0, 1.0);
  let x0 = vec4f(
    1.0 - exp(-tauSunShort * 0.45),
    1.0 - exp(-tauSunLongTotal * 0.14),
    1.0 - exp(-tauUp * 0.28),
    1.0 - exp(-tauDown * 0.28)
  );
  let x1 = vec4f(
    1.0 - exp(-tauSide * 0.22),
    clamp(sigmaLoc / 0.055, 0.0, 1.0),
    hf,
    clamp(muLight * 0.5 + 0.5, 0.0, 1.0)
  );
  let mlp = ucEvalMultiScatterMlp(x0, x1);

  // Store (tauSunMacro, msSunIso, msSunFwd, skyHemisphereVis) in RGBA16F.
  textureStore(ucLightGridOut, gid, vec4f(min(tauSunMacro, 64.0), mlp.x, mlp.y, mlp.z));
}
