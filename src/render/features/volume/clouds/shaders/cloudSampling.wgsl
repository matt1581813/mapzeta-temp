/*
The MIT License (MIT)

Copyright (c) 2024 Shota Matsuda

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NON-INFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

*/
// Adapted from fixed three-geospatial common.ts. MIT,Copyright(c)2024 Shota Matsuda.
// Caller supplies atmosphere-corrected planet-space metres;this module does not
// collapse a Camera ECEF high/low pair into a large single-f32 world position.
struct CloudParameters { rows:array<vec4f,24> }
@group(1) @binding(0) var<uniform> cloudParameters:CloudParameters;
@group(2) @binding(0) var cloudLinear:sampler;
@group(2) @binding(1) var cloudNearest:sampler;
@group(2) @binding(2) var cloudWeather:texture_2d<f32>;
@group(2) @binding(3) var cloudTurbulence:texture_2d<f32>;
@group(2) @binding(4) var cloudShape:texture_3d<f32>;
@group(2) @binding(5) var cloudDetail:texture_3d<f32>;
@group(2) @binding(6) var cloudSTBN:texture_3d<f32>;
// Cyclone channels: density, convective share, ambient, normalized height.
struct CloudWeatherSample { heightFraction:vec4f,density:vec4f,cyclone:vec4f }
struct CloudMediaSample { weight:vec4f,scattering:f32,extinction:f32,ambient:f32 }

fn cloudRelativeHighLow(high:vec3f,low:vec3f,originHigh:vec3f,originLow:vec3f)->vec3f {
 return (high-originHigh)+(low-originLow);
}
fn cloudGlobeUv(position:vec3f)->vec2f {
 let n=normalize(position);let f=abs(n);let c=n/max(f.x,max(f.y,f.z));var m:vec2f;
 // Ties must still choose a dominant face; falling through to Z at X=Y>Z
 // evaluates the inverse outside its domain. Y then X defines seam ownership.
 if(all(f.yy>=f.xz)){m=select(n.xz,vec2f(-n.x,n.z),c.y>0.0);}
 else if(all(f.xx>=f.yz)){m=select(vec2f(-n.y,n.z),n.yz,c.x>0.0);}
 else {m=select(vec2f(n.x,-n.y),n.xy,c.z>0.0);}
 // Rationalize x²=A-sqrt(A²-6u²). Direct subtraction loses the small
 // coordinate near a face axis, producing terraces in weather/turbulence UV.
 // This equivalent expression preserves the sign and the exact u=0 limit.
 let m2=m*m;let a=1.5+m2.x-m2.y;
 let x=m.x*sqrt(6.0/(a+sqrt(a*a-6.0*m2.x)));
 return vec2f(x,sqrt(6.0/(3.0-x*x))*m.y)*0.5+0.5;
}
fn cloudRemap4(value:vec4f,lo:vec4f,hi:vec4f)->vec4f{return clamp((value-lo)/(hi-lo),vec4f(0),vec4f(1));}
fn cloudInsideLayerIntervals(height:f32)->bool {
 let gt=vec3f(height)>cloudParameters.rows[19].xyz;let lt=vec3f(height)<cloudParameters.rows[20].xyz;
 return (gt.x&&lt.x)||(gt.y&&lt.y)||(gt.z&&lt.z);
}
fn cloudSampleWeather(uv:vec2f,height:f32,mipLevel:f32)->CloudWeatherSample {
 let p=cloudParameters;let heightFraction=cloudRemap4(vec4f(height),p.rows[0],p.rows[1]);
 let sample=textureSampleLevel(cloudWeather,cloudLinear,uv*p.rows[12].xy+p.rows[12].zw,mipLevel);
 let ch=vec4u(p.rows[23]);var weather=pow(vec4f(sample[ch.x],sample[ch.y],sample[ch.z],sample[ch.w]),p.rows[5]);
 if(p.rows[22].z!=0.0){weather*=p.rows[21];}
 let biased=pow(heightFraction,p.rows[6]);let x=clamp(biased*2.0-1.0,vec4f(-1),vec4f(1));
 let factor=1.0-p.rows[15].w*(1.0-x*x);let width=p.rows[7];
 return CloudWeatherSample(heightFraction,cloudRemap4(mix(weather,vec4f(1),width),factor,factor+width),vec4f(0));
}
fn cloudLayerDensity(height:vec4f)->vec4f {
 let p=cloudParameters;return p.rows[8]*exp(p.rows[9]*height)+p.rows[10]*height+p.rows[11];
}
fn cloudSampleMedia(weather:CloudWeatherSample,position:vec3f,uv:vec2f,mipLevel:f32,jitter:f32)->CloudMediaSample {
 let p=cloudParameters;let height=weather.heightFraction;var density=weather.density;
 let evolution=-normalize(position)*length(p.rows[12].zw)*20000.0;
 var turbulence=vec3f(0);
 if(p.rows[22].y!=0.0){turbulence=p.rows[16].w*(textureSampleLevel(cloudTurbulence,cloudLinear,uv*p.rows[12].xy*p.rows[17].xy,0).rgb*2.0-1.0)*dot(density,cloudRemap4(height,vec4f(0.3),vec4f(0)));}
 let shapePosition=(position+evolution+turbulence)*p.rows[13].xyz+p.rows[14].xyz;
 let shape=textureSampleLevel(cloudShape,cloudLinear,shapePosition,0).r;
 density=cloudRemap4(density,vec4f(1.0-shape)*p.rows[3],vec4f(1));
 if(p.rows[22].x!=0.0&&mipLevel*0.5+(jitter-0.5)*0.5<0.5){
  let detailPosition=(position+turbulence)*p.rows[15].xyz+p.rows[16].xyz;
  let detail=textureSampleLevel(cloudDetail,cloudLinear,detailPosition,0).r;
  var modifier=mix(vec4f(pow(detail,6.0)),vec4f(1.0-detail),cloudRemap4(height,vec4f(0.2),vec4f(0.4)));
  modifier=mix(vec4f(0),modifier,p.rows[4]);density=cloudRemap4(density*2.0,modifier*0.5,vec4f(1));
 }
 density=clamp(density*p.rows[2]*cloudLayerDensity(height),vec4f(0),vec4f(1));
 let sum=density.x+density.y+density.z+density.w;let scattering=sum*p.rows[13].w;
 // Preserve upstream zero-density weight=0/0;this foundation does not treat
 // that nonfinite weight as valid illumination or silently replace it.
 return CloudMediaSample(density/sum,scattering,sum*p.rows[14].w+scattering,1.0);
}
