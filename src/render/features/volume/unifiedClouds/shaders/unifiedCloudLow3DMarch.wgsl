@group(1) @binding(0) var<uniform> lc: Low3DParams;
@group(1) @binding(1) var<storage, read> ucLow3dBricks: array<vec2u>;
@group(1) @binding(2) var<storage, read> ucLow3dStbnBuf: array<u32>;
@group(1) @binding(3) var<storage, read> ucLow3dSkyAmb: Low3DSkyAmb;
@group(1) @binding(4) var ucLow3dFieldTex: texture_3d<f32>;
@group(1) @binding(5) var ucLow3dLightTex: texture_3d<f32>;
@group(1) @binding(6) var ucLow3dDetailTex: texture_3d<f32>;
@group(1) @binding(7) var ucLow3dCurlTex: texture_3d<f32>;
@group(1) @binding(8) var ucLow3dTransTex: texture_2d<f32>;
@group(1) @binding(9) var ucLow3dAtmoSmallTex: texture_2d_array<f32>;
@group(2) @binding(0) var ucV2AerialTex: texture_3d<f32>;

override UC_LOW3D_LOW_TIER: bool = false;
override UC_LOW3D_ENABLE_LUNAR: bool = false;

struct lcMarchResult {
  @location(0) color: vec4f,
  @location(1) front: f32,
};

fn lcFieldAt(lvl: u32, g: vec3f) -> vec4f {
  let uv = lcFieldUvw(lvl, g.x, g.y, g.z);
  let f = textureSampleLevel(ucLow3dFieldTex, ucRepeatLinear, uv, 0.0);
  return vec4f(lcDecodeSignedD(f.r, lcBand(lvl)), lcDecodeSigma(f.g), f.ba);
}

fn lcField(g: vec3f) -> vec4f {
  let lvl = lcLevel(g.xy);
  if (lvl == 4u || g.z < lcWinLo() || g.z > lcWinHi()) { return vec4f(-256.0, 0.0, 0.0, 0.0); }
  let f = lcFieldAt(lvl, g);
  let w = smoothstep(LC_CASCADE_BLEND_START, LC_CASCADE_SAFE_MAX, lcSpanRatio(lvl, g.xy));
  // Decode in metres before mixing levels with different signed-distance bands (Carbon P0-3 safe non-wrap zone).
  if (lvl < 3u && w > 0.0) { return mix(f, lcFieldAt(lvl + 1u, g), w); }
  return f;
}

const LC_LIGHT_SUN_TAU_K: f32 = 0.35;

fn lcLight(g: vec3f) -> vec4f {
  let lvl = lcLevel(g.xy);
  if (lvl == 4u) { return vec4f(0.0, 1.0, 1.0, 1.0); }
  let uv = lcLightUvw(lvl, g.x, g.y, g.z);
  var v = textureSampleLevel(ucLow3dLightTex, ucRepeatLinear, uv, 0.0);
  let w = smoothstep(LC_CASCADE_BLEND_START, LC_CASCADE_SAFE_MAX, lcSpanRatio(lvl, g.xy));
  if (lvl < 3u && w > 0.0) {
    let nextUv = lcLightUvw(lvl + 1u, g.x, g.y, g.z);
    v = mix(v, textureSampleLevel(ucLow3dLightTex, ucRepeatLinear, nextUv, 0.0), w);
  }
  let sunTau = -log(clamp(v.r, 1e-4, 1.0)) * (1.0 / LC_LIGHT_SUN_TAU_K);
  return vec4f(sunTau, v.gba);
}

// Exact projective ray distance to a gnomonic Chebyshev box boundary `center +/- boxHalf` (Carbon P2-2).
fn lcBoxBoundaryDist(gxy: vec2f, rd: vec3f, ray: vec3f, t: f32, center: vec2f, boxHalf: f32) -> f32 {
  let r = lc.anchorEast.w;
  let z = r + dot(lc.camRelAnchor.xyz + ray * t, lc.anchorUp.xyz);
  let rel = gxy - center;
  let vel = rd.xy * r - gxy * rd.z;
  var best = 1e30;
  for (var axis = 0u; axis < 2u; axis++) {
    let cur = select(rel.y, rel.x, axis == 0u);
    let v = select(vel.y, vel.x, axis == 0u);
    let cAxis = select(center.y, center.x, axis == 0u);
    let rdAxis = select(rd.y, rd.x, axis == 0u);
    if (abs(v) > 1e-5) {
      // Test both +boxHalf and -boxHalf faces; pick smallest positive forward root.
      for (var sgn = 0u; sgn < 2u; sgn++) {
        let edge = cAxis + select(-boxHalf, boxHalf, sgn == 1u);
        let denom = rdAxis * r - edge * rd.z;
        let num = (edge - select(gxy.y, gxy.x, axis == 0u)) * z;
        if (abs(denom) > 1e-5) {
          let dt = num / denom;
          if (dt > 0.0) { best = min(best, dt); }
        }
      }
    } else if (abs(cur) > boxHalf) {
      best = min(best, 1e30);
    }
  }
  return best;
}

// Distance to the next gnomonic plane or concentric half-voxel boundary.
fn lcEmptySpan(lvl: u32, g: vec3f, rd: vec3f, ray: vec3f, t: f32) -> f32 {
  let v = lcBrickCoord(lvl, g.x, g.y, g.z);
  let b = v >> vec3u(3u);
  let bits = ucLow3dBricks[b.x + 32u * b.y + 1024u * b.z];
  let sub = (v >> vec3u(1u)) & vec3u(3u);
  let bit = sub.x + 4u * sub.y + 16u * sub.z;
  if ((bits[bit >> 5u] & (1u << (bit & 31u))) != 0u) { return 0.0; }

  let size = select(2.0, 8.0, all(bits == vec2u(0u)));
  let r = lc.anchorEast.w;
  let z = r + dot(lc.camRelAnchor.xyz + ray * t, lc.anchorUp.xyz);
  let pitch = lcLevelGeom(lvl).y * size;
  let c = lcLevelCenter(lvl).xy;
  let forward = select(vec2f(0), vec2f(1), rd.xy * r > g.xy * rd.z);
  let edge = c + (floor((g.xy - c) / pitch) + forward) * pitch;
  let dt = abs(edge - g.xy) * z / max(abs(rd.xy * r - edge * rd.z), vec2f(1e-5));
  var span = min(dt.x, dt.y);
  let zr = lcLevelCell(lvl).zw;
  let dz = lcWinSpan() / f32(zr.y - 1);
  let low = lcWinLo() + (floor(f32(i32(v.z) - zr.x) / size) * size - 0.5) * dz;
  for (var k = 0; k < 2; k++) {
    let roots = ucSphereRoots(ray, clamp(low + f32(k) * size * dz, lcWinLo(), lcWinHi()));
    if (roots.x >= t) { span = min(span, roots.x - t); }
    if (roots.y >= t) { span = min(span, roots.y - t); }
  }
  return span;
}

fn lcSkip(g: vec3f, rd: vec3f, ray: vec3f, t: f32, lvl: u32) -> f32 {
  var span = lcEmptySpan(lvl, g, rd, ray, t);
  if (span == 0.0) { return 0.0; }
  // Bound the jump at cascade transitions using exact projective gnomonic box intersections (Carbon P0-3 + P2-2).
  if (lvl > 0u) {
    let inner = lvl - 1u;
    let dInner = lcBoxBoundaryDist(g.xy, rd, ray, t, lcLevelCenter(inner).xy, lcLevelGeom(inner).x * LC_CASCADE_SAFE_MAX);
    span = min(span, dInner);
  }
  let ratio = lcSpanRatio(lvl, g.xy);
  if (lvl < 3u) {
    if (ratio >= LC_CASCADE_BLEND_START) {
      span = min(span, lcEmptySpan(lvl + 1u, g, rd, ray, t));
    } else {
      let dBlend = lcBoxBoundaryDist(g.xy, rd, ray, t, lcLevelCenter(lvl).xy, lcLevelGeom(lvl).x * LC_CASCADE_BLEND_START);
      span = min(span, dBlend);
    }
  }
  return span;
}

fn lcSkin(f: vec4f, footM: f32) -> f32 {
  // Crisp fluffy billow skin up close (7.5 m) AND structured non-soupy undersides (20 m) — kills Gaussian blur!
  return max(mix(20.0, 7.5, f.a * smoothstep(0.08, 0.45, f.b)), 1.05 * footM);
}

// V2' + V5': 1-tap directional wind-side projection in thin surface shell (skipped deep inside opaque cores curTrans < 0.34).
fn lcWindSide(g: vec3f, f: vec4f, footM: f32, curTrans: f32) -> f32 {
  let crown = f.a * smoothstep(0.04, 0.36, f.b);
  if (crown <= 0.10 || abs(f.r) >= 76.0 || footM >= 130.0 || curTrans < 0.34) { return 0.0; }
  let lvl = lcLevel(g.xy);
  let eps = max(44.0, 0.70 * select(48.0, lcLevelGeom(lvl).y, lvl < 4u));
  let wind = lc.windShear.xy;
  let dFwd = lcField(vec3f(g.xy + wind * eps, g.z)).r;
  let fade = (1.0 - smoothstep(85.0, 130.0, footM)) * (1.0 - smoothstep(42.0, 76.0, abs(f.r))) * smoothstep(0.34, 0.52, curTrans);
  return clamp((f.r - dFwd) / (0.85 * eps), -1.0, 1.0) * fade;
}

// V2': Asymmetric wind-shear skin — taut 6.5 m condensing cauliflower on upwind faces, soft 16-22 m wispy shear wake on downwind overhangs!
fn lcSkinAniso(f: vec4f, footM: f32, windSide: f32) -> f32 {
  let crown = f.a * smoothstep(0.08, 0.45, f.b);
  let upwindW = smoothstep(0.10, -0.75, windSide) * crown;
  let downwindW = smoothstep(-0.08, 0.78, windSide) * crown;
  let crownSkin = mix(mix(7.5, 6.5, upwindW), 20.0, downwindW);
  return max(mix(20.0, crownSkin, crown), 1.05 * footM);
}

// V1 Fast 2-stage domain-folded displacement for secondary near-shadow taps (aligns 1:1 with visible cauliflower lobes!).
fn lcSculptFast(g: vec3f, f: vec4f, footM: f32) -> f32 {
  let strength = lc.optics.y * (1.0 - smoothstep(55.0, 260.0, footM));
  if (strength <= 0.001 || abs(f.r) >= 128.0) { return 0.0; }
  let p = vec3f(g.xy + lc.airmassShift.xy, g.z);
  let lod0 = clamp(log2(max(1.0, footM / 4.4)), 0.0, 4.0);
  let lod1 = clamp(log2(max(1.0, footM / 1.7)), 0.0, 4.0);
  let crown = f.a * smoothstep(0.04, 0.36, f.b);
  let tex0 = textureSampleLevel(ucLow3dDetailTex, ucRepeatLinear, p / 560.0, lod0);
  let midW = 1.0 - smoothstep(26.0, 110.0, footM);
  let fold1 = vec3f(tex0.g - 0.5, tex0.b - 0.5, tex0.r - 0.5) * 46.0;
  let pf1 = p + fold1;
  let rot1 = vec3f(pf1.x * 0.80 - pf1.z * 0.60, pf1.y * 0.80 + pf1.z * 0.60, pf1.x * 0.60 + pf1.z * 0.80);
  let tex1 = select(vec4f(0.5), textureSampleLevel(ucLow3dDetailTex, ucRepeatLinear, rot1 / 210.0, lod1), midW > 0.01);
  let fineShell = 1.0 - smoothstep(24.0, 58.0, abs(f.r));
  let billowDisp =
    48.0 * (tex0.r * 2.0 - 1.0) +
    26.0 * midW * fineShell * (mix(tex1.r, tex1.g, 0.45) * 2.0 - 1.0);
  let wispDisp = (mix(tex0.b, tex1.b, 0.40 * midW * fineShell) - 0.54) * 46.0;
  let shellFade = 1.0 - smoothstep(76.0, 128.0, abs(f.r));
  return clamp(mix(wispDisp, billowDisp, crown) * shellFade * strength, -86.0, 86.0);
}

// V1 + V2' + V3' + V5': 3+1 cascaded UVW domain folding + wind anisotropy + Pannus skirts + transmittance-adaptive micro gating:
fn lcSculpt(g: vec3f, f: vec4f, footM: f32, windSide: f32, curTrans: f32) -> vec2f {
  let strength = lc.optics.y * (1.0 - smoothstep(55.0, 260.0, footM));
  if (strength <= 0.001 || abs(f.r) >= 128.0) { return vec2f(0.0, 1.0); }
  let p = vec3f(g.xy + lc.airmassShift.xy, g.z);
  let lod0 = clamp(log2(max(1.0, footM / 4.4)), 0.0, 4.0);
  let lod1 = clamp(log2(max(1.0, footM / 1.7)), 0.0, 4.0);
  let lod2 = clamp(log2(max(1.0, footM / 0.68)), 0.0, 4.0);

  let crown = f.a * smoothstep(0.04, 0.36, f.b);
  let upwindW = smoothstep(0.10, -0.75, windSide) * crown;
  let downwindW = smoothstep(-0.08, 0.78, windSide) * crown;
  let wind = lc.windShear.xy;
  let curl = textureSampleLevel(ucLow3dCurlTex, ucRepeatLinear, p / 960.0, lod0).rgb * 2.0 - 1.0;
  // Slightly stronger turbulent curl stretching on downwind leeward wakes, tighter on upwind condensing walls!
  let pwRaw = p + curl * (mix(16.0, 22.0, crown) * (1.0 - 0.20 * upwindW + 0.38 * downwindW));
  let pw = vec3f(pwRaw.xy - wind * (dot(pwRaw.xy, wind) * 0.32 * downwindW), pwRaw.z);

  // Stage 0: 560 m primary billow
  let tex0 = textureSampleLevel(ucLow3dDetailTex, ucRepeatLinear, pw / 560.0, lod0);

  // Stage 1: 210 m secondary lobe UVW-folded by Stage 0
  let midW = (1.0 - smoothstep(26.0, 110.0, footM)) * smoothstep(0.10, 0.24, curTrans);
  let fold1 = vec3f(tex0.g - 0.5, tex0.b - 0.5, tex0.r - 0.5) * 46.0;
  let pf1 = pw + fold1;
  let rot1 = vec3f(pf1.x * 0.80 - pf1.z * 0.60, pf1.y * 0.80 + pf1.z * 0.60, pf1.x * 0.60 + pf1.z * 0.80);
  let tex1 = select(vec4f(0.5), textureSampleLevel(ucLow3dDetailTex, ucRepeatLinear, rot1 / 210.0, lod1), midW > 0.01);

  // Stage 2: 82 m tertiary crease UVW-folded by Stage 1 (skip behind 72% opacity where micro-detail is invisible!)
  let microW = (1.0 - smoothstep(8.0, 34.0, footM)) * smoothstep(0.26, 0.44, curTrans);
  let fold2 = vec3f(tex1.b - 0.5, tex1.r - 0.5, tex1.g - 0.5) * 18.0;
  let pf2 = pw + fold2;
  let rot2 = vec3f(pf2.x * 0.60 + pf2.y * 0.80, -pf2.x * 0.80 + pf2.y * 0.60, pf2.z);
  let tex2 = select(vec4f(0.5), textureSampleLevel(ucLow3dDetailTex, ucRepeatLinear, rot2 / 82.0, lod2), microW > 0.01);

  // Stage 3: 34 m edge-only near-surface fringe (STRICTLY gated to |d| < 20 m && footM < 24 m && curTrans > 0.34!)
  var fringeDisp = 0.0;
  if (abs(f.r) < 20.0 && footM < 24.0 && curTrans > 0.34) {
    let lod3 = clamp(log2(max(1.0, footM / 0.28)), 0.0, 4.0);
    let fold3 = vec3f(tex2.g - 0.5, tex2.a - 0.5, tex2.b - 0.5) * 7.5;
    let tex3 = textureSampleLevel(ucLow3dDetailTex, ucRepeatLinear, (pw + fold3) / 34.0, lod3);
    let fringeW = (1.0 - smoothstep(10.0, 20.0, abs(f.r))) * (1.0 - smoothstep(6.0, 24.0, footM)) * smoothstep(0.34, 0.52, curTrans);
    fringeDisp = 5.5 * fringeW * (mix(tex3.g, tex3.a, 0.55 * downwindW) * 2.0 - 1.0);
  }

  let fineShell = 1.0 - smoothstep(24.0, 58.0, abs(f.r));
  let billowGain = 1.0 + 0.16 * upwindW - 0.26 * downwindW;
  let crispBillow =
    48.0 * (tex0.r * 2.0 - 1.0) +
    26.0 * midW * fineShell * (mix(tex1.r, tex1.g, 0.45 - 0.12 * upwindW) * 2.0 - 1.0) +
    12.5 * microW * fineShell * (tex2.g * 2.0 - 1.0) +
    fringeDisp;
  let leeFray =
    32.0 * (tex0.b - 0.52) +
    16.0 * midW * fineShell * (tex1.b - 0.50) +
    11.0 * microW * fineShell * (tex2.a - 0.50);
  let billowDisp = crispBillow * billowGain + leeFray * (0.58 * downwindW);

  // Soft rolling cotton undersides & connected wispy skirts
  var wispVal = 0.60;
  var wispDisp = 0.0;
  if (crown < 0.74) {
    let wProj = dot(pwRaw.xy, wind);
    let wispPos = vec3f(pwRaw.xy - wind * (wProj * 0.36), pwRaw.z);
    let wispTex = textureSampleLevel(ucLow3dDetailTex, ucRepeatLinear, wispPos / 520.0, lod0);
    let midWisp = mix(tex1.b, tex1.r, 0.32);
    let fineWisp = mix(tex2.b, tex2.a, 0.45);
    let baseWisp = mix(wispTex.b, wispTex.r, 0.25);
    wispVal = clamp(
      baseWisp * mix(1.0, 0.74 + 0.52 * midWisp, midW * fineShell) * mix(1.0, 0.84 + 0.32 * fineWisp, microW * fineShell),
      0.0, 1.0
    );
    wispDisp = (baseWisp - 0.54) * 46.0 + (wispVal - 0.52) * 20.0 * fineShell + 9.0 * midW * fineShell * (tex1.r * 2.0 - 1.0) + 0.45 * fringeDisp;
  }

  let shellFade = 1.0 - smoothstep(76.0, 128.0, abs(f.r));
  let pannusZone = (1.0 - smoothstep(0.03, 0.18, f.b)) * (1.0 - crown * 0.70);
  let pannusCarve = (tex2.a - 0.52) * 18.0 * microW * fineShell * pannusZone;
  let disp = clamp((mix(wispDisp, billowDisp, crown) + pannusCarve) * shellFade * strength, -86.0, 86.0);
  let baseZone = (1.0 - smoothstep(0.05, 0.34, f.b)) * (1.0 - crown * 0.55);
  let baseDens = mix(1.0, clamp(0.32 + 1.04 * wispVal, 0.28, 1.32), baseZone * strength);
  let leeDens = mix(1.0, clamp(0.42 + 0.86 * mix(tex0.b, tex2.a, 0.35 * microW), 0.36, 1.18), 0.62 * downwindW * fineShell * strength);
  return vec2f(disp, baseDens * leeDens);
}

// V4 + V5': Adaptive near-shadow taps (transmittance-gated 3 -> 2 -> 0 taps conserving optical depth & saving bandwidth!).
fn lcNearTauAndSlope(p: vec3f, gHere: vec3f, dHere: f32, dir: vec3f, footM: f32, curTrans: f32) -> vec2f {
  if (curTrans < 0.18) { return vec2f(0.0, 0.0); }
  let lvl = min(3u, lcLevel(gHere.xy));
  let baseNear = max(1.0, lc.airmassShift.w);
  var nearSpan = max(baseNear, 2.5 * lcLevelGeom(lvl).y);
  var shSkin = max(22.0, 0.45 * lcLevelGeom(lvl).y);
  if (lvl < 3u) {
    let cw = smoothstep(LC_CASCADE_BLEND_START, LC_CASCADE_SAFE_MAX, lcSpanRatio(lvl, gHere.xy));
    if (cw > 0.0) {
      nearSpan = mix(nearSpan, max(baseNear, 2.5 * lcLevelGeom(lvl + 1u).y), cw);
      shSkin = mix(shSkin, max(22.0, 0.45 * lcLevelGeom(lvl + 1u).y), cw);
    }
  }
  let nearScale = nearSpan / baseNear;
  var tau = 0.0;
  var slope = 0.0;
  let useDetailTap0 = lc.optics.y > 0.001 && footM < 110.0 && curTrans > 0.32;
  let useDetailTap1 = lc.optics.y > 0.001 && footM < 52.0 && curTrans > 0.58;
  let full3 = curTrans > 0.30;
  let tapCount = select(2u, 3u, full3);
  for (var j = 0u; j < tapCount; j++) {
    let distM = array(18.0f, 58.0f, 128.0f)[j] * nearScale;
    let w3 = array(26.0f, 52.0f, 82.0f)[j];
    let w2 = array(42.0f, 118.0f, 0.0f)[j];
    let weightM = select(w2, w3, full3) * nearScale;
    let g = lcWorldToGnomonic(p + dir * distM);
    let f = lcField(g);
    let tapSkin = max(shSkin, lcSkin(f, footM));
    var d = f.r;
    if (j == 0u && useDetailTap0) {
      d += lcSculptFast(g, f, footM);
      slope = clamp((dHere - d) / max(22.0, 1.15 * distM), -1.0, 1.0);
    } else if (j == 1u && useDetailTap1) {
      d += lcSculptFast(g, f, footM);
    }
    tau += weightM * f.g * smoothstep(-min(shSkin, max(20.0, tapSkin * 0.65)), tapSkin, d);
  }
  return vec2f(tau, slope);
}

fn lcNormal(p: vec3f, g: vec3f, d: f32, skin: f32, footM: f32, curTrans: f32, up: vec3f) -> vec3f {
  // Skip 4x 3D fetches in far L2/L3 cascades & opaque cores (curTrans < 0.22 -> smooth blend to up).
  if (d >= 2.2 * skin || curTrans < 0.22 || footM > 150.0) { return up; }
  let lvl = lcLevel(g.xy);
  let voxel = select(48.0, lcLevelGeom(lvl).y, lvl < 4u);
  let eps = max(0.60 * voxel, 0.55 * skin);
  let taps = array(vec3f(1, -1, -1), vec3f(-1, -1, 1), vec3f(-1, 1, -1), vec3f(1, 1, 1));
  var n = vec3f(0);
  for (var j = 0u; j < 4u; j++) {
    let gp = lcWorldToGnomonic(p + taps[j] * eps);
    n -= taps[j] * lcField(gp).r;
  }
  let len = length(n);
  if (len < 0.001) { return up; }
  let farFade = smoothstep(150.0, 85.0, footM) * smoothstep(0.22, 0.36, curTrans);
  let blended = mix(up, mix(n / len, up, smoothstep(0.0, 2.2 * skin, d)), farFade);
  let bLen = length(blended);
  return select(up, blended / bLen, bLen > 1e-4);
}

// The shared table uses 0.48 eccentricity decay. Evaluate the low3d 0.56 series once per ray.
fn lcPhases(mu: f32) -> vec4f {
  var phases = vec4f(0);
  var c = 1.0;
  for (var j = 0u; j < 4u; j++) {
    let hg = mzHenyeyGreensteinPhase(0.92 * c, mu);
    let dr = mzDrainePhase(mu, 0.55567 * c, 21.9955);
    phases[j] = mix(mix(hg, dr, 0.52), mzHenyeyGreensteinPhase(-0.34 * c, mu), 0.18);
    c *= 0.56;
  }
  return phases;
}

fn lcTransmittance(h: f32, mu: f32) -> vec3f {
  let r = uc.planet.x + h;
  let top = uc.planet.y;
  let rho = sqrt(h * (2.0 * uc.planet.x + h));
  let horizon = -rho / r;
  let limb = smoothstep(horizon - 0.0038, horizon + 0.0055, mu);
  let b = r * max(mu, horizon + 0.0004);
  let d = sqrt(b * b + (top - r) * (top + r)) - b;
  let bigH = sqrt((top - uc.planet.x) * (top + uc.planet.x));
  let uv = vec2f((d - (top - r)) / (rho + bigH - (top - r)), rho / bigH);
  let dims = vec2f(textureDimensions(ucLow3dTransTex));
  return limb * textureSampleLevel(ucLow3dTransTex, ucClampLinear, mzHalfTexelUv2(uv, dims), 0.0).rgb;
}

fn lcFlux() -> vec3f {
  if (lc.optics.w > 0.5) { return uc.sunColor.rgb * uc.sunDirLux.w; }
  if (UC_LOW3D_ENABLE_LUNAR) { return uc.moonColor.rgb * uc.moonDirLux.w; }
  return vec3f(0);
}

fn lcSource(p: vec3f, g: vec3f, d: f32, hf: f32, skin: f32, footM: f32, curTrans: f32, light: vec4f, phases: vec4f) -> vec3f {
  let dir = lcPrimaryDir();
  let up = ucUnitUpAt(p);
  let n = lcNormal(p, g, d, skin, footM, curTrans, up);
  let side = clamp(0.5 + 0.5 * dot(n, dir - up * dot(dir, up)), 0.0, 1.0);
  let sky = ucLow3dSkyAmb;
  let hor = mix(sky.lHorAnti.rgb, sky.lHorSun.rgb, side);
  let vertical = dot(n, up);

  // Orthogonal 80 m dual Eddington zenith AO (Carbon P0-2 + P1-2 + AllWeatherJS #3):
  // `light.g` integrates far-field zenith [80 m, 3400 m] C1-smoothly; 1-tap `p + 40 m * up` supplies exact near-ceiling [0, 80 m]
  // with reciprocal additivity 1 / (1 / light.g + 0.13 * tauCeil) — ZERO double darkening & ZERO cloud-top Z-slice kink!
  var tZen = light.g;
  if (curTrans > 0.24 && footM < 190.0) {
    let fCeil = lcField(lcWorldToGnomonic(p + up * 40.0));
    let tauCeil = fCeil.g * smoothstep(-22.0, 22.0, fCeil.r) * 80.0;
    tZen = 1.0 / (1.0 / max(0.08, light.g) + 0.13 * tauCeil);
  }

  // V3' + V5': Cool slate water-vapor belly tint scaled by sun elevation (rich cool slate at noon, pure warm taupe at sunset -> zero magenta clash!).
  let muSun = dot(up, dir);
  let sunHighW = smoothstep(0.04, 0.26, muSun);
  let bellyOcc = (1.0 - tZen) * (0.45 + 0.55 * smoothstep(0.30, -0.55, vertical)) * (1.0 - smoothstep(0.08, 0.52, hf));
  let bellyTint = mix(vec3f(1.0), vec3f(0.80, 0.89, 1.05), clamp(bellyOcc * 0.82 * sunHighW, 0.0, 0.72));

  let ambient = (
    sky.lZen.rgb * tZen * (0.28 + 0.50 * max(0.0, vertical)) +
    hor * light.b * (0.58 * (1.0 - 0.44 * abs(vertical))) +
    sky.eGnd.rgb * light.a * (0.16 + 0.36 * max(0.0, -vertical))
  ) * bellyTint;
  let near = lcNearTauAndSlope(p, g, d, dir, footM, curTrans);
  let tau = light.r + near.x;
  let prob = sqrt(clamp(d / (0.65 * skin + 24.0), 0.0, 1.0));
  let probSoft = mix(0.36, 1.0, prob);
  let order0W = mix(1.0, 0.72, smoothstep(0.35, 0.92, prob));
  let orders = vec4f(order0W, probSoft * 0.68, probSoft * 0.68 * 0.68, probSoft * 0.68 * 0.68 * 0.68);
  let beer = exp(-tau * vec4f(1.0, 0.46, 0.46 * 0.46, 0.46 * 0.46 * 0.46));
  let directLow = phases.x * orders.x * beer.x + phases.y * orders.y * beer.y;
  let directHigh = phases.z * orders.z * beer.z + phases.w * orders.w * beer.w;
  let macroSun = dot(n, dir);
  let detailW = 0.68 * smoothstep(140.0, 18.0, footM);
  let sunDot = mix(macroSun, near.y, detailW);
  let sunFace = 0.28 + 0.72 * clamp(sunDot * 0.5 + 0.5, 0.0, 1.0);
  let isoDiff = (0.260 * MZ_INV_PI) * 0.36 * sunFace * probSoft * exp(-tau * 0.17);
  // V5': Spectral decoupling of deep multiple scattering — preserves pure golden 1st/2nd-order sunset rims while warming/neutralizing
  // deep shadow paths so sunset dark cloud bellies transition cleanly from gold -> warm taupe -> slate with ZERO rose/magenta fringe!
  let sunTrans = lcTransmittance(g.z, muSun);
  let sunLuma = dot(sunTrans, vec3f(0.2126, 0.7152, 0.0722));
  let deepNeu = clamp(0.34 + 0.46 * smoothstep(1.5, 9.0, tau), 0.0, 0.80);
  let sunTransHigh = mix(sunTrans, vec3f(sunLuma) * vec3f(1.04, 1.01, 0.94), deepNeu);
  let directRgb = sunTrans * directLow + sunTransHigh * (directHigh + isoDiff) * mix(vec3f(1.0), bellyTint, 0.45);
  return ambient * uc.cloudDetail.w + lcFlux() * directRgb * uc.cloudDetail.z;
}

fn lcAirDensity(h: f32) -> vec3f {
  if (h > (uc.planet.y - uc.planet.x) * 0.001 || h < -0.001) { return vec3f(0); }
  let oz = uc.ozoneProfile.xyz;
  let o = max(0.0, min((h - oz.x) / (oz.y - oz.x), (oz.z - h) / (oz.z - oz.y)));
  return vec3f(exp(vec2f(-1000.0 * h) / uc.planet.zw), o);
}

fn lcExt(v: vec3f) -> vec3f {
  return uc.rayleigh.rgb * v.x + uc.mieExtinction.rgb * v.y + uc.ozoneExtinction.rgb * v.z;
}

struct lcAir {
  radiance: vec3f,
  trans: vec3f,
};

fn lcAerial(uv: vec2f, ray: vec3f, t: f32) -> lcAir {
  let km = t * 0.001;
  let limit = uc.mieScatter.w;
  let dims = vec3f(textureDimensions(ucV2AerialTex));
  let uvw = mzHalfTexelUv3(vec3f(uv, sqrt(min(1.0, km / limit))), dims);
  var radiance = textureSampleLevel(ucV2AerialTex, ucClampLinear, uvw, 0.0).rgb * uc.mieExtinction.w;
  let avg = 0.25 * lcAirDensity(uc.cameraUp.w * 0.001) +
    0.45 * lcAirDensity(ucHeightAt(ray * (0.35 * t)) * 0.001) +
    0.30 * lcAirDensity(ucHeightAt(ray * (0.85 * t)) * 0.001);
  var trans = exp(-lcExt(avg) * min(km, limit));
  if (km > limit) {
    let ds = (km - limit) * 0.25;
    let dir = lcPrimaryDir();
    let cosT = dot(ray, dir);
    for (var j = 0; j < 4; j++) {
      let p = ray * ((limit + (f32(j) + 0.5) * ds) * 1000.0);
      let h = max(0.0, ucHeightAt(p));
      let density = lcAirDensity(h * 0.001);
      let ext = lcExt(density);
      let mu = dot(ucUnitUpAt(p), dir);
      let msUv = vec2f(0.5 + 0.5 * sign(mu) * sqrt(abs(mu)), sqrt(h / (uc.planet.y - uc.planet.x)));
      let inset = mzHalfTexelUv2(msUv, vec2f(textureDimensions(ucLow3dAtmoSmallTex)));
      let ms = textureSampleLevel(ucLow3dAtmoSmallTex, ucClampLinear, inset, 0, 0.0).rgb;
      let r = uc.rayleigh.rgb * density.x;
      let m = uc.mieScatter.rgb * density.y;
      let phase = r * mzRayleighPhase(cosT) + m * mzCornetteShanksPhase(uc.rayleigh.w, cosT);
      radiance += trans * lcFlux() * (phase * lcTransmittance(h, mu) + (r + m) * ms) * atm_sourceIntegral(ext, ds);
      trans *= exp(-ext * ds);
    }
  }
  return lcAir(radiance, trans);
}

fn lcJitter(px: vec2u) -> f32 {
  let idx = ((u32(uc.phase.w) & 63u) << 14u) | ((px.y & 127u) << 7u) | (px.x & 127u);
  let word = ucLow3dStbnBuf[idx >> 2u];
  return (f32((word >> ((idx & 3u) * 8u)) & 255u) + 0.5) / 256.0;
}

@fragment
fn ucLow3dMarchFragmentMain(@builtin(position) pos: vec4f) -> lcMarchResult {
  let fullPixel = min(floor(pos.xy) * uc.phase.z + uc.phase.xy, uc.viewport.xy - 1.0) + 0.5;
  let ray = ucPixelRay(fullPixel).dirMapped;
  // Two-interval ground-clipped shell traversal over dynamic active Z-window [lcWinLo, lcWinHi] (Carbon P0-2 + P1-3).
  let intervals = lcShellIntervals(ray, lcWinLo(), lcWinHi());
  let opaqueLimit = min(uc.shell.w, ucV2OpaqueDepthDistance(fullPixel));
  let mode = u32(lc.optics.z + 0.5);
  let rd = lcBasis(ray);
  let jitter = lcJitter(vec2u(fullPixel));
  let phases = lcPhases(clamp(dot(ray, lcPrimaryDir()), -1.0, 1.0));
  var trans = 1.0;
  var lum = vec3f(0);
  var front = -1.0;
  var airT = -501.0;
  var air = lcAir(vec3f(0), vec3f(1));
  var stepBudget = 1536u;

  for (var segIdx = 0u; segIdx < 2u && trans > 0.008 && stepBudget > 0u; segIdx++) {
    var curT = select(intervals.z, intervals.x, segIdx == 0u);
    let endM = min(select(intervals.w, intervals.y, segIdx == 0u), opaqueLimit);
    if (endM <= curT) { continue; }

    var coarseAir = true;
    for (; stepBudget > 0u && curT < endM && trans > 0.008; stepBudget--) {
      let start = lcWorldToGnomonic(ray * curT);
      let lvl = lcLevel(start.xy);
      if (lvl == 4u) {
        let dOuter = lcBoxBoundaryDist(start.xy, rd, ray, curT, lcLevelCenter(3u).xy, lcLevelGeom(3u).x * LC_CASCADE_SAFE_MAX);
        curT += max(1.0, min(endM - curT, dOuter + 0.25));
        coarseAir = true;
        continue;
      }
      let skip = lcSkip(start, rd, ray, curT, lvl);
      if (skip > 0.1) {
        curT += skip + 0.0625;
        coarseAir = true;
        continue;
      }
      let footM = max(1.0, curT * uc.mapScale.w);
      let radial = abs(dot(ray, ucUnitUpAt(ray * curT)));
      // Smoothly interpolate step stride across cascade blend [0.85, 0.985] while decoupling march dt from tight active Z-windows!
      let invRadial = 1.0 / max(0.01, radial);
      let dzStride0 = max(54.0, lcWinSpan() * lcLevelGeom(lvl).w);
      let stride0 = min(lcLevelGeom(lvl).y, dzStride0 * invRadial);
      var stride = stride0;
      if (lvl < 3u) {
        let cw = smoothstep(LC_CASCADE_BLEND_START, LC_CASCADE_SAFE_MAX, lcSpanRatio(lvl, start.xy));
        if (cw > 0.0) {
          let dzStride1 = max(54.0, lcWinSpan() * lcLevelGeom(lvl + 1u).w);
          let stride1 = min(lcLevelGeom(lvl + 1u).y, dzStride1 * invRadial);
          stride = mix(stride0, stride1, cw);
        }
      }
      // Smoothly widen interior steps once the front 54% opacity shell is integrated (zero surface quality loss!).
      let coreStepBoost = mix(1.0, 2.35, smoothstep(0.46, 0.06, trans));
      let dt = min(
        endM - curT,
        max(16.0, min(0.68 * stride, 22.0 + 1.25 * footM)) * coreStepBoost * select(1.0, 1.4, UC_LOW3D_LOW_TIER)
      );
      // V5' Unbiased deterministic clear-air coarse search (Carbon P0-1 compliant — evaluates deterministic `start` BEFORE jitter!).
      // Latches `coarseAir = false` upon approaching cloud shell so zero extra `lcField(start)` taps are paid inside halo or cloud!
      let maxSculptReach = 86.0 * lc.optics.y * (1.0 - smoothstep(55.0, 260.0, footM));
      if (coarseAir) {
        let fDet = lcField(start);
        let safeMargin = 46.0 + maxSculptReach;
        if (fDet.r < -(safeMargin + dt * 1.15)) {
          let safeJump = (-fDet.r - safeMargin) * 0.65;
          if (safeJump > dt * 0.6) {
            curT += min(endM - curT, safeJump);
            continue;
          }
        }
        coarseAir = false;
      }
      // Unbiased stratified Monte Carlo: NEVER mutate `curT` based on a post-jitter sample (Carbon P0-1)!
      let t = curT + dt * jitter;
      curT += dt;
      let p = ray * t;
      let g = lcWorldToGnomonic(p);
      if (lcSpanRatio(3u, g.xy) >= LC_CASCADE_SAFE_MAX) { continue; }
      let f = lcField(g);
      // Exact zero-loss halo fast-reject tightly tracks effective sculpt reach by distance (`-44 m` far/white-clay, `-130 m` near).
      let haloCutoff = -(44.0 + maxSculptReach);
      if (f.g <= 0.0 || f.r < haloCutoff) { continue; }
      var d = f.r;
      var densMod = 1.0;
      var skin = max(18.0, 1.2 * footM);
      if (mode == 0u) {
        let windSide = select(0.0, lcWindSide(g, f, footM, trans), lc.optics.y > 0.001);
        skin = lcSkinAniso(f, footM, windSide);
        let sc = lcSculpt(g, f, footM, windSide, trans);
        d += sc.x;
        densMod = sc.y;
      }
      // Omnidirectional step-span smoothing covers BOTH flat cloud tops (spanZ) and vertical canyon cliffs (0.48 * dt)!
      let spanZ = length(vec2f(radial * dt, footM * sqrt(max(0.0, 1.0 - radial * radial))));
      let effSkin = max(skin, max(0.55 * spanZ, 0.48 * dt));
      let negSkin = min(max(20.0, 0.45 * effSkin), 42.0);
      let covProb = smoothstep(-negSkin, effSkin, d);
      if (covProb <= 0.0) { continue; }
      var sigma = f.g * densMod * covProb;
      // 1-line Jensen clumping extinction on far L2/L3 cascades (Solar-System #2): keeps distant broken cumulus airy & luminous!
      if (footM > 80.0 && covProb < 0.999) {
        let farW = smoothstep(80.0, 320.0, footM) * (1.0 - 0.65 * lc.meteoA.z);
        let ell = clamp(footM * 0.45, 40.0, 360.0) * farW;
        if (ell > 1.0) {
          sigma = -log(max(1e-6, 1.0 - covProb * (1.0 - exp(-f.g * densMod * ell)))) / ell;
        }
      }
      if (sigma <= 0.0) { continue; }
      let light = lcLight(g);
      var source: vec3f;
      if (mode == 1u) {
        source = vec3f(0.18 + 0.68 * exp(-light.r * 0.75) + 0.24 * light.g) * (0.48 * uc.mieExtinction.w);
      } else if (mode == 2u) {
        source = vec3f(clamp(light.r / 8.0, 0.0, 1.0), light.g, f.a) * (0.55 * uc.mieExtinction.w);
      } else {
        if (t - airT >= 500.0) {
          air = lcAerial(fullPixel / uc.viewport.xy, ray, t);
          airT = t;
        }
        source = lcSource(p, g, d, f.b, effSkin, footM, trans, light, phases) * air.trans + air.radiance;
      }
      let alpha = 1.0 - exp(-sigma * dt);
      lum += trans * alpha * source;
      trans *= 1.0 - alpha;
      if (front < 0.0 && 1.0 - trans >= 0.02) { front = t; }
    }
  }
  let opacity = clamp(1.0 - trans, 0.0, 1.0);
  if (opacity <= 1e-4) {
    return lcMarchResult(vec4f(0.0), -1.0);
  }
  // Match MapZeta rgba16float scaled HDR radiance convention (Composite multiplies back by uc.mieExtinction.w!).
  let scaledLum = max(vec3f(0.0), lum / max(1e-6, uc.mieExtinction.w));
  return lcMarchResult(vec4f(scaledLum, opacity), front);
}
