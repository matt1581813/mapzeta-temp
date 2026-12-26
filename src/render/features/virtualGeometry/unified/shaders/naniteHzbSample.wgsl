// Shared Reverse-Z HZB fast sampling, sphere frustum, and UE projected edge scale helpers.
// Mip-0 fast path + 1-tap early-out + parallel 3-corner HZB read adapted from ericflo/webgpu-virtual-mesh (Apache-2.0) for Reverse-Z min-depth pyramids.

fn hzbTexelRect(rect: vec4f, level: u32) -> vec4i {
  let size = textureDimensions(pyramid, level).xyxy;
  return clamp(vec4i(floor(rect * vec4f(size))), vec4i(0), vec4i(size) - 1);
}

fn footprintOccludedFast(rect: vec4f, closest: f32) -> bool {
  if (closest >= 1.0) {
    return false;
  }
  let baseDim = vec2f(textureDimensions(pyramid, 0));
  let spanW = (clamp(rect.z, 0.0, 1.0) - clamp(rect.x, 0.0, 1.0)) * baseDim.x;
  let spanH = (clamp(rect.w, 0.0, 1.0) - clamp(rect.y, 0.0, 1.0)) * baseDim.y;
  let maxSpan = max(spanW, spanH);
  let lastLevel = textureNumLevels(pyramid) - 1u;
  var level = 0u;
  if (maxSpan > 3.0 && lastLevel > 0u) {
    level = min(lastLevel, u32(ceil(log2(maxSpan * (1.0 / 3.0)))));
  }
  var cells = hzbTexelRect(rect, level);
  if (any(cells.zw - cells.xy > vec2i(3)) && level < lastLevel) {
    level = level + 1u;
    cells = hzbTexelRect(rect, level);
  }
  let levelI = i32(level);
  let d00 = textureLoad(pyramid, cells.xy, levelI).x;
  if (d00 <= closest) {
    return false;
  }
  if (cells.x == cells.z && cells.y == cells.w) {
    return true;
  }
  let d10 = textureLoad(pyramid, cells.zy, levelI).x;
  let d01 = textureLoad(pyramid, cells.xw, levelI).x;
  let d11 = textureLoad(pyramid, cells.zw, levelI).x;
  if (min(d10, min(d01, d11)) <= closest) {
    return false;
  }
  if (cells.z - cells.x <= 1 && cells.w - cells.y <= 1) {
    return true;
  }
  for (var y = cells.y; y <= cells.w; y++) {
    for (var x = cells.x; x <= cells.z; x++) {
      if (textureLoad(pyramid, vec2i(x, y), levelI).x <= closest) {
        return false;
      }
    }
  }
  return true;
}

// Lightweight frustum-only 8-corner clip test (no HZB / footprintOccludedFast / 1/w division).
// Returns true if the box is potentially visible (or degenerate), false if strictly outside any frustum plane.
fn testBoxFrustumOnly(
  lo: vec3f,
  hi: vec3f,
  origin: vec4f,
  col0: vec4f,
  col1: vec4f,
  col2: vec4f
) -> bool {
  if (lo.x > hi.x || lo.y > hi.y || lo.z > hi.z) {
    return true;
  }
  var outCodes = 63u;
  for (var corner = 0u; corner < 8u; corner++) {
    let p = select(lo, hi, (vec3u(corner) & vec3u(1u, 2u, 4u)) != vec3u(0u));
    let clip = col0 * p.x + col1 * p.y + col2 * p.z + origin;
    var code = 0u;
    if (clip.x < -clip.w) { code |= 1u; }
    if (clip.x > clip.w) { code |= 2u; }
    if (clip.y < -clip.w) { code |= 4u; }
    if (clip.y > clip.w) { code |= 8u; }
    if (clip.z < 0.0) { code |= 16u; }
    if (clip.z > clip.w) { code |= 32u; }
    outCodes &= code;
  }
  return outCodes == 0u;
}

// Returns vec2u(outsideViewportOrFrustum, occludedByHzb).
fn testBoxClipAndHzb(
  lo: vec3f,
  hi: vec3f,
  origin: vec4f,
  col0: vec4f,
  col1: vec4f,
  col2: vec4f,
  testHzb: bool,
  checkViewport: bool
) -> vec2u {
  if (lo.x > hi.x || lo.y > hi.y || lo.z > hi.z) {
    return vec2u(0u, 0u);
  }
  var uvMin = vec2f(1e30);
  var uvMax = vec2f(-1e30);
  var nearest = 0.0;
  var crossesNear = false;
  var outCodes = 63u;
  for (var corner = 0u; corner < 8u; corner++) {
    let p = select(lo, hi, (vec3u(corner) & vec3u(1u, 2u, 4u)) != vec3u(0u));
    let clip = col0 * p.x + col1 * p.y + col2 * p.z + origin;
    var code = 0u;
    if (clip.x < -clip.w) { code |= 1u; }
    if (clip.x > clip.w) { code |= 2u; }
    if (clip.y < -clip.w) { code |= 4u; }
    if (clip.y > clip.w) { code |= 8u; }
    if (clip.z < 0.0) { code |= 16u; }
    if (clip.z > clip.w) { code |= 32u; }
    outCodes &= code;
    if (clip.w <= 0.0 || clip.z >= clip.w) {
      crossesNear = true;
    } else {
      let invW = 1.0 / clip.w;
      let uv = (clip.xy * invW) * vec2f(0.5, -0.5) + vec2f(0.5);
      uvMin = min(uvMin, uv);
      uvMax = max(uvMax, uv);
      nearest = max(nearest, clip.z * invW);
    }
  }
  if (checkViewport && outCodes != 0u) {
    return vec2u(1u, 0u);
  }
  if (!testHzb || crossesNear) {
    return vec2u(0u, 0u);
  }
  let guard = vec2f(0.5) / vec2f(textureDimensions(pyramid, 0));
  let rect = vec4f(uvMin - guard, uvMax + guard);
  if (rect.z < 0.0 || rect.x > 1.0 || rect.w < 0.0 || rect.y > 1.0) {
    return vec2u(select(0u, 1u, checkViewport), 0u);
  }
  let bias = nearest + max(1e-7, nearest * 1e-5);
  return vec2u(0u, select(0u, 1u, footprintOccludedFast(rect, bias)));
}

fn isSphereVisiblePlanes(planes: array<vec4f, 6>, s: vec4f) -> bool {
  for (var p = 0u; p < 6u; p++) {
    let plane = planes[p];
    if (dot(plane.xyz, s.xyz) + plane.w < -s.w) {
      return false;
    }
  }
  return true;
}

// UE GetProjectedEdgeScales in camera-relative metres.
fn projectedEdgeScales(s: vec4f, nearPlane: f32, forwardVec: vec3f, ortho: bool) -> vec2f {
  if (ortho) {
    return vec2f(1.0);
  }
  let forward = dot(s.xyz, forwardVec);
  let radius = s.w;
  if (forward + radius <= nearPlane) {
    return vec2f(0.0);
  }
  let distanceSquared = dot(s.xyz, s.xyz);
  let sideSquared = distanceSquared - forward * forward;
  let side = sqrt(max(0.0, sideSquared));
  let tangentSquared = distanceSquared - radius * radius;
  let tangent = sqrt(max(0.0, tangentSquared));
  let h = nearPlane - forward;
  let nearChord = sqrt(max(0.0, radius * radius - h * h));
  var bottom = 0.0;
  var top = 0.0;
  if (tangentSquared >= 0.0 && distanceSquared > 1e-12) {
    bottom = (radius * side + tangent * forward) / distanceSquared;
    top = (-radius * side + tangent * forward) / distanceSquared;
  }
  if (tangentSquared < 0.0 || distanceSquared <= 1e-12 || bottom * tangent < nearPlane) {
    let bx = max(side - nearChord, 0.0);
    bottom = nearPlane / sqrt(bx * bx + nearPlane * nearPlane);
  }
  if (tangentSquared < 0.0 || distanceSquared <= 1e-12 || top * tangent < nearPlane) {
    let tx = side + nearChord;
    top = nearPlane / sqrt(tx * tx + nearPlane * nearPlane);
  }
  let maxH = max(h, 0.0);
  return vec2f(
    max(forward - radius, nearPlane) * top,
    max(forward + radius, nearPlane) * select(bottom, 1.0, radius * radius - sideSquared >= maxH * maxH)
  );
}

// Full-sphere monotonic distance range [minDist, maxDist] in camera-relative metres.
// Used when custom feature transform programs may displace fragments into view even while the static origin is behind the camera.
fn projectedEdgeScalesIsotropic(s: vec4f, nearPlane: f32, ortho: bool) -> vec2f {
  if (ortho) {
    return vec2f(1.0);
  }
  let dist = length(s.xyz);
  let r = max(s.w, 0.0);
  let safeNear = max(nearPlane, 1e-4);
  return vec2f(max(dist - r, safeNear), max(dist + r, safeNear));
}

// @DYN_START
// Anisotropic world-space (camera-relative meters) translation + horizontal/vertical spread
// for procedural explode modes. Matches naniteFeatureTransformCompute.wgsl analytically while
// keeping vertical floor separation tight instead of inflating vertically by horizontal scatter.
struct ExplodeEnvelope {
  disp: vec3f,
  hSpread: f32,
  vSpread: f32,
}

fn computeBoxHorizVertSpan(
  localHalf: vec3f,
  up: vec3f,
  rotCol0: vec3f,
  rotCol1: vec3f,
  rotCol2: vec3f
) -> vec2f {
  let vx = abs(dot(rotCol0, up)) * localHalf.x;
  let vy = abs(dot(rotCol1, up)) * localHalf.y;
  let vz = abs(dot(rotCol2, up)) * localHalf.z;
  let vSpan = vx + vy + vz;
  let c0h = rotCol0 - up * dot(rotCol0, up);
  let c1h = rotCol1 - up * dot(rotCol1, up);
  let c2h = rotCol2 - up * dot(rotCol2, up);
  let hSpan = length(c0h) * localHalf.x + length(c1h) * localHalf.y + length(c2h) * localHalf.z;
  return vec2f(hSpan, vSpan);
}

fn projectAnisoSpreadToLocal(
  hSpread: f32,
  vSpread: f32,
  up: vec3f,
  rotCol0: vec3f,
  rotCol1: vec3f,
  rotCol2: vec3f
) -> vec3f {
  let l0 = max(length(rotCol0), 1e-6);
  let l1 = max(length(rotCol1), 1e-6);
  let l2 = max(length(rotCol2), 1e-6);
  let u0 = min(abs(dot(rotCol0, up)) / l0, 1.0);
  let u1 = min(abs(dot(rotCol1, up)) / l1, 1.0);
  let u2 = min(abs(dot(rotCol2, up)) / l2, 1.0);
  let p0 = (vSpread * u0 + hSpread * sqrt(max(0.0, 1.0 - u0 * u0))) / l0;
  let p1 = (vSpread * u1 + hSpread * sqrt(max(0.0, 1.0 - u1 * u1))) / l1;
  let p2 = (vSpread * u2 + hSpread * sqrt(max(0.0, 1.0 - u2 * u2))) / l2;
  return vec3f(p0, p1, p2);
}

fn hypot2(a: f32, b: f32) -> f32 {
  return sqrt(a * a + b * b);
}

// Exact upper bound on ||(s * R - I) * d|| / ||d|| for any 3D axis-angle rotation R with angle <= maxAngle.
fn explodeScaleSpinFactor(scaleVal: f32, spin: f32, progress: f32, mode: u32) -> vec2f {
  let hasSpin = abs(spin) > 1e-4 || mode == 2u;
  if (!hasSpin) {
    return vec2f(abs(scaleVal - 1.0), 0.0);
  }
  let effSpinAngle = select(progress * 6.2831853, abs(progress * spin), abs(spin) > 1e-4);
  let halfSin = sin(min(0.5 * effSpinAngle, 1.5707963));
  var factor = 0.0;
  if (scaleVal >= 0.0) {
    let diff = scaleVal - 1.0;
    factor = sqrt(diff * diff + 4.0 * scaleVal * halfSin * halfSin);
  } else {
    factor = abs(scaleVal - 1.0) + abs(scaleVal) * 2.0 * halfSin;
  }
  return vec2f(factor, 1.0);
}

// Exact unit-direction chord upper bound 2*sin(asin(s)/2) = sqrt(2*(1 - sqrt(1 - s^2))) for s in [0, 1].
fn unitDirChordBound(sinPhi: f32) -> f32 {
  let s = clamp(sinPhi, 0.0, 1.0);
  return sqrt(max(0.0, 2.0 * (1.0 - sqrt(max(0.0, 1.0 - s * s)))));
}

// Strict conservative displacement envelope for all centroids c within (centerRelCam, cHoriz, cVert).
// Does NOT include per-vertex scale/spin slack around the centroid or manualPad; callers add those explicitly.
fn computeExplodeDispEnvelope(
  centerRelCam: vec3f,
  cHoriz: f32,
  cVert: f32,
  explodeOrigin: vec4f,
  explodeUp: vec4f,
  explodeSpec: vec4f,
  explodeFlags: vec4u
) -> ExplodeEnvelope {
  let progress = explodeUp.w;
  if ((explodeFlags.x & 1u) == 0u || progress <= 1e-5) {
    return ExplodeEnvelope(vec3f(0.0), 0.0, 0.0);
  }
  let radius = max(explodeSpec.x, 0.0);
  let mode = explodeFlags.y;
  let layerScale = max(explodeOrigin.w, 1.0);
  let up = explodeUp.xyz;
  let relPos = centerRelCam - explodeOrigin.xyz;
  let relHeight = dot(relPos, up);
  let relHoriz = relPos - up * relHeight;
  let horizLen = length(relHoriz);
  let relLen = length(relPos);
  let effHoriz = max(cHoriz, 0.0);
  let effVert = max(cVert, 0.0);
  let effTotal = hypot2(effHoriz, effVert);

  if (mode == 0u) {
    let rScale = progress * radius;
    let sMin = clamp(max(0.0, relLen - effTotal) / (layerScale * 1.15), 0.0, 1.0);
    let sMax = clamp((relLen + effTotal) / (layerScale * 1.15), 0.0, 1.0);
    let wMin = 0.25 + 1.15 * sMin * sMin;
    let wMax = 0.25 + 1.15 * sMax * sMax + 0.35;
    let wMid = 0.5 * (wMin + wMax);
    // ||h|| <= sqrt(3) => sqrt(3) * 0.05 = 0.0866025 < 0.09
    let dirNoise = layerScale * 0.09;
    var disp = vec3f(0.0);
    var spread = 0.0;
    if (relLen > effTotal + dirNoise) {
      let dir = relPos / relLen;
      disp = dir * (rScale * wMid);
      let chord = unitDirChordBound((effTotal + dirNoise) / relLen);
      spread = rScale * (0.5 * (wMax - wMin) + wMax * chord);
    } else {
      spread = rScale * wMax;
    }
    return ExplodeEnvelope(disp, spread, spread);
  }

  if (mode == 1u) {
    let vCoeff = (progress * radius * 1.1) / (layerScale * 0.75);
    let vDisp = up * (relHeight * vCoeff);
    let vSpread = effVert * vCoeff;

    let hScale = progress * radius * 0.95;
    let rMin = clamp(max(0.0, horizLen - effHoriz) / (layerScale * 0.22), 0.0, 1.0);
    let rMax = clamp((horizLen + effHoriz) / (layerScale * 0.22), 0.0, 1.0);
    let wMin = 0.15 + 1.25 * rMin * rMin;
    let wMax = 0.15 + 1.25 * rMax * rMax + 0.22;
    let wMid = 0.5 * (wMin + wMax);
    // ||h - up*dot(h,up)|| <= sqrt(3) => sqrt(3) * 0.015 = 0.025981 < 0.0265
    let dirNoise = layerScale * 0.0265;
    var hDisp = vec3f(0.0);
    var hSpread = 0.0;
    if (horizLen > effHoriz + dirNoise) {
      let hDir = relHoriz / horizLen;
      hDisp = hDir * (hScale * wMid);
      let chord = unitDirChordBound((effHoriz + dirNoise) / horizLen);
      hSpread = hScale * (0.5 * (wMax - wMin) + wMax * chord);
    } else {
      hSpread = hScale * wMax;
    }
    return ExplodeEnvelope(hDisp + vDisp, hSpread, vSpread);
  }

  let vCoeff = (progress * radius * 0.65) / layerScale;
  let vDisp = up * (relHeight * vCoeff);
  let vSpread = effVert * vCoeff + progress * radius * 0.25;

  let hScale = progress * radius * 1.05;
  let rMin = clamp(max(0.0, horizLen - effHoriz) / (layerScale * 0.22), 0.0, 1.0);
  let rMax = clamp((horizLen + effHoriz) / (layerScale * 0.22), 0.0, 1.0);
  let wMin = 0.25 + 1.1 * rMin;
  let wMax = 0.25 + 1.1 * rMax + 0.30;
  let wMid = 0.5 * (wMin + wMax);
  // ||h - up*dot(h,up)|| <= sqrt(3) => sqrt(3) * 0.02 = 0.034641 < 0.0355
  let dirNoise = layerScale * 0.0355;
  let baseTwist = progress * (2.2 + (relHeight / layerScale) * 1.6);
  let twistSpread = abs(baseTwist) * 0.175 + progress * (effVert / layerScale) * 1.6;
  var hDisp = vec3f(0.0);
  var hSpread = 0.0;
  if (horizLen > effHoriz + dirNoise && twistSpread < 1.5) {
    let hDir = relHoriz / horizLen;
    let tang = normalize(cross(up, hDir) + vec3f(1e-5, 0.0, 0.0));
    let twistMid = baseTwist * 0.825;
    let swirlDir = normalize(hDir * cos(twistMid) + tang * sin(twistMid));
    hDisp = swirlDir * (hScale * wMid);
    let dirAngle = asin(clamp((effHoriz + dirNoise) / horizLen, 0.0, 1.0));
    let angTotal = min(twistSpread + dirAngle, 3.14159265);
    hSpread = hScale * (0.5 * (wMax - wMin) + 2.0 * wMax * sin(0.5 * angTotal));
  } else {
    hSpread = hScale * wMax;
  }
  return ExplodeEnvelope(hDisp + vDisp, hSpread, vSpread);
}

fn computeExplodeEnvelopeAniso(
  centerRelCam: vec3f,
  horizSpanWorld: f32,
  vertSpanWorld: f32,
  featHalfH: f32,
  featHalfV: f32,
  explodeOrigin: vec4f,
  explodeUp: vec4f,
  explodeSpec: vec4f,
  explodeFlags: vec4u,
  fallbackExpand: f32
) -> ExplodeEnvelope {
  let progress = explodeUp.w;
  let manualPad = max(explodeSpec.w, 0.0);
  if ((explodeFlags.x & 1u) == 0u || progress <= 1e-5) {
    let pad = max(manualPad, max(fallbackExpand, 0.0));
    return ExplodeEnvelope(vec3f(0.0), pad, pad);
  }
  let effFH = max(featHalfH, 0.0);
  let effFV = max(featHalfV, 0.0);
  let dispEnv = computeExplodeDispEnvelope(
    centerRelCam,
    max(horizSpanWorld, 0.0) + effFH,
    max(vertSpanWorld, 0.0) + effFV,
    explodeOrigin,
    explodeUp,
    explodeSpec,
    explodeFlags
  );
  let scaleVal = mix(1.0, explodeSpec.z, progress);
  let ss = explodeScaleSpinFactor(scaleVal, explodeSpec.y, progress, explodeFlags.y);
  let featR = hypot2(effFH, effFV);
  let hLocalSlack = select(ss.x * effFH, ss.x * featR, ss.y > 0.5);
  let vLocalSlack = select(ss.x * effFV, ss.x * featR, ss.y > 0.5);
  return ExplodeEnvelope(
    dispEnv.disp,
    dispEnv.hSpread + hLocalSlack + manualPad,
    dispEnv.vSpread + vLocalSlack + manualPad
  );
}

fn computeExplodeWorldEnvelope(
  centerRelCam: vec3f,
  halfSpanWorld: f32,
  featHalfH: f32,
  featHalfV: f32,
  explodeOrigin: vec4f,
  explodeUp: vec4f,
  explodeSpec: vec4f,
  explodeFlags: vec4u,
  fallbackExpand: f32
) -> vec4f {
  let env = computeExplodeEnvelopeAniso(
    centerRelCam,
    halfSpanWorld,
    halfSpanWorld,
    featHalfH,
    featHalfV,
    explodeOrigin,
    explodeUp,
    explodeSpec,
    explodeFlags,
    fallbackExpand
  );
  return vec4f(env.disp, hypot2(env.hSpread, env.vSpread));
}

fn unpackGeomMaxHalf(r22: u32, r23: u32) -> vec4f {
  if ((r23 & 0x00010000u) == 0u) {
    return vec4f(0.0);
  }
  let xy = unpack2x16float(r22);
  let z = unpack2x16float(r23 & 0xffffu).x;
  return vec4f(xy.x, xy.y, z, 1.0);
}

struct ExplodedWorldBox {
  lo: vec3f,
  hi: vec3f,
  valid: bool,
}

// Compute the strict conservative exploded world-space AABB (relative to baseCam, before camShift) ONCE
// so callers can reuse the exact same bounds for both frustum and Two-Pass Reverse-Z HZB tests without
// duplicating explode envelope math or HZB texture loops across multiple inline call sites.
fn computeExplodedWorldBoxTight(
  lo: vec3f,
  hi: vec3f,
  instLo: vec3f,
  instHi: vec3f,
  cLoOverride: vec3f,
  cHiOverride: vec3f,
  relAnchor: vec3f,
  rotCol0: vec3f,
  rotCol1: vec3f,
  rotCol2: vec3f,
  explodeOrigin: vec4f,
  explodeUp: vec4f,
  explodeSpec: vec4f,
  explodeFlags: vec4u
) -> ExplodedWorldBox {
  if (lo.x > hi.x || lo.y > hi.y || lo.z > hi.z || !all(instLo <= instHi)) {
    return ExplodedWorldBox(vec3f(0.0), vec3f(0.0), false);
  }
  let progress = explodeUp.w;
  let manualPad = max(explodeSpec.w, 0.0);
  let up = explodeUp.xyz;

  let safeInstLo = min(instLo, lo);
  let safeInstHi = max(instHi, hi);
  var cLo = 0.5 * (safeInstLo + lo);
  var cHi = 0.5 * (safeInstHi + hi);
  if (all(cLoOverride <= cHiOverride)) {
    cLo = max(cLo, cLoOverride);
    cHi = min(cHi, cHiOverride);
    let cSafeMid = 0.5 * (cLo + cHi);
    cLo = min(cLo, cSafeMid);
    cHi = max(cHi, cSafeMid);
  }
  let cLocalCenter = 0.5 * (cLo + cHi);
  let cLocalHalf = max(0.5 * (cHi - cLo), vec3f(0.0));
  let cWorldCenter = relAnchor + rotCol0 * cLocalCenter.x + rotCol1 * cLocalCenter.y + rotCol2 * cLocalCenter.z;
  let cHV = computeBoxHorizVertSpan(cLocalHalf, up, rotCol0, rotCol1, rotCol2);
  let dispEnv = computeExplodeDispEnvelope(
    cWorldCenter,
    cHV.x,
    cHV.y,
    explodeOrigin,
    explodeUp,
    explodeSpec,
    explodeFlags
  );

  let scaleVal = mix(1.0, explodeSpec.z, progress);
  let ss = explodeScaleSpinFactor(scaleVal, explodeSpec.y, progress, explodeFlags.y);
  var baseLo = lo;
  var baseHi = hi;
  var localSlackH = 0.0;
  var localSlackV = 0.0;
  if (ss.y < 0.5 && scaleVal >= 0.0 && scaleVal <= 1.0) {
    baseLo = mix(cLo, lo, scaleVal);
    baseHi = mix(cHi, hi, scaleVal);
  } else {
    let maxDistLocal = max(hi - cLo, cHi - lo);
    let maxDistHV = computeBoxHorizVertSpan(maxDistLocal, up, rotCol0, rotCol1, rotCol2);
    let featR = hypot2(maxDistHV.x, maxDistHV.y);
    localSlackH = select(ss.x * maxDistHV.x, ss.x * featR, ss.y > 0.5);
    localSlackV = select(ss.x * maxDistHV.y, ss.x * featR, ss.y > 0.5);
  }
  let baseCenter = 0.5 * (baseLo + baseHi);
  let baseHalf = 0.5 * (baseHi - baseLo);
  let worldCenter = relAnchor + rotCol0 * baseCenter.x + rotCol1 * baseCenter.y + rotCol2 * baseCenter.z;
  let worldHalf = abs(rotCol0) * baseHalf.x + abs(rotCol1) * baseHalf.y + abs(rotCol2) * baseHalf.z;
  let pMin = worldCenter - worldHalf;
  let pMax = worldCenter + worldHalf;

  let upAbs = abs(up);
  let horizAxes = sqrt(max(vec3f(0.0), vec3f(1.0) - upAbs * upAbs));
  let worldPad =
    upAbs * (dispEnv.vSpread + localSlackV + manualPad) +
    horizAxes * (dispEnv.hSpread + localSlackH + manualPad);
  return ExplodedWorldBox(pMin + dispEnv.disp - worldPad, pMax + dispEnv.disp + worldPad, true);
}

// Strict conservative world-space AABB via Minkowski sum of:
//   1) exact vertex box [lo, hi] transformed to world space,
//   2) strict analytical displacement envelope evaluated over centroids in
//      ([0.5*(instLo+lo), 0.5*(instHi+hi)] ∩ [cLoOverride, cHiOverride]),
//   3) uncapped exact scale + 3D self-rotation slack over the true feature half-extent.
// Guarantees zero false frustum or Two-Pass Reverse-Z HZB culling for arbitrary feature sizes, scales, or pivots.
fn testExplodedBoxClipAndHzbTight(
  lo: vec3f,
  hi: vec3f,
  instLo: vec3f,
  instHi: vec3f,
  cLoOverride: vec3f,
  cHiOverride: vec3f,
  relAnchor: vec3f,
  rotCol0: vec3f,
  rotCol1: vec3f,
  rotCol2: vec3f,
  camShift: vec3f,
  vp: mat4x4f,
  explodeOrigin: vec4f,
  explodeUp: vec4f,
  explodeSpec: vec4f,
  explodeFlags: vec4u,
  testHzb: bool,
  checkViewport: bool
) -> vec2u {
  if (lo.x > hi.x || lo.y > hi.y || lo.z > hi.z) {
    return vec2u(0u, 0u);
  }
  let hasValidInst = all(instLo <= instHi);
  if (!hasValidInst) {
    return vec2u(0u, 0u);
  }
  let progress = explodeUp.w;
  let manualPad = max(explodeSpec.w, 0.0);
  let up = explodeUp.xyz;

  // 1. Tight midpoint-containment theorem for any feature [a, b] ⊆ [instLo, instHi] covering p ∈ [lo, hi]:
  //    c_f = (a + b)/2 MUST lie strictly in [0.5*(instLo + lo), 0.5*(instHi + hi)],
  //    further intersected with any precomputed Plan A (geomMaxFeatHalf) / Plan B (nodeCentroidBox) bounds.
  let safeInstLo = min(instLo, lo);
  let safeInstHi = max(instHi, hi);
  var cLo = 0.5 * (safeInstLo + lo);
  var cHi = 0.5 * (safeInstHi + hi);
  if (all(cLoOverride <= cHiOverride)) {
    cLo = max(cLo, cLoOverride);
    cHi = min(cHi, cHiOverride);
    let cSafeMid = 0.5 * (cLo + cHi);
    cLo = min(cLo, cSafeMid);
    cHi = max(cHi, cSafeMid);
  }
  let cLocalCenter = 0.5 * (cLo + cHi);
  let cLocalHalf = max(0.5 * (cHi - cLo), vec3f(0.0));
  let cWorldCenter = relAnchor + rotCol0 * cLocalCenter.x + rotCol1 * cLocalCenter.y + rotCol2 * cLocalCenter.z;
  let cHV = computeBoxHorizVertSpan(cLocalHalf, up, rotCol0, rotCol1, rotCol2);
  let dispEnv = computeExplodeDispEnvelope(
    cWorldCenter,
    cHV.x,
    cHV.y,
    explodeOrigin,
    explodeUp,
    explodeSpec,
    explodeFlags
  );

  // 2. Uncapped exact scale + self-rotation vertex bounds in local space before world transform.
  let scaleVal = mix(1.0, explodeSpec.z, progress);
  let ss = explodeScaleSpinFactor(scaleVal, explodeSpec.y, progress, explodeFlags.y);
  var baseLo = lo;
  var baseHi = hi;
  var localSlackH = 0.0;
  var localSlackV = 0.0;
  if (ss.y < 0.5 && scaleVal >= 0.0 && scaleVal <= 1.0) {
    // Pure contraction without spin: p' = (1 - s) * c_f + s * p is an exact convex combination!
    baseLo = mix(cLo, lo, scaleVal);
    baseHi = mix(cHi, hi, scaleVal);
  } else {
    let maxDistLocal = max(hi - cLo, cHi - lo);
    let maxDistHV = computeBoxHorizVertSpan(maxDistLocal, up, rotCol0, rotCol1, rotCol2);
    let featR = hypot2(maxDistHV.x, maxDistHV.y);
    localSlackH = select(ss.x * maxDistHV.x, ss.x * featR, ss.y > 0.5);
    localSlackV = select(ss.x * maxDistHV.y, ss.x * featR, ss.y > 0.5);
  }
  let baseCenter = 0.5 * (baseLo + baseHi);
  let baseHalf = 0.5 * (baseHi - baseLo);
  let worldCenter = relAnchor + rotCol0 * baseCenter.x + rotCol1 * baseCenter.y + rotCol2 * baseCenter.z;
  let worldHalf = abs(rotCol0) * baseHalf.x + abs(rotCol1) * baseHalf.y + abs(rotCol2) * baseHalf.z;
  let pMin = worldCenter - worldHalf;
  let pMax = worldCenter + worldHalf;

  let upAbs = abs(up);
  let horizAxes = sqrt(max(vec3f(0.0), vec3f(1.0) - upAbs * upAbs));
  let worldPad =
    upAbs * (dispEnv.vSpread + localSlackV + manualPad) +
    horizAxes * (dispEnv.hSpread + localSlackH + manualPad);
  let wMin = pMin + dispEnv.disp - worldPad + camShift;
  let wMax = pMax + dispEnv.disp + worldPad + camShift;

  var uvMin = vec2f(1e30);
  var uvMax = vec2f(-1e30);
  var nearest = 0.0;
  var crossesNear = false;
  var outCodes = 63u;
  for (var corner = 0u; corner < 8u; corner++) {
    let p = select(wMin, wMax, (vec3u(corner) & vec3u(1u, 2u, 4u)) != vec3u(0u));
    let clip = vp * vec4f(p, 1.0);
    var code = 0u;
    if (clip.x < -clip.w) { code |= 1u; }
    if (clip.x > clip.w) { code |= 2u; }
    if (clip.y < -clip.w) { code |= 4u; }
    if (clip.y > clip.w) { code |= 8u; }
    if (clip.z < 0.0) { code |= 16u; }
    if (clip.z > clip.w) { code |= 32u; }
    outCodes &= code;
    if (clip.w <= 0.0 || clip.z >= clip.w) {
      crossesNear = true;
    } else {
      let invW = 1.0 / clip.w;
      let uv = (clip.xy * invW) * vec2f(0.5, -0.5) + vec2f(0.5);
      uvMin = min(uvMin, uv);
      uvMax = max(uvMax, uv);
      nearest = max(nearest, clip.z * invW);
    }
  }
  if (checkViewport && outCodes != 0u) {
    return vec2u(1u, 0u);
  }
  if (!testHzb || crossesNear) {
    return vec2u(0u, 0u);
  }
  let guard = vec2f(0.5) / vec2f(textureDimensions(pyramid, 0));
  let rect = vec4f(uvMin - guard, uvMax + guard);
  if (rect.z < 0.0 || rect.x > 1.0 || rect.w < 0.0 || rect.y > 1.0) {
    return vec2u(select(0u, 1u, checkViewport), 0u);
  }
  let bias = nearest + max(1e-7, nearest * 1e-5);
  return vec2u(0u, select(0u, 1u, footprintOccludedFast(rect, bias)));
}

fn testExplodedBoxClipAndHzb(
  lo: vec3f,
  hi: vec3f,
  instLo: vec3f,
  instHi: vec3f,
  relAnchor: vec3f,
  rotCol0: vec3f,
  rotCol1: vec3f,
  rotCol2: vec3f,
  camShift: vec3f,
  vp: mat4x4f,
  explodeOrigin: vec4f,
  explodeUp: vec4f,
  explodeSpec: vec4f,
  explodeFlags: vec4u,
  testHzb: bool,
  checkViewport: bool
) -> vec2u {
  return testExplodedBoxClipAndHzbTight(
    lo,
    hi,
    instLo,
    instHi,
    vec3f(1.0),
    vec3f(-1.0),
    relAnchor,
    rotCol0,
    rotCol1,
    rotCol2,
    camShift,
    vp,
    explodeOrigin,
    explodeUp,
    explodeSpec,
    explodeFlags,
    testHzb,
    checkViewport
  );
}

// Strictly isometric (L = 1.0, zero radius inflation) per-instance rigid explode LOD sphere shift
// shared verbatim by nodeCull and clusterCull. Every node and cluster within the same instance
// hierarchy is shifted by the identical constant vector v_inst evaluated at the instance's world
// bounds center, so ||(c_child + v) - (c_parent + v)|| + r_child == ||c_child - c_parent|| + r_child <= r_parent
// holds identically with zero crack/double-draw risk and zero LOD radius over-inflation.
fn computeExplodeLodSphere(
  rawSphere: vec4f,
  instCenterWorld: vec3f,
  explodeOrigin: vec4f,
  explodeUp: vec4f,
  explodeSpec: vec4f,
  explodeFlags: vec4u
) -> vec4f {
  let progress = explodeUp.w;
  if ((explodeFlags.x & 1u) == 0u || progress <= 1e-5) {
    return rawSphere;
  }
  let radius = max(explodeSpec.x, 0.0);
  let mode = explodeFlags.y;
  let layerScale = max(explodeOrigin.w, 1.0);
  let up = explodeUp.xyz;
  let relPos = instCenterWorld - explodeOrigin.xyz;
  let relHeight = dot(relPos, up);
  let relHoriz = relPos - up * relHeight;
  let horizLen = length(relHoriz);
  let relLen = length(relPos);

  var disp = vec3f(0.0);
  if (mode == 0u) {
    let shellNorm = clamp(relLen / (layerScale * 1.15), 0.0, 1.0);
    let wMid = 0.25 + 1.15 * shellNorm * shellNorm + 0.175;
    let ramp = smoothstep(0.0, layerScale * 0.05, relLen);
    if (relLen > 1e-4) {
      disp = (relPos / relLen) * (progress * radius * wMid * ramp);
    }
  } else if (mode == 1u) {
    let radialNorm = clamp(horizLen / (layerScale * 0.22), 0.0, 1.0);
    let wMid = 0.15 + 1.25 * radialNorm * radialNorm + 0.11;
    let ramp = smoothstep(0.0, layerScale * 0.015, horizLen);
    let vDisp = up * ((relHeight / (layerScale * 0.75)) * progress * radius * 1.1);
    var hDisp = vec3f(0.0);
    if (horizLen > 1e-4) {
      hDisp = (relHoriz / horizLen) * (progress * radius * 0.95 * wMid * ramp);
    }
    disp = hDisp + vDisp;
  } else {
    let radialNorm = clamp(horizLen / (layerScale * 0.22), 0.0, 1.0);
    let wMid = 0.25 + 1.1 * radialNorm + 0.15;
    let ramp = smoothstep(0.0, layerScale * 0.02, horizLen);
    let vDisp = up * ((relHeight / layerScale) * progress * radius * 0.65);
    var hDisp = vec3f(0.0);
    if (horizLen > 1e-4) {
      let hDir = relHoriz / horizLen;
      let tang = normalize(cross(up, hDir) + vec3f(1e-5, 0.0, 0.0));
      let twistMid = progress * (2.2 + (relHeight / layerScale) * 1.6) * 0.825;
      let swirlDir = normalize(hDir * cos(twistMid) + tang * sin(twistMid));
      hDisp = swirlDir * (progress * radius * 1.05 * wMid * ramp);
    }
    disp = hDisp + vDisp;
  }
  return vec4f(rawSphere.xyz + disp, rawSphere.w);
}
// @DYN_END
