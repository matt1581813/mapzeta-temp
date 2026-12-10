// Fixed fork structuredSampling.ts/createMarchBSM,MIT,2024 Shota Matsuda.
fn cloudStructureNormal(direction:vec3f,jitter:f32)->vec3f {
 let absD=abs(direction);let a=.85065080835204;let b=.5257311121191336;
 let k=.6180339887498948;let k2=.38196601125010515;
 var v1=select(vec3f(-b,0,a),vec3f(a,b,0),dot(absD,vec3f(1,k2,-k))>0.0)*sign(direction);
 var v2=select(vec3f(a,-b,0),vec3f(0,a,b),dot(absD,vec3f(-k,1,k2))>0.0)*sign(direction);
 var v3=select(vec3f(0,a,-b),vec3f(b,0,a),dot(absD,vec3f(k2,-k,1))>0.0)*sign(direction);
 let base=vec3f(.5,.5,1);var t=vec3f(0);
 if(dot(v1,base)>dot(v2,base)){t=v1;v1=v2;v2=t;}
 if(dot(v2,base)>dot(v3,base)){t=v2;v2=v3;v3=t;}
 if(dot(v1,base)>dot(v2,base)){t=v1;v1=v2;v2=t;}
 var weights=exp(vec3f(dot(v1,direction),dot(v2,direction),dot(v3,direction))*40.0);weights/=weights.x+weights.y+weights.z;
 return select(select(v3,v2,jitter<weights.x+weights.y),v1,jitter<weights.x);
}
fn cloudStructuredPlanes(origin:CloudPosition,direction:vec3f,normal:vec3f,period:f32)->vec2f {
 let NoD=dot(direction,normal);let step=period/abs(NoD);
 var offset=-cloudFieldPlaneRemainder(origin,normal,period)/NoD;
 if(offset<0.0){offset+=step;}
 return vec2f(offset,step);
}
// Caller binds a cloud parameter capture with shadow=true,matching the
// original ShadowNode weather-mask stage. All four outputs preserve the
// original units; opticalDepthTail is an empirical extra tau,not a distance.
fn cloudMarchBSM(origin:CloudPosition,direction:vec3f,maxDistance:f32,jitter:f32,mip:f32)->vec4f {
 let p=cloudRadiance.rows;
 let planes=cloudStructuredPlanes(origin,direction,cloudStructureNormal(direction,jitter),clamp(maxDistance/p[6].x,p[6].y,p[6].z));
 var distance=planes.x;let step=planes.y;var extinctionSum=0.0;var tau=0.0;var tail=0.0;
 var T=1.0;var weighted=0.0;var weights=0.0;var frontWeight=1.0;var count=0u;
 for(var i=0u;i<u32(p[6].x);i++){
  if(distance>maxDistance){break;}
  let position=cloudPositionOffset(origin,direction,distance);let point=cloudFieldOpticalPoint(position);
  if(cloudFieldInGap(point.height)){distance+=step;continue;}
  let weather=cloudFieldWeather(point,mip);
  if(weather.cyclone.x>0.0||any(weather.density>vec4f(p[7].x))){
   let media=cloudFieldMedia(position,weather,point,mip,jitter);
   if(media.extinction>p[7].y){
    extinctionSum+=media.extinction;tau+=media.extinction*step;
    let segmentT=exp(-media.extinction*step);T*=segmentT;
    // Cancel the first effective T from both weighted sums. It can underflow
    // to0 for a real first opaque cell;the invariant ratio needs no reciprocal.
    if(count>0u){frontWeight*=segmentT;}
    weighted+=distance*frontWeight;weights+=frontWeight;count++;
   }
  }
  if(T<=p[6].w){tail=min(p[7].z*step*exp(f32(1-i32(count))),step*.5);break;}
  distance+=step;
 }
 if(count==0u){return vec4f(maxDistance,0,0,0);}
 return vec4f(min(weighted/weights,maxDistance),extinctionSum/f32(count),tau,tail);
}
