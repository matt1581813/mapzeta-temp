// These four rows match packCloudCycloneParameters. The tangents rotate
// with the storm, and chirality mirrors the baked Northern Hemisphere volume.
struct CloudCycloneEntry {
 centerCos:vec4f,
 eastInvR:vec4f,
 northChiral:vec4f,
 bounds:vec4f,
}
struct CloudCycloneParameters {
 volumeInfo:vec4f,
 motion:vec4f,
 cyclones:array<CloudCycloneEntry,4>,
}
@group(1) @binding(4) var<uniform> cloudCyclones:CloudCycloneParameters;
@group(2) @binding(17) var cloudCycloneVolume:texture_3d<f32>;

const CLOUD_CYCLONE_VOLUME_ENABLED:bool=false;

fn cloudHasCyclones()->bool {
 return CLOUD_CYCLONE_VOLUME_ENABLED&&cloudCyclones.volumeInfo.x>.5&&cloudCyclones.volumeInfo.w>.5;
}
fn cloudMotionGlobalDriftRadians()->f32 {
 return cloudCyclones.motion.x*(2.0*ATM_PI);
}
fn cloudApplyGlobalDrift(normal:vec3f)->vec3f {
 let angle=cloudMotionGlobalDriftRadians();
 if(angle==0.0){return normal;}
 // cloudGlobalGeographic subtracts eastward longitude offsets from U.
 let c=cos(angle);
 let s=sin(angle);
 return vec3f(c*normal.x+s*normal.y,c*normal.y-s*normal.x,normal.z);
}
fn cloudCycloneGrid(normal:vec3f,cosA:f32,c:CloudCycloneEntry)->vec2f {
 let perp=normal-c.centerCos.xyz*cosA;
 let sinA=length(perp);
 // atan2 retains small angular distances inside the eye. angle/sinA has
 // limit one at the center where acos of a rounded dot product loses detail.
 var radialScale=1.0;
 if(sinA>1.0e-7){radialScale=atan2(sinA,cosA)/sinA;}
 return vec2f(dot(perp,c.eastInvR.xyz),dot(perp,c.northChiral.xyz)*c.northChiral.w)
  *(radialScale*c.eastInvR.w);
}
struct CloudCycloneSample {
 density:f32,
 convective:f32,
 ambient:f32,
 eyeClear:f32,
 sdfNorm:f32,
 radiusNorm:f32,
 heightFrac:f32,
 occupied:bool,
}
fn cloudCycloneSampleAt(normal:vec3f,height:f32)->CloudCycloneSample {
 var result=CloudCycloneSample(0.0,0.0,1.0,1.0,cloudCyclones.volumeInfo.z,1.0,0.0,false);
 if(!cloudHasCyclones()){return result;}
 for(var i=0u;i<u32(cloudCyclones.volumeInfo.x);i++){
  let c=cloudCyclones.cyclones[i];
  if(height<c.bounds.x||height>c.bounds.y){continue;}
  let cosA=dot(normal,c.centerCos.xyz);
  if(cosA<c.centerCos.w){continue;}
  let grid=cloudCycloneGrid(normal,cosA,c);
  let z=(height-c.bounds.x)/(c.bounds.y-c.bounds.x);
  let v=textureSampleLevel(cloudCycloneVolume,cloudLinear,vec3f(grid*.5+.5,z),0.0);
  let density=v.r*c.bounds.z;
  if(density>result.density){
   let r=length(grid);
   result=CloudCycloneSample(
    density,v.g,v.b,1.0-c.bounds.w*(1.0-smoothstep(.22,.85,r)),
    mix(cloudCyclones.volumeInfo.y,cloudCyclones.volumeInfo.z,v.a),r,z,true
   );
  }
 }
 return result;
}
fn cloudCycloneEyeClearFactor(normal:vec3f)->f32 {
 if(!cloudHasCyclones()){return 1.0;}
 var clear=1.0;
 for(var i=0u;i<u32(cloudCyclones.volumeInfo.x);i++){
  let c=cloudCyclones.cyclones[i];
  let cosA=dot(normal,c.centerCos.xyz);
  if(cosA<c.centerCos.w){continue;}
  let r=atan2(length(normal-c.centerCos.xyz*cosA),cosA)*c.eastInvR.w;
  clear*=1.0-c.bounds.w*(1.0-smoothstep(.22,.85,r));
 }
 return clear;
}
fn cloudCycloneNearBounds(normal:vec3f)->bool {
 if(!cloudHasCyclones()){return false;}
 for(var i=0u;i<u32(cloudCyclones.volumeInfo.x);i++){
  let c=cloudCyclones.cyclones[i];
  if(dot(normal,c.centerCos.xyz)>c.centerCos.w-.04){return true;}
 }
 return false;
}
fn cloudCycloneCoversHeight(height:f32)->bool {
 if(!cloudHasCyclones()){return false;}
 for(var i=0u;i<u32(cloudCyclones.volumeInfo.x);i++){
  let bounds=cloudCyclones.cyclones[i].bounds;
  if(height>=bounds.x&&height<=bounds.y){return true;}
 }
 return false;
}
fn cloudCycloneReliefHeight(normal:vec3f)->f32 {
 if(!cloudHasCyclones()){return 0.0;}
 var h=0.0;
 for(var i=0u;i<u32(cloudCyclones.volumeInfo.x);i++){
  let c=cloudCyclones.cyclones[i];
  let cosA=dot(normal,c.centerCos.xyz);
  if(cosA<c.centerCos.w){continue;}
  let uv=cloudCycloneGrid(normal,cosA,c)*.5+.5;
  // Two-deck 3D relief probe (mid-terrace shelves + upper overshooting cauliflower crowns)
  // gives directional sunlit ridges & deep spiral-canyon shadows across both midday and sunset.
  let mid=textureSampleLevel(cloudCycloneVolume,cloudLinear,vec3f(uv,.44),0.0);
  let top=textureSampleLevel(cloudCycloneVolume,cloudLinear,vec3f(uv,.78),0.0);
  let reliefSignal=max(mid.r*(.50+.50*mid.b)*.68,top.r*(.56+.44*top.b)*1.22);
  h=max(h,(c.bounds.y-c.bounds.x)*.000135*reliefSignal*(.55+.45*max(mid.g,top.g))*min(1.0,c.bounds.z));
 }
 return h;
}
fn cloudCycloneSurfaceDepth(position:vec3f,height:f32,direction:vec3f,radius:f32)->f32 {
 if(!cloudHasCyclones()){return 0.0;}
 let normal=normalize(position);
 let cosine=dot(normal,direction);
 if(cosine<=.008||!cloudCycloneNearBounds(normal)){return 0.0;}
 var tau=0.0;
 let b=(radius+height)*cosine;
 for(var i=0u;i<u32(cloudCyclones.volumeInfo.x);i++){
  let c=cloudCyclones.cyclones[i];
  // Integrate two representative decks at their curved ray/shell intersections.
  for(var layer=0u;layer<2u;layer++){
   let fraction=select(.20,.62,layer==1u);
   let deck=mix(c.bounds.x,c.bounds.y,fraction);
   if(height>=deck){continue;}
   let delta=(deck-height)*(2.0*radius+deck+height);
   let distance=delta/(b+sqrt(b*b+delta));
   let hit=normalize(position+direction*distance);
   let cosA=dot(hit,c.centerCos.xyz);
   if(cosA<c.centerCos.w){continue;}
   let uv=cloudCycloneGrid(hit,cosA,c)*.5+.5;
   let density=textureSampleLevel(cloudCycloneVolume,cloudLinear,vec3f(uv,fraction),0.0).r;
   tau+=density*select(2.5,2.1,layer==1u)*c.bounds.z;
  }
 }
 return tau*smoothstep(.008,.08,cosine)*min(2.8,1.0/max(.22,cosine));
}

