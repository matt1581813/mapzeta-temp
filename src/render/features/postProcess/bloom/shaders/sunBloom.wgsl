// Solar-only bright pass and additive composite adapted from Cesium (Apache-2.0).
struct BloomParameters {
  // xy: inverse destination extent. Blur zw: kernel-space pixel step on the active axis
  // and 0 (single taps) or -1 (paired taps) on the inactive axis. Composite w: intensity - 1.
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
@vertex fn bloomVertexMain(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {let positions=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(positions[index],0,1);}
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
  let size=vec2i(textureDimensions(sourceColor));
  let step=vec2f(size)*parameters.extentDirection.xy;
  let cell=floor(position.xy);
  let lo=cell*step;
  let hi=(cell+1.0)*step;
  let first=vec2i(floor(lo));
  let end=min(vec2i(ceil(hi)),size);
  // Integrate the whole footprint, including fractional end texels at odd
  // resolutions. RGB and alpha arrive premultiplied from celestial transmission.
  var energy=vec4f(0.0);
  for (var y=first.y; y<end.y; y++) {
    let weightY=min(f32(y+1),hi.y)-max(f32(y),lo.y);
    for (var x=first.x; x<end.x; x++) {
      let weightX=min(f32(x+1),hi.x)-max(f32(x),lo.x);
      energy+=textureLoad(sourceColor,vec2i(x,y),0)*(weightX*weightY);
    }
  }
  let color=max(energy.rgb,vec3f(0.0))*parameters.photometry.x;
  let luminance=dot(color,vec3f(0.2126,0.7152,0.0722));
  if (luminance<=0.0 || energy.a<=0.0) { return vec4f(0.0); }
  let avg=parameters.region.w;
  let key=max(0.0,1.5-1.5/(avg*0.1+1.0))+0.1;
  let bright=max(key*luminance/(avg*energy.a)-parameters.photometry.z,0.0);
  let brightness=bright/(parameters.photometry.w+bright);
  // Compress the covered radiance before weighting by its area. A saturated
  // subpixel rim contributes only its share of the footprint.
  let coverage=energy.a/(step.x*step.y);
  return vec4f(color*(brightness/luminance)*coverage*parameters.photometry.y,0.0);
}
@fragment fn bloomBlurMain(@builtin(position) position:vec4f)->@location(0) vec4f {
  let xy=vec2i(position.xy);
  let upper=vec2i(textureDimensions(sourceColor))-1;
  let axis=select(vec2i(0,1),vec2i(1,0),parameters.extentDirection.z>0.0);
  let pixelStep=max(parameters.extentDirection.z,parameters.extentDirection.w);
  let paired=min(parameters.extentDirection.z,parameters.extentDirection.w)<0.0;
  let stride=select(1,2,paired);
  let midpoint=select(0.0,0.5,paired);
  // The two normalized Gaussian terms give a compact center and softer wings.
  // Distances are screen pixels, including when the reduced extent rounds up.
  const coreWeight=0.82/16.0;
  const wingWeight=0.18/46.0;
  var weightSum=coreWeight+wingWeight;
  var result=textureLoad(sourceColor,xy,0)*weightSum;
  // The smallest kernel-space pixel step is 1/4. Pair adjacent taps at large
  // scales so a small or subpixel disk still contributes at every output texel.
  for (var i=1; i<832; i+=stride) {
    let distance=(f32(i)+midpoint)*pixelStep;
    if(distance>=208.0) { break; }
    let core=distance/16.0;
    let wing=distance/46.0;
    let weight=(coreWeight*exp(-0.5*core*core)+wingWeight*exp(-0.5*wing*wing))*
      (1.0-smoothstep(152.0,208.0,distance));
    let offset=axis*i;
    var pair=textureLoad(sourceColor,max(xy-offset,vec2i(0)),0)+
      textureLoad(sourceColor,min(xy+offset,upper),0);
    if (paired) {
      let next=offset+axis;
      pair+=textureLoad(sourceColor,max(xy-next,vec2i(0)),0)+
        textureLoad(sourceColor,min(xy+next,upper),0);
    }
    result+=pair*weight;
    weightSum+=2.0*f32(stride)*weight;
  }
  return result/weightSum;
}
@fragment fn bloomCompositeMain(@builtin(position) position:vec4f)->@location(0) vec4f {
  let uv=position.xy*parameters.extentDirection.xy;
  let source=textureLoad(sourceColor,vec2i(position.xy),0);
  let intensity=max(0.0,1.0+parameters.extentDirection.w);
  if(parameters.region.z<=0.0 || intensity<=0.0) { return source; }
  let distance=length(position.xy-parameters.region.xy)/parameters.region.z;
  let factor=1.0-smoothstep(0.5,0.8,distance);
  if(factor<=0.0) { return source; }
  let bloom=sampleClamped(bloomColor,uv).rgb;
  return vec4f(source.rgb+bloom*factor*intensity,source.a);
}
