// GPU compute bakers for MapZeta clean-slate local volumetric clouds:
//   1. lcBakeNoise128Main   (128^3 RGBA8): Perlin-Worley macro cloud shape + updraft + tower growth + internal billows
//   2. lcBakeDetail64Main   (64^3  RGBA8): Dedicated high-frequency cauliflower Worley + ridged turbulent wisps + Nubis FBM
//   3. lcBakeCurl128Main    (128^2 RGBA8): Seamless 2D divergence-free Curl-Noise velocity field (macro + wispy swirl)
//   4. lcMipDownsample3dMain: Exact 2x2x2 cubic mipmap downsample for power-of-2 3D volumes.

@group(0) @binding(0) var lcNoiseDst: texture_storage_3d<rgba8unorm, write>;
@group(0) @binding(1) var lcNoiseSrc: texture_3d<f32>;
@group(0) @binding(2) var lcCurlDst: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(3) var lcCurlSrc: texture_2d<f32>;
@group(0) @binding(4) var lcGrowthDst: texture_storage_2d_array<rgba8unorm, write>;

fn lcNbWrap(cell: vec3i, period: i32) -> vec3u {
  let p = vec3i(period);
  return vec3u(((cell % p) + p) % p);
}

fn lcNbHashU32(vIn: u32) -> u32 {
  var h = vIn;
  h ^= h >> 16u;
  h *= 0x7feb352du;
  h ^= h >> 15u;
  h *= 0x846ca68bu;
  h ^= h >> 16u;
  return h;
}

fn lcNbCellRand(cell: vec3i, period: i32, seed: u32) -> vec4f {
  let w = lcNbWrap(cell, period);
  let base = (w.x * 73856093u) ^ (w.y * 19349663u) ^ (w.z * 83492791u) ^ (seed * 2654435761u);
  let h0 = lcNbHashU32(base);
  let h1 = lcNbHashU32(base ^ 0x9e3779b9u);
  let h2 = lcNbHashU32(base ^ 0x85ebca6bu);
  let h3 = lcNbHashU32(base ^ 0xc2b2ae35u);
  let inv = 1.0 / 16777216.0;
  return vec4f(
    f32(h0 & 0xffffffu),
    f32(h1 & 0xffffffu),
    f32(h2 & 0xffffffu),
    f32(h3 & 0xffffffu)
  ) * inv;
}

fn lcNbGrad3(cell: vec3i, period: i32, seed: u32) -> vec3f {
  let r = lcNbCellRand(cell, period, seed ^ 0x51a7u);
  let phi = r.x * 6.28318530718;
  let vz = r.y * 2.0 - 1.0;
  let vr = sqrt(max(0.0, 1.0 - vz * vz));
  return vec3f(cos(phi) * vr, sin(phi) * vr, vz);
}

fn lcNbGrad2(cell: vec2i, period: i32, seed: u32) -> vec2f {
  let r = lcNbCellRand(vec3i(cell.x, cell.y, 0), period, seed ^ 0x3c91u);
  let phi = r.x * 6.28318530718;
  return vec2f(cos(phi), sin(phi));
}

fn lcNbQuintic(t: f32) -> f32 {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

fn lcNbCells3(uvw: vec3f, period: i32, seed: u32) -> f32 {
  let pos = fract(uvw) * f32(period);
  let base = vec3i(floor(pos));
  let f = fract(pos);
  var minSq = 2.0;
  for (var dz = -1; dz <= 1; dz++) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let ofs = vec3i(dx, dy, dz);
        let j = vec3f(0.08) + 0.84 * lcNbCellRand(base + ofs, period, seed).xyz;
        let diff = vec3f(f32(dx), f32(dy), f32(dz)) + j - f;
        minSq = min(minSq, dot(diff, diff));
      }
    }
  }
  return 1.0 - sqrt(max(0.0, minSq));
}

fn lcNbWaves3(uvw: vec3f, period: i32, seed: u32) -> f32 {
  let pos = fract(uvw) * f32(period);
  let base = vec3i(floor(pos));
  let f = fract(pos);
  let u = vec3f(lcNbQuintic(f.x), lcNbQuintic(f.y), lcNbQuintic(f.z));
  let g000 = dot(lcNbGrad3(base + vec3i(0, 0, 0), period, seed), f - vec3f(0.0, 0.0, 0.0));
  let g100 = dot(lcNbGrad3(base + vec3i(1, 0, 0), period, seed), f - vec3f(1.0, 0.0, 0.0));
  let g010 = dot(lcNbGrad3(base + vec3i(0, 1, 0), period, seed), f - vec3f(0.0, 1.0, 0.0));
  let g110 = dot(lcNbGrad3(base + vec3i(1, 1, 0), period, seed), f - vec3f(1.0, 1.0, 0.0));
  let g001 = dot(lcNbGrad3(base + vec3i(0, 0, 1), period, seed), f - vec3f(0.0, 0.0, 1.0));
  let g101 = dot(lcNbGrad3(base + vec3i(1, 0, 1), period, seed), f - vec3f(1.0, 0.0, 1.0));
  let g011 = dot(lcNbGrad3(base + vec3i(0, 1, 1), period, seed), f - vec3f(0.0, 1.0, 1.0));
  let g111 = dot(lcNbGrad3(base + vec3i(1, 1, 1), period, seed), f - vec3f(1.0, 1.0, 1.0));
  let x00 = mix(g000, g100, u.x);
  let x10 = mix(g010, g110, u.x);
  let x01 = mix(g001, g101, u.x);
  let x11 = mix(g011, g111, u.x);
  return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
}

fn lcNbWaves2(uv: vec2f, period: i32, seed: u32) -> f32 {
  let pos = fract(uv) * f32(period);
  let base = vec2i(floor(pos));
  let f = fract(pos);
  let u = vec2f(lcNbQuintic(f.x), lcNbQuintic(f.y));
  let g00 = dot(lcNbGrad2(base + vec2i(0, 0), period, seed), f - vec2f(0.0, 0.0));
  let g10 = dot(lcNbGrad2(base + vec2i(1, 0), period, seed), f - vec2f(1.0, 0.0));
  let g01 = dot(lcNbGrad2(base + vec2i(0, 1), period, seed), f - vec2f(0.0, 1.0));
  let g11 = dot(lcNbGrad2(base + vec2i(1, 1), period, seed), f - vec2f(1.0, 1.0));
  return mix(mix(g00, g10, u.x), mix(g01, g11, u.x), u.y);
}

@compute @workgroup_size(4, 4, 4)
fn lcBakeNoise128Main(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(lcNoiseDst);
  if (any(gid >= dims)) {
    return;
  }
  let uvw = (vec3f(gid) + vec3f(0.5)) / vec3f(dims);
  let low = lcNbWaves3(uvw, 5, 1982u);
  let medium = lcNbWaves3(uvw, 11, 1701u);
  let fineW = lcNbWaves3(uvw, 21, 621u);
  let lobes =
    0.59 * lcNbCells3(uvw, 5, 1982u) +
    0.29 * lcNbCells3(uvw, 11, 1701u) +
    0.12 * lcNbCells3(uvw, 21, 621u);
  let chR = clamp(0.48 + 1.30 * (lobes - 0.5) + 0.19 * medium, 0.0, 1.0);
  let chG = clamp(0.50 + 0.83 * low + 0.30 * medium + 0.15 * fineW, 0.0, 1.0);

  // Independent low-frequency convective tower growth & macro-cluster field (periods 3 & 7).
  let growCell = 0.64 * lcNbCells3(uvw, 3, 3137u) + 0.36 * lcNbCells3(uvw, 7, 4219u);
  let growWave = lcNbWaves3(uvw, 4, 2741u);
  let chB = clamp(0.49 + 1.18 * (growCell - 0.5) + 0.34 * growWave, 0.0, 1.0);

  // Decorrelated internal billow-pocket field (periods 7, 13, 23).
  let erodeCell =
    0.50 * lcNbCells3(uvw, 7, 4993u) +
    0.34 * lcNbCells3(uvw, 13, 6131u) +
    0.16 * lcNbCells3(uvw, 23, 7547u);
  let erodeWave = 0.62 * lcNbWaves3(uvw, 9, 5381u) + 0.38 * lcNbWaves3(uvw, 19, 8293u);
  let chA = clamp(0.49 + 1.24 * (erodeCell - 0.5) + 0.24 * erodeWave, 0.0, 1.0);

  textureStore(lcNoiseDst, vec3i(gid), vec4f(chR, chG, chB, chA));
}

// Dedicated 64^3 high-frequency Horizon Nubis / MSFS-style detail erosion volume:
//   - R: 3-octave crisp cauliflower inverted Worley (periods 4, 8, 16)
//   - G: Ridged turbulent Perlin-Worley shredder (breaks smooth putty lobes into vapor wisps)
//   - B: Fine boiling micro-tufts (periods 10, 20)
//   - A: Pre-blended Nubis detail FBM (single-fetch edge erosion)
@compute @workgroup_size(4, 4, 4)
fn lcBakeDetail64Main(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(lcNoiseDst);
  if (any(gid >= dims)) {
    return;
  }
  let uvw = (vec3f(gid) + vec3f(0.5)) / vec3f(dims);
  let w4 = lcNbCells3(uvw, 4, 9103u);
  let w8 = lcNbCells3(uvw, 8, 11423u);
  let w16 = lcNbCells3(uvw, 16, 14813u);
  let chR = clamp(0.50 + 1.32 * (0.58 * w4 + 0.28 * w8 + 0.14 * w16 - 0.50), 0.0, 1.0);

  // Ridged turbulence (`1 - 2*|perlin|`) mixed with high-freq Worley carves crisp fibrous cloud wisps!
  let p6 = 1.0 - min(1.0, abs(lcNbWaves3(uvw, 6, 17291u)) * 2.35);
  let p12 = 1.0 - min(1.0, abs(lcNbWaves3(uvw, 12, 20347u)) * 2.35);
  let p24 = 1.0 - min(1.0, abs(lcNbWaves3(uvw, 24, 24109u)) * 2.35);
  let ridged = 0.52 * p6 + 0.32 * p12 + 0.16 * p24;
  let chG = clamp(0.50 + 1.25 * (ridged * 0.65 + w8 * 0.35 - 0.55), 0.0, 1.0);

  let w10 = lcNbCells3(uvw, 10, 28657u);
  let w20 = lcNbCells3(uvw, 20, 31991u);
  let p16 = lcNbWaves3(uvw, 16, 35117u);
  let chB = clamp(0.50 + 1.30 * (0.62 * w10 + 0.38 * w20 - 0.50) + 0.22 * p16, 0.0, 1.0);

  let chA = clamp(0.52 * chR + 0.30 * chG + 0.18 * chB, 0.0, 1.0);
  textureStore(lcNoiseDst, vec3i(gid), vec4f(chR, chG, chB, chA));
}

fn lcCurlPotentialMacro(uv: vec2f) -> f32 {
  return 0.65 * lcNbWaves2(uv, 4, 41203u) + 0.35 * lcNbWaves2(uv, 8, 45673u);
}

fn lcCurlPotentialFine(uv: vec2f) -> f32 {
  return 0.60 * lcNbWaves2(uv, 12, 51893u) + 0.40 * lcNbWaves2(uv, 24, 58321u);
}

// Seamless 128^2 2D Divergence-Free Curl-Noise velocity field (rg = macro swirl, ba = fine wispy fringe curl).
@compute @workgroup_size(8, 8, 1)
fn lcBakeCurl128Main(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(lcCurlDst);
  if (any(gid.xy >= dims)) {
    return;
  }
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(dims);
  let epsM = 1.0 / 128.0;
  let dMy = (lcCurlPotentialMacro(uv + vec2f(0.0, epsM)) - lcCurlPotentialMacro(uv - vec2f(0.0, epsM))) / (2.0 * epsM);
  let dMx = (lcCurlPotentialMacro(uv + vec2f(epsM, 0.0)) - lcCurlPotentialMacro(uv - vec2f(epsM, 0.0))) / (2.0 * epsM);
  let curlM = clamp(vec2f(dMy, -dMx) * 0.14 + vec2f(0.5), vec2f(0.0), vec2f(1.0));

  let epsF = 0.5 / 128.0;
  let dFy = (lcCurlPotentialFine(uv + vec2f(0.0, epsF)) - lcCurlPotentialFine(uv - vec2f(0.0, epsF))) / (2.0 * epsF);
  let dFx = (lcCurlPotentialFine(uv + vec2f(epsF, 0.0)) - lcCurlPotentialFine(uv - vec2f(epsF, 0.0))) / (2.0 * epsF);
  let curlF = clamp(vec2f(dFy, -dFx) * 0.045 + vec2f(0.5), vec2f(0.0), vec2f(1.0));

  textureStore(lcCurlDst, vec2i(gid.xy), vec4f(curlM.x, curlM.y, curlF.x, curlF.y));
}

@compute @workgroup_size(4, 4, 4)
fn lcMipDownsample3dMain(@builtin(global_invocation_id) gid: vec3u) {
  let dstDims = textureDimensions(lcNoiseDst);
  if (any(gid >= dstDims)) {
    return;
  }
  let base = vec3i(gid) * 2;
  var acc = vec4f(0.0);
  for (var dz = 0; dz <= 1; dz++) {
    for (var dy = 0; dy <= 1; dy++) {
      for (var dx = 0; dx <= 1; dx++) {
        acc += textureLoad(lcNoiseSrc, base + vec3i(dx, dy, dz), 0);
      }
    }
  }
  textureStore(lcNoiseDst, vec3i(gid), acc * 0.125);
}

@compute @workgroup_size(8, 8, 1)
fn lcMipDownsample2dMain(@builtin(global_invocation_id) gid: vec3u) {
  let dstDims = textureDimensions(lcCurlDst);
  if (any(gid.xy >= dstDims)) {
    return;
  }
  let base = vec2i(gid.xy) * 2;
  let acc =
    textureLoad(lcCurlSrc, base + vec2i(0, 0), 0) +
    textureLoad(lcCurlSrc, base + vec2i(1, 0), 0) +
    textureLoad(lcCurlSrc, base + vec2i(0, 1), 0) +
    textureLoad(lcCurlSrc, base + vec2i(1, 1), 0);
  textureStore(lcCurlDst, vec2i(gid.xy), acc * 0.25);
}

// Bake exact constant-Y 2D slices from lcCloudNoiseTex (128^3, all mip levels) used by lcGrowthAt & base relief:
//   layer 0 (lift):      v = 36.0 / 4480.0 + 0.36
//   layer 1 (cell):      v = 36.0 * 0.000096 + 0.81
//   layer 2 (base lobe): v = 36.0 / 1320.0 + 0.132
@compute @workgroup_size(8, 8, 1)
fn lcBakeGrowthSlicesMain(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(lcGrowthDst);
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= 3u) {
    return;
  }
  let vNorm = select(
    36.0 * (1.0 / 4480.0) + 0.36,
    select(36.0 * 0.000096 + 0.81, 36.0 * (1.0 / 1320.0) + 0.132, gid.z == 2u),
    gid.z >= 1u
  );
  let sizeI = i32(dims.x);
  let yCoord = vNorm * f32(sizeI) - 0.5;
  let yBase = i32(floor(yCoord));
  let fy = fract(yCoord);
  let y0 = ((yBase % sizeI) + sizeI) % sizeI;
  let y1 = (y0 + 1) % sizeI;
  let s0 = textureLoad(lcNoiseSrc, vec3i(i32(gid.x), y0, i32(gid.y)), 0);
  let s1 = textureLoad(lcNoiseSrc, vec3i(i32(gid.x), y1, i32(gid.y)), 0);
  textureStore(lcGrowthDst, vec2i(gid.xy), i32(gid.z), mix(s0, s1, fy));
}
