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

@group(2) @binding(0) var sourceSampler: sampler;
@group(2) @binding(1) var sourceTexture: texture_2d<f32>;

@fragment
fn imageryReprojectionFragmentMain(
  input: ImageryReprojectionVertexOutput,
) -> @location(0) vec4<f32> {
  return textureSample(sourceTexture, sourceSampler, input.textureCoordinates);
}
