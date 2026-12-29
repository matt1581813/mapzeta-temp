// Runtime (lcTier >= 1u) volumetric cloud ray integrator for CloudSceneMarch and CloudSilhouetteOverride.
// Injected into `cloudSceneMarch.wgsl` at `/* CLOUD_TRACE_CLOUD_RAY */` for Ultra/High/Medium/Low tiers.

fn lcAperiodicBlueNoise4(pixel: vec2u) -> vec4f {
  // Wavy-patch PCG2D toroidal shift on 4-channel Void-and-Cluster blue noise:
  // preserves 1:1 local texel adjacency inside organic ~64x64 patches (100% isotropic blue-noise spectrum,
  // zero `(0.116, -0.166)` IGN diagonal lattice FFT peaks), eliminates straight 64px/171px grid lines, and
  // breaks 64px (`170.67 px` at 1440p) periodicity across 4 decorrelated channels.
  let pf = vec2f(pixel);
  let wave = vec2i(
    i32(floor(9.0 * sin(pf.y * 0.173) + 6.0 * cos(pf.y * 0.067))),
    i32(floor(9.0 * sin(pf.x * 0.157) + 6.0 * cos(pf.x * 0.079)))
  );
  let blk = vec2u(vec2i(pixel) + wave + vec2i(128, 128)) >> vec2u(6u);
  var h = blk.x * 1664525u + blk.y * 1013904223u + 374761393u;
  h = ((h >> 15u) ^ h) * 2246822519u;
  h = (h >> 13u) ^ h;
  let shift = vec2u(h & 63u, (h >> 6u) & 63u);
  let coord = (pixel + shift) & vec2u(63u);
  return textureLoad(lcBlueNoiseTex, vec2i(coord), 0);
}

struct LcLightSlot {
  s: f32,
  w: f32,
  rhoHCol: u32,
  transFoot: u32,
};

struct LcDensitySummary {
  nPlaces: u32,
  raw: f32,
  trans: f32,
  alpha: f32,
  distM: f32,
  rgbScale: f32,
  hitCloud: bool,
};

fn lcPackLightSlot(w: f32, moment: f32, rhoW: f32, hColW: f32, transW: f32, footW: f32) -> LcLightSlot {
  let invW = 1.0 / max(w, 1e-7);
  return LcLightSlot(
    moment * invW,
    w,
    pack2x16float(vec2f(clamp(rhoW * invW, 0.0, 2.0), clamp(hColW * invW, 0.0, 1.0))),
    pack2x16float(vec2f(clamp(transW * invW, 0.0, 1.0), clamp(footW * invW, 0.0, 4096.0)))
  );
}

// Single-source-of-truth volumetric density march collecting up to 6 gap-safe, skin-first
// opacity-weighted representative lighting slots. Shared by two-pass Queue 1 density dispatch
// (zero lighting VGPRs) and inline Queue 2 / SilhouetteOverride / Diagnostic evaluation.
fn lcTraceCloudDensity(
  dir: vec3f,
  ray: LcViewRay,
  clippedByScene: bool,
  surfaceDistM: f32,
  softFadeM: f32,
  pixelPos: vec2f,
  outPlaces: ptr<function, array<LcLightSlot, 6>>
) -> LcDensitySummary {
  /* CLOUD_DIAG_TRACE_INIT */
  let sun = normalize(select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0));
  let mu = clamp(dot(dir, sun), -1.0, 1.0);
  let extinction = lcCloudExtinctionCoeff();
  let velocity = lcHorizontal(dir);
  let radial = abs(dot(dir, lc.localUp.xyz));
  let quality = sqrt(84.0 / lc.cloudFlow.w);
  let pixelPitch = max(0.00006103515625, lc.rayInfo.z * dot(dir, lc.camForward.xyz));

  var trans = 1.0;
  var arcs = vec2f(0.0);
  var distances = vec2f(0.0);

  // Decoupled representative-point lighting queue (Overclock.js-inspired): collects up to 6 compact
  // 16-byte opacity-weighted centroids during density march (never interpolating across empty-air gaps),
  // then runs `lcRadianceFast` in lockstep post-march (either in Pass B or inline for Q2/Override).
  var nPlaces = 0u;
  var curW = 0.0;
  var curMoment = 0.0;
  var curRhoW = 0.0;
  var curHColW = 0.0;
  var curTransW = 0.0;
  var curFootW = 0.0;
  var curStartS = 0.0;
  var curLastS = 0.0;
  var curEndT = 0.0;
  var hadGap = false;
  let maxPlaces = 6u;
  let dueLo = select(0.055, 0.085, lcTier >= 2u);
  let dueHi = select(0.36, 0.42, lcTier >= 2u);

  let aboveTopM = max(0.0, lc.camForward.w - (lc.cloudGeom.x + lc.cloudGeom.y));
  // Lower Ultra radial gate (`0.025..0.11`) so 30..60 km oblique aerial puffs (`31_sunny_highalt_5500m`,
  // elevation -4..-8 deg, radial = 0.07..0.14) retain 17.5 m vertical slab refinement instead of
  // dropping into 200+ m far-shell steps and striping horizontally.
  let aerialPush = smoothstep(400.0, 2000.0, aboveTopM) * smoothstep(select(0.025, 0.08, lcTier >= 2u), select(0.11, 0.20, lcTier >= 2u), radial);
  // Keep Ultra (`lcTier == 1u`) 100% uncompromised across horizontal cloud-sea tops (`04_cloud_top` at 2400 m);
  // only High/Med/Low (`lcTier >= 2u`) apply mid/far top-skim relaxation.
  let topSeaSkimW = select(0.0, smoothstep(10.0, 75.0, aboveTopM) * (1.0 - smoothstep(800.0, 2200.0, aboveTopM)), lcTier >= 2u);
  // Pure compile-time rotation-invariant radial shells (shared by shellJoinCap and inFarShell):
  //   Ultra (1): alpha=0.0068, invLogStep=147.5581, capShell=82000m, dsCap=558m (C0 continuous at 82km)
  //   High  (2): alpha=0.0104, invLogStep=96.6530, capShell=57828.9m, dsCap=601.4m
  //   Med/Lo(3): alpha=0.0115, invLogStep=87.4555, capShell=57391m, dsCap=660m
  let farAlpha = select(0.0068, select(0.0104, 0.0115, lcTier == 3u), lcTier >= 2u);
  let farLogStep = select(0.00677699, select(0.01034629, 0.01143438, lcTier == 3u), lcTier >= 2u);
  let farInvLog = select(147.5581, select(96.6530, 87.4555, lcTier == 3u), lcTier >= 2u);
  let farDsCap = select(558.0, select(620.0, 660.0, lcTier == 3u), lcTier >= 2u);
  let farCapShell = select(82000.0, select(57828.9, 57391.0, lcTier == 3u), lcTier >= 2u);
  let camRotLocked =
    dot(lc.camForward.xyz, lc.prevForward.xyz) > 0.99999995 &&
    dot(lc.camRight.xyz, lc.prevRight.xyz) > 0.99999995;
  let camStaticSteady = camRotLocked && dot(lc.prevCloudMotion.xyz, lc.prevCloudMotion.xyz) < 0.0025;
  let clipRelax = select(1.0, select(1.65, 2.95, lcTier >= 2u), clippedByScene);
  let tierStepNear = select(1.36, select(1.60, 1.66, lcTier == 3u), lcTier >= 2u) * clipRelax;
  let farPxMult = select(2.96, select(3.12, 3.56, lcTier == 3u), lcTier >= 2u) * clipRelax;
  let farBaseCap = select(13.6, select(15.0, 18.6, lcTier == 3u), lcTier >= 2u) * clipRelax;
  let farPxSlope = select(1.52, select(1.56, 1.88, lcTier == 3u), lcTier >= 2u);
  let pxU = vec2u(floor(pixelPos));
  let bn = lcAperiodicBlueNoise4(pxU);
  let tCycleRot = 0.61803398875 * f32((u32(lc.localUp.w) >> 2u) & 63u);
  let horizonRelaxStart = select(3200.0, select(3000.0, 2850.0, lcTier == 3u), lcTier >= 2u) * lc.cloudGeom.z;
  let horizonRelaxRate = select(0.000148, select(0.000160, 0.000205, lcTier == 3u), lcTier >= 2u);
  let horizonRelaxCap = select(2.60, select(2.80, 3.18, lcTier == 3u), lcTier >= 2u);
  let tierTransExitBase = mix(select(0.029, select(0.038, 0.042, lcTier == 3u), lcTier >= 2u), 0.084, topSeaSkimW);
  let camInCloud = ray.s0.x < 1.0;
  let inCloudExit = select(0.036, 0.052, lcTier >= 2u);
  let clipExit = select(0.042, 0.080, lcTier >= 2u);
  let tierTransExit = select(select(tierTransExitBase, clipExit, clippedByScene), inCloudExit, camInCloud);
  // Solar disc closure is owned solely by `cloudSolarDiscDiffusion.wgsl` after 3-layer cloud merge;
  // keep the low-cloud raymarch early-exit strictly angle-invariant with zero solar-cone branch.
  let transExit = tierTransExit;
  let ultraTransStretch = select(2.55, 2.45, camInCloud);
  let highTransStretch = select(2.55, 3.18, camInCloud);
  let transStretchMax = select(ultraTransStretch, select(highTransStretch, 3.35, lcTier == 3u), lcTier >= 2u);
  let ultraHeightCapM = mix(36.0, 17.5, aerialPush);
  let ultraHeightCapFrac = mix(0.036, 0.018, aerialPush);
  let heightCapM = select(ultraHeightCapM, select(46.0, 52.0, lcTier == 3u), lcTier >= 2u);
  let heightCapFrac = select(ultraHeightCapFrac, select(0.046, 0.052, lcTier == 3u), lcTier >= 2u);
  let rCam = lc.planet.x + lc.camForward.w;
  let rCamSq = rCam * rCam;
  let dirUp = dot(dir, lc.localUp.xyz);
  let twoRCamDirUp = 2.0 * rCam * dirUp;
  let invScale = 1.0 / max(0.5, lc.cloudGeom.z);
  let invLayerDepth = 1.0 / lc.cloudGeom.y;
  let baseFarStart = select(15000.0, 24000.0, lcTier >= 2u);
  let farShellStart = mix(baseFarStart + 48000.0 * aerialPush, 9800.0, topSeaSkimW * (1.0 - smoothstep(0.08, 0.24, radial)));
  let isLimbRay = ray.sky > 0.0 && ray.sky < 1.0;
  var litGroups = 0u;

  let arcCount = select(2, 1, lcShortNear == 1u);
  for (var arc = 0; arc < arcCount; arc++) {
    let secondArc = lcShortNear == 0u && arc == 1;
    if (secondArc && curW > 0.0) {
      hadGap = true;
    }
    let seg = select(ray.s0, ray.s1, secondArc);
    let coverage = select(1.0, ray.sky * smoothstep(0.5, 0.93, ray.sky), seg.x > lc.rayInfo.y);
    var t = seg.x;
    var emptyUntil = t;
    var shellNext = -1.0;
    var index = 0;
    var emptyMode = 1u;
    var staggerNext = true;
    if (seg.y <= seg.x || trans <= transExit) {
      break;
    }
    let dy = radial + seg.y / lc.planet.x;
    let heightCap = min(heightCapM, heightCapFrac * lc.cloudGeom.y) / dy;

    while (t < seg.y && trans > transExit) {
      if (emptyMode > 0u && emptyUntil <= t) {
        let horizDist = max(abs(velocity.x), abs(velocity.y)) * t;
        let maxEmptyHoriz = select(128500.0, 43500.0, lc.cloudWeather.x >= 0.78);
        if (horizDist >= maxEmptyHoriz) {
          emptyUntil = seg.y;
        } else {
          // Provably conservative 3-level 3D Max-Mass Pyramid DDA skipping (`Mip 3 -> Mip 2 -> Mip 1`,
          // covering Near +-10.24 km @ 80 m and Mid +-36.86 km @ 288 m). Inside the 3D pyramid, run 3D
          // DDA first so we skip the redundant 2D column DDA whenever 3D already finds an empty leap;
          // pull back by a distance-matched stagger buffer (48..140 m) instead of a flat 295 m.
          let skip3dMinT = select(120.0, 135.0, seg.x < 1.0);
          let basePull3d = select(
            mix(64.0, 140.0, smoothstep(8000.0, 22000.0, horizDist)),
            115.0,
            seg.x < 1.0
          );
          var skipM = 0.0;
          if (t >= skip3dMinT && horizDist < 33200.0 && seg.y - t > basePull3d) {
            let rawSkip3d = lcEmptyRun3D(dir * t, dir, velocity, seg.y - t);
            skipM = max(0.0, rawSkip3d - basePull3d);
          }
          if (skipM <= 0.0) {
            skipM = lcEmptyRun(dir * t, dir, velocity, seg.y - t);
          }
          if (skipM > 0.0) {
            let end = min(seg.y, t + skipM + 0.25);
            emptyUntil = end;
            staggerNext = true;
            if (curW > 0.0) {
              hadGap = true;
            }
            /* CLOUD_DIAG_SKIP */
            t = end;
            continue;
          }
          // Match non-empty backoff to 3D Mip-1 / 2D cascade cell pitch so occupied cells never thrash.
          emptyUntil = t + select(140.0, select(340.0, 1450.0, horizDist > 41500.0), t > 9800.0);
        }
      }

      let inFarShell = lcShortNear == 0u && t >= farShellStart;
      var nominal: f32;
      var count: i32;
      var end: f32;
      var ds: f32;
      var jitterAmp = 0.0;
      var useTemporalRot = false;

      if (inFarShell) {
        // 1-FMA recurrence on contiguous cloud steps (snapping via log/exp ONLY on initial shell entry
        // or after an empty-space skip leap; anchored at 9800 m <= min(farShellStart)).
        var nextShell: f32;
        if (abs(t - shellNext) < 0.25) {
          nextShell = select(t + farDsCap, min(farCapShell, t * (1.0 + farAlpha)), t < farCapShell - 0.5);
        } else if (t < farCapShell - 0.5) {
          let kNext = floor(log(max(1.0, t * (1.0 / 9800.0))) * farInvLog + 1e-4) + 1.0;
          nextShell = min(farCapShell, 9800.0 * exp(kNext * farLogStep));
        } else {
          let mNext = floor(max(0.0, t - farCapShell) / farDsCap + 1e-4) + 1.0;
          nextShell = farCapShell + mNext * farDsCap;
        }
        shellNext = nextShell;
        end = min(seg.y, max(t + 1.0, nextShell));
        ds = end - t;
        nominal = select(farDsCap, t * farAlpha, t < farCapShell);
        count = 1;
        // Temporally rotate blue-noise step phases on stationary Ultra views (`camStaticSteady`) so
        // 15..58 km twilight/dawn cloud rims (`25_dawn`, `12_twilight`, `02b`) integrate to smooth
        // stipple-free silhouettes over TSR instead of freezing 1-sample spatial blue noise forever,
        // while keeping all moving/panning/windy views 100% deterministic (zero pan pulsing).
        useTemporalRot = !clippedByScene && !isLimbRay && lcTier == 1u && camStaticSteady;
        if (!isLimbRay) {
          let ultraShellJit = mix(0.36, 0.46, aerialPush) * (1.0 - smoothstep(34000.0, 58000.0, t));
          let highShellJit = mix(0.65, 0.22, aerialPush) * (1.0 - smoothstep(45000.0, 92000.0, t));
          jitterAmp = select(ultraShellJit, highShellJit, lcTier >= 2u);
        }
      } else {
        let shellJoinCap = min(farDsCap, farShellStart * farAlpha);
        // Gate step-pitch tightening and wisp/fringe guards on actual cloud contact (`inCloudContact`, smoothly 0
        // in empty air `trans == 1.0`) so empty-air marching never takes 6..16 m micro-steps before hitting a cloud.
        let inCloudContact = smoothstep(0.004, 0.045, 1.0 - trans);
        // Decouple physical Z-axis raymarch step length (`stepPitch`) from native 1440p/4K XY detail
        // filter resolution (`pixelPitch`): keeps Z step counts resolution-independent on native 1440p Ultra
        // while `lcFootprint(s * pixelPitch, nominal)` resolves full native 2560x1440 lateral sharpness!
        let ultraSkinPitch = mix(0.00182, 0.00124, inCloudContact * smoothstep(0.35, 0.88, trans));
        let stepPitch = select(
          pixelPitch,
          max(pixelPitch, ultraSkinPitch * max(0.25, dot(dir, lc.camForward.xyz))),
          lcTier == 1u
        );
        let pxM = t * stepPitch;
        let inCloudCam = seg.x < 1.0;
        // Separate true in-cloud interior (`seg.x < 1 m`) from near-base exterior views (`26_near_cloud`,
        // `seg.x ~ 20..560 m`): keep close in-cloud steps (`t < 420 m`) super-fine (`2.0..12.8 m` on Ultra)
        // while near-base exterior views use `7.0..13.8 m` + 2x empty cruise.
        let inCloudW = select(0.0, 1.0, inCloudCam);
        let nonStormW = (1.0 - inCloudW)
                      * (1.0 - smoothstep(0.04, 0.16, lc.cloudWeather.y))
                      * (1.0 - smoothstep(0.62, 0.80, lc.organization.w));
        let midWispZone = smoothstep(4200.0, 6600.0, t) * (1.0 - smoothstep(11500.0, 15200.0, t));
        let midWispGuard = select(0.0, nonStormW * inCloudContact * smoothstep(0.46, 0.82, trans) * midWispZone, lcTier <= 2u);
        let lowSunFringeGuard = select(
          0.0,
          (1.0 - inCloudW)
            * (1.0 - topSeaSkimW)
            * inCloudContact
            * (1.0 - smoothstep(0.06, 0.20, lc.cloudWeather.y))
            * (1.0 - smoothstep(0.12, 0.24, dot(lc.localUp.xyz, sun)))
            * smoothstep(0.84, 0.94, mu)
            * smoothstep(0.28, 0.65, trans)
            * (1.0 - smoothstep(8500.0, 12500.0, t)),
          lcTier == 1u
        );
        let wispGuard = max(midWispGuard, lowSunFringeGuard);
        let effRelaxStart = mix(mix(horizonRelaxStart, 1500.0 * lc.cloudGeom.z, topSeaSkimW), 8800.0 * lc.cloudGeom.z, wispGuard);
        let horizonRelax = (1.0 + min(horizonRelaxCap, horizonRelaxRate * max(0.0, t - effRelaxStart))) * mix(1.0, 1.88, topSeaSkimW * smoothstep(2000.0, 6200.0, t));
        let midSlopeScale = mix(1.0, select(0.72, 0.74, lcTier >= 2u), wispGuard);
        let inCloudFarW = inCloudW * smoothstep(120.0, 420.0, t);
        let nearBaseW = (1.0 - smoothstep(15.0, 560.0, seg.x)) * (1.0 - inCloudW);
        let nearBaseFarW = nearBaseW * smoothstep(320.0, 960.0, t);
        let closeEntryW = max(inCloudFarW, 0.58 * nearBaseW);
        let ultraNearCapLo = select(1.55, 1.20, inCloudCam);
        let ultraNearCapHi = select(1.75, 1.55, inCloudCam);
        let nearStretchCap = mix(select(ultraNearCapLo, select(1.42, 1.65, lcTier == 3u), lcTier >= 2u), select(ultraNearCapHi, 1.95, lcTier >= 2u), max(inCloudFarW, 0.72 * nearBaseFarW));
        let nearStretch = mix(1.0, nearStretchCap, smoothstep(mix(0.68, 0.42, closeEntryW), mix(0.95, 0.88, closeEntryW), 1.0 - trans));
        let baseStretchLo = select(0.78, 0.76, lcTier >= 2u);
        let baseStretchHi = select(0.96, 0.95, lcTier >= 2u);
        let farStretchLo = select(mix(baseStretchLo, 0.58, max(smoothstep(12000.0, 22000.0, t), topSeaSkimW * smoothstep(2500.0, 6200.0, t))), 0.54, inCloudCam);
        let farStretchHi = select(mix(baseStretchHi, 0.90, max(smoothstep(12000.0, 22000.0, t), topSeaSkimW * smoothstep(2500.0, 6200.0, t))), 0.90, inCloudCam);
        let farStretch = mix(1.0, transStretchMax, smoothstep(farStretchLo, farStretchHi, 1.0 - trans));
        let transStretch = mix(nearStretch, farStretch, smoothstep(1800.0, 3800.0, t));
        let frequencyCap = (farBaseCap * lc.cloudGeom.z + (farPxSlope * midSlopeScale) * pxM) * horizonRelax;
        let rawFarStep = min(min((farPxMult * midSlopeScale) * pxM * horizonRelax, frequencyCap), shellJoinCap);
        let backlitLipStepCap = 16.0 + 0.85 * pxM;
        let farStep = mix(rawFarStep, min(rawFarStep, backlitLipStepCap), lowSunFringeGuard);
        let baseNearLo = select(3.6, 5.2, lcTier >= 2u);
        let baseNearHi = select(7.2, 9.2, lcTier >= 2u);
        let nearBaseTargetLo = select(7.0, 9.4, lcTier >= 2u);
        let nearBaseTargetHi = select(13.8, 16.8, lcTier >= 2u);
        // Logarithmic near-camera micro-stepping (`2.0 m -> 6.0 m -> 12.8 m`) inside cloud decks (`inCloudCam`)
        // eliminates close-up Z-undersampling & curved slicing ribs (`19_noon`, Act 5 `f_0540`).
        let logInCloudNear = mix(select(2.0, 4.8, lcTier >= 2u), select(6.0, 8.8, lcTier >= 2u), smoothstep(0.0, 185.0, t));
        let inCloudTargetHi = select(12.8, 22.5, lcTier >= 2u);
        let inCloudStep = mix(logInCloudNear, inCloudTargetHi, smoothstep(185.0, 1400.0, t));
        let extNearStep = mix(
          mix(baseNearLo, nearBaseTargetLo, nearBaseW),
          mix(baseNearHi, nearBaseTargetHi, nearBaseW),
          smoothstep(120.0, 1400.0, t)
        );
        let nearStep = mix(extNearStep, inCloudStep, inCloudW) * quality;
        let entrySpan = select(72.0, 68.0, lcTier >= 2u);
        // Smooth C1 ramp on `entryEmptyDamp` (replaces hard `t > 60.0` boolean that caused the horizontal
        // step at `y = 979` in `26_near_cloud` where `seg.x` crossed 60 m!).
        let entryEmptyDamp = select(1.0, mix(1.0, 0.22, smoothstep(32.0, 135.0, t)), emptyMode > 0u);
        let entry = (1.0 - smoothstep(0.0, entrySpan, t - seg.x))
                  * (1.0 - smoothstep(350.0, 1600.0, t))
                  * entryEmptyDamp;
        let minEntryStep = select(3.0, select(3.8, 4.8, lcTier == 3u), lcTier >= 2u);
        let entryStep = max(minEntryStep, mix(0.052, 0.084, closeEntryW) / extinction);
        let local = mix(nearStep, min(nearStep, entryStep), entry) * tierStepNear;
        let blendedStep = mix(mix(local, farStep, smoothstep(820.0, 1500.0, t)), max(local, farStep), max(inCloudFarW, select(0.70, 0.72, lcTier >= 2u) * nearBaseFarW));
        let rawNominal = min(heightCap, blendedStep * transStretch);
        let joinBlend = smoothstep(farShellStart - 4500.0, farShellStart, t);
        nominal = mix(rawNominal, min(rawNominal, shellJoinCap), joinBlend);

        let countCutM = select(mix(18000.0, 32000.0, aerialPush), 18000.0, lcTier >= 2u);
        let closeSkin2 = !inCloudCam && (
          t < 260.0 ||
          (lcTier == 1u && litGroups == 0u && trans > 0.75 && t < 3500.0) ||
          (lowSunFringeGuard > 0.50 && litGroups < 2u && trans > 0.55)
        );
        let baseGroupCount = select(4, 2, closeSkin2);
        count = baseGroupCount;
        if (lcShortNear == 0u && t >= countCutM) {
          count = select(1, 2, lcTier == 1u && !inCloudCam);
        }
        // Enable temporal golden-ratio blue-noise phase rotation on in-cloud interior cameras (`inCloudCam`)
        // and steady stationary Ultra views (`camStaticSteady`, covering 0..58 km twilight/dawn cloud edges
        // in `25_dawn`, `12_twilight`, `02b`), while keeping rotating/panning/windy views deterministic.
        useTemporalRot = !clippedByScene && !isLimbRay && (inCloudCam || (lcTier == 1u && camStaticSteady));
        if (staggerNext) {
          staggerNext = false;
          if (count >= 2 && !isLimbRay) {
            var staggerFade = 1.0;
            if (lcShortNear == 0u && lcTier < 2u && !inCloudCam) {
              staggerFade = 1.0 - smoothstep(36000.0, 58000.0, t);
            }
            if (index == 0 && (t >= 10.0 || seg.x >= 10.0 || inCloudCam)) {
              let rot = select(0.0, tCycleRot, useTemporalRot);
              let staggerRand = fract(bn.g * staggerFade + rot);
              count = 1 + min(count - 1, i32(floor(staggerRand * f32(count))));
            } else {
              let gSpan = max(1.0, f32(count) * nominal);
              let latticeFrac = 1.0 - fract(t / gSpan + bn.g * 0.85 * staggerFade);
              count = clamp(i32(ceil(latticeFrac * f32(count))), 1, count);
            }
          }
        }
        // Decouple integration advance from nominal so lcFootprint preserves original detail scale.
        var advance = nominal;
        if (lcPhaseBQ1 == 1u) {
          let rangeRoom = min((t - 185.0) / 235.0, (8000.0 - t) / 2400.0);
          let entryRoom = (t - seg.x - 72.0) / 108.0;
          let viewRoom = min((0.98 - mu) / 0.07, (0.96 - dirUp) / 0.12);
          let rayRoom = min(min(rangeRoom, entryRoom), viewRoom);

          // Intersect cache headroom for every group size, including staggered triples.
          let pitchRef = nominal * invScale;
          let invPitch = 1.0 / pitchRef;
          let bud2 = max(27.9 * invPitch - 2.0, pitchRef - 14.05);
          let bud3 = max(18.6 * invPitch - 2.0, pitchRef - 9.37);
          let bud4 = max(13.95 * invPitch - 2.0, pitchRef - 7.025);
          let lowRoom = 36.95 * invPitch - 2.0;
          let cacheRoom = min(min(bud2, bud3), min(bud4, lowRoom));
          let strideRoom = 2.0 - nominal * (2.0 / 25.9);
          let room = smoothstep(0.0, 1.0, min(rayRoom, min(cacheRoom, strideRoom)));
          let gain = 0.32 * smoothstep(0.004, 0.075, 1.0 - trans);
          let weight = room * (1.0 - wispGuard) * smoothstep(0.10, 0.30, trans);
          advance += min(max(0.0, heightCap - nominal), nominal * gain * weight);
        }
        end = min(seg.y, t + f32(count) * advance);
        if (lcShortNear == 0u && end > farShellStart) {
          end = farShellStart;
          count = max(1, min(count, i32(ceil((end - t) / max(nominal, 1.0)))));
        }
        ds = (end - t) / f32(count);
        let ultraFarJit = mix(
          1.0 - smoothstep(28000.0, 52000.0, t),
          1.0 - smoothstep(56000.0, 88000.0, t),
          aerialPush
        );
        let farJitterFade = select(
          ultraFarJit,
          mix(mix(0.58, 1.0, 1.0 - smoothstep(13000.0, 17000.0, t)), 1.0, aerialPush),
          lcTier >= 2u
        );
        let jitStart = select(12.0, 2400.0, lcTier >= 2u);
        let jitEnd = select(165.0, 6000.0, lcTier >= 2u);
        let fringeJitCalm = 1.0 - 0.22 * lowSunFringeGuard;
        let extJitterRamp = select(0.62, 0.44, lcTier >= 2u) * smoothstep(jitStart, jitEnd, t) * fringeJitCalm;
        let inCloudJit = mix(0.68, 0.82, smoothstep(18.0, 360.0, t));
        jitterAmp = mix(extJitterRamp, inCloudJit, inCloudW) * farJitterFade;
        if (isLimbRay) {
          jitterAmp = 0.0;
        }
      }

      let firstIdx = index;
      index += count;
      // Exact zero-loss whole-group empty-air proof via Mip-1 `.a` 8-bit trilinear cell masks:
      // gated strictly to `emptyMode > 0u` so occupied cloud interiors never touch 4 MiB Mip 1,
      // while certifying empty groups (including `<180 m` in-cloud) skip cleanly with zero leakage.
      let allowGroupMaskSkip = emptyMode > 0u && !inFarShell && !(t > 8000.0 && dirUp > 0.03);
      if (allowGroupMaskSkip && lcGroupEmptyProven3D(t, end, dirUp, velocity, rCam, rCamSq, twoRCamDirUp, invLayerDepth)) {
        if (curW > 0.0) {
          hadGap = true;
        }
        t = end;
        continue;
      }
      let phaseBase2 = fract(bn.rb + vec2f(select(0.0, tCycleRot, useTemporalRot)));
      let groupPhase2 = fract(phaseBase2 + vec2f(0.754877666, 0.569840291) * f32(firstIdx / 4));
      let offsets2 = (groupPhase2 - vec2f(0.5)) * jitterAmp;
      let groupShifts = vec4f(offsets2.x, -offsets2.x, offsets2.y, -offsets2.y);

      // Zero-overshoot probe-and-rewind 2x empty-air cruise across all runtime tiers:
      // probes 2 steps ahead against conservative `-0.195` macro mass envelope (strictly outside `-0.17`
      // carved wisps) and rewinds cleanly to exact 1x before touching any cloud surface.
      var groupWeight = 0.0;
      var moment = 0.0;
      var meanRho = 0.0;
      var meanHCol = 0.0;
      var anyNearSurface = false;
      let transEntry = trans;
      let strideLim = select(select(36.0, 28.0, lcTier >= 2u), select(28.0, 26.0, camInCloud || lcTier >= 2u), mu > 0.56);
      let allowMidStride2 = (camInCloud && (lcTier >= 2u || t > 180.0)) || (!camInCloud && (t < 8000.0 || lc.cloudWeather.x < 0.80));
      let canStride2 = !inFarShell && !isLimbRay && allowMidStride2 && ds < strideLim;
      // Scoped strictly inside `while (j < count)` (0 live VGPRs across `lcEmptyRun3D` / outer loop!):
      // caches low-frequency `billow`/`curl`/`bud` once per multi-step group (`x=flags, y=billow, z=curl, w=bud`).
      let spanRef = (end - t) * invScale;
      let hoistLowFreq = count > 1 && spanRef < 74.0;
      let hoistBud = count > 1 && spanRef < 28.0;
      var groupCache = vec4u(0u);
      var j = 0;

      while (j < count) {
        let stepSamples = select(1, 2, emptyMode > 0u && canStride2 && (j + 1) < count);
        let jIdx = j + stepSamples - 1;
        let stepShift = groupShifts[(firstIdx + jIdx) & 3];
        let sNear = t + ds * (f32(jIdx) + 0.5 + stepShift);
        let sFar = clamp(end - 0.5 * nominal + offsets2.x * ds, t + 0.05 * ds, end - 0.05 * ds);
        let s = select(sNear, sFar, inFarShell && lcTier == 1u);
        let rawFiltered = lcFootprint(s * pixelPitch, nominal);
        let filtered = max(rawFiltered, select(0.0, 0.55 * (1.0 - smoothstep(12.0, 55.0, s)), seg.x < 1.0 && s < 55.0));
        let yH = s * (s + twoRCamDirUp);
        let altSample = lc.camForward.w + yH / (sqrt(max(0.0, rCamSq + yH)) + rCam);
        let hSample = (altSample - lc.cloudGeom.x) * invLayerDepth;
        let m = lcEvalMacroFieldFast(
          dir * s,
          s,
          altSample,
          hSample,
          filtered,
          select(-0.17, -0.195, stepSamples > 1),
          stepSamples == 1,
          stepSamples == 1 && trans > 0.14,
          hoistBud,
          t,
          end,
          velocity,
          dirUp,
          invScale,
          &groupCache
        );
        /* CLOUD_DIAG_STEP */
        if (j == 0 && !inFarShell && emptyMode > 0u && t > 8000.0 && m.mass <= -0.99 && dirUp > 0.03) {
          let roofLeap = min(2.5 * nominal, 600.0);
          end = min(seg.y, min(farShellStart, t + roofLeap));
          break;
        }
        if (stepSamples > 1) {
          if (!m.valid && m.mass < -0.195) {
            j += 2;
            continue;
          }
          emptyMode = 0u;
          anyNearSurface = true;
          continue;
        }
        if (m.valid && m.mass > -0.17) {
          anyNearSurface = true;
          let deltaMidS = 0.5 * (t + end) - s;
          let rho = lcCarveDensityFast(m, filtered, trans, hoistLowFreq, deltaMidS, velocity, dirUp, invScale, &groupCache);
          if (rho > 0.0) {
            /* CLOUD_DIAG_NONZERO */
            var fade = 1.0 - smoothstep(0.76 * ray.limit, ray.limit, s);
            if (seg.x < 1.0 && s < 52.0) {
              fade *= smoothstep(4.5, 52.0, s);
            }
            if (lcShortNear == 0u && s > 46000.0) {
              let grazeSunFade = 1.0 - smoothstep(0.004, 0.038, abs(dot(lc.localUp.xyz, sun)));
              fade *= 1.0 - 0.88 * grazeSunFade * smoothstep(46000.0, 96000.0, s);
            }
            if (clippedByScene) {
              fade *= smoothstep(0.0, softFadeM, surfaceDistM - s);
            }
            let dtau = extinction * rho * ds * fade;
            let afterRaw = trans * exp(-dtau);
            // Evaluate `log()` + `/` ONLY on the single exit-crossing step per opaque ray.
            var after = afterRaw;
            var sEff = s;
            if (afterRaw < transExit) {
              after = transExit;
              let fracStep = clamp(log(max(trans, 1e-6) / max(transExit, 1e-6)) / max(dtau, 1e-6), 0.0, 1.0);
              sEff = s - ds * 0.5 * (1.0 - fracStep);
            }
            let w = (trans - after) * coverage;
            groupWeight += w;
            moment += w * sEff;
            meanRho += w * rho;
            meanHCol += w * m.hCol;
            trans = after;
            if (afterRaw <= transExit) {
              break;
            }
          }
        } else if (m.mass >= -0.195) {
          anyNearSurface = true;
        }
        j += 1;
      }

      if (groupWeight > 0.0) {
        emptyMode = 0u;
        let s = moment / groupWeight;
        let sRad = clamp(s, max(seg.x, t), end);
        let filtered = lcFootprint(sRad * pixelPitch, nominal);
        let transMid = 0.5 * (transEntry + trans);
        // Only advance litGroups on substantial optical contribution (`>= 0.03`) so sub-1% wispy entries
        // never cause adjacent blue-noise pixels to cross hero-relief thresholds out of phase (`13_dusk_incloud`).
        if (groupWeight >= 0.03) {
          litGroups += 1u;
        }
        arcs[arc] += groupWeight;
        distances[arc] += moment;

        // Never interpolate a lighting centroid across an empty-air gap between separate clouds:
        // flush substantial foreground lobes into their own slot, carry tiny wisps cleanly into the
        // new cloud's coordinates, and lock saturated tail slots to the heavier cloud lobe.
        var mergedIntoTail = false;
        if (curW > 0.0) {
          let gapDist = sRad - curLastS;
          let isGap = hadGap || (t > curEndT + 1.0) || (gapDist > max(45.0, 2.2 * (end - t)));
          let splitSpan = curW >= 0.035 && (sRad - curStartS) > max(260.0, 0.18 * curStartS);
          let splitAerial = lcShortNear == 0u && curW >= 0.015 && curStartS < 14000.0 && sRad >= 18000.0;
          if (isGap) {
            let flushMinW = select(0.010, 0.038, nPlaces >= maxPlaces - 2u);
            if (nPlaces < maxPlaces - 1u && curW >= flushMinW) {
              (*outPlaces)[nPlaces] = lcPackLightSlot(curW, curMoment, curRhoW, curHColW, curTransW, curFootW);
              nPlaces += 1u;
              curW = 0.0;
              curMoment = 0.0;
              curRhoW = 0.0;
              curHColW = 0.0;
              curTransW = 0.0;
              curFootW = 0.0;
            } else {
              // Preserve 100% alpha weight without placing the centroid in empty air between clouds.
              let newW = curW + groupWeight;
              if (curW < flushMinW || groupWeight > curW) {
                let scale = newW / groupWeight;
                curW = newW;
                curMoment = newW * sRad;
                curRhoW = meanRho * scale;
                curHColW = meanHCol * scale;
                curTransW = newW * transMid;
                curFootW = newW * filtered;
                curStartS = sRad;
                curLastS = sRad;
                curEndT = end;
              } else {
                let scale = newW / curW;
                curW = newW;
                curMoment *= scale;
                curRhoW *= scale;
                curHColW *= scale;
                curTransW *= scale;
                curFootW *= scale;
              }
              hadGap = false;
              mergedIntoTail = true;
            }
          } else if (nPlaces < maxPlaces - 1u && (splitSpan || splitAerial)) {
            (*outPlaces)[nPlaces] = lcPackLightSlot(curW, curMoment, curRhoW, curHColW, curTransW, curFootW);
            nPlaces += 1u;
            curW = 0.0;
            curMoment = 0.0;
            curRhoW = 0.0;
            curHColW = 0.0;
            curTransW = 0.0;
            curFootW = 0.0;
          }
        }
        if (!mergedIntoTail) {
          if (curW <= 0.0) {
            curStartS = sRad;
          }
          curLastS = sRad;
          curEndT = end;
          hadGap = false;
          curW += groupWeight;
          curMoment += groupWeight * sRad;
          curRhoW += meanRho;
          curHColW += meanHCol;
          curTransW += groupWeight * transMid;
          curFootW += groupWeight * filtered;
        }

        let dueThresh = mix(dueLo, dueHi, 1.0 - trans);
        if (nPlaces < maxPlaces - 1u && curW >= dueThresh) {
          (*outPlaces)[nPlaces] = lcPackLightSlot(curW, curMoment, curRhoW, curHColW, curTransW, curFootW);
          nPlaces += 1u;
          curW = 0.0;
          curMoment = 0.0;
          curRhoW = 0.0;
          curHColW = 0.0;
          curTransW = 0.0;
          curFootW = 0.0;
        }
      } else {
        if (curW > 0.0) {
          hadGap = true;
        }
        if (!anyNearSurface && emptyMode == 0u) {
          emptyMode = 1u;
        }
      }
      t = end;
    }
  }

  if (curW > 0.0) {
    (*outPlaces)[nPlaces] = lcPackLightSlot(curW, curMoment, curRhoW, curHColW, curTransW, curFootW);
    nPlaces += 1u;
  }

  var frontA = 0.0;
  var backA = 0.0;
  var frontMomentX = 0.0;
  for (var k = 0u; k < nPlaces; k++) {
    let at = (*outPlaces)[k];
    let split = smoothstep(14000.0, 22000.0, at.s);
    let wFront = at.w * (1.0 - split);
    frontA += wFront;
    backA += at.w * split;
    frontMomentX += wFront * at.s;
  }
  let raw = frontA + backA;
  if (raw <= 0.0001 || nPlaces == 0u) {
    return LcDensitySummary(0u, raw, trans, 0.0, -1.0, 0.0, false);
  }

  var alpha = min(1.0, raw);
  // C1 strictly-monotone opacity closure mapping the early-exit cutoff (`1 - transExit`) smoothly
  // to exact `alpha = 1.0`. Guarantees `tierCut >= tierTransExit + 0.005` so early-exited opaque
  // low-cloud rays close smoothly to `alpha = 1.000` and enable `lowFullyOpaque` early-out in CloudHighShellPass.
  let topSeaCloseW = select(0.0, smoothstep(10.0, 75.0, aboveTopM) * (1.0 - smoothstep(800.0, 2200.0, aboveTopM)), lcTier >= 2u);
  let tierCutBase = mix(select(0.034, select(0.043, 0.047, lcTier == 3u), lcTier >= 2u), 0.089, topSeaCloseW);
  let inCloudCut = select(0.041, 0.057, lcTier >= 2u);
  let clipCut = select(0.047, 0.080, lcTier >= 2u);
  let tierCut = select(select(tierCutBase, clipCut, clippedByScene), inCloudCut, camInCloud);
  let closeHi = 1.0 - tierCut;
  let closeLo = max(0.84, 1.0 - 2.6 * tierCut);
  let uClose = clamp((raw - closeLo) / max(1e-4, closeHi - closeLo), 0.0, 1.0);
  let sClose = uClose * uClose * (3.0 - 2.0 * uClose);
  alpha = mix(alpha, 1.0, sClose);

  let layer = select(0, 1, lcShortNear == 0u && arcs.y > arcs.x);
  let seg = select(ray.s0, ray.s1, layer == 1);
  let avgD = clamp(distances[layer] / max(arcs[layer], 1e-6), seg.x, seg.y);
  // Anchor depth to the foreground bucket (<18 km) whenever significant near-cloud mass exists,
  // preventing far clouds from dragging lowDist behind a dark foreground cloud belly.
  let nearD = frontMomentX / max(frontA, 1e-5);
  let nearBlend = smoothstep(0.012, 0.075, frontA);
  let d = mix(avgD, clamp(nearD, seg.x, seg.y), nearBlend);
  let rgbScale = alpha / max(raw * lc.mieExtinction.w, 1e-12);
  let finA = (bitcast<u32>(alpha) & 0x7f800000u) != 0x7f800000u;
  let finD = (bitcast<u32>(d) & 0x7f800000u) != 0x7f800000u;
  if (!finA || !finD) {
    return LcDensitySummary(0u, raw, trans, 0.0, -1.0, 0.0, false);
  }
  return LcDensitySummary(nPlaces, raw, trans, clamp(alpha, 0.0, 1.0), max(0.0, d), rgbScale, true);
}

// Inline single-pass ray integrator used by Queue 2, CloudSilhouetteOverride, and Diagnostic counters.
fn lcTraceCloudRay(
  dir: vec3f,
  ray: LcViewRay,
  clippedByScene: bool,
  surfaceDistM: f32,
  softFadeM: f32,
  uv: vec2f,
  pixelPos: vec2f
) -> LcRayTraceResult {
  var places: array<LcLightSlot, 6>;
  let dens = lcTraceCloudDensity(dir, ray, clippedByScene, surfaceDistM, softFadeM, pixelPos, &places);
  let raw = dens.raw;
  let trans = dens.trans;
  if (!dens.hitCloud) {
    /* CLOUD_DIAG_FLUSH */
    return LcRayTraceResult(vec4f(0.0), -1.0, false);
  }

  let sun = normalize(select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0));
  let mu = clamp(dot(dir, sun), -1.0, 1.0);
  let phases = vec4f(lcDualHg(mu, 1.0), lcDualHg(mu, 0.51), lcDualHg(mu, 0.26), lcDualHg(mu, 0.13));
  let extinction = lcCloudExtinctionCoeff();
  let rimScale = lcBuildRayRimScale(dir, sun);

  var front = vec4f(0.0);
  var back = vec4f(0.0);
  var moments = vec2f(0.0);
  for (var k = 0u; k < dens.nPlaces; k++) {
    let at = places[k];
    let rh = unpack2x16float(at.rhoHCol);
    let tf = unpack2x16float(at.transFoot);
    let light = lcRadianceFast(
      dir * at.s, rh.x, rh.y, tf.y, -dir, sun, phases, extinction, tf.x, at.s, rimScale, at.w
    );
    /* CLOUD_DIAG_RADIANCE */
    let split = smoothstep(14000.0, 22000.0, at.s);
    let value = vec4f(light, 1.0) * at.w;
    front += value * (1.0 - split);
    back += value * split;
    moments += vec2f(1.0 - split, split) * (at.s * at.w);
  }

  /* CLOUD_DIAG_FLUSH */
  let rgb = lcAerialBucket(front, moments.x, dir, uv) + lcAerialBucket(back, moments.y, dir, uv);
  let outRgbRaw = rgb * dens.rgbScale;
  let finR = (bitcast<vec3u>(outRgbRaw) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
  if (!all(finR)) {
    return LcRayTraceResult(vec4f(0.0), -1.0, false);
  }
  return LcRayTraceResult(
    vec4f(clamp(outRgbRaw, vec3f(0.0), vec3f(50000.0)), dens.alpha),
    dens.distM,
    true
  );
}
