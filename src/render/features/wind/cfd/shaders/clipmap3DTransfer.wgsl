// MapZeta ClipmapWind3D — Anisotropic Multigrid Restrict & Prolongate (6 storage buffers).
// Preserves physical divergence/pressure units across all levels (no artificial h^2 rescaling bugs).

struct Clipmap3DTransferParams {
  // Fine dimensions: x=nxF, y=nyF, z=nzF, w=reserved
  fineDims: vec4u,
  // Coarse dimensions: x=nxC, y=nyC, z=nzC, w=reserved
  coarseDims: vec4u,
  // Fine Poisson weights: x=axF, y=ayF, z=azF, w=reserved
  fineWeights: vec4f,
}

@group(0) @binding(0) var<uniform> sp: Clipmap3DTransferParams;
@group(0) @binding(1) var<storage, read_write> phiFine: array<f32>;
@group(0) @binding(2) var<storage, read> rhsFine: array<f32>;
@group(0) @binding(3) var<storage, read> solidFine: array<u32>;
@group(0) @binding(4) var<storage, read> solidCoarse: array<u32>;
@group(0) @binding(5) var<storage, read_write> rhsCoarse: array<f32>;
@group(0) @binding(6) var<storage, read_write> phiCoarse: array<f32>;

fn c3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * ny + y) * nx + x; }

fn residualFine3D(x: u32, y: u32, z: u32, nx: u32, ny: u32, nz: u32) -> f32 {
  let cid = c3Idx(x, y, z, nx, ny);
  if (solidFine[cid] != 0u) { return 0.0; }
  let ax = sp.fineWeights.x;
  let ay = sp.fineWeights.y;
  let az = sp.fineWeights.z;
  var sumN = 0.0;
  var diag = 0.0;

  if (x > 0u) {
    let nb = c3Idx(x - 1u, y, z, nx, ny);
    if (solidFine[nb] == 0u) { sumN += ax * phiFine[nb]; diag += ax; }
  } else {
    diag += ax;
  }
  if (x + 1u < nx) {
    let nb = c3Idx(x + 1u, y, z, nx, ny);
    if (solidFine[nb] == 0u) { sumN += ax * phiFine[nb]; diag += ax; }
  } else {
    diag += ax;
  }
  if (y > 0u) {
    let nb = c3Idx(x, y - 1u, z, nx, ny);
    if (solidFine[nb] == 0u) { sumN += ay * phiFine[nb]; diag += ay; }
  } else {
    diag += ay;
  }
  if (y + 1u < ny) {
    let nb = c3Idx(x, y + 1u, z, nx, ny);
    if (solidFine[nb] == 0u) { sumN += ay * phiFine[nb]; diag += ay; }
  } else {
    diag += ay;
  }
  if (z > 0u) {
    let nb = c3Idx(x, y, z - 1u, nx, ny);
    if (solidFine[nb] == 0u) { sumN += az * phiFine[nb]; diag += az; }
  }
  if (z + 1u < nz) {
    let nb = c3Idx(x, y, z + 1u, nx, ny);
    if (solidFine[nb] == 0u) { sumN += az * phiFine[nb]; diag += az; }
  } else {
    diag += az;
  }
  return rhsFine[cid] - (sumN - diag * phiFine[cid]);
}

@compute @workgroup_size(4, 4, 4)
fn mgRestrict3D(@builtin(global_invocation_id) gid: vec3u) {
  let nxc = sp.coarseDims.x; let nyc = sp.coarseDims.y; let nzc = sp.coarseDims.z;
  if (gid.x >= nxc || gid.y >= nyc || gid.z >= nzc) { return; }
  let ccid = c3Idx(gid.x, gid.y, gid.z, nxc, nyc);
  phiCoarse[ccid] = 0.0;
  if (solidCoarse[ccid] != 0u) {
    rhsCoarse[ccid] = 0.0;
    return;
  }
  let nxf = sp.fineDims.x; let nyf = sp.fineDims.y; let nzf = sp.fineDims.z;
  let fx = gid.x * 2u; let fy = gid.y * 2u; let fz = gid.z * 2u;
  var rSum = 0.0;
  var fCount = 0.0;
  for (var dz: u32 = 0u; dz < 2u; dz++) {
    for (var dy: u32 = 0u; dy < 2u; dy++) {
      for (var dx: u32 = 0u; dx < 2u; dx++) {
        let fid = c3Idx(fx + dx, fy + dy, fz + dz, nxf, nyf);
        if (solidFine[fid] == 0u) {
          rSum += residualFine3D(fx + dx, fy + dy, fz + dz, nxf, nyf, nzf);
          fCount += 1.0;
        }
      }
    }
  }
  rhsCoarse[ccid] = select(0.0, rSum / fCount, fCount > 0.5);
}

@compute @workgroup_size(4, 4, 4)
fn mgProlongAdd3D(@builtin(global_invocation_id) gid: vec3u) {
  let nxf = sp.fineDims.x; let nyf = sp.fineDims.y; let nzf = sp.fineDims.z;
  if (gid.x >= nxf || gid.y >= nyf || gid.z >= nzf) { return; }
  let fid = c3Idx(gid.x, gid.y, gid.z, nxf, nyf);
  if (solidFine[fid] != 0u) {
    phiFine[fid] = 0.0;
    return;
  }
  let nxc = sp.coarseDims.x; let nyc = sp.coarseDims.y; let nzc = sp.coarseDims.z;
  let cx = min(gid.x >> 1u, nxc - 1u);
  let cy = min(gid.y >> 1u, nyc - 1u);
  let cz = min(gid.z >> 1u, nzc - 1u);
  phiFine[fid] += phiCoarse[c3Idx(cx, cy, cz, nxc, nyc)];
}
