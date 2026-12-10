// MapZeta tile precomposite display under natural lighting.
// The composite holds the tile's premultiplied linear reflectance. applyNaturalLighting only scales rgb by this
// fragment's irradiance and keeps alpha, so it is linear and identical for every ordered batch at one fragment:
// lighting the composite equals hardware source-over of the separately lit batches.
@group(2) @binding(0) var compositeSampler:sampler;
@group(2) @binding(1) var compositeTexture:texture_2d<f32>;
struct VertexOutput { @builtin(position) position:vec4f, @location(0) textureCoordinates:vec3f, @location(1) normalWC:vec3f, @location(2) positionWC:vec3f, @location(3) positionRelativeWC:vec3f, /*TEMPORAL_VARYINGS*/ }
@fragment fn main(input:VertexOutput)->/*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f {
  let tile=clamp(input.textureCoordinates.xy,vec2f(0.0),vec2f(1.0));
  let reflectance=textureSample(compositeTexture,compositeSampler,vec2f(tile.x,1.0-tile.y));
  return /*TEMPORAL_RETURN_BEGIN*/applyNaturalLighting(reflectance,input.normalWC,input.positionWC/*ATMOSPHERE_ARGUMENT*/)/*TEMPORAL_RETURN_END*/;
}
