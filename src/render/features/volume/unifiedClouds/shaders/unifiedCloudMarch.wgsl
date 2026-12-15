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
  //   - Stationary or wind-drift-only frames (cameraDeltaLow.w <= 1.5) keep full unbiased [0, 1) temporal R1-QMC
  //     convergence across all 64 Bayer sweeps so distant cloud towers never lock onto discrete march slices.
  //   - During active camera/parameter motion on temporal tiers (cameraDeltaLow.w > 1.5 && stride > 1):
  //       * Empty-space skip probes stay deterministic (0.5) through 6.5 km and transition to full unbiased [0, 1)
  //         QMC across 6.5-12 km so coarse leaps never create permanent spatial blind zones over thin cloud tips.
  //       * Primary ray fine-march entry jitter smoothly transitions by entry distance:
  //           - Near (< 2.8 km, fineStep ~34-60 m): temporally frozen 0.36x blue noise -> zero near-rim shimmer.
  //           - Mid/far (2.8 -> 9.5 km+): continuous ramp to centered 0.68x temporal R1-QMC (~[0.16, 0.84]),
  //             lowering single-ray fine-march variance without blind zones while breaking distant pancake slicing.
  let sweepF = uc.phase.w;
  let stbn0 = ucStbn(vec2i(fullPixelInit), 0);
  let rawJitter = fract(stbn0 + sweepF * 0.61803399);
  let camMovingTemporal = uc.cameraDeltaLow.w > 1.5 && uc.phase.z > 1.5;
  let initFarT = smoothstep(2800.0, 9500.0, interval.x);
  let initMovPhase = fract(stbn0 + sweepF * 0.61803399 * initFarT);
  let jitter = select(rawJitter, mix(0.5, initMovPhase, mix(0.36, 0.72, initFarT)), camMovingTemporal);
  let shadowSeed = fract(ucStbn(vec2i(fullPixelInit), 1) + sweepF * 0.32471796);
  // Keep near/mid binary empty-space probes (< 6.5 km, tight nearCoarseCap) deterministic (0.5) on temporal tiers
  // while restoring full unbiased [0, 1) QMC across 6.5-12 km so thin wispy peaks never fall into skip blind zones.
  let rawSkipJit = fract(shadowSeed + 0.27182818);

  // Tighter transmittance termination near solar/lunar disk so HDR disk never leaks through thick cloud.
  let sunAlign = select(-1.0, dot(rayDir, uc.sunDirLux.xyz), UC_ENABLE_SUN && uc.sunDirLux.w > 0.0);
  let moonAlign = select(-1.0, dot(rayDir, uc.moonDirLux.xyz), UC_ENABLE_LUNAR && uc.moonDirLux.w > 0.0);
  let stopT = mix(0.0045, 1e-5, smoothstep(0.9996, 0.99993, max(sunAlign, moonAlign)));

  let maxSteps = u32(uc.marchA.x);
  let minStep = uc.marchA.y;
  let maxStep = uc.marchA.z;
  let chord = interval.y - interval.x;
  let outsideShell = UC_HIGH_ALT_MARCH || interval.x > 100.0 || uc.cameraUp.w > uc.shell.y + 100.0;
  let chordCap = select(
    maxStep,
    max(minStep, min(maxStep, chord / max(24.0, f32(maxSteps) * 0.42))),
    outsideShell
  );
  let rayMu0 = dot(rayDir, uc.cameraUp.xyz);
  let globalReady = UC_HIGH_ALT_MARCH || (uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01);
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
  let atObserverInside = !UC_HIGH_ALT_MARCH && interval.x <= 0.01 && !outsideShell;
  let startInCloud = atObserverInside;
  let startNearStep = select(minStep + interval.x * 0.0020, minStep * 0.35, atObserverInside);
  let firstStep = min(clamp(startNearStep, minStep * 0.35, effMaxStep), chord);

  // Ultra-lean loop-live state for peak Lovelace SM occupancy (saves 6 VGPRs vs unpacked floats):
  //   - stateBits: bits[0..5] = flags (inFine|inFastSkip|prevInHero|litSkipped|prevHitCloud|entryRefined),
  //                bits[8..15] = emptyStreak, bits[16..31] = quantized prevSigma (0..65535 -> 0..0.327675 m^-1)
  //   - lastLitP0/P1: IEEE fp16 packed (lastScatterL * invScale, highSunT) matching rgba16float target precision
  var stateBits = select(0u, 1u, startInCloud);
  var rayT = select(interval.x, interval.x + firstStep * jitter, startInCloud);
  var prevEmptyT = interval.x;
  var T = 1.0;
  var L = vec3f(0.0);
  var weightedDist = 0.0;
  var resumeGuardT = -1.0;
  var lastLitT = -1.0e6;
  let targetCovRay = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  let vdbActive = UC_ENABLE_VDB && uc.cloudExtra.y > 0.001 && uc.vdbCellOrigin.w > 0.5 && targetCovRay > 0.04;
  var heroFreeUntilT = -1.0;

  // Evaluate overhead high-cloud sunlight transmittance ONCE BEFORE the march loop (< 0.04 ms!);
  // compiled completely out when UC_ENABLE_HIGH == false (eliminates 2-shell + 2x2 Voronoi code size).
  var highSunTInit = 1.0;
  if (UC_ENABLE_HIGH && !UC_LOW_TIER && UC_ENABLE_SUN && uc.highFlags.y > 0.5 && uc.highFlags.w > 0.5 && uc.sunDirLux.w > 0.0) {
    let tSh = min(interval.y, interval.x + min(chord * 0.45, 4200.0));
    let pSh = rayDir * tSh;
    let hSh = uc.cameraUp.w + ucHeightDelta(pSh);
    highSunTInit = ucHighSunTransmittance(pSh, hSh, ucUnitUpAt(pSh), uc.sunDirLux.xyz);
  }
  var lastLitP0 = 0u;
  var lastLitP1 = pack2x16float(vec2f(0.0, highSunTInit));
  // Single per-ray global weather fetch site packed into 3 u32s (cuts 12 -> 3 live VGPRs across the march loop;
  // completely compiled out to 0 VGPRs when UC_ENABLE_GLOBAL_DRIVE is false).
  let gCtxActive = UC_ENABLE_GLOBAL_DRIVE && uc.globalCloud.x > 0.5 && (uc.globalCloud.y > 0.005 || uc.globalCloud.z > 0.5);
  let gCtxNeedNear = UC_HIGH_ALT_MARCH || uc.globalCloud.z > 0.5 || uc.cameraUp.w >= 14000.0;
  let gCtxStepM = select(2400.0, 900.0, uc.globalRegionMeta.x > 0.5);
  var gCtxPacked = ucPackGlobalLowCtx(ucDefaultGlobalLowCtx());
  var gCtxDist = -1.0e9;

  for (var i = 0u; i < maxSteps; i++) {
    if (rayT >= interval.y || T <= stopT) {
      break;
    }
    if (gCtxActive && (gCtxNeedNear || rayT >= 20000.0) && abs(rayT - gCtxDist) >= gCtxStepM) {
      gCtxPacked = ucPackGlobalLowCtx(ucFetchGlobalLowCtx(ucUnitUpAt(rayDir * rayT)));
      gCtxDist = rayT;
    }
    let gCtx = ucUnpackGlobalLowCtx(gCtxPacked);
    let inFine = (stateBits & 1u) != 0u;
    let inFastSkip = (stateBits & 2u) != 0u;
    let prevInHero = UC_ENABLE_VDB && ((stateBits & 4u) != 0u);
    let emptyStreak = (stateBits >> 8u) & 0xffu;
    let shellT = max(0.0, rayT - interval.x);
    let nearScale = select(1.0, mix(0.32, 1.0, smoothstep(0.0, 620.0, shellT)), atObserverInside);
    let farFineBoost = mix(1.0, 1.75, smoothstep(92000.0, 170000.0, rayT));
    let localMaxFine = min(effMaxStep * farFineBoost, vertCap);
    let baseFine = (uc.marchA.y * nearScale + interval.x * 0.0020 + shellT * uc.marchA.w) * highAltStepBoost;
    // Refine ONLY inside translucent outer cloud shells & floating thin wisps during active camera motion
    // (0.42 < T < 0.995, rayT < 4.2 km); stationary/wind-drift frames converge unbiased via 64-sweep QMC.
    let nearRimRefine = select(
      1.0,
      mix(0.68, 0.94, smoothstep(800.0, 4200.0, rayT)),
      !UC_LOW_TIER && camMovingTemporal && inFine && !inFastSkip && T > 0.42 && T < 0.995 && rayT < 4200.0
    );
    let deepStepScale = mix(1.0, 1.20, smoothstep(0.18, 0.02, T));
    let fineStep = clamp(
      baseFine * nearRimRefine * deepStepScale,
      uc.marchA.y * min(nearScale, nearRimRefine) * highAltStepBoost,
      max(uc.marchA.y * nearScale * highAltStepBoost, localMaxFine * deepStepScale)
    );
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
        let geoLen = 160.0 + shellT * (0.044 * budgetScale) + interval.x * 0.0028;
        let farBlend = smoothstep(1200.0, 9000.0, shellT);
        let localMu = rayMu0 + rayT * invR0;
        let vertCoarse = max(uc.marchA.y * 2.5, 280.0 / max(0.015, abs(localMu)));
        // Cap mid-range coarse skip (<= 135..260 m inside shellT < 7.5 km on non-low tiers) so deterministic
        // probes never leap cleanly over 150-200 m cumulus turrets, while far open sky still skips up to 4.2 km.
        let nearCoarseCap = select(
          4200.0,
          mix(135.0, 4200.0, smoothstep(3200.0, 11000.0, shellT)),
          !UC_LOW_TIER && rayT < 11000.0
        );
        let desiredCoarse = min(min(4200.0, nearCoarseCap), min(vertCoarse, mix(tightLen, geoLen, farBlend)));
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
          stateBits &= 0xffu;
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
              stateBits &= 0xffu;
              continue;
            }
            coarseLen = min(coarseLen, max(minAdv, hSkip.stepM));
            stateBits &= 0xffu;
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
        stateBits &= 0xffu;
        continue;
      }

      let coarseSkipJit = select(rawSkipJit, mix(0.5, rawSkipJit, smoothstep(6500.0, 12000.0, rayT)), uc.phase.z > 1.5);
      let probeT = min(stopLimit, rayT + coarseLen * coarseSkipJit);
      // Consolidate initial coarse probe + up to 3 bisection steps into ONE static ucEvaluateShallowEnvelope call site
      // (eliminates a duplicated macro-weather inline tree from ucMarch while keeping every probe coordinate identical).
      var hitShallow = false;
      var loT = prevEmptyT;
      var hiT = probeT;
      if (!isUpper) {
        for (var bIter = 0u; bIter < 4u; bIter++) {
          let evalT = select(0.5 * (loT + hiT), probeT, bIter == 0u);
          let evalPos = rayDir * evalT;
          let dhE = ucHeightDelta(evalPos);
          let hE = uc.cameraUp.w + dhE;
          let envVal = ucEvaluateShallowEnvelope(evalPos, hE, dhE, evalT * uc.mapScale.w, evalT, gCtx);
          if (bIter == 0u) {
            if (envVal <= 0.0005) {
              break;
            }
            hitShallow = true;
          } else if (envVal > 0.0005) {
            hiT = evalT;
          } else {
            loT = evalT;
          }
          if (hiT - loT <= fineStep * 2.4) {
            break;
          }
        }
      }
      var hitHero = false;
      if (UC_ENABLE_VDB && vdbActive && insideHero && !hitShallow && probeT < 92000.0) {
        let probePos = rayDir * probeT;
        let dhP = ucHeightDelta(probePos);
        let hP = uc.cameraUp.w + dhP;
        let hProbe = ucSampleVdbHero(ucSurfaceDelta(probePos, dhP), ucUnitUpAt(probePos), hP, probeT, vec3f(0.0, 1.0, 0.0), false);
        hitHero = hProbe.density > 0.024 && hProbe.presence > 0.002;
      }
      if (hitShallow || hitHero) {
        stateBits = 1u | select(0u, 4u, UC_ENABLE_VDB && (insideHero || hitHero));
        resumeGuardT = hiT;
        let entryBaseT = max(interval.x, loT);
        let entryFarT = smoothstep(2800.0, 9500.0, entryBaseT);
        let entryMovJit = mix(0.5, fract(stbn0 + sweepF * 0.61803399 * entryFarT), mix(0.36, 0.72, entryFarT));
        let entryJit = select(rawJitter, entryMovJit, camMovingTemporal);
        rayT = entryBaseT + max(1.0, fineStep * entryJit);
        if (UC_ENABLE_VDB) {
          heroFreeUntilT = -1.0;
        }
        continue;
      }
      prevEmptyT = probeT;
      let nextStreak = select(0u, min(emptyStreak + 1u, 255u), insideHero);
      stateBits = (stateBits & 0xffu) | (nextStreak << 8u);
      rayT = min(stopLimit, rayT + coarseLen);
      continue;
    }

    let localMuF = rayMu0 + rayT * invR0;
    let fastMult = select(1.38, 1.85, emptyStreak >= 6u && shellT > 4200.0);
    let nearFastCap = select(fastMult, mix(1.25, fastMult, smoothstep(200.0, 1200.0, shellT)), atObserverInside);
    let vertFastCap = max(fineStep * 1.4, 240.0 / max(0.02, abs(localMuF)));
    // Keep in-envelope fastSkip bounded (<= 220 m inside 14 km, smoothly relaxing to 920 m by 22 km) so grazing rays
    // never leap cleanly over 200-300 m wispy cloud peaks (pure open sky outside the envelope still skips up to 4.2 km).
    let nearFastCapInner = mix(140.0, 220.0, smoothstep(3200.0, 14000.0, shellT));
    let nearFastDistCap = select(
      920.0,
      mix(nearFastCapInner, 920.0, smoothstep(14000.0, 22000.0, rayT)),
      !UC_LOW_TIER
    );
    let rawFastStep = min(vertFastCap, min(nearFastDistCap, fineStep * nearFastCap));
    let heroFastLimit = mix(300.0, 560.0, smoothstep(12000.0, 44000.0, rayT)) * mix(1.0, budgetScale, 0.45);
    let heroFastCap = max(uc.marchA.y * 0.90, min(fineStep * 2.15, heroFastLimit));
    let activeStep = select(
      fineStep,
      select(rawFastStep, min(rawFastStep, heroFastCap), prevInHero),
      inFastSkip
    );
    let hEst = uc.cameraUp.w + ucHeightDelta(rayDir * rayT);
    let subPannusStepBoost = select(1.0, 1.08, UC_ENABLE_PANNUS && !inFastSkip && hEst < uc.shell.x - 100.0 && gCtx.fx.x > 0.15);
    let stepLen = min(interval.y - rayT, activeStep * subPannusStepBoost);
    let fastSkipJit = select(rawSkipJit, mix(0.5, rawSkipJit, smoothstep(6500.0, 12000.0, rayT)), uc.phase.z > 1.5);
    let sampleT = select(rayT, min(interval.y, rayT + stepLen * fastSkipJit), inFastSkip);
    let relPos = rayDir * sampleT;
    let dh = ucHeightDelta(relPos);
    let h = uc.cameraUp.w + dh;
    let angFootprint = sampleT * uc.mapScale.w * highAltFootBoost;
    let effFootprint = max(angFootprint, fineStep * 0.34);

    let litSkipped = (stateBits & 8u) != 0u;
    let isLowTierMarch = UC_LOW_TIER || uc.marchB.w < 16.0;
    let inPannusBand = UC_ENABLE_PANNUS && h < uc.shell.x - 80.0 && gCtx.fx.x > 0.15;
    let contiguousTail = !inFastSkip && (sampleT - lastLitT) <= fineStep * 2.35;
    let deepReuseT = select(0.36, 0.58, isLowTierMarch);
    let solidReuseT = select(0.14, 0.26, isLowTierMarch);
    let reuseDeepLit = contiguousTail && (T < solidReuseT || ((T < deepReuseT || inPannusBand) && !litSkipped));
    let detMode = select(select(2u, 4u, reuseDeepLit && T < 0.06), 4u, inFastSkip);

    let checkVdb = UC_ENABLE_VDB && vdbActive && sampleT < 92000.0 && (h > uc.shell.y || prevInHero || sampleT >= heroFreeUntilT);
    let highSunT = select(1.0, unpack2x16float(lastLitP1).y, UC_ENABLE_HIGH);
    let convSupp = ucConvectiveSuppression(highSunT);
    let primary = ucEvaluatePrimaryDensity(relPos, h, dh, effFootprint, sampleT, detMode, checkVdb, !reuseDeepLit, convSupp, gCtx);
    let eval = primary.eval;
    let curInHero = UC_ENABLE_VDB && (eval.inHeroBounds != 0u);
    stateBits = (stateBits & ~4u) | select(0u, 4u, curInHero);

    if (eval.sigma > 1.5e-5) {
      if (inFastSkip) {
        stateBits = stateBits & 0x000000cdu;
        resumeGuardT = sampleT;
        let reBaseT = max(interval.x, prevEmptyT);
        let reFarT = smoothstep(2800.0, 9500.0, reBaseT);
        let reMovJit = mix(0.5, fract(stbn0 + sweepF * 0.61803399 * reFarT), mix(0.36, 0.72, reFarT));
        let reJit = select(rawJitter, reMovJit, camMovingTemporal);
        rayT = reBaseT + max(1.0, fineStep * reJit);
        if (UC_ENABLE_VDB) {
          heroFreeUntilT = -1.0;
        }
        continue;
      }
      // Unpack prevSigma strictly AFTER ucEvaluatePrimaryDensity so it adds 0 live VGPRs across the density tree!
      let prevSigma = f32(stateBits >> 16u) * 5.0e-6;
      let sigmaQ = u32(clamp(eval.sigma * 200000.0 + 0.5, 0.0, 65535.0));
      stateBits = (stateBits & 0x000000cfu) | 16u | (sigmaQ << 16u);
      resumeGuardT = -1.0;
      let nearFade = select(
        1.0,
        smoothstep(3.0, 32.0, sampleT) * mix(0.20, 1.0, smoothstep(32.0, 175.0, sampleT)),
        atObserverInside
      );
      // Zero-fetch, zero-VGPR trapezoidal optical-depth smoothing on translucent outer rims & thin wisps (T > 0.35),
      // reverting cleanly to full eval.sigma inside opaque cores (T <= 0.35) with zero extra branches or register spill.
      let trapW = select(0.0, smoothstep(0.32, 0.85, T), !UC_LOW_TIER && sampleT < 16000.0);
      let effSigma = mix(eval.sigma, 0.5 * (prevSigma + eval.sigma), trapW);
      let segT = exp(-effSigma * nearFade * stepLen);
      let absorbed = T * (1.0 - segT);
      let reuseLitNow = reuseDeepLit || (contiguousTail && absorbed < 0.0022);
      var scatterL: vec3f;
      if (reuseLitNow) {
        let lp0 = unpack2x16float(lastLitP0);
        let lp1 = unpack2x16float(lastLitP1);
        scatterL = vec3f(lp0.x, lp0.y, lp1.x) * max(1e-6, uc.mieExtinction.w);
        stateBits |= 8u;
      } else {
        let shJit = fract(shadowSeed + f32(i) * 0.38196601);
        scatterL = ucEvaluateAnalyticLighting(
          relPos, rayDir, h, dh, eval, effFootprint, shJit, T, highSunT,
          primary.weather, primary.hasWeather, gCtx
        );
        if (!UC_HIGH_ALT_MARCH && atObserverInside && sampleT < 260.0) {
          // Gate in-cloud illumination modulation by actual accumulated optical depth (1 - T) rather than raw
          // geometric shell entry, and keep contrast bounds gentle to eliminate feathery blotches on cloud-top entry (f431).
          let optInsideW = smoothstep(0.06, 0.58, 1.0 - T);
          let nearLitW = (1.0 - smoothstep(110.0, 260.0, sampleT)) * optInsideW;
          let upBias = clamp(rayMu0 * 0.65 + 0.5, 0.0, 1.0);
          let sunBias = select(0.0, pow(max(0.0, sunAlign), 2.2), UC_ENABLE_SUN && uc.sunDirLux.w > 0.0);
          let camHf = clamp((uc.cameraUp.w - uc.shell.x) / max(300.0, uc.shell.y - uc.shell.x), 0.0, 1.0);
          let topEntryLift = mix(1.0, 1.14, smoothstep(0.62, 0.96, camHf));
          let pocketContrast = mix(1.16, 0.88, eval.baseRelief);
          let inCloudGain = mix(0.92, 1.12, upBias) * (1.0 + sunBias * 0.18) * pocketContrast * topEntryLift;
          scatterL *= mix(1.0, inCloudGain, nearLitW * 0.80);
        }
        let litScale = 1.0 / max(1e-6, uc.mieExtinction.w);
        let scL = clamp(scatterL * litScale, vec3f(0.0), vec3f(60000.0));
        lastLitP0 = pack2x16float(scL.xy);
        lastLitP1 = pack2x16float(vec2f(scL.z, highSunT));
        lastLitT = sampleT;
        stateBits &= ~8u;
      }
      L += absorbed * scatterL;
      weightedDist += absorbed * sampleT;
      T *= segT;
    } else {
      prevEmptyT = sampleT;
      let nextStreak = min(emptyStreak + 1u, 255u);
      stateBits = ((stateBits & 0x000000cfu) & ~48u) | (nextStreak << 8u);
      if (UC_ENABLE_VDB && h > uc.shell.y + 0.25) {
        if (nextStreak >= 3u && sampleT >= resumeGuardT) {
          stateBits = 1u << 8u;
          rayT += stepLen;
          continue;
        }
      } else if (!inFastSkip) {
        let subBaseGap = h < uc.shell.x - 80.0 && gCtx.fx.x > 0.05;
        if ((nextStreak >= 3u || subBaseGap) && sampleT >= resumeGuardT) {
          stateBits |= 2u;
        }
      } else if ((nextStreak & 3u) == 3u) {
        if (!curInHero && eval.dimProfile <= 0.0005) {
          stateBits = 0u;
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
  let isMoonOnly = UC_ENABLE_LUNAR && uc.sunDirLux.w <= 0.0 && uc.moonDirLux.w > 0.0;
  let nightDesat = select(0.0, smoothstep(35000.0, 130000.0, frontM) * 0.78, isMoonOnly);
  let airT = mix(air.transmittance, vec3f(mzLuma(air.transmittance)), nightDesat);
  var effInScatter = air.inScatter;
  if (UC_ENABLE_GLOBAL_DRIVE && !isMoonOnly && ucHasGlobalHydro() && uc.globalCloud.z > 0.5) {
    let underBase = (1.0 - smoothstep(uc.shell.x - 100.0, uc.shell.y, uc.cameraUp.w)) * smoothstep(-0.06, 0.03, rayMu0);
    if (underBase > 0.001) {
      let stormAir = ucUnpackGlobalLowCtx(gCtxPacked).hydroMod.w;
      let airShadow = underBase * stormAir * opacity;
      let overcastHaze = vec3f(mzLuma(air.inScatter)) * vec3f(0.81, 0.90, 1.08) * 0.34;
      effInScatter = mix(air.inScatter, overcastHaze, airShadow);
    }
  }
  let invScale = 1.0 / max(1e-6, uc.mieExtinction.w);
  let outL = (L * airT + effInScatter * opacity) * invScale;
  return UcMarchOut(vec4f(max(outL, vec3f(0.0)), opacity), frontM);
}
