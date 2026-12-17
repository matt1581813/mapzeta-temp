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
  // Strict static/moving unbiased equivalence: BOTH stationary and moving frames evaluate the EXACT same
  // R1-QMC ray jitter, skip jitter, and 360-deg shadow-cone seed so starting/stopping/panning NEVER shifts
  // cloud silhouettes or sun-shadow directions (zero static-vs-moving pop or morphing).
  let sweepF = uc.phase.w;
  let stbn0 = ucStbn(vec2i(fullPixelInit), 0);
  let rawJitterBase = fract(stbn0 + sweepF * 0.61803399);
  // On 4x4 Low tier (16 frames per Bayer sweep + wider steps), center entry jitter to [0.25, 0.75]
  // to cut single-ray depth variance by 4x while retaining blue-noise debanding at 0 GPU cost.
  let rawJitter = select(rawJitterBase, mix(0.25, 0.75, rawJitterBase), UC_LOW_TIER);
  let jitter = rawJitter;
  let stbn1 = ucStbn(vec2i(fullPixelInit), 1);
  let shadowSeed = fract(stbn1 + sweepF * 0.32471796);
  // Decouple empty-space skip phase from shadow-cone phase using independent R2 plastic sequence.
  let rawSkipJit = fract(stbn0 * 0.61803399 + stbn1 * 0.38196601 + sweepF * 0.75487767);

  // Tighter transmittance termination near solar/lunar disk so HDR disk never leaks through thick cloud.
  let sunAlign = select(-1.0, dot(rayDir, uc.sunDirLux.xyz), UC_ENABLE_SUN && uc.sunDirLux.w > 0.0);
  let moonAlign = select(-1.0, dot(rayDir, uc.moonDirLux.xyz), UC_ENABLE_LUNAR && uc.moonDirLux.w > 0.0);
  let stopT = mix(0.012, 1e-5, smoothstep(0.9996, 0.99993, max(sunAlign, moonAlign)));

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

  // Ultra-lean loop-live state for peak Lovelace SM occupancy (zero extra VGPRs for signed-margin pre-integration):
  //   - stateBits: bits[0..6] = flags (inFine|inFastSkip|prevInHero|litSkipped|hasLit|unused|hasPrevSample),
  //                bits[8..15] = emptyStreak,
  //                bits[16..31] = dual-range payload:
  //                  * [0..32767]     -> prev empty signedMargin in [-1.0, 0.0] (default 29490 = -0.10)
  //                  * [32768..65535] -> prev cloud sigma in [1e-5, 0.32767] m^-1
  //   - lastLitP0/P1: IEEE fp16 packed (lastScatterL * invScale, highSunT) matching rgba16float target precision
  let defaultNegQEnc = 29490u;
  var stateBits = select(0u, 1u, startInCloud) | (defaultNegQEnc << 16u);
  var rayT = select(interval.x, interval.x + firstStep * jitter, startInCloud);
  var prevEmptyT = interval.x;
  var T = 1.0;
  var L = vec3f(0.0);
  var weightedDist = 0.0;
  var resumeGuardT = -1.0;
  var lastLitT = -1.0e6;
  let targetCovRay = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  let vdbActive = UC_ENABLE_VDB && uc.cloudExtra.y > 0.001 && uc.vdbCellOrigin.w > 0.5 && targetCovRay > 0.04;

  // Analytic world-space cloud-canopy intersection distance for world-locked overhead CM/CH shadow sampling
  // (continuous tangent fallback to sphere closest approach eliminates both the 4.2 km arc & 85->48 km limb jump!).
  let midDeckH = mix(uc.shell.x, uc.shell.y, 0.54);
  let midRoots = ucSphereRoots(rayDir, midDeckH);
  let hitMid1 = midRoots.x > interval.x && midRoots.x < interval.y;
  let hitMid2 = midRoots.y > interval.x && midRoots.y < interval.y;
  let r0Cam = uc.planet.x + uc.cameraUp.w;
  let tangentClosestT = clamp(-r0Cam * rayMu0, interval.x, interval.y);
  let slabMidT = select(
    select(tangentClosestT, midRoots.y, hitMid2),
    midRoots.x,
    hitMid1
  );

  // Evaluate overhead high-cloud sunlight transmittance ONCE BEFORE the march loop at the true world-space
  // cloud-canopy intersection `slabMidT` (< 0.04 ms, 100% world-locked with zero camera-distance shadow arc!);
  // compiled completely out when UC_ENABLE_HIGH == false (eliminates 2-shell + 2x2 Voronoi code size).
  var highSunTInit = 1.0;
  if (UC_ENABLE_HIGH && !UC_LOW_TIER && UC_ENABLE_SUN && uc.highFlags.y > 0.5 && uc.highFlags.w > 0.5 && uc.sunDirLux.w > 0.0) {
    let tSh = min(interval.y, min(slabMidT, 85000.0));
    let pSh = rayDir * tSh;
    let hSh = uc.cameraUp.w + ucHeightDelta(pSh);
    highSunTInit = ucHighSunTransmittance(pSh, hSh, ucUnitUpAt(pSh), uc.sunDirLux.xyz);
  }
  var lastLitP0 = 0u;
  var lastLitP1 = pack2x16float(vec2f(0.0, highSunTInit));
  // Single per-ray global weather fetch site packed into 3 u32s (cuts 12 -> 3 live VGPRs across the march loop;
  // completely compiled out to 0 VGPRs when UC_ENABLE_GLOBAL_DRIVE is false).
  // Align 12000 m threshold strictly with ucLowMacroPotential (eliminates the 12-14 km altitude 20 km blind ring!).
  let gCtxActive = UC_ENABLE_GLOBAL_DRIVE && uc.globalCloud.x > 0.5 && (uc.globalCloud.y > 0.005 || uc.globalCloud.z > 0.5);
  let gCtxNeedNear = UC_HIGH_ALT_MARCH || uc.globalCloud.z > 0.5 || uc.cameraUp.w >= 12000.0;
  let gCtxStepM = select(2400.0, 900.0, uc.globalRegionMeta.x > 0.5 || uc.synopticD.w > 0.5);
  var gCtxPacked = ucPackGlobalLowCtx(ucDefaultGlobalLowCtx());
  var gCtxDist = -1.0e9;

  let loopSteps = select(maxSteps, max(maxSteps, 92u), UC_ENABLE_VDB && vdbActive);
  for (var i = 0u; i < loopSteps; i++) {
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
    let nearScale = select(
      1.0,
      mix(0.55, 1.0, smoothstep(0.0, 320.0, shellT)),
      atObserverInside
    );
    let farFineBoost = mix(1.0, 1.75, smoothstep(92000.0, 170000.0, rayT));
    let localMaxFine = min(effMaxStep * farFineBoost, vertCap);
    let baseFine = (uc.marchA.y * nearScale + interval.x * 0.0020 + shellT * uc.marchA.w) * highAltStepBoost;
    // Lean outer-skin refinement in the near field (rayT < 5.2 km, T > 0.40) plus gentle 0.86x skin polish
    // ONLY on high-altitude downward entry (interval.x > 6 km, T > 0.55) so low-altitude/upward cloud seas pay 0 extra cost.
    let nearSkinW = select(1.0, mix(0.76, 1.0, smoothstep(1400.0, 5200.0, rayT)), rayT < 5200.0 && T > 0.40);
    let highBaySkinW = select(1.0, mix(0.86, 1.0, smoothstep(18000.0, 24500.0, rayT)), interval.x > 6000.0 && T > 0.55 && rayT < 24500.0);
    let nearRimRefine = select(1.0, min(nearSkinW, highBaySkinW), !UC_LOW_TIER && inFine && !inFastSkip);
    let deepStepScale = mix(1.0, 1.72, smoothstep(0.34, 0.04, T));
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
      let baseHeroCap = mix(175.0, 360.0, smoothstep(10000.0, 44000.0, rayT)) * mix(1.0, budgetScale, 0.35);
      let streakBoost = select(1.0, 1.25, emptyStreak >= 3u && rayT > 16000.0);
      let heroProbeCap = min(460.0, baseHeroCap * streakBoost);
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
        // Cap mid-range coarse skip strictly by in-shell depth `shellT < 9.5 km` across ALL tiers
        // (Low tier uses a lean 280 m base so 1/16-res rays never blind-leap 1 km over 500 m bay puffs!).
        let coarseDistScale = mix(1.0, 1.38, smoothstep(6000.0, 22000.0, interval.x));
        let baseCoarseCap = select(210.0, 250.0, UC_LOW_TIER);
        let coarseT = smoothstep(2600.0, 9500.0, shellT);
        // Quadratic ramp on UC_LOW_TIER keeps mid-bay shellT=4..6 km coarse step <= ~450 m (prevents single-ray 4x4 dark holes!).
        let coarseCurve = select(coarseT, coarseT * coarseT, UC_LOW_TIER);
        let nearCoarseCap = select(
          4200.0,
          mix(baseCoarseCap * coarseDistScale, 4200.0, coarseCurve),
          shellT < 9500.0 && rayT < 26000.0
        );
        let desiredCoarse = min(nearCoarseCap, min(vertCoarse, mix(tightLen, geoLen, farBlend)));
        var upperExit = interval.y;
        if (UC_ENABLE_VDB && shallowRoots.y > rayT - 0.5 && localMu >= -0.002) {
          let exitMu = max(0.005, abs(rayMu0 + shallowRoots.y * invR0));
          let exitPad = clamp(0.65 / exitMu, 2.5, 140.0);
          upperExit = min(interval.y, shallowRoots.y + exitPad);
        }
        coarseLen = min(upperExit - rayT, max(uc.marchA.y * 0.5, desiredCoarse));
      }

      // Zero-blind-leap coarse probe strictly within in-shell depth `shellT < 7.2 km` (enabled on Low tier too:
      // 1/16-res cost is ~0.04 ms and completely eliminates whole-cloud disappearances / 1 km blind leaps!).
      var hitShallow = false;
      var loT = prevEmptyT;
      let nearGapSafe = !isUpper && shellT < 7200.0 && rayT < 26000.0;
      let probeEndT = min(stopLimit, rayT + coarseLen * select(rawSkipJit, mix(0.85, 1.0, rawSkipJit), nearGapSafe));
      var hiT = probeEndT;
      if (!isUpper) {
        let probeT0 = hiT;
        let bisectStop = fineStep * select(2.4, 1.85, nearGapSafe);
        for (var bIter = 0u; bIter < 4u; bIter++) {
          let evalT = select(0.5 * (loT + hiT), probeT0, bIter == 0u);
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
          if (hiT - loT <= bisectStop) {
            break;
          }
        }
      }
      if (hitShallow) {
        stateBits = 1u | (defaultNegQEnc << 16u);
        resumeGuardT = hiT;
        let entryBaseT = max(interval.x, loT);
        let entrySpan = max(16.0, hiT - entryBaseT);
        prevEmptyT = entryBaseT;
        rayT = entryBaseT + min(fineStep, entrySpan) * rawJitter;
        continue;
      }

      // Unified single-site 2D cell + cylinder analytic DDA skip for upper air (isUpper) and shallow clear gaps:
      var insideHero = false;
      if (UC_ENABLE_VDB && vdbActive && rayT < 86000.0 && (isUpper || hStart > uc.shell.x + 140.0)) {
        let hSkip = ucHeroUpperSkip(startPos, rayDir, hStart, dhS, rayT, coarseLen, minAdv, gCtx);
        if (hSkip.insideHero == 0u) {
          let safeSpan = select(coarseLen, max(minAdv, probeEndT - rayT), nearGapSafe);
          let jumpLen = select(min(safeSpan, max(minAdv, hSkip.stepM)), max(minAdv, hSkip.stepM), isUpper);
          let nextT = min(stopLimit, rayT + jumpLen);
          rayT = nextT;
          prevEmptyT = nextT;
          stateBits = (stateBits & 0x0000000fu) | (defaultNegQEnc << 16u);
          continue;
        }
        insideHero = true;
        let heroStep = max(
          uc.marchA.y * 0.85,
          min(fineStep * 1.75, heroProbeCap * 0.92)
        );
        coarseLen = min(coarseLen, min(hSkip.stepM, heroStep));
      } else if (isUpper) {
        rayT = stopLimit;
        prevEmptyT = stopLimit;
        stateBits = (stateBits & 0x0000000fu) | (defaultNegQEnc << 16u);
        continue;
      }

      let probeT = min(stopLimit, rayT + coarseLen * select(rawSkipJit, mix(0.85, 1.0, rawSkipJit), nearGapSafe));
      let hitHero = UC_ENABLE_VDB && vdbActive && insideHero && probeT < 86000.0;
      if (hitHero) {
        // Triggered purely by a conservative Hero cylinder: enter in inFastSkip (bit 1) + prevInHero (bit 2).
        stateBits = (1u | 2u | 4u) | (defaultNegQEnc << 16u);
        resumeGuardT = probeT;
        let entryBaseT = max(interval.x, prevEmptyT);
        let heroSpan = max(16.0, probeT - entryBaseT);
        prevEmptyT = entryBaseT;
        rayT = entryBaseT + min(fineStep, heroSpan) * rawJitter;
        continue;
      }
      let advanceT = select(min(stopLimit, rayT + coarseLen), probeEndT, nearGapSafe);
      prevEmptyT = select(probeT, advanceT, nearGapSafe);
      let nextStreak = select(0u, min(emptyStreak + 1u, 255u), insideHero);
      stateBits = (stateBits & 0x0000000fu) | (nextStreak << 8u) | (defaultNegQEnc << 16u);
      rayT = advanceT;
      continue;
    }

    let localMuF = rayMu0 + rayT * invR0;
    let fastMult = select(1.42, 2.05, emptyStreak >= 5u && shellT > 3600.0);
    let nearFastCap = select(fastMult, mix(1.22, fastMult, smoothstep(200.0, 1200.0, shellT)), atObserverInside);
    let vertFastCap = max(fineStep * 1.4, 240.0 / max(0.02, abs(localMuF)));
    // Keep in-envelope fastSkip bounded by in-shell depth `shellT` across all tiers (Low uses 165..280 m)
    // so neither High nor Low strides 920 m straight through mid-range bay puffs.
    let fastDistScale = mix(1.0, 1.32, smoothstep(6000.0, 22000.0, interval.x));
    let fastCapLo = select(105.0, 165.0, UC_LOW_TIER);
    let fastCapHi = select(195.0, 280.0, UC_LOW_TIER);
    let nearFastCapInner = mix(fastCapLo, fastCapHi, smoothstep(2600.0, 10000.0, shellT)) * fastDistScale;
    let nearFastDistCap = mix(nearFastCapInner, 920.0, smoothstep(9500.0, 16000.0, shellT));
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
    // Centered probe inside inFastSkip reduces inter-ray phase decoherence across shallow gap borders.
    let sampleT = select(rayT, min(interval.y, rayT + stepLen * mix(0.35, 0.75, rawSkipJit)), inFastSkip);
    let relPos = rayDir * sampleT;
    let dh = ucHeightDelta(relPos);
    let h = uc.cameraUp.w + dh;
    // View-invariant Nyquist footprint: combines pixel angular footprint with purely distance-based radial step scale
    // (independent of camMovingTemporal and rayMu0/vertCap!) so clouds NEVER morph when starting/stopping or tilting,
    // while preventing 150-200 m march steps at 4-8 km from aliasing 30 m 2x detail harmonics into sand grain.
    let angFootprint = sampleT * uc.mapScale.w * highAltFootBoost;
    let radialStepEst = uc.marchA.y + sampleT * uc.marchA.w;
    let stepNyquistFloor = radialStepEst * mix(
      0.26,
      0.40,
      select(smoothstep(8000.0, 16000.0, uc.cameraUp.w), 1.0, UC_HIGH_ALT_MARCH)
    );
    let effFootprint = max(angFootprint, stepNyquistFloor);

    let litSkipped = (stateBits & 8u) != 0u;
    let isLowTierMarch = UC_LOW_TIER || uc.marchB.w < 16.0;
    let inPannusBand = UC_ENABLE_PANNUS && h < uc.shell.x - 80.0 && gCtx.fx.x > 0.15;
    let contiguousTail = !inFastSkip && (sampleT - lastLitT) <= fineStep * 2.35;
    let deepReuseT = select(0.68, 0.78, isLowTierMarch);
    let solidReuseT = select(0.26, 0.36, isLowTierMarch);
    let farContigReuse = sampleT > 16000.0 && T < 0.84 && !litSkipped;
    let reuseDeepLit = contiguousTail && (T < solidReuseT || ((T < deepReuseT || inPannusBand) && !litSkipped) || farContigReuse);
    let detMode = select(select(2u, 5u, T < 0.44 && !prevInHero), 4u, inFastSkip);

    let skipDeepShallowVdb = !inFastSkip && h <= uc.shell.y && !prevInHero && (T < 0.45 || h <= uc.shell.x + 180.0);
    let checkVdb = UC_ENABLE_VDB && vdbActive && sampleT < 86000.0 && !skipDeepShallowVdb;
    let highSunT = select(1.0, unpack2x16float(lastLitP1).y, UC_ENABLE_HIGH);
    let convSupp = ucConvectiveSuppression(highSunT);
    let emptyW = UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
    let primary = ucEvaluatePrimaryDensity(relPos, h, dh, effFootprint, sampleT, detMode, emptyW, false, checkVdb, !reuseDeepLit, convSupp, gCtx);
    let eval = primary.eval;
    let curInHero = UC_ENABLE_VDB && (eval.inHeroBounds != 0u);
    stateBits = (stateBits & ~4u) | select(0u, 4u, curInHero);

    if (eval.sigma > 1.5e-5) {
      if (inFastSkip) {
        // Never allow fine-step re-entry jitter to overshoot the positive cloud probe we just found!
        stateBits = (stateBits & 0xffff000cu) | 1u;
        resumeGuardT = sampleT;
        let reBaseT = max(interval.x, prevEmptyT);
        let backSpan = max(8.0, sampleT - reBaseT);
        rayT = reBaseT + min(backSpan * 0.85, fineStep * 0.55) * mix(0.25, 0.90, rawJitter);
        continue;
      }
      // Unpack previous-sample payload STRICTLY inside the cloud branch AFTER ucEvaluatePrimaryDensity
      // (zero extra live VGPRs across the density tree or across the else branch!).
      let hi16 = stateBits >> 16u;
      let prevWasCloud = hi16 >= 32768u;
      let prevSigma = select(0.0, f32(hi16 - 32768u) * 1.0e-5, prevWasCloud);
      let sEnc = 32768u + u32(clamp(eval.sigma * 100000.0 + 0.5, 1.0, 32767.0));
      stateBits = (stateBits & 0x0000000fu) | 16u | (sEnc << 16u);
      resumeGuardT = -1.0;
      let nearFade = select(
        1.0,
        smoothstep(3.0, 32.0, sampleT) * mix(0.20, 1.0, smoothstep(32.0, 175.0, sampleT)),
        atObserverInside
      );
      // Zero-VGPR signed-margin crossing pre-integration + tail-spike-safe trapezoid:
      //   - Empty -> Cloud: uses exact negative margin from prev empty sample to scale grazing rim span fEnter
      //     (eliminates single-hit 0.45 alpha spikes without altering cut or reviving open-ocean haze!).
      //   - Cloud -> Cloud: caps delayed prevSigma carry on tiny trailing wisps (< 2.2x eval.sigma) so a
      //     5e-5 tail sample NEVER jumps alpha by +0.218!
      var effSigma = eval.sigma;
      {
        let trapDistW = 1.0 - smoothstep(22000.0, 36000.0, sampleT);
        let trapW = smoothstep(0.16, 0.72, T) * trapDistW;
        if (trapW > 0.002) {
          if (prevWasCloud) {
            let safeTrap = min(0.5 * (prevSigma + eval.sigma), eval.sigma * 2.2);
            effSigma = mix(eval.sigma, safeTrap, trapW);
          } else {
            let prevNegQ = f32(hi16) / 32767.0 - 1.0;
            let curPosQ = clamp(eval.sigma / max(1e-4, UC_PEAK_SIGMA_BASE * uc.cloudShape.y), 0.01, 1.0);
            let fEnter = clamp(curPosQ / max(1e-4, curPosQ - prevNegQ), 0.24, 1.0);
            effSigma = mix(eval.sigma, eval.sigma * (0.55 * fEnter + 0.22), trapW);
          }
        }
      }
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
      let qEnc = u32(clamp(eval.baseRelief * 32767.0, 0.0, 32767.0));
      prevEmptyT = sampleT;
      let nextStreak = min(emptyStreak + 1u, 255u);
      stateBits = (stateBits & 0x0000000fu) | (nextStreak << 8u) | (qEnc << 16u);
      if (UC_ENABLE_VDB && h > uc.shell.y + 0.25) {
        if (nextStreak >= 3u && sampleT >= resumeGuardT) {
          stateBits = (1u << 8u) | (qEnc << 16u);
          rayT += stepLen;
          continue;
        }
      } else if (atObserverInside && T > 0.999 && nextStreak >= 2u && !curInHero && eval.dimProfile <= 0.0005 && sampleT >= resumeGuardT) {
        // When starting inside the cloud altitude band but actually looking through clear open air (T > 0.999),
        // exit straight to coarse empty-space skipping after 2 clear steps (from either inFine or inFastSkip).
        stateBits = qEnc << 16u;
        rayT += stepLen;
        continue;
      } else if (!inFastSkip) {
        let subBaseGap = h < uc.shell.x - 80.0 && gCtx.fx.x > 0.05;
        if ((nextStreak >= 2u || subBaseGap) && sampleT >= resumeGuardT) {
          stateBits |= 2u;
        }
      } else if ((nextStreak & 3u) == 3u) {
        if (!curInHero && eval.dimProfile <= 0.0005) {
          stateBits = qEnc << 16u;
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
