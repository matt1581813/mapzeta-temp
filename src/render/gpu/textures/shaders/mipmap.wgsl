// Cesium texture mipmap WGSL (Apache-2.0); original preserved in artifacts/migration/textureMipmaps/reference.
struct TextureMipmapVertexInput {
  @location(0) position: vec2<f32>,
};

struct TextureMipmapVertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) textureCoordinates: vec2<f32>,
};

@vertex
fn textureMipmapVertexMain(input: TextureMipmapVertexInput) -> TextureMipmapVertexOutput {
  var output: TextureMipmapVertexOutput;
  output.position = vec4<f32>(input.position, 0.0, 1.0);
  output.textureCoordinates = vec2<f32>(
    input.position.x * 0.5 + 0.5,
    1.0 - (input.position.y * 0.5 + 0.5),
  );
  return output;
}

@group(2) @binding(0) var sourceSampler: sampler;
@group(2) @binding(1) var sourceTexture: texture_2d<f32>;

@fragment
fn textureMipmapFragmentMain(
  input: TextureMipmapVertexOutput,
) -> @location(0) vec4<f32> {
  return textureSample(sourceTexture, sourceSampler, input.textureCoordinates);
}
