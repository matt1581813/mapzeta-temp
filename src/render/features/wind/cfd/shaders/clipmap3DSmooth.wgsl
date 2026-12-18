// MapZeta ClipmapWind3D — Anisotropic Weighted 3D Red-Black Gauss-Seidel Smoother (3 storage buffers).
// Handles hx != hy != hz cleanly via ax = 1/hx^2, ay = 1/hy^2, az = 1/hz^2.
// Side & top domain outer faces: Dirichlet phi = 0 (open pressure relief).
// Ground z == 0 & solid building faces: Neumann d(phi)/dn = 0 (no flux penetration).

struct Clipmap3DSmoothParams {
  // x=nx, y=ny, z=nz, w=parity (0=red, 1=black)
  dims: vec4u,
  // x=ax (1/hx^2), y=ay (1/hy^2), z=az (1/hz^2), w=omega
  weightsOmega: vec4f,
}

@group(0) @binding(0) var<uniform> sp: Clipmap3DSmoothParams;
@group(0) @binding(1) var<storage, read> rhsBuf: array<f32>;
@group(0) @binding(2) var<storage, read> solid: array<u32>;
@group(0) @binding(3) var<storage, read_write> phiBuf: array<f32>;

fn c3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * ny + y) * nx + x; }

@compute @workgroup_size(4, 4, 4)
fn mgSmoothRB3D(@builtin(global_invocation_id) gid: vec3u) {
  let nx = sp.dims.x; let ny = sp.dims.y; let nz = sp.dims.z;
  if (gid.x >= nx || gid.y >= ny || gid.z >= nz) { return; }
  if (((gid.x + gid.y + gid.z) & 1u) != (sp.dims.w & 1u)) { return; }
  let cid = c3Idx(gid.x, gid.y, gid.z, nx, ny);
  if (solid[cid] != 0u) {
    phiBuf[cid] = 0.0;
    return;
  }

  let ax = sp.weightsOmega.x;
  let ay = sp.weightsOmega.y;
  let az = sp.weightsOmega.z;
  var sumN = 0.0;
  var diag = 0.0;

  // X neighbors (open outer sides = Dirichlet 0)
  if (gid.x > 0u) {
    let nb = c3Idx(gid.x - 1u, gid.y, gid.z, nx, ny);
    if (solid[nb] == 0u) { sumN += ax * phiBuf[nb]; diag += ax; }
  } else {
    diag += ax;
  }
  if (gid.x + 1u < nx) {
    let nb = c3Idx(gid.x + 1u, gid.y, gid.z, nx, ny);
    if (solid[nb] == 0u) { sumN += ax * phiBuf[nb]; diag += ax; }
  } else {
    diag += ax;
  }

  // Y neighbors (open outer sides = Dirichlet 0)
  if (gid.y > 0u) {
    let nb = c3Idx(gid.x, gid.y - 1u, gid.z, nx, ny);
    if (solid[nb] == 0u) { sumN += ay * phiBuf[nb]; diag += ay; }
  } else {
    diag += ay;
  }
  if (gid.y + 1u < ny) {
    let nb = c3Idx(gid.x, gid.y + 1u, gid.z, nx, ny);
    if (solid[nb] == 0u) { sumN += ay * phiBuf[nb]; diag += ay; }
  } else {
    diag += ay;
  }

  // Z neighbors: z == 0 is ground (Neumann -> skip diag!), z == nz-1 top is open (Dirichlet -> add az)
  if (gid.z > 0u) {
    let nb = c3Idx(gid.x, gid.y, gid.z - 1u, nx, ny);
    if (solid[nb] == 0u) { sumN += az * phiBuf[nb]; diag += az; }
  }
  if (gid.z + 1u < nz) {
    let nb = c3Idx(gid.x, gid.y, gid.z + 1u, nx, ny);
    if (solid[nb] == 0u) { sumN += az * phiBuf[nb]; diag += az; }
  } else {
    diag += az;
  }

  if (diag < 1e-12) {
    phiBuf[cid] = 0.0;
    return;
  }
  let gsVal = (sumN - rhsBuf[cid]) / diag;
  phiBuf[cid] = mix(phiBuf[cid], gsVal, sp.weightsOmega.w);
}
