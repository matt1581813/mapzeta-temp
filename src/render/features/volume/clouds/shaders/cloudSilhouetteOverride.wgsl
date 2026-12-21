// Full-resolution 3-state silhouette classifier & sparse Partial cloud repair pass.
// Only executed when internal cloud resolution < output resolution (`decoupledResolution`).
// Output sentinel in rgba16float alpha:
//   a <= -1.5 (cleared to -2.0): Complete -> sample upsampled internal cloudHistory
//   a in (-1.5, -0.5] (-1.0)  : Blocked  -> exact 1x1 full-res zero cloud (buildings, spires, ground)
//   a >= 0.0                  : Partial  -> exact full-res clipped cloud radiance + alpha
// Keeps Scene TAA covariance Cov(T,S) razor-sharp on thin spires without marching sky or Blocked pixels.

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

  let sun = normalize(select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0));
  let mu = clamp(dot(dir, sun), -1.0, 1.0);
  let phases = vec4f(lcDualHg(mu, 1.0), lcDualHg(mu, 0.51), lcDualHg(mu, 0.26), lcDualHg(mu, 0.13));
  let extinction = lcCloudExtinctionCoeff();
  let random = lcJitter(vec2u(pos.xy));
  let velocity = lcHorizontal(dir);
  let radial = abs(dot(dir, lc.localUp.xyz));
  let quality = sqrt(84.0 / lc.cloudFlow.w);
  let pixelPitch = max(0.00006103515625, lc.rayInfo.z * dot(dir, lc.camForward.xyz));

  var trans = 1.0;
  var front = vec4f(0.0);
  var back = vec4f(0.0);
  var moments = vec2f(0.0);

  for (var arc = 0; arc < 2; arc++) {
    let seg = select(clippedRay.s0, clippedRay.s1, arc == 1);
    let coverage = select(1.0, clippedRay.sky * smoothstep(0.5, 0.93, clippedRay.sky), seg.x > lc.rayInfo.y);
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
        if (density.x <= 0.0) {
          continue;
        }
        let fade = (1.0 - smoothstep(0.76 * clippedRay.limit, clippedRay.limit, s))
                 * smoothstep(0.0, softFadeM, surfaceDistM - s);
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
        let split = smoothstep(14000.0, 22000.0, s);
        let value = vec4f(light, 1.0) * groupWeight;
        front += value * (1.0 - split);
        back += value * split;
        moments += vec2f(1.0 - split, split) * moment;
      }
      t = end;
    }
  }

  let raw = front.a + back.a;
  if (raw <= 0.0001) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  let rgb = lcAerialBucket(front, moments.x, dir, uv) + lcAerialBucket(back, moments.y, dir, uv);
  let alpha = min(1.0, raw);
  return vec4f(rgb * (alpha / (raw * lc.mieExtinction.w)), alpha);
}
