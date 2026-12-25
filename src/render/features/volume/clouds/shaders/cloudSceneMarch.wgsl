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
  let random = lcJitter(vec2u(pixelPos));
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
    let aerialPush = smoothstep(400.0, 2000.0, aboveTopM) * smoothstep(0.08, 0.20, radial);
    // Pure compile-time rotation-invariant radial shells (shared by shellJoinCap and inFarShell):
    //   Ultra (1): alpha=0.0074, invLogStep=135.6346, capShell=57432m, dsCap=425m
    //   High  (2): alpha=0.0104, invLogStep=96.6530,  capShell=57828.9m, dsCap=601.4m
    //   Med/Lo(3): alpha=0.0115, invLogStep=87.4555,  capShell=57391m, dsCap=660m
    let farAlpha = select(0.0074, select(0.0104, 0.0115, lcTier == 3u), lcTier >= 2u);
    let farLogStep = select(0.00737275, select(0.01034629, 0.01143438, lcTier == 3u), lcTier >= 2u);
    let farInvLog = select(135.6346, select(96.6530, 87.4555, lcTier == 3u), lcTier >= 2u);
    let farDsCap = select(425.0, select(601.4, 660.0, lcTier == 3u), lcTier >= 2u);
    let farCapShell = select(57432.0, select(57828.9, 57391.0, lcTier == 3u), lcTier >= 2u);
    let tierStepNear = select(1.10, select(1.32, 1.40, lcTier == 3u), lcTier >= 2u);
    let farPxMult = select(2.38, select(3.00, 3.25, lcTier == 3u), lcTier >= 2u);
    let farBaseCap = select(11.5, select(15.6, 17.2, lcTier == 3u), lcTier >= 2u);
    let farPxSlope = select(1.08, select(1.62, 1.80, lcTier == 3u), lcTier >= 2u);
    let horizonRelaxStart = select(3900.0, select(3050.0, 2900.0, lcTier == 3u), lcTier >= 2u) * lc.cloudGeom.z;
    let horizonRelaxRate = select(0.000115, select(0.00018, 0.00020, lcTier == 3u), lcTier >= 2u);
    let horizonRelaxCap = select(2.35, select(3.00, 3.15, lcTier == 3u), lcTier >= 2u);
    let tierTransExit = select(0.018, select(0.028, 0.036, lcTier == 3u), lcTier >= 2u);
    // Smoothly transition transmittance cutoff into the solar/lunar aureole cone, and march deep
    // inside the physical solar disc (mu > 0.9985) so opaque clouds extinguish the 10^7 cd/m^2 disc.
    let aureoleExit = mix(tierTransExit, 0.0015, smoothstep(0.960, 0.992, mu));
    let transExit = mix(aureoleExit, 0.0001, smoothstep(0.9985, 0.9996, mu));
    let transStretchMax = select(2.60, select(3.20, 3.35, lcTier == 3u), lcTier >= 2u);
    let heightCapM = select(34.0, select(48.0, 52.0, lcTier == 3u), lcTier >= 2u);
    let heightCapFrac = select(0.034, select(0.048, 0.052, lcTier == 3u), lcTier >= 2u);
    var litGroups = 0u;

    for (var arc = 0; arc < 2; arc++) {
      let seg = select(ray.s0, ray.s1, arc == 1);
      let coverage = select(1.0, ray.sky * smoothstep(0.5, 0.93, ray.sky), seg.x > lc.rayInfo.y);
      var t = seg.x;
      var emptyUntil = t;
      var shellNext = -1.0;
      var index = 0;
      var emptyMode = 1u;
      if (seg.y <= seg.x || trans <= transExit) {
        break;
      }
      let dy = radial + seg.y / lc.planet.x;
      let heightCap = min(heightCapM, heightCapFrac * lc.cloudGeom.y) / dy;

      while (t < seg.y && trans > transExit) {
        if (emptyMode > 0u && emptyUntil <= t) {
          let horizDist = max(abs(velocity.x), abs(velocity.y)) * t;
          if (horizDist >= 43500.0) {
            emptyUntil = seg.y;
          } else {
            let skip2d = lcEmptyRun(dir * t, dir, velocity, seg.y - t);
            let skip3d = select(0.0, lcEmptyRun3D(dir * t, dir, velocity, seg.y - t), horizDist < 6500.0);
            let skipM = max(skip2d, skip3d);
            if (skipM > 0.0) {
              let end = min(seg.y, t + skipM + 0.25);
              emptyUntil = end;
              /* CLOUD_DIAG_SKIP */
              t = end;
              continue;
            }
            // Avoid re-probing empty-run acceleration on every step while crossing dilated border voxels.
            emptyUntil = t + select(105.0, 260.0, t > 6500.0);
          }
        }

        let farShellStart = 24000.0 + 48000.0 * aerialPush;
        let inFarShell = t >= farShellStart;
        let isLimbRay = ray.sky > 0.0 && ray.sky < 1.0;
        var nominal: f32;
        var count: i32;
        var end: f32;
        var ds: f32;
        var jitterAmp = 0.0;

        if (inFarShell) {
          // 1-FMA recurrence on contiguous cloud steps (snapping via log/exp ONLY on initial shell entry
          // or after an empty-space skip leap).
          var nextShell: f32;
          if (abs(t - shellNext) < 0.25) {
            nextShell = select(t + farDsCap, min(farCapShell, t * (1.0 + farAlpha)), t < farCapShell - 0.5);
          } else if (t < farCapShell - 0.5) {
            let kNext = floor(log(max(1.0, t * (1.0 / 24000.0))) * farInvLog + 1e-4) + 1.0;
            nextShell = min(farCapShell, 24000.0 * exp(kNext * farLogStep));
          } else {
            let mNext = floor(max(0.0, t - farCapShell) / farDsCap + 1e-4) + 1.0;
            nextShell = farCapShell + mNext * farDsCap;
          }
          shellNext = nextShell;
          end = min(seg.y, max(t + 1.0, nextShell));
          ds = end - t;
          nominal = select(farDsCap, t * farAlpha, t < farCapShell);
          count = 1;
          // Gentle non-limb blue-noise phase breaks deterministic far-shell contour rings & horizon striations
          // (24..65 km) while smoothly fading to zero at extreme horizon (>90 km) and on grazing limb pixels.
          if (!isLimbRay) {
            jitterAmp = 0.65 * (1.0 - smoothstep(45000.0, 92000.0, t));
          }
        } else {
          let shellJoinCap = min(farDsCap, farShellStart * farAlpha);
          let pxM = t * pixelPitch;
          let horizonRelax = 1.0 + min(horizonRelaxCap, horizonRelaxRate * max(0.0, t - horizonRelaxStart));
          let nearStretch = mix(1.0, select(1.40, select(1.18, 1.55, lcTier == 3u), lcTier >= 2u), smoothstep(0.60, 0.94, 1.0 - trans));
          let farStretch = mix(1.0, transStretchMax, smoothstep(0.42, 0.85, 1.0 - trans));
          let transStretch = mix(nearStretch, farStretch, smoothstep(1400.0, 3200.0, t));
          let frequencyCap = (farBaseCap * lc.cloudGeom.z + farPxSlope * pxM) * horizonRelax;
          let farStep = min(min(farPxMult * pxM * horizonRelax, frequencyCap), shellJoinCap);
          let nearStep = mix(4.0, 7.8, smoothstep(100.0, 1050.0, t)) * quality;
          let entry = (1.0 - smoothstep(0.0, 105.0, t - seg.x))
                    * (1.0 - smoothstep(350.0, 1600.0, t));
          let local = mix(nearStep, min(nearStep, 0.034 / extinction), entry) * tierStepNear;
          let rawNominal = min(heightCap, mix(local, farStep, smoothstep(950.0, 1600.0, t)) * transStretch);
          let joinBlend = smoothstep(farShellStart - 4500.0, farShellStart, t);
          nominal = mix(rawNominal, min(rawNominal, shellJoinCap), joinBlend);

          let countCutM = select(16000.0, 18000.0, lcTier >= 2u);
          count = select(4, 1, t >= countCutM);
          // Stagger ONLY the initial 4-sample group length across {1, 2, 3, 4} via blue-noise random.y
          // so per-group radiance boundaries cover [0, 4*ds) without breaking 2x empty-air cruise.
          if (index == 0 && count == 4 && !isLimbRay) {
            count = 1 + (i32(floor(random.y * 4.0)) & 3);
          }
          end = min(seg.y, t + f32(count) * nominal);
          if (end > farShellStart) {
            end = farShellStart;
            count = max(1, min(count, i32(ceil((end - t) / max(nominal, 1.0)))));
          }
          ds = (end - t) / f32(count);
          // Continuous per-ray blue-noise phase (constant along the ray) preserves exact 1.0*ds uniform
          // inter-step spacing across group boundaries (eliminating inter-group gap variance & grain)
          // while breaking both 1*ds shell rings and mid/far cloud-bulge contour banding.
          let farJitterFade = mix(mix(0.60, 1.0, 1.0 - smoothstep(14000.0, 24000.0, t)), 1.0, aerialPush);
          jitterAmp = 0.90 * smoothstep(100.0, 340.0, t) * farJitterFade;
          if (isLimbRay) {
            jitterAmp = 0.0;
          }
        }

        index += count;
        let groupShift = (random.x - 0.5) * jitterAmp;

        // Zero-overshoot probe-and-rewind 2x empty-air cruise + pure 1x cloud integrator:
        // - Non-grazing rays strictly above synoptic roofH + 0.06 (`mass <= -0.99`): bounded roof leap.
        // - Inside `[floorH, roofH]`: advances by 2 only when `!m.valid && m.mass < -0.20`,
        //   rewinding cleanly to exact 1x on approach (zero foreground cuts, zero edge stipple).
        var groupWeight = 0.0;
        var moment = 0.0;
        var meanRho = 0.0;
        var anyNearSurface = false;
        let transEntry = trans;
        let canStride2 = !inFarShell && !isLimbRay && ds < 82.0;
        var j = 0;

        while (j < count) {
          let stepSamples = select(1, 2, emptyMode > 0u && canStride2 && (j + 1) < count);
          let jIdx = j + stepSamples - 1;
          let s = t + ds * (f32(jIdx) + 0.5 + groupShift);
          let filtered = lcFootprint(s * pixelPitch, nominal);
          let rCam = lc.planet.x + lc.camForward.w;
          let dirUp = dot(dir, lc.localUp.xyz);
          let yH = s * (s + 2.0 * rCam * dirUp);
          let altSample = lc.camForward.w + yH / (sqrt(max(0.0, rCam * rCam + yH)) + rCam);
          let hSample = (altSample - lc.cloudGeom.x) / lc.cloudGeom.y;
          let invScale = 1.0 / max(0.5, lc.cloudGeom.z);
          let pRef = vec3f(
            lc.cloudAnchor.x + s * velocity.x * invScale,
            LC_REF_BASE + (altSample - lc.cloudGeom.x) * invScale,
            lc.cloudAnchor.y + s * velocity.y * invScale
          );
          let m = lcEvalMacroField(pRef, hSample, filtered);
          /* CLOUD_DIAG_STEP */
          if (j == 0 && !inFarShell && emptyMode > 0u && t > 8000.0 && m.mass <= -0.99 && dirUp > 0.03) {
            let roofLeap = min(2.5 * nominal, 600.0);
            end = min(seg.y, min(farShellStart, t + roofLeap));
            break;
          }
          if (stepSamples > 1) {
            if (!m.valid && m.mass < -0.20) {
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
              if (clippedByScene) {
                fade *= smoothstep(0.0, softFadeM, surfaceDistM - s);
              }
              let dtau = extinction * rho * ds * fade;
              let after = trans * exp(-dtau);
              let w = (trans - after) * coverage;
              groupWeight += w;
              moment += w * s;
              meanRho += w * rho;
              trans = after;
              if (trans <= transExit) {
                break;
              }
            }
          } else if (m.mass >= -0.20) {
            anyNearSurface = true;
          }
          j += 1;
        }

        if (groupWeight > 0.0) {
          emptyMode = 0u;
          let s = moment / groupWeight;
          let stepRho = meanRho / groupWeight;
          // Evaluate exact per-group radiance without hard-threshold distance reuse: avoids concentric
          // shell contour rings, cavity horizontal combing, and night cloud-base fringe banding while
          // freeing loop-carried lighting VGPRs and removing warp divergence.
          let filtered = lcFootprint(s * pixelPitch, nominal);
          let light = lcRadianceFast(dir * s, stepRho, filtered, -dir, sun, phases, extinction, transEntry, s, rimScale, litGroups);
          litGroups += 1u;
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
    let tierCut = select(0.018, select(0.028, 0.036, lcTier == 3u), lcTier >= 2u);
    let closeExit = mix(mix(tierCut, 0.0015, smoothstep(0.960, 0.992, mu)), 0.0001, smoothstep(0.9985, 0.9996, mu));
    let closeHi = 1.0 - closeExit;
    let closeLo = max(0.84, 1.0 - 2.6 * closeExit);
    let uClose = clamp((raw - closeLo) / max(1e-4, closeHi - closeLo), 0.0, 1.0);
    let sClose = uClose * uClose * (3.0 - 2.0 * uClose);
    alpha = mix(alpha, 1.0, sClose);
  }
  // Close opaque clouds over the physical solar disc to exact alpha = 1.0 (avoiding FP16 1-alpha
  // residual letting the 10^7 cd/m^2 sun disc punch through thick dark clouds as a white dot).
  let solarOpaque = smoothstep(0.9985, 0.9996, mu) * smoothstep(0.995, 0.9994, raw);
  alpha = mix(alpha, 1.0, solarOpaque);
  let layer = select(0, 1, arcs.y > arcs.x);
  let seg = select(ray.s0, ray.s1, layer == 1);
  let avgD = clamp(distances[layer] / max(arcs[layer], 1e-6), seg.x, seg.y);
  // P1-1: Anchor depth to the foreground bucket (<18 km) whenever significant near-cloud mass exists,
  // preventing far clouds from dragging lowDist behind a dark foreground cloud belly and letting
  // behind-cloud Froxel shafts bleed across the front of near clouds.
  let nearD = moments.x / max(front.a, 1e-5);
  let d = select(avgD, clamp(nearD, seg.x, seg.y), front.a > 0.14);
  return LcRayTraceResult(
    vec4f(rgb * (alpha / (raw * lc.mieExtinction.w)), alpha),
    d,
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
      let ox1 = clamp(i32(ceil(f32(px.x + 1) * scale.x)), ox0 + 1, outSizeI.x);
      let oy1 = clamp(i32(ceil(f32(px.y + 1) * scale.y)), oy0 + 1, outSizeI.y);
      var anySky = false;
      var maxSurf = 0.0;
      for (var oy = oy0; oy < oy1; oy++) {
        for (var ox = ox0; ox < ox1; ox++) {
          let rd = textureLoad(sceneDepth, vec2i(ox, oy), 0);
          if (rd <= 0.0) {
            anySky = true;
          } else {
            let d = lcSurfaceDistFromRaw(vec2f(f32(ox) + 0.5, f32(oy) + 0.5), rd, outSize);
            maxSurf = max(maxSurf, d);
          }
        }
      }
      if (!anySky && maxSkyM > 0.0 && maxSurf <= minSkyEntryM) {
        return LcPixelEval(vec4f(0.0), -1.0, vec4f(0.0, lcEncodeCutDist(maxSurf), LC_STATE_SAMPLED_EMPTY, queueVal));
      }
      if (anySky || maxSkyM <= 0.0 || maxSurf >= maxSkyM + softFadeM * 2.0) {
        clippedByScene = false;
        completeFlag = 1.0;
      } else {
        let cx = clamp((ox0 + ox1) / 2, 0, outSizeI.x - 1);
        let cy = clamp((oy0 + oy1) / 2, 0, outSizeI.y - 1);
        let cPos = vec2f(f32(cx) + 0.5, f32(cy) + 0.5);
        surfaceDistM = lcSurfaceDistFromRaw(cPos, textureLoad(sceneDepth, vec2i(cx, cy), 0), outSize);
        rasterUv = cPos / outSize;
        clippedByScene = surfaceDistM < maxSkyM + softFadeM * 2.0;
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
