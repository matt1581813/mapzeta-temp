// Main-scene volumetric cloud march directly consuming MapZeta's AtmosphereViewRenderer
// aerial/horizon 3D LUTs and Reverse-Z scene depth.
// Specializes via `lcTier`:
//   - 0 (`reference`): bit-exact frozen v0.7.0 ground-truth integrator
//   - 1/2/3 (`ultra`/`high`/`medium,low`): M2 3D conservative empty-space skipping, coarse-to-fine
//     margin probing, optical-depth adaptive stepping (zero hard truncation), hoisted ray env,
//     and decoupled cached-base/local-delta radiance.

struct AtmosphereUniforms {
  radii: vec4f,
  rayleigh: vec4f,
  mieScatter: vec4f,
  mieExtinction: vec4f,
  absorption: vec4f,
  ozone: vec4f,
  groundAlbedo: vec4f,
  observer: vec4f,
  mapScale: vec4f,
  localUp: vec4f,
  localX: vec4f,
  localY: vec4f,
  sunDirectionLux: vec4f,
  sunColor: vec4f,
  moonDirectionLux: vec4f,
  moonColor: vec4f,
  viewport: vec4f,
  dispatch: vec4f,
  display: vec4f,
  colorBalance: vec4f,
  displayOptions: vec4f,
  background: vec4f,
  solarGlow: vec4f,
  aerialPerspective: vec4f,
  inverseProjection: mat4x4f,
  inverseViewRotation: mat4x4f,
};

const ATM_PI: f32 = 3.141592653589793;
struct AtmosphereRay { origin: vec3f, direction: vec3f, height: f32 };
struct AtmosphereSegment { entry: f32, end: f32, ground: bool };

@group(2) @binding(0) var<uniform> atmosphere: AtmosphereUniforms;
@group(2) @binding(1) var aerialTexture: texture_3d<f32>;
@group(2) @binding(2) var aerialSampler: sampler;
@group(2) @binding(3) var sceneDepth: texture_depth_2d;
/* CLOUD_HORIZON_TEXTURE */

/* ATM_HEIGHT */
/* ATM_RAY_INTERSECTIONS */
/* ATM_PIXEL_RAY */
/* ATM_VIEW_DISTANCE */
/* ATM_HORIZON_INFO */
/* ATM_HORIZON_MAPPING */
/* ATM_FINE_BOUNDS */
/* ATM_AERIAL_SAMPLING */
/* CLOUD_HORIZON_SAMPLING */
/* CLOUD_AERIAL_RESOLVE */

fn lcSampleAerialPerspective(screenUv: vec2f, rayDir: vec3f, distMetres: f32) -> LcAirSegment {
  if (distMetres <= 0.1) {
    return LcAirSegment(vec3f(0.0), 1.0);
  }
  let viewDist = max(0.0, distMetres * max(0.05, dot(rayDir, lc.camForward.xyz)));
  let ap = atm_aerialResolved(clamp(screenUv, vec2f(0.0), vec2f(1.0)), viewDist);
  return LcAirSegment(max(vec3f(0.0), ap.rgb * 65536.0), clamp(ap.a, 0.0, 1.0));
}

/* CLOUD_MARCH_CORE */
/* CLOUD_DIAG_BINDING */

struct LcPixelEval {
  color: vec4f,
  distM: f32,
  complete: vec4f,
};

struct LcRayTraceResult {
  color: vec4f,
  distM: f32,
  hitCloud: bool,
};

fn lcRasterRayDirUv(uv: vec2f) -> vec3f {
  let nearH = lcScene.rasterInverseProjection * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 1.0, 1.0);
  let nearP = nearH.xyz / nearH.w;
  let dirEC = select(normalize(nearP), vec3f(0.0, 0.0, -1.0), lcScene.jitterFlags.z > 0.5);
  return normalize((lcScene.inverseViewRotation * vec4f(dirEC, 0.0)).xyz);
}

fn lcRasterRayDir(fullPx: vec2f) -> vec3f {
  return lcRasterRayDirUv(fullPx * lc.viewport.zw);
}

fn lcSurfaceDistFromRaw(pxCenter: vec2f, rawDepth: f32, depthViewport: vec2f) -> f32 {
  let covered = rawDepth > 0.0;
  let surface = MZ_reconstructSceneDepth(
    pxCenter,
    rawDepth,
    vec4f(0.0, 0.0, depthViewport),
    lcScene.rasterInverseProjection,
    covered
  );
  if (!surface.valid) {
    return 1e30;
  }
  if (lcScene.jitterFlags.z > 0.5) {
    return max(0.0, -surface.positionEC.z);
  }
  return length(surface.positionEC);
}

fn lcAperiodicBlueNoise4(pixel: vec2u) -> vec4f {
  // Wavy-patch PCG2D toroidal shift on 4-channel Void-and-Cluster blue noise:
  // preserves 1:1 local texel adjacency inside organic ~64x64 patches (100% isotropic blue-noise spectrum,
  // zero `(0.116, -0.166)` IGN diagonal lattice FFT peaks), eliminates straight 64px/171px grid lines, and
  // breaks 64px (`170.67 px` at 1440p) periodicity (`r ~ 0.00` on `19_noon`) across 4 decorrelated channels.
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

// Shared ray integrator used by both CloudSceneMarch and CloudSilhouetteOverride.
fn lcTraceCloudRay(
  dir: vec3f,
  ray: LcViewRay,
  clippedByScene: bool,
  surfaceDistM: f32,
  softFadeM: f32,
  uv: vec2f,
  pixelPos: vec2f
) -> LcRayTraceResult {
  /* CLOUD_DIAG_TRACE_INIT */
  let sun = normalize(select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0));
  let mu = clamp(dot(dir, sun), -1.0, 1.0);
  let phases = vec4f(lcDualHg(mu, 1.0), lcDualHg(mu, 0.51), lcDualHg(mu, 0.26), lcDualHg(mu, 0.13));
  let extinction = lcCloudExtinctionCoeff();
  // Clipped silhouette override rays bypass CloudTemporalResolve, so keep their spatial blue-noise phase
  // temporally locked (`lcJitterStatic`) to eliminate unfiltered 4-frame shimmer along clipped cloud rims.
  let random = select(lcJitter(vec2u(pixelPos)), lcJitterStatic(vec2u(pixelPos)), clippedByScene && lcTier > 0u);
  let velocity = lcHorizontal(dir);
  let radial = abs(dot(dir, lc.localUp.xyz));
  let quality = sqrt(84.0 / lc.cloudFlow.w);
  let pixelPitch = max(0.00006103515625, lc.rayInfo.z * dot(dir, lc.camForward.xyz));

  var trans = 1.0;
  var front = vec4f(0.0);
  var back = vec4f(0.0);
  var moments = vec2f(0.0);
  var arcs = vec2f(0.0);
  var distances = vec2f(0.0);

  if (lcTier == 0u) {
    // Reference ground-truth integrator (exact frozen v0.7.0 path, with deep solar-disc opacity closure).
    let refTransExit = mix(0.0015, 0.0001, smoothstep(0.9985, 0.9996, mu));
    for (var arc = 0; arc < 2; arc++) {
      let seg = select(ray.s0, ray.s1, arc == 1);
      let coverage = select(1.0, ray.sky * smoothstep(0.5, 0.93, ray.sky), seg.x > lc.rayInfo.y);
      var t = seg.x;
      var emptyUntil = t;
      var index = 0;
      if (seg.y <= seg.x || trans <= refTransExit) {
        break;
      }
      let dy = radial + seg.y / lc.planet.x;
      let heightCap = min(26.0, 0.020 * lc.cloudGeom.y) / dy;
      while (t < seg.y && trans > refTransExit) {
        let pxM = t * pixelPitch;
        let frequencyCap = 7.5 * lc.cloudGeom.z + 0.46 * pxM;
        let farStep = min(1.40 * pxM, frequencyCap);
        let nearStep = mix(3.8, 7.5, smoothstep(100.0, 1050.0, t)) * quality;
        let entry = (1.0 - smoothstep(0.0, 105.0, t - seg.x))
                  * (1.0 - smoothstep(350.0, 1600.0, t));
        let local = mix(nearStep, min(nearStep, 0.030 / extinction), entry);
        let nominal = min(heightCap, mix(local, farStep, smoothstep(950.0, 1600.0, t)));
        let count = select(4, select(2, 1, t >= 8000.0), t >= 4200.0);
        let end = min(seg.y, t + f32(count) * nominal);
        if (emptyUntil <= t) {
          emptyUntil = t + lcEmptyRun(dir * t, dir, velocity, seg.y - t);
        }
        let first = index;
        index += count;
        if (end <= emptyUntil) {
          /* CLOUD_DIAG_SKIP */
          t = end;
          continue;
        }
        let ds = (end - t) / f32(count);
        let phase = fract(random + vec2f(0.754877666, 0.569840291) * f32(first / 4));
        let offsets = (phase - vec2f(0.5)) * (0.78 * smoothstep(1600.0, 2450.0, t));
        let shifts = vec4f(offsets.x, -offsets.x, offsets.y, -offsets.y);
        var groupWeight = 0.0;
        var moment = 0.0;
        var meanRho = 0.0;
        for (var j = 0; j < count; j++) {
          let s = t + ds * (f32(j) + 0.5 + shifts[(first + j) & 3]);
          let filtered = lcFootprint(s * pixelPitch, nominal);
          let density = lcDensity(dir * s, filtered);
          /* CLOUD_DIAG_STEP */
          if (density.x <= 0.0) {
            continue;
          }
          /* CLOUD_DIAG_NONZERO */
          var fade = 1.0 - smoothstep(0.76 * ray.limit, ray.limit, s);
          if (clippedByScene) {
            fade *= smoothstep(0.0, softFadeM, surfaceDistM - s);
          }
          let dtau = extinction * density.x * ds * fade;
          let after = trans * exp(-dtau);
          let w = (trans - after) * coverage;
          groupWeight += w;
          moment += w * s;
          meanRho += w * density.x;
          trans = after;
          if (trans <= refTransExit) {
            break;
          }
        }
        if (groupWeight > 0.0) {
          let s = moment / groupWeight;
          let filtered = lcFootprint(s * pixelPitch, nominal);
          let light = lcRadiance(dir * s, meanRho / groupWeight, filtered, -dir, sun, phases, extinction);
          /* CLOUD_DIAG_RADIANCE */
          let split = smoothstep(14000.0, 22000.0, s);
          let value = vec4f(light, 1.0) * groupWeight;
          front += value * (1.0 - split);
          back += value * split;
          moments += vec2f(1.0 - split, split) * moment;
          arcs[arc] += groupWeight;
          distances[arc] += moment;
        }
        t = end;
      }
    }
  } else {
    // M3 visual-fidelity + high-occupancy 1/2/3ms integrator (High / Medium / Low):
    // 1. Exact per-sample C-infinity weather/growth (zero piecewise-constant slab shear -> zero wood-grain).
    // 2. Scale-invariant linear-in-pxM stepping across the hero zone (`4.5/3.4/2.6 km * horizontalScale`),
    //    keeping 10..14 km congestus domes lush and backlit horizons confetti-free while accelerating far tails.
    // 3. Zero-overshoot probe-and-rewind 2x empty-air cruise (`!m.valid && m.mass < -0.20`), always rewinding
    //    cleanly to exact 1x before the `-0.17` carved cloud boundary (zero foreground cuts or stripes).
    // 4. Zero close-range jitter (< 1600 m, matching reference) & zero horizon-strip jitter.
    let rimScale = lcBuildRayRimScale(dir, sun);
    let aboveTopM = max(0.0, lc.camForward.w - (lc.cloudGeom.x + lc.cloudGeom.y));
    // Lower Ultra radial gate (`0.025..0.11`) so 30..60 km oblique aerial puffs (`31_sunny_highalt_5500m`,
    // elevation -4..-8 deg, radial = 0.07..0.14) retain 17.5 m vertical slab refinement instead of
    // dropping into 200+ m far-shell steps and striping horizontally.
    let aerialPush = smoothstep(400.0, 2000.0, aboveTopM) * smoothstep(select(0.025, 0.08, lcTier >= 2u), select(0.11, 0.20, lcTier >= 2u), radial);
    // Keep Ultra (`lcTier == 1u`) 100% uncompromised across horizontal cloud-sea tops (`04_cloud_top` at 2400 m);
    // only High/Med/Low (`lcTier >= 2u`) apply mid/far top-skim relaxation.
    let topSeaSkimW = select(0.0, smoothstep(10.0, 75.0, aboveTopM) * (1.0 - smoothstep(800.0, 2200.0, aboveTopM)), lcTier >= 2u);
    // Pure compile-time rotation-invariant radial shells (shared by shellJoinCap and inFarShell):
    //   Ultra (1): alpha=0.0046, invLogStep=217.891, capShell=66600m, dsCap=306m (tighter far-shell wisps!)
    //   High  (2): alpha=0.0104, invLogStep=96.6530, capShell=57828.9m, dsCap=601.4m
    //   Med/Lo(3): alpha=0.0115, invLogStep=87.4555, capShell=57391m, dsCap=660m
    let farAlpha = select(0.0046, select(0.0104, 0.0115, lcTier == 3u), lcTier >= 2u);
    let farLogStep = select(0.00458945, select(0.01034629, 0.01143438, lcTier == 3u), lcTier >= 2u);
    let farInvLog = select(217.8910, select(96.6530, 87.4555, lcTier == 3u), lcTier >= 2u);
    let farDsCap = select(306.0, select(620.0, 660.0, lcTier == 3u), lcTier >= 2u);
    let farCapShell = select(66600.0, select(57828.9, 57391.0, lcTier == 3u), lcTier >= 2u);
    let camRotLocked =
      dot(lc.camForward.xyz, lc.prevForward.xyz) > 0.99999995 &&
      dot(lc.camRight.xyz, lc.prevRight.xyz) > 0.99999995;
    let camStaticSteady = camRotLocked && dot(lc.prevCloudMotion.xyz, lc.prevCloudMotion.xyz) < 0.0025;
    let clipRelax = select(1.0, select(1.65, 2.95, lcTier >= 2u), clippedByScene && lcTier >= 1u);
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
    let camInCloud = ray.s0.x < 1.0 && lcTier >= 1u;
    let inCloudExit = select(0.036, 0.052, lcTier >= 2u);
    let clipExit = select(0.042, 0.080, lcTier >= 2u);
    let tierTransExit = select(select(tierTransExitBase, clipExit, clippedByScene && lcTier >= 1u), inCloudExit, camInCloud);
    // Only deepen transmittance right on the physical solar disc + tight inner aureole (mu > 0.9982)
    // outside opaque rainstorms / in-cloud interiors — prevents any 500 px / 100 px circular bright disc
    // inside `22_storm_incloud_1400m` or `a6_storm` while still keeping clear-edge solar discs opaque.
    let useSolarDeepExit = !camInCloud && lc.cloudWeather.y < 0.08;
    let deepSolarExit = mix(tierTransExit, 0.006, smoothstep(0.9991, 0.99985, mu));
    let transExit = select(tierTransExit, deepSolarExit, useSolarDeepExit);
    let ultraTransStretch = select(2.15, 2.45, camInCloud);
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

    for (var arc = 0; arc < 2; arc++) {
      let seg = select(ray.s0, ray.s1, arc == 1);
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
          let maxEmptyHoriz = select(128500.0, 43500.0, lc.cloudWeather.x >= 0.53);
          if (horizDist >= maxEmptyHoriz) {
            emptyUntil = seg.y;
          } else {
            let skip2d = lcEmptyRun(dir * t, dir, velocity, seg.y - t);
            // Provably conservative 3-level 3D Max-Mass Pyramid DDA skipping (`Mip 3 -> Mip 2 -> Mip 1`,
            // covering Near +-8.1 km @ 64 m and Mid +-17.7 km @ 160 m across ALL runtime tiers `lcTier >= 1u`)
            // with deterministic warp-uniform pullback so cloud boundaries enter marching smoothly with fresh stagger.
            let skip3dMinT = select(280.0, 135.0, seg.x < 1.0);
            let basePull3d = select(295.0, 115.0, seg.x < 1.0);
            var rawSkip3d = 0.0;
            if (lcTier >= 1u && t >= skip3dMinT && horizDist < 33200.0 && seg.y - t > skip2d + basePull3d) {
              rawSkip3d = lcEmptyRun3D(dir * t, dir, velocity, seg.y - t);
            }
            let skip3d = max(0.0, rawSkip3d - basePull3d);
            let skipM = max(skip2d, skip3d);
            if (skipM > 0.0) {
              let end = min(seg.y, t + skipM + 0.25);
              emptyUntil = end;
              staggerNext = true;
              /* CLOUD_DIAG_SKIP */
              t = end;
              continue;
            }
            // Match non-empty backoff to 3D Mip-1 / 2D cascade cell pitch so occupied cells never thrash.
            emptyUntil = t + select(140.0, select(340.0, 1450.0, horizDist > 41500.0), t > 9800.0);
          }
        }

        let inFarShell = t >= farShellStart;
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
          if (lcTier >= 1u && !isLimbRay) {
            let ultraShellJit = mix(0.36, 0.46, aerialPush) * (1.0 - smoothstep(34000.0, 58000.0, t));
            let highShellJit = mix(0.65, 0.22, aerialPush) * (1.0 - smoothstep(45000.0, 92000.0, t));
            jitterAmp = select(ultraShellJit, highShellJit, lcTier >= 2u);
          }
        } else {
          let shellJoinCap = min(farDsCap, farShellStart * farAlpha);
          // Decouple physical Z-axis raymarch step length (`stepPitch`) from native 1440p/4K XY detail
          // filter resolution (`pixelPitch`): keeps Z step counts resolution-independent on native 1440p Ultra
          // while `lcFootprint(s * pixelPitch, nominal)` resolves full native 2560x1440 lateral sharpness!
          let ultraSkinPitch = mix(0.00172, 0.00110, smoothstep(0.35, 0.88, trans));
          let stepPitch = select(
            pixelPitch,
            max(pixelPitch, ultraSkinPitch * max(0.25, dot(dir, lc.camForward.xyz))),
            lcTier == 1u
          );
          let pxM = t * stepPitch;
          let inCloudCam = seg.x < 1.0 && lcTier >= 1u;
          // Separate true in-cloud interior (`seg.x < 1 m`) from near-base exterior views (`26_near_cloud`,
          // `seg.x ~ 20..560 m`): keep close in-cloud steps (`t < 420 m`) super-fine (`4.5..12.8 m` on Ultra)
          // while avoiding 0.75 m oversampling across 400 m of empty sub-base air!
          let inCloudW = select(0.0, 1.0, inCloudCam);
          // Keep mid-field (5.5..14.8 km) outer & translucent fair/twilight cloud wisps (`trans > 0.48`)
          // tightly sampled on BOTH Ultra (`lcTier == 1u`) and High (`lcTier == 2u`)!
          let nonStormW = (1.0 - inCloudW)
                        * (1.0 - smoothstep(0.04, 0.16, lc.cloudWeather.y))
                        * (1.0 - smoothstep(0.62, 0.80, lc.organization.w));
          let midWispZone = smoothstep(4200.0, 6600.0, t) * (1.0 - smoothstep(11500.0, 15200.0, t));
          let midWispGuard = select(0.0, nonStormW * smoothstep(0.46, 0.82, trans) * midWispZone, lcTier <= 2u);
          let lowSunFringeGuard = select(
            0.0,
            (1.0 - inCloudW)
              * (1.0 - topSeaSkimW)
              * (1.0 - smoothstep(0.06, 0.20, lc.cloudWeather.y))
              * (1.0 - smoothstep(0.24, 0.42, dot(lc.localUp.xyz, sun)))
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
          let nearBaseW = select(0.0, (1.0 - smoothstep(15.0, 560.0, seg.x)) * (1.0 - inCloudW), lcTier >= 1u);
          let nearBaseFarW = nearBaseW * smoothstep(320.0, 960.0, t);
          let closeEntryW = max(inCloudFarW, 0.58 * nearBaseW);
          let nearStretchCap = mix(select(1.20, select(1.24, 1.55, lcTier == 3u), lcTier >= 2u), select(1.55, 1.85, lcTier >= 2u), max(inCloudFarW, 0.72 * nearBaseFarW));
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
          let nearBaseTargetLo = select(6.2, 9.4, lcTier >= 2u);
          let nearBaseTargetHi = select(12.2, 16.8, lcTier >= 2u);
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

          let countCutM = select(mix(13000.0, 32000.0, aerialPush), 18000.0, lcTier >= 2u);
          let closeSkin2 = !inCloudCam && (t < 260.0 || (lcTier == 1u && trans > 0.52) || (lowSunFringeGuard > 0.35 && trans > 0.45));
          let baseGroupCount = select(4, 2, closeSkin2);
          count = select(baseGroupCount, 1, t >= countCutM);
          // Enable temporal golden-ratio blue-noise phase rotation on in-cloud interior cameras (`inCloudCam`)
          // and steady stationary Ultra views (`camStaticSteady`, covering 0..58 km twilight/dawn cloud edges
          // in `25_dawn`, `12_twilight`, `02b`), while keeping rotating/panning/windy views deterministic.
          useTemporalRot = !clippedByScene && !isLimbRay && (inCloudCam || (lcTier == 1u && camStaticSteady));
          if (staggerNext) {
            staggerNext = false;
            if (count >= 2 && !isLimbRay) {
              // Enable Void-and-Cluster blue-noise group stagger right from `t >= 10 m` (removing the old
              // `t >= 1650 || seg.x >= 1650` lockstep gate that created 15-20 concentric onion-skin step rings
              // on `19_noon`, `29_sunny`, `30_sunny`, and Video Act 5 `f_0540`!).
              if (index == 0 && (t >= 10.0 || seg.x >= 10.0 || inCloudCam)) {
                let rot = select(0.0, tCycleRot, useTemporalRot);
                let staggerFade = select(1.0 - smoothstep(36000.0, 58000.0, t), 1.0, lcTier >= 2u || inCloudCam);
                let staggerRand = fract(bn.g * staggerFade + rot);
                count = 1 + min(count - 1, i32(floor(staggerRand * f32(count))));
              } else {
                let gSpan = max(1.0, f32(count) * nominal);
                let staggerFade = select(1.0 - smoothstep(36000.0, 58000.0, t), 1.0, lcTier >= 2u || inCloudCam);
                let latticeFrac = 1.0 - fract(t / gSpan + bn.g * 0.85 * staggerFade);
                count = clamp(i32(ceil(latticeFrac * f32(count))), 1, count);
              }
            }
          }
          end = min(seg.y, t + f32(count) * nominal);
          if (end > farShellStart) {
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
        let phaseBase2 = fract(bn.rb + vec2f(select(0.0, tCycleRot, useTemporalRot)));
        let groupPhase2 = fract(phaseBase2 + vec2f(0.754877666, 0.569840291) * f32(firstIdx / 4));
        let offsets2 = (groupPhase2 - vec2f(0.5)) * jitterAmp;
        let groupShifts = vec4f(offsets2.x, -offsets2.x, offsets2.y, -offsets2.y);

        // Zero-overshoot probe-and-rewind 2x empty-air cruise (High/Med/Low only; Ultra uses exact 1x inside
        // 3D-pyramid-occupied macro cells so thin 1-step outer wisps never drop out):
        var groupWeight = 0.0;
        var moment = 0.0;
        var meanRho = 0.0;
        var meanHCol = 0.0;
        var anyNearSurface = false;
        let transEntry = trans;
        let strideLim = select(select(12.0, 24.0, lcTier >= 2u), select(9.0, 24.0, camInCloud), mu > 0.56);
        let highNoonDeck = dot(lc.localUp.xyz, sun) > 0.65 && lc.cloudWeather.x > 0.42;
        let allowMidStride2 = camInCloud || t < 1350.0 || (!highNoonDeck && lc.cloudWeather.x < 0.75);
        let canStride2 = lcTier >= 2u && !inFarShell && !isLimbRay && allowMidStride2 && ds < strideLim;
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
          let pRef = vec3f(
            lc.cloudAnchor.x + s * velocity.x * invScale,
            LC_REF_BASE + (altSample - lc.cloudGeom.x) * invScale,
            lc.cloudAnchor.y + s * velocity.y * invScale
          );
          let m = lcEvalMacroFieldFast(
            dir * s,
            pRef,
            hSample,
            filtered,
            select(-0.17, -0.195, stepSamples > 1),
            stepSamples == 1,
            stepSamples == 1 && trans > 0.14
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
            let rho = lcCarveDensityFast(m, filtered, trans);
            if (rho > 0.0) {
              /* CLOUD_DIAG_NONZERO */
              var fade = 1.0 - smoothstep(0.76 * ray.limit, ray.limit, s);
              if (seg.x < 1.0 && s < 52.0) {
                fade *= smoothstep(4.5, 52.0, s);
              }
              if (s > 46000.0) {
                let grazeSunFade = 1.0 - smoothstep(0.004, 0.038, abs(dot(lc.localUp.xyz, sun)));
                fade *= 1.0 - 0.88 * grazeSunFade * smoothstep(46000.0, 96000.0, s);
              }
              if (clippedByScene) {
                fade *= smoothstep(0.0, softFadeM, surfaceDistM - s);
              }
              let dtau = extinction * rho * ds * fade;
              let afterRaw = trans * exp(-dtau);
              // Evaluate `log()` + `/` ONLY on the single exit-crossing step per opaque ray (-0.25 ms vs `select`!).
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
          let stepRho = meanRho / groupWeight;
          let stepHCol = clamp(meanHCol / groupWeight, 0.0, 1.0);
          let sRad = clamp(s, max(seg.x, t), end);
          let filtered = lcFootprint(sRad * pixelPitch, nominal);
          let transMid = 0.5 * (transEntry + trans);
          let light = lcRadianceFast(dir * sRad, stepRho, stepHCol, filtered, -dir, sun, phases, extinction, transMid, sRad, rimScale, litGroups);
          // Only advance litGroups on substantial optical contribution (`>= 0.03`) so sub-1% wispy entries
          // never cause adjacent blue-noise pixels to cross hero-relief thresholds out of phase (`13_dusk_incloud`).
          if (groupWeight >= 0.03) {
            litGroups += 1u;
          }
          /* CLOUD_DIAG_RADIANCE */
          let split = smoothstep(14000.0, 22000.0, s);
          let value = vec4f(light, 1.0) * groupWeight;
          front += value * (1.0 - split);
          back += value * split;
          moments += vec2f(1.0 - split, split) * moment;
          arcs[arc] += groupWeight;
          distances[arc] += moment;
        } else {
          if (!anyNearSurface && emptyMode == 0u) {
            emptyMode = 1u;
          }
        }
        t = end;
      }
    }
  }

  let raw = front.a + back.a;
  /* CLOUD_DIAG_FLUSH */
  if (raw <= 0.0001) {
    return LcRayTraceResult(vec4f(0.0), -1.0, false);
  }
  let rgb = lcAerialBucket(front, moments.x, dir, uv) + lcAerialBucket(back, moments.y, dir, uv);
  var alpha = min(1.0, raw);
  if (lcTier > 0u) {
    // C1 strictly-monotone opacity closure mapping the early-exit cutoff (`1 - transExit`) smoothly
    // to exact `alpha = 1.0`. Eliminates the discontinuous `1 - alpha` sawtooth cliff between rays
    // stopping at `trans <= transExit` vs taking one more step, preventing bright sky/mid/high-cloud
    // bleed-through speckles and step-contour mazes on dark low-sun bellies while enabling exact
    // `lowFullyOpaque` early-out in CloudHighShellPass.
    // Guarantee `tierCut >= tierTransExit + 0.005` (`closeHi <= 1.0 - tierTransExit - 0.005`) so EVERY
    // early-exited opaque low-cloud ray closes C1-smoothly to exact `alpha = 1.000 >= 0.996` and triggers
    // `lowFullyOpaque` mid/high shell skip in CloudHighShellPass (-0.45 ms behind opaque cloud decks!).
    let topSeaCloseW = select(0.0, smoothstep(10.0, 75.0, max(0.0, lc.camForward.w - (lc.cloudGeom.x + lc.cloudGeom.y))) * (1.0 - smoothstep(800.0, 2200.0, max(0.0, lc.camForward.w - (lc.cloudGeom.x + lc.cloudGeom.y)))), lcTier >= 2u);
    let tierCutBase = mix(select(0.034, select(0.043, 0.047, lcTier == 3u), lcTier >= 2u), 0.089, topSeaCloseW);
    let camInCloudClose = ray.s0.x < 1.0 && lcTier >= 1u;
    let inCloudCut = select(0.041, 0.057, lcTier >= 2u);
    let clipCut = select(0.047, 0.080, lcTier >= 2u);
    let tierCut = select(select(tierCutBase, clipCut, clippedByScene && lcTier >= 1u), inCloudCut, camInCloudClose);
    let useSolarDeepClose = !camInCloudClose && lc.cloudWeather.y < 0.08;
    let closeExit = select(tierCut, mix(tierCut, 0.006, smoothstep(0.9991, 0.99985, mu)), useSolarDeepClose);
    let closeHi = 1.0 - closeExit;
    let closeLo = max(0.84, 1.0 - 2.6 * closeExit);
    let uClose = clamp((raw - closeLo) / max(1e-4, closeHi - closeLo), 0.0, 1.0);
    let sClose = uClose * uClose * (3.0 - 2.0 * uClose);
    alpha = mix(alpha, 1.0, sClose);
  }
  // Close opaque clouds over the physical solar disc to exact alpha = 1.0 (avoiding FP16 1-alpha
  // residual letting the 10^7 cd/m^2 sun disc punch through thick dark clouds as a white dot).
  let solarOpaque = smoothstep(0.9990, 0.9998, mu) * smoothstep(0.980, 0.993, raw);
  alpha = mix(alpha, 1.0, solarOpaque);
  let layer = select(0, 1, arcs.y > arcs.x);
  let seg = select(ray.s0, ray.s1, layer == 1);
  let avgD = clamp(distances[layer] / max(arcs[layer], 1e-6), seg.x, seg.y);
  // P1-1: Anchor depth to the foreground bucket (<18 km) whenever significant near-cloud mass exists,
  // preventing far clouds from dragging lowDist behind a dark foreground cloud belly and letting
  // behind-cloud Froxel shafts bleed across the front of near clouds.
  let nearD = moments.x / max(front.a, 1e-5);
  let nearBlend = smoothstep(0.012, 0.075, front.a);
  let d = mix(avgD, clamp(nearD, seg.x, seg.y), nearBlend);
  let outRgbRaw = rgb * (alpha / max(raw * lc.mieExtinction.w, 1e-12));
  let finR = (bitcast<vec3u>(outRgbRaw) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
  let finA = (bitcast<u32>(alpha) & 0x7f800000u) != 0x7f800000u;
  let finD = (bitcast<u32>(d) & 0x7f800000u) != 0x7f800000u;
  if (!all(finR) || !finA || !finD) {
    return LcRayTraceResult(vec4f(0.0), -1.0, false);
  }
  return LcRayTraceResult(
    vec4f(clamp(outRgbRaw, vec3f(0.0), vec3f(50000.0)), clamp(alpha, 0.0, 1.0)),
    max(0.0, d),
    true
  );
}

// Shared per-pixel evaluation used by fragment reference march and compute Queue 1 / Queue 2 march.
// Single call site to lcTraceCloudRay prevents shader bloat / VGPR spills while `checkSceneDepth = false`
// lets Queue 1 (2x2 Bayer) sky-only tiles bypass all sceneDepth loads and matrix reconstructions.
fn lcEvaluateScenePixel(px: vec2i, queueVal: f32, checkSceneDepth: bool) -> LcPixelEval {
  /* CLOUD_DIAG_INIT */
  let posXy = vec2f(px) + vec2f(0.5);
  let decoupled = lcScene.extra.w > 0.5;
  let softFadeM = max(1.0, lcScene.extra.x);
  let skyDir = lcPixelDir(posXy);
  let skyRay = lcViewRay(skyDir);
  let maxSkyM = max(skyRay.s0.y, skyRay.s1.y);
  let minSkyEntryM = select(
    skyRay.s0.x,
    min(skyRay.s0.x, skyRay.s1.x),
    skyRay.s1.y > skyRay.s1.x && skyRay.s0.y > skyRay.s0.x
  );

  var surfaceDistM = 1e30;
  var clippedByScene = false;
  var completeFlag = 1.0;
  var rasterUv = posXy * lc.viewport.zw;

  if (checkSceneDepth) {
    if (!decoupled) {
      let rawDepth = textureLoad(sceneDepth, px, 0);
      surfaceDistM = lcSurfaceDistFromRaw(posXy, rawDepth, lc.viewport.xy);
      clippedByScene = (surfaceDistM < 1e29) && (maxSkyM > 0.0) && (surfaceDistM < maxSkyM + softFadeM * 2.0);
      completeFlag = select(1.0, 0.0, clippedByScene);
    } else {
      let outSize = lcScene.fieldFarOrigin.zw;
      let outSizeI = vec2i(outSize);
      let scale = outSize * lc.viewport.zw;
      let ox0 = clamp(i32(floor(f32(px.x) * scale.x)), 0, outSizeI.x - 1);
      let oy0 = clamp(i32(floor(f32(px.y) * scale.y)), 0, outSizeI.y - 1);
      let ox1 = clamp(i32(ceil(f32(px.x + 1) * scale.x)) - 1, ox0, outSizeI.x - 1);
      let oy1 = clamp(i32(ceil(f32(px.y + 1) * scale.y)) - 1, oy0, outSizeI.y - 1);
      let rd00 = textureLoad(sceneDepth, vec2i(ox0, oy0), 0);
      let rd10 = textureLoad(sceneDepth, vec2i(ox1, oy0), 0);
      let rd01 = textureLoad(sceneDepth, vec2i(ox0, oy1), 0);
      let rd11 = textureLoad(sceneDepth, vec2i(ox1, oy1), 0);
      let minRd = min(min(rd00, rd10), min(rd01, rd11));
      let anySky = minRd <= 0.0;
      var maxSurf = 0.0;
      if (!anySky) {
        let cFar = vec2f(f32(ox0 + ox1) * 0.5 + 0.5, f32(oy0 + oy1) * 0.5 + 0.5);
        maxSurf = lcSurfaceDistFromRaw(cFar, minRd, outSize);
      }
      let isPlanetLimb =
        (skyRay.ground > 0.0 && maxSurf >= skyRay.ground * 0.97 - 160.0) ||
        (lc.rayInfo.y > 15000.0 && maxSurf >= lc.rayInfo.y * 0.88);
      if (!anySky && !isPlanetLimb && maxSkyM > 0.0 && maxSurf <= minSkyEntryM) {
        return LcPixelEval(vec4f(0.0), -1.0, vec4f(0.0, lcEncodeCutDist(maxSurf), LC_STATE_SAMPLED_EMPTY, queueVal));
      }
      if (anySky || isPlanetLimb || maxSkyM <= 0.0 || maxSurf >= maxSkyM + softFadeM * 2.0) {
        clippedByScene = false;
        completeFlag = 1.0;
      } else {
        let cx = clamp((ox0 + ox1) / 2, 0, outSizeI.x - 1);
        let cy = clamp((oy0 + oy1) / 2, 0, outSizeI.y - 1);
        let cPos = vec2f(f32(cx) + 0.5, f32(cy) + 0.5);
        surfaceDistM = lcSurfaceDistFromRaw(cPos, textureLoad(sceneDepth, vec2i(cx, cy), 0), outSize);
        let centerLimb =
          (skyRay.ground > 0.0 && surfaceDistM >= skyRay.ground * 0.97 - 160.0) ||
          (lc.rayInfo.y > 15000.0 && surfaceDistM >= lc.rayInfo.y * 0.88);
        rasterUv = cPos / outSize;
        clippedByScene = !centerLimb && surfaceDistM < maxSkyM + softFadeM * 2.0;
        completeFlag = select(1.0, 0.0, clippedByScene);
      }
    }
  }
  /* CLOUD_DIAG_CLIP */

  let cutEnc = select(0.0, lcEncodeCutDist(surfaceDistM), clippedByScene);
  let emptyState = select(LC_STATE_SAMPLED_EMPTY, LC_STATE_SCENE_CLIPPED, clippedByScene);
  let clear = LcPixelEval(vec4f(0.0), -1.0, vec4f(completeFlag, cutEnc, emptyState, queueVal));
  if (lc.cloudWeather.x <= 0.005) {
    return clear;
  }

  var dir = skyDir;
  var ray = skyRay;
  if (clippedByScene) {
    dir = lcRasterRayDirUv(rasterUv);
    ray = lcViewRay(dir);
    ray.s0.y = min(ray.s0.y, surfaceDistM);
    ray.s1.y = min(ray.s1.y, surfaceDistM);
  }
  if (ray.s0.y <= ray.s0.x && ray.s1.y <= ray.s1.x) {
    return clear;
  }
  /* CLOUD_DIAG_SHELL_HIT */

  let uv = posXy * lc.viewport.zw;
  let traced = lcTraceCloudRay(dir, ray, clippedByScene, surfaceDistM, softFadeM, uv, posXy);
  if (!traced.hitCloud) {
    return clear;
  }
  let hitState = select(LC_STATE_SAMPLED_CLOUD, LC_STATE_SCENE_CLIPPED, clippedByScene);
  return LcPixelEval(traced.color, traced.distM, vec4f(completeFlag, cutEnc, hitState, queueVal));
}

/* CLOUD_FRAGMENT_ENTRYPOINT */
/* CLOUD_COMPUTE_ENTRYPOINTS */
