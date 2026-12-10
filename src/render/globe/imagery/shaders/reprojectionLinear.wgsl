// Cesium imagery reprojection WGSL (Apache-2.0). Exact shader artifact is frozen under artifacts/migration/imageryReprojection/reference.
struct ImageryReprojectionVertexInput {
  @location(0) position: vec2<f32>,
  @location(1) webMercatorT: f32,
};

struct ImageryReprojectionVertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) textureCoordinates: vec2<f32>,
};

@vertex
fn imageryReprojectionVertexMain(
  input: ImageryReprojectionVertexInput,
) -> ImageryReprojectionVertexOutput {
  var output: ImageryReprojectionVertexOutput;
  output.position = vec4<f32>(
    (input.position.x * 2.0) - 1.0,
    1.0 - (input.position.y * 2.0),
    0.0,
    1.0,
  );
  output.textureCoordinates = vec2<f32>(input.position.x, input.webMercatorT);
  return output;
}

@group(1) @binding(0) var<storage, read> reprojectionRows: array<f32>;
@group(2) @binding(0) var sourceSampler: sampler;
@group(2) @binding(1) var sourceTexture: texture_2d<f32>;

@fragment
fn imageryReprojectionFragmentMain(
  input: ImageryReprojectionVertexOutput,
) -> @location(0) vec4<f32> {
  let size = vec2<i32>(textureDimensions(sourceTexture));
  // Reuse the original 64-row CPU mesh values without raster subpixel
  // interpolation error. No second Mercator formula or per-pixel CPU work.
  let row = clamp(input.position.y / f32(size.y) * 63.0, 0.0, 63.0);
  let lowerRow = min(u32(floor(row)), 62u);
  let t = mix(reprojectionRows[lowerRow * 2u], reprojectionRows[(lowerRow + 1u) * 2u], row - f32(lowerRow));
  let coordinate = vec2<f32>(input.position.x, t * f32(size.y)) - vec2<f32>(0.5);
  let lower = vec2<i32>(floor(coordinate));
  let fraction = fract(coordinate);
  let maximum = size - vec2<i32>(1);
  let p00 = clamp(lower, vec2<i32>(0), maximum);
  let p10 = clamp(lower + vec2<i32>(1, 0), vec2<i32>(0), maximum);
  let p01 = clamp(lower + vec2<i32>(0, 1), vec2<i32>(0), maximum);
  let p11 = clamp(lower + vec2<i32>(1, 1), vec2<i32>(0), maximum);
  return mix(mix(textureLoad(sourceTexture, p00, 0), textureLoad(sourceTexture, p10, 0), fraction.x),
    mix(textureLoad(sourceTexture, p01, 0), textureLoad(sourceTexture, p11, 0), fraction.x), fraction.y);
}
