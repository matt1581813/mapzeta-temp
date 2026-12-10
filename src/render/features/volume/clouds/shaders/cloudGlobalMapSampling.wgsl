// Shared by volume density, cloud-top relief and the globe's direct-light receiver.
struct CloudGlobalMapParameters {
 source:vec4f,   // enabled, channel index, eastward turns, threshold
 cleanup:vec4f,  // contrast, sin(polar fade start), polar fade strength, detail breakup
 lighting:vec4f, // relief strength, surface strength, layer mode (0 custom, 1 authored, 2 parcel), local atlas height limit
 lower:vec4f,
 upper:vec4f,
 geometry:vec4f, // scene coverage, map LOD bias, active shell base/top
 crown:vec4f,    // min/max upper-column stretch, local lift thresholds
 densityScale:f32,
 crownShear:f32,  // horizontal displacement per metre above the connected deck
 localWeatherCoverage:f32,
}
@group(1) @binding(3) var<uniform> cloudGlobalMap:CloudGlobalMapParameters;
@group(2) @binding(14) var cloudGlobalImage:texture_2d<f32>;
@group(2) @binding(15) var cloudGlobalSampler:sampler;

fn cloudUsesGlobalMap()->bool {return cloudGlobalMap.source.x>.5;}
fn cloudGlobalLocalShadowWeight(observerHeight:f32)->f32 {
 let end=cloudGlobalMap.lighting.w;
 return 1.0-smoothstep(.2*end,end,observerHeight);
}
// The atmosphere maps ECEF to a sphere via B. Multiplying its radial vector
// by B once more gives the normal of the reference ellipsoid at that location.
// Texture row zero is North (global bitmap is decoded without flipY).
fn cloudGlobalGeographic(mapped:vec3f,scale:vec3f)->vec3f {
 let normal=normalize(mapped*scale);
 let parallel=length(normal.xy);
 let longitude=atan2(normal.y,select(normal.x,1.0,parallel==0.0));
 let latitude=atan2(normal.z,parallel);
 return vec3f(.5+longitude/(2.0*ATM_PI)-cloudGlobalMap.source.z,.5-latitude/ATM_PI,abs(normal.z));
}
fn cloudSimplexGrad(cell:vec2i)->vec2f {
 let u=bitcast<vec2u>(cell);
 var h=(u.x*0x9e3779b9u)^(u.y*0x85ebca6bu);
 h=(h^(h>>16u))*0x7feb352du;
 h=h^(h>>15u);
 let angle=f32(h&0xffffu)*(6.2831853/65536.0);
 return vec2f(cos(angle),sin(angle));
}
// Isotropic 2D simplex gradient noise (zero Cartesian lattice squares).
fn cloudSimplex2(p:vec2f)->f32 {
 let f2=.36602540378;
 let g2=.21132486540;
 let s=(p.x+p.y)*f2;
 let i=floor(p+vec2f(s));
 let t=(i.x+i.y)*g2;
 let x0=p-(i-vec2f(t));
 let i1=select(vec2f(0,1),vec2f(1,0),x0.x>x0.y);
 let x1=x0-i1+vec2f(g2);
 let x2=x0-vec2f(1.0-2.0*g2);
 let ci=vec2i(i);
 let g0=cloudSimplexGrad(ci);
 let g1=cloudSimplexGrad(ci+vec2i(i1));
 let g2v=cloudSimplexGrad(ci+vec2i(1,1));
 var w=max(vec3f(0.0),vec3f(.5)-vec3f(dot(x0,x0),dot(x1,x1),dot(x2,x2)));
 w=w*w;
 w=w*w;
 let n=vec3f(dot(g0,x0),dot(g1,x1),dot(g2v,x2));
 return clamp(.5+35.0*dot(w,n),0.0,1.0);
}
// 4-tap hardware-accelerated cubic B-spline filter (non-negative weights, zero ringing,
// zero UV distortion) eliminates 4K bilinear diamonds during LEO/stratosphere magnification.
fn cloudGlobalSampleBicubic(uv:vec2f)->vec4f {
 let dims=vec2f(textureDimensions(cloudGlobalImage,0));
 let invDims=1.0/dims;
 let coord=uv*dims-.5;
 let i=floor(coord);
 let f=coord-i;
 let f2=f*f;
 let f3=f2*f;
 let w0=(1.0/6.0)*(-f3+3.0*f2-3.0*f+1.0);
 let w1=(1.0/6.0)*(3.0*f3-6.0*f2+4.0);
 let w2=(1.0/6.0)*(-3.0*f3+3.0*f2+3.0*f+1.0);
 let w3=(1.0/6.0)*f3;
 let s0=w0+w1;
 let s1=w2+w3;
 let uv0=(i-.5+w1/s0)*invDims;
 let uv1=(i+1.5+w3/s1)*invDims;
 return (textureSampleLevel(cloudGlobalImage,cloudGlobalSampler,vec2f(uv0.x,uv0.y),0.0)*s0.x
  +textureSampleLevel(cloudGlobalImage,cloudGlobalSampler,vec2f(uv1.x,uv0.y),0.0)*s1.x)*s0.y
  +(textureSampleLevel(cloudGlobalImage,cloudGlobalSampler,vec2f(uv0.x,uv1.y),0.0)*s0.x
  +textureSampleLevel(cloudGlobalImage,cloudGlobalSampler,vec2f(uv1.x,uv1.y),0.0)*s1.x)*s1.y;
}
fn cloudGlobalTexel(mapped:vec3f,geo:vec3f,mip:f32)->vec4f {
 let polar=smoothstep(.905,.972,geo.z);
 let lod=max(0.0,mip)+polar*(-.5*log2(max(.0006,1.0-geo.z*geo.z)));
 var value:vec4f;
 if(lod<.35){
  let cubic=cloudGlobalSampleBicubic(geo.xy);
  if(lod<=.02){value=cubic;}
  else{value=mix(cubic,textureSampleLevel(cloudGlobalImage,cloudGlobalSampler,geo.xy,lod),smoothstep(.02,.35,lod));}
 }else{
  value=textureSampleLevel(cloudGlobalImage,cloudGlobalSampler,geo.xy,lod);
 }
 if(polar==0.0){return value;}
 // Blend high-latitude clouds smoothly before equirectangular stretching creates
 // polar bullseye rings into an un-distorted, crisp isotropic simplex polar deck.
 let band=select(.065,.935,geo.y>.5);
 let capLod=max(5.0,mip+1.0);
 let cap=(textureSampleLevel(cloudGlobalImage,cloudGlobalSampler,vec2f(.125,band),capLod)
  +textureSampleLevel(cloudGlobalImage,cloudGlobalSampler,vec2f(.375,band),capLod)
  +textureSampleLevel(cloudGlobalImage,cloudGlobalSampler,vec2f(.625,band),capLod)
  +textureSampleLevel(cloudGlobalImage,cloudGlobalSampler,vec2f(.875,band),capLod))*.25;
 let normal=normalize(mapped);
 let hemi=select(vec2f(0.0),vec2f(17.3,9.7),normal.z<0.0);
 let p=normal.xy/(1.0+abs(normal.z))+hemi;
 let rot=mat2x2f(.8,-.6,.6,.8);
 let p1=p*14.0+vec2f(2.1,4.7);
 let p2=(rot*p)*30.0+vec2f(5.2,1.9);
 let p3=(rot*(rot*p))*62.0+vec2f(11.4,6.3);
 let p4=(rot*(rot*(rot*p)))*126.0+vec2f(3.8,9.1);
 let fbm=cloudSimplex2(p1)*.46+cloudSimplex2(p2)*.29+cloudSimplex2(p3)*.16+cloudSimplex2(p4)*.09;
 let shape=mix(.08,1.74,smoothstep(.26,.74,fbm));
 return mix(value,clamp(cap*shape,vec4f(0),vec4f(1)),polar);
}
fn cloudGlobalCoverageTexel(sample:vec4f)->vec4f {
 let mode=u32(cloudGlobalMap.source.y);
 var source=sample;
 if(mode!=5u){
  var scalar=dot(sample.rgb,vec3f(.2126,.7152,.0722));
  if(mode>0u){scalar=sample[(mode+2u)%4u];}
  source=vec4f(scalar);
 }
 return pow(clamp((source-cloudGlobalMap.source.w)/(1.0-cloudGlobalMap.source.w),vec4f(0),vec4f(1)),vec4f(cloudGlobalMap.cleanup.x));
}
fn cloudGlobalCoverage(mapped:vec3f,scale:vec3f,mip:f32)->vec4f {
 let geo=cloudGlobalGeographic(mapped,scale);
 var coverage=cloudGlobalCoverageTexel(cloudGlobalTexel(mapped,geo,mip));
 if(cloudGlobalMap.cleanup.z>0.0&&cloudGlobalMap.cleanup.y<1.0){
  let startLat=asin(clamp(cloudGlobalMap.cleanup.y,0.0,1.0));
  let absLat=asin(clamp(geo.z,0.0,1.0));
  let endLat=min(ATM_PI*.5,startLat+.26);
  coverage*=1.0-cloudGlobalMap.cleanup.z*smoothstep(startLat,endLat,absLat);
 }
 return coverage;
}
