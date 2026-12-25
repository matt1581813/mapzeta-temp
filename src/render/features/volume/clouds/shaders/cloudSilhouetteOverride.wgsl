// Full-resolution 4-state silhouette classifier & sparse Partial cloud repair pass.
// Only executed when internal cloud resolution < output resolution (`decoupledResolution`).
// Output sentinel in rgba16float alpha:
//   a <= -2.5 (-3.0)          : Continuous clipped slope -> bilateral Partial upsample using own cut dist in .r
//   a in (-2.5, -1.5] (-2.0)  : Complete / Unclipped sky -> strictly complete-only sky upsample (cleared to -2.0)
//   a in (-1.5, -0.5] (-1.0)  : Blocked  -> exact 1x1 full-res zero cloud (buildings, spires, ground)
//   a >= 0.0                  : Partial  -> exact full-res clipped cloud radiance + alpha
// Reuses the exact shared `lcTraceCloudRay` integrator from cloudSceneMarch.wgsl.

@group(3) @binding(0) var lcInternalCompleteTex: texture_2d<f32>;
/* CLOUD_OVERRIDE_FROXEL_BINDINGS */
/* CLOUD_OVERRIDE_FROXEL_FN */

fn lcDecodeCutDist(enc: f32) -> f32 {
  return exp2(clamp(enc, 0.0, 1.0) * 18.0) - 1.0;
}

@fragment
fn lcSilhouetteOverrideFragmentMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let px = vec2i(pos.xy);
  let rawDepth = textureLoad(sceneDepth, px, 0);
  if (rawDepth <= 0.0) {
    discard;
    return vec4f(0.0, 0.0, 0.0, -2.0);
  }
  let outSize = lcScene.fieldFarOrigin.zw;
  let uv = pos.xy / outSize;
  let surfaceDistM = lcSurfaceDistFromRaw(pos.xy, rawDepth, outSize);
  if (surfaceDistM >= 1e29) {
    discard;
    return vec4f(0.0, 0.0, 0.0, -2.0);
  }

  let dir = lcRasterRayDirUv(uv);
  let ray = lcViewRay(dir);
  let lowActive = lcScene.highShellBounds.w > 0.5 && lc.cloudWeather.x > 0.005;
  let highActive = lcScene.highShellBounds.z > 0.5;
  let maxSkyM = select(0.0, max(ray.s0.y, ray.s1.y), lowActive);
  let softFadeM = max(1.0, lcScene.extra.x);

  // Check whether opaque foreground geometry (terrain/buildings/mountains) sits strictly in front of
  // active mid/high shells even when the ray misses the low cloud layer (e.g. a 2.6 km ridge above low clouds).
  var highMinEntryM = 1e30;
  var highMaxExitM = 0.0;
  if (highActive) {
    let camH = lc.camForward.w;
    let hBot = lcScene.highShellBounds.x;
    let hTop = lcScene.highShellBounds.y;
    let rBot = lcSphereRoots(dir, hBot);
    let rTop = lcSphereRoots(dir, hTop);
    if (camH < hBot) {
      if (rBot.y > 0.0 && rTop.y > rBot.y) {
        highMinEntryM = rBot.y;
        highMaxExitM = rTop.y;
      }
    } else if (camH <= hTop) {
      highMinEntryM = 0.0;
      highMaxExitM = max(rTop.y, rBot.y);
    } else if (rTop.x > 0.0) {
      highMinEntryM = rTop.x;
      highMaxExitM = max(rTop.y, rBot.y);
    }
  }

  let anyCloudMaxM = max(maxSkyM, highMaxExitM);
  if (anyCloudMaxM <= 0.0 || surfaceDistM >= anyCloudMaxM + softFadeM * 2.0) {
    discard;
    return vec4f(0.0, 0.0, 0.0, -2.0);
  }

  let lowMinEntryM = select(
    1e30,
    select(
      ray.s0.x,
      min(ray.s0.x, ray.s1.x),
      ray.s1.y > ray.s1.x && ray.s0.y > ray.s0.x
    ),
    maxSkyM > 0.0
  );
  let minEntryM = min(lowMinEntryM, highMinEntryM);
  if (surfaceDistM <= minEntryM) {
    // Strictly in front of all active cloud layers (buildings, thin spires, mountains): exact 0 cloud!
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }

  if (maxSkyM <= 0.0 || surfaceDistM >= maxSkyM + softFadeM * 2.0) {
    // Opaque surface lies behind low clouds (or low clouds disabled) and cuts into/behind mid/high shells;
    // cloudHighShells already clipped by sceneDepth at internal res -> fall through to sky/partial upsample.
    discard;
    return vec4f(0.0, 0.0, 0.0, -2.0);
  }

  // Partial: opaque geometry lies INSIDE the cloud shell.
  // First test whether the 2x2 internal neighborhood forms a continuous clipped slope (all clipped,
  // no sky pixel, and no depth cliff across the 2x2 cells) whose quantized cut envelope spans
  // `surfaceDistM`. This prevents 8-bit rgba8unorm 5.02% LSB quantization from triggering full-res
  // raymarching across smooth mountain slopes at 1440p while keeping 1px ridges/cliffs razor sharp.
  let pIn = uv * lc.viewport.xy - vec2f(0.5);
  let baseIpx = vec2i(floor(pIn));
  let hiIpx = vec2i(lc.viewport.xy) - vec2i(1);
  var allClipped = true;
  var minCutM = 1e30;
  var maxCutM = 0.0;
  for (var oy = 0; oy < 2; oy++) {
    for (var ox = 0; ox < 2; ox++) {
      let m = textureLoad(lcInternalCompleteTex, clamp(baseIpx + vec2i(ox, oy), vec2i(0), hiIpx), 0);
      if (m.r >= 0.5 || m.g <= 0.0) {
        allClipped = false;
      } else {
        let dCut = lcDecodeCutDist(m.g);
        minCutM = min(minCutM, dCut);
        maxCutM = max(maxCutM, dCut);
      }
    }
  }
  let continuousSlope = maxCutM <= max(minCutM * 1.35 + 120.0, minCutM + 160.0);
  if (
    allClipped &&
    continuousSlope &&
    surfaceDistM >= minCutM * 0.86 - 35.0 &&
    surfaceDistM <= maxCutM * 1.14 + 55.0
  ) {
    return vec4f(lcEncodeCutDist(surfaceDistM), 0.0, 0.0, -3.0);
  }
  let ipx = clamp(vec2i(uv * lc.viewport.xy), vec2i(0), hiIpx);
  let cellMeta = textureLoad(lcInternalCompleteTex, ipx, 0);
  if (cellMeta.r < 0.5 && cellMeta.g > 0.0) {
    let internalCutM = lcDecodeCutDist(cellMeta.g);
    if (abs(surfaceDistM - internalCutM) < max(45.0, 0.08 * surfaceDistM)) {
      return vec4f(lcEncodeCutDist(surfaceDistM), 0.0, 0.0, -3.0);
    }
  }

  if (lc.cloudWeather.x <= 0.005) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }

  var clippedRay = ray;
  clippedRay.s0.y = min(clippedRay.s0.y, surfaceDistM);
  clippedRay.s1.y = min(clippedRay.s1.y, surfaceDistM);
  if (clippedRay.s0.y <= clippedRay.s0.x && clippedRay.s1.y <= clippedRay.s1.x) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }

  let traced = lcTraceCloudRay(dir, clippedRay, true, surfaceDistM, softFadeM, uv, pos.xy);
  if (!traced.hitCloud) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  return lcApplyOverrideFroxel(traced.color, traced.distM, uv);
}
