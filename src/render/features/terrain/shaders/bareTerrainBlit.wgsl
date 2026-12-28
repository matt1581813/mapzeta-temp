// Layer A bare-terrain heightfield blit: resamples a tile's relative height grid into the
// camera-independent global fixed lon/lat base map (r32float physical height + r8uint meta).
// Applies TerrainModificationMap non-destructively (storing unexaggerated physical height h_mod
// for shallow-water fluid & labels; writing HEIGHTFIELD_NODATA_SENTINEL + HEIGHTFIELD_META_CUTOUT
// on clipped cutouts instead of discarding so cutouts actively clear stale elevation texels).

const PI: f32 = 3.141592653589793;
const HALF_PI: f32 = 1.5707963267948966;
const BT_NODATA_SENTINEL: f32 = -1.0e30;
const BT_META_CUTOUT: u32 = 4u;

struct BlitParams {
  // Geographic tile bounds in radians: (west, south, east, north)
  rect: vec4<f32>,
  // (interiorWidth, interiorHeight, halo, sampleOffsetInFloats)
  grid: vec4<u32>,
  // (referenceHeight, levelDepth, nodataThreshold, hasModMapFlag)
  elev: vec4<f32>,
  // (metaFlags, reserved1, reserved2, reserved3)
  flags: vec4<u32>,
  // High/Low tile origin: (westHigh, westLow, southHigh, southLow)
  originHL: vec4<f32>,
  // (spanLon, spanLat, pad0, pad1)
  spanRad: vec4<f32>,
};

@group(0) @binding(0) var<uniform> params: BlitParams;
@group(0) @binding(1) var<storage, read> tileSamples: array<f32>;
@group(0) @binding(2) var<uniform> btMod: TerrainModifierUniforms;
@group(0) @binding(3) var btModOperator: texture_2d_array<f32>;
@group(0) @binding(4) var btModControl: texture_2d_array<f32>;

struct VsOut {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

struct FsOut {
  @location(0) height: vec4<f32>,
  @location(1) flagsOut: vec4<u32>,
};

@vertex
fn vsMain(@builtin(vertex_index) vertexIndex: u32) -> VsOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 1.0),
    vec2<f32>(1.0, 0.0)
  );
  let uv = corners[vertexIndex];
  let lon = mix(params.rect.x, params.rect.z, uv.x);
  // uv.y = 0 is north (row 0), uv.y = 1 is south (last row).
  let lat = mix(params.rect.w, params.rect.y, uv.y);
  let ndcX = lon / PI;
  let ndcY = lat / HALF_PI;
  var result: VsOut;
  result.position = vec4<f32>(ndcX, ndcY, params.elev.y, 1.0);
  result.uv = uv;
  return result;
}

@fragment
fn fsMain(input: VsOut) -> FsOut {
  let width = params.grid.x;
  let height = params.grid.y;
  let halo = params.grid.z;
  let baseOffset = params.grid.w;
  let stride = width + halo * 2u;
  let maxX = stride - 1u;
  let maxY = height + halo * 2u - 1u;

  let fxFull = clamp(input.uv.x, 0.0, 1.0) * f32(width - 1u) + f32(halo);
  let fyFull = clamp(input.uv.y, 0.0, 1.0) * f32(height - 1u) + f32(halo);
  let x0 = min(u32(floor(fxFull)), maxX);
  let y0 = min(u32(floor(fyFull)), maxY);
  let x1 = min(x0 + 1u, maxX);
  let y1 = min(y0 + 1u, maxY);
  let tx = fxFull - f32(x0);
  let ty = fyFull - f32(y0);

  let s00 = tileSamples[baseOffset + y0 * stride + x0];
  let s10 = tileSamples[baseOffset + y0 * stride + x1];
  let s01 = tileSamples[baseOffset + y1 * stride + x0];
  let s11 = tileSamples[baseOffset + y1 * stride + x1];

  let threshold = params.elev.z;
  let w00 = (1.0 - tx) * (1.0 - ty);
  let w10 = tx * (1.0 - ty);
  let w01 = (1.0 - tx) * ty;
  let w11 = tx * ty;

  var weightedSum: f32 = 0.0;
  var validWeight: f32 = 0.0;
  if (s00 >= threshold) {
    weightedSum += s00 * w00;
    validWeight += w00;
  }
  if (s10 >= threshold) {
    weightedSum += s10 * w10;
    validWeight += w10;
  }
  if (s01 >= threshold) {
    weightedSum += s01 * w01;
    validWeight += w01;
  }
  if (s11 >= threshold) {
    weightedSum += s11 * w11;
    validWeight += w11;
  }
  if (validWeight < 0.5) {
    discard;
  }

  var absHeight = params.elev.x + (weightedSum / validWeight);
  var outFlags = params.flags.x;
  if (params.elev.w > 0.5 && (btMod.counts.x > 0u || btMod.counts.y > 0u)) {
    let tileU = clamp(input.uv.x, 0.0, 1.0);
    // input.uv.y = 0 is north (v = 1), input.uv.y = 1 is south (v = 0).
    let tileV = clamp(1.0 - input.uv.y, 0.0, 1.0);
    let modEval = tmEvaluateModifiers(
      &btMod,
      btModOperator,
      btModControl,
      params.originHL.x,
      params.originHL.y,
      params.originHL.z,
      params.originHL.w,
      params.spanRad.x,
      params.spanRad.y,
      tileU,
      tileV,
      absHeight,
      true
    );
    if (modEval.clipped != 0u) {
      var cutOut: FsOut;
      cutOut.height = vec4<f32>(BT_NODATA_SENTINEL, 0.0, 0.0, 1.0);
      cutOut.flagsOut = vec4<u32>(BT_META_CUTOUT, 0u, 0u, 0u);
      return cutOut;
    }
    // Layer A stores unexaggerated physical elevation h_mod so fluid physics stay invariant under visual exaggeration.
    absHeight = modEval.modifiedHeight;
  }

  var result: FsOut;
  result.height = vec4<f32>(absHeight, 0.0, 0.0, 1.0);
  result.flagsOut = vec4<u32>(outFlags, 0u, 0u, 0u);
  return result;
}
