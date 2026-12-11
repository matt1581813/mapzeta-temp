// Nubis coarse-to-fine empty-space skipping ray marcher (supports 4x4, 2x2, and 1x1 grids)
// plus progressive Monte Carlo Teacher accumulation pass (UNTIMED).

struct UcMarchOut {
  @location(0) color: vec4f,
  @location(1) front: f32,
};

@fragment fn ucMarchFragmentMain(@builtin(position) lowPos: vec4f) -> UcMarchOut {
  let orbSkipLow = ucLowOrbitalFade() <= 0.002;
  if (uc.groundAlbedo.w < 0.5 || uc.cloudShape.x <= 0.001 || uc.cloudShape.y <= 0.001 || orbSkipLow) {
    return UcMarchOut(vec4f(0.0), -1.0);
  }
  let fullPixelInit = min(floor(lowPos.xy) * uc.phase.z + uc.phase.xy, uc.viewport.xy - vec2f(1.0)) + vec2f(0.5);
  let rayDir = ucPixelRay(fullPixelInit).dirMapped;
  let interval = ucShellInterval(rayDir);
  if (interval.y <= interval.x) {
    return UcMarchOut(vec4f(0.0), -1.0);
  }

  // Per-pixel STBN-seeded R1/R2 golden-ratio QMC sequence (uc.phase.w is the per-pixel Bayer sweep index).
  let sweepF = uc.phase.w;
  let jitter = fract(ucStbn(vec2i(fullPixelInit), 0) + sweepF * 0.61803399);
  let shadowSeed = fract(ucStbn(vec2i(fullPixelInit), 1) + sweepF * 0.32471796);
  let skipJit = fract(shadowSeed + 0.27182818);

  // Tighter transmittance termination near solar/lunar disk so HDR disk never leaks through thick cloud.
  let sunAlign = select(-1.0, dot(rayDir, uc.sunDirLux.xyz), uc.sunDirLux.w > 0.0);
  let moonAlign = select(-1.0, dot(rayDir, uc.moonDirLux.xyz), uc.moonDirLux.w > 0.0);
  let stopT = mix(0.0015, 1e-5, smoothstep(0.9996, 0.99993, max(sunAlign, moonAlign)));

  let maxSteps = u32(uc.marchA.x);
  let minStep = uc.marchA.y;
  let maxStep = uc.marchA.z;
  let chord = interval.y - interval.x;
  let outsideShell = interval.x > 100.0 || uc.cameraUp.w > uc.shell.y + 100.0;
  let chordCap = select(
    maxStep,
    max(minStep, min(maxStep, chord / max(24.0, f32(maxSteps) * 0.42))),
    outsideShell
  );
  let rayMu0 = dot(rayDir, uc.cameraUp.xyz);
  let globalReady = uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01;
  let highAltT = select(0.0, smoothstep(22000.0, 58000.0, uc.cameraUp.w), globalReady);
  let highAltStepBoost = mix(1.0, 2.75, highAltT);
  let highAltFootBoost = mix(1.0, 2.55, smoothstep(24000.0, 60000.0, uc.cameraUp.w) * select(0.0, 1.0, globalReady));
  let vertCap = select(maxStep, max(minStep, (minStep * 1.45 * highAltStepBoost) / max(0.08, abs(rayMu0))), outsideShell);
  let effMaxStep = min(maxStep * highAltStepBoost, max(minStep, min(chordCap * highAltStepBoost, vertCap)));

  // Exact crossing distance with shallow procedural ceiling uc.shell.y (only needed when VDB extends topAlt above shell.y).
  var shallowRoots = vec2f(-1.0, -1.0);
  if (UC_ENABLE_VDB) {
    shallowRoots = ucSphereRoots(rayDir, uc.shell.y);
  }

  // Start directly in fine mode only when camera already resides inside the cloud band (exits to skip after 2 empty steps),
  // avoiding a duplicate ucEvaluateShallowEnvelope inline tree ahead of the primary ray loop.
  let atObserverInside = interval.x <= 0.01 && !outsideShell;
  let startInCloud = atObserverInside;
  let startNearStep = select(minStep + interval.x * 0.0020, minStep * 0.35, atObserverInside);
  let firstStep = min(clamp(startNearStep, minStep * 0.35, effMaxStep), chord);

  // Lean loop-live state: single cursor rayT, bit-packed state flags, minimal VGPR footprint for high SM occupancy!
  // stateBits: bit0 = inFine | bit1 = inFastSkip | bit2 = prevInHero | bit3 = litSkipped
  var stateBits = select(0u, 1u, startInCloud);
  var rayT = select(interval.x, interval.x + firstStep * jitter, startInCloud);
  var prevEmptyT = interval.x;
  var T = 1.0;
  var L = vec3f(0.0);
  var weightedDist = 0.0;
  var emptyStreak = 0u;
  var resumeGuardT = -1.0;
  var lastScatterL = vec3f(0.0);
  var lastLitT = -1.0e6;
  let targetCovRay = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  let vdbActive = UC_ENABLE_VDB && uc.cloudExtra.y > 0.001 && uc.vdbCellOrigin.w > 0.5 && targetCovRay > 0.04;
  var heroFreeUntilT = -1.0;

  // Evaluate overhead high-cloud sunlight transmittance ONCE BEFORE the march loop (< 0.04 ms!).
  // Reuse the same scalar to drive daytime thermal convective suppression beneath thick CM/CH shade (0 extra fetches!).
  var highSunT = 1.0;
  if (uc.highFlags.y > 0.5 && uc.highFlags.w > 0.5 && uc.sunDirLux.w > 0.0) {
    let tSh = min(interval.y, interval.x + min(chord * 0.45, 4200.0));
    let pSh = rayDir * tSh;
    let hSh = uc.cameraUp.w + ucHeightDelta(pSh);
    highSunT = ucHighSunTransmittance(pSh, hSh, ucUnitUpAt(pSh), uc.sunDirLux.xyz);
  }
  let convSupp = ucConvectiveSuppression(highSunT);
  // Single per-ray global weather fetch site refreshed every 2.4 km (0.9 km when a high-res regional overlay is resident).
  let gCtxActive = uc.globalCloud.x > 0.5 && (uc.globalCloud.y > 0.005 || uc.globalCloud.z > 0.5);
  let gCtxStepM = select(2400.0, 900.0, uc.globalRegionMeta.x > 0.5);
  var gCtx = ucDefaultGlobalLowCtx();
  var gCtxDist = -1.0e9;

  for (var i = 0u; i < maxSteps; i++) {
    if (rayT >= interval.y || T <= stopT) {
      break;
    }
    if (gCtxActive && abs(rayT - gCtxDist) >= gCtxStepM) {
      gCtx = ucFetchGlobalLowCtx(ucUnitUpAt(rayDir * rayT));
      gCtxDist = rayT;
    }
    let inFine = (stateBits & 1u) != 0u;
    let inFastSkip = (stateBits & 2u) != 0u;
    let prevInHero = UC_ENABLE_VDB && ((stateBits & 4u) != 0u);
    let shellT = max(0.0, rayT - interval.x);
    let nearScale = select(1.0, mix(0.32, 1.0, smoothstep(0.0, 620.0, shellT)), atObserverInside);
    let farFineBoost = mix(1.0, 1.75, smoothstep(92000.0, 170000.0, rayT));
    let localMaxFine = min(effMaxStep * farFineBoost, vertCap);
    let baseFine = (uc.marchA.y * nearScale + interval.x * 0.0020 + shellT * uc.marchA.w) * highAltStepBoost;
    let fineStep = clamp(baseFine, uc.marchA.y * nearScale * highAltStepBoost, max(uc.marchA.y * nearScale * highAltStepBoost, localMaxFine));
    let invR0 = 1.0 / (uc.planet.x + uc.cameraUp.w);
    let budgetScale = clamp(96.0 / max(1.0, uc.marchA.x), 0.75, 1.85);

    if (!inFine) {
      let startPos = rayDir * rayT;
      let dhS = ucHeightDelta(startPos);
      let hStart = uc.cameraUp.w + dhS;
      let baseHeroCap = mix(220.0, 560.0, smoothstep(10000.0, 44000.0, rayT)) * mix(1.0, budgetScale, 0.55);
      let streakBoost = select(1.0, 1.42, emptyStreak >= 2u && rayT > 12000.0);
      let heroProbeCap = min(740.0, baseHeroCap * streakBoost);
      let minAdv = max(16.0, uc.marchA.y * 0.5);

      let isUpper = UC_ENABLE_VDB && hStart > uc.shell.y + 0.25;
      var stopLimit = interval.y;
      var coarseLen = 0.0;
      if (isUpper) {
        stopLimit = select(interval.y, min(interval.y, shallowRoots.x + 2.5), shallowRoots.x > rayT + 0.5);
        coarseLen = stopLimit - rayT;
      } else {
        let localMult = select(uc.marchB.x, mix(1.5, uc.marchB.x, smoothstep(120.0, 480.0, shellT)), atObserverInside);
        let tightLen = fineStep * localMult;
        let geoLen = 160.0 + shellT * (0.060 * budgetScale) + interval.x * 0.0032;
        let farBlend = smoothstep(1200.0, 9000.0, shellT);
        let localMu = rayMu0 + rayT * invR0;
        let vertCoarse = max(uc.marchA.y * 2.5, 280.0 / max(0.015, abs(localMu)));
        let desiredCoarse = min(4200.0, min(vertCoarse, mix(tightLen, geoLen, farBlend)));
        var upperExit = interval.y;
        if (UC_ENABLE_VDB && shallowRoots.y > rayT - 0.5 && localMu >= -0.002) {
          let exitMu = max(0.005, abs(rayMu0 + shallowRoots.y * invR0));
          let exitPad = clamp(0.65 / exitMu, 2.5, 140.0);
          upperExit = min(interval.y, shallowRoots.y + exitPad);
        }
        coarseLen = min(upperExit - rayT, max(uc.marchA.y * 0.5, desiredCoarse));
      }

      // Single unified 2D cell + cylinder DDA call site (zero duplicate inlines!).
      var insideHero = false;
      if (UC_ENABLE_VDB && vdbActive && rayT < 92000.0) {
        if (!isUpper && rayT < heroFreeUntilT) {
          coarseLen = min(coarseLen, max(minAdv, heroFreeUntilT - rayT + 30.0));
          emptyStreak = 0u;
        } else {
          let querySpan = select(6000.0, coarseLen, isUpper);
          let hSkip = ucHeroUpperSkip(startPos, rayDir, hStart, dhS, rayT, querySpan, minAdv);
          if (hSkip.insideHero == 0u) {
            let safeEnd = rayT + max(0.0, hSkip.stepM - 30.0);
            if (safeEnd > heroFreeUntilT) {
              heroFreeUntilT = safeEnd;
            }
            if (isUpper) {
              let nextT = min(stopLimit, rayT + max(minAdv, hSkip.stepM));
              rayT = nextT;
              prevEmptyT = nextT;
              emptyStreak = 0u;
              continue;
            }
            coarseLen = min(coarseLen, max(minAdv, hSkip.stepM));
            emptyStreak = 0u;
          } else {
            insideHero = true;
            let heroStep = max(
              uc.marchA.y * 0.90,
              min(fineStep * select(2.15, 2.35, isUpper), heroProbeCap * select(1.0, 1.18, isUpper))
            );
            coarseLen = min(coarseLen, min(hSkip.stepM, heroStep));
          }
        }
      } else if (isUpper) {
        rayT = stopLimit;
        prevEmptyT = stopLimit;
        emptyStreak = 0u;
        continue;
      }

      let probeT = min(stopLimit, rayT + coarseLen * skipJit);
      let probePos = rayDir * probeT;
      let dhP = ucHeightDelta(probePos);
      let hP = uc.cameraUp.w + dhP;
      var shallowEnv = 0.0;
      if (!isUpper) {
        shallowEnv = ucEvaluateShallowEnvelope(probePos, hP, dhP, probeT * uc.mapScale.w, probeT, gCtx);
      }
      var hitHero = false;
      if (UC_ENABLE_VDB && vdbActive && insideHero && shallowEnv <= 0.0005 && probeT < 92000.0) {
        let hProbe = ucSampleVdbHero(ucSurfaceDelta(probePos, dhP), ucUnitUpAt(probePos), hP, probeT, vec3f(0.0, 1.0, 0.0), false);
        hitHero = hProbe.density > 0.024 && hProbe.presence > 0.002;
      }
      if (shallowEnv > 0.0005 || hitHero) {
        stateBits = 1u | select(0u, 4u, UC_ENABLE_VDB && (insideHero || hitHero));
        emptyStreak = 0u;
        var loT = prevEmptyT;
        var hiT = probeT;
        // Bisect large shallow coarse jumps (zero 3D reads!); hero hits already have tight heroStep <= 2.35x fineStep
        // so starting directly from strict empty loT eliminates a second 100-line ucSampleVdbHero inline with ZERO edge loss!
        if (shallowEnv > 0.0005) {
          for (var bIter = 0u; bIter < 3u; bIter++) {
            if (hiT - loT <= fineStep * 2.4) {
              break;
            }
            let midT = 0.5 * (loT + hiT);
            let midPos = rayDir * midT;
            let dhM = ucHeightDelta(midPos);
            let hM = uc.cameraUp.w + dhM;
            if (ucEvaluateShallowEnvelope(midPos, hM, dhM, midT * uc.mapScale.w, midT, gCtx) > 0.0005) {
              hiT = midT;
            } else {
              loT = midT;
            }
          }
        }
        resumeGuardT = hiT;
        rayT = max(interval.x, loT) + max(1.0, fineStep * jitter);
        if (UC_ENABLE_VDB) {
          heroFreeUntilT = -1.0;
        }
        continue;
      }
      prevEmptyT = probeT;
      emptyStreak = select(0u, emptyStreak + 1u, insideHero);
      rayT = min(stopLimit, rayT + coarseLen);
      continue;
    }

    let localMuF = rayMu0 + rayT * invR0;
    let fastMult = select(2.3, 3.2, emptyStreak >= 7u && shellT > 1800.0);
    let nearFastCap = select(fastMult, mix(1.4, fastMult, smoothstep(200.0, 1200.0, shellT)), atObserverInside);
    let vertFastCap = max(fineStep * 1.5, 240.0 / max(0.02, abs(localMuF)));
    let rawFastStep = min(vertFastCap, min(920.0, fineStep * nearFastCap));
    let heroFastLimit = mix(300.0, 560.0, smoothstep(12000.0, 44000.0, rayT)) * mix(1.0, budgetScale, 0.45);
    let heroFastCap = max(uc.marchA.y * 0.90, min(fineStep * 2.15, heroFastLimit));
    let activeStep = select(
      fineStep,
      select(rawFastStep, min(rawFastStep, heroFastCap), prevInHero),
      inFastSkip
    );
    let stepLen = min(interval.y - rayT, activeStep);
    let sampleT = select(rayT, min(interval.y, rayT + stepLen * skipJit), inFastSkip);
    let relPos = rayDir * sampleT;
    let dh = ucHeightDelta(relPos);
    let h = uc.cameraUp.w + dh;
    let angFootprint = sampleT * uc.mapScale.w * highAltFootBoost;
    let effFootprint = max(angFootprint, fineStep * 0.34);

    let litSkipped = (stateBits & 8u) != 0u;
    let contiguousTail = !inFastSkip && (sampleT - lastLitT) <= fineStep * 2.25;
    let reuseDeepLit = contiguousTail && (T < 0.08 || (T < 0.24 && !litSkipped));
    let detMode = select(select(2u, 4u, reuseDeepLit && T < 0.08), 4u, inFastSkip);

    let checkVdb = UC_ENABLE_VDB && vdbActive && sampleT < 92000.0 && (h > uc.shell.y || prevInHero || sampleT >= heroFreeUntilT);
    let primary = ucEvaluatePrimaryDensity(relPos, h, dh, effFootprint, sampleT, detMode, checkVdb, !reuseDeepLit, convSupp, gCtx);
    let eval = primary.eval;
    let curInHero = UC_ENABLE_VDB && (eval.inHeroBounds != 0u);
    stateBits = (stateBits & ~4u) | select(0u, 4u, curInHero);

    if (eval.sigma > 1.5e-5) {
      if (inFastSkip) {
        stateBits &= ~2u;
        emptyStreak = 0u;
        resumeGuardT = sampleT;
        rayT = max(interval.x, prevEmptyT) + max(1.0, fineStep * jitter);
        if (UC_ENABLE_VDB) {
          heroFreeUntilT = -1.0;
        }
        continue;
      }
      emptyStreak = 0u;
      resumeGuardT = -1.0;
      let nearFade = select(1.0, smoothstep(1.0, 14.0, sampleT), atObserverInside);
      let segT = exp(-eval.sigma * nearFade * stepLen);
      let absorbed = T * (1.0 - segT);
      let reuseLitNow = reuseDeepLit || (contiguousTail && absorbed < 0.0022);
      var scatterL: vec3f;
      if (reuseLitNow) {
        scatterL = lastScatterL;
        stateBits |= 8u;
      } else {
        let shJit = fract(shadowSeed + f32(i) * 0.38196601);
        scatterL = ucEvaluateAnalyticLighting(
          relPos, rayDir, h, dh, eval, effFootprint, shJit, T, highSunT,
          primary.weather, primary.hasWeather, gCtx
        );
        lastScatterL = scatterL;
        lastLitT = sampleT;
        stateBits &= ~8u;
      }
      L += absorbed * scatterL;
      weightedDist += absorbed * sampleT;
      T *= segT;
    } else {
      prevEmptyT = sampleT;
      emptyStreak += 1u;
      if (UC_ENABLE_VDB && h > uc.shell.y + 0.25) {
        if (emptyStreak >= 3u && sampleT >= resumeGuardT) {
          stateBits = 0u;
          emptyStreak = 1u;
          rayT += stepLen;
          continue;
        }
      } else if (!inFastSkip) {
        if (emptyStreak >= 2u && sampleT >= resumeGuardT) {
          stateBits |= 2u;
        }
      } else if ((emptyStreak & 3u) == 3u) {
        if (!curInHero && eval.dimProfile <= 0.0005) {
          stateBits = 0u;
          emptyStreak = 0u;
          rayT += stepLen;
          continue;
        }
      }
    }
    rayT += stepLen;
  }

  let rawOpacity = clamp(1.0 - T, 0.0, 1.0);
  if (rawOpacity <= 1e-4) {
    return UcMarchOut(vec4f(0.0), -1.0);
  }
  let frontM = weightedDist / rawOpacity;
  let hitStop = T <= stopT;
  if (hitStop && T > 1e-6) {
    L /= max(1e-4, rawOpacity);
  }
  let closedT = select(max(0.0, (T - stopT) / max(1e-4, 1.0 - stopT)), 0.0, hitStop);
  let opacity = clamp(1.0 - closedT, 0.0, 1.0);
  let outPixel = min(floor(lowPos.xy) * uc.phase.z + uc.phase.xy, uc.viewport.xy - vec2f(1.0)) + vec2f(0.5);
  let screenUv = outPixel / uc.viewport.xy;
  let air = ucSampleAerialPerspective(screenUv, rayDir, frontM);
  // Under moonlit night views, avoid excessive Rayleigh blue stripping yellowing distant cloud tops into muddy amber (matches high-cloud extSoft).
  let isMoonOnly = uc.sunDirLux.w <= 0.0 && uc.moonDirLux.w > 0.0;
  let nightDesat = select(0.0, smoothstep(35000.0, 130000.0, frontM) * 0.78, isMoonOnly);
  let airT = mix(air.transmittance, vec3f(mzLuma(air.transmittance)), nightDesat);
  var effInScatter = air.inScatter;
  if (!isMoonOnly && ucHasGlobalHydro() && uc.globalCloud.z > 0.5) {
    let underBase = (1.0 - smoothstep(uc.shell.x - 100.0, uc.shell.y, uc.cameraUp.w)) * smoothstep(-0.06, 0.03, rayMu0);
    if (underBase > 0.001) {
      let stormAir = gCtx.hydroMod.w;
      let airShadow = underBase * stormAir * opacity;
      let overcastHaze = vec3f(mzLuma(air.inScatter)) * vec3f(0.81, 0.90, 1.08) * 0.34;
      effInScatter = mix(air.inScatter, overcastHaze, airShadow);
    }
  }
  let invScale = 1.0 / max(1e-6, uc.mieExtinction.w);
  let outL = (L * airT + effInScatter * opacity) * invScale;
  return UcMarchOut(vec4f(max(outL, vec3f(0.0)), opacity), frontM);
}
