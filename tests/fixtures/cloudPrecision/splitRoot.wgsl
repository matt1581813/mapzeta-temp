// Second factor only: preserve the original sphere operations/branches and repair sqrt residual via a pair.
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
 let root=sqrt(D);let rootSquare=cloudPairMultiply(vec2f(root,0),vec2f(root,0));
 let rootRemainder=cloudPairAdd(discriminant,-rootSquare);let rootLow=(rootRemainder.x+rootRemainder.y)/(2.0*root);
 let signB=select(1.0,-1.0,b.x<0.0);let q=cloudPairAdd(-b,-signB*vec2f(root,rootLow));
 let large=cloudScenePairDivide(q,a);let small=cloudScenePairDivide(c,q);
 if(b.x<0.0){return CloudSceneRoots(small,large,true);}
 return CloudSceneRoots(large,small,true);
}
