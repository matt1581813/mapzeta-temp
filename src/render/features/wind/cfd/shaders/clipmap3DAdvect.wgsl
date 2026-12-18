// MapZeta ClipmapWind3D — RK2 Semi-Lagrangian Advection + One-Way L1->L0 Boundary Coupling + Local Vortex Body Source.
// WebGPU 1.0 Core compliant: 7 storage buffers in @group(0), 1 sampler + 1 3D Atlas texture in @group(1) for L1->L0 boundary sampling.

struct Clipmap3DAdvectParams {
  // 0x00: x=nx, y=ny, z=nz, w=flags (bit0=useL1Boundary, bit1=vortexEnabled, bit2=isMicroburst)
  dims: vec4u,
  // 0x10: x=hx, y=hy, z=hz, w=dt (s)
  cellDt: vec4f,
  // 0x20: xyz=gridMinEnu (m), w=groundOffsetM
  gridMinGround: vec4f,
  // 0x30: xyz=parentWindEnu (m/s), w=spongeStrength
  parentWind: vec4f,
  // 0x40: xyz=eastEcef, w=maxSpeedMps
  eastMaxSpd: vec4f,
  // 0x50: xyz=northEcef, w=ablAlpha
  northAbl: vec4f,
  // 0x60: xyz=upEcef, w=refHeightM
  upRefH: vec4f,
  // 0x70: xyz=l1MinEnu (m), w=atlasSplitNz0 (80.0)
  l1MinSplit: vec4f,
  // 0x80: xyz=l1InvExtent (1/Lx1, 1/Ly1, 1/Lz1), w=atlasTotalNz (128.0)
  l1InvTotal: vec4f,
  // 0x90: xyz=vortexCenterEnu (m), w=vortexCoreRadiusM
  vortexCenterCore: vec4f,
  // 0xA0: x=peakTangentialMps, y=outerRadiusM, z=ceilingHeightM, w=inflowMps
  vortexKinematics: vec4f,
  // 0xB0: x=updraftMps, y=spinSign, z=relaxRate (dt/tau), w=reserved
  vortexVertical: vec4f,
}

@group(0) @binding(0) var<uniform> sp: Clipmap3DAdvectParams;
@group(0) @binding(1) var<storage, read> uIn: array<f32>;
@group(0) @binding(2) var<storage, read> vIn: array<f32>;
@group(0) @binding(3) var<storage, read> wIn: array<f32>;
@group(0) @binding(4) var<storage, read> solid: array<u32>;
@group(0) @binding(5) var<storage, read_write> uOut: array<f32>;
@group(0) @binding(6) var<storage, read_write> vOut: array<f32>;
@group(0) @binding(7) var<storage, read_write> wOut: array<f32>;

@group(1) @binding(0) var l1Sampler: sampler;
@group(1) @binding(1) var l1AtlasTex: texture_3d<f32>;

fn c3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * ny + y) * nx + x; }
fn u3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * ny + y) * (nx + 1u) + x; }
fn v3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * (ny + 1u) + y) * nx + x; }
fn w3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * ny + y) * nx + x; }

fn isSolid3D(ix: i32, iy: i32, iz: i32, nx: i32, ny: i32, nz: i32) -> bool {
  if (iz < 0) { return true; } // Impermeable ground plane z = 0
  if (ix < 0 || iy < 0 || ix >= nx || iy >= ny || iz >= nz) { return false; }
  return solid[c3Idx(u32(ix), u32(iy), u32(iz), u32(nx), u32(ny))] != 0u;
}

fn sampleU3D(p: vec3f, nx: u32, ny: u32, nz: u32) -> f32 {
  let gx = clamp(p.x, 0.0, f32(nx));
  let gy = clamp(p.y - 0.5, 0.0, f32(ny) - 1.0);
  let gz = clamp(p.z - 0.5, 0.0, f32(nz) - 1.0);
  let x0 = u32(floor(gx)); let y0 = u32(floor(gy)); let z0 = u32(floor(gz));
  let x1 = min(x0 + 1u, nx); let y1 = min(y0 + 1u, ny - 1u); let z1 = min(z0 + 1u, nz - 1u);
  let fx = gx - f32(x0); let fy = gy - f32(y0); let fz = gz - f32(z0);
  let c000 = uIn[u3Idx(x0, y0, z0, nx, ny)]; let c100 = uIn[u3Idx(x1, y0, z0, nx, ny)];
  let c010 = uIn[u3Idx(x0, y1, z0, nx, ny)]; let c110 = uIn[u3Idx(x1, y1, z0, nx, ny)];
  let c001 = uIn[u3Idx(x0, y0, z1, nx, ny)]; let c101 = uIn[u3Idx(x1, y0, z1, nx, ny)];
  let c011 = uIn[u3Idx(x0, y1, z1, nx, ny)]; let c111 = uIn[u3Idx(x1, y1, z1, nx, ny)];
  return mix(
    mix(mix(c000, c100, fx), mix(c010, c110, fx), fy),
    mix(mix(c001, c101, fx), mix(c011, c111, fx), fy),
    fz
  );
}

fn sampleV3D(p: vec3f, nx: u32, ny: u32, nz: u32) -> f32 {
  let gx = clamp(p.x - 0.5, 0.0, f32(nx) - 1.0);
  let gy = clamp(p.y, 0.0, f32(ny));
  let gz = clamp(p.z - 0.5, 0.0, f32(nz) - 1.0);
  let x0 = u32(floor(gx)); let y0 = u32(floor(gy)); let z0 = u32(floor(gz));
  let x1 = min(x0 + 1u, nx - 1u); let y1 = min(y0 + 1u, ny); let z1 = min(z0 + 1u, nz - 1u);
  let fx = gx - f32(x0); let fy = gy - f32(y0); let fz = gz - f32(z0);
  let c000 = vIn[v3Idx(x0, y0, z0, nx, ny)]; let c100 = vIn[v3Idx(x1, y0, z0, nx, ny)];
  let c010 = vIn[v3Idx(x0, y1, z0, nx, ny)]; let c110 = vIn[v3Idx(x1, y1, z0, nx, ny)];
  let c001 = vIn[v3Idx(x0, y0, z1, nx, ny)]; let c101 = vIn[v3Idx(x1, y0, z1, nx, ny)];
  let c011 = vIn[v3Idx(x0, y1, z1, nx, ny)]; let c111 = vIn[v3Idx(x1, y1, z1, nx, ny)];
  return mix(
    mix(mix(c000, c100, fx), mix(c010, c110, fx), fy),
    mix(mix(c001, c101, fx), mix(c011, c111, fx), fy),
    fz
  );
}

fn sampleW3D(p: vec3f, nx: u32, ny: u32, nz: u32) -> f32 {
  let gx = clamp(p.x - 0.5, 0.0, f32(nx) - 1.0);
  let gy = clamp(p.y - 0.5, 0.0, f32(ny) - 1.0);
  let gz = clamp(p.z, 0.0, f32(nz));
  let x0 = u32(floor(gx)); let y0 = u32(floor(gy)); let z0 = u32(floor(gz));
  let x1 = min(x0 + 1u, nx - 1u); let y1 = min(y0 + 1u, ny - 1u); let z1 = min(z0 + 1u, nz);
  let fx = gx - f32(x0); let fy = gy - f32(y0); let fz = gz - f32(z0);
  let c000 = wIn[w3Idx(x0, y0, z0, nx, ny)]; let c100 = wIn[w3Idx(x1, y0, z0, nx, ny)];
  let c010 = wIn[w3Idx(x0, y1, z0, nx, ny)]; let c110 = wIn[w3Idx(x1, y1, z0, nx, ny)];
  let c001 = wIn[w3Idx(x0, y0, z1, nx, ny)]; let c101 = wIn[w3Idx(x1, y0, z1, nx, ny)];
  let c011 = wIn[w3Idx(x0, y1, z1, nx, ny)]; let c111 = wIn[w3Idx(x1, y1, z1, nx, ny)];
  return mix(
    mix(mix(c000, c100, fx), mix(c010, c110, fx), fy),
    mix(mix(c001, c101, fx), mix(c011, c111, fx), fy),
    fz
  );
}

fn sampleVel3D(p: vec3f, nx: u32, ny: u32, nz: u32) -> vec3f {
  return vec3f(sampleU3D(p, nx, ny, nz), sampleV3D(p, nx, ny, nz), sampleW3D(p, nx, ny, nz));
}

fn traceBack3D(p0: vec3f, dt: f32, nx: u32, ny: u32, nz: u32) -> vec3f {
  let invH = vec3f(1.0 / sp.cellDt.x, 1.0 / sp.cellDt.y, 1.0 / sp.cellDt.z);
  let v0 = sampleVel3D(p0, nx, ny, nz);
  let pMid = p0 - 0.5 * dt * (v0 * invH);
  let vMid = sampleVel3D(pMid, nx, ny, nz);
  var pBack = p0 - dt * (vMid * invH);
  let nxi = i32(nx); let nyi = i32(ny); let nzi = i32(nz);
  if (isSolid3D(i32(floor(pBack.x)), i32(floor(pBack.y)), i32(floor(pBack.z)), nxi, nyi, nzi)) {
    pBack = mix(p0, pBack, 0.35);
    if (isSolid3D(i32(floor(pBack.x)), i32(floor(pBack.y)), i32(floor(pBack.z)), nxi, nyi, nzi)) {
      pBack = p0;
    }
  }
  return pBack;
}

fn evalAmbientAblEnu(posEnu: vec3f) -> vec3f {
  let agl = max(1.0, posEnu.z - sp.gridMinGround.w);
  let refH = max(1.0, sp.upRefH.w);
  let ablScale = pow(min(agl, 1200.0) / refH, clamp(sp.northAbl.w, 0.0, 0.6));
  return sp.parentWind.xyz * ablScale;
}

fn evalTargetBoundaryVelEnu(posEnu: vec3f, ambient: vec3f) -> vec3f {
  if ((sp.dims.w & 1u) != 0u) {
    // One-way L1 -> L0 boundary velocity sampled from L1 upper Z-Atlas slice [nz0 .. nzTotal-1].
    let q1 = (posEnu - sp.l1MinSplit.xyz) * sp.l1InvTotal.xyz;
    let nz0 = sp.l1MinSplit.w;
    let zTotal = max(sp.l1InvTotal.w, nz0 + 1.0);
    let nz1 = max(1.0, zTotal - nz0);
    let zAtlas = (nz0 + clamp(q1.z * nz1, 0.5, nz1 - 0.5)) / zTotal;
    let s1 = textureSampleLevel(l1AtlasTex, l1Sampler, vec3f(clamp(q1.x, 0.0, 1.0), clamp(q1.y, 0.0, 1.0), zAtlas), 0.0);
    if (s1.a > 0.25) {
      let vEcef = s1.rgb / max(s1.a, 1e-4);
      return vec3f(
        dot(vEcef, sp.eastMaxSpd.xyz),
        dot(vEcef, sp.northAbl.xyz),
        dot(vEcef, sp.upRefH.xyz)
      );
    }
  }
  return ambient;
}

fn evalLocalVortexEnu(posEnu: vec3f) -> vec3f {
  if ((sp.dims.w & 2u) == 0u) {
    return vec3f(0.0);
  }
  let dx = posEnu.x - sp.vortexCenterCore.x;
  let dy = posEnu.y - sp.vortexCenterCore.y;
  let agl = posEnu.z - sp.gridMinGround.w;
  let ceilingH = max(20.0, sp.vortexKinematics.z);
  if (agl < 0.0 || agl > ceilingH * 1.15) {
    return vec3f(0.0);
  }
  let r = sqrt(dx * dx + dy * dy);
  let rOuter = max(20.0, sp.vortexKinematics.y);
  if (r > rOuter) {
    return vec3f(0.0);
  }
  let rCore = max(4.0, sp.vortexCenterCore.w);
  let envR = smoothstep(rOuter, rOuter * 0.65, r);
  let envZ = smoothstep(0.0, 14.0, agl) * smoothstep(ceilingH * 1.15, ceilingH * 0.72, agl);
  let env = envR * envZ;
  if (env <= 1e-4) {
    return vec3f(0.0);
  }
  let invR = 1.0 / max(r, 1e-3);
  let rx = dx * invR;
  let ry = dy * invR;
  let spin = sp.vortexVertical.y;
  // Rankine-Burgers tangential velocity profile
  let uRatio = r / rCore;
  let tangProfile = (2.0 * uRatio) / (1.0 + uRatio * uRatio);
  let vTang = sp.vortexKinematics.x * tangProfile * env;
  let vIn = sp.vortexKinematics.w * tangProfile * env;
  let vUp = sp.vortexVertical.x * exp(-0.5 * uRatio * uRatio) * env;
  let tx = -ry * spin;
  let ty = rx * spin;
  return vec3f(tx * vTang - rx * vIn, ty * vTang - ry * vIn, vUp);
}

fn applySpongeAndSource(
  val: f32,
  boundaryTarget: f32,
  ambientComp: f32,
  vortexComp: f32,
  p: vec3f,
  nx: f32,
  ny: f32,
  nz: f32
) -> f32 {
  let edgeL = 3.0;
  var wRel = 0.0;
  if (p.x < edgeL) { wRel = max(wRel, smoothstep(edgeL, 0.0, p.x) * 0.28); }
  if (p.x > nx - edgeL) { wRel = max(wRel, smoothstep(nx - edgeL, nx, p.x) * 0.28); }
  if (p.y < edgeL) { wRel = max(wRel, smoothstep(edgeL, 0.0, p.y) * 0.28); }
  if (p.y > ny - edgeL) { wRel = max(wRel, smoothstep(ny - edgeL, ny, p.y) * 0.28); }
  if (p.z > nz - edgeL) { wRel = max(wRel, smoothstep(nz - edgeL, nz, p.z) * 0.20); }
  var out = mix(val, boundaryTarget, clamp(wRel * sp.parentWind.w, 0.0, 0.6));
  if ((sp.dims.w & 2u) != 0u) {
    let relax = clamp(sp.vortexVertical.z, 0.0, 0.45);
    // Relax against pure ambient + 1x vortex (never double-adding vortex on top of L1's already-vortexed boundary)
    out = mix(out, ambientComp + vortexComp, relax * step(0.1, abs(vortexComp)));
  }
  return clamp(out, -sp.eastMaxSpd.w, sp.eastMaxSpd.w);
}

@compute @workgroup_size(4, 4, 4)
fn advectU3D(@builtin(global_invocation_id) gid: vec3u) {
  let nx = sp.dims.x; let ny = sp.dims.y; let nz = sp.dims.z;
  if (gid.x > nx || gid.y >= ny || gid.z >= nz) { return; }
  let idx = u3Idx(gid.x, gid.y, gid.z, nx, ny);
  let p0 = vec3f(f32(gid.x), f32(gid.y) + 0.5, f32(gid.z) + 0.5);
  let posEnu = sp.gridMinGround.xyz + p0 * sp.cellDt.xyz;
  let ambient = evalAmbientAblEnu(posEnu);
  let targetV = evalTargetBoundaryVelEnu(posEnu, ambient);
  if (gid.x == 0u || gid.x == nx) {
    uOut[idx] = targetV.x;
    return;
  }
  let ix = i32(gid.x); let iy = i32(gid.y); let iz = i32(gid.z);
  let nxi = i32(nx); let nyi = i32(ny); let nzi = i32(nz);
  if (isSolid3D(ix - 1, iy, iz, nxi, nyi, nzi) || isSolid3D(ix, iy, iz, nxi, nyi, nzi)) {
    uOut[idx] = 0.0;
    return;
  }
  if ((sp.dims.w & 8u) != 0u) {
    let vor0 = evalLocalVortexEnu(posEnu);
    uOut[idx] = clamp(ambient.x + vor0.x, -sp.eastMaxSpd.w, sp.eastMaxSpd.w);
    return;
  }
  let pBack = traceBack3D(p0, sp.cellDt.w, nx, ny, nz);
  let adv = sampleU3D(pBack, nx, ny, nz);
  let vor = evalLocalVortexEnu(posEnu);
  uOut[idx] = applySpongeAndSource(adv, targetV.x, ambient.x, vor.x, p0, f32(nx), f32(ny), f32(nz));
}

@compute @workgroup_size(4, 4, 4)
fn advectV3D(@builtin(global_invocation_id) gid: vec3u) {
  let nx = sp.dims.x; let ny = sp.dims.y; let nz = sp.dims.z;
  if (gid.x >= nx || gid.y > ny || gid.z >= nz) { return; }
  let idx = v3Idx(gid.x, gid.y, gid.z, nx, ny);
  let p0 = vec3f(f32(gid.x) + 0.5, f32(gid.y), f32(gid.z) + 0.5);
  let posEnu = sp.gridMinGround.xyz + p0 * sp.cellDt.xyz;
  let ambient = evalAmbientAblEnu(posEnu);
  let targetV = evalTargetBoundaryVelEnu(posEnu, ambient);
  if (gid.y == 0u || gid.y == ny) {
    vOut[idx] = targetV.y;
    return;
  }
  let ix = i32(gid.x); let iy = i32(gid.y); let iz = i32(gid.z);
  let nxi = i32(nx); let nyi = i32(ny); let nzi = i32(nz);
  if (isSolid3D(ix, iy - 1, iz, nxi, nyi, nzi) || isSolid3D(ix, iy, iz, nxi, nyi, nzi)) {
    vOut[idx] = 0.0;
    return;
  }
  if ((sp.dims.w & 8u) != 0u) {
    let vor0 = evalLocalVortexEnu(posEnu);
    vOut[idx] = clamp(ambient.y + vor0.y, -sp.eastMaxSpd.w, sp.eastMaxSpd.w);
    return;
  }
  let pBack = traceBack3D(p0, sp.cellDt.w, nx, ny, nz);
  let adv = sampleV3D(pBack, nx, ny, nz);
  let vor = evalLocalVortexEnu(posEnu);
  vOut[idx] = applySpongeAndSource(adv, targetV.y, ambient.y, vor.y, p0, f32(nx), f32(ny), f32(nz));
}

@compute @workgroup_size(4, 4, 4)
fn advectW3D(@builtin(global_invocation_id) gid: vec3u) {
  let nx = sp.dims.x; let ny = sp.dims.y; let nz = sp.dims.z;
  if (gid.x >= nx || gid.y >= ny || gid.z > nz) { return; }
  let idx = w3Idx(gid.x, gid.y, gid.z, nx, ny);
  // Ground plane z == 0 is strictly impermeable (no vertical penetration).
  if (gid.z == 0u) {
    wOut[idx] = 0.0;
    return;
  }
  let p0 = vec3f(f32(gid.x) + 0.5, f32(gid.y) + 0.5, f32(gid.z));
  let posEnu = sp.gridMinGround.xyz + p0 * sp.cellDt.xyz;
  let ambient = evalAmbientAblEnu(posEnu);
  let targetV = evalTargetBoundaryVelEnu(posEnu, ambient);
  if (gid.z == nz) {
    wOut[idx] = targetV.z;
    return;
  }
  let ix = i32(gid.x); let iy = i32(gid.y); let iz = i32(gid.z);
  let nxi = i32(nx); let nyi = i32(ny); let nzi = i32(nz);
  if (isSolid3D(ix, iy, iz - 1, nxi, nyi, nzi) || isSolid3D(ix, iy, iz, nxi, nyi, nzi)) {
    wOut[idx] = 0.0;
    return;
  }
  if ((sp.dims.w & 8u) != 0u) {
    let vor0 = evalLocalVortexEnu(posEnu);
    wOut[idx] = clamp(ambient.z + vor0.z, -sp.eastMaxSpd.w, sp.eastMaxSpd.w);
    return;
  }
  let pBack = traceBack3D(p0, sp.cellDt.w, nx, ny, nz);
  let adv = sampleW3D(pBack, nx, ny, nz);
  let vor = evalLocalVortexEnu(posEnu);
  wOut[idx] = applySpongeAndSource(adv, targetV.z, ambient.z, vor.z, p0, f32(nx), f32(ny), f32(nz));
}
