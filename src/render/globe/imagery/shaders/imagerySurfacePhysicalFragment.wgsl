// Array evaluation adapted verbatim from Cesium GlobeSurfaceWGSL (Apache-2.0).
// Geometry/MVP uses the already accepted MapZeta surface; evaluation identity is retained in artifacts/migration/imagerySurfaceDraw/reference.
struct GlobeMaterialUniforms {
  textureTranslationAndScale:array<vec4f,256>,
  textureCoordinateRectangle:array<vec4f,256>,
  imageryParameters:array<vec4f,256>,
  imageryBatch:vec4f,
  initialColor:vec4f,
}
@group(2) @binding(0) var imagerySampler0:sampler;
@group(2) @binding(1) var imageryBank0:texture_2d_array<f32>;
@group(2) @binding(2) var imagerySampler1:sampler;
@group(2) @binding(3) var imageryBank1:texture_2d_array<f32>;
@group(2) @binding(4) var<uniform> globeMaterial:GlobeMaterialUniforms;
struct VertexOutput { @builtin(position) position:vec4f, @location(0) textureCoordinates:vec3f, @location(1) normalWC:vec3f, @location(2) positionWC:vec3f, @location(3) positionRelativeWC:vec3f, /*TEMPORAL_VARYINGS*/ }
fn evaluateGlobeImagery(input: VertexOutput) -> vec4f {
  var result = globeMaterial.initialColor;
  let imageryCount = min(u32(globeMaterial.imageryBatch.x), 256u);
  for (var i = 0u; i < imageryCount; i++) {
    let parameters = globeMaterial.imageryParameters[i];
    let selectedCoordinates = select(input.textureCoordinates.xy, input.textureCoordinates.xz, parameters.y != 0.0);
    let tileCoordinates = clamp(selectedCoordinates, vec2f(0.0), vec2f(1.0));
    let rectangle = globeMaterial.textureCoordinateRectangle[i];
    let transform = globeMaterial.textureTranslationAndScale[i];
    let imageryCoordinates = tileCoordinates * transform.zw + transform.xy;
    let layer = i32(parameters.w);
    var color: vec4f;
    if (parameters.z != 0.0) {
      color = textureSample(imageryBank1, imagerySampler1, imageryCoordinates, layer);
    } else {
      color = textureSample(imageryBank0, imagerySampler0, imageryCoordinates, layer);
    }
    // The prepared sRGB source decodes before filtering; all mip/reprojection values are already linear.
    let lowerMask = step(rectangle.xy, tileCoordinates);
    let upperMask = step(tileCoordinates, rectangle.zw);
    let sourceAlpha = color.a * parameters.x * lowerMask.x * lowerMask.y * upperMask.x * upperMask.y;
    let alpha = mix(result.a, 1.0, sourceAlpha);
    let denominator = alpha + sign(alpha) - 1.0;
    let rgb = mix(result.rgb * result.a, color.rgb, sourceAlpha) / denominator;
    result = vec4f(rgb, max(denominator, 0.0));
  }
  return result;
}

// The existing terrain base is already in the color attachment. Each ordered overlay batch outputs premultiplied coverage for hardware source-over.
@fragment fn main(input:VertexOutput)->/*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f {
  let result=evaluateGlobeImagery(input);
  return /*TEMPORAL_RETURN_BEGIN*/applyNaturalLighting(vec4f(result.rgb*result.a,result.a),input.normalWC,input.positionWC/*ATMOSPHERE_ARGUMENT*/)/*TEMPORAL_RETURN_END*/;
}
