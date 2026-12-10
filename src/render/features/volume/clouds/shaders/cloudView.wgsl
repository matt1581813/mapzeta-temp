struct CloudViewParameters {inverseProjection:mat4x4f,inverseViewRotation:mat4x4f,viewport:vec4f,photometry:vec4f}
@group(3) @binding(2) var<uniform> cloudView:CloudViewParameters;
@group(2) @binding(11) var cloudSceneColor:texture_2d<f32>;
@group(2) @binding(12) var cloudOpaqueCoverage:texture_2d<f32>;
@group(2) @binding(13) var cloudSceneDepth:texture_depth_2d;
@vertex fn cloudVertexMain(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {
 let positions=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(positions[index],0,1);
}
struct CloudSceneRay {origin:CloudPosition,direction:vec3f,point:CloudWorldPoint,interval:vec2f,entry:vec2f,length:f32,texels:f32,truncatedLimit:f32,footprintSlope:f32}
fn cloudSceneRay(pixel:vec2f)->CloudSceneRay {
 let uv=pixel/cloudView.viewport.xy;let nearH=cloudView.inverseProjection*vec4f(uv*vec2f(2,-2)+vec2f(-1,1),1,1);let near=nearH.xyz/nearH.w;
 let orthographic=cloudView.viewport.z>.5;let originEC=select(vec3f(0),vec3f(near.xy,0),orthographic);
 let directionEC=select(normalize(near),vec3f(0,0,-1),orthographic);
 let directionECEF=(cloudView.inverseViewRotation*vec4f(directionEC,0)).xyz;
 let originOffsetECEF=(cloudView.inverseViewRotation*vec4f(originEC,0)).xyz;
 let B=cloudCoordinates.rows[0].xyz+cloudCoordinates.rows[8].xyz;let scaled=B*directionECEF;let k=length(scaled);let direction=scaled/k;
 let observer=cloudPositionFromEcef(cloudCoordinates.rows[1].xyz,cloudCoordinates.rows[2].xyz);
 let origin=cloudScenePosition(observer.high,observer.low,originOffsetECEF*B);let point=cloudFieldOpticalPoint(origin);
 let covered=textureLoad(cloudOpaqueCoverage,vec2i(pixel),0).a>0.0;
 let surface=MZ_reconstructSceneDepth(pixel,textureLoad(cloudSceneDepth,vec2i(pixel),0),vec4f(0,0,cloudView.viewport.xy),cloudView.inverseProjection,covered);
 let nearMapped=dot(near-originEC,directionEC)*k;let p=cloudFieldLayers();
 let shell=cloudSceneUnclippedInterval(origin,direction,nearMapped,point.height,p,cloudView.viewport.w,vec2f(cloudCoordinates.rows[0].w,cloudCoordinates.rows[8].w));
 let entry=shell.entry;var end=shell.end;var truncatedLimit=-1.0;
 if(surface.valid){let opaqueDistance=max(0.0,dot(surface.positionEC-originEC,directionEC))*k;if(cloudScenePairLess(vec2f(opaqueDistance,0),end)){end=vec2f(opaqueDistance,0);truncatedLimit=opaqueDistance;}}
 let interval=vec2f(entry.x+entry.y,end.x+end.y);let difference=cloudPairAdd(end,-entry);let length=difference.x+difference.y;
 let footprint=select(max(0.0,interval.x)/k*cloudView.photometry.y,cloudView.photometry.z,orthographic);
 let shapeTexels=cloudFieldTexelsPerMetre(B);
 let texels=max(1.0,footprint*shapeTexels);
 let footprintSlope=select(cloudView.photometry.y*shapeTexels/k,0.0,orthographic);
 return CloudSceneRay(origin,direction,point,interval,entry,length,texels,truncatedLimit,footprintSlope);
}
struct CloudLayerSignal {color:vec4f,front:f32}
// Both full composition and the independent MRT use this one physical cloud
// evaluation. A front of zero metres is valid;only -1 denotes no contribution.
fn cloudIntegrateRay(ray:CloudSceneRay,pixel:vec2f,slice:i32)->CloudLayerSignal {
 if(cloudScenePairLess(ray.entry,vec2f(0))||ray.length<=0.0){return CloudLayerSignal(vec4f(0),-1.0);}
 let start=cloudScenePositionAlong(ray.origin,ray.direction,ray.entry);
 // Entry has already been applied to the paired origin. Absolute GEO distance
 // must not turn the first local step into a jump beyond the entire cloud.
 let result=cloudMarchRadianceWithFootprint(start,ray.direction,vec2f(0,ray.length),cloudGetViewSTBN(vec2i(pixel),slice),ray.texels,pixel,ray.footprintSlope);
 if(result.opacity==0.0){return CloudLayerSignal(vec4f(0),-1.0);}
 let frontPair=cloudPairAdd(ray.entry,vec2f(result.frontDistance,0));let front=frontPair.x+frontPair.y;
 let R=cloudParameters.rows[18].w;let airRay=AtmosphereRay(ray.point.normal*((R+ray.point.height)*.001),ray.direction,ray.point.height*.001);
 let air=cloudAirToPointWithQuality(airRay,front*.001,vec2f(-1),cloudUsesGlobalMap());
 let L=(result.luminance*air.transmittance+air.luminance*result.opacity)*cloudView.photometry.x;
 return CloudLayerSignal(vec4f(L,result.opacity),front);
}
// At an orbital grazing angle, neighbouring subpixel rays can cross different
// cloud columns or miss the shell entirely. More steps on one ray cannot resolve that coverage.
fn cloudLimbFootprint(ray:CloudSceneRay)->f32 {
 if(!cloudUsesGlobalMap() || ray.truncatedLimit>=0.0){return 0.0;}
 let layers=cloudFieldLayers();let h=ray.point.height;
 if(h<=layers.y){return 0.0;}
 let mu=dot(ray.point.normal,ray.direction);
 if(mu>=0.0){return 0.0;}
 let radius=cloudCoordinates.rows[0].w+cloudCoordinates.rows[8].w;
 let distance=-(radius+h)*mu;
 let width=select(distance*cloudView.photometry.y,cloudView.photometry.z,cloudView.viewport.z>.5);
 let tangentHeight=(radius+h)*sqrt(max(0.0,1.0-mu*mu))-radius;
 if(tangentHeight>layers.y+width){return 0.0;}
 return smoothstep(100.0,400.0,width)*(1.0-smoothstep(8.0*width,16.0*width,layers.x-tangentHeight));
}
fn cloudEvaluateLayerForRay(ray:CloudSceneRay,pixel:vec2f,slice:i32)->CloudLayerSignal {
 let spread=cloudLimbFootprint(ray);
 let count=select(1u,4u,spread>0.0);
 var color=vec4f(0);var weightedFront=0.0;
 for(var i=0u;i<count;i++){
  var subRay=ray;var p=pixel;
  if(count>1u){
   p+=(vec2f(f32(i&1u),f32(i>>1u))-.5)*(.5*spread);
   subRay=cloudSceneRay(p);
  }
  let s=cloudIntegrateRay(subRay,p,slice);
  if(count==1u){return s;}
  color+=s.color;weightedFront+=max(0.0,s.front)*s.color.a;
 }
 var front=-1.0;if(color.a>0.0){front=weightedFront/color.a;}
 return CloudLayerSignal(color*.25,front);
}
fn cloudEvaluateLayerAtSlice(pixel:vec2f,slice:i32)->CloudLayerSignal {return cloudEvaluateLayerForRay(cloudSceneRay(pixel),pixel,slice);}
// Raw/default ABI and temporal noise remain fixed until the private Bayer entry is selected.
fn cloudEvaluateLayer(pixel:vec2f)->CloudLayerSignal {return cloudEvaluateLayerAtSlice(pixel,0);}
@fragment fn cloudFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
 let background=textureLoad(cloudSceneColor,vec2i(pixel.xy),0);let signal=cloudEvaluateLayer(pixel.xy);
 if(signal.color.a==0.0){return background;}
 return vec4f(signal.color.rgb+background.rgb*(1.0-signal.color.a),signal.color.a+background.a*(1.0-signal.color.a));
}
struct CloudLayerOutput {@location(0) color:vec4f,@location(1) front:f32}
@fragment fn cloudLayerFragmentMain(@builtin(position) pixel:vec4f)->CloudLayerOutput {
 let signal=cloudEvaluateLayer(pixel.xy);return CloudLayerOutput(signal.color,signal.front);
}
