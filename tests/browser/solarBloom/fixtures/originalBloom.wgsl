// Original unadapted Cesium vertex-buffer shader (Apache-2.0).
struct BloomParameters {
  // xy: inverse destination extent; zw: one source-texel blur direction.
  extentDirection:vec4f,
  // x: stored source to exposed light; y: exposed light to output storage.
  // zw: original bright-pass threshold and offset.
  photometry:vec4f,
  // xy: top-left-origin center in destination pixels; z: local radius; w: average luminance.
  region:vec4f,
};
@group(1) @binding(0) var<uniform> parameters:BloomParameters;
@group(2) @binding(0) var sourceColor:texture_2d<f32>;
@group(2) @binding(1) var bloomColor:texture_2d<f32>;
@vertex fn bloomVertexMain(@location(0) position:vec2f)->@builtin(position) vec4f {
  return vec4f(position,0.0,1.0);
}
// Explicit bilinear clamp supports non-filterable float targets without a sampler.
fn sampleClamped(image:texture_2d<f32>,uv:vec2f)->vec4f {
  let size=vec2i(textureDimensions(image));
  let point=uv*vec2f(size)-vec2f(0.5);
  let base=vec2i(floor(point));
  let fraction=fract(point);
  let upper=size-vec2i(1);
  let a=textureLoad(image,clamp(base,vec2i(0),upper),0);
  let b=textureLoad(image,clamp(base+vec2i(1,0),vec2i(0),upper),0);
  let c=textureLoad(image,clamp(base+vec2i(0,1),vec2i(0),upper),0);
  let d=textureLoad(image,clamp(base+vec2i(1,1),vec2i(0),upper),0);
  return mix(mix(a,b,fraction.x),mix(c,d,fraction.x),fraction.y);
}
@fragment fn bloomBrightMain(@builtin(position) position:vec4f)->@location(0) vec4f {
  let uv=position.xy*parameters.extentDirection.xy;
  let color=max(sampleClamped(sourceColor,uv).rgb,vec3f(0.0))*parameters.photometry.x;
  let luminance=dot(color,vec3f(0.2126,0.7152,0.0722));
  // The original Yxy transform divides by zero for black. Preserve black explicitly.
  if (luminance<=0.0) { return vec4f(0.0); }
  let avg=parameters.region.w;
  let key=max(0.0,1.5-1.5/(avg*0.1+1.0))+0.1;
  let bright=max(key*luminance/avg-parameters.photometry.z,0.0);
  let brightness=bright/(parameters.photometry.w+bright);
  // Changing Y while retaining chromaticity is exactly an RGB luminance ratio.
  // Bloom is additive radiance, not additional surface coverage.
  return vec4f(color*(brightness/luminance)*parameters.photometry.y,0.0);
}
@fragment fn bloomBlurMain(@builtin(position) position:vec4f)->@location(0) vec4f {
  let uv=position.xy*parameters.extentDirection.xy;
  // Cesium SunPostProcess: delta=1, sigma=2, center plus seven taps each side.
  var weight=1.0/(sqrt(6.283185307179586)*2.0);
  var ratio=exp(-0.125);
  let ratioStep=ratio*ratio;
  var result=sampleClamped(sourceColor,uv)*weight;
  for(var i=1;i<8;i++) {
    weight*=ratio;
    ratio*=ratioStep;
    let offset=f32(i)*parameters.extentDirection.zw;
    result+=(sampleClamped(sourceColor,uv-offset)+sampleClamped(sourceColor,uv+offset))*weight;
  }
  return result;
}
@fragment fn bloomCompositeMain(@builtin(position) position:vec4f)->@location(0) vec4f {
  let uv=position.xy*parameters.extentDirection.xy;
  let source=sampleClamped(sourceColor,uv);
  if(parameters.region.z<=0.0) { return source; }
  let distance=length(position.xy-parameters.region.xy)/parameters.region.z;
  let factor=1.0-smoothstep(0.5,0.8,distance);
  let bloom=sampleClamped(bloomColor,uv).rgb;
  return vec4f(source.rgb+bloom*factor,source.a);
}
