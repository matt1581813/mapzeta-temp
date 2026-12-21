// Main-scene volumetric cloud march directly consuming MapZeta's AtmosphereViewRenderer
// aerial/horizon 3D LUTs and Reverse-Z scene depth.
// Specializes via `lcTier`:
//   - 0 (`reference`): bit-exact frozen v0.7.0 ground-truth integrator
//   - 1/2/3 (`high`/`medium`/`low`): M2 3D conservative empty-space skipping, coarse-to-fine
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

fn lcSampleAerialPerspective(screenUv: vec2f, distMetres: f32) -> LcAirSegment {
  if (distMetres <= 0.1) {
    return LcAirSegment(vec3f(0.0), 1.0);
  }
  let rayDir = lcPixelDir(screenUv * lc.viewport.xy);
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
    // Reference ground-truth integrator (exact frozen v0.7.0 path).
    for (var arc = 0; arc < 2; arc++) {
      let seg = select(ray.s0, ray.s1, arc == 1);
      let coverage = select(1.0, ray.sky * smoothstep(0.5, 0.93, ray.sky), seg.x > lc.rayInfo.y);
      var t = seg.x;
      var emptyUntil = t;
      var index = 0;
      if (seg.y <= seg.x || trans <= 0.0015) {
        break;
      }
      let dy = radial + seg.y / lc.planet.x;
      let heightCap = min(26.0, 0.020 * lc.cloudGeom.y) / dy;
      while (t < seg.y && trans > 0.0015) {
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
          if (trans <= 0.0015) {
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
    // M3-v10 zero-wood-grain, lush-detail, high-occupancy 1/2/3ms integrator (High / Medium / Low):
    // 1. Exact per-sample C-infinity weather/growth (zero piecewise-constant slab shear -> zero wood-grain).
    // 2. Conservative 4x/2x macro-halo empty-air cruise (`ds < 14 / 80 m`, `mass > -0.11` envelope)
    //    plus mathematical zero-density carving pre-reject (`mass <= -0.125`), rewinding cleanly to 1x.
    // 3. Distance-split stepping: ultra-fine velvety close-up domes (`t < 4.4 km`, SSIM ~0.95 on High),
    //    accelerating beyond 4.4 km strictly bounded by vertical `heightCap`.
    // 4. Tight close-up radiance reuse (`s < 4.5 km`) with smooth far-sky relaxation & `count = 4` to 18 km.
    let env = lcBuildRayLightEnv(dir, sun);
    let tierStepNear = select(1.18, select(1.38, 1.48, lcTier == 3u), lcTier >= 2u);
    let tierStepFar = select(1.42, select(1.94, 2.15, lcTier == 3u), lcTier >= 2u);
    let farPxSlope = select(0.95, select(1.44, 1.65, lcTier == 3u), lcTier >= 2u);
    let farGrowth = select(0.00042, select(0.00090, 0.00135, lcTier == 3u), lcTier >= 2u);
    let tierTransExit = select(0.015, select(0.024, 0.032, lcTier == 3u), lcTier >= 2u);
    // Exact v0.7.0 transmittance precision inside the 10-degree solar/lunar cone so bright sun discs never speckle.
    let transExit = select(tierTransExit, 0.0015, mu > 0.985);
    let transStretchMax = select(2.00, select(2.60, 2.85, lcTier == 3u), lcTier >= 2u);
    let heightCapM = select(29.0, select(40.0, 46.0, lcTier == 3u), lcTier >= 2u);
    let heightCapFrac = select(0.028, select(0.040, 0.046, lcTier == 3u), lcTier >= 2u);
    let reuseScale = select(0.92, select(1.50, 1.85, lcTier == 3u), lcTier >= 2u);
    let reuseRhoTol = select(0.12, select(0.16, 0.19, lcTier == 3u), lcTier >= 2u);
    let deepSkipTrans = select(0.16, select(0.22, 0.26, lcTier == 3u), lcTier >= 2u);
    let deepSkipWeight = select(0.045, select(0.068, 0.085, lcTier == 3u), lcTier >= 2u);
    let isHorizonStrip = ray.sky > 0.0 && ray.sky < 1.0;

    var hasLastLight = false;
    var lastLight = vec3f(0.0);
    var lastLightS = -1e9;
    var lastLightRho = 0.0;

    for (var arc = 0; arc < 2; arc++) {
      let seg = select(ray.s0, ray.s1, arc == 1);
      let coverage = select(1.0, ray.sky * smoothstep(0.5, 0.93, ray.sky), seg.x > lc.rayInfo.y);
      var t = seg.x;
      var emptyUntil = t;
      var index = 0;
      var prevEmpty = true;
      if (seg.y <= seg.x || trans <= transExit) {
        break;
      }
      let dy = radial + seg.y / lc.planet.x;
      let heightCap = min(heightCapM, heightCapFrac * lc.cloudGeom.y) / dy;

      while (t < seg.y && trans > transExit) {
        if (prevEmpty && emptyUntil <= t) {
          let skip2d = lcEmptyRun(dir * t, dir, velocity, seg.y - t);
          let skip3d = lcEmptyRun3D(dir * t, dir, velocity, seg.y - t);
          let skipM = max(skip2d, skip3d);
          if (skipM > 2.0) {
            emptyUntil = t + skipM;
            let end = min(seg.y, emptyUntil);
            /* CLOUD_DIAG_SKIP */
            t = end;
            prevEmpty = true;
            hasLastLight = false;
            continue;
          }
        }

        let pxM = t * pixelPitch;
        let farStartM = select(4400.0, 3800.0, lcTier >= 2u);
        let distRelax = 1.0 + farGrowth * max(0.0, t - farStartM);
        let transStretch = mix(1.0, transStretchMax, smoothstep(0.38, 0.88, 1.0 - trans));
        let frequencyCap = (8.5 * lc.cloudGeom.z + farPxSlope * pxM) * distRelax;
        let farStep = min(1.50 * pxM * distRelax, frequencyCap);
        let nearStep = mix(4.0, 7.8, smoothstep(100.0, 1050.0, t)) * quality;
        let entry = (1.0 - smoothstep(0.0, 105.0, t - seg.x))
                  * (1.0 - smoothstep(350.0, 1600.0, t));
        let local = mix(nearStep, min(nearStep, 0.034 / extinction), entry);
        let localTierStep = mix(tierStepNear, tierStepFar, smoothstep(450.0, 2600.0, t));
        // transStretch stays strictly inside heightCap so distant horizon layers stay >= 20..34 samples thick.
        let nominal = min(heightCap, mix(local, farStep, smoothstep(850.0, 1500.0, t)) * localTierStep * transStretch);

        let count = select(4, 2, t >= 18000.0);
        let end = min(seg.y, t + f32(count) * nominal);
        let first = index;
        index += count;

        let ds = (end - t) / f32(count);
        let phase = fract(random + vec2f(0.754877666, 0.569840291) * f32(first / 4));
        var jitterAmp = select(
          mix(0.32, 0.72, smoothstep(650.0, 2450.0, t)),
          mix(0.24, 0.56, smoothstep(750.0, 2500.0, t)),
          lcTier == 3u
        );
        if (isHorizonStrip) {
          jitterAmp *= select(0.45, 0.0, lcTier == 3u);
        }
        let offsets = (phase - vec2f(0.5)) * jitterAmp;
        let shifts = vec4f(offsets.x, -offsets.x, offsets.y, -offsets.y);

        // Conservative 4x/2x macro-halo empty-air cruise: single call site for macro & carving, zero register bloat.
        // Advances by 4 (if 4*ds < 56 m) or 2 (if ds < 80 m) while outside the `mass > -0.11` near-surface envelope
        // (guaranteed zero visible density below -0.125), rewinding cleanly to exact 1x resolution on approach.
        var groupWeight = 0.0;
        var moment = 0.0;
        var meanRho = 0.0;
        var anyNearSurface = false;
        let canStride4 = !isHorizonStrip && ds < 14.0 && count == 4;
        let canStride2 = !isHorizonStrip && ds < 80.0;
        var j = 0;

        while (j < count) {
          var stepSamples = 1;
          if (prevEmpty) {
            if (canStride4 && j == 0) {
              stepSamples = 4;
            } else if (canStride2 && (j + 1) < count) {
              stepSamples = 2;
            }
          }
          let jIdx = j + stepSamples - 1;
          let s = t + ds * (f32(jIdx) + 0.5 + shifts[(first + jIdx) & 3]);
          let filtered = lcFootprint(s * pixelPitch, nominal);
          let pSample = dir * s;
          let hSample = (lcHeightAt(pSample) - lc.cloudGeom.x) / lc.cloudGeom.y;
          let m = lcEvalMacroField(lcToRefPos(pSample, hSample), hSample, filtered);
          /* CLOUD_DIAG_STEP */
          let nearSurface = m.valid && m.mass > -0.135;
          if (stepSamples > 1) {
            if (!nearSurface) {
              j += stepSamples;
              continue;
            }
            prevEmpty = false;
            anyNearSurface = true;
            continue;
          }
          if (m.valid && m.mass > -0.165) {
            if (nearSurface) {
              anyNearSurface = true;
            }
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
          }
          j += 1;
        }

        if (groupWeight > 0.0) {
          prevEmpty = false;
          let s = moment / groupWeight;
          let stepRho = meanRho / groupWeight;
          let farReuse = max(0.0, s - 4500.0);
          let reuseDist = (28.0 + 0.012 * s + select(0.048, 0.062, lcTier >= 2u) * farReuse) * reuseScale;
          var light: vec3f;
          if (
            hasLastLight &&
            (((s - lastLightS) < reuseDist && abs(stepRho - lastLightRho) < reuseRhoTol) ||
              (trans < deepSkipTrans && groupWeight < deepSkipWeight))
          ) {
            light = lastLight;
          } else {
            let filtered = lcFootprint(s * pixelPitch, nominal);
            light = lcRadianceFast(dir * s, stepRho, filtered, -dir, sun, phases, extinction, trans, s, env);
            /* CLOUD_DIAG_RADIANCE */
            lastLight = light;
            lastLightS = s;
            lastLightRho = stepRho;
            hasLastLight = true;
          }
          let split = smoothstep(14000.0, 22000.0, s);
          let value = vec4f(light, 1.0) * groupWeight;
          front += value * (1.0 - split);
          back += value * split;
          moments += vec2f(1.0 - split, split) * moment;
          arcs[arc] += groupWeight;
          distances[arc] += moment;
        } else {
          if (!anyNearSurface) {
            prevEmpty = true;
          }
          hasLastLight = false;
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
  let alpha = min(1.0, raw);
  let layer = select(0, 1, arcs.y > arcs.x);
  let seg = select(ray.s0, ray.s1, layer == 1);
  let d = clamp(distances[layer] / max(arcs[layer], 1e-6), seg.x, seg.y);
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
