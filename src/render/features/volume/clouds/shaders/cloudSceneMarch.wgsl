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

/* CLOUD_TRACE_CLOUD_RAY */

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
