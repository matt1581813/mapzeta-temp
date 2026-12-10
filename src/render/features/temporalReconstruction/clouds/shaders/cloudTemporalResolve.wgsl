// Cloud-only RGB variance AABB, four axial neighbours plus centre (frozen fork gamma=2).
struct CloudTemporalParameters {
 inverseProjection:mat4x4f,inverseRotation:mat4x4f,previousRotation:mat4x4f,previousProjection:mat4x4f,
 cameraHighDelta:vec4f,cameraLowDelta:vec4f,mapping:vec4f,extentPhase:vec4f,rejection:vec4f,
 observerHigh:vec4f,observerLow:vec4f,mappingHigh:vec4f,mappingLow:vec4f,shell:vec4f,currentProjection:mat4x4f,jitter:vec4f
}
@group(1) @binding(0) var<uniform> temporal:CloudTemporalParameters;
@group(2) @binding(0) var currentColor:texture_2d<f32>;
@group(2) @binding(1) var currentFront:texture_2d<f32>;
@group(2) @binding(2) var historyColor:texture_2d<f32>;
@group(2) @binding(3) var historyFront:texture_2d<f32>;
@group(2) @binding(4) var coverage:texture_2d<f32>;
@group(2) @binding(5) var currentTruncatedLimit:texture_2d<f32>;
@group(2) @binding(6) var historyComplete:texture_2d<f32>;
@group(2) @binding(7) var historyMoments:texture_2d<f32>;
@group(2) @binding(8) var sceneDepth:texture_depth_2d;
@vertex fn displayVertexMain(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
 let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);
}
struct CloudResolveSignal {color:vec4f,front:f32}
struct CloudResolveRay {near:vec3f,originEC:vec3f,directionEC:vec3f,directionMapped:vec3f,k:f32}
fn resolveRay(pixel:vec2f)->CloudResolveRay {
 let uv=pixel/temporal.extentPhase.xy;let h=temporal.inverseProjection*vec4f(uv*vec2f(2,-2)+vec2f(-1,1),1,1);let near=h.xyz/h.w;
 let ortho=temporal.cameraHighDelta.w>.5;let origin=select(vec3f(0),vec3f(near.xy,0),ortho);let direction=select(normalize(near),vec3f(0,0,-1),ortho);
 let B=temporal.mappingHigh.xyz+temporal.mappingLow.xyz;let scaled=B*(temporal.inverseRotation*vec4f(direction,0)).xyz;let k=length(scaled);
 return CloudResolveRay(near,origin,direction,scaled/k,k);
}
fn resolveFullPixel(low:vec2i)->vec2i {return min(low*4+vec2i(temporal.extentPhase.zw),vec2i(temporal.extentPhase.xy)-1);}
// Invert the actual Bayer raster positions, including the shortened last cell.
// The current samples and target share the same jittered raster, so jitter
// cancels here; only history transport changes to the stable display grid.
fn resolveLowAxis(pixel:f32,extent:f32,offset:f32)->f32 {
 let size=ceil(extent*.25);if(size==1.0){return 0.0;}
 let previous=(size-2.0)*4.0+offset+.5;
 if(pixel>previous){let last=min((size-1.0)*4.0+offset,extent-1.0)+.5;return size-2.0+(pixel-previous)/(last-previous);}
 return (pixel-offset-.5)*.25;
}
fn resolveLowPosition(pixel:vec2f)->vec2f {
 return vec2f(resolveLowAxis(pixel.x,temporal.extentPhase.x,temporal.extentPhase.z),resolveLowAxis(pixel.y,temporal.extentPhase.y,temporal.extentPhase.w));
}
struct CloudResolveTarget {limit:f32,truncated:bool}
fn resolveShell(ray:CloudResolveRay)->CloudShellInterval {
 let B=temporal.mappingHigh.xyz+temporal.mappingLow.xyz;
 let observer=cloudPositionFromEcefWithMapping(temporal.observerHigh.xyz,temporal.observerLow.xyz,temporal.mappingHigh.xyz,temporal.mappingLow.xyz);
 let originOffsetECEF=(temporal.inverseRotation*vec4f(ray.originEC,0)).xyz;
 let origin=cloudScenePosition(observer.high,observer.low,originOffsetECEF*B);let radius=vec2f(temporal.observerHigh.w,temporal.observerLow.w);
 let pointHeight=cloudPositionHeight(origin,radius);let nearMapped=dot(ray.near-ray.originEC,ray.directionEC)*ray.k;
 return cloudSceneUnclippedInterval(origin,ray.directionMapped,nearMapped,pointHeight,vec4f(temporal.shell.xy,0,0),temporal.shell.z,radius);
}
fn resolveTarget(pixel:vec2i)->CloudResolveTarget {
 let center=vec2f(pixel)+.5;let covered=textureLoad(coverage,pixel,0).a>0.0;
 let surface=MZ_reconstructSceneDepth(center,textureLoad(sceneDepth,pixel,0),vec4f(0,0,temporal.extentPhase.xy),temporal.inverseProjection,covered);
 if(!surface.valid){return CloudResolveTarget(-1.0,false);}
 let ray=resolveRay(center);let shell=resolveShell(ray);
 let opaqueDistance=max(0.0,dot(surface.positionEC-ray.originEC,ray.directionEC))*ray.k;
 return CloudResolveTarget(opaqueDistance,cloudScenePairLess(vec2f(opaqueDistance,0),shell.end));
}
// A cloud front is a stochastic representative distance, not an opaque surface depth.
// Test the displacement it actually causes on the current full-resolution raster.
struct CloudResolveHistoryRay {originWorld:vec3f,perMappedMetre:vec3f}
struct CloudResolveReprojection {pixel:vec2f,front:f32,valid:bool}
fn resolvePreviousRay(pixel:vec2f)->CloudResolveHistoryRay {
 // Camera admits axis-aligned perspective/orthographic projections. Invert
 // those coefficients per tap, rather than reusing the queried UV's ray or
 // paying for four full matrix inverses. Stored history uses stable pixels.
 let ndc=(pixel/temporal.extentPhase.xy+temporal.jitter.zw)*vec2f(2,-2)+vec2f(-1,1);
 let projection=temporal.previousProjection;let ortho=temporal.cameraHighDelta.w>.5;
 let directionEC=select(vec3f((ndc.x+projection[2].x)/projection[0].x,(ndc.y+projection[2].y)/projection[1].y,-1),vec3f(0,0,-1),ortho);
 let originEC=select(vec3f(0),vec3f((ndc.x-projection[3].x)/projection[0].x,(ndc.y-projection[3].y)/projection[1].y,0),ortho);
 let rotation=transpose(temporal.previousRotation);let direction=(rotation*vec4f(directionEC,0)).xyz;
 return CloudResolveHistoryRay((rotation*vec4f(originEC,0)).xyz,direction/length(temporal.mapping.xyz*direction));
}
fn resolveHistoryProjection(ray:CloudResolveHistoryRay,front:f32,currentRay:CloudResolveRay)->CloudResolveReprojection {
 let relativeCurrent=((ray.originWorld+ray.perMappedMetre*front)-temporal.cameraHighDelta.xyz)-temporal.cameraLowDelta.xyz;
 let currentEC=(transpose(temporal.inverseRotation)*vec4f(relativeCurrent,0)).xyz;
 let clip=temporal.currentProjection*vec4f(currentEC,1);
 // Orthographic front zero lies on the eye plane and remains a valid parallel-ray point.
 if(currentEC.z>0.0||clip.w<=0.0){return CloudResolveReprojection(vec2f(0),-1.0,false);}
 let currentFront=dot(currentEC-currentRay.originEC,currentRay.directionEC)*currentRay.k;
 return CloudResolveReprojection((clip.xy/clip.w*vec2f(.5,-.5)+.5-temporal.jitter.xy)*temporal.extentPhase.xy,currentFront,true);
}
struct CloudResolveSample {color:vec4f,front:f32,truncatedLimit:f32,low:vec2i}
fn resolveCurrent(lowInput:vec2i)->CloudResolveSample {
 let low=clamp(lowInput,vec2i(0),vec2i(textureDimensions(currentColor))-1);
 return CloudResolveSample(textureLoad(currentColor,low,0),textureLoad(currentFront,low,0).r,textureLoad(currentTruncatedLimit,low,0).r,low);
}
// Explicit four textureLoad interpolation; rgba32float is never filterable.
fn resolveCurrentBilinear(position:vec2f,fallback:vec4f)->vec4f {
 let base=vec2i(floor(position));let fraction=fract(position);var sum=vec4f(0);var weight=0.0;
 for(var y=0;y<2;y++){for(var x=0;x<2;x++){
  let w=select(1.0-fraction.x,fraction.x,x==1)*select(1.0-fraction.y,fraction.y,y==1);if(w==0.0){continue;}
  let tap=resolveCurrent(base+vec2i(x,y));
  // Color statistics use complete spatial rays, including empty rays, independently of the motion guide.
  if(tap.truncatedLimit<0.0){sum+=tap.color*w;weight+=w;}
 }}
 if(weight==0.0){return fallback;}return sum/weight;
}
struct CloudResolveHistorySample {
 color:vec4f,moments:vec2f,count:f32,support:f32,valid:bool,reason:u32,front:f32
}
fn resolveHistoryBilinear(uv:vec2f,guideFront:f32,currentRay:CloudResolveRay)->CloudResolveHistorySample {
 let position=uv*temporal.extentPhase.xy-.5;let base=vec2i(floor(position));let fraction=fract(position);
 var color=vec4f(0);var weight=0.0;var reciprocalConfidence=0.0;var missingStatistics=false;
 var moments=DenoisingMoments(0,0);var frontSum=0.0;var frontWeight=0.0;
 for(var y=0;y<2;y++){for(var x=0;x<2;x++){
  let w=select(1.0-fraction.x,fraction.x,x==1)*select(1.0-fraction.y,fraction.y,y==1);
  if(w==0.0){continue;}
  let coordinate=clamp(base+vec2i(x,y),vec2i(0),vec2i(temporal.extentPhase.xy)-1);
  let ray=resolvePreviousRay(vec2f(coordinate)+.5);
  let front=textureLoad(historyFront,coordinate,0).r;
  let tapColor=textureLoad(historyColor,coordinate,0);
  let metadata=textureLoad(historyComplete,coordinate,0).rg;
  if(metadata.r<.5){return CloudResolveHistorySample(vec4f(0),vec2f(0),0,0,false,7u,-1.0);}
  // A complete spatial fallback has no observed population. Its temporary
  // front must not veto the observed taps whose radiance/statistics survive.
  // Incomplete history above still rejects the whole footprint.
  // RG8 stores confidence in 1/31 units: integer counts 1..8 remain exact
  // encoded bytes 31..248, while subpixel transport preserves fractional growth.
  let tapCount=metadata.g*(255.0/31.0);if(tapCount==0.0){missingStatistics=true;continue;}
  var transportedFront=-1.0;
  // Remove the bilinear tap's inherent pixel offset from the depth-error
  // test. Only displacement caused by its representative depth spends the
  // one-pixel tolerance; the actual point below still uses this tap's ray.
  let expected=resolveHistoryProjection(ray,guideFront,currentRay);
  if(front<0.0){
   let sameEye=temporal.cameraHighDelta.w<.5&&all(temporal.cameraHighDelta.xyz==vec3f(0))&&all(temporal.cameraLowDelta.xyz==vec3f(0));
   if(!sameEye||tapColor.a!=0.0){
    return CloudResolveHistorySample(vec4f(0),vec2f(0),0,0,false,6u,-1.0);
   }
  }else{
   let projected=resolveHistoryProjection(ray,front,currentRay);
   let error=abs(projected.pixel-expected.pixel);
   if(!projected.valid||!expected.valid||max(error.x,error.y)>temporal.rejection.x){
    return CloudResolveHistorySample(vec4f(0),vec2f(0),0,0,false,6u,-1.0);
   }
   transportedFront=projected.front;
  }
  let tap=textureLoad(historyMoments,coordinate,0).rg;
  // The first participating tap already is the population. Avoid w/w here:
  // native approximate division can exceed one by an ULP and turn its zero
  // variance negative when merging it with a fictitious zero-valued prior.
  if(weight==0.0){moments=DenoisingMoments(tap.r,tap.g);}
  else{moments=denoisingMergeMoments(moments,DenoisingMoments(tap.r,tap.g),w/(weight+w));}
  color+=tapColor*w;weight+=w;reciprocalConfidence+=w/tapCount;
  // The transported representative belongs to this retained radiance/opacity,
  // not to the independent current low-ray realization used to find its UV.
  if(transportedFront>=0.0){let opacityWeight=tapColor.a*w;frontSum+=transportedFront*opacityWeight;frontWeight+=opacityWeight;}
 }}
 if(weight==0.0){return CloudResolveHistorySample(vec4f(0),vec2f(0),0,0,false,4u,-1.0);}
 color/=weight;
 // Full support is a footprint state, exactly one even when the FP32 bilinear sum rounds just below one.
 let support=select(1.0,weight,missingStatistics);
 // Weighted harmonic confidence stays within contributing counts. It does not
 // claim the four spatial taps are independent samples, nor add their counts.
 let count=weight/reciprocalConfidence;
 var front=-1.0;if(frontWeight>0.0){front=frontSum/frontWeight;}
 return CloudResolveHistorySample(color,vec2f(denoisingLuminance(color.rgb),moments.variance),count,support,true,0u,front);
}
fn resolveClip(history:vec4f,current:vec4f,lowPosition:vec2f,alphaMoments:vec3f)->vec4f {
 let n0=resolveCurrentBilinear(lowPosition+vec2f(1,0),current);let n1=resolveCurrentBilinear(lowPosition+vec2f(0,-1),current);
 let n2=resolveCurrentBilinear(lowPosition+vec2f(0,1),current);let n3=resolveCurrentBilinear(lowPosition+vec2f(-1,0),current);
 let rgb=cloudClipByMoments(current,history,n0,n1,n2,n3,temporal.rejection.z).rgb;
 let alpha=cloudClipOpacity(history.a,alphaMoments,temporal.rejection.z);
 return vec4f(rgb,alpha);
}
struct CloudResolveOutput {
 @location(0) color:vec4f,@location(1) front:f32,@location(2) complete:vec2f,@location(3) moments:vec2f
}
// Only test entry points consume these diagnostics; production exposes the four real signal attachments.
struct CloudResolveEvaluation {output:CloudResolveOutput,route:u32,support:f32,historyCount:f32,oldWeight:f32}
fn resolveOutput(color:vec4f,front:f32,complete:bool,count:f32,variance:f32)->CloudResolveOutput {
 let metadata=vec2f(select(0.0,1.0,complete),count*(31.0/255.0));
 let moments=select(vec2f(0),vec2f(denoisingLuminance(color.rgb),variance),complete&&count>0.0);
 return CloudResolveOutput(color,select(front,-1.0,color.a==0.0),metadata,moments);
}
fn resolveEvaluation(output:CloudResolveOutput,route:u32,support:f32,historyCount:f32,oldWeight:f32)->CloudResolveEvaluation {
 return CloudResolveEvaluation(output,route,support,historyCount,oldWeight);
}
fn resolveCloudSignal(p:vec4f)->CloudResolveEvaluation {
 let pixel=vec2i(p.xy);let low=pixel/4;let sampled=resolveFullPixel(low);let fresh=all(sampled==pixel);
 let center=resolveCurrent(low);let currentCount=select(0.0,1.0,fresh);
 // Fresh partial rays remain exact current observations but never complete temporal statistics.
 if(fresh&&center.truncatedLimit>=0.0){return resolveEvaluation(resolveOutput(center.color,center.front,false,0,0),8u,0,0,0);}
 if(!fresh){
  let targetSurface=resolveTarget(pixel);
  // Selective same-encoder repair overwrites this partial placeholder; both metadata channels are zero.
  if(targetSurface.truncated){return resolveEvaluation(resolveOutput(vec4f(0),-1.0,false,0,0),8u,0,0,0);}
 }
 var current=CloudResolveSignal(vec4f(0),-1.0);var alphaMoments=vec3f(0);
 var currentMoments=DenoisingMoments(0,0);
 var centerComplete=false;var nearestColor=vec4f(0);var nearestDistance=0;
 for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){
  let tap=resolveCurrent(low+vec2i(x,y));
  if(tap.truncatedLimit<0.0){
   let offset=resolveFullPixel(tap.low)-pixel;let distance=offset.x*offset.x+offset.y*offset.y;
   if(alphaMoments.z==0.0||distance<nearestDistance){nearestColor=tap.color;nearestDistance=distance;}
   if(x==0&&y==0){current.color=tap.color;centerComplete=true;}
   currentMoments=denoisingMergeMoments(currentMoments,DenoisingMoments(denoisingLuminance(tap.color.rgb),0),1.0/(alphaMoments.z+1.0));
   let alpha=tap.color.a;alphaMoments+=vec3f(alpha,alpha*alpha,1.0);
   if(tap.front>=0.0&&(current.front<0.0||tap.front<current.front)){current.front=tap.front;}
  }
 }}
 if(alphaMoments.z==0.0){return resolveEvaluation(resolveOutput(vec4f(0),-1.0,false,0,0),10u,0,0,0);}
 if(!centerComplete){current.color=nearestColor;}
 // Interpolate current raster observations at the stable target ray. A fresh
 // observation keeps its actual subpixel and neighbourhood for temporal clipping.
 let stableRaster=p.xy+temporal.jitter.xy*temporal.extentPhase.xy;
 let lowPosition=resolveLowPosition(select(stableRaster,p.xy,fresh));
 // A rejected/first history must reconstruct the target location, rather
 // than assigning one phase-dependent low ray to its entire 4x4 block.
 if(!fresh){current.color=resolveCurrentBilinear(lowPosition,current.color);}
 // A fresh ray keeps its own authoritative front; nearest-front guidance remains only a spatial reconstruction aid.
 // Keep the zero radiance/opacity from a fresh miss. A complete neighbouring
 // ray supplies only the motion guide; it never fills in the missing color.
 if(fresh){current.color=center.color;if(center.front>=0.0){current.front=center.front;}}
 // An entirely clear current footprint clears stale clouds immediately.
 if(current.front<0.0){return resolveEvaluation(resolveOutput(vec4f(0),-1.0,true,currentCount,0),9u,0,0,0);}
 if(temporal.mapping.w<.5){return resolveEvaluation(resolveOutput(current.color,current.front,true,currentCount,0),select(0u,1u,fresh),0,0,0);}
 // Integrate/clip depth on the actual jittered raster, but transport resolved
 // history on a stable pixel grid. Otherwise stationary TAA jitter repeatedly
 // bilinear-filters the already reconstructed cloud image.
 let ray=resolveRay(stableRaster);let originOffset=(temporal.inverseRotation*vec4f(ray.originEC,0)).xyz;
 let delta=(temporal.cameraHighDelta.xyz+temporal.cameraLowDelta.xyz)+originOffset+ray.directionMapped*current.front/temporal.mapping.xyz;
 let previousEC=(temporal.previousRotation*vec4f(delta,0)).xyz;let clip=temporal.previousProjection*vec4f(previousEC,1);
 if(clip.w<=0.0){return resolveEvaluation(resolveOutput(current.color,current.front,true,currentCount,0),5u,0,0,0);}
 let uv=clip.xy/clip.w*vec2f(.5,-.5)+.5-temporal.jitter.zw;
 if(any(uv<vec2f(0))||any(uv>vec2f(1))){return resolveEvaluation(resolveOutput(current.color,current.front,true,currentCount,0),5u,0,0,0);}
 let previousGuideRay=resolvePreviousRay(uv*temporal.extentPhase.xy);
 let previousPoint=(transpose(temporal.previousRotation)*vec4f(previousEC,0)).xyz;
 let previousGuideFront=dot(temporal.mapping.xyz*(previousPoint-previousGuideRay.originWorld),temporal.mapping.xyz*previousGuideRay.perMappedMetre);
 let history=resolveHistoryBilinear(uv,previousGuideFront,ray);
 if(!history.valid){return resolveEvaluation(resolveOutput(current.color,current.front,true,currentCount,0),history.reason,0,0,0);}
 if(!fresh){
  let count=max(1.0,history.count*history.support);
  let translated=any(temporal.cameraHighDelta.xyz!=vec3f(0))||any(temporal.cameraLowDelta.xyz!=vec3f(0));
  if(translated){
   // At a translucent silhouette, a valid representative depth can still transport
   // the previous mix of sky and cloud. Bound its opacity residual on the display grid.
   let meanAlpha=alphaMoments.x/alphaMoments.z;
   let sigma=sqrt(max(0.,alphaMoments.y/alphaMoments.z-meanAlpha*meanAlpha));
   // Current rays are four display pixels apart. Allow a quarter of the local
   // opacity deviation plus one 8-bit level for nearly uniform regions.
   let allowance=(1./255.+.25*sigma)*history.support;
   let residual=abs(history.color.a-current.color.a);
   if(residual>allowance){
    let retained=allowance/residual;
    let color=mix(current.color,history.color,retained);
    let oldOpacity=history.color.a*retained;
    let front=mix(current.front,history.front,oldOpacity/max(color.a,1.e-8));
    let shift=denoisingLuminance(color.rgb)-history.moments.x;
    // A spatial correction adds no independent observation. Carry the corrected
    // mean and its displacement in the variance, with only the retained confidence.
    return resolveEvaluation(resolveOutput(color,front,true,count*retained,history.moments.y+shift*shift),3u,history.support,history.count,0);
   }
  }
  return resolveEvaluation(resolveOutput(history.color,history.front,true,count,history.moments.y),3u,history.support,history.count,0);
 }
 let clipped=resolveClip(history.color,current.color,lowPosition,alphaMoments);
 let clippedMean=denoisingLuminance(clipped.rgb);let displacement=clippedMean-history.moments.x;
 let changed=any(clipped!=history.color);
 // Clipping already confines the history signal. An unconditional half-life
 // on every clipped fresh ray caps even steady noisy clouds near N=2.
 // Penalize the actual luminance displacement relative to measured variance.
 let clipConfidence=denoisingInnovationConfidence(displacement,max(history.moments.y,currentMoments.variance),temporal.rejection.z);
 let priorCount=history.count*clipConfidence;
 let priorVariance=history.moments.y+displacement*displacement;
 // Cap eight means seven old weights plus this one actual ray, including partial-support and variance confidence.
 let oldWeight=denoisingHistoryWeight(priorCount,history.support,denoisingLuminance(current.color.rgb)-clippedMean,max(priorVariance,currentMoments.variance),temporal.rejection.z,temporal.rejection.w);
 let weight=1.0/(oldWeight+1.0);let color=mix(clipped,current.color,weight);
 let moments=denoisingAccumulateMoments(DenoisingMoments(clippedMean,priorVariance),denoisingLuminance(current.color.rgb),oldWeight);
 // The RG8 store performs the sole 1/31 quantization; rounding to integers here
 // erases growth between the sixteen interleaved fresh observations.
 let count=min(temporal.rejection.w,oldWeight+1.0);
 return resolveEvaluation(resolveOutput(color,current.front,true,count,moments.variance),select(2u,18u,changed),history.support,history.count,oldWeight);
}
@fragment fn displayFragmentMain(@builtin(position) p:vec4f)->CloudResolveOutput {
 return resolveCloudSignal(p).output;
}
