// Surface-only geometry; no cloud density, weather, radiance or atmosphere library.
struct CloudSurfaceParameters {radius:f32,top:f32,filterRadius:f32,tapCount:f32}
struct CloudSurfaceCoordinates {rows:array<vec4f,9>}
@group(1) @binding(2) var<uniform> cloudSurfaceParameters:CloudSurfaceParameters;
@group(1) @binding(3) var<uniform> cloudSurfaceCoordinates:CloudSurfaceCoordinates;
fn cloudSurfacePairAdd(a:vec2f,b:vec2f)->vec2f {
 let sum=a.x+b.x;let v=sum-a.x;let error=(a.x-(sum-v))+(b.x-v)+a.y+b.y;
 let high=sum+error;return vec2f(high,error-(high-sum));
}
fn cloudSurfacePairMultiply(a:vec2f,b:vec2f)->vec2f {
 let product=a.x*b.x;let error=fma(a.x,b.x,-product)+a.x*b.y+a.y*b.x+a.y*b.y;
 let high=product+error;return vec2f(high,error-(high-product));
}
fn cloudSurfaceDeckDistance(radius:f32,height:f32,cosine:f32,deckHeight:f32)->f32 {
 let delta=(deckHeight-height)*(2.0*radius+deckHeight+height);
 let b=(radius+height)*cosine;
 return delta/(b+sqrt(b*b+delta));
}
fn cloudSurfaceMapDepth(position:vec3f,height:f32,direction:vec3f,scale:vec3f,radius:f32)->f32 {
 let cosine=dot(normalize(position),direction);
 if(cosine<=.008||cloudGlobalMap.geometry.x==0.0){return 0.0;}
 if(cloudGlobalMap.lighting.z>1.5){
  if(height>=2950.){return 0.;}
  let hit=position+direction*cloudSurfaceDeckDistance(radius,height,cosine,max(height,1320.));
  let cover=clamp(cloudGlobalCoverage(cloudApplyGlobalDrift(hit),scale,.15).x*cloudGlobalMap.geometry.x*2.5,0.,1.);
  return planetColumnProfile(cover).y/max(.29,cosine);
 }
 let low=mix(cloudGlobalMap.lower.x,cloudGlobalMap.upper.x,.83);
 let high=mix(cloudGlobalMap.lower.y,cloudGlobalMap.upper.y,.82);
 var tau=0.0;
 if(height<low){
  let hit=position+direction*cloudSurfaceDeckDistance(radius,height,cosine,low);
  let layers=cloudGlobalLayers(cloudGlobalCoverage(cloudApplyGlobalDrift(hit),scale,.15));
  tau+=2.15*pow(layers.x*cloudCycloneEyeClearFactor(normalize(hit)),.73);
 }
 if(height<high){
  let hit=position+direction*cloudSurfaceDeckDistance(radius,height,cosine,high);
  let layers=cloudGlobalLayers(cloudGlobalCoverage(cloudApplyGlobalDrift(hit),scale,.38));
  tau+=dot(layers.yzw,vec3f(1.65,.25,.35))*cloudCycloneEyeClearFactor(normalize(hit));
 }
 return tau*smoothstep(.008,.12,cosine)*min(2.15,1.0/max(.29,cosine));
}
fn cloudSurfaceTransmission(relativeWC:vec3f,sourceWC:vec3f,screenCoordinate:vec2f)->f32 {
 if(naturalLighting.sunDirectionLux.w<=0.0){return 1.0;}
 let c=cloudSurfaceCoordinates.rows;
 let p=cloudSurfaceParameters;
 let global=cloudUsesGlobalMap();
 let direction=normalize(sourceWC*c[0].xyz);
 var globalDepth=0.0;
 var localWeight=1.0;
 if(global){
  if(cloudGlobalMap.lighting.y==0.0){return 1.0;}
  let position=((c[1].xyz+relativeWC)+c[2].xyz)*c[0].xyz;
  let mappedHeight=length(position)-p.radius;
  globalDepth=cloudSurfaceMapDepth(position,mappedHeight,direction,c[0].xyz,p.radius)
   +cloudCycloneSurfaceDepth(position,mappedHeight,direction,p.radius);
  localWeight=cloudGlobalLocalShadowWeight(c[1].w)*(1.0-smoothstep(26000.0,93000.0,length(relativeWC)));
  if(localWeight<=0.0){return exp(-globalDepth*cloudGlobalMap.lighting.y);}
 }
 var square=vec2f(0);var coarse=vec3f(0);var relative=vec3f(0);
 for(var i=0u;i<3u;i++){
  let delta=cloudSurfacePairMultiply(vec2f(relativeWC[i],0),vec2f(c[0][i],c[8][i]));
  relative[i]=delta.x+delta.y;
  let point=cloudSurfacePairAdd(vec2f(cloudShadow.anchorHigh[i],cloudShadow.anchorLow[i]),delta);
  square=cloudSurfacePairAdd(square,cloudSurfacePairMultiply(point,point));coarse[i]=point.x+point.y;
 }
 let R=vec2f(c[0].w,c[8].w);let difference=cloudSurfacePairAdd(square,-cloudSurfacePairMultiply(R,R));
 let height=(difference.x+difference.y)/(sqrt(square.x+square.y)+R.x+R.y);
 let jitter=fract(52.9829189*fract(dot(screenCoordinate,vec2f(.06711056,.00583715))));
 var top=select(p.top,cloudGlobalMap.upper.y,global&&cloudGlobalMap.lighting.z>.5);
 if(cloudGlobalMap.lighting.z>1.5){top=2950.;}
 if(cloudHasCyclones()){top=max(top,cloudGlobalMap.geometry.w);}
 let localDepth=cloudSampleShadowRelative(relative,height,normalize(coarse),direction,0u,0.0,p.filterRadius,jitter,screenCoordinate,false,p.radius,top,u32(p.tapCount));
 if(!global){return exp(-localDepth);}
 return exp(-mix(globalDepth,localDepth,localWeight)*cloudGlobalMap.lighting.y);
}
