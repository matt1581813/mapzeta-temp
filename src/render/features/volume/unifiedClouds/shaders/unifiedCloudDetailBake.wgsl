// One-time GPU startup compute pass that synthesizes a 64^3 RGBA8 tileable 3D detail volume
// (with 3 mip levels: 64^3 -> 32^3 -> 16^3) from the 32^3 shape_detail.bin base volume:
//   - R: 3-octave periodic inverted Worley fused with upsampled shape_detail.bin (crisp cauliflower lobes)
//   - G: 4-octave periodic 3D gradient Perlin fBm (silky cotton wisps & protruding edge tufts)
//   - B: single-octave smooth periodic Perlin (fold-free surface-shell domain-warp driver)
//   - A: high-frequency 2-octave inverted Worley + Perlin micro-flecks (close-up <14 m crispness)

@group(0) @binding(0) var ucSrcDetailTex: texture_3d<f32>;
@group(0) @binding(1) var ucSrcDetailSampler: sampler;
@group(0) @binding(2) var ucDstDetailTex: texture_storage_3d<rgba8unorm, write>;

@group(0) @binding(3) var ucSrcMipTex: texture_3d<f32>;
@group(0) @binding(4) var ucDstMipTex: texture_storage_3d<rgba8unorm, write>;

fn ucDetailWrapCell(cell: vec3i, period: i32) -> vec3u {
  let p = vec3i(period);
  let wrapped = ((cell % p) + p) % p;
  return vec3u(wrapped);
}

fn ucDetailHashU32(vIn: u32) -> u32 {
  var h = vIn;
  h ^= h >> 16u;
  h *= 0x7feb352du;
  h ^= h >> 15u;
  h *= 0x846ca68bu;
  h ^= h >> 16u;
  return h;
}

fn ucDetailHash3(cell: vec3i, period: i32, seed: u32) -> vec3f {
  let w = ucDetailWrapCell(cell, period);
  let base = (w.x * 73856093u) ^ (w.y * 19349663u) ^ (w.z * 83492791u) ^ (seed * 2654435761u);
  let h0 = ucDetailHashU32(base);
  let h1 = ucDetailHashU32(base ^ 0x9e3779b9u);
  let h2 = ucDetailHashU32(base ^ 0x85ebca6bu);
  let inv = 1.0 / 16777216.0;
  return vec3f(f32(h0 & 0xffffffu), f32(h1 & 0xffffffu), f32(h2 & 0xffffffu)) * inv;
}

fn ucDetailGradDot(cell: vec3i, frac: vec3f, period: i32, seed: u32) -> f32 {
  let rnd = ucDetailHash3(cell, period, seed) * 2.0 - vec3f(1.0);
  let gLen = max(1e-4, length(rnd));
  return dot(rnd / gLen, frac);
}

fn ucDetailTilePerlin(uvw: vec3f, period: i32, seed: u32) -> f32 {
  let pos = uvw * f32(period);
  let base = vec3i(floor(pos));
  let f = fract(pos);
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);

  let n000 = ucDetailGradDot(base + vec3i(0, 0, 0), f - vec3f(0.0, 0.0, 0.0), period, seed);
  let n100 = ucDetailGradDot(base + vec3i(1, 0, 0), f - vec3f(1.0, 0.0, 0.0), period, seed);
  let n010 = ucDetailGradDot(base + vec3i(0, 1, 0), f - vec3f(0.0, 1.0, 0.0), period, seed);
  let n110 = ucDetailGradDot(base + vec3i(1, 1, 0), f - vec3f(1.0, 1.0, 0.0), period, seed);
  let n001 = ucDetailGradDot(base + vec3i(0, 0, 1), f - vec3f(0.0, 0.0, 1.0), period, seed);
  let n101 = ucDetailGradDot(base + vec3i(1, 0, 1), f - vec3f(1.0, 0.0, 1.0), period, seed);
  let n011 = ucDetailGradDot(base + vec3i(0, 1, 1), f - vec3f(0.0, 1.0, 1.0), period, seed);
  let n111 = ucDetailGradDot(base + vec3i(1, 1, 1), f - vec3f(1.0, 1.0, 1.0), period, seed);

  let nx00 = mix(n000, n100, u.x);
  let nx10 = mix(n010, n110, u.x);
  let nx01 = mix(n001, n101, u.x);
  let nx11 = mix(n011, n111, u.x);
  let nxy0 = mix(nx00, nx10, u.y);
  let nxy1 = mix(nx01, nx11, u.y);
  return mix(nxy0, nxy1, u.z);
}

fn ucDetailTileWorleyInv(uvw: vec3f, period: i32, seed: u32) -> f32 {
  let pos = uvw * f32(period);
  let base = vec3i(floor(pos));
  let f = fract(pos);
  var minSq = 9.0;
  for (var dz = -1; dz <= 1; dz++) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let ofs = vec3i(dx, dy, dz);
        let jitter = ucDetailHash3(base + ofs, period, seed);
        let diff = vec3f(f32(dx), f32(dy), f32(dz)) + jitter - f;
        minSq = min(minSq, dot(diff, diff));
      }
    }
  }
  return 1.0 - clamp(sqrt(minSq), 0.0, 1.0);
}

@compute @workgroup_size(4, 4, 4)
fn ucBakeDetailVolumeMain(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(ucDstDetailTex);
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) {
    return;
  }
  let uvw = (vec3f(gid) + vec3f(0.5)) / vec3f(dims);
  let orig = textureSampleLevel(ucSrcDetailTex, ucSrcDetailSampler, uvw, 0.0).r;

  // R: 3-octave periodic inverted Worley (4/8/16 cycles -> 57/29/14 m wavelengths in 230 m tile)
  // matched to shape_detail.bin statistics ([0.44..0.90]) and real-time ray-march Nyquist limits.
  let w0 = ucDetailTileWorleyInv(uvw, 4, 11u);
  let w1 = ucDetailTileWorleyInv(uvw, 8, 23u);
  let w2 = ucDetailTileWorleyInv(uvw, 16, 37u);
  let wFbm = w0 * 0.56 + w1 * 0.30 + w2 * 0.14;
  let wNorm = clamp((wFbm - 0.22) / 0.56, 0.0, 1.0);
  let chR = clamp(mix(orig, mix(0.42, 0.94, wNorm), 0.54), 0.0, 1.0);

  // G: 3-octave coherent cotton-billow Perlin fBm (3/6/12 cycles -> plump rounded puffs, zero pin-prick stipple).
  let p0 = ucDetailTilePerlin(uvw, 3, 53u);
  let p1 = ucDetailTilePerlin(uvw, 6, 71u);
  let p2 = ucDetailTilePerlin(uvw, 12, 89u);
  let pFbm = p0 * 0.56 + p1 * 0.29 + p2 * 0.15;
  let chG = clamp(0.5 + pFbm * 1.22, 0.0, 1.0);

  // B: smooth single-frequency periodic Perlin (3 cycles) dedicated to fold-free surface warp.
  let pWarp = ucDetailTilePerlin(uvw, 3, 131u);
  let chB = clamp(0.5 + pWarp * 1.08, 0.0, 1.0);

  // A: crisp rounded cauliflower micro-domes (8 & 16 cycle inverted Worley + 12 cycle Perlin).
  let hiMix = (w1 * 0.54 + w2 * 0.46) * 0.76 + (0.5 + p2 * 1.15) * 0.24;
  let chA = clamp((hiMix - 0.22) / 0.56, 0.0, 1.0);

  textureStore(ucDstDetailTex, vec3i(gid), vec4f(chR, chG, chB, chA));
}

@compute @workgroup_size(4, 4, 4)
fn ucDetailMipDownsampleMain(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(ucDstMipTex);
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) {
    return;
  }
  let base = vec3i(gid) * 2;
  var acc = vec4f(0.0);
  for (var dz = 0; dz <= 1; dz++) {
    for (var dy = 0; dy <= 1; dy++) {
      for (var dx = 0; dx <= 1; dx++) {
        acc += textureLoad(ucSrcMipTex, base + vec3i(dx, dy, dz), 0);
      }
    }
  }
  textureStore(ucDstMipTex, vec3i(gid), acc * 0.125);
}
