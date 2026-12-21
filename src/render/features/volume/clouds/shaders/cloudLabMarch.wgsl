@fragment
fn lcMarchFragmentMain(@builtin(position) pos: vec4f) -> LcMarchOut {
  let dir = lcPixelDir(pos.xy);
  let ray = lcViewRay(dir);
  let clear = LcMarchOut(vec4f(0.0, select(0.0, 1.0, lcProbe == 5u), 0.0, 0.0), -1.0);
  if (ray.s0.y <= ray.s0.x || lc.cloudWeather.x <= 0.005) {
    return clear;
  }
  let sun = normalize(select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0));
  let mu = clamp(dot(dir, sun), -1.0, 1.0);
  let phases = vec4f(lcDualHg(mu, 1.0), lcDualHg(mu, 0.51), lcDualHg(mu, 0.26), lcDualHg(mu, 0.13));
  let extinction = lcCloudExtinctionCoeff();
  let random = lcJitter(vec2u(pos.xy));
  let velocity = lcHorizontal(dir);
  let radial = abs(dot(dir, lc.localUp.xyz));
  let quality = sqrt(84.0 / lc.cloudFlow.w);
  // A zero or sub-ULP projected step cannot advance a floating-point ray.
  let pixelPitch = max(0.00006103515625, lc.rayInfo.z * dot(dir, lc.camForward.xyz));
  var trans = 1.0;
  var front = vec4f(0.0);
  var back = vec4f(0.0);
  var moments = vec2f(0.0);
  var arcs = vec2f(0.0);
  var distances = vec2f(0.0);
  var optical = 0.0;
  var shape = vec2f(0.0);
  var steps = 0u;
  var stopM = 0.0;
  var skipped = 0u;

  for (var arc = 0; arc < 2; arc++) {
    let seg = select(ray.s0, ray.s1, arc == 1);
    // A blocked centre has no far arc. Start its coverage continuously on the sky side.
    let coverage = select(1.0, ray.sky * smoothstep(0.5, 0.93, ray.sky), seg.x > lc.rayInfo.y);
    var t = seg.x;
    var emptyUntil = t;
    var index = 0;
    // ENU up is the vertical axis. The curvature term bounds the radial
    // derivative over the rest of this connected interval.
    if (seg.y <= seg.x || trans <= 0.0015) { break; }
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
      // At long range evaluate radiance in every density stratum.
      let count = select(4, select(2, 1, t >= 8000.0), t >= 4200.0);
      let end = min(seg.y, t + f32(count) * nominal / f32(lcSubsteps));
      if (lcSkip && emptyUntil <= t) {
        emptyUntil = t + lcEmptyRun(dir * t, dir, velocity, seg.y - t);
      }
      let first = index;
      index += count;
      if (end <= emptyUntil) {
        skipped += u32(count);
        t = end;
        stopM = end;
        continue;
      }
      let ds = (end - t) / f32(count);
      let phase = fract(random + vec2f(0.754877666, 0.569840291) * f32(first / 4));
      let offsets = (phase - vec2f(0.5)) * (0.78 * smoothstep(1600.0, 2450.0, t));
      let shifts = vec4f(offsets.x, -offsets.x, offsets.y, -offsets.y);
      var groupWeight = 0.0;
      var moment = 0.0;
      var meanRho = 0.0;
      // Integrate extinction in each stratum. Share lighting at the extinction
      // centroid of this short segment, never across an empty shell interval.
      for (var j = 0; j < count; j++) {
        let s = t + ds * (f32(j) + 0.5 + shifts[(first + j) & 3]);
        let filtered = lcFootprint(s * pixelPitch, nominal);
        let density = lcDensity(dir * s, filtered);
        steps++;
        stopM = t + ds * f32(j + 1);
        if (density.x <= 0.0) { continue; }
        let fade = 1.0 - smoothstep(0.76 * ray.limit, ray.limit, s);
        let dtau = extinction * density.x * ds * fade;
        let after = trans * exp(-dtau);
        let w = (trans - after) * coverage;
        optical += dtau;
        shape += density.yz * w;
        groupWeight += w;
        moment += w * s;
        meanRho += w * density.x;
        trans = after;
        if (trans <= 0.0015) { break; }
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
        arcs[arc] += groupWeight;
        distances[arc] += moment;
      }
      t = end;
    }
  }
  let raw = front.a + back.a;
  if (lcProbe == 5u) {
    return LcMarchOut(vec4f(optical, trans, shape / max(raw, 1e-7)), stopM);
  }
  if (lcProbe == 6u) {
    return LcMarchOut(vec4f(f32(steps), stopM * 0.001, select(1.0, 2.0, trans <= 0.0015), f32(skipped)), stopM);
  }
  if (raw <= 0.0001) {
    return clear;
  }
  let uv = pos.xy * lc.viewport.zw;
  let rgb = lcAerialBucket(front, moments.x, dir, uv) + lcAerialBucket(back, moments.y, dir, uv);
  let alpha = min(1.0, raw);
  // Use the stronger connected arc for motion. A global mean can land below the cloud base.
  let layer = select(0, 1, arcs.y > arcs.x);
  let seg = select(ray.s0, ray.s1, layer == 1);
  let d = clamp(distances[layer] / arcs[layer], seg.x, seg.y);
  return LcMarchOut(vec4f(rgb * (alpha / (raw * lc.mieExtinction.w)), alpha), d);
}
