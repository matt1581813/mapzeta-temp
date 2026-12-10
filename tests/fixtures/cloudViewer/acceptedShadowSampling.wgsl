// Fixed fork shadowSampling.ts,MIT,2024 Shota Matsuda.
// Native layout:4 vec4 +4 interval vec4 +8 mat4 =640B. Active cascade count
// is options.x (1..4). intervals[0].zw are physical-light slice bases:
// sun/moon each use base+cascade; inactive sources have base=-1 and are never
// dispatched/sampled. Matrices use light*4+cascade,not the texture slice base.
struct CloudShadowUniforms {
 anchorHigh:vec4f,anchorLow:vec4f,depthRow:vec4f,options:vec4f,
 intervals:array<vec4f,4>,matrices:array<mat4x4f,8>
}
@group(3) @binding(1) var<uniform> cloudShadow:CloudShadowUniforms;
@group(2) @binding(10) var cloudBeerShadow:texture_3d<f32>;
fn cloudReadBSM(uv:vec2f,slice:i32)->vec4f {
 let size=vec3i(textureDimensions(cloudBeerShadow));let xy=uv*vec2f(size.xy)-.5;
 let a=vec2i(floor(xy));let b=a+1;let f=fract(xy);let maximum=size.xy-1;
 let aa=clamp(a,vec2i(0),maximum);let bb=clamp(b,vec2i(0),maximum);
 // Explicit layer-local bilinear interpolation works with RGBA32float on
 // baseline WebGPU; neither optional float32 filtering nor z filtering.
 return mix(mix(textureLoad(cloudBeerShadow,vec3i(aa,slice),0),textureLoad(cloudBeerShadow,vec3i(bb.x,aa.y,slice),0),f.x),mix(textureLoad(cloudBeerShadow,vec3i(aa.x,bb.y,slice),0),textureLoad(cloudBeerShadow,vec3i(bb,slice),0),f.x),f.y);
}
fn cloudReadShadowOpticalDepth(uv:vec2f,distanceTop:f32,distanceOffset:f32,slice:i32,includeTail:bool)->f32 {
 let bsm=cloudReadBSM(uv,slice);let distanceFront=max(0.0,distanceTop-distanceOffset-bsm.r);
 return min(bsm.b+select(0.0,bsm.a,includeTail),bsm.g*distanceFront);
}
fn cloudFadedCascade(depth:f32,jitter:f32)->i32 {
 var next=-1;var previous=-1;var alpha=0.0;let count=i32(cloudShadow.options.x);
 for(var i=0;i<count;i++){
  let interval=cloudShadow.intervals[i].xy;let center=(interval.x+interval.y)*.5;
  let edge=select(interval.y,interval.x,depth<center);let margin=edge*edge*.5;let faded=interval+margin*vec2f(-.5,.5);
  if(i<count-1){if(depth>=faded.x&&depth<faded.y){previous=next;next=i;alpha=clamp(min(depth-faded.x,faded.y-depth)/margin,0.0,1.0);}}
  else if(depth>=faded.x){previous=next;next=i;alpha=clamp((depth-faded.x)/margin,0.0,1.0);}
 }
 return select(previous,next,jitter<=alpha);
}
fn cloudShadowPCF(uv:vec2f,distanceTop:f32,distanceOffset:f32,radius:f32,slice:i32,screenCoordinate:vec2f,includeTail:bool)->f32 {
 if(any(uv<vec2f(0))||any(uv>vec2f(1))){return 0.0;}
 if(radius<.1){return cloudReadShadowOpticalDepth(uv,distanceTop,distanceOffset,slice,includeTail);}
 let phi=fract(52.9829189*fract(dot(screenCoordinate,vec2f(.06711056,.00583715))))*(2.0*ATM_PI);
 let count=u32(cloudRadiance.rows[5].w);var sum=0.0;
 for(var i=0u;i<count;i++){
  let r=sqrt(f32(i)+.5)/sqrt(f32(count));let theta=f32(i)*2.3999632297286535+phi;
  let offset=r*vec2f(cos(theta),sin(theta))*radius*cloudShadow.options.yz;
  sum+=cloudReadShadowOpticalDepth(uv+offset,distanceTop,distanceOffset,slice,includeTail);
 }
 return sum/f32(count);
}
fn cloudShadowRelative(position:CloudPosition)->vec3f {
 return (position.high-cloudShadow.anchorHigh.xyz)+(position.low-cloudShadow.anchorLow.xyz);
}
fn cloudDistanceToShadowTop(height:f32,normal:vec3f,lightDirection:vec3f)->f32 {
 let R=cloudParameters.rows[18].w;let top=cloudParameters.rows[18].z;
 let b=dot(normal,lightDirection)*(R+height);
 let c=(height-top)*(2.0*R+height+top);let discriminant=b*b-c;
 if(discriminant<0.0){return -1.0;}
 let root=sqrt(discriminant);var distance=-b+root;
 // Stable outgoing root retains sub-metre distances next to the shadow top.
 // The opposite hemisphere has no subtractive cancellation in the direct root.
 if(b>0.0){distance=-c/(b+root);}
 return distance;
}
fn cloudSampleShadowOpticalDepth(position:CloudPosition,point:CloudWorldPoint,lightDirection:vec3f,lightIndex:u32,distanceOffset:f32,radius:f32,jitter:f32,screenCoordinate:vec2f,includeTail:bool)->f32 {
 let distanceTop=cloudDistanceToShadowTop(point.height,point.normal,lightDirection);if(distanceTop<=0.0){return 0.0;}
 let relative=cloudShadowRelative(position);let near=cloudShadow.anchorHigh.w;let far=cloudShadow.anchorLow.w;
 let depth=(dot(cloudShadow.depthRow.xyz,relative)+cloudShadow.depthRow.w-near)/(far-near);
 let cascade=cloudFadedCascade(depth,jitter);if(cascade<0){return 0.0;}
 let matrix=cloudShadow.matrices[lightIndex*4u+u32(cascade)];let clip=matrix*vec4f(relative,1);
 let uv=clip.xy/clip.w*.5+.5;let base=select(cloudShadow.intervals[0].z,cloudShadow.intervals[0].w,lightIndex==1u);
 return cloudShadowPCF(uv,distanceTop,distanceOffset,radius,i32(base)+cascade,screenCoordinate,includeTail);
}
