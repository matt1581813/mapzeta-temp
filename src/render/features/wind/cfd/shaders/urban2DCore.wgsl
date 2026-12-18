// MapZeta UrbanWind2D — Advection, Divergence, and Projection (WebGPU 1.0 Core, 6 storage buffers).
struct Urban2DParams {
  // x: N (256), y: levelN, z: coarseN, w: flags (bit0 = parity)
  dims: vec4u,
  // x: cellSizeM (h), y: dt (s), z: omega, w: spongeStrength
  step: vec4f,
  // x: parentWindEastMps, y: parentWindNorthMps, z: inflowLayers, w: outflowLayers
  wind: vec4f,
  // x: reserved, y: maxSpeedMps, z: reserved, w: reserved
  limits: vec4f,
}

@group(0) @binding(0) var<uniform> sp: Urban2DParams;
@group(0) @binding(1) var<storage, read> uIn: array<f32>;
@group(0) @binding(2) var<storage, read> vIn: array<f32>;
@group(0) @binding(3) var<storage, read> solid: array<u32>;
@group(0) @binding(4) var<storage, read_write> uOut: array<f32>;
@group(0) @binding(5) var<storage, read_write> vOut: array<f32>;
@group(0) @binding(6) var<storage, read_write> rhsBuf: array<f32>;
@group(0) @binding(7) var<storage, read_write> phiBuf: array<f32>;

fn c2Idx(x: u32, y: u32, n: u32) -> u32 { return y * n + x; }
fn u2Idx(x: u32, y: u32, n: u32) -> u32 { return y * (n + 1u) + x; }
fn v2Idx(x: u32, y: u32, n: u32) -> u32 { return y * n + x; }

fn isSolid2D(ix: i32, iy: i32, ni: i32) -> bool {
  if (ix < 0 || iy < 0 || ix >= ni || iy >= ni) {
    return false;
  }
  return solid[c2Idx(u32(ix), u32(iy), u32(ni))] != 0u;
}

fn sampleU2D(p: vec2f, n: u32) -> f32 {
  let nf = f32(n);
  let gx = clamp(p.x, 0.0, nf);
  let gy = clamp(p.y - 0.5, 0.0, nf - 1.0);
  let x0 = u32(floor(gx));
  let y0 = u32(floor(gy));
  let x1 = min(x0 + 1u, n);
  let y1 = min(y0 + 1u, n - 1u);
  let fx = gx - f32(x0);
  let fy = gy - f32(y0);
  let c00 = uIn[u2Idx(x0, y0, n)];
  let c10 = uIn[u2Idx(x1, y0, n)];
  let c01 = uIn[u2Idx(x0, y1, n)];
  let c11 = uIn[u2Idx(x1, y1, n)];
  return mix(mix(c00, c10, fx), mix(c01, c11, fx), fy);
}

fn sampleV2D(p: vec2f, n: u32) -> f32 {
  let nf = f32(n);
  let gx = clamp(p.x - 0.5, 0.0, nf - 1.0);
  let gy = clamp(p.y, 0.0, nf);
  let x0 = u32(floor(gx));
  let y0 = u32(floor(gy));
  let x1 = min(x0 + 1u, n - 1u);
  let y1 = min(y0 + 1u, n);
  let fx = gx - f32(x0);
  let fy = gy - f32(y0);
  let c00 = vIn[v2Idx(x0, y0, n)];
  let c10 = vIn[v2Idx(x1, y0, n)];
  let c01 = vIn[v2Idx(x0, y1, n)];
  let c11 = vIn[v2Idx(x1, y1, n)];
  return mix(mix(c00, c10, fx), mix(c01, c11, fx), fy);
}

fn traceBack2D(p0: vec2f, dtOverH: f32, n: u32) -> vec2f {
  let v0 = vec2f(sampleU2D(p0, n), sampleV2D(p0, n));
  let pMid = p0 - 0.5 * dtOverH * v0;
  let vMid = vec2f(sampleU2D(pMid, n), sampleV2D(pMid, n));
  var pBack = p0 - dtOverH * vMid;
  let ni = i32(n);
  if (isSolid2D(i32(floor(pBack.x)), i32(floor(pBack.y)), ni)) {
    pBack = mix(p0, pBack, 0.35);
    if (isSolid2D(i32(floor(pBack.x)), i32(floor(pBack.y)), ni)) {
      pBack = p0;
    }
  }
  return pBack;
}

fn sponge2D(val: f32, bgVal: f32, p: vec2f, nf: f32) -> f32 {
  let wx = sp.wind.x;
  let wy = sp.wind.y;
  let inL = sp.wind.z;
  let outL = sp.wind.w;
  var wRel = 0.0;
  if (p.x < inL && wx >= 0.0) { wRel = max(wRel, smoothstep(inL, 0.0, p.x) * 0.25); }
  if (p.x > nf - outL && wx > 0.0) { wRel = max(wRel, smoothstep(nf - outL, nf, p.x) * 0.05); }
  if (p.x > nf - inL && wx < 0.0) { wRel = max(wRel, smoothstep(nf - inL, nf, p.x) * 0.25); }
  if (p.x < outL && wx < 0.0) { wRel = max(wRel, smoothstep(outL, 0.0, p.x) * 0.05); }
  if (p.y < inL && wy >= 0.0) { wRel = max(wRel, smoothstep(inL, 0.0, p.y) * 0.25); }
  if (p.y > nf - outL && wy > 0.0) { wRel = max(wRel, smoothstep(nf - outL, nf, p.y) * 0.05); }
  if (p.y > nf - inL && wy < 0.0) { wRel = max(wRel, smoothstep(nf - inL, nf, p.y) * 0.25); }
  if (p.y < outL && wy < 0.0) { wRel = max(wRel, smoothstep(outL, 0.0, p.y) * 0.05); }
  return mix(val, bgVal, clamp(wRel * sp.step.w, 0.0, 0.5));
}

@compute @workgroup_size(8, 8, 1)
fn advectU2D(@builtin(global_invocation_id) gid: vec3u) {
  let n = sp.dims.x;
  if (gid.x > n || gid.y >= n) { return; }
  let idx = u2Idx(gid.x, gid.y, n);
  let ni = i32(n);
  let wx = sp.wind.x;
  if (gid.x == 0u) {
    if (wx >= 0.0) {
      uOut[idx] = wx;
    } else {
      let c = max(abs(wx), 4.0) * sp.step.y / sp.step.x;
      uOut[idx] = min(0.0, (uIn[idx] + c * uIn[u2Idx(1u, gid.y, n)]) / (1.0 + c));
    }
    return;
  }
  if (gid.x == n) {
    if (wx <= 0.0) {
      uOut[idx] = wx;
    } else {
      let c = max(abs(wx), 4.0) * sp.step.y / sp.step.x;
      uOut[idx] = max(0.0, (uIn[idx] + c * uIn[u2Idx(n - 1u, gid.y, n)]) / (1.0 + c));
    }
    return;
  }
  let ix = i32(gid.x);
  let iy = i32(gid.y);
  if (isSolid2D(ix - 1, iy, ni) || isSolid2D(ix, iy, ni)) {
    uOut[idx] = 0.0;
    return;
  }
  if ((sp.dims.w & 2u) != 0u) {
    uOut[idx] = clamp(wx, -sp.limits.y, sp.limits.y);
    return;
  }
  let p0 = vec2f(f32(gid.x), f32(gid.y) + 0.5);
  let pBack = traceBack2D(p0, sp.step.y / sp.step.x, n);
  let lim = sp.limits.y;
  uOut[idx] = clamp(sponge2D(sampleU2D(pBack, n), wx, p0, f32(n)), -lim, lim);
}

@compute @workgroup_size(8, 8, 1)
fn advectV2D(@builtin(global_invocation_id) gid: vec3u) {
  let n = sp.dims.x;
  if (gid.x >= n || gid.y > n) { return; }
  let idx = v2Idx(gid.x, gid.y, n);
  let ni = i32(n);
  let wy = sp.wind.y;
  if (gid.y == 0u) {
    if (wy >= 0.0) {
      vOut[idx] = wy;
    } else {
      let c = max(abs(wy), 4.0) * sp.step.y / sp.step.x;
      vOut[idx] = min(0.0, (vIn[idx] + c * vIn[v2Idx(gid.x, 1u, n)]) / (1.0 + c));
    }
    return;
  }
  if (gid.y == n) {
    if (wy <= 0.0) {
      vOut[idx] = wy;
    } else {
      let c = max(abs(wy), 4.0) * sp.step.y / sp.step.x;
      vOut[idx] = max(0.0, (vIn[idx] + c * vIn[v2Idx(gid.x, n - 1u, n)]) / (1.0 + c));
    }
    return;
  }
  let ix = i32(gid.x);
  let iy = i32(gid.y);
  if (isSolid2D(ix, iy - 1, ni) || isSolid2D(ix, iy, ni)) {
    vOut[idx] = 0.0;
    return;
  }
  if ((sp.dims.w & 2u) != 0u) {
    vOut[idx] = clamp(wy, -sp.limits.y, sp.limits.y);
    return;
  }
  let p0 = vec2f(f32(gid.x) + 0.5, f32(gid.y));
  let pBack = traceBack2D(p0, sp.step.y / sp.step.x, n);
  let lim = sp.limits.y;
  vOut[idx] = clamp(sponge2D(sampleV2D(pBack, n), wy, p0, f32(n)), -lim, lim);
}

@compute @workgroup_size(8, 8, 1)
fn computeDivergence2D(@builtin(global_invocation_id) gid: vec3u) {
  let n = sp.dims.x;
  if (gid.x >= n || gid.y >= n) { return; }
  let cid = c2Idx(gid.x, gid.y, n);
  phiBuf[cid] = 0.0;
  if (solid[cid] != 0u) {
    rhsBuf[cid] = 0.0;
    return;
  }
  let uR = uOut[u2Idx(gid.x + 1u, gid.y, n)];
  let uL = uOut[u2Idx(gid.x, gid.y, n)];
  let vT = vOut[v2Idx(gid.x, gid.y + 1u, n)];
  let vB = vOut[v2Idx(gid.x, gid.y, n)];
  rhsBuf[cid] = (uR - uL + vT - vB) * sp.step.x;
}

@compute @workgroup_size(8, 8, 1)
fn projectU2D(@builtin(global_invocation_id) gid: vec3u) {
  let n = sp.dims.x;
  if (gid.x > n || gid.y >= n) { return; }
  let idx = u2Idx(gid.x, gid.y, n);
  if (gid.x == 0u || gid.x == n) { return; }
  let leftCid = c2Idx(gid.x - 1u, gid.y, n);
  let rightCid = c2Idx(gid.x, gid.y, n);
  if (solid[leftCid] != 0u || solid[rightCid] != 0u) {
    uOut[idx] = 0.0;
    return;
  }
  let invH = 1.0 / sp.step.x;
  let lim = sp.limits.y;
  uOut[idx] = clamp(uOut[idx] - (phiBuf[rightCid] - phiBuf[leftCid]) * invH, -lim, lim);
}

@compute @workgroup_size(8, 8, 1)
fn projectV2D(@builtin(global_invocation_id) gid: vec3u) {
  let n = sp.dims.x;
  if (gid.x >= n || gid.y > n) { return; }
  let idx = v2Idx(gid.x, gid.y, n);
  if (gid.y == 0u || gid.y == n) { return; }
  let botCid = c2Idx(gid.x, gid.y - 1u, n);
  let topCid = c2Idx(gid.x, gid.y, n);
  if (solid[botCid] != 0u || solid[topCid] != 0u) {
    vOut[idx] = 0.0;
    return;
  }
  let invH = 1.0 / sp.step.x;
  let lim = sp.limits.y;
  vOut[idx] = clamp(vOut[idx] - (phiBuf[topCid] - phiBuf[botCid]) * invH, -lim, lim);
}
