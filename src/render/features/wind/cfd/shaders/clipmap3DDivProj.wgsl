// MapZeta ClipmapWind3D — Physical Anisotropic Divergence & Pressure Gradient Projection (6 storage buffers).
struct Clipmap3DDivProjParams {
  // x=nx, y=ny, z=nz, w=flags
  dims: vec4u,
  // x=invHx, y=invHy, z=invHz, w=maxSpeedMps
  invCellLim: vec4f,
}

@group(0) @binding(0) var<uniform> sp: Clipmap3DDivProjParams;
@group(0) @binding(1) var<storage, read_write> uBuf: array<f32>;
@group(0) @binding(2) var<storage, read_write> vBuf: array<f32>;
@group(0) @binding(3) var<storage, read_write> wBuf: array<f32>;
@group(0) @binding(4) var<storage, read> solid: array<u32>;
@group(0) @binding(5) var<storage, read_write> rhsBuf: array<f32>;
@group(0) @binding(6) var<storage, read_write> phiBuf: array<f32>;

fn c3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * ny + y) * nx + x; }
fn u3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * ny + y) * (nx + 1u) + x; }
fn v3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * (ny + 1u) + y) * nx + x; }
fn w3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * ny + y) * nx + x; }

@compute @workgroup_size(4, 4, 4)
fn computeDivergence3D(@builtin(global_invocation_id) gid: vec3u) {
  let nx = sp.dims.x; let ny = sp.dims.y; let nz = sp.dims.z;
  if (gid.x >= nx || gid.y >= ny || gid.z >= nz) { return; }
  let cid = c3Idx(gid.x, gid.y, gid.z, nx, ny);
  phiBuf[cid] = 0.0;
  if (solid[cid] != 0u) {
    rhsBuf[cid] = 0.0;
    return;
  }
  let du = (uBuf[u3Idx(gid.x + 1u, gid.y, gid.z, nx, ny)] - uBuf[u3Idx(gid.x, gid.y, gid.z, nx, ny)]) * sp.invCellLim.x;
  let dv = (vBuf[v3Idx(gid.x, gid.y + 1u, gid.z, nx, ny)] - vBuf[v3Idx(gid.x, gid.y, gid.z, nx, ny)]) * sp.invCellLim.y;
  let dw = (wBuf[w3Idx(gid.x, gid.y, gid.z + 1u, nx, ny)] - wBuf[w3Idx(gid.x, gid.y, gid.z, nx, ny)]) * sp.invCellLim.z;
  rhsBuf[cid] = du + dv + dw;
}

@compute @workgroup_size(4, 4, 4)
fn projectU3D(@builtin(global_invocation_id) gid: vec3u) {
  let nx = sp.dims.x; let ny = sp.dims.y; let nz = sp.dims.z;
  if (gid.x > nx || gid.y >= ny || gid.z >= nz) { return; }
  let idx = u3Idx(gid.x, gid.y, gid.z, nx, ny);
  if (gid.x == 0u || gid.x == nx) { return; }
  let cL = c3Idx(gid.x - 1u, gid.y, gid.z, nx, ny);
  let cR = c3Idx(gid.x, gid.y, gid.z, nx, ny);
  if (solid[cL] != 0u || solid[cR] != 0u) {
    uBuf[idx] = 0.0;
    return;
  }
  let lim = sp.invCellLim.w;
  uBuf[idx] = clamp(uBuf[idx] - (phiBuf[cR] - phiBuf[cL]) * sp.invCellLim.x, -lim, lim);
}

@compute @workgroup_size(4, 4, 4)
fn projectV3D(@builtin(global_invocation_id) gid: vec3u) {
  let nx = sp.dims.x; let ny = sp.dims.y; let nz = sp.dims.z;
  if (gid.x >= nx || gid.y > ny || gid.z >= nz) { return; }
  let idx = v3Idx(gid.x, gid.y, gid.z, nx, ny);
  if (gid.y == 0u || gid.y == ny) { return; }
  let cB = c3Idx(gid.x, gid.y - 1u, gid.z, nx, ny);
  let cT = c3Idx(gid.x, gid.y, gid.z, nx, ny);
  if (solid[cB] != 0u || solid[cT] != 0u) {
    vBuf[idx] = 0.0;
    return;
  }
  let lim = sp.invCellLim.w;
  vBuf[idx] = clamp(vBuf[idx] - (phiBuf[cT] - phiBuf[cB]) * sp.invCellLim.y, -lim, lim);
}

@compute @workgroup_size(4, 4, 4)
fn projectW3D(@builtin(global_invocation_id) gid: vec3u) {
  let nx = sp.dims.x; let ny = sp.dims.y; let nz = sp.dims.z;
  if (gid.x >= nx || gid.y >= ny || gid.z > nz) { return; }
  let idx = w3Idx(gid.x, gid.y, gid.z, nx, ny);
  if (gid.z == 0u) {
    wBuf[idx] = 0.0;
    return;
  }
  if (gid.z == nz) { return; }
  let cD = c3Idx(gid.x, gid.y, gid.z - 1u, nx, ny);
  let cU = c3Idx(gid.x, gid.y, gid.z, nx, ny);
  if (solid[cD] != 0u || solid[cU] != 0u) {
    wBuf[idx] = 0.0;
    return;
  }
  let lim = sp.invCellLim.w;
  wBuf[idx] = clamp(wBuf[idx] - (phiBuf[cU] - phiBuf[cD]) * sp.invCellLim.z, -lim, lim);
}
