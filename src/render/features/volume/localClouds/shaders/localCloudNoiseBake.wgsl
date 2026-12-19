// Exact GPU compute baker for AllWeatherJS 96^3 3D periodic cloud noise (MIT):
//   - R: 3-octave linear inverted Worley (5, 11, 21) + mid-octave Perlin (rounded cumulus lobes)
//   - G: 3-octave quintic 3D gradient Perlin (5, 11, 21) (coherent updrafts & curls)
//   - Plus exact cubic box-filter mipmap chain (96 -> 48 -> 24 -> 12 -> 6 -> 3 -> 1).

@group(0) @binding(0) var lcNoiseDst: texture_storage_3d<rgba8unorm, write>;
@group(0) @binding(1) var lcNoiseSrc: texture_3d<f32>;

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

fn lcNbQuintic(t: f32) -> f32 {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

// Exact AllWeatherJS linear inverted Worley F1 (`1 - sqrt(minSq)`) with [0.08..0.92] cell jitter.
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

// Exact AllWeatherJS quintic 3D gradient Perlin noise.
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

@compute @workgroup_size(4, 4, 4)
fn lcBakeNoise96Main(@builtin(global_invocation_id) gid: vec3u) {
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

  // Unlock B & A channels (previously duplicated R/G):
  //   - B: independent low-frequency convective tower growth & macro-cluster field (periods 3 & 7)
  //   - A: decorrelated multi-scale turbulent erosion & wispy edge field (periods 7, 13, 23)
  let growCell = 0.64 * lcNbCells3(uvw, 3, 3137u) + 0.36 * lcNbCells3(uvw, 7, 4219u);
  let growWave = lcNbWaves3(uvw, 4, 2741u);
  let chB = clamp(0.49 + 1.18 * (growCell - 0.5) + 0.34 * growWave, 0.0, 1.0);

  let erodeCell =
    0.50 * lcNbCells3(uvw, 7, 4993u) +
    0.34 * lcNbCells3(uvw, 13, 6131u) +
    0.16 * lcNbCells3(uvw, 23, 7547u);
  let erodeWave = 0.62 * lcNbWaves3(uvw, 9, 5381u) + 0.38 * lcNbWaves3(uvw, 19, 8293u);
  let chA = clamp(0.49 + 1.24 * (erodeCell - 0.5) + 0.24 * erodeWave, 0.0, 1.0);

  textureStore(lcNoiseDst, vec3i(gid), vec4f(chR, chG, chB, chA));
}

@compute @workgroup_size(4, 4, 4)
fn lcMipDownsample3dMain(@builtin(global_invocation_id) gid: vec3u) {
  let dstDims = textureDimensions(lcNoiseDst);
  if (any(gid >= dstDims)) {
    return;
  }
  let srcDims = textureDimensions(lcNoiseSrc);
  if (all(dstDims == vec3u(1u)) && all(srcDims == vec3u(3u))) {
    var acc = vec4f(0.0);
    for (var z = 0; z < 3; z++) {
      for (var y = 0; y < 3; y++) {
        for (var x = 0; x < 3; x++) {
          acc += textureLoad(lcNoiseSrc, vec3i(x, y, z), 0);
        }
      }
    }
    textureStore(lcNoiseDst, vec3i(0, 0, 0), acc * (1.0 / 27.0));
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
