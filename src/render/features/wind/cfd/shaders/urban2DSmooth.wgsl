// MapZeta UrbanWind2D — Red-Black Gauss-Seidel Smoother (separate Red/Black dispatches, 3 storage buffers).
struct Urban2DMgParams {
  dims: vec4u,
  step: vec4f,
  wind: vec4f,
  limits: vec4f,
}

@group(0) @binding(0) var<uniform> sp: Urban2DMgParams;
@group(0) @binding(1) var<storage, read> rhsBuf: array<f32>;
@group(0) @binding(2) var<storage, read> solid: array<u32>;
@group(0) @binding(3) var<storage, read_write> phiBuf: array<f32>;

fn c2Idx(x: u32, y: u32, n: u32) -> u32 { return y * n + x; }

@compute @workgroup_size(8, 8, 1)
fn mgSmoothRB2D(@builtin(global_invocation_id) gid: vec3u) {
  let n = sp.dims.y;
  if (gid.x >= n || gid.y >= n) { return; }
  let parity = sp.dims.w & 1u;
  if (((gid.x + gid.y) & 1u) != parity) { return; }
  let cid = c2Idx(gid.x, gid.y, n);
  if (solid[cid] != 0u) {
    phiBuf[cid] = 0.0;
    return;
  }
  var sumN = 0.0;
  var openCount = 0.0;
  if (gid.x > 0u) {
    let nb = c2Idx(gid.x - 1u, gid.y, n);
    if (solid[nb] == 0u) { sumN += phiBuf[nb]; openCount += 1.0; }
  } else {
    openCount += 1.0;
  }
  if (gid.x + 1u < n) {
    let nb = c2Idx(gid.x + 1u, gid.y, n);
    if (solid[nb] == 0u) { sumN += phiBuf[nb]; openCount += 1.0; }
  } else {
    openCount += 1.0;
  }
  if (gid.y > 0u) {
    let nb = c2Idx(gid.x, gid.y - 1u, n);
    if (solid[nb] == 0u) { sumN += phiBuf[nb]; openCount += 1.0; }
  } else {
    openCount += 1.0;
  }
  if (gid.y + 1u < n) {
    let nb = c2Idx(gid.x, gid.y + 1u, n);
    if (solid[nb] == 0u) { sumN += phiBuf[nb]; openCount += 1.0; }
  } else {
    openCount += 1.0;
  }
  if (openCount < 0.5) {
    phiBuf[cid] = 0.0;
    return;
  }
  let gsVal = (sumN - rhsBuf[cid]) / openCount;
  phiBuf[cid] = mix(phiBuf[cid], gsVal, sp.step.z);
}
