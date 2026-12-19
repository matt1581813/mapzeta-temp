// Native GPU startup compute baker for MapZeta volumetric clouds (zero external three-geospatial noise dependency):
//   1. ucBakeNativeGoncharShape96Main -> 96^3 rgba8unorm exact clouds.gonchar.ai 3D erosion volume:
//        R = 3D gradient Perlin (4, 8) + LINEAR inverted Worley F1 (4, 8, 16) — airy cotton vapor, zero bubble-wrap
//        G = 0.5 + 1.24 * (mix(linearWorley16, linearWorley32, 0.35) - 0.5)
//   2. ucBakeNativeTailfinShape96Main -> 96^3 rgba8unorm exact felixpy/tailfin 3D macro billow volume:
//        R = Perlin-Worley baseShape (mean ~0.288, sampled at 8050 m period), G = w6, B = w11, A = w18
//   3. ucBakeNativeDetailStage1Main + ucBakeNativeDetailCurl64Main -> 64^3 rgba8unorm exact Tailfin curl-advected detail:
//        R   = smooth billows pre-advected by +4.8 * discreteCurl / 64 along divergence-free vector potential
//        GBA = discrete divergence-free 3D curl (0.5 + curl * 1.65) driving 4-octave cascade (2970->946->270->79 m)
//   4. ucBakeNativeDisp2dMain + ucBakeNativeWeatherArrayMain -> 512^2 x 3 rgba8unorm periodic weather array:
//        Slice 0: exact Tailfin 4-ch synoptic weather (cov, tower, topHeight, fineMod; 64 km period)
//        Slice 1: exact Gonchar 4-ch 6-octave periodic 2D gradient Perlin displacement map (8..256 cycles)
//        Slice 2: exact Gonchar climate() domain-warped 2-layer weather map (RG = lower/upper climate, BA = macro)

@group(0) @binding(0) var ucNativeDst3d: texture_storage_3d<rgba8unorm, write>;
@group(0) @binding(1) var ucNativeDst2dArray: texture_storage_2d_array<rgba8unorm, write>;
@group(0) @binding(2) var ucNativeSrc3d: texture_3d<f32>;
@group(0) @binding(3) var ucNativeSrc2d: texture_2d<f32>;
@group(0) @binding(4) var ucNativeRepeatLinear: sampler;
@group(0) @binding(5) var ucNativeDst2d: texture_storage_2d<rgba8unorm, write>;

fn ucNbWrapCell3(cell: vec3i, period: i32) -> vec3u {
  let p = vec3i(period);
  return vec3u(((cell % p) + p) % p);
}

fn ucNbWrapCell2(cell: vec2i, period: i32) -> vec2u {
  let p = vec2i(period);
  return vec2u(((cell % p) + p) % p);
}

fn ucNbHashU32(vIn: u32) -> u32 {
  var h = vIn;
  h ^= h >> 16u;
  h *= 0x7feb352du;
  h ^= h >> 15u;
  h *= 0x846ca68bu;
  h ^= h >> 16u;
  return h;
}

fn ucNbHash3(cell: vec3i, period: i32, seed: u32) -> vec3f {
  let w = ucNbWrapCell3(cell, period);
  let base = (w.x * 73856093u) ^ (w.y * 19349663u) ^ (w.z * 83492791u) ^ (seed * 2654435761u);
  let h0 = ucNbHashU32(base);
  let h1 = ucNbHashU32(base ^ 0x9e3779b9u);
  let h2 = ucNbHashU32(base ^ 0x85ebca6bu);
  let inv = 1.0 / 16777216.0;
  return vec3f(f32(h0 & 0xffffffu), f32(h1 & 0xffffffu), f32(h2 & 0xffffffu)) * inv;
}

fn ucNbHash1_3d(cell: vec3i, period: i32, seed: u32) -> f32 {
  let w = ucNbWrapCell3(cell, period);
  let base = (w.x * 73856093u) ^ (w.y * 19349663u) ^ (w.z * 83492791u) ^ (seed * 2654435761u);
  return f32(ucNbHashU32(base) & 0xffffffu) * (1.0 / 16777216.0);
}

fn ucNbHash1_2d(cell: vec2i, period: i32, seed: u32) -> f32 {
  let w = ucNbWrapCell2(cell, period);
  let base = (w.x * 73856093u) ^ (w.y * 19349663u) ^ (seed * 2654435761u);
  return f32(ucNbHashU32(base) & 0xffffffu) * (1.0 / 16777216.0);
}

fn ucNbGrad2(cell: vec2i, period: i32, seed: u32) -> vec2f {
  let ang = ucNbHash1_2d(cell, period, seed) * 6.28318530718;
  return vec2f(cos(ang), sin(ang));
}

// Uniform unit-sphere gradient matching clouds.gonchar.ai noise.js:29-32.
fn ucNbGrad3(cell: vec3i, period: i32, seed: u32) -> vec3f {
  let h = ucNbHash3(cell, period, seed);
  let ang = h.x * 6.28318530718;
  let vz = h.y * 2.0 - 1.0;
  let vr = sqrt(max(0.0, 1.0 - vz * vz));
  return vec3f(cos(ang) * vr, sin(ang) * vr, vz);
}

fn ucNbQuintic(t: f32) -> f32 {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

// Periodic 2D value noise in [0, 1] (Tailfin weather map).
fn ucNbValue2(uv: vec2f, period: i32, seed: u32) -> f32 {
  let pos = fract(uv) * f32(period);
  let base = vec2i(floor(pos));
  let f = fract(pos);
  let u = f * f * (3.0 - 2.0 * f);
  let a = ucNbHash1_2d(base + vec2i(0, 0), period, seed);
  let b = ucNbHash1_2d(base + vec2i(1, 0), period, seed);
  let c = ucNbHash1_2d(base + vec2i(0, 1), period, seed);
  let d = ucNbHash1_2d(base + vec2i(1, 1), period, seed);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// Periodic 2D gradient Perlin noise (exact clouds.gonchar.ai noise.js).
fn ucNbPerlin2(uv: vec2f, period: i32, seed: u32) -> f32 {
  let pos = fract(uv) * f32(period);
  let base = vec2i(floor(pos));
  let f = fract(pos);
  let u = vec2f(ucNbQuintic(f.x), ucNbQuintic(f.y));
  let g00 = dot(ucNbGrad2(base + vec2i(0, 0), period, seed), f - vec2f(0.0, 0.0));
  let g10 = dot(ucNbGrad2(base + vec2i(1, 0), period, seed), f - vec2f(1.0, 0.0));
  let g01 = dot(ucNbGrad2(base + vec2i(0, 1), period, seed), f - vec2f(0.0, 1.0));
  let g11 = dot(ucNbGrad2(base + vec2i(1, 1), period, seed), f - vec2f(1.0, 1.0));
  return mix(mix(g00, g10, u.x), mix(g01, g11, u.x), u.y);
}

// Periodic 3D gradient Perlin noise (exact clouds.gonchar.ai noise.js).
fn ucNbPerlin3(uvw: vec3f, period: i32, seed: u32) -> f32 {
  let pos = fract(uvw) * f32(period);
  let base = vec3i(floor(pos));
  let f = fract(pos);
  let u = vec3f(ucNbQuintic(f.x), ucNbQuintic(f.y), ucNbQuintic(f.z));
  let g000 = dot(ucNbGrad3(base + vec3i(0, 0, 0), period, seed), f - vec3f(0.0, 0.0, 0.0));
  let g100 = dot(ucNbGrad3(base + vec3i(1, 0, 0), period, seed), f - vec3f(1.0, 0.0, 0.0));
  let g010 = dot(ucNbGrad3(base + vec3i(0, 1, 0), period, seed), f - vec3f(0.0, 1.0, 0.0));
  let g110 = dot(ucNbGrad3(base + vec3i(1, 1, 0), period, seed), f - vec3f(1.0, 1.0, 0.0));
  let g001 = dot(ucNbGrad3(base + vec3i(0, 0, 1), period, seed), f - vec3f(0.0, 0.0, 1.0));
  let g101 = dot(ucNbGrad3(base + vec3i(1, 0, 1), period, seed), f - vec3f(1.0, 0.0, 1.0));
  let g011 = dot(ucNbGrad3(base + vec3i(0, 1, 1), period, seed), f - vec3f(0.0, 1.0, 1.0));
  let g111 = dot(ucNbGrad3(base + vec3i(1, 1, 1), period, seed), f - vec3f(1.0, 1.0, 1.0));
  let x00 = mix(g000, g100, u.x);
  let x10 = mix(g010, g110, u.x);
  let x01 = mix(g001, g101, u.x);
  let x11 = mix(g011, g111, u.x);
  return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
}

// Periodic 3D value noise in [0, 1] (Tailfin).
fn ucNbValue3(uvw: vec3f, period: i32, seed: u32) -> f32 {
  let pos = fract(uvw) * f32(period);
  let base = vec3i(floor(pos));
  let f = fract(pos);
  let u = f * f * (3.0 - 2.0 * f);
  let c000 = ucNbHash1_3d(base + vec3i(0, 0, 0), period, seed);
  let c100 = ucNbHash1_3d(base + vec3i(1, 0, 0), period, seed);
  let c010 = ucNbHash1_3d(base + vec3i(0, 1, 0), period, seed);
  let c110 = ucNbHash1_3d(base + vec3i(1, 1, 0), period, seed);
  let c001 = ucNbHash1_3d(base + vec3i(0, 0, 1), period, seed);
  let c101 = ucNbHash1_3d(base + vec3i(1, 0, 1), period, seed);
  let c011 = ucNbHash1_3d(base + vec3i(0, 1, 1), period, seed);
  let c111 = ucNbHash1_3d(base + vec3i(1, 1, 1), period, seed);
  let x00 = mix(c000, c100, u.x);
  let x10 = mix(c010, c110, u.x);
  let x01 = mix(c001, c101, u.x);
  let x11 = mix(c011, c111, u.x);
  return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
}

// Exact LINEAR inverted Worley F1: 1 - min(1, sqrt(d2)) — zero bubble-wrap plastic spheres (Gonchar & Cloud-Lab).
fn ucNbLinearWorley3(uvw: vec3f, period: i32, seed: u32) -> f32 {
  let pos = fract(uvw) * f32(period);
  let base = vec3i(floor(pos));
  let f = fract(pos);
  var minSq = 1.0;
  for (var dz = -1; dz <= 1; dz++) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let ofs = vec3i(dx, dy, dz);
        let jitter = ucNbHash3(base + ofs, period, seed);
        let diff = vec3f(f32(dx), f32(dy), f32(dz)) + jitter - f;
        minSq = min(minSq, dot(diff, diff));
      }
    }
  }
  return 1.0 - sqrt(minSq);
}

// Hermite-smoothed periodic inverted Worley billow (exact felixpy/tailfin cloud-noise.ts:78-81).
fn ucNbTailfinWorley3(uvw: vec3f, period: i32, seed: u32) -> f32 {
  let pos = fract(uvw) * f32(period);
  let base = vec3i(floor(pos));
  let f = fract(pos);
  var minSq = 10.0;
  for (var dz = -1; dz <= 1; dz++) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let ofs = vec3i(dx, dy, dz);
        let jitter = ucNbHash3(base + ofs, period, seed);
        let diff = vec3f(f32(dx), f32(dy), f32(dz)) + jitter - f;
        minSq = min(minSq, dot(diff, diff));
      }
    }
  }
  let inv = 1.0 - min(1.0, sqrt(minSq) * 1.04);
  return inv * inv * (3.0 - 2.0 * inv);
}

// 1) Exact clouds.gonchar.ai 96^3 3D erosion volume (noise.js:97-113):
//    R = Perlin(4)*0.64 + Perlin(8)*0.25 + LinearWorley(4)*0.57 + LinearWorley(8)*0.29 + LinearWorley(16)*0.14
//    G = 0.5 + 1.24 * (mix(LinearWorley(16), LinearWorley(32), 0.35) - 0.5)
@compute @workgroup_size(4, 4, 4)
fn ucBakeNativeGoncharShape96Main(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(ucNativeDst3d);
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) {
    return;
  }
  let uvw = (vec3f(gid) + vec3f(0.5)) / vec3f(dims);
  let p4 = ucNbPerlin3(uvw, 4, 1103u) * 0.64;
  let p8 = ucNbPerlin3(uvw, 8, 2207u) * 0.25;
  let w4 = ucNbLinearWorley3(uvw, 4, 3313u);
  let w8 = ucNbLinearWorley3(uvw, 8, 4421u);
  let w16 = ucNbLinearWorley3(uvw, 16, 5527u);
  let w32 = ucNbLinearWorley3(uvw, 32, 6637u);
  let chR = clamp(p4 + p8 + w4 * 0.57 + w8 * 0.29 + w16 * 0.14, 0.0, 1.0);
  let chG = clamp(0.5 + 1.24 * (mix(w16, w32, 0.35) - 0.5), 0.0, 1.0);
  textureStore(ucNativeDst3d, vec3i(gid), vec4f(chR, chG, chR, chG));
}

// 2) Exact felixpy/tailfin 96^3 3D macro shape volume (cloud-noise.ts:173-233, sampled at 8050 m period).
@compute @workgroup_size(4, 4, 4)
fn ucBakeNativeTailfinShape96Main(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(ucNativeDst3d);
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) {
    return;
  }
  let uvw = (vec3f(gid) + vec3f(0.5)) / vec3f(dims);
  let pFbm =
    ucNbValue3(uvw, 4, 101u) * 0.54 +
    ucNbValue3(uvw + vec3f(0.37, 0.19, 0.61), 8, 211u) * 0.30 +
    ucNbValue3(uvw + vec3f(0.71, 0.43, 0.29), 16, 307u) * 0.16;

  let w4 = ucNbTailfinWorley3(uvw, 4, 1337u);
  let w6 = ucNbTailfinWorley3(uvw, 6, 4219u);
  let w11 = ucNbTailfinWorley3(uvw, 11, 7919u);
  let w18 = ucNbTailfinWorley3(uvw, 18, 15485u);

  let worleyMacro = w4 * 0.60 + w6 * 0.40;
  let lowBound = (1.0 - worleyMacro) * 0.72;
  let perlinWorley = clamp((pFbm - lowBound) / (1.0 - lowBound + 1e-4), 0.0, 1.0);
  let baseShape = clamp(perlinWorley * 0.62 + worleyMacro * 0.38, 0.0, 1.0);
  textureStore(ucNativeDst3d, vec3i(gid), vec4f(baseShape, w6, w11, w18));
}

// 3a) Tailfin 64^3 detail Pass 1: compute raw billows (R) and scalar stream potential wisp (G).
@compute @workgroup_size(4, 4, 4)
fn ucBakeNativeDetailStage1Main(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(ucNativeDst3d);
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) {
    return;
  }
  let uvw = (vec3f(gid) + vec3f(0.5)) / vec3f(dims);
  let d5 = ucNbTailfinWorley3(uvw, 5, 21013u);
  let d10 = ucNbTailfinWorley3(uvw, 10, 37199u);
  let d18 = ucNbTailfinWorley3(uvw, 18, 54881u);
  let wisp =
    ucNbValue3(uvw, 8, 61333u) * 0.56 +
    ucNbValue3(uvw, 16, 71993u) * 0.44;
  let billows = clamp(d5 * 0.61 + d10 * 0.32 + d18 * 0.21 + (wisp - 0.5) * 0.38, 0.0, 1.0);
  textureStore(ucNativeDst3d, vec3i(gid), vec4f(billows, wisp, 0.0, 1.0));
}

fn ucNbLoadPotential(x: i32, y: i32, z: i32, mask: i32) -> f32 {
  return textureLoad(ucNativeSrc3d, vec3i(x & mask, y & mask, z & mask), 0).g;
}

// 3b) Tailfin 64^3 detail Pass 2: exact divergence-free discrete curl + +4.8-voxel billow advection (cloud-noise.ts:292-326).
@compute @workgroup_size(4, 4, 4)
fn ucBakeNativeDetailCurl64Main(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(ucNativeDst3d);
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) {
    return;
  }
  let n = i32(dims.x);
  let mask = n - 1;
  let x = i32(gid.x);
  let y = i32(gid.y);
  let z = i32(gid.z);

  let curlX =
    ucNbLoadPotential(x, y + 1, z, mask) -
    ucNbLoadPotential(x, y - 1, z, mask) -
    ucNbLoadPotential(x + 15, y + 31, z + 8, mask) +
    ucNbLoadPotential(x + 15, y + 31, z + 6, mask);
  let curlY =
    ucNbLoadPotential(x + 34, y + 9, z + 26, mask) -
    ucNbLoadPotential(x + 34, y + 9, z + 24, mask) -
    ucNbLoadPotential(x + 1, y, z, mask) +
    ucNbLoadPotential(x - 1, y, z, mask);
  let curlZ =
    ucNbLoadPotential(x + 16, y + 31, z + 7, mask) -
    ucNbLoadPotential(x + 14, y + 31, z + 7, mask) -
    ucNbLoadPotential(x + 34, y + 10, z + 25, mask) +
    ucNbLoadPotential(x + 34, y + 8, z + 25, mask);

  let invN = 1.0 / f32(n);
  let warpedUvw = fract(
    vec3f(
      (f32(x) + 0.5 + 4.8 * curlX) * invN,
      (f32(y) + 0.5 + 4.8 * curlY) * invN,
      (f32(z) + 0.5 + 4.8 * curlZ) * invN
    )
  );
  let warped = textureSampleLevel(ucNativeSrc3d, ucNativeRepeatLinear, warpedUvw, 0.0).r;
  let outVal = vec4f(
    clamp(warped, 0.0, 1.0),
    clamp(0.5 + curlX * 1.65, 0.0, 1.0),
    clamp(0.5 + curlY * 1.65, 0.0, 1.0),
    clamp(0.5 + curlZ * 1.65, 0.0, 1.0)
  );
  textureStore(ucNativeDst3d, vec3i(gid), outVal);
}

// 4a) Exact clouds.gonchar.ai 512^2 6-octave periodic 2D gradient Perlin displacement map (noise.js:115-125).
@compute @workgroup_size(8, 8, 1)
fn ucBakeNativeDisp2dMain(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(ucNativeDst2d);
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(dims);
  var disp = vec4f(0.5);
  for (var ch = 0u; ch < 4u; ch++) {
    var acc = 0.5;
    var amp = 0.59;
    var period = 8;
    for (var oct = 0u; oct < 6u; oct++) {
      let seed = 40001u + ch * 7919u + oct * 977u;
      acc += ucNbPerlin2(uv, period, seed) * amp;
      amp *= 0.56;
      period *= 2;
    }
    let v = clamp(acc, 0.0, 1.0);
    if (ch == 0u) {
      disp.x = v;
    } else if (ch == 1u) {
      disp.y = v;
    } else if (ch == 2u) {
      disp.z = v;
    } else {
      disp.w = v;
    }
  }
  textureStore(ucNativeDst2d, vec2i(gid.xy), disp);
}

// 4b) Populate 512^2 x 3 weather array:
//     Slice 0: exact felixpy/tailfin createWeatherMapTexture (cloud-noise.ts:380-440)
//     Slice 1: exact clouds.gonchar.ai 6-octave 2D gradient Perlin displacement map
//     Slice 2: exact clouds.gonchar.ai climate() domain-warped 2-layer weather map (clouds.js:61-68)
@compute @workgroup_size(8, 8, 1)
fn ucBakeNativeWeatherArrayMain(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(ucNativeDst2dArray);
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(dims);

  // Slice 0: Exact felixpy/tailfin createWeatherMapTexture (64 km world span)
  let warpU =
    (ucNbValue2(uv, 2, 1777u) - 0.5) * 0.15 +
    (ucNbValue2(uv + vec2f(0.13, 0.41), 4, 3011u) - 0.5) * 0.095;
  let warpV =
    (ucNbValue2(uv + vec2f(0.37, 0.19), 2, 1777u) - 0.5) * 0.15 +
    (ucNbValue2(uv + vec2f(0.59, 0.07), 4, 3011u) - 0.5) * 0.095;
  let wuv = uv + vec2f(warpU, warpV);

  let n2 = ucNbValue2(wuv, 2, 1777u);
  let n3 = ucNbValue2(wuv + vec2f(0.23, 0.61), 3, 2411u);
  let n4 = ucNbValue2(wuv + vec2f(0.41, 0.17), 4, 3011u);
  let n8 = ucNbValue2(wuv + vec2f(0.67, 0.53), 8, 5023u);
  let n16 = ucNbValue2(wuv + vec2f(0.19, 0.83), 16, 8017u);
  let n32 = ucNbValue2(wuv + vec2f(0.73, 0.37), 32, 12041u);

  let synopticFront = n2 * 0.52 + n3 * 0.48;
  let dryBreakMask = smoothstep(0.26, 0.64, synopticFront);
  let clusterField = n4 * 0.50 + n8 * 0.34 + n16 * 0.16;
  let rawCov = clusterField * (0.38 + 0.62 * dryBreakMask) + synopticFront * 0.25;
  let cov = clamp((rawCov - 0.17) / 0.54, 0.0, 1.0);

  let towerNoise =
    ucNbValue2(wuv, 5, 20021u) * 0.56 +
    ucNbValue2(wuv + vec2f(0.19, 0.31), 16, 8017u) * 0.28 +
    dryBreakMask * 0.16;
  let tower = clamp((towerNoise - 0.28) / 0.48, 0.0, 1.0);

  let topRaw =
    ucNbValue2(wuv, 7, 31019u) * 0.42 +
    tower * 0.42 +
    dryBreakMask * 0.16;
  let topHeight = 0.24 + 0.76 * pow(clamp(topRaw, 0.0, 1.0), 1.28);
  let fineMod = 0.50 + 0.50 * (n8 * 0.32 + n16 * 0.42 + n32 * 0.26);
  textureStore(ucNativeDst2dArray, vec2i(gid.xy), 0, vec4f(cov, tower, clamp(topHeight, 0.0, 1.0), clamp(fineMod, 0.0, 1.0)));

  // Slice 1: Copy exact Gonchar 6-octave 2D displacement map
  let disp = textureLoad(ucNativeSrc2d, vec2i(gid.xy), 0);
  textureStore(ucNativeDst2dArray, vec2i(gid.xy), 1, disp);

  // Slice 2: Exact clouds.gonchar.ai climate(seed = 1.0) multi-scale domain-warped weather map
  let key = vec2f(0.361, 0.217);
  let mask = textureSampleLevel(ucNativeSrc2d, ucNativeRepeatLinear, fract(uv + key), 0.0);
  let body = textureSampleLevel(ucNativeSrc2d, ucNativeRepeatLinear, fract(uv * 2.0 - key + 0.034 * mask.zw), 0.0);
  let wisps = textureSampleLevel(ucNativeSrc2d, ucNativeRepeatLinear, fract(uv * 5.0 + key + 0.042 * body.xy), 0.0);
  let weather = 0.61 * mask.rg + 0.31 * body.ba + 0.08 * wisps.gr;
  let climateRG = clamp(vec2f(0.5) + 1.30 * (weather - vec2f(0.5)), vec2f(0.0), vec2f(1.0));
  textureStore(ucNativeDst2dArray, vec2i(gid.xy), 2, vec4f(climateRG, mask.r, body.b));
}

// Fast spherical-cap convex Worley (1 - r^2): C-infinity smooth rounded cumulus domes + crisp tight valleys, ZERO sqrt cost!
fn ucNbConvexDomeWorley3(uvw: vec3f, period: i32, seed: u32) -> f32 {
  let p = uvw * f32(period);
  let base = vec3i(floor(p));
  let f = fract(p);
  var minSq = 9.0;
  for (var dz = -1; dz <= 1; dz++) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let ofs = vec3i(dx, dy, dz);
        let jitter = ucNbHash3(base + ofs, period, seed);
        let diff = vec3f(f32(dx), f32(dy), f32(dz)) + jitter - f;
        minSq = min(minSq, dot(diff, diff));
      }
    }
  }
  return clamp(1.0 - minSq * 1.18, 0.0, 1.0);
}

// 5) Dedicated 128^3 RGBA8 tileable low3d volumetric detail texture (V4: Dual Spherical-Cap + Gonchar Linear Worley + Curl Advection):
//    R = 60% Convex spherical-cap Worley + 40% Gonchar linear-inverted Worley pre-advected by +4.0-voxel divergence-free curl
//    G = Crisp linear-inverted Worley fold creases (65% linear + 35% convex dome) for razor-sharp close-up cumulus crevices
//    B = Divergence-free curl-advected fibrous wispy Perlin + puff fBm (silky wind-streaked skirts & undersides)
//    A = High-frequency curl-advected wispy breakup erosion mask
@compute @workgroup_size(4, 4, 4)
fn ucBakeLow3dNoise128Main(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(ucNativeDst3d);
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) {
    return;
  }
  let uvw = (vec3f(gid) + vec3f(0.5)) / vec3f(dims);

  // Exact periodic divergence-free curl from 3 uncorrelated Perlin vector potentials (psi_x, psi_y, psi_z):
  // Central difference over eps = 1/64 gives ~+4.0 voxels (~0.031 UVW) of volume-preserving turbulent billow advection!
  let eps = 1.0 / 64.0;
  let dx = vec3f(eps, 0.0, 0.0);
  let dy = vec3f(0.0, eps, 0.0);
  let dz = vec3f(0.0, 0.0, eps);
  let dPsiZ_dy = ucNbPerlin3(uvw + dy, 4, 8311u) - ucNbPerlin3(uvw - dy, 4, 8311u);
  let dPsiY_dz = ucNbPerlin3(uvw + dz, 4, 8209u) - ucNbPerlin3(uvw - dz, 4, 8209u);
  let dPsiX_dz = ucNbPerlin3(uvw + dz, 4, 8101u) - ucNbPerlin3(uvw - dz, 4, 8101u);
  let dPsiZ_dx = ucNbPerlin3(uvw + dx, 4, 8311u) - ucNbPerlin3(uvw - dx, 4, 8311u);
  let dPsiY_dx = ucNbPerlin3(uvw + dx, 4, 8209u) - ucNbPerlin3(uvw - dx, 4, 8209u);
  let dPsiX_dy = ucNbPerlin3(uvw + dy, 4, 8101u) - ucNbPerlin3(uvw - dy, 4, 8101u);
  let curlRaw = vec3f(dPsiZ_dy - dPsiY_dz, dPsiX_dz - dPsiZ_dx, dPsiY_dx - dPsiX_dy);
  // 0.145 * curlRaw shifts ~4.0 voxels in 128^3 without self-folding creases
  let advUvw = fract(uvw + curlRaw * 0.145);
  let advFine = fract(uvw + curlRaw * 0.095);
  let wUvw = fract(uvw + curlRaw * 0.175);

  // R: 60% spherical-cap Worley + 40% Gonchar linear-inverted Worley (breaks foam-ball uniformity into crisp billowing lobes!)
  let p4 = ucNbPerlin3(advUvw, 4, 6101u) * 0.5 + 0.5;
  let domeMacro =
    0.56 * ucNbConvexDomeWorley3(advUvw, 4, 6301u) +
    0.30 * ucNbConvexDomeWorley3(advUvw, 8, 6421u) +
    0.14 * ucNbConvexDomeWorley3(advUvw, 16, 6529u);
  let linMacro =
    0.56 * ucNbLinearWorley3(advUvw, 4, 6317u) +
    0.30 * ucNbLinearWorley3(advUvw, 8, 6449u) +
    0.14 * ucNbLinearWorley3(advUvw, 16, 6551u);
  let dualMacro = mix(domeMacro, linMacro, 0.40);
  let billowMacro = clamp((mix(dualMacro, p4, 0.16) - 0.18) / 0.62, 0.0, 1.0);

  // G: High-contrast tumbling fold creases (65% Gonchar linear Worley ridges + 35% convex domes -> crisp shadowed sub-lobes!)
  let domeFine = 0.64 * ucNbConvexDomeWorley3(advFine, 10, 7103u) + 0.36 * ucNbConvexDomeWorley3(advFine, 20, 7211u);
  let linFine = 0.64 * ucNbLinearWorley3(advFine, 10, 7127u) + 0.36 * ucNbLinearWorley3(advFine, 20, 7243u);
  let billowFine = clamp((mix(domeFine, linFine, 0.65) - 0.20) / 0.58, 0.0, 1.0);

  // B: Divergence-free curl-advected wispy streamlines + cotton puffs (fibrous skirts & undersides)
  let wp6 = ucNbPerlin3(wUvw, 6, 8419u);
  let wp12 = ucNbPerlin3(wUvw, 12, 8527u);
  let wp24 = ucNbPerlin3(wUvw, 24, 8629u);
  let wispyRaw = clamp(0.50 + 0.88 * (wp6 * 0.52 + wp12 * 0.32 + wp24 * 0.16), 0.0, 1.0);
  let wispyFbm = clamp(mix(wispyRaw, billowMacro, 0.28), 0.0, 1.0);

  // A: Fine wispy breakup erosion mask (curled Perlin + linear Worley filaments)
  let breakP = 0.50 + 0.82 * (ucNbPerlin3(wUvw, 10, 9103u) * 0.56 + ucNbPerlin3(wUvw, 20, 9209u) * 0.44);
  let breakW = clamp((ucNbLinearWorley3(wUvw, 14, 9311u) - 0.18) / 0.64, 0.0, 1.0);
  let wispyBreak = clamp(mix(breakP, breakW, 0.48), 0.0, 1.0);

  textureStore(ucNativeDst3d, vec3i(gid), vec4f(billowMacro, billowFine, wispyFbm, wispyBreak));
}
