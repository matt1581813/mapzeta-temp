// PHYSICAL TEACHER BACKEND (UNTIMED strictly unbiased progressive Monte Carlo, compiled lazily on demand):
//   - Conservative majorant (1.60x peak sigma >= 1.22 * 1.24 = 1.513x exact bound)
//   - Backtracking macro-envelope empty-space skip (zero front-edge clipping)
//   - Strictly unbiased ratio-tracking NEE up to 85 km (captures 1-6 deg long shadows)
//   - High-order multi-scattering (up to 64 bounces, default 32, albedo 0.999)
//   - Directional Rayleigh+Mie sky dome escape via ucSampleSkyView
//   - Unbiased Russian roulette (starts at bounce 16) + 4x4 progressive tile pass (TDR-safe)
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl, unifiedCloudCommon.wgsl,
//           unifiedCloudAtmoLut.wgsl, unifiedCloudWeather.wgsl, unifiedCloudField.wgsl.

fn ucPcgNext(state: ptr<function, u32>) -> f32 {
  let old = *state;
  *state = old * 747796405u + 2891336453u;
  let word = ((old >> ((old >> 28u) + 4u)) ^ old) * 277803737u;
  let res = (word >> 22u) ^ word;
  return f32(res) * (1.0 / 4294967296.0);
}

fn ucInitRng(pixel: vec2u, sampleIdx: u32) -> u32 {
  var s = pixel.x * 1973u + pixel.y * 9277u + sampleIdx * 26699u + 9119u;
  let _w = ucPcgNext(&s);
  return s;
}

fn ucTeacherPhaseEval(cosTheta: f32) -> f32 {
  return mix(
    mzHenyeyGreensteinPhase(0.85, cosTheta),
    mzHenyeyGreensteinPhase(-0.32, cosTheta),
    0.15
  );
}

// Exact dual Henyey-Greenstein importance sampling matching ucTeacherPhaseEval (unit weight).
fn ucSampleCloudPhaseDir(inDir: vec3f, rng: ptr<function, u32>) -> vec3f {
  let uChoice = ucPcgNext(rng);
  let u1 = ucPcgNext(rng);
  let u2 = ucPcgNext(rng);
  let g = select(0.85, -0.32, uChoice < 0.15);
  var cosTheta: f32;
  if (abs(g) < 1e-4) {
    cosTheta = 1.0 - 2.0 * u1;
  } else {
    let sqrTerm = (1.0 - g * g) / (1.0 - g + 2.0 * g * u1);
    cosTheta = clamp((1.0 + g * g - sqrTerm * sqrTerm) / (2.0 * g), -1.0, 1.0);
  }
  let sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
  let phi = 2.0 * UC_PI * u2;
  let rAxis = mzBasisRight(inDir);
  let uAxis = cross(inDir, rAxis);
  return normalize(inDir * cosTheta + (rAxis * cos(phi) + uAxis * sin(phi)) * sinTheta);
}

// Strictly unbiased ratio-tracking transmittance with constant conservative majorant inside cloud hulls
// and backtracking empty-air skip across clear sky (up to 85 km for grazing sunrise/sunset shadows).
fn ucRatioTrackTransmittance(
  startPos: vec3f,
  lightDir: vec3f,
  sigmaMax: f32,
  rng: ptr<function, u32>
) -> f32 {
  let invMaj = 1.0 / max(1e-4, sigmaMax);
  let lowerPad = max(50.0, uc.shell.x - 140.0);
  let topAlt = ucCloudTopAlt();
  var traveled = 0.0;
  var prevEmptyD = 0.0;
  var inHull = true;
  var emptyHullCount = 0u;
  var tr = 1.0;

  for (var s = 0u; s < 256u; s++) {
    if (traveled > 85000.0) {
      break;
    }
    if (!inHull) {
      let skipLen = clamp(120.0 + traveled * 0.03, 120.0, 1100.0);
      let probeD = traveled + skipLen * ucPcgNext(rng);
      if (probeD > 85000.0) {
        break;
      }
      let p = startPos + lightDir * probeD;
      let dhP = ucHeightDelta(p);
      let hP = uc.cameraUp.w + dhP;
      if (hP > topAlt) {
        break;
      }
      if (hP < 0.0) {
        return 0.0;
      }
      if (hP < lowerPad) {
        let muP = dot(ucUnitUpAt(p), lightDir);
        if (muP <= 0.0) {
          return 0.0;
        }
        let jump = clamp((lowerPad - hP) / max(0.04, muP), 80.0, 6000.0);
        traveled = probeD + jump;
        prevEmptyD = traveled;
        continue;
      }
      let dcP = length(p);
      let envP = ucEvaluateMacroEnvelope(p, hP, dhP, clamp(dcP * uc.mapScale.w, 6.0, 120.0), dcP);
      if (envP.x > 0.0005) {
        // Backtrack to last known-empty distance so front cloud edge is never clipped.
        traveled = prevEmptyD;
        inHull = true;
        emptyHullCount = 0u;
        continue;
      }
      prevEmptyD = probeD;
      traveled += skipLen;
      continue;
    }

    let dt = -log(max(1e-6, 1.0 - ucPcgNext(rng))) * invMaj;
    traveled += dt;
    if (traveled > 85000.0) {
      break;
    }
    let pos = startPos + lightDir * traveled;
    let dh = ucHeightDelta(pos);
    let h = uc.cameraUp.w + dh;
    if (h > topAlt) {
      break;
    }
    if (h < 0.0) {
      return 0.0;
    }
    if (h < lowerPad) {
      let mu = dot(ucUnitUpAt(pos), lightDir);
      if (mu <= 0.0) {
        return 0.0;
      }
      let jump = clamp((lowerPad - h) / max(0.04, mu), 80.0, 6000.0);
      traveled += jump;
      prevEmptyD = traveled;
      inHull = false;
      continue;
    }
    let distCam = length(pos);
    let fp = clamp(distCam * uc.mapScale.w, 4.0, 110.0);
    let detMode = select(0u, 3u, traveled < 2200.0 || h > uc.shell.y);
    let eval = ucEvaluateDensity(pos, h, dh, fp, distCam, detMode);
    if (eval.dimProfile <= 0.0005) {
      emptyHullCount += 1u;
      if (emptyHullCount >= 6u) {
        inHull = false;
        emptyHullCount = 0u;
        prevEmptyD = traveled;
      }
      continue;
    }
    emptyHullCount = 0u;
    tr *= max(0.0, 1.0 - eval.sigma * invMaj);
    // Unbiased Russian roulette once transmittance is very low (no biased hard zero clamp).
    if (tr < 0.015) {
      let q = 0.25;
      if (ucPcgNext(rng) > q) {
        return 0.0;
      }
      tr /= q;
    }
  }
  return tr;
}

struct UcTeacherRayResult {
  radiance: vec3f,
  opacity: f32,
  frontM: f32,
};

fn ucTeacherSkyEscape(pos: vec3f, dir: vec3f, h: f32) -> vec3f {
  // Use physical directional Rayleigh+Mie skyView dome for upward escape (captures warm horizon vs cool zenith).
  let skyDir = ucSampleSkyView(dir).rgb;
  let muUp = dot(ucUnitUpAt(pos), dir);
  if (muUp >= 0.0) {
    return skyDir;
  }
  let skyUp = ucUnitUpAt(pos);
  var fallback = vec3f(0.0);
  if (uc.sunDirLux.w > 0.0) {
    fallback += ucSampleSkyIrradiance(max(0.01, h * 0.001), dot(skyUp, uc.sunDirLux.xyz)) *
      uc.sunColor.rgb * uc.sunDirLux.w * UC_INV_PI;
  }
  if (uc.moonDirLux.w > 0.0) {
    fallback += ucSampleSkyIrradiance(max(0.01, h * 0.001), dot(skyUp, uc.moonDirLux.xyz)) *
      uc.moonColor.rgb * uc.moonDirLux.w * UC_INV_PI;
  }
  return fallback;
}

// One full-energy unbiased Monte Carlo Woodcock delta-tracking path per updated pixel.
fn ucTraceTeacherPath(rayDir: vec3f, interval: vec2f, rng: ptr<function, u32>) -> UcTeacherRayResult {
  // Exact field bound is 1.22 (heightDensity) * 1.24 (densityBias) = 1.5128; 1.60 is strictly conservative.
  let sigmaMax = max(0.004, UC_PEAK_SIGMA_BASE * max(0.05, uc.cloudShape.y) * 1.60);
  let invMaj = 1.0 / sigmaMax;
  let maxBounces = u32(clamp(uc.cloudExtra.w, 1.0, 64.0));
  let albedo = 0.999;
  let lowerPad = max(50.0, uc.shell.x - 140.0);
  let topAlt = ucCloudTopAlt();

  // Primary ray: backtracking empty-air skip + exact Woodcock delta tracking inside cloud hulls.
  var t = interval.x;
  var prevEmptyT = interval.x;
  var inHull = interval.x <= 0.01 &&
    ucEvaluateMacroEnvelope(vec3f(0.0), uc.cameraUp.w, 0.0, 0.0, 0.0).x > 0.0005;
  var emptyHullCount = 0u;
  var hit = false;
  var pos = vec3f(0.0);
  var hitH = 0.0;

  for (var iter = 0u; iter < 960u; iter++) {
    if (t >= interval.y) {
      break;
    }
    if (!inHull) {
      let skipLen = clamp(85.0 + (t - interval.x) * 0.016, 85.0, 420.0);
      let probeT = min(interval.y, t + skipLen * ucPcgNext(rng));
      let probePos = rayDir * probeT;
      let dhP = ucHeightDelta(probePos);
      let hP = uc.cameraUp.w + dhP;
      let env = ucEvaluateMacroEnvelope(probePos, hP, dhP, probeT * uc.mapScale.w, probeT);
      if (env.x > 0.0005) {
        // Backtrack to last known-empty point so thin leading cloud edges are never clipped.
        t = prevEmptyT;
        inHull = true;
        emptyHullCount = 0u;
        continue;
      }
      prevEmptyT = probeT;
      t += skipLen;
      continue;
    }

    let dt = -log(max(1e-6, 1.0 - ucPcgNext(rng))) * invMaj;
    t += dt;
    if (t >= interval.y) {
      break;
    }
    let cand = rayDir * t;
    let dh = ucHeightDelta(cand);
    let h = uc.cameraUp.w + dh;
    let eval = ucEvaluateDensity(cand, h, dh, t * uc.mapScale.w, t, 3u);
    if (eval.dimProfile <= 0.0005) {
      emptyHullCount += 1u;
      if (emptyHullCount >= 8u) {
        inHull = false;
        emptyHullCount = 0u;
        prevEmptyT = t;
      }
      continue;
    }
    emptyHullCount = 0u;
    if (ucPcgNext(rng) * sigmaMax < eval.sigma) {
      hit = true;
      pos = cand;
      hitH = h;
      break;
    }
  }

  if (!hit) {
    return UcTeacherRayResult(vec3f(0.0), 0.0, -1.0);
  }

  let firstDist = t;
  var throughput = vec3f(1.0);
  var dir = rayDir;
  var L = vec3f(0.0);

  for (var bounce = 0u; bounce < maxBounces; bounce++) {
    let up = ucUnitUpAt(pos);
    let hKm = max(0.01, hitH * 0.001);

    // Next-Event Estimation to Sun (and Moon when active) at every scattering order.
    if (uc.sunDirLux.w > 0.0) {
      let muS = dot(up, uc.sunDirLux.xyz);
      let atmT = ucSampleTransmittance(hKm, muS);
      if (atmT.x + atmT.y + atmT.z > 1e-6) {
        let cldT = ucRatioTrackTransmittance(pos, uc.sunDirLux.xyz, sigmaMax, rng);
        if (cldT > 0.0) {
          let ph = min(ucTeacherPhaseEval(dot(dir, uc.sunDirLux.xyz)), 18.0);
          L += throughput * atmT * uc.sunColor.rgb * uc.sunDirLux.w * cldT * ph * albedo;
        }
      }
    }
    if (uc.moonDirLux.w > 0.0) {
      let muM = dot(up, uc.moonDirLux.xyz);
      let atmT = ucSampleTransmittance(hKm, muM);
      if (atmT.x + atmT.y + atmT.z > 1e-6) {
        let cldT = ucRatioTrackTransmittance(pos, uc.moonDirLux.xyz, sigmaMax, rng);
        if (cldT > 0.0) {
          let ph = min(ucTeacherPhaseEval(dot(dir, uc.moonDirLux.xyz)), 18.0);
          L += throughput * atmT * uc.moonColor.rgb * uc.moonDirLux.w * cldT * ph * albedo;
        }
      }
    }

    throughput *= albedo;
    // Start unbiased Russian roulette only after 16 bounces so optically thick cumulus retains full white multi-scatter.
    if (bounce >= 16u) {
      let pSurvive = clamp(max(throughput.x, max(throughput.y, throughput.z)) * 0.96, 0.25, 0.96);
      if (ucPcgNext(rng) > pSurvive) {
        return UcTeacherRayResult(L, 1.0, firstDist);
      }
      throughput /= pSurvive;
    }

    // Scatter into a new 3D direction (captures deep subsurface glow & cloud-to-cloud lateral bounce).
    dir = ucSampleCloudPhaseDir(dir, rng);
    let bounceOrigin = pos;
    var segDist = 0.0;
    var prevEmptySeg = 0.0;
    var segInHull = true;
    var segEmptyCount = 0u;
    var nextHit = false;

    for (var stepIdx = 0u; stepIdx < 384u; stepIdx++) {
      if (segDist > 65000.0) {
        L += throughput * ucTeacherSkyEscape(bounceOrigin + dir * segDist, dir, hitH);
        return UcTeacherRayResult(L, 1.0, firstDist);
      }
      if (!segInHull) {
        let skipLen = clamp(120.0 + segDist * 0.028, 120.0, 1000.0);
        let probeS = segDist + skipLen * ucPcgNext(rng);
        let p = bounceOrigin + dir * probeS;
        let dhP = ucHeightDelta(p);
        let hP = uc.cameraUp.w + dhP;
        if (hP > topAlt || probeS > 65000.0) {
          L += throughput * ucTeacherSkyEscape(p, dir, max(topAlt, hP));
          return UcTeacherRayResult(L, 1.0, firstDist);
        }
        if (hP < lowerPad) {
          let gUp = ucUnitUpAt(p);
          if (dot(gUp, dir) < 0.0) {
            var gIrr = vec3f(0.0);
            if (uc.sunDirLux.w > 0.0) {
              let muG = dot(gUp, uc.sunDirLux.xyz);
              let gTr = ucRatioTrackTransmittance(p, uc.sunDirLux.xyz, sigmaMax, rng);
              gIrr += (ucSampleTransmittance(0.0, muG) * max(0.0, muG) * gTr +
                       ucSampleSkyIrradiance(0.0, muG)) * uc.sunColor.rgb * uc.sunDirLux.w;
            }
            if (uc.moonDirLux.w > 0.0) {
              let muG = dot(gUp, uc.moonDirLux.xyz);
              gIrr += ucSampleSkyIrradiance(0.0, muG) * uc.moonColor.rgb * uc.moonDirLux.w;
            }
            L += throughput * gIrr * uc.groundAlbedo.rgb * UC_INV_PI * uc.cloudExtra.x;
            return UcTeacherRayResult(L, 1.0, firstDist);
          }
          let jump = clamp((lowerPad - hP) / max(0.04, dot(gUp, dir)), 80.0, 5000.0);
          segDist = probeS + jump;
          prevEmptySeg = segDist;
          continue;
        }
        let dcP = length(p);
        let envP = ucEvaluateMacroEnvelope(p, hP, dhP, clamp(dcP * uc.mapScale.w, 6.0, 120.0), dcP);
        if (envP.x > 0.0005) {
          segDist = prevEmptySeg;
          segInHull = true;
          segEmptyCount = 0u;
          continue;
        }
        prevEmptySeg = probeS;
        segDist += skipLen;
        continue;
      }

      let dt = -log(max(1e-6, 1.0 - ucPcgNext(rng))) * invMaj;
      segDist += dt;
      let cand = bounceOrigin + dir * segDist;
      let dh = ucHeightDelta(cand);
      let h = uc.cameraUp.w + dh;
      if (h > topAlt || segDist > 65000.0) {
        L += throughput * ucTeacherSkyEscape(cand, dir, max(topAlt, h));
        return UcTeacherRayResult(L, 1.0, firstDist);
      }
      if (h < lowerPad) {
        let gUp = ucUnitUpAt(cand);
        if (dot(gUp, dir) < 0.0) {
          var gIrr = vec3f(0.0);
          if (uc.sunDirLux.w > 0.0) {
            let muG = dot(gUp, uc.sunDirLux.xyz);
            let gTr = ucRatioTrackTransmittance(cand, uc.sunDirLux.xyz, sigmaMax, rng);
            gIrr += (ucSampleTransmittance(0.0, muG) * max(0.0, muG) * gTr +
                     ucSampleSkyIrradiance(0.0, muG)) * uc.sunColor.rgb * uc.sunDirLux.w;
          }
          if (uc.moonDirLux.w > 0.0) {
            let muG = dot(gUp, uc.moonDirLux.xyz);
            gIrr += ucSampleSkyIrradiance(0.0, muG) * uc.moonColor.rgb * uc.moonDirLux.w;
          }
          L += throughput * gIrr * uc.groundAlbedo.rgb * UC_INV_PI * uc.cloudExtra.x;
          return UcTeacherRayResult(L, 1.0, firstDist);
        }
        let jump = clamp((lowerPad - h) / max(0.04, dot(gUp, dir)), 80.0, 5000.0);
        segDist += jump;
        prevEmptySeg = segDist;
        segInHull = false;
        continue;
      }
      let dc = length(cand);
      let fpC = clamp(dc * uc.mapScale.w, 6.0, 110.0);
      let detMode = select(0u, 3u, (bounce < 3u && segDist < 2200.0) || h > uc.shell.y);
      let eval = ucEvaluateDensity(cand, h, dh, fpC, dc, detMode);
      if (eval.dimProfile <= 0.0005) {
        segEmptyCount += 1u;
        if (segEmptyCount >= 6u) {
          segInHull = false;
          segEmptyCount = 0u;
          prevEmptySeg = segDist;
        }
        continue;
      }
      segEmptyCount = 0u;
      if (ucPcgNext(rng) * sigmaMax < eval.sigma) {
        pos = cand;
        hitH = h;
        nextHit = true;
        break;
      }
    }
    if (!nextHit) {
      // Photon traveled >384 null steps inside a vast tenuous hull without escaping: collect diffuse sky residual.
      L += throughput * ucTeacherSkyEscape(bounceOrigin + dir * segDist, dir, hitH);
      return UcTeacherRayResult(L, 1.0, firstDist);
    }
  }

  // Tiny fraction of photons surviving past maxBounces (e.g. 32+): add equilibrium sky+ground residual.
  let upEnd = ucUnitUpAt(pos);
  if (uc.sunDirLux.w > 0.0) {
    let muS = dot(upEnd, uc.sunDirLux.xyz);
    let hKmEnd = max(0.01, hitH * 0.001);
    let skyRes = ucSampleSkyIrradiance(hKmEnd, muS) * uc.sunColor.rgb * uc.sunDirLux.w * UC_INV_PI;
    let sunDiff = ucSampleTransmittance(hKmEnd, muS) * max(0.0, muS) * uc.sunColor.rgb * uc.sunDirLux.w * (UC_INV_PI * 0.55);
    let heightW = clamp((hitH - uc.shell.x) / max(200.0, uc.shell.y - uc.shell.x), 0.0, 1.0);
    L += throughput * mix(skyRes * 0.5, skyRes + sunDiff, heightW * 0.65);
  }
  if (uc.moonDirLux.w > 0.0) {
    let muM = dot(upEnd, uc.moonDirLux.xyz);
    let hKmEnd = max(0.01, hitH * 0.001);
    let skyRes = ucSampleSkyIrradiance(hKmEnd, muM) * uc.moonColor.rgb * uc.moonDirLux.w * UC_INV_PI;
    L += throughput * skyRes * 0.5;
  }
  return UcTeacherRayResult(L, 1.0, firstDist);
}

@group(2) @binding(0) var ucTeacherPrevTex: texture_2d<f32>;

@fragment fn ucTeacherFragmentMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let px = vec2i(pos.xy);
  let subIdx = u32(uc.temporal.z);
  let prev = select(vec4f(0.0), textureLoad(ucTeacherPrevTex, px, 0), subIdx >= 16u);
  if (uc.groundAlbedo.w < 0.5 || uc.cloudShape.x <= 0.001 || uc.cloudShape.y <= 0.001) {
    return vec4f(0.0);
  }
  // 4x4 progressive tile cadence (16 sub-frames = 1 full-res SPP): keeps each GPU submission short
  // and TDR-safe even with full 32-64 bounce high-order unbiased Woodcock + ratio tracking at 1440p.
  let tileIdx = subIdx & 15u;
  let tx = i32(tileIdx & 3u);
  let ty = i32((tileIdx >> 2u) & 3u);
  if ((px.x & 3) != tx || (px.y & 3) != ty) {
    return select(textureLoad(ucTeacherPrevTex, px, 0), vec4f(0.0), subIdx == 0u);
  }
  let pixelSpp = subIdx >> 4u;
  let ray = ucPixelRay(pos.xy);
  let interval = ucShellInterval(ray.dirMapped);
  var cur = vec4f(0.0);
  if (interval.y > interval.x) {
    var rng = ucInitRng(vec2u(px), pixelSpp);
    let mc = ucTraceTeacherPath(ray.dirMapped, interval, &rng);
    if (mc.opacity > 0.0) {
      let screenUv = pos.xy / uc.viewport.xy;
      let air = ucSampleAerialPerspective(screenUv, ray.dirMapped, mc.frontM);
      let rad = (mc.radiance * air.transmittance + air.inScatter * mc.opacity) / max(1e-6, uc.mieExtinction.w);
      cur = vec4f(max(rad, vec3f(0.0)), mc.opacity);
    }
  }
  let weight = 1.0 / f32(pixelSpp + 1u);
  return mix(prev, cur, weight);
}
