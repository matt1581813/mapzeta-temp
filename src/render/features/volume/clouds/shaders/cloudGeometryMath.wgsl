// Pure extraction of the accepted paired world/scene geometry. No global uniform reads.
fn cloudPairAdd(a:vec2f,b:vec2f)->vec2f {
 let sum=a.x+b.x;let v=sum-a.x;
 let error=(a.x-(sum-v))+(b.x-v)+a.y+b.y;
 let high=sum+error;return vec2f(high,error-(high-sum));
}
fn cloudPairMultiply(a:vec2f,b:vec2f)->vec2f {
 let product=a.x*b.x;let error=fma(a.x,b.x,-product)+a.x*b.y+a.y*b.x+a.y*b.y;
 let high=product+error;return vec2f(high,error-(high-product));
}
struct CloudPosition {high:vec3f,low:vec3f}
fn cloudPositionFromEcefWithMapping(high:vec3f,low:vec3f,mappingHigh:vec3f,mappingLow:vec3f)->CloudPosition {
 var result=CloudPosition(vec3f(0),vec3f(0));
 for(var i=0u;i<3u;i++){
  let ecef=cloudPairAdd(vec2f(high[i],0),vec2f(low[i],0));
  let mapped=cloudPairMultiply(ecef,vec2f(mappingHigh[i],mappingLow[i]));
  result.high[i]=mapped.x;result.low[i]=mapped.y;
 }
 return result;
}
fn cloudPositionDot(point:CloudPosition,normal:vec3f)->vec2f {
 var sum=vec2f(0);
 for(var i=0u;i<3u;i++){sum=cloudPairAdd(sum,cloudPairMultiply(vec2f(point.high[i],point.low[i]),vec2f(normal[i],0)));}
 return sum;
}
fn cloudHeightFromSquare(square:vec2f,radius:vec2f)->f32 {
 let radiusSquared=cloudPairMultiply(radius,radius);
 let difference=cloudPairAdd(square,-radiusSquared);
 let height=(difference.x+difference.y)/(sqrt(square.x+square.y)+radius.x+radius.y);
 return height;
}
fn cloudPositionHeight(position:CloudPosition,radius:vec2f)->f32 {
 var square=vec2f(0);
 for(var i=0u;i<3u;i++){
  let mapped=vec2f(position.high[i],position.low[i]);
  square=cloudPairAdd(square,cloudPairMultiply(mapped,mapped));
 }
 return cloudHeightFromSquare(square,radius);
}
struct CloudSceneRoots {near:vec2f,far:vec2f,valid:bool}
fn cloudScenePairLess(a:vec2f,b:vec2f)->bool {return a.x<b.x||(a.x==b.x&&a.y<b.y);}
fn cloudScenePairDivide(numerator:vec2f,denominator:vec2f)->vec2f {
 let first=numerator.x/denominator.x;
 let residual=cloudPairAdd(numerator,-cloudPairMultiply(denominator,vec2f(first,0)));
 return cloudPairAdd(vec2f(first,0),vec2f((residual.x+residual.y)/denominator.x,0));
}
fn cloudSceneSphereAtRadius(position:CloudPosition,direction:vec3f,height:f32,baseRadius:vec2f)->CloudSceneRoots {
 var square=vec2f(0);var a=vec2f(0);
 for(var axis=0u;axis<3u;axis++){
  let p=vec2f(position.high[axis],position.low[axis]);square=cloudPairAdd(square,cloudPairMultiply(p,p));
  a=cloudPairAdd(a,cloudPairMultiply(vec2f(direction[axis],0),vec2f(direction[axis],0)));
 }
 let radius=cloudPairAdd(baseRadius,vec2f(height,0));
 let c=cloudPairAdd(square,-cloudPairMultiply(radius,radius));let b=cloudPositionDot(position,direction);
 let discriminant=cloudPairAdd(cloudPairMultiply(b,b),-cloudPairMultiply(a,c));let D=discriminant.x+discriminant.y;
 if(D<=0.0){return CloudSceneRoots(vec2f(-1,0),vec2f(-1,0),false);}
 let root=sqrt(D);let rootLow=(fma(-root,root,discriminant.x)+discriminant.y)/(2.0*root);
 let signB=select(1.0,-1.0,b.x<0.0);let q=cloudPairAdd(-b,-signB*vec2f(root,rootLow));
 let large=cloudScenePairDivide(q,a);let small=cloudScenePairDivide(c,q);
 if(b.x<0.0){return CloudSceneRoots(small,large,true);}
 return CloudSceneRoots(large,small,true);
}
fn cloudScenePosition(high:vec3f,low:vec3f,delta:vec3f)->CloudPosition {
 var result=CloudPosition(high,low);
 for(var axis=0u;axis<3u;axis++){
  let pair=cloudPairAdd(vec2f(high[axis],low[axis]),vec2f(delta[axis],0));result.high[axis]=pair.x;result.low[axis]=pair.y;
 }
 return result;
}
fn cloudScenePositionAlong(origin:CloudPosition,direction:vec3f,distance:vec2f)->CloudPosition {
 var result=origin;
 for(var axis=0u;axis<3u;axis++){
  let delta=cloudPairMultiply(vec2f(direction[axis],0),distance);
  let pair=cloudPairAdd(vec2f(origin.high[axis],origin.low[axis]),delta);result.high[axis]=pair.x;result.low[axis]=pair.y;
 }
 return result;
}
struct CloudShellInterval {entry:vec2f,end:vec2f}
fn cloudSceneUnclippedInterval(origin:CloudPosition,direction:vec3f,nearMapped:f32,pointHeight:f32,p:vec4f,maxRayDistance:f32,baseRadius:vec2f)->CloudShellInterval {
 let earth=cloudSceneSphereAtRadius(origin,direction,0,baseRadius);let ground=earth.valid&&earth.near.x>=0.0;
 let bottom=cloudSceneSphereAtRadius(origin,direction,p.x,baseRadius);let top=cloudSceneSphereAtRadius(origin,direction,p.y,baseRadius);
 var entry=vec2f(nearMapped,0);var end=vec2f(-1,0);
 // Original below-cloud maxRayDistance=200000 mapped m is a quality bound on
 // this branch only. Orbital/inside-cloud ranges come from finite shell roots.
 if(pointHeight<p.x){if(!ground&&bottom.valid&&top.valid){entry=bottom.far;end=top.far;if(cloudScenePairLess(vec2f(maxRayDistance,0),end)){end=vec2f(maxRayDistance,0);}}}
 else if(pointHeight<p.y){if(ground){end=bottom.near;}else{end=top.far;}}
 else if(top.valid){entry=top.near;if(ground){end=bottom.near;}else{end=top.far;}}
 if(cloudScenePairLess(entry,vec2f(nearMapped,0))){entry=vec2f(nearMapped,0);}
 return CloudShellInterval(entry,end);
}
