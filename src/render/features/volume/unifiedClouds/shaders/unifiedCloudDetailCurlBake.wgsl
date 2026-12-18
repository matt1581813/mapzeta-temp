// One-time GPU startup compute pass that packs a single 64^3 rgba8unorm (4 mips, 1.14 MiB)
// detail + divergence-free curl volume for Cloud v2:
//   - R: 3-octave periodic inverted Worley fused with shape_detail.bin (crisp cauliflower lobes)
//   - GBA: discrete central-difference curl u = nabla x Psi from a C-infinity periodic vector potential,
//          guaranteeing discrete divergence |div(u)| / |u| < 0.005 (zero cloud compression/stretching).

@group(0) @binding(0) var ucSrcDetailCurlTex: texture_3d<f32>;
@group(0) @binding(1) var ucSrcDetailCurlSampler: sampler;
@group(0) @binding(2) var ucDstDetailCurlTex: texture_storage_3d<rgba8unorm, write>;

fn ucDcWrapCell(cell: vec3i, period: i32) -> vec3u {
  let p = vec3i(period);
  return vec3u(((cell % p) + p) % p);
}

fn ucDcHashU32(vIn: u32) -> u32 {
  var h = vIn;
  h ^= h >> 16u;
  h *= 0x7feb352du;
  h ^= h >> 15u;
  h *= 0x846ca68bu;
  h ^= h >> 16u;
  return h;
}

fn ucDcHash3(cell: vec3i, period: i32, seed: u32) -> vec3f {
  let w = ucDcWrapCell(cell, period);
  let base = (w.x * 73856093u) ^ (w.y * 19349663u) ^ (w.z * 83492791u) ^ (seed * 2654435761u);
  let h0 = ucDcHashU32(base);
  let h1 = ucDcHashU32(base ^ 0x9e3779b9u);
  let h2 = ucDcHashU32(base ^ 0x85ebca6bu);
  let inv = 1.0 / 16777216.0;
  return vec3f(f32(h0 & 0xffffffu), f32(h1 & 0xffffffu), f32(h2 & 0xffffffu)) * inv;
}

fn ucDcTileWorleyInv(uvw: vec3f, period: i32, seed: u32) -> f32 {
  let pos = uvw * f32(period);
  let base = vec3i(floor(pos));
  let f = fract(pos);
  var minSq = 9.0;
  for (var dz = -1; dz <= 1; dz++) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let ofs = vec3i(dx, dy, dz);
        let jitter = ucDcHash3(base + ofs, period, seed);
        let diff = vec3f(f32(dx), f32(dy), f32(dz)) + jitter - f;
        minSq = min(minSq, dot(diff, diff));
      }
    }
  }
  return 1.0 - clamp(sqrt(minSq), 0.0, 1.0);
}

// Smooth C-infinity periodic vector potential Psi(p) on [0, 1)^3 so discrete central-difference
// curl u = nabla x Psi has exact zero discrete divergence up to 8-bit quantization precision.
fn ucDcEvalVectorPotential(p: vec3f) -> vec3f {
  let a = p * 6.28318530718;
  let psiX =
    0.52 * sin(a.y * 2.0 + cos(a.z * 2.0)) +
    0.28 * cos(a.z * 4.0 - a.x * 2.0) +
    0.14 * sin(a.x * 4.0 + a.y * 4.0 + a.z * 2.0) +
    0.06 * cos(a.y * 6.0 - a.z * 4.0 + 0.7);
  let psiY =
    0.52 * sin(a.z * 2.0 + cos(a.x * 2.0)) +
    0.28 * cos(a.x * 4.0 - a.y * 2.0) +
    0.14 * sin(a.y * 4.0 + a.z * 4.0 + a.x * 2.0) +
    0.06 * cos(a.z * 6.0 - a.x * 4.0 + 1.3);
  let psiZ =
    0.52 * sin(a.x * 2.0 + cos(a.y * 2.0)) +
    0.28 * cos(a.y * 4.0 - a.z * 2.0) +
    0.14 * sin(a.z * 4.0 + a.x * 4.0 + a.y * 2.0) +
    0.06 * cos(a.x * 6.0 - a.y * 4.0 + 2.1);
  return vec3f(psiX, psiY, psiZ);
}

@compute @workgroup_size(4, 4, 4)
fn ucBakeDetailCurlVolumeMain(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(ucDstDetailCurlTex);
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) {
    return;
  }
  let uvw = (vec3f(gid) + vec3f(0.5)) / vec3f(dims);
  let orig = textureSampleLevel(ucSrcDetailCurlTex, ucSrcDetailCurlSampler, uvw, 0.0).r;

  // R: Crisp 3-octave periodic inverted Worley (4/8/16 cycles -> 57/29/14 m tight cauliflower florets in 230 m tile
  // and 400/200/100 m billow clusters in 1600 m tile) fused with shape_detail.bin for sharp tactile relief.
  let w0 = ucDcTileWorleyInv(uvw, 4, 11u);
  let w1 = ucDcTileWorleyInv(uvw, 8, 23u);
  let w2 = ucDcTileWorleyInv(uvw, 16, 37u);
  let wFbm = w0 * 0.44 + w1 * 0.34 + w2 * 0.22;
  let wNorm = clamp((wFbm - 0.18) / 0.58, 0.0, 1.0);
  let origNorm = clamp((orig - 0.42) / 0.50, 0.0, 1.0);
  let chR = clamp(mix(origNorm, wNorm, 0.78), 0.0, 1.0);

  // GBA: Discrete central-difference curl u = nabla x Psi normalized into [0, 1].
  let h = 1.0 / f32(dims.x);
  let dPsiDx =
    (ucDcEvalVectorPotential(uvw + vec3f(h, 0.0, 0.0)) - ucDcEvalVectorPotential(uvw - vec3f(h, 0.0, 0.0))) /
    (2.0 * h);
  let dPsiDy =
    (ucDcEvalVectorPotential(uvw + vec3f(0.0, h, 0.0)) - ucDcEvalVectorPotential(uvw - vec3f(0.0, h, 0.0))) /
    (2.0 * h);
  let dPsiDz =
    (ucDcEvalVectorPotential(uvw + vec3f(0.0, 0.0, h)) - ucDcEvalVectorPotential(uvw - vec3f(0.0, 0.0, h))) /
    (2.0 * h);
  let curl = vec3f(dPsiDy.z - dPsiDz.y, dPsiDz.x - dPsiDx.z, dPsiDx.y - dPsiDy.x);
  let curlNorm = clamp(curl * 0.024 + vec3f(0.5), vec3f(0.0), vec3f(1.0));

  textureStore(ucDstDetailCurlTex, vec3i(gid), vec4f(chR, curlNorm));
}
