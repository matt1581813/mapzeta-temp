// MapZeta UrbanWind2D — Multigrid Restrict & Prolongate (6 storage buffers, shared explicit layout).
struct Urban2DTransferParams {
  dims: vec4u,
  step: vec4f,
  wind: vec4f,
  limits: vec4f,
}

@group(0) @binding(0) var<uniform> sp: Urban2DTransferParams;
@group(0) @binding(1) var<storage, read_write> phiFine: array<f32>;
@group(0) @binding(2) var<storage, read> rhsFine: array<f32>;
@group(0) @binding(3) var<storage, read> solidFine: array<u32>;
@group(0) @binding(4) var<storage, read> solidCoarse: array<u32>;
@group(0) @binding(5) var<storage, read_write> rhsCoarse: array<f32>;
@group(0) @binding(6) var<storage, read_write> phiCoarse: array<f32>;

fn c2Idx(x: u32, y: u32, n: u32) -> u32 { return y * n + x; }

fn residualFineAt(x: u32, y: u32, nf: u32) -> f32 {
  let cid = c2Idx(x, y, nf);
  if (solidFine[cid] != 0u) { return 0.0; }
  var sumN = 0.0;
  var openCount = 0.0;
  if (x > 0u) {
    let nb = c2Idx(x - 1u, y, nf);
    if (solidFine[nb] == 0u) { sumN += phiFine[nb]; openCount += 1.0; }
  } else {
    openCount += 1.0;
  }
  if (x + 1u < nf) {
    let nb = c2Idx(x + 1u, y, nf);
    if (solidFine[nb] == 0u) { sumN += phiFine[nb]; openCount += 1.0; }
  } else {
    openCount += 1.0;
  }
  if (y > 0u) {
    let nb = c2Idx(x, y - 1u, nf);
    if (solidFine[nb] == 0u) { sumN += phiFine[nb]; openCount += 1.0; }
  } else {
    openCount += 1.0;
  }
  if (y + 1u < nf) {
    let nb = c2Idx(x, y + 1u, nf);
    if (solidFine[nb] == 0u) { sumN += phiFine[nb]; openCount += 1.0; }
  } else {
    openCount += 1.0;
  }
  return rhsFine[cid] - (sumN - openCount * phiFine[cid]);
}

@compute @workgroup_size(8, 8, 1)
fn mgRestrict2D(@builtin(global_invocation_id) gid: vec3u) {
  let nc = sp.dims.z;
  let nf = sp.dims.y;
  if (gid.x >= nc || gid.y >= nc) { return; }
  let ccid = c2Idx(gid.x, gid.y, nc);
  phiCoarse[ccid] = 0.0;
  if (solidCoarse[ccid] != 0u) {
    rhsCoarse[ccid] = 0.0;
    return;
  }
  let fx = gid.x * 2u;
  let fy = gid.y * 2u;
  var rSum = 0.0;
  var fCount = 0.0;
  for (var dy: u32 = 0u; dy < 2u; dy++) {
    for (var dx: u32 = 0u; dx < 2u; dx++) {
      let fid = c2Idx(fx + dx, fy + dy, nf);
      if (solidFine[fid] == 0u) {
        rSum += residualFineAt(fx + dx, fy + dy, nf);
        fCount += 1.0;
      }
    }
  }
  rhsCoarse[ccid] = select(0.0, (rSum / fCount) * 4.0, fCount > 0.5);
}

@compute @workgroup_size(8, 8, 1)
fn mgProlongAdd2D(@builtin(global_invocation_id) gid: vec3u) {
  let nf = sp.dims.y;
  let nc = sp.dims.z;
  if (gid.x >= nf || gid.y >= nf) { return; }
  let fid = c2Idx(gid.x, gid.y, nf);
  if (solidFine[fid] != 0u) {
    phiFine[fid] = 0.0;
    return;
  }
  let cx = min(gid.x >> 1u, nc - 1u);
  let cy = min(gid.y >> 1u, nc - 1u);
  phiFine[fid] += phiCoarse[c2Idx(cx, cy, nc)];
}
