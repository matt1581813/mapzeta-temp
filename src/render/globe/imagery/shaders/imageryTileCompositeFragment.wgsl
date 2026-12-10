// MapZeta tile precomposite display: one premultiplied sample of the tile's composite per surface fragment.
// The composite already holds every ordered imagery batch in premultiplied source-over form, so the
// unchanged hardware blend (one, one-minus-src-alpha) reproduces the original batch sequence.
@group(2) @binding(0) var compositeSampler:sampler;
@group(2) @binding(1) var compositeTexture:texture_2d<f32>;
// The temporal slots let TAA build its three-output variant from this same body.
struct VertexOutput { @builtin(position) position:vec4f, @location(0) textureCoordinates:vec3f, /*TEMPORAL_VARYINGS*/ }
@fragment fn main(input:VertexOutput)->/*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f {
  let tile=clamp(input.textureCoordinates.xy,vec2f(0.0),vec2f(1.0));
  return /*TEMPORAL_RETURN_BEGIN*/textureSample(compositeTexture,compositeSampler,vec2f(tile.x,1.0-tile.y))/*TEMPORAL_RETURN_END*/;
}
