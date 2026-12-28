// Low-cloud pinhole-sealed sampling, solar disc diffusion, and depth-sorted 3-layer merge entry point.
// Concatenated after cloudHighShellsDensity.wgsl + cloudHighShellsLighting.wgsl in CloudHighShellPass.ts.

fn chSurfaceDistFromRaw(pxCenter: vec2f, rawDepth: f32, depthViewport: vec2f) -> f32 {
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

fn chSanitizeCloud(v: vec4f) -> vec4f {
  let finR = (bitcast<vec3u>(v.rgb) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
  let finA = (bitcast<u32>(v.a) & 0x7f800000u) != 0x7f800000u;
  if (!all(finR) || !finA) {
    return vec4f(0.0);
  }
  return vec4f(clamp(v.rgb, vec3f(0.0), vec3f(50000.0)), clamp(v.a, 0.0, 1.0));
}

// Porter-Duff premultiplied `front` over `bg` in shared stored radiance domain.
fn chBlendPremulOver(front: vec4f, bg: vec4f) -> vec4f {
  let invA = clamp(1.0 - front.a, 0.0, 1.0);
  return vec4f(front.rgb + bg.rgb * invA, clamp(front.a + bg.a * invA, 0.0, 1.0));
}

struct ChLowSample {
  color: vec4f,
  dist: f32,
  compInfo: vec4f,
  minAlpha: f32,
  allComplete: bool,
  anyComplete: bool,
};

fn chEncodeCutDist(distM: f32) -> f32 {
  return clamp(log2(max(0.0, distM) + 1.0) / 18.0, 0.0, 1.0);
}

fn chTapLum(c: vec4f) -> f32 {
  return dot(max(c.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
}

fn chSealLowPinholeFromNeighbors(tap: vec4f, cL: vec4f, cR: vec4f, cU: vec4f, cD: vec4f) -> vec4f {
  let minH = min(cL.a, cR.a);
  let minV = min(cU.a, cD.a);
  var res = tap;
  if (tap.a < 0.985) {
    let hW = smoothstep(0.022, 0.095, minH - tap.a) * smoothstep(0.32, 0.58, minH);
    let vW = smoothstep(0.022, 0.095, minV - tap.a) * smoothstep(0.32, 0.58, minV);
    let sumW = hW + vW;
    if (sumW > 0.001) {
      let meanC = ((cL + cR) * (0.5 * hW) + (cU + cD) * (0.5 * vW)) / sumW;
      let sealW = clamp(max(hW, vW) * 0.95 + min(hW, vW) * 0.05, 0.0, 0.98) * (1.0 - smoothstep(0.92, 0.985, tap.a));
      res = mix(res, meanC, sealW);
    }
  }
  let minAllA = min(minH, minV);
  if (minAllA >= 0.38 && res.a >= 0.36) {
    let lRes = chTapLum(res);
    let lL = chTapLum(cL);
    let lR = chTapLum(cR);
    let lU = chTapLum(cU);
    let lD = chTapLum(cD);
    let hi0 = max(lL, lR);
    let lo0 = min(lL, lR);
    let hi1 = max(lU, lD);
    let lo1 = min(lU, lD);
    // Use 2nd-largest cardinal luminance (`secondCardL`) so 2x1 adjacent bright pinhole pairs cannot shield each other.
    let secondCardL = max(min(hi0, hi1), max(lo0, lo1));
    if (lRes > secondCardL * 1.28 + 1e-5) {
      let meanCard = (cL + cR + cU + cD) * 0.25;
      let ffW = smoothstep(0.52, 0.78, minAllA) * smoothstep(secondCardL * 1.28, secondCardL * 1.78 + 1e-4, lRes);
      res = mix(res, meanCard, ffW * 0.96);
    }
  }
  return res;
}

fn chMitchellWeights(t: f32) -> vec4f {
  // Mitchell-Netravali (B = 1/3, C = 1/3) cubic filter: minimizes subpixel phase-shift shimmer
  // when upsampling low-cloud radiance (`960x540 -> 2560x1440`) onto the native 1:1 shell grid.
  let t2 = t * t;
  let t3 = t2 * t;
  return vec4f(
    -7.0 * t3 + 15.0 * t2 - 9.0 * t + 1.0,
    21.0 * t3 - 36.0 * t2 + 16.0,
    -21.0 * t3 + 27.0 * t2 + 9.0 * t + 1.0,
    7.0 * t3 - 6.0 * t2
  ) * (1.0 / 18.0);
}

fn chLoadLowCompleteOrFallback(q: vec2i, fallback: vec4f, lowHi: vec2i) -> vec4f {
  let c = clamp(q, vec2i(0), lowHi);
  let ok = textureLoad(chLowCompleteTex, c, 0).r > 0.5;
  return select(fallback, chSanitizeCloud(textureLoad(chLowColorTex, c, 0)), ok);
}

// Completeness-aware, valid-depth-weighted low-cloud resample from internal grid (`960x540` / `768x432`)
// onto native 1:1 shell grid (`2560x1440`). Never blends `-1.0` sky sentinels into valid cloud depth!
fn chSampleLowCloud(
  uv: vec2f,
  lowSize: vec2f,
  sameDims: bool,
  px: vec2i,
  lowClippedByGround: bool,
  opaqueDistM: f32
) -> ChLowSample {
  if (sameDims) {
    let c = textureLoad(chLowColorTex, px, 0);
    let d = textureLoad(chLowDistTex, px, 0).r;
    let m = textureLoad(chLowCompleteTex, px, 0);
    let ok = m.r > 0.5;
    return ChLowSample(c, d, m, c.a, ok, ok);
  }
  let lowHi = vec2i(lowSize) - vec2i(1);
  let p = uv * lowSize - vec2f(0.5);
  let base = vec2i(floor(p));
  let f = fract(p);

  let q00 = clamp(base, vec2i(0), lowHi);
  let q10 = clamp(base + vec2i(1, 0), vec2i(0), lowHi);
  let q01 = clamp(base + vec2i(0, 1), vec2i(0), lowHi);
  let q11 = clamp(base + vec2i(1, 1), vec2i(0), lowHi);

  let m00 = textureLoad(chLowCompleteTex, q00, 0);
  let m10 = textureLoad(chLowCompleteTex, q10, 0);
  let m01 = textureLoad(chLowCompleteTex, q01, 0);
  let m11 = textureLoad(chLowCompleteTex, q11, 0);
  let ok00 = m00.r > 0.5;
  let ok10 = m10.r > 0.5;
  let ok01 = m01.r > 0.5;
  let ok11 = m11.r > 0.5;
  let allComplete = ok00 && ok10 && ok01 && ok11;
  // ONLY when opaque geometry actually clips the low-cloud deck (`lowClippedByGround`, e.g.,
  // mountain crests in front of clouds — NOT Earth's ocean floating behind an aerial cloud sea),
  // prefer clipped low-cloud taps (`!ok`) so unclipped sky clouds never bleed across mountain crests.
  let want00 = select(!ok00, ok00, !lowClippedByGround);
  let want10 = select(!ok10, ok10, !lowClippedByGround);
  let want01 = select(!ok01, ok01, !lowClippedByGround);
  let want11 = select(!ok11, ok11, !lowClippedByGround);
  let allWanted = want00 && want10 && want01 && want11;
  let anyWanted = want00 || want10 || want01 || want11;

  var c00 = textureLoad(chLowColorTex, q00, 0);
  var c10 = textureLoad(chLowColorTex, q10, 0);
  var c01 = textureLoad(chLowColorTex, q01, 0);
  var c11 = textureLoad(chLowColorTex, q11, 0);
  let rawMaxA = max(max(c00.a, c10.a), max(c01.a, c11.a));
  let rawMaxRgb = max(max(c00.rgb, c10.rgb), max(c01.rgb, c11.rgb));
  // Fast clear-sky return (>65% of sunny/sunset screen): skips all 4 r32float dist loads & cubic weights.
  if (allComplete && !lowClippedByGround && rawMaxA <= 0.0 && all(rawMaxRgb <= vec3f(0.0))) {
    return ChLowSample(vec4f(0.0), -1.0, vec4f(1.0, 0.0, 0.0, 1.0), 0.0, true, true);
  }
  let rawMinA = min(min(c00.a, c10.a), min(c01.a, c11.a));
  let l00 = chTapLum(c00);
  let l10 = chTapLum(c10);
  let l01 = chTapLum(c01);
  let l11 = chTapLum(c11);
  let rawMinL = min(min(l00, l10), min(l01, l11));
  let rawMaxL = max(max(l00, l10), max(l01, l11));
  let hasPinholeOrCrumb =
    (rawMinA < 0.98 && rawMaxA > 0.42 && (rawMaxA - rawMinA) > 0.030) ||
    (rawMinA > 0.36 && rawMaxL > rawMinL * 1.24 + 1e-5);
  if (allComplete && !lowClippedByGround && hasPinholeOrCrumb) {
    let raw00 = c00;
    let raw10 = c10;
    let raw01 = c01;
    let raw11 = c11;
    let cL0 = textureLoad(chLowColorTex, vec2i(max(0, q00.x - 1), q00.y), 0);
    let cR0 = textureLoad(chLowColorTex, vec2i(min(lowHi.x, q10.x + 1), q10.y), 0);
    let cU0 = textureLoad(chLowColorTex, vec2i(q00.x, max(0, q00.y - 1)), 0);
    let cU1 = textureLoad(chLowColorTex, vec2i(q10.x, max(0, q10.y - 1)), 0);
    let cL1 = textureLoad(chLowColorTex, vec2i(max(0, q01.x - 1), q01.y), 0);
    let cR1 = textureLoad(chLowColorTex, vec2i(min(lowHi.x, q11.x + 1), q11.y), 0);
    let cD0 = textureLoad(chLowColorTex, vec2i(q01.x, min(lowHi.y, q01.y + 1)), 0);
    let cD1 = textureLoad(chLowColorTex, vec2i(q11.x, min(lowHi.y, q11.y + 1)), 0);
    let s10For00 = select(raw10, cR0, q00.x == q10.x);
    let s01For00 = select(raw01, cD0, q00.y == q01.y);
    let s00For10 = select(raw00, cL0, q10.x == q00.x);
    let s11For10 = select(raw11, cD1, q10.y == q11.y);
    let s11For01 = select(raw11, cR1, q01.x == q11.x);
    let s00For01 = select(raw00, cU0, q01.y == q00.y);
    let s01For11 = select(raw01, cL1, q11.x == q01.x);
    let s10For11 = select(raw10, cU1, q11.y == q10.y);
    c00 = chSealLowPinholeFromNeighbors(raw00, cL0, s10For00, cU0, s01For00);
    c10 = chSealLowPinholeFromNeighbors(raw10, s00For10, cR0, cU1, s11For10);
    c01 = chSealLowPinholeFromNeighbors(raw01, cL1, s11For01, s00For01, cD0);
    c11 = chSealLowPinholeFromNeighbors(raw11, s01For11, cR1, s10For11, cD1);
    // Zero-extra-fetch 2x1 / 2x2 quad pinhole sealer using 2nd-order outer perimeter statistics (`minOuterA >= 0.38`).
    let minOuterA = min(min(min(cL0.a, cR0.a), min(cU0.a, cU1.a)), min(min(cL1.a, cR1.a), min(cD0.a, cD1.a)));
    if (minOuterA >= 0.38) {
      let meanOuter = (cL0 + cR0 + cU0 + cU1 + cL1 + cR1 + cD0 + cD1) * 0.125;
      let oA = max(max(chTapLum(cL0), chTapLum(cR0)), max(chTapLum(cU0), chTapLum(cU1)));
      let oB = max(max(chTapLum(cL1), chTapLum(cR1)), max(chTapLum(cD0), chTapLum(cD1)));
      let oA2 = min(max(chTapLum(cL0), chTapLum(cR0)), max(chTapLum(cU0), chTapLum(cU1)));
      let oB2 = min(max(chTapLum(cL1), chTapLum(cR1)), max(chTapLum(cD0), chTapLum(cD1)));
      let secondOuterL = max(min(oA, oB), max(oA2, oB2));
      let outW = smoothstep(0.38, 0.72, minOuterA);
      c00 = mix(c00, meanOuter, outW * max(smoothstep(0.04, 0.16, minOuterA - c00.a), smoothstep(secondOuterL * 1.25, secondOuterL * 1.72 + 1e-4, chTapLum(c00))) * 0.96);
      c10 = mix(c10, meanOuter, outW * max(smoothstep(0.04, 0.16, minOuterA - c10.a), smoothstep(secondOuterL * 1.25, secondOuterL * 1.72 + 1e-4, chTapLum(c10))) * 0.96);
      c01 = mix(c01, meanOuter, outW * max(smoothstep(0.04, 0.16, minOuterA - c01.a), smoothstep(secondOuterL * 1.25, secondOuterL * 1.72 + 1e-4, chTapLum(c01))) * 0.96);
      c11 = mix(c11, meanOuter, outW * max(smoothstep(0.04, 0.16, minOuterA - c11.a), smoothstep(secondOuterL * 1.25, secondOuterL * 1.72 + 1e-4, chTapLum(c11))) * 0.96);
    }
  }
  let minAlpha = min(min(c00.a, c10.a), min(c01.a, c11.a));

  let filterTaps = anyWanted && !allWanted;
  let bw00 = (1.0 - f.x) * (1.0 - f.y);
  let bw10 = f.x * (1.0 - f.y);
  let bw01 = (1.0 - f.x) * f.y;
  let bw11 = f.x * f.y;

  var cw00 = select(bw00, bw00 * select(1e-5, 1.0, want00), filterTaps);
  var cw10 = select(bw10, bw10 * select(1e-5, 1.0, want10), filterTaps);
  var cw01 = select(bw01, bw01 * select(1e-5, 1.0, want01), filterTaps);
  var cw11 = select(bw11, bw11 * select(1e-5, 1.0, want11), filterTaps);

  var d00 = -1.0;
  var d10 = -1.0;
  var d01 = -1.0;
  var d11 = -1.0;
  var distLoaded = false;

  // If a ground-clipped cell has zero clipped low-cloud neighbors (e.g. 1-2 px mountain crest border
  // or grazing ocean-horizon transition), keep ONLY clouds strictly in front of the opaque surface
  // (`0 < d < opaqueDistM`) and suppress background clouds sitting behind the mountain cleanly.
  var suppressAll = false;
  if (lowClippedByGround && !anyWanted) {
    d00 = textureLoad(chLowDistTex, q00, 0).r;
    d10 = textureLoad(chLowDistTex, q10, 0).r;
    d01 = textureLoad(chLowDistTex, q01, 0).r;
    d11 = textureLoad(chLowDistTex, q11, 0).r;
    distLoaded = true;
    let fg00 = d00 > 0.0 && d00 < opaqueDistM;
    let fg10 = d10 > 0.0 && d10 < opaqueDistM;
    let fg01 = d01 > 0.0 && d01 < opaqueDistM;
    let fg11 = d11 > 0.0 && d11 < opaqueDistM;
    if (!(fg00 || fg10 || fg01 || fg11)) {
      suppressAll = true;
    } else {
      cw00 = select(1e-5, bw00, fg00);
      cw10 = select(1e-5, bw10, fg10);
      cw01 = select(1e-5, bw01, fg01);
      cw11 = select(1e-5, bw11, fg11);
    }
  }
  let cwSum = max(1e-7, cw00 + cw10 + cw01 + cw11);
  let bilinColor = (c00 * cw00 + c10 * cw10 + c01 * cw01 + c11 * cw11) / cwSum;
  var color = select(bilinColor, vec4f(0.0), suppressAll);
  if (allComplete && !lowClippedByGround && !suppressAll && !hasPinholeOrCrumb) {
    let loC = min(min(c00, c10), min(c01, c11));
    let hiC = max(max(c00, c10), max(c01, c11));
    let diffC = hiC.rgb - loC.rgb;
    if (hiC.a > 0.0001 && ((hiC.a - loC.a) >= 0.0015 || dot(diffC, diffC) >= 0.0003 * (dot(hiC.rgb, hiC.rgb) + 1e-5))) {
      let wx = chMitchellWeights(f.x);
      let wy = chMitchellWeights(f.y);
      var acc = (c00 * wx.y + c10 * wx.z) * wy.y + (c01 * wx.y + c11 * wx.z) * wy.z;
      acc += chLoadLowCompleteOrFallback(base + vec2i(0, -1), bilinColor, lowHi) * (wx.y * wy.x);
      acc += chLoadLowCompleteOrFallback(base + vec2i(1, -1), bilinColor, lowHi) * (wx.z * wy.x);
      acc += chLoadLowCompleteOrFallback(base + vec2i(-1, 0), bilinColor, lowHi) * (wx.x * wy.y);
      acc += chLoadLowCompleteOrFallback(base + vec2i(2, 0), bilinColor, lowHi) * (wx.w * wy.y);
      acc += chLoadLowCompleteOrFallback(base + vec2i(-1, 1), bilinColor, lowHi) * (wx.x * wy.z);
      acc += chLoadLowCompleteOrFallback(base + vec2i(2, 1), bilinColor, lowHi) * (wx.w * wy.z);
      acc += chLoadLowCompleteOrFallback(base + vec2i(0, 2), bilinColor, lowHi) * (wx.y * wy.w);
      acc += chLoadLowCompleteOrFallback(base + vec2i(1, 2), bilinColor, lowHi) * (wx.z * wy.w);
      let w12 = max(1e-5, 1.0 - (wx.x + wx.w) * (wy.x + wy.w));
      let cubicC = acc / w12;
      // Clamp-bounded subpixel-centered edge contrast recovery sharpens 1056x594 -> 2560x1440 cumulus rims with zero texel-grid step or ringing.
      let sharpC = cubicC + (cubicC - bilinColor) * 0.14;
      color = clamp(sharpC, max(vec4f(0.0), loC), vec4f(hiC.rgb, min(1.0, hiC.a)));
    }
  }

  var dist = -1.0;
  if (color.a > 0.0001 || any(color.rgb > vec3f(1e-6))) {
    if (!distLoaded) {
      d00 = textureLoad(chLowDistTex, q00, 0).r;
      d10 = textureLoad(chLowDistTex, q10, 0).r;
      d01 = textureLoad(chLowDistTex, q01, 0).r;
      d11 = textureLoad(chLowDistTex, q11, 0).r;
    }
    let dw00 = select(0.0, cw00 * c00.a, d00 > 0.0 && c00.a > 0.0005);
    let dw10 = select(0.0, cw10 * c10.a, d10 > 0.0 && c10.a > 0.0005);
    let dw01 = select(0.0, cw01 * c01.a, d01 > 0.0 && c01.a > 0.0005);
    let dw11 = select(0.0, cw11 * c11.a, d11 > 0.0 && c11.a > 0.0005);
    let dwSum = dw00 + dw10 + dw01 + dw11;
    if (dwSum > 1e-6) {
      dist = (d00 * dw00 + d10 * dw10 + d01 * dw01 + d11 * dw11) / dwSum;
    }
  }

  let avgCut = (m00.g * bw00 + m10.g * bw10 + m01.g * bw01 + m11.g * bw11);
  let anyComplete = ok00 || ok10 || ok01 || ok11;
  let compInfo = vec4f(select(0.0, 1.0, anyComplete), select(avgCut, 0.0, anyComplete), 0.0, 1.0);
  return ChLowSample(color, dist, compInfo, minAlpha, allComplete, anyComplete);
}

// Physical cloud-mediated solar disc diffusion & ice-crystal corona:
// Eliminates the razor-sharp 10^8 cd/m^2 sticker disc punching through translucent cirrus/altocumulus
// via exact sky-compensated disc closure + optical-depth-governed forward glare, while leaving clear
// sky (a0 <= 0.04) and terrain-occluded pixels completely untouched.
fn chDiffuseSolarDisc(
  composed: vec4f,
  dir: vec3f,
  uv: vec2f,
  invStorageScale: f32,
  unoccludedSky: bool
) -> vec4f {
  if (!unoccludedSky || lc.sunDirLux.w <= 0.0 || composed.a <= 0.032) {
    return composed;
  }
  let sunDir = lc.sunDirLux.xyz;
  let delta = dir - sunDir;
  let chordSq = dot(delta, delta);
  // Early-out outside ~5.6 deg solar corona cone (>99.5% of screen pixels take 3 ALU ops).
  if (chordSq >= 0.0096) {
    return composed;
  }

  let a0 = clamp(composed.a, 0.0, 1.0);
  let tau = -log(max(1e-4, 1.0 - min(a0, 0.9999)));
  let angleRad = sqrt(max(0.0, chordSq));

  // Physical optical-depth disc closure: translucent thin mist/cirrus (`a0 < 0.22`, `tau < 0.25`) transmits
  // the solar disc continuously via `1 - a0` (preventing horizontal flat-top guillotine cuts across the sun
  // in `13_incloud`), while optically thicker clouds (`0.22..0.68`) smoothly diffuse the disc into corona glare.
  let discBlock = smoothstep(0.22, 0.68, a0);
  var outRgb = composed.rgb;
  var outA = a0;

  let sunMu = dot(lc.localUp.xyz, sunDir);
  let camAltKm = max(0.0, lc.camForward.w * 0.001);
  let sunT = lcSampleTransmittance(camAltKm, sunMu);
  let beam = sunT * lc.sunColor.rgb * lc.sunDirLux.w;

  let shellPitch = chShellPitch();
  let rCore = 0.0090 + 3.2 * shellPitch;
  let rOuter = rCore + 0.015 + 2.5 * shellPitch;
  let stormMute = 1.0 - smoothstep(0.05, 0.35, lc.cloudWeather.y);
  // Close `outA` all the way to 1.0 across the solar disc even when `a0 in [0.985, 0.9999]` (prevents 1%
  // residual transmittance of the 10^8 cd/m^2 sun disc from punching a 23-px `(1312, 482)` bright fleck in `04_cloud_top`!).
  if (discBlock > 0.001 && angleRad < rOuter && a0 < 0.99995) {
    let discMask = 1.0 - smoothstep(rCore, rOuter, angleRad);
    let aNew = mix(a0, 1.0, discMask * discBlock);
    let dA = max(0.0, aNew - a0);
    if (dA > 1e-5) {
      let atmRay = atm_pixelRay(clamp(uv, vec2f(0.0), vec2f(1.0)));
      let skyL = max(vec3f(0.0), atm_skySample(atm_skyUv(atmRay, uv)).rgb * 65536.0);
      let lowSunAur = 1.0 - 0.72 * smoothstep(0.08, 0.55, sunMu);
      let aurW = (0.054 * exp(-chordSq / 0.00022) + 0.018 * exp(-chordSq / 0.00095)) * lowSunAur * exp(-0.92 * tau) * stormMute;
      let skyPlusAur = skyL + beam * aurW;
      let skyStored = chApplyFroxel(vec4f(skyPlusAur * invStorageScale, 1.0), 1e7, uv).rgb;
      outRgb += skyStored * dA;
      outA = aNew;
    }
  }

  // Strictly monotone soft through-cloud solar glare replacing the extinguished hard sticker disc.
  // Smoothly tapered to zero BEFORE the 0.0096 cone boundary and suppressed inside opaque rainstorms
  // so in-cloud storm cameras never see a ~500 px hard-edged bright white circle.
  let coneEdge = 1.0 - smoothstep(0.0042, 0.0094, chordSq);
  let inCloudOpaqueMute = 1.0 - smoothstep(0.75, 0.95, a0) * select(0.0, 1.0, lc.camForward.w >= lc.cloudGeom.x - 100.0 && lc.camForward.w <= lc.cloudGeom.x + lc.cloudGeom.y + 100.0);
  if (discBlock > 0.001 && tau < 5.0 && coneEdge > 0.001) {
    let spread = mix(0.012, 0.026, smoothstep(0.10, 2.4, tau));
    let wide = spread * 2.15;
    let coreLobe = exp(-chordSq / (spread * spread));
    let haloLobe = exp(-chordSq / (wide * wide));
    let cloudFwdT = exp(-0.95 * tau) * stormMute * inCloudOpaqueMute;
    let aerialCalm = mix(1.0, 0.72, smoothstep(1.6, 2.6, camAltKm));
    let coreGain = (0.22 * coreLobe + 0.020 * haloLobe) * aerialCalm * cloudFwdT * discBlock * coneEdge;
    outRgb += max(vec3f(0.0), beam * (coreGain * invStorageScale));
    // Preserve continuous C1 optical-depth band modulation across dense backlit cirrus/altocumulus sheets
    // in front of the low-sun aureole (`04_cloud_top` `[1120..1375, 396..587]`) while fading to 1.0 right across
    // the tight solar disc (`rOuter`) so `(1312, 483)` disc closure stays 100% seamless.
    let outsideDisc = smoothstep(rOuter, rOuter + 0.018, angleRad);
    let aureoleBandRelief = mix(1.0, mix(1.05, 0.72, smoothstep(0.24, 1.45, tau)), coneEdge * outsideDisc * smoothstep(0.18, 0.55, a0) * stormMute);
    outRgb *= aureoleBandRelief;
  }

  return vec4f(outRgb, clamp(outA, 0.0, 1.0));
}

@compute @workgroup_size(8, 8)
fn cloudHighShellsMain(@builtin(global_invocation_id) gid: vec3u) {
  let shellSize = vec2u(u32(ch.shellViewport.x + 0.5), u32(ch.shellViewport.y + 0.5));
  if (gid.x >= shellSize.x || gid.y >= shellSize.y) {
    return;
  }
  let px = vec2i(gid.xy);
  let lowSize = lc.viewport.xy;
  let sameDims = abs(ch.shellViewport.x - lowSize.x) < 0.5 && abs(ch.shellViewport.y - lowSize.y) < 0.5;
  let posXy = vec2f(px) + vec2f(0.5);
  let uv = posXy * ch.shellViewport.zw;

  // Conservative Reverse-Z scene depth check across this shell pixel's output footprint FIRST so
  // `chSampleLowCloud` knows whether opaque geometry actually clips the low-cloud deck (e.g. mountain
  // crests) vs sits strictly behind an aerial cloud sea (e.g. Earth's ocean below horizon).
  let outSize = lcScene.fieldFarOrigin.zw;
  let shellMatchesOut = abs(ch.shellViewport.x - outSize.x) < 0.5 && abs(ch.shellViewport.y - outSize.y) < 0.5;
  var hitsGround = false;
  var opaqueDistM = 2000000.0;
  var minSurfDistM = 2000000.0;
  var cellTouchesGeometry = false;
  if (shellMatchesOut) {
    let rd = textureLoad(sceneDepth, px, 0);
    if (rd > 0.0) {
      cellTouchesGeometry = true;
      let dSurf = chSurfaceDistFromRaw(posXy, rd, outSize);
      if (dSurf < 1e29) {
        hitsGround = true;
        opaqueDistM = dSurf;
        minSurfDistM = dSurf;
      }
    }
  } else {
    let outSizeI = vec2i(outSize);
    let scale = outSize * ch.shellViewport.zw;
    let ox0 = clamp(i32(floor(f32(px.x) * scale.x)), 0, outSizeI.x - 1);
    let oy0 = clamp(i32(floor(f32(px.y) * scale.y)), 0, outSizeI.y - 1);
    let ox1 = clamp(i32(ceil(f32(px.x + 1) * scale.x)) - 1, ox0, outSizeI.x - 1);
    let oy1 = clamp(i32(ceil(f32(px.y + 1) * scale.y)) - 1, oy0, outSizeI.y - 1);
    let d00 = textureLoad(sceneDepth, vec2i(ox0, oy0), 0);
    let d10 = textureLoad(sceneDepth, vec2i(ox1, oy0), 0);
    let d01 = textureLoad(sceneDepth, vec2i(ox0, oy1), 0);
    let d11 = textureLoad(sceneDepth, vec2i(ox1, oy1), 0);
    let minRaw = min(min(d00, d10), min(d01, d11));
    let maxRaw = max(max(d00, d10), max(d01, d11));
    let cPos = vec2f(f32(ox0 + ox1) * 0.5 + 0.5, f32(oy0 + oy1) * 0.5 + 0.5);
    cellTouchesGeometry = maxRaw > 0.0;
    if (maxRaw > 0.0) {
      let dNear = chSurfaceDistFromRaw(cPos, maxRaw, outSize);
      if (dNear < 1e29) {
        minSurfDistM = dNear;
      }
    }
    if (minRaw > 0.0) {
      let dSurf = chSurfaceDistFromRaw(cPos, minRaw, outSize);
      if (dSurf < 1e29) {
        hitsGround = true;
        opaqueDistM = dSurf;
      }
    }
  }

  let dir = chShellRayDir(uv);
  let softFadeM = max(1.0, lcScene.extra.x);
  let lowEnabled = ch.shellFlags.z > 0.5;
  let lowRay = lcViewRay(dir);
  // Bare 0 m WGS84 ocean/planet surface (`lowRay.ground > 0` or horizon tangent `lc.rayInfo.y`) lies strictly
  // below/behind all near-side cloud layers (`>= 700 m`) and is already analytically clipped by `lcViewRay` /
  // `chIntersectBand` — never let tessellated ocean depth mark aerial cloud pixels `!cellComplete` (`31_sunny`!)
  // or toggle 16-phase Halton depth flags along the sea horizon.
  let isPlanetLimbNear =
    (lowRay.ground > 0.0 && minSurfDistM >= lowRay.ground * 0.97 - 160.0) ||
    (lc.rayInfo.y > 15000.0 && minSurfDistM >= lc.rayInfo.y * 0.88);
  let isPlanetLimbAll =
    (lowRay.ground > 0.0 && opaqueDistM >= lowRay.ground * 0.97 - 160.0) ||
    (lc.rayInfo.y > 15000.0 && opaqueDistM >= lc.rayInfo.y * 0.88);
  let effTouchesGeometry = cellTouchesGeometry && !isPlanetLimbNear;
  let effHitsGround = hitsGround && !isPlanetLimbAll;
  let lowMaxExitM = select(0.0, max(lowRay.s0.y, lowRay.s1.y), lowEnabled);
  let lowClippedByGround = effHitsGround && lowMaxExitM > 0.0 && opaqueDistM < lowMaxExitM + softFadeM * 2.0;

  var lowSamp = ChLowSample(vec4f(0.0), -1.0, vec4f(1.0, 0.0, 0.0, 1.0), 0.0, true, true);
  if (lowEnabled) {
    lowSamp = chSampleLowCloud(uv, lowSize, sameDims, px, lowClippedByGround, opaqueDistM);
  }
  let lowCol = chSanitizeCloud(lowSamp.color);
  let camH = lc.camForward.w;
  // Require ALL 4 low-cloud taps to be opaque before early-outing so 720p pixels straddling a 432p cloud edge
  // never prematurely skip mid/high clouds!
  let lowFullyOpaque = lowEnabled && lowSamp.minAlpha >= 0.996;

  // Determine whether geometry in this cell actually clips any cloud layer (low or mid/high) vs lies
  // strictly behind the cloud deck (e.g. ocean/terrain beneath aerial clouds at 5500m/7200m!).
  // Guard behind `effTouchesGeometry || effHitsGround` to skip 2x sphere-root solves on pure sky/ocean.
  var maxCloudExitM = lowMaxExitM;
  if (ch.shellFlags.x > 0.5 && (effTouchesGeometry || effHitsGround)) {
    let highBot = lcSphereRoots(dir, ch.shellBounds.x);
    let highOuter = lcSphereRoots(dir, ch.shellBounds.y);
    var highExitM = 0.0;
    if (camH < ch.shellBounds.x) {
      if (highBot.y > 0.0 && highOuter.y > highBot.y && !(lowRay.ground > 0.0 && lowRay.ground <= highBot.y)) {
        highExitM = select(highOuter.y, min(highOuter.y, lowRay.ground), lowRay.ground > 0.0);
      }
    } else if (camH <= ch.shellBounds.y) {
      // Looking downward from inside [hBot, hTop]: ray exits the shell floor at `highBot.x` and only re-enters
      // on the far side of the chord (`highBot.y`) if the solid Earth does not block it first!
      if (highBot.x > 0.0) {
        if (lowRay.ground > 0.0 && lowRay.ground <= highBot.y) {
          highExitM = min(highBot.x, lowRay.ground);
        } else {
          highExitM = select(highOuter.y, min(highOuter.y, lowRay.ground), lowRay.ground > 0.0);
        }
      } else if (highOuter.y > 0.0) {
        highExitM = select(highOuter.y, min(highOuter.y, lowRay.ground), lowRay.ground > 0.0);
      }
    } else if (highOuter.x > 0.0 && !(lowRay.ground > 0.0 && lowRay.ground <= highOuter.x)) {
      if (highBot.x > 0.0 && lowRay.ground > 0.0 && lowRay.ground <= highBot.y) {
        highExitM = min(highBot.x, lowRay.ground);
      } else {
        highExitM = select(highOuter.y, min(highOuter.y, lowRay.ground), lowRay.ground > 0.0);
      }
    }
    maxCloudExitM = max(maxCloudExitM, highExitM);
  }
  let cellClipsClouds = effTouchesGeometry && maxCloudExitM > 0.0 && minSurfDistM < maxCloudExitM + softFadeM * 2.0;
  let groundClipsClouds = effHitsGround && maxCloudExitM > 0.0 && opaqueDistM < maxCloudExitM + softFadeM * 2.0;
  // When `!cellClipsClouds` (this 720p cell touches zero cloud-clipping geometry) and `chSampleLowCloud`
  // had at least one complete sky tap (`anyComplete`, already filtering out `!ok` taps via `cw=1e-5`),
  // this cell IS a complete unclipped sky sample — preventing an artificial +3.3px incomplete dead zone
  // outside diagonal mountain crests during camera pans (`mf4_storm_ridge27_pan`).
  let cellComplete = (!lowEnabled || lowSamp.anyComplete) && !cellClipsClouds;
  // Never propagate a clipped cut-distance onto a cell that straddled sky (`cellClipsClouds && !groundClipsClouds`)
  // and therefore rendered unclipped bright sky clouds; otherwise Partial bilateral upsampling contaminates
  // mountain crests with 8-10 px bright stair-step halos.
  let cellCut = select(select(lowSamp.compInfo.g, 0.0, cellClipsClouds), chEncodeCutDist(opaqueDistM), groundClipsClouds);
  let outMeta = select(vec4f(0.0, cellCut, 0.0, 1.0), vec4f(1.0, 0.0, 0.0, 1.0), cellComplete);

  let invStorageScale = 1.0 / max(1e-6, lc.mieExtinction.w);

  // Immediate fast path when mid/high inactive or completely occluded behind opaque low clouds below mid shell.
  if (ch.shellFlags.x < 0.5 || (lowFullyOpaque && camH < ch.shellBounds.x)) {
    let fastCol = chSanitizeCloud(chDiffuseSolarDisc(
      chApplyFroxel(lowCol, lowSamp.dist, uv),
      dir,
      uv,
      invStorageScale,
      cellComplete
    ));
    let fastSignal = select(0.0, 1.0, fastCol.a > 0.0005 || any(fastCol.rgb > vec3f(1e-5)));
    textureStore(chComposedOut, px, fastCol);
    textureStore(chComposedCompleteOut, px, vec4f(outMeta.rg, fastSignal, outMeta.a));
    return;
  }

  // Fast skip for foreground ground/ocean/mountain pixels strictly in front of all mid/high shells.
  // Reuse `lowRay.ground` (`lcSphereRoots(dir, 0.0).x`, where `x > 0 => y >= x > 0` for `camH >= 0`).
  let hitsEarth = lowRay.ground > 0.0;
  let effectiveGroundT = select(opaqueDistM, min(opaqueDistM, lowRay.ground), hitsEarth);
  let effectiveHitsGround = hitsGround || hitsEarth;
  if (effectiveHitsGround && camH < ch.shellBounds.x) {
    let minShellRoot = lcSphereRoots(dir, ch.shellBounds.x);
    if (minShellRoot.y <= 0.0 || effectiveGroundT <= minShellRoot.y) {
      let gndCol = chSanitizeCloud(chApplyFroxel(lowCol, lowSamp.dist, uv));
      let gndSignal = select(0.0, 1.0, gndCol.a > 0.0005 || any(gndCol.rgb > vec3f(1e-5)));
      textureStore(chComposedOut, px, gndCol);
      textureStore(chComposedCompleteOut, px, vec4f(outMeta.rg, gndSignal, outMeta.a));
      return;
    }
  }

  let shaderTier = u32(ch.shellFlags.w + 0.5);
  let isLowTier = shaderTier >= 3u;
  let isUltraOrRef = shaderTier <= 1u;

  let lowHasSignal = lowEnabled && (lowCol.a > 0.0001 || any(lowCol.rgb > vec3f(1e-6)));
  let lowDist = select(-1.0, lowSamp.dist, lowHasSignal);
  let hasLowDepth = lowHasSignal && lowDist >= 0.0;
  gFgLowDist = lowDist;
  gFgLowScatter = select(0.0, smoothstep(0.45, 0.88, lowCol.a), hasLowDepth);

  let emptyHit = ChShellHit(vec3f(0.0), 0.0, -1.0);
  var hits = array<ChShellHit, 4>(emptyHit, emptyHit, emptyHit, emptyHit);
  var hitCount = 0u;
  for (var sh = 0u; sh < CH_SHELL_COUNT; sh++) {
    let pair = chEvalShell(
      ch.shells[sh], uv, dir, effectiveHitsGround, effectiveGroundT,
      lowFullyOpaque, isLowTier, isUltraOrRef
    );
    if (pair.h0.dist >= 0.0 && pair.h0.alpha > 0.000005) {
      hits[hitCount] = pair.h0;
      hitCount += 1u;
    }
    if (pair.h1.dist >= 0.0 && pair.h1.alpha > 0.000005) {
      hits[hitCount] = pair.h1;
      hitCount += 1u;
    }
    // Front-to-back opacity early-out: when below CM/CH and combined foreground transmittance is < 1 LSB, skip CH.
    if (sh == 0u && camH < ch.shellBounds.x) {
      let fgTrans = (1.0 - select(0.0, lowSamp.minAlpha, lowEnabled)) * (1.0 - pair.h0.alpha);
      if (fgTrans < 0.0045) {
        break;
      }
    }
  }
  gFgBandScatter = 0.0;

  // Sort active shell hits back-to-front (largest distance first; 0-1 compares in >95% of pixels).
  if (hitCount == 2u) {
    if (hits[1].dist > hits[0].dist) {
      let tmp = hits[0];
      hits[0] = hits[1];
      hits[1] = tmp;
    }
  } else if (hitCount > 2u) {
    for (var i = 0u; i + 1u < hitCount; i++) {
      for (var j = i + 1u; j < hitCount; j++) {
        if (hits[j].dist > hits[i].dist) {
          let tmp = hits[i];
          hits[i] = hits[j];
          hits[j] = tmp;
        }
      }
    }
  }

  let lowFrox = select(lowCol, chApplyFroxel(lowCol, lowDist, uv), lowHasSignal);

  var composed = vec4f(0.0);
  var lowDone = !lowHasSignal;
  // Smoothly taper distant background shell hits across the 0.22-deg Earth-horizon tangent margin so
  // `hitsEarth` flipping true at `y = 1017` inside translucent foreground clouds (`13b_dusk`) never draws a 1-px line!
  let rObsLimb = lc.planet.x + max(0.0, camH);
  let horizMuLimb = -sqrt(max(0.0, max(0.0, camH) * (2.0 * lc.planet.x + max(0.0, camH)))) / rObsLimb;
  let earthLimbFade = select(1.0, smoothstep(-0.0004, 0.0038, dot(dir, lc.localUp.xyz) - horizMuLimb), camH < ch.shellBounds.x);
  for (var k = 0u; k < hitCount; k++) {
    var h = hits[k];
    if (earthLimbFade < 1.0 && h.dist > 45000.0) {
      let fLimb = mix(1.0, earthLimbFade, smoothstep(45000.0, 85000.0, h.dist));
      h.rad *= fLimb;
      h.alpha *= fLimb;
    }
    if (!lowDone && hasLowDepth && h.dist < lowDist) {
      composed = chBlendPremulOver(lowFrox, composed);
      lowDone = true;
    }
    var hStored = chApplyFroxel(
      vec4f(max(vec3f(0.0), h.rad) * invStorageScale, clamp(h.alpha, 0.0, 1.0)),
      h.dist,
      uv
    );
    if (!lowDone && hasLowDepth && h.dist > lowDist && lowCol.a > 0.42) {
      let fgVeil = smoothstep(0.42, 0.86, lowCol.a);
      let hSoftRgb = mix(hStored.rgb, vec3f(mzLuma(hStored.rgb)) * vec3f(0.95, 0.95, 1.01), 0.18 * fgVeil);
      hStored = vec4f(hSoftRgb, hStored.a);
    }
    composed = chBlendPremulOver(hStored, composed);
  }
  if (!lowDone) {
    composed = chBlendPremulOver(lowFrox, composed);
  }

  composed = chDiffuseSolarDisc(composed, dir, uv, invStorageScale, !effectiveHitsGround);
  let sanComposed = chSanitizeCloud(composed);
  let hasSignal = select(0.0, 1.0, sanComposed.a > 0.0005 || any(sanComposed.rgb > vec3f(1e-5)));

  textureStore(chComposedOut, px, sanComposed);
  textureStore(chComposedCompleteOut, px, vec4f(outMeta.rg, hasSignal, outMeta.a));
}
