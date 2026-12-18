// MapZeta WindStreamlinePass — Camera-facing 3D Ribbon Renderer (Reverse-Z, green-to-red speed ramp).
// Uses only 2 read-only storage buffers in @group(0); zero sampled textures.

struct StreamlineRenderParams {
  // 0x00: Column-major ViewProjection transforming Hub ENU -> Reverse-Z clip space
  viewProjEnu: mat4x4f,
  // 0x40: xyz = camera position in Hub ENU (m), w = ribbon half-width (m)
  cameraWidth: vec4f,
  // 0x50: x = minSpeedMps (green reference floor), y = maxSpeedMps (red ceiling), z = opacity, w = reserved
  colorRamp: vec4f,
  // 0x60: x = streamlineCount, y = trailSegments, z = reserved, w = reserved
  counts: vec4u,
}

struct StreamlineHeadRead {
  posAge: vec4f,
  state: vec4u,
}

@group(0) @binding(0) var<uniform> rp: StreamlineRenderParams;
@group(0) @binding(1) var<storage, read> heads: array<StreamlineHeadRead>;
@group(0) @binding(2) var<storage, read> trails: array<vec4f>;

struct RibbonVsOut {
  @builtin(position) clipPos: vec4f,
  @location(0) speedMps: f32,
  @location(1) alongT: f32,
  @location(2) crossV: f32,
}

fn mzStreamlineColor(tRaw: f32) -> vec3f {
  let t = clamp(tRaw, 0.0, 1.0);
  // Deep teal-green -> emerald -> golden yellow -> intense orange-red
  let c0 = vec3f(0.05, 0.62, 0.45);
  let c1 = vec3f(0.20, 0.88, 0.36);
  let c2 = vec3f(0.98, 0.84, 0.14);
  let c3 = vec3f(0.98, 0.18, 0.10);
  if (t < 0.33) {
    return mix(c0, c1, t / 0.33);
  }
  if (t < 0.68) {
    return mix(c1, c2, (t - 0.33) / 0.35);
  }
  return mix(c2, c3, (t - 0.68) / 0.32);
}

@vertex
fn vsStreamlineRibbon(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32
) -> RibbonVsOut {
  var out: RibbonVsOut;
  let segCount = rp.counts.y;
  let segsToDraw = segCount - 1u;
  if (iid >= rp.counts.x || segsToDraw == 0u) {
    out.clipPos = vec4f(0.0, 0.0, 0.0, 1.0);
    return out;
  }

  let h = heads[iid];
  let activeSegs = h.state.w;
  let segIdx = vid / 6u; // [0 .. segCount-2], 0 = tail, segCount-2 = head
  let corner = vid % 6u;

  if (activeSegs < 2u || segIdx >= activeSegs - 1u) {
    out.clipPos = vec4f(2.0, 2.0, 0.0, 1.0);
    out.alongT = 0.0;
    return out;
  }

  let writeIdx = h.state.x;
  let baseTrail = iid * segCount;
  // Ring order: head is at writeIdx; older points step backwards modulo segCount.
  let stepsBackA = (activeSegs - 1u) - segIdx;
  let stepsBackB = stepsBackA - 1u;
  let idxA = (writeIdx + segCount - (stepsBackA % segCount)) % segCount;
  let idxB = (writeIdx + segCount - (stepsBackB % segCount)) % segCount;

  let recA = trails[baseTrail + idxA];
  let recB = trails[baseTrail + idxB];

  // Quad triangle layout: (A,-1), (A,+1), (B,-1), (B,-1), (A,+1), (B,+1)
  let isB = corner == 2u || corner == 3u || corner == 5u;
  let sideSign = select(-1.0, 1.0, corner == 1u || corner == 4u || corner == 5u);

  let posA = recA.xyz;
  let posB = recB.xyz;
  let tang = posB - posA;
  let tangLen = length(tang);
  let pos = select(posA, posB, isB);
  let tEnd = f32(select(segIdx, segIdx + 1u, isB)) / f32(max(1u, activeSegs - 1u));

  // Taper width from thin tail to fuller head
  let halfW = rp.cameraWidth.w * (0.28 + 0.72 * tEnd);
  var sideDir = vec3f(0.0, 0.0, 1.0);
  if (tangLen > 1e-4) {
    let viewDir = normalize(rp.cameraWidth.xyz - pos);
    let rawSide = cross(tang / tangLen, viewDir);
    let sLen = length(rawSide);
    if (sLen > 1e-4) {
      sideDir = rawSide / sLen;
    }
  }

  let worldEnu = pos + sideDir * (sideSign * halfW);
  out.clipPos = rp.viewProjEnu * vec4f(worldEnu, 1.0);
  out.speedMps = select(recA.w, recB.w, isB);
  out.alongT = tEnd;
  out.crossV = sideSign;
  return out;
}

@fragment
fn fsStreamlineRibbon(in: RibbonVsOut) -> @location(0) vec4f {
  if (in.alongT <= 0.001) {
    discard;
  }
  let minSpd = rp.colorRamp.x;
  let maxSpd = max(minSpd + 0.5, rp.colorRamp.y);
  let t = (in.speedMps - minSpd) / (maxSpd - minSpd);
  let col = mzStreamlineColor(t);

  // Soft anti-aliased ribbon core across crossV + smooth tail fade & bright head tip
  let radialFade = 1.0 - smoothstep(0.55, 1.0, abs(in.crossV));
  let tailFade = smoothstep(0.0, 0.35, in.alongT);
  let headBoost = 1.0 + 0.25 * smoothstep(0.75, 1.0, in.alongT);
  let alpha = clamp(rp.colorRamp.z * radialFade * tailFade, 0.0, 1.0);
  return vec4f(col * headBoost, alpha);
}
