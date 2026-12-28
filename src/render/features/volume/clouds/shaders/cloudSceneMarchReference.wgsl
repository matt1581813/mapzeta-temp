// Frozen v0.7.0 reference ground-truth ray integrator (`lcTier == 0u`) for CloudScenePass.
// Injected into `cloudSceneMarch.wgsl` at `/* CLOUD_TRACE_CLOUD_RAY */` only when tier === 'reference'.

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

  let raw = front.a + back.a;
  /* CLOUD_DIAG_FLUSH */
  if (raw <= 0.0001) {
    return LcRayTraceResult(vec4f(0.0), -1.0, false);
  }
  let rgb = lcAerialBucket(front, moments.x, dir, uv) + lcAerialBucket(back, moments.y, dir, uv);
  let alpha = min(1.0, raw);
  let layer = select(0, 1, arcs.y > arcs.x);
  let seg = select(ray.s0, ray.s1, layer == 1);
  let avgD = clamp(distances[layer] / max(arcs[layer], 1e-6), seg.x, seg.y);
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
