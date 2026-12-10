struct CloudTemporalRepairOutput {@location(0) color:vec4f,@location(1) front:f32,@location(2) complete:vec2f}
@fragment fn cloudTemporalRepairFragmentMain(@builtin(position) position:vec4f)->CloudTemporalRepairOutput {
 let pixel=vec2i(position.xy);let sampled=min((pixel/4)*4+vec2i(cloudBayer.offsetSlice.xy),vec2i(cloudView.viewport.xy)-1);
 if(all(sampled==pixel)){discard;}
 if(textureLoad(cloudOpaqueCoverage,pixel,0).a<=0.0){discard;}
 // The production full ray owns shell clipping, including paired end comparisons and covered far depth zero.
 let ray=cloudSceneRay(position.xy);if(ray.truncatedLimit<0.0){discard;}
 let signal=cloudEvaluateLayerForRay(ray,position.xy,i32(cloudBayer.offsetSlice.z));
 // A target-ray partial integral is exact for this frame but remains ineligible as complete history.
 return CloudTemporalRepairOutput(signal.color,signal.front,vec2f(0));
}
