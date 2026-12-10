struct CloudBayerParameters {offsetSlice:vec4f,jitterPixels:vec2f}
@group(3) @binding(3) var<uniform> cloudBayer:CloudBayerParameters;
struct CloudBayerOutput {@location(0) color:vec4f,@location(1) front:f32,@location(2) truncatedLimit:f32}
@fragment fn cloudBayerLayerFragmentMain(@builtin(position) low:vec4f)->CloudBayerOutput {
 let pixel=min(floor(low.xy)*4.0+cloudBayer.offsetSlice.xy,cloudView.viewport.xy-1.0)+.5;
 let ray=cloudSceneRay(pixel);let signal=cloudEvaluateLayerForRay(ray,pixel,i32(cloudBayer.offsetSlice.z));
 return CloudBayerOutput(signal.color,signal.front,ray.truncatedLimit);
}
