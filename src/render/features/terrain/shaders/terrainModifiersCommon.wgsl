// Shared GPU terrain modification, vertical exaggeration, narrow-band analytic clipping,
// and pure bathymetric underwater shading kernel.
// Consumed identically by Route C (heightfield subdivision), Route B (native TIN),
// classic GlobeSurface / ImagerySurfaceDraw, and Layer A BareTerrainHeightfield.
// Zero storage buffers required in render/cull stages (pure uniform + texture_2d_array).

const TM_MAX_PAGES: u32 = 8u;
const TM_MAX_CLIP_REGIONS: u32 = 64u;
const TM_MAX_CLIP_VERT_PAIRS: u32 = 1024u;
const TM_TWO_PI: f32 = 6.283185307179586;
const TM_INV_TWO_PI: f32 = 0.15915494309189535;
const TM_CLIP_NARROW_BAND_TEXELS: f32 = 1.75;

struct TerrainModPageDesc {
  // (westHigh, westLow, southHigh, southLow) in radians.
  originHL: vec4<f32>,
  // (spanLon, spanLat, invSpanLon, invSpanLat) in radians / 1/rad.
  spanInfo: vec4<f32>,
  // (maxDownwardDelta, maxUpwardDelta, resolutionF32, boundsResolutionF32).
  deltaRes: vec4<f32>,
  // Optional RGBA fill tint blended on edited surfaces (alpha 0 preserves satellite imagery).
  fillColor: vec4<f32>,
  // (hasHeightEdit, hasClip, pageIndex, boundsMipCount).
  flags: vec4<u32>,
}

struct TerrainClipRegionDesc {
  // (centerLonHigh, centerLonLow, centerLatHigh, centerLatLow) in radians.
  originHL: vec4<f32>,
  // (halfSpanLonRad, halfSpanLatRad, metersPerRadLon, metersPerRadLat).
  scaleBounds: vec4<f32>,
  // (vertStart, vertCount, pad0, pad1).
  vertSpan: vec4<u32>,
}

struct TerrainModifierUniforms {
  // (verticalExaggeration, relativeHeight, seaLevelRaw, seaLevelEffective).
  exagSea: vec4<f32>,
  // (pageCount, clipRegionCount, inverseClipFlag, underwaterFlags).
  // underwaterFlags: bit0=enabled, bit1=bathymetricRamp, bit2=fogEnabled, bit3=cameraUnderwater.
  counts: vec4<u32>,
  // (shallowR, shallowG, shallowB, maxDepth).
  uwShallowMax: vec4<f32>,
  // (deepR, deepG, deepB, contourInterval).
  uwDeepContour: vec4<f32>,
  // (absorbR, absorbG, absorbB, fogDensity).
  uwAbsorbFog: vec4<f32>,
  // (fogR, fogG, fogB, cameraAltEffective).
  uwFogCam: vec4<f32>,
  // (globalMaxDownDelta, globalMaxUpDelta, globalMinEffH, globalMaxEffH).
  globalBounds: vec4<f32>,
  pages: array<TerrainModPageDesc, 8>,
  clipRegions: array<TerrainClipRegionDesc, 64>,
  clipVerts: array<vec4<f32>, 1024>,
}

struct TerrainModEval {
  modifiedHeight: f32,
  effectiveHeight: f32,
  heightWeight: f32,
  clipped: u32,
  fillColor: vec4<f32>,
}

fn tmWrapDeltaLon(dLon: f32) -> f32 {
  return dLon - round(dLon * TM_INV_TWO_PI) * TM_TWO_PI;
}

// High/Low precision difference: (tileWest + u * tileSpanLon) - refLon, wrapped to [-PI, PI].
fn tmDeltaLonHL(
  tileWestHigh: f32,
  tileWestLow: f32,
  tileSpanLon: f32,
  tileU: f32,
  refLonHigh: f32,
  refLonLow: f32
) -> f32 {
  let d = (tileWestHigh - refLonHigh) + (tileWestLow - refLonLow) + tileU * tileSpanLon;
  return tmWrapDeltaLon(d);
}

fn tmDeltaLatHL(
  tileSouthHigh: f32,
  tileSouthLow: f32,
  tileSpanLat: f32,
  tileV: f32,
  refLatHigh: f32,
  refLatLow: f32
) -> f32 {
  return (tileSouthHigh - refLatHigh) + (tileSouthLow - refLatLow) + tileV * tileSpanLat;
}

fn tmApplyExaggeration(rawH: f32, tm: ptr<uniform, TerrainModifierUniforms>) -> f32 {
  let exag = (*tm).exagSea.x;
  let relH = (*tm).exagSea.y;
  return relH + (rawH - relH) * exag;
}

// Closed-form normal transformation under vertical exaggeration along unit geodetic up U:
// N' = normalize(N0 * E + U * dot(N0, U) * (1 - E)).
fn tmExaggerateNormal(normalWC: vec3<f32>, upWC: vec3<f32>, exag: f32) -> vec3<f32> {
  if (abs(exag - 1.0) < 1.0e-5) {
    return normalWC;
  }
  let nu = dot(normalWC, upWC);
  let scaled = normalWC * exag + upWC * (nu * (1.0 - exag));
  let lenSq = dot(scaled, scaled);
  if (lenSq > 1.0e-12) {
    return scaled * inverseSqrt(lenSq);
  }
  return upWC;
}

fn tmReadClipVertex(tm: ptr<uniform, TerrainModifierUniforms>, idx: u32) -> vec2<f32> {
  let pairVal = (*tm).clipVerts[idx >> 1u];
  if ((idx & 1u) == 0u) {
    return pairVal.xy;
  }
  return pairVal.zw;
}

// Exact analytic 2D point-in-polygon test in a clip region's local metric tangent plane.
fn tmPointInClipRegion(
  tm: ptr<uniform, TerrainModifierUniforms>,
  regionIdx: u32,
  tileWestHigh: f32,
  tileWestLow: f32,
  tileSouthHigh: f32,
  tileSouthLow: f32,
  tileSpanLon: f32,
  tileSpanLat: f32,
  tileU: f32,
  tileV: f32
) -> bool {
  let reg = (*tm).clipRegions[regionIdx];
  let dLon = tmDeltaLonHL(tileWestHigh, tileWestLow, tileSpanLon, tileU, reg.originHL.x, reg.originHL.y);
  let dLat = tmDeltaLatHL(tileSouthHigh, tileSouthLow, tileSpanLat, tileV, reg.originHL.z, reg.originHL.w);
  if (abs(dLon) > reg.scaleBounds.x + 1.0e-7 || abs(dLat) > reg.scaleBounds.y + 1.0e-7) {
    return false;
  }
  let px = dLon * reg.scaleBounds.z;
  let py = dLat * reg.scaleBounds.w;
  let vStart = reg.vertSpan.x;
  let vCount = reg.vertSpan.y;
  if (vCount < 3u) {
    return false;
  }
  var inside = false;
  var prev = tmReadClipVertex(tm, vStart + vCount - 1u);
  for (var i: u32 = 0u; i < vCount; i = i + 1u) {
    let curr = tmReadClipVertex(tm, vStart + i);
    let cond = (curr.y > py) != (prev.y > py);
    if (cond) {
      let xHit = curr.x + ((py - curr.y) * (prev.x - curr.x)) / (prev.y - curr.y);
      if (px < xHit) {
        inside = !inside;
      }
    }
    prev = curr;
  }
  return inside;
}

// Manual mip-0 bilinear operator sampling on rgba32float (unfilterable-float Core compliant),
// using cutWeight-weighted interpolation for cutMaxH so untouched +1e9 sentinels never bleed into slopes.
fn tmSampleOperatorPage(
  opTex: texture_2d_array<f32>,
  ctrlTex: texture_2d_array<f32>,
  pageIdx: i32,
  resF: f32,
  uv: vec2<f32>,
  outCtrl: ptr<function, vec4<f32>>
) -> vec4<f32> {
  let maxCoord = i32(resF) - 1;
  let fx = clamp(uv.x, 0.0, 1.0) * (resF - 1.0);
  let fy = clamp(1.0 - uv.y, 0.0, 1.0) * (resF - 1.0);
  let x0 = clamp(i32(floor(fx)), 0, maxCoord);
  let y0 = clamp(i32(floor(fy)), 0, maxCoord);
  let x1 = min(maxCoord, x0 + 1);
  let y1 = min(maxCoord, y0 + 1);
  let tx = fx - f32(x0);
  let ty = fy - f32(y0);

  let b00 = (1.0 - tx) * (1.0 - ty);
  let b10 = tx * (1.0 - ty);
  let b01 = (1.0 - tx) * ty;
  let b11 = tx * ty;

  let o00 = textureLoad(opTex, vec2<i32>(x0, y0), pageIdx, 0);
  let o10 = textureLoad(opTex, vec2<i32>(x1, y0), pageIdx, 0);
  let o01 = textureLoad(opTex, vec2<i32>(x0, y1), pageIdx, 0);
  let o11 = textureLoad(opTex, vec2<i32>(x1, y1), pageIdx, 0);

  let c00 = textureLoad(ctrlTex, vec2<i32>(x0, y0), pageIdx, 0);
  let c10 = textureLoad(ctrlTex, vec2<i32>(x1, y0), pageIdx, 0);
  let c01 = textureLoad(ctrlTex, vec2<i32>(x0, y1), pageIdx, 0);
  let c11 = textureLoad(ctrlTex, vec2<i32>(x1, y1), pageIdx, 0);
  *outCtrl = c00 * b00 + c10 * b10 + c01 * b01 + c11 * b11;

  let scaleA = o00.x * b00 + o10.x * b10 + o01.x * b01 + o11.x * b11;
  let biasB = o00.y * b00 + o10.y * b10 + o01.y * b01 + o11.y * b11;
  let cw00 = o00.w * b00;
  let cw10 = o10.w * b10;
  let cw01 = o01.w * b01;
  let cw11 = o11.w * b11;
  let cwSum = cw00 + cw10 + cw01 + cw11;
  var cutMaxH = 1.0e9;
  if (cwSum > 1.0e-5) {
    cutMaxH = (o00.z * cw00 + o10.z * cw10 + o01.z * cw01 + o11.z * cw11) / cwSum;
  }
  return vec4<f32>(scaleA, biasB, cutMaxH, clamp(cwSum, 0.0, 1.0));
}

// Unified height-modification + narrow-band analytic clip evaluation (isomorphic with CPU).
// `checkClip` can be false in vertex shaders (only height displacement needed) and true in fragment / Layer A blit.
fn tmEvaluateModifiers(
  tm: ptr<uniform, TerrainModifierUniforms>,
  opTex: texture_2d_array<f32>,
  ctrlTex: texture_2d_array<f32>,
  tileWestHigh: f32,
  tileWestLow: f32,
  tileSouthHigh: f32,
  tileSouthLow: f32,
  tileSpanLon: f32,
  tileSpanLat: f32,
  tileU: f32,
  tileV: f32,
  rawH: f32,
  checkClip: bool
) -> TerrainModEval {
  var h = rawH;
  var maxWeight = 0.0;
  var fillAccum = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  var insideClipKnown = false;
  var needAnalyticClip = false;

  let pageCount = min((*tm).counts.x, TM_MAX_PAGES);
  for (var p: u32 = 0u; p < pageCount; p = p + 1u) {
    let pg = (*tm).pages[p];
    let dLon = tmDeltaLonHL(tileWestHigh, tileWestLow, tileSpanLon, tileU, pg.originHL.x, pg.originHL.y);
    let dLat = tmDeltaLatHL(tileSouthHigh, tileSouthLow, tileSpanLat, tileV, pg.originHL.z, pg.originHL.w);
    if (dLon < 0.0 || dLon > pg.spanInfo.x || dLat < 0.0 || dLat > pg.spanInfo.y) {
      continue;
    }
    let uv = vec2<f32>(dLon * pg.spanInfo.z, dLat * pg.spanInfo.w);
    var ctrl = vec4<f32>(0.0, 4.0, 0.0, 0.0);
    let op = tmSampleOperatorPage(opTex, ctrlTex, i32(p), pg.deltaRes.z, uv, &ctrl);

    if (pg.flags.x != 0u) {
      var hNext = op.x * h + op.y;
      if (op.w > 1.0e-5) {
        hNext = mix(hNext, min(hNext, op.z), op.w);
      }
      h = hNext;
      maxWeight = max(maxWeight, ctrl.x);
      let fa = clamp(ctrl.z * pg.fillColor.a, 0.0, 1.0);
      if (fa > 1.0e-4) {
        fillAccum = vec4<f32>(
          mix(fillAccum.rgb, pg.fillColor.rgb, fa),
          clamp(fillAccum.a + fa * (1.0 - fillAccum.a), 0.0, 1.0)
        );
      }
    }

    if (checkClip && pg.flags.y != 0u) {
      let clipSdfTexels = ctrl.y;
      if (clipSdfTexels < -TM_CLIP_NARROW_BAND_TEXELS) {
        insideClipKnown = true;
      } else if (clipSdfTexels <= TM_CLIP_NARROW_BAND_TEXELS) {
        needAnalyticClip = true;
      }
    }
  }

  var clipped: u32 = 0u;
  if (checkClip) {
    let clipCount = min((*tm).counts.y, TM_MAX_CLIP_REGIONS);
    if (clipCount > 0u) {
      var inAny = insideClipKnown;
      if (!inAny && needAnalyticClip) {
        for (var ci: u32 = 0u; ci < clipCount; ci = ci + 1u) {
          if (
            tmPointInClipRegion(
              tm,
              ci,
              tileWestHigh,
              tileWestLow,
              tileSouthHigh,
              tileSouthLow,
              tileSpanLon,
              tileSpanLat,
              tileU,
              tileV
            )
          ) {
            inAny = true;
            break;
          }
        }
      }
      let invClip = (*tm).counts.z != 0u;
      clipped = select(select(0u, 1u, inAny), select(1u, 0u, inAny), invClip);
    }
  }

  let effH = tmApplyExaggeration(h, tm);
  return TerrainModEval(h, effH, maxWeight, clipped, fillAccum);
}

// Conservative sub-patch/tile bounds query from the 128x128 Min/Max/AnyEdit/AllClip pyramid.
// Returns vec4f(expandedMinH, expandedMaxH, maxEditWeight, allClipStrict [0 or 1]).
fn tmQueryBoundsPyramid(
  tm: ptr<uniform, TerrainModifierUniforms>,
  boundsTex: texture_2d_array<f32>,
  tileWestHigh: f32,
  tileWestLow: f32,
  tileSouthHigh: f32,
  tileSouthLow: f32,
  tileSpanLon: f32,
  tileSpanLat: f32,
  u0: f32,
  v0: f32,
  u1: f32,
  v1: f32,
  rawMinH: f32,
  rawMaxH: f32
) -> vec4<f32> {
  var minH = rawMinH;
  var maxH = rawMaxH;
  var editWeight = 0.0;
  var allClip = 0.0;
  var overlapsAnyClipPage = false;

  let pageCount = min((*tm).counts.x, TM_MAX_PAGES);
  let subSpanLon = max(1.0e-9, (u1 - u0) * tileSpanLon);
  let subSpanLat = max(1.0e-9, (v1 - v0) * tileSpanLat);

  for (var p: u32 = 0u; p < pageCount; p = p + 1u) {
    let pg = (*tm).pages[p];
    let dLon0 = tmDeltaLonHL(tileWestHigh, tileWestLow, tileSpanLon, u0, pg.originHL.x, pg.originHL.y);
    let dLat0 = tmDeltaLatHL(tileSouthHigh, tileSouthLow, tileSpanLat, v0, pg.originHL.z, pg.originHL.w);
    let dLon1 = dLon0 + subSpanLon;
    let dLat1 = dLat0 + subSpanLat;

    if (dLon1 < 0.0 || dLon0 > pg.spanInfo.x || dLat1 < 0.0 || dLat0 > pg.spanInfo.y) {
      continue;
    }
    if (pg.flags.y != 0u) {
      overlapsAnyClipPage = true;
    }

    let pu0 = clamp(dLon0 * pg.spanInfo.z, 0.0, 1.0);
    let pu1 = clamp(dLon1 * pg.spanInfo.z, 0.0, 1.0);
    let pv0 = clamp(dLat0 * pg.spanInfo.w, 0.0, 1.0);
    let pv1 = clamp(dLat1 * pg.spanInfo.w, 0.0, 1.0);

    let bRes = max(1.0, pg.deltaRes.w);
    let maxMip = i32(max(1u, pg.flags.w) - 1u);
    let spanTex = max((pu1 - pu0) * bRes, (pv1 - pv0) * bRes);
    let mip = clamp(i32(ceil(log2(max(1.0, spanTex)))), 0, maxMip);
    let mipRes = max(1, i32(bRes) >> u32(mip));
    let mipMax = mipRes - 1;
    let mipF = f32(mipRes);

    let ix0 = clamp(i32(floor(pu0 * mipF)), 0, mipMax);
    let ix1 = clamp(i32(floor(pu1 * mipF)), 0, mipMax);
    let iy0 = clamp(i32(floor((1.0 - pv1) * mipF)), 0, mipMax);
    let iy1 = clamp(i32(floor((1.0 - pv0) * mipF)), 0, mipMax);

    let s00 = textureLoad(boundsTex, vec2<i32>(ix0, iy0), i32(p), mip);
    let s10 = textureLoad(boundsTex, vec2<i32>(ix1, iy0), i32(p), mip);
    let s01 = textureLoad(boundsTex, vec2<i32>(ix0, iy1), i32(p), mip);
    let s11 = textureLoad(boundsTex, vec2<i32>(ix1, iy1), i32(p), mip);

    let bMinH = min(min(s00.x, s10.x), min(s01.x, s11.x));
    let bMaxH = max(max(s00.y, s10.y), max(s01.y, s11.y));
    let bEdit = max(max(s00.z, s10.z), max(s01.z, s11.z));
    let bAllClip = min(min(s00.w, s10.w), min(s01.w, s11.w));

    if (pg.flags.x != 0u && bEdit > 0.0) {
      minH = min(minH - pg.deltaRes.x, bMinH);
      maxH = max(maxH + pg.deltaRes.y, bMaxH);
      editWeight = max(editWeight, bEdit);
    }
    // Strictly inside page bounds AND every covered bounds cell strictly inside clip hole.
    let fullyInsidePage = dLon0 >= 0.0 && dLon1 <= pg.spanInfo.x && dLat0 >= 0.0 && dLat1 <= pg.spanInfo.y;
    if (pg.flags.y != 0u && fullyInsidePage && bAllClip >= 0.99) {
      allClip = 1.0;
    }
  }

  let invClip = (*tm).counts.z != 0u;
  if (invClip && (*tm).counts.y > 0u) {
    // Under inverse clip, only patches completely disjoint from ALL clip pages can be safely skipped.
    allClip = select(1.0, 0.0, overlapsAnyClipPage);
  }
  return vec4<f32>(minH, maxH, editWeight, allClip);
}

// 5-stop bathymetric elevation ramp (shallow turquoise -> shelf blue -> slope indigo -> abyssal navy -> trench violet-navy).
fn tmBathymetricRampLinear(tRaw: f32) -> vec3<f32> {
  let t = clamp(tRaw, 0.0, 1.0);
  let c0 = vec3<f32>(0.075, 0.36, 0.39);
  let c1 = vec3<f32>(0.025, 0.19, 0.35);
  let c2 = vec3<f32>(0.012, 0.085, 0.24);
  let c3 = vec3<f32>(0.006, 0.032, 0.13);
  let c4 = vec3<f32>(0.004, 0.012, 0.065);
  if (t < 0.25) { return mix(c0, c1, t * 4.0); }
  if (t < 0.50) { return mix(c1, c2, (t - 0.25) * 4.0); }
  if (t < 0.75) { return mix(c2, c3, (t - 0.50) * 4.0); }
  return mix(c3, c4, (t - 0.75) * 4.0);
}

fn tmSrgbToLinear(c: vec3<f32>) -> vec3<f32> {
  return select(
    pow((max(c, vec3<f32>(0.0)) + 0.055) / 1.055, vec3<f32>(2.4)),
    c / 12.92,
    c <= vec3<f32>(0.04045)
  );
}

fn tmLinearToSrgb(c: vec3<f32>) -> vec3<f32> {
  let clamped = max(c, vec3<f32>(0.0));
  return select(
    1.055 * pow(clamped, vec3<f32>(1.0 / 2.4)) - 0.055,
    clamped * 12.92,
    clamped <= vec3<f32>(0.0031308)
  );
}

// Compute pure bathymetric seabed albedo (before physical lighting) + optional antialiased contours.
// `dhWidth` MUST be evaluated via `fwidth(hMod)` BEFORE any non-uniform `discard` (WGSL uniformity).
fn tmApplyUnderwaterAlbedo(
  tm: ptr<uniform, TerrainModifierUniforms>,
  albedoLinear: vec3<f32>,
  hMod: f32,
  dhWidth: f32
) -> vec3<f32> {
  let uwFlags = (*tm).counts.w;
  if ((uwFlags & 1u) == 0u) {
    return albedoLinear;
  }
  let waterDepth = (*tm).exagSea.z - hMod;
  if (waterDepth <= 0.0) {
    return albedoLinear;
  }
  let maxDepth = max(1.0, (*tm).uwShallowMax.w);
  let depthNorm = clamp(waterDepth / maxDepth, 0.0, 1.0);
  let shallowLin = tmSrgbToLinear((*tm).uwShallowMax.xyz);
  let deepLin = tmSrgbToLinear((*tm).uwDeepContour.xyz);
  let absorb = (*tm).uwAbsorbFog.xyz;

  var col: vec3<f32>;
  if ((uwFlags & 2u) != 0u) {
    col = tmBathymetricRampLinear(depthNorm);
  } else {
    let transmittance = exp(-depthNorm * absorb * 6.0);
    let scatterCol = mix(deepLin, shallowLin, exp(-depthNorm * 3.5));
    col = albedoLinear * transmittance + scatterCol * (vec3<f32>(1.0) - transmittance);
  }

  let interval = (*tm).uwDeepContour.w;
  if (interval > 0.0) {
    let w = max(dhWidth, interval * 0.002);
    let phase = abs(fract(waterDepth / interval + 0.5) - 0.5) * interval;
    let minorLine = 1.0 - smoothstep(w * 0.6, w * 1.6, phase);
    let majorInterval = interval * 5.0;
    let majorPhase = abs(fract(waterDepth / majorInterval + 0.5) - 0.5) * majorInterval;
    let majorLine = 1.0 - smoothstep(w * 0.9, w * 2.2, majorPhase);
    let lineWeight = max(minorLine * 0.28, majorLine * 0.58);
    let lineCol = mix(vec3<f32>(0.22, 0.62, 0.72), vec3<f32>(0.45, 0.88, 0.95), majorLine);
    col = mix(col, lineCol, lineWeight);
  }
  return col;
}

// Compute 3D camera-dive volumetric fog transmittance & additive scatter (clipped to effective water half-space).
// Returns vec4f(fogScatterRgb, fogTransmittance) in the caller's color space (`presentation` sRGB or linear HDR * scale).
fn tmComputeUnderwaterFog(
  tm: ptr<uniform, TerrainModifierUniforms>,
  hEff: f32,
  posRte: vec3<f32>,
  isPresentation: bool,
  radianceScale: f32
) -> vec4<f32> {
  let uwFlags = (*tm).counts.w;
  if ((uwFlags & 1u) == 0u || (uwFlags & 4u) == 0u || (uwFlags & 8u) == 0u) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let fogDensity = (*tm).uwAbsorbFog.w;
  if (fogDensity <= 0.0) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let seaEff = (*tm).exagSea.w;
  let camAltEff = (*tm).uwFogCam.w;
  let rayDist = length(posRte);
  var waterDist = rayDist;
  if (hEff > seaEff) {
    let denom = max(1.0e-3, hEff - camAltEff);
    let frac = clamp((seaEff - camAltEff) / denom, 0.0, 1.0);
    waterDist = rayDist * frac;
  }
  let transmittance = exp(-waterDist * fogDensity);
  let fogAlpha = 1.0 - transmittance;
  let fogColSrgb = (*tm).uwFogCam.xyz;
  let fogCol = select(tmSrgbToLinear(fogColSrgb) * radianceScale, fogColSrgb, isPresentation);
  return vec4<f32>(fogCol * fogAlpha, transmittance);
}
