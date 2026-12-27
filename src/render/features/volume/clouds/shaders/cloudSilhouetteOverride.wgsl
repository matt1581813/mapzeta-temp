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
  // Bare 0 m WGS84 ellipsoid ocean/planet surface (`ray.ground > 0` or horizon tangent `lc.rayInfo.y`) lies
  // strictly below/behind all near-side cloud layers and is already analytically clipped by `lcViewRay`.
  let isPlanetHorizon =
    (ray.ground > 0.0 && surfaceDistM >= ray.ground * 0.97 - 160.0) ||
    (lc.rayInfo.y > 15000.0 && surfaceDistM >= lc.rayInfo.y * 0.88);
  if (isPlanetHorizon) {
    discard;
    return vec4f(0.0, 0.0, 0.0, -2.0);
  }
  let lowActive = lcScene.highShellBounds.w > 0.5 && lc.cloudWeather.x > 0.005;
  let highActive = lcScene.highShellBounds.z > 0.5;
  let maxSkyM = select(0.0, max(ray.s0.y, ray.s1.y), lowActive);
  let softFadeM = max(1.0, lcScene.extra.x);

  // Check whether opaque foreground geometry (terrain/buildings/mountains) sits strictly in front of
  // active mid/high shells even when the ray misses the low cloud layer (e.g. a 2.6 km ridge above low clouds).
  // Gate roots by `ray.ground` so far-side shell intersections behind the solid Earth never trigger Blocked!
  var highMinEntryM = 1e30;
  var highMaxExitM = 0.0;
  if (highActive) {
    let camH = lc.camForward.w;
    let hBot = lcScene.highShellBounds.x;
    let hTop = lcScene.highShellBounds.y;
    let rBot = lcSphereRoots(dir, hBot);
    let rTop = lcSphereRoots(dir, hTop);
    if (camH < hBot) {
      if (rBot.y > 0.0 && rTop.y > rBot.y && !(ray.ground > 0.0 && ray.ground <= rBot.y)) {
        highMinEntryM = rBot.y;
        highMaxExitM = select(rTop.y, min(rTop.y, ray.ground), ray.ground > 0.0);
      }
    } else if (camH <= hTop) {
      highMinEntryM = 0.0;
      if (rBot.x > 0.0) {
        if (ray.ground > 0.0 && ray.ground <= rBot.y) {
          highMaxExitM = min(rBot.x, ray.ground);
        } else {
          highMaxExitM = select(rTop.y, min(rTop.y, ray.ground), ray.ground > 0.0);
        }
      } else if (rTop.y > 0.0) {
        highMaxExitM = select(rTop.y, min(rTop.y, ray.ground), ray.ground > 0.0);
      }
    } else if (rTop.x > 0.0 && !(ray.ground > 0.0 && ray.ground <= rTop.x)) {
      highMinEntryM = rTop.x;
      if (rBot.x > 0.0 && ray.ground > 0.0 && ray.ground <= rBot.y) {
        highMaxExitM = min(rBot.x, ray.ground);
      } else {
        let rawExit = max(rTop.y, rBot.y);
        highMaxExitM = select(rawExit, min(rawExit, ray.ground), ray.ground > 0.0);
      }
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
  let completeDims = vec2f(textureDimensions(lcInternalCompleteTex));
  let pIn = uv * completeDims - vec2f(0.5);
  let baseIpx = vec2i(floor(pIn));
  let hiIpx = vec2i(completeDims) - vec2i(1);
  var allClipped = true;
  var allUnclippedEmpty = true;
  var minCutM = 1e30;
  var maxCutM = 0.0;
  for (var oy = 0; oy < 2; oy++) {
    for (var ox = 0; ox < 2; ox++) {
      let m = textureLoad(lcInternalCompleteTex, clamp(baseIpx + vec2i(ox, oy), vec2i(0), hiIpx), 0);
      if (m.r < 0.5 || m.b >= 0.5) {
        allUnclippedEmpty = false;
      }
      if (m.r >= 0.5 || m.g <= 0.001) {
        allClipped = false;
      } else {
        let dCut = lcDecodeCutDist(m.g);
        minCutM = min(minCutM, dCut);
        maxCutM = max(maxCutM, dCut);
      }
    }
  }
  // Exact zero-cloud early-out: if all 4 surrounding unclipped internal sky rays had 0 cloud out to infinity,
  // a ray along the same direction clipped earlier at `surfaceDistM` also has 0 cloud.
  if (allUnclippedEmpty) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  // Keep a 1-internal-texel (~2 px) exact 1440p trace guard band inside mountain crests (`21_b03`, `17_ridge`)
  // so `Blocked / Exact 1440p` and `Clipped Slope (-3.0)` never meet right on a high-contrast ridge V-notch.
  var innerSlopeSafe = allClipped;
  if (innerSlopeSafe) {
    let mL = textureLoad(lcInternalCompleteTex, clamp(baseIpx + vec2i(-1, 0), vec2i(0), hiIpx), 0);
    let mR = textureLoad(lcInternalCompleteTex, clamp(baseIpx + vec2i(2, 0), vec2i(0), hiIpx), 0);
    let mU = textureLoad(lcInternalCompleteTex, clamp(baseIpx + vec2i(0, -1), vec2i(0), hiIpx), 0);
    let mD = textureLoad(lcInternalCompleteTex, clamp(baseIpx + vec2i(1, 2), vec2i(0), hiIpx), 0);
    innerSlopeSafe = mL.r < 0.5 && mR.r < 0.5 && mU.r < 0.5 && mD.r < 0.5;
  }
  let aerialFarPeak = surfaceDistM > 6500.0 && lc.camForward.w > lc.cloudGeom.x + lc.cloudGeom.y + 400.0;
  let continuousSlope = maxCutM <= max(minCutM * select(1.85, 1.55, aerialFarPeak) + select(220.0, 110.0, aerialFarPeak), minCutM + select(240.0, 150.0, aerialFarPeak));
  if (
    innerSlopeSafe &&
    continuousSlope &&
    surfaceDistM >= minCutM * select(0.76, 0.65, aerialFarPeak) - select(55.0, 60.0, aerialFarPeak) &&
    surfaceDistM <= maxCutM * select(1.30, 1.45, aerialFarPeak) + select(80.0, 90.0, aerialFarPeak)
  ) {
    return vec4f(lcEncodeCutDist(surfaceDistM), 0.0, 0.0, -3.0);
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
  let outCol = lcApplyOverrideFroxel(traced.color, traced.distM, uv);
  let finR = (bitcast<vec3u>(outCol.rgb) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
  let finA = (bitcast<u32>(outCol.a) & 0x7f800000u) != 0x7f800000u;
  if (!all(finR) || !finA) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  return vec4f(clamp(outCol.rgb, vec3f(0.0), vec3f(50000.0)), clamp(outCol.a, 0.0, 1.0));
}
