// Full-resolution 2x1 diagonal half-res checkerboard temporal resolve:
//   - Depth-matched 2x2 bilateral history fetch (matches color & history depth per tap, preventing cross-layer bleed)
//   - Symmetric same-layer diagonal outlier suppression on live pixels (eliminates static & dive single-phase spikes)
//   - Zero-residual disocclusion flush (history weight drops to 0.0 on disocclusion -> no multi-layer ghost curtains).
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl, localCloudAtmo.wgsl.

@group(2) @binding(0) var lcHalfColorTex: texture_2d<f32>;
@group(2) @binding(1) var lcHalfDistTex: texture_2d<f32>;
@group(2) @binding(2) var lcHistoryTex: texture_2d<f32>;
@group(2) @binding(3) var lcHistoryDistTex: texture_2d<f32>;

struct LcResolveOut {
  @location(0) resolved: vec4f,
  @location(1) resolvedDist: f32,
};

fn lcLoadHalfColor(px: vec2i, dims: vec2i) -> vec4f {
  return textureLoad(lcHalfColorTex, clamp(px, vec2i(0), dims - vec2i(1)), 0);
}

fn lcLoadHalfDist(px: vec2i, dims: vec2i) -> f32 {
  return textureLoad(lcHalfDistTex, clamp(px, vec2i(0), dims - vec2i(1)), 0).r;
}

@fragment
fn lcResolveFragmentMain(@builtin(position) pos: vec4f) -> LcResolveOut {
  let fullPx = vec2i(floor(pos.xy));
  let fullDims = vec2i(textureDimensions(lcHistoryTex));
  let hDims = vec2i(textureDimensions(lcHalfColorTex));
  let phase = i32(lc.quarterInfo.z + 0.5);
  let checkerX = (fullPx.y + phase) & 1;
  let isLive = (fullPx.x & 1) == checkerX;

  var cCenter = vec4f(0.0);
  var dCenter = -1.0;
  var smoothCur = vec4f(0.0);
  var diagMin = vec4f(1e9);
  var diagMax = vec4f(-1e9);
  var diagAvg = vec4f(0.0);
  var cMin = vec4f(1e9);
  var cMax = vec4f(-1e9);
  var m1 = vec4f(0.0);
  var m2 = vec4f(0.0);
  var dMin = 1e9;
  var dMax = 0.0;
  var dSum = 0.0;
  var dW = 0.0;
  var diagDistSum = 0.0;
  var diagDistW = 0.0;

  if (isLive) {
    let qCenter = vec2i(fullPx.x >> 1, fullPx.y);
    cCenter = lcLoadHalfColor(qCenter, hDims);
    dCenter = lcLoadHalfDist(qCenter, hDims);
    // 4 nearest diagonal live neighbors (distance sqrt(2) px) + 4 orthogonal live neighbors (distance 2 px).
    let qUL = vec2i((fullPx.x - 1) >> 1, fullPx.y - 1);
    let qUR = vec2i((fullPx.x + 1) >> 1, fullPx.y - 1);
    let qDL = vec2i((fullPx.x - 1) >> 1, fullPx.y + 1);
    let qDR = vec2i((fullPx.x + 1) >> 1, fullPx.y + 1);
    let qL = vec2i(qCenter.x - 1, fullPx.y);
    let qR = vec2i(qCenter.x + 1, fullPx.y);
    let qUU = vec2i(qCenter.x, fullPx.y - 2);
    let qDD = vec2i(qCenter.x, fullPx.y + 2);
    let nCoords = array<vec2i, 8>(qUL, qUR, qDL, qDR, qL, qR, qUU, qDD);

    cMin = cCenter;
    cMax = cCenter;
    m1 = cCenter;
    m2 = cCenter * cCenter;
    if (dCenter > 1.0) {
      dMin = dCenter;
      dMax = dCenter;
      let aw0 = max(0.02, cCenter.a);
      dSum = dCenter * aw0;
      dW = aw0;
    }
    var diagSum = vec4f(0.0);
    for (var k = 0u; k < 8u; k++) {
      let nc = lcLoadHalfColor(nCoords[k], hDims);
      let nd = lcLoadHalfDist(nCoords[k], hDims);
      cMin = min(cMin, nc);
      cMax = max(cMax, nc);
      m1 += nc;
      m2 += nc * nc;
      if (k < 4u) {
        diagMin = min(diagMin, nc);
        diagMax = max(diagMax, nc);
        diagSum += nc;
        if (nd > 1.0) {
          let awD = max(0.02, nc.a);
          diagDistSum += nd * awD;
          diagDistW += awD;
        }
      }
      if (nd > 1.0) {
        dMin = min(dMin, nd);
        dMax = max(dMax, nd);
        let aw = max(0.02, nc.a);
        dSum += nd * aw;
        dW += aw;
      }
    }
    m1 *= (1.0 / 9.0);
    m2 *= (1.0 / 9.0);
    diagAvg = diagSum * 0.25;
    // Scale-invariant live-pixel outlier protection (P0-1):
    // Unconditionally clamp unsupported single-pixel raymarch pinholes / spikes to the 4 nearest diagonal live neighbors!
    // Any real 2+ px cloud edge or wispy filament has >=1 neighbor on the same side and remains 100% razor sharp.
    let cValid = all(cCenter == cCenter) && all(abs(cCenter) < vec4f(1e5));
    let cFinite = select(diagAvg, cCenter, cValid);
    let diagSpan = diagMax - diagMin;
    let softMargin = diagSpan * 0.05;
    let cClamped = clamp(cFinite, max(vec4f(0.0), diagMin - softMargin), diagMax + softMargin);
    let relSpike = length(cFinite.rgb - cClamped.rgb) / max(0.004, length(diagAvg.rgb)) + abs(cFinite.a - cClamped.a) * 2.0;
    let spikeW = smoothstep(0.04, 0.16, relSpike);
    cCenter = cClamped;
    smoothCur = mix(cCenter * 0.55 + diagAvg * 0.45, diagAvg, spikeW * 0.65);
  } else {
    // Non-live pixel (fx, fy) in 2x1 diagonal checkerboard has 4 exact 1-pixel live cross neighbors (L, R, U, D).
    let pL = vec2i((fullPx.x - 1) >> 1, fullPx.y);
    let pR = vec2i((fullPx.x + 1) >> 1, fullPx.y);
    let pU = vec2i(fullPx.x >> 1, fullPx.y - 1);
    let pD = vec2i(fullPx.x >> 1, fullPx.y + 1);
    let crossCoords = array<vec2i, 4>(pL, pR, pU, pD);
    var crossSum = vec4f(0.0);
    for (var k = 0u; k < 4u; k++) {
      let nc = lcLoadHalfColor(crossCoords[k], hDims);
      let nd = lcLoadHalfDist(crossCoords[k], hDims);
      cMin = min(cMin, nc);
      cMax = max(cMax, nc);
      m1 += nc;
      m2 += nc * nc;
      crossSum += nc;
      if (nd > 1.0) {
        dMin = min(dMin, nd);
        dMax = max(dMax, nd);
        let aw = max(0.02, nc.a);
        dSum += nd * aw;
        dW += aw;
        diagDistSum += nd * aw;
        diagDistW += aw;
      }
    }
    m1 *= 0.25;
    m2 *= 0.25;
    diagMin = cMin;
    diagMax = cMax;
    diagAvg = crossSum * 0.25;
    smoothCur = diagAvg;
    cCenter = smoothCur;
  }

  let fallbackDist = select(-1.0, dSum / max(1e-4, dW), dW > 1e-4);
  let diagDist = select(fallbackDist, diagDistSum / max(1e-4, diagDistW), diagDistW > 1e-4);
  let repDist = select(fallbackDist, dCenter, isLive && dCenter > 1.0);
  let hasDist = repDist > 1.0;

  // Immediately clear confirmed empty-sky pixels (zero residual ghost curtains during rapid dives).
  if (cMax.a < 0.002) {
    return LcResolveOut(vec4f(0.0), -1.0);
  }
  if (lc.prevForward.w > 0.5) {
    return LcResolveOut(select(smoothCur, cCenter, isLive), repDist);
  }

  let sigma = sqrt(max(vec4f(0.0), m2 - m1 * m1));
  let depthSplit = select(0.0, smoothstep(0.18, 0.50, (dMax - dMin) / max(dMin, 350.0)), dMax > dMin && dMin < 1e8);

  let dir = lcPixelDir(pos.xy);
  let prevDir = select(dir, normalize(dir * repDist + lc.prevCloudMotion.xyz), hasDist);
  let prevZ = dot(prevDir, lc.prevForward.xyz);
  if (prevZ <= 0.05) {
    return LcResolveOut(select(smoothCur, cCenter, isLive), repDist);
  }
  let prevNdcX = dot(prevDir, lc.prevRight.xyz) / (prevZ * lc.prevRight.w);
  let prevNdcY = dot(prevDir, lc.prevUp.xyz) / (prevZ * lc.prevUp.w);
  let prevUv = vec2f(prevNdcX * 0.5 + 0.5, 0.5 - prevNdcY * 0.5);
  if (any(prevUv < vec2f(0.0)) || any(prevUv > vec2f(1.0))) {
    return LcResolveOut(select(smoothCur, cCenter, isLive), repDist);
  }

  let prevCoord = prevUv * vec2f(fullDims) - vec2f(0.5);
  let velPx = length(prevUv * vec2f(fullDims) - pos.xy);
  let motionW = smoothstep(0.15, 1.35, velPx);

  // Depth-matched 2x2 bilateral history fetch (P0-1):
  // Evaluates color & history depth on the SAME 4 integer texels, down-weighting taps from incompatible depth layers!
  let basePx = vec2i(floor(prevCoord));
  let frac = clamp(prevCoord - vec2f(basePx), vec2f(0.0), vec2f(1.0));
  let maxPx = fullDims - vec2i(1);
  let bilW = array<f32, 4>(
    (1.0 - frac.x) * (1.0 - frac.y),
    frac.x * (1.0 - frac.y),
    (1.0 - frac.x) * frac.y,
    frac.x * frac.y
  );
  let tapOfs = array<vec2i, 4>(vec2i(0, 0), vec2i(1, 0), vec2i(0, 1), vec2i(1, 1));

  var hColSum = vec4f(0.0);
  var hDistSum = 0.0;
  var hWeightSum = 0.0;
  var hDistWeight = 0.0;
  let refDistLo = select(max(0.0, dMin), repDist * 0.72, dMin >= 1e8);
  let refDistHi = select(dMax, repDist * 1.35, dMax <= 1.0);

  for (var t = 0u; t < 4u; t++) {
    let tp = clamp(basePx + tapOfs[t], vec2i(0), maxPx);
    let hc = textureLoad(lcHistoryTex, tp, 0);
    let hd = textureLoad(lcHistoryDistTex, tp, 0).r;
    var compat = 1.0;
    if (hd > 1.0 && dMin < 1e8) {
      let gap = max(0.0, max(refDistLo - hd, hd - refDistHi));
      let relGap = gap / max(min(hd, refDistLo), 200.0);
      compat = 1.0 - smoothstep(0.12, 0.36, relGap);
    } else if (hd <= 1.0 && cMin.a > 0.04) {
      compat = 0.0;
    } else if (hd > 1.0 && cMax.a < 0.025 && motionW > 0.25) {
      compat = 0.0;
    }
    let w = bilW[t] * compat;
    hColSum += hc * w;
    hWeightSum += w;
    if (hd > 1.0) {
      hDistSum += hd * w;
      hDistWeight += w;
    }
  }

  let histValid = hWeightSum > 0.08;
  let histRaw = select(smoothCur, hColSum / max(1e-4, hWeightSum), histValid);
  let histDist = select(-1.0, hDistSum / max(1e-4, hDistWeight), hDistWeight > 0.08);
  let histHasDist = histDist > 1.0;
  let distOutOfRange = select(1.0, 1.0 - smoothstep(0.25, 0.85, hWeightSum), histValid);

  // Proportional AABB clamping (zero fixed floor -> zero transparent sky ghosting).
  let relPad = max(cMax, vec4f(0.0)) * 0.025;
  let boxLo = max(vec4f(0.0), cMin - relPad);
  let boxHi = cMax + relPad;
  let gamma = select(1.30, 1.15, isLive);
  let varLo = max(boxLo, m1 - sigma * gamma - relPad * 0.5);
  let varHi = min(boxHi, m1 + sigma * gamma + relPad * 0.5);
  let lo = mix(boxLo, varLo, motionW);
  let hi = mix(boxHi, varHi, motionW);
  let histClamped = clamp(histRaw, lo, max(lo, hi));

  let relClampErr = length(histRaw.rgb - histClamped.rgb) / max(0.006, length(m1.rgb)) + abs(histRaw.a - histClamped.a) * 1.8;
  let disocc = max(
    max(smoothstep(0.08, 0.32, relClampErr), distOutOfRange),
    motionW * depthSplit * 0.65
  );

  // Symmetric phase reconstruction:
  // On rapid disocclusion (C02/C07 dive), BOTH live and non-live phases flush history cleanly (blend -> 1.0)
  // and share comparable spatial regularity (live blends 45% smoothCur under rapid disocclusion) -> ZERO phase checkerboard!
  if (isLive) {
    let liveTarget = mix(cCenter, smoothCur, disocc * motionW * 0.55);
    let blend = mix(0.26, 1.0, disocc);
    let outColor = mix(histClamped, liveTarget, blend);
    let outDist = select(repDist, mix(histDist, repDist, blend), histHasDist && hasDist && disocc < 0.5);
    return LcResolveOut(outColor, outDist);
  }
  let offBlend = max(0.08 * motionW, disocc);
  let outColor = mix(histClamped, smoothCur, offBlend);
  let outDist = select(diagDist, mix(histDist, diagDist, offBlend), histHasDist && diagDist > 1.0 && disocc < 0.5);
  return LcResolveOut(outColor, outDist);
}
