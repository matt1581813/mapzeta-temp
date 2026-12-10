fn cloudMarchBSM(origin:CloudPosition,direction:vec3f,extent:f32,jitter:f32,mip:f32)->vec4f {
 if(cloudGlobalMap.densityScale==0.){return vec4f(extent,0.,0.,0.);}
 let p=origin.high+origin.low;
 let step=extent/48.;var tau=0.;var front=extent;var last=extent;
 for(var i=0u;i<48u;i++){
  let t=(f32(i)+.4+.2*jitter)*step;
  let samplePos=p+direction*t;
  let sigma=planetExtinction(samplePos,planetCoverage(samplePos,75.*mip),75.*mip);
  if(sigma>0.000002){
   front=min(front,max(0.,t-step*.5));last=min(extent,t+step*.5);tau+=sigma*step;
  }
 }
 return vec4f(front,tau/max(step,last-front),tau,0.);
}

