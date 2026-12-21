// Full-resolution 3-state silhouette classifier & sparse Partial cloud repair pass.
// Only executed when internal cloud resolution < output resolution (`decoupledResolution`).
// Output sentinel in rgba16float alpha:
//   a <= -1.5 (cleared to -2.0): Complete -> sample upsampled internal cloudHistory
//   a in (-1.5, -0.5] (-1.0)  : Blocked  -> exact 1x1 full-res zero cloud (buildings, spires, ground)
//   a >= 0.0                  : Partial  -> exact full-res clipped cloud radiance + alpha
// Reuses the exact shared `lcTraceCloudRay` integrator from cloudSceneMarch.wgsl.

@group(3) @binding(0) var lcInternalCompleteTex: texture_2d<f32>;

fn lcDecodeCutDist(enc: f32) -> f32 {
  return exp2(clamp(enc, 0.0, 1.0) * 18.0) - 1.0;
}

@fragment
fn lcSilhouetteOverrideFragmentMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let px = vec2i(pos.xy);
  let rawDepth = textureLoad(sceneDepth, px, 0);
  if (rawDepth <= 0.0) {
    discard;
  }
  let outSize = lcScene.fieldFarOrigin.zw;
  let uv = pos.xy / outSize;
  let surfaceDistM = lcSurfaceDistFromRaw(pos.xy, rawDepth, outSize);
  if (surfaceDistM >= 1e29) {
    discard;
  }

  let dir = lcRasterRayDirUv(uv);
  let ray = lcViewRay(dir);
  let maxSkyM = max(ray.s0.y, ray.s1.y);
  let softFadeM = max(1.0, lcScene.extra.x);
  if (maxSkyM <= 0.0 || surfaceDistM >= maxSkyM + softFadeM * 2.0) {
    discard;
  }

  let minEntryM = select(
    ray.s0.x,
    min(ray.s0.x, ray.s1.x),
    ray.s1.y > ray.s1.x && ray.s0.y > ray.s0.x
  );
  if (surfaceDistM <= minEntryM) {
    // Strictly in front of the entire cloud shell (buildings, thin spires, foreground terrain): exact 0 cloud!
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }

  // Partial: opaque geometry lies INSIDE the cloud shell.
  // If the corresponding internal cell already marched this exact cut depth (smooth mountain interior), let bilateral upsample handle it.
  let ipx = clamp(vec2i(uv * lc.viewport.xy), vec2i(0), vec2i(lc.viewport.xy) - vec2i(1));
  let cellMeta = textureLoad(lcInternalCompleteTex, ipx, 0);
  if (cellMeta.r < 0.5) {
    let internalCutM = lcDecodeCutDist(cellMeta.g);
    if (abs(surfaceDistM - internalCutM) < max(45.0, 0.08 * surfaceDistM)) {
      discard;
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
  return traced.color;
}
