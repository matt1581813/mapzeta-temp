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

struct LcSceneMarchOut {
  @location(0) color: vec4f,
  @location(1) distM: f32,
  @location(2) complete: vec4f,
};

struct LcRayTraceResult {
  color: vec4f,
  distM: f32,
  hitCloud: bool,
};

fn lcEncodeCutDist(distM: f32) -> f32 {
  return clamp(log2(1.0 + max(0.0, distM)) * (1.0 / 18.0), 0.0, 1.0);
}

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
    // M2-v5 register-lean, full-procedural integrator (High / Medium / Low):
    // 1. Compact hoisted per-ray atmosphere & golden-rim env (16 floats, zero outer-loop growth spill)
    // 2. Exact conservative 3D empty-space skipping + 2D column bounds skip (zero voxel overshoot)
    // 3. Zero-divergence half-stride empty-group macro probe (`prevEmpty`: 2 macro probes skip 4 carved steps)
    // 4. Tight transient midpoint growth hoist (`horizSpan < 160 m`, conservative floor/roof-only reject)
    // 5. Physically strict vertical heightCap (transStretch strictly inside heightCap) + exact sun-disc transExit
    // 6. Decoupled cached-base / local-delta radiance with gap-reset reuse
    let env = lcBuildRayLightEnv(dir, sun);
    let tierStep = select(1.42, select(1.80, 2.30, lcTier == 3u), lcTier >= 2u);
    let farGrowth = select(0.00018, select(0.00028, 0.00044, lcTier == 3u), lcTier >= 2u);
    let tierTransExit = select(0.009, select(0.014, 0.020, lcTier == 3u), lcTier >= 2u);
    // Exact v0.7.0 transmittance precision inside the 10-degree solar/lunar cone so bright sun discs never speckle.
    let transExit = select(tierTransExit, 0.0015, mu > 0.985);
    let transStretchMax = select(2.05, select(2.45, 2.90, lcTier == 3u), lcTier >= 2u);
    let heightCapM = select(28.0, select(34.0, 42.0, lcTier == 3u), lcTier >= 2u);
    let heightCapFrac = select(0.025, select(0.032, 0.042, lcTier == 3u), lcTier >= 2u);
    let reuseScale = select(0.95, select(1.40, 1.85, lcTier == 3u), lcTier >= 2u);
    let horizSpeed = length(velocity);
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
        if (emptyUntil <= t) {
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
        let distRelax = 1.0 + farGrowth * max(0.0, t - 3400.0);
        let transStretch = mix(1.0, transStretchMax, smoothstep(0.30, 0.85, 1.0 - trans));
        let frequencyCap = (8.6 * lc.cloudGeom.z + 0.53 * pxM) * distRelax;
        let farStep = min(1.52 * pxM * distRelax, frequencyCap);
        let nearStep = mix(4.2, 8.0, smoothstep(100.0, 1050.0, t)) * quality;
        let entry = (1.0 - smoothstep(0.0, 105.0, t - seg.x))
                  * (1.0 - smoothstep(350.0, 1600.0, t));
        let local = mix(nearStep, min(nearStep, 0.036 / extinction), entry);
        // transStretch stays strictly inside heightCap so distant horizon layers stay >= 24..40 samples thick.
        let nominal = min(heightCap, mix(local, farStep, smoothstep(850.0, 1500.0, t)) * tierStep * transStretch);
        let count = select(4, 2, t >= 8500.0);
        let end = min(seg.y, t + f32(count) * nominal);
        let first = index;
        index += count;

        let ds = (end - t) / f32(count);
        let phase = fract(random + vec2f(0.754877666, 0.569840291) * f32(first / 4));
        var jitterAmp = mix(0.28, 0.62, smoothstep(650.0, 2600.0, t));
        if (isHorizonStrip) {
          jitterAmp *= 0.55;
        }
        let offsets = (phase - vec2f(0.5)) * jitterAmp;
        let shifts = vec4f(offsets.x, -offsets.x, offsets.y, -offsets.y);

        // Zero-spill transient growth hoist over tight horizontal spans (< 95 m, ~1.7 lift texels).
        // Group reject uses strictly conservative weather floor/roof (never localTop) to prevent ridge chopping.
        let horizSpan = (end - t) * horizSpeed;
        let hoistGrowth = horizSpan < 95.0;
        var grpClimate = vec4f(0.0);
        var grpGrowth: LcGrowth;
        if (hoistGrowth) {
          let pMid = dir * (0.5 * (t + end));
          let hMid = (lcHeightAt(pMid) - lc.cloudGeom.x) / lc.cloudGeom.y;
          let advMid = lcToRefPos(pMid, hMid) + lc.cloudFlow.xyz + LC_FIELD_BIAS;
          let colBase = vec3f(advMid.x, LC_REF_BASE + LC_FIELD_BIAS.y, advMid.z);
          grpClimate = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, lcWeatherUV(colBase), 0.0);
          let h0 = (lcHeightAt(dir * t) - lc.cloudGeom.x) / lc.cloudGeom.y;
          let h1 = (lcHeightAt(dir * end) - lc.cloudGeom.x) / lc.cloudGeom.y;
          if (max(h0, h1) <= lcFloorH(grpClimate.b) || min(h0, h1) >= lcRoofH(grpClimate.g)) {
            prevEmpty = true;
            hasLastLight = false;
            t = end;
            continue;
          }
          grpGrowth = lcGrowthAt(colBase, grpClimate);
        }

        // Single-call-site 2x empty-air stride: zero code bloat, zero extra LcMacroField registers.
        // Probes every 2nd sample when `prevEmpty` (and not on the thin horizon strip); on first hit,
        // rewinds 1 sample once to integrate cloud entry at exact 1x resolution.
        var groupWeight = 0.0;
        var moment = 0.0;
        var meanRho = 0.0;
        let canStride = !isHorizonStrip && ds < 48.0;
        var j = 0;

        while (j < count) {
          let stepSamples = select(1, 2, prevEmpty && canStride && (j + 1) < count);
          let jIdx = j + stepSamples - 1;
          let s = t + ds * (f32(jIdx) + 0.5 + shifts[(first + jIdx) & 3]);
          let filtered = lcFootprint(s * pixelPitch, nominal);
          var rho: f32;
          if (hoistGrowth) {
            rho = lcDensityFastWithGrowth(dir * s, filtered, trans, grpClimate, grpGrowth);
          } else {
            rho = lcDensityFast(dir * s, filtered, trans);
          }
          /* CLOUD_DIAG_STEP */
          if (rho > 0.0) {
            if (stepSamples == 2) {
              prevEmpty = false;
              continue;
            }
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
          j += stepSamples;
        }

        if (groupWeight > 0.0) {
          prevEmpty = false;
          let s = moment / groupWeight;
          let stepRho = meanRho / groupWeight;
          let reuseDist = (28.0 + 0.012 * s) * reuseScale;
          var light: vec3f;
          if (
            hasLastLight &&
            (((s - lastLightS) < reuseDist && abs(stepRho - lastLightRho) < 0.14) ||
              (trans < 0.15 && groupWeight < 0.035))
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
          prevEmpty = true;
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

@fragment
fn lcSceneMarchFragmentMain(@builtin(position) pos: vec4f) -> LcSceneMarchOut {
  /* CLOUD_DIAG_INIT */
  let px = vec2i(pos.xy);
  let decoupled = lcScene.extra.w > 0.5;
  let softFadeM = max(1.0, lcScene.extra.x);
  let skyDir = lcPixelDir(pos.xy);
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
  var rasterUv = pos.xy * lc.viewport.zw;

  if (!decoupled) {
    let rawDepth = textureLoad(sceneDepth, px, 0);
    surfaceDistM = lcSurfaceDistFromRaw(pos.xy, rawDepth, lc.viewport.xy);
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
      return LcSceneMarchOut(vec4f(0.0), -1.0, vec4f(0.0, 0.0, 0.0, 1.0));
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
  /* CLOUD_DIAG_CLIP */

  let cutEnc = select(0.0, lcEncodeCutDist(surfaceDistM), clippedByScene);
  let clear = LcSceneMarchOut(vec4f(0.0), -1.0, vec4f(completeFlag, cutEnc, 0.0, 1.0));
  if (lc.cloudWeather.x <= 0.005) {
    return clear;
  }

  let dir = select(skyDir, lcRasterRayDirUv(rasterUv), clippedByScene);
  var ray = skyRay;
  if (clippedByScene) {
    ray = lcViewRay(dir);
    ray.s0.y = min(ray.s0.y, surfaceDistM);
    ray.s1.y = min(ray.s1.y, surfaceDistM);
  }
  if (ray.s0.y <= ray.s0.x && ray.s1.y <= ray.s1.x) {
    return clear;
  }
  /* CLOUD_DIAG_SHELL_HIT */

  let uv = pos.xy * lc.viewport.zw;
  let traced = lcTraceCloudRay(dir, ray, clippedByScene, surfaceDistM, softFadeM, uv, pos.xy);
  if (!traced.hitCloud) {
    return clear;
  }
  return LcSceneMarchOut(traced.color, traced.distM, vec4f(completeFlag, cutEnc, 0.0, 1.0));
}
