// Shared Terrain Nanite GPU structures, 4x4 bicubic WGS84 patch math, and r32float height atlas sampling.
// Prepended with translateHighLowRelativeToEye.wgsl by TerrainNanitePipeline.

struct TerrainTileMeta {
  anchorHighRefH: vec4<f32>,
  anchorLowErr: vec4<f32>,
  heightRangeRad: vec4<f32>,
  atlasInfo: vec4<u32>,
  controlPoints: array<vec4<f32>, 16>,
  cornerNormals: array<vec4<f32>, 4>,
  minMaxBlocks: array<vec4<f32>, 8>,
}

struct TerrainNaniteUniforms {
  relativeViewProjection: mat4x4<f32>,
  cameraHigh: vec4<f32>,
  cameraLow: vec4<f32>,
  baseColor: vec4<f32>,
  frustumPlanes: array<vec4<f32>, 6>,
  cameraScaled: vec4<f32>,
  ellipsoidInvRadii: vec4<f32>,
  lodParams: vec4<f32>,
  counts: vec4<u32>,
  prevRelativeViewProjection: mat4x4<f32>,
  prevCameraHigh: vec4<f32>,
  prevCameraLow: vec4<f32>,
  hzbFlags: vec4<u32>,
}

struct TerrainPatchNode {
  tileSlot: u32,
  patchX: u32,
  patchY: u32,
  packedDepthMorph: u32,
}

fn tnLagrange4(t: f32) -> vec4<f32> {
  let t0 = t;
  let t1 = t - 0.333333343;
  let t2 = t - 0.666666687;
  let t3 = t - 1.0;
  return vec4<f32>(
    -4.5 * t1 * t2 * t3,
    13.5 * t0 * t2 * t3,
    -13.5 * t0 * t1 * t3,
    4.5 * t0 * t1 * t2
  );
}

fn tnDLagrange4(t: f32) -> vec4<f32> {
  let t0 = t;
  let t1 = t - 0.333333343;
  let t2 = t - 0.666666687;
  let t3 = t - 1.0;
  return vec4<f32>(
    -4.5 * (t2 * t3 + t1 * t3 + t1 * t2),
    13.5 * (t2 * t3 + t0 * t3 + t0 * t2),
    -13.5 * (t1 * t3 + t0 * t3 + t0 * t1),
    4.5 * (t1 * t2 + t0 * t2 + t0 * t1)
  );
}

fn tnEvalSurfacePos(tileIdx: u32, u: f32, v: f32) -> vec3<f32> {
  let wu = tnLagrange4(u);
  let wv = tnLagrange4(v);
  var acc = vec3<f32>(0.0, 0.0, 0.0);
  for (var row: u32 = 0u; row < 4u; row = row + 1u) {
    let wy = wv[row];
    let baseIdx = row * 4u;
    let rowSum =
      tnTiles[tileIdx].controlPoints[baseIdx + 0u].xyz * wu.x +
      tnTiles[tileIdx].controlPoints[baseIdx + 1u].xyz * wu.y +
      tnTiles[tileIdx].controlPoints[baseIdx + 2u].xyz * wu.z +
      tnTiles[tileIdx].controlPoints[baseIdx + 3u].xyz * wu.w;
    acc = acc + rowSum * wy;
  }
  return acc;
}

fn tnEvalSurfaceDerivatives(tileIdx: u32, u: f32, v: f32) -> mat2x3<f32> {
  let wu = tnLagrange4(u);
  let wv = tnLagrange4(v);
  let du = tnDLagrange4(u);
  let dv = tnDLagrange4(v);
  var dPosDu = vec3<f32>(0.0, 0.0, 0.0);
  var dPosDv = vec3<f32>(0.0, 0.0, 0.0);
  for (var row: u32 = 0u; row < 4u; row = row + 1u) {
    let baseIdx = row * 4u;
    let p0 = tnTiles[tileIdx].controlPoints[baseIdx + 0u].xyz;
    let p1 = tnTiles[tileIdx].controlPoints[baseIdx + 1u].xyz;
    let p2 = tnTiles[tileIdx].controlPoints[baseIdx + 2u].xyz;
    let p3 = tnTiles[tileIdx].controlPoints[baseIdx + 3u].xyz;
    let rowPos = p0 * wu.x + p1 * wu.y + p2 * wu.z + p3 * wu.w;
    let rowDu = p0 * du.x + p1 * du.y + p2 * du.z + p3 * du.w;
    dPosDu = dPosDu + rowDu * wv[row];
    dPosDv = dPosDv + rowPos * dv[row];
  }
  return mat2x3<f32>(dPosDu, dPosDv);
}

fn tnEvalGeodeticUp(tileIdx: u32, u: f32, v: f32) -> vec3<f32> {
  let nSW = tnTiles[tileIdx].cornerNormals[0u].xyz;
  let nSE = tnTiles[tileIdx].cornerNormals[1u].xyz;
  let nNW = tnTiles[tileIdx].cornerNormals[2u].xyz;
  let nNE = tnTiles[tileIdx].cornerNormals[3u].xyz;
  let southN = mix(nSW, nSE, u);
  let northN = mix(nNW, nNE, u);
  return normalize(mix(southN, northN, v));
}

fn tnSampleHeightAtlas(
  atlas: texture_2d_array<f32>,
  layer: u32,
  gridSize: u32,
  halo: u32,
  refH: f32,
  u: f32,
  v: f32
) -> f32 {
  let stride = i32(gridSize + halo * 2u);
  let maxCoord = stride - 1;
  let fx = u * f32(gridSize - 1u) + f32(halo);
  let fy = (1.0 - v) * f32(gridSize - 1u) + f32(halo);
  let x0 = clamp(i32(floor(fx)), 0, maxCoord);
  let y0 = clamp(i32(floor(fy)), 0, maxCoord);
  let x1 = min(x0 + 1, maxCoord);
  let y1 = min(y0 + 1, maxCoord);
  let tx = clamp(fx - f32(x0), 0.0, 1.0);
  let ty = clamp(fy - f32(y0), 0.0, 1.0);
  let h00 = textureLoad(atlas, vec2<i32>(x0, y0), i32(layer), 0).r;
  let h10 = textureLoad(atlas, vec2<i32>(x1, y0), i32(layer), 0).r;
  let h01 = textureLoad(atlas, vec2<i32>(x0, y1), i32(layer), 0).r;
  let h11 = textureLoad(atlas, vec2<i32>(x1, y1), i32(layer), 0).r;
  let rel = mix(mix(h00, h10, tx), mix(h01, h11, tx), ty);
  return refH + rel;
}

fn tnReadBlockMinMax(tileIdx: u32, bx: u32, by: u32) -> vec2<f32> {
  let blockIdx = by * 4u + bx;
  let vecIdx = blockIdx >> 1u;
  let packed = tnTiles[tileIdx].minMaxBlocks[vecIdx];
  if ((blockIdx & 1u) == 0u) {
    return packed.xy;
  }
  return packed.zw;
}

// Zero-bloat High/Low tile geographic rectangle unpacked from reserved .w components.
fn tnTileOriginHL(tileIdx: u32) -> vec4<f32> {
  return vec4<f32>(
    tnTiles[tileIdx].cornerNormals[0u].w,
    tnTiles[tileIdx].controlPoints[0u].w,
    tnTiles[tileIdx].cornerNormals[1u].w,
    tnTiles[tileIdx].controlPoints[1u].w
  );
}

fn tnTileSpanRad(tileIdx: u32) -> vec2<f32> {
  return vec2<f32>(
    tnTiles[tileIdx].cornerNormals[2u].w,
    tnTiles[tileIdx].cornerNormals[3u].w
  );
}

// Shared proportional + relief-aware micro-skirt drop used by both Route C vertex displacement and GPU culling.
// Scales by max(1, verticalExaggeration) while staying monotonically non-increasing with depth.
fn tnComputeSkirtDrop(tileIdx: u32, invScale: f32, exag: f32) -> f32 {
  let tileRelief = max(0.0, tnTiles[tileIdx].heightRangeRad.y - tnTiles[tileIdx].heightRangeRad.x);
  let patchSpanApprox = tnTiles[tileIdx].heightRangeRad.z * invScale;
  return clamp(max(patchSpanApprox * 0.10, tileRelief * 0.08), 8.0, 800.0) * max(1.0, exag);
}

fn tnHashColor(seedVal: u32) -> vec3<f32> {
  var h = seedVal * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  h = (h >> 22u) ^ h;
  let r = f32((h >> 0u) & 255u) / 255.0;
  let g = f32((h >> 8u) & 255u) / 255.0;
  let b = f32((h >> 16u) & 255u) / 255.0;
  return vec3<f32>(0.22 + r * 0.72, 0.22 + g * 0.72, 0.22 + b * 0.72);
}
