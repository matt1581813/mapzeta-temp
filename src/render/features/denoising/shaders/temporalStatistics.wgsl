// Signal-domain FP32 statistics. Count is bounded, quantized confidence, not an independence claim.
struct DenoisingMoments {mean:f32,variance:f32}
fn denoisingLuminance(color:vec3f)->f32 {
 return dot(color,vec3f(.2126,.7152,.0722));
}
fn denoisingInnovationConfidence(innovation:f32,variance:f32,gamma:f32)->f32 {
 let distance=innovation*innovation;
 if(distance==0.0){return 1.0;}
 let threshold=gamma*gamma*variance;
 if(threshold==0.0){return 0.0;}
 return min(1.0,threshold/distance);
}
fn denoisingHistoryWeight(count:f32,support:f32,innovation:f32,variance:f32,gamma:f32,maximum:f32)->f32 {
 return min(maximum-1.0,count*support)*denoisingInnovationConfidence(innovation,variance,gamma);
}
fn denoisingQuantizedCount(oldWeight:f32,maximum:f32)->f32 {
 return min(maximum,max(1.0,round(oldWeight+1.0)));
}
fn denoisingAccumulateMoments(prior:DenoisingMoments,sample:f32,oldWeight:f32)->DenoisingMoments {
 let weight=1.0/(oldWeight+1.0);let delta=sample-prior.mean;
 return DenoisingMoments(prior.mean+weight*delta,(1.0-weight)*(prior.variance+weight*delta*delta));
}
fn denoisingMergeMoments(prior:DenoisingMoments,sample:DenoisingMoments,weight:f32)->DenoisingMoments {
 let delta=sample.mean-prior.mean;
 return DenoisingMoments(prior.mean+weight*delta,mix(prior.variance,sample.variance,weight)+weight*(1.0-weight)*delta*delta);
}
