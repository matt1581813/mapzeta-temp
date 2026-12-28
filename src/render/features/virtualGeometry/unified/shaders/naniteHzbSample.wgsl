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

// Combined 8-corner frustum + screen-space sub-pixel small-feature culling.
// Never culls boxes crossing the near plane; culls distant micro-instances whose projected
// bounding box spans fewer than minPx pixels on both screen axes.
fn testBoxFrustumAndMinPixels(
  lo: vec3f,
  hi: vec3f,
  origin: vec4f,
  col0: vec4f,
  col1: vec4f,
  col2: vec4f,
  minPx: f32,
  vpSize: vec2f
) -> bool {
  if (lo.x > hi.x || lo.y > hi.y || lo.z > hi.z) {
    return true;
  }
  var outCodes = 63u;
  var crossesNear = false;
  var ndcMin = vec2f(1e30);
  var ndcMax = vec2f(-1e30);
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
      let ndc = clip.xy / clip.w;
      ndcMin = min(ndcMin, ndc);
      ndcMax = max(ndcMax, ndc);
    }
  }
  if (outCodes != 0u) {
    return false;
  }
  if (minPx > 0.0 && !crossesNear) {
    let spanPx = (ndcMax - ndcMin) * (0.5 * vpSize);
    if (max(spanPx.x, spanPx.y) < minPx) {
      return false;
    }
  }
  return true;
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
