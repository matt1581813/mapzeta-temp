// Exact frozen-fork moment/AABB arithmetic. Sampling and signal rejection are separate consumers.
fn cloudClipByMoments(current:vec4f,history:vec4f,n0:vec4f,n1:vec4f,n2:vec4f,n3:vec4f,gamma:f32)->vec4f {
 var first=current;var second=current*current;let neighbors=array<vec4f,4>(n0,n1,n2,n3);
 for(var i=0;i<4;i++){first+=neighbors[i];second+=neighbors[i]*neighbors[i];}
 let mean=first/5.0;let deviation=sqrt(max(second/5.0-mean*mean,vec4f(0)))*gamma;
 let minimum=mean-deviation;let maximum=mean+deviation;let p=(maximum.rgb+minimum.rgb)*.5;let e=(maximum.rgb-minimum.rgb)*.5+vec3f(1e-7);
 let meanCurrent=clamp(mean,minimum,maximum);let v=history-vec4f(p,meanCurrent.a);let unit=abs(v.rgb/e);let largest=max(unit.x,max(unit.y,unit.z));
 if(largest>1.0){return vec4f(p,meanCurrent.a)+v/largest;}return history;
}
// Full-ray opacity uses all complete spatial taps, independently of the representative front.
// A selected complete current guarantees a nonempty sum/square/count. Called only for valid history.
fn cloudClipOpacity(alpha:f32,alphaMoments:vec3f,gamma:f32)->f32 {
 let mean=alphaMoments.x/alphaMoments.z;
 let deviation=sqrt(max(alphaMoments.y/alphaMoments.z-mean*mean,0.0))*gamma;
 return clamp(alpha,max(0.0,mean-deviation),min(1.0,mean+deviation));
}
