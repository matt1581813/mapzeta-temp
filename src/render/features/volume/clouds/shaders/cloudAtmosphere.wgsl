// Numerical T/MS/source contract adapted from MapZeta's accepted Cesium
// atmosphere shaders (Apache-2.0). All positions/distances here are mapped km;
// coefficients inverse km. Physical light inputs are lux, never exposure.
@group(2) @binding(0) var cloudAirT:texture_2d<f32>;
@group(2) @binding(1) var cloudAirMS:texture_2d<f32>;
fn cloudSkyQuadrature(j:u32,i:u32)->vec4f {
 let a=f32(j)*(ATM_PI*.5/16.0);let b=f32(j+1u)*(ATM_PI*.5/16.0);
 let theta=(a+b)*.5;let phi=(f32(i)+.5)*(2.0*ATM_PI/32.0);
 // Exact integral of cos(theta)*sin(theta) within each angular bin. Constant
 // sky radiance therefore integrates to pi without a midpoint bias.
 let weight=.5*(cos(a)*cos(a)-cos(b)*cos(b))*(2.0*ATM_PI/32.0);
 return vec4f(sin(theta)*cos(phi),sin(theta)*sin(phi),cos(theta),weight);
}
fn cloudAirBilinear(image:texture_2d<f32>,uv:vec2f)->vec3f {
 let size=vec2i(textureDimensions(image));let xy=clamp(uv,vec2f(0),vec2f(1))*vec2f(size-1);
 let a=vec2i(floor(xy));let b=min(a+1,size-1);let f=fract(xy);
 return mix(mix(textureLoad(image,a,0).rgb,textureLoad(image,vec2i(b.x,a.y),0).rgb,f.x),mix(textureLoad(image,vec2i(a.x,b.y),0).rgb,textureLoad(image,b,0).rgb,f.x),f.y);
}
fn cloudAirLightT(position:vec3f,height:f32,light:vec3f)->vec3f {
 let r=atmosphere.radii.x+height;let mu=dot(position,light)/r;
 let horizon=-sqrt(max(0.0,height*(2.0*atmosphere.radii.x+height)))/r;
 if(mu<horizon){return vec3f(0);}
 return cloudAirBilinear(cloudAirT,atm_transmittanceUv(height,mu));
}
fn cloudAirMultiple(height:f32,mu:f32)->vec3f {
 let uv=vec2f((1.0+sign(mu)*sqrt(abs(mu)))*.5,sqrt(max(0.0,height/(atmosphere.radii.y-atmosphere.radii.x))));
 return cloudAirBilinear(cloudAirMS,uv);
}
fn cloudAirOneSource(position:vec3f,height:f32,direction:vec3f,density:vec3f,light:vec4f,color:vec4f,shadow:f32)->vec3f {
 if(light.w==0.0){return vec3f(0);}
 let phase=atmosphere.rayleigh.rgb*density.x*atm_rayleighPhase(dot(direction,light.xyz))+atmosphere.mieScatter.rgb*density.y*atm_miePhase(dot(direction,light.xyz));
 let sigmaS=atmosphere.rayleigh.rgb*density.x+atmosphere.mieScatter.rgb*density.y;
 let solar=color.w>.5;
 let T=select(vec3f(1),cloudAirLightT(position,height,light.xyz),solar);
 let MS=select(vec3f(0),cloudAirMultiple(height,dot(position,light.xyz)/(atmosphere.radii.x+height)),solar);
 return (phase*T*shadow+sigmaS*MS)*color.rgb*light.w;
}
struct CloudAirTransfer { luminance:vec3f,transmittance:vec3f,entry:f32,end:f32,ground:bool,valid:bool }
// This same analytical cell transport handles zero extinction without 0/0.
fn cloudAirCell(source:vec3f,extinction:vec3f,distance:f32)->vec3f {
 return source*atm_sourceIntegral(extinction,distance);
}
fn cloudAirIntegrate(ray:AtmosphereRay,distance:f32,steps:u32,lightA:vec4f,colorA:vec4f,lightB:vec4f,colorB:vec4f,shadowRange:vec2f)->CloudAirTransfer {
 let segment=atm_segment(ray);let end=min(segment.end,distance);let length=max(0.0,end-segment.entry);
 var T=vec3f(1);var L=vec3f(0);
 if(length>0.0){
  let count=select(steps,u32(clamp(ceil(8.0+length*.045),8.0,36.0)),steps==0u);
  // Cosine cells cover dense low-altitude endpoints on orbital/horizon rays.
  for(var i=0u;i<count;i++){
   let a=length*(1.0-cos(ATM_PI*f32(i)/f32(count)))*.5;
   let b=length*(1.0-cos(ATM_PI*f32(i+1u)/f32(count)))*.5;
   let ds=b-a;let t=segment.entry+(a+b)*.5;let delta=ray.direction*t;
   let position=ray.origin+delta;let height=atm_height(ray.origin,ray.height,delta);
   let density=atm_density(height);let extinction=atm_extinction(density);
   let shadow=select(1.0,0.0,t>=shadowRange.x&&t<shadowRange.y);
   let source=cloudAirOneSource(position,height,ray.direction,density,lightA,colorA,shadow)+cloudAirOneSource(position,height,ray.direction,density,lightB,colorB,1.0);
   L+=T*cloudAirCell(source,extinction,ds);T*=exp(-extinction*ds);
  }
 }
 return CloudAirTransfer(L,T,segment.entry,max(segment.entry,end),segment.ground&&distance>=segment.end,length>0.0);
}
fn cloudAirToPointWithQuality(ray:AtmosphereRay,distanceKilometres:f32,shadowRangeKilometres:vec2f,adaptive:bool)->CloudAirTransfer {
 return cloudAirIntegrate(ray,distanceKilometres,select(64u,0u,adaptive),atmosphere.sunDirectionLux,atmosphere.sunColor,atmosphere.moonDirectionLux,atmosphere.moonColor,shadowRangeKilometres);
}
fn cloudAirToPoint(ray:AtmosphereRay,distanceKilometres:f32,shadowRangeKilometres:vec2f)->CloudAirTransfer {
 return cloudAirToPointWithQuality(ray,distanceKilometres,shadowRangeKilometres,false);
}
