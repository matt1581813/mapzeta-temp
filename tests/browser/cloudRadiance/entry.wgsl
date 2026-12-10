struct CloudTestQuery {high:vec4f,low:vec4f,directionNear:vec4f,misc:vec4f}
@group(3) @binding(2) var<storage,read> cloudTestQueries:array<CloudTestQuery>;
@group(3) @binding(3) var<storage,read_write> cloudTestResults:array<vec4f>;
@compute @workgroup_size(1)
fn cloudC1BSMMain(@builtin(global_invocation_id) id:vec3u){
 let q=cloudTestQueries[id.x];let origin=CloudPosition(q.high.xyz,q.low.xyz);
 cloudTestResults[id.x]=cloudMarchBSM(origin,q.directionNear.xyz,q.directionNear.w,q.high.w,q.low.w);
}
@compute @workgroup_size(1)
fn cloudC1QueryMain(@builtin(global_invocation_id) id:vec3u){
 let q=cloudTestQueries[id.x];let mode=u32(q.misc.y);let offset=id.x*2u;
 cloudTestResults[offset]=vec4f(0);cloudTestResults[offset+1u]=vec4f(0);
 if(mode==1u){cloudTestResults[offset]=vec4f(cloudPhase(q.high.x,q.high.y),0,0,0);return;}
 if(mode==2u){
  let uv=q.high.xy;let top=q.high.z;let distanceOffset=q.low.x;let radius=q.low.y;let layer=i32(q.low.z);
  let tail=cloudShadowPCF(uv,top,distanceOffset,radius,layer,q.misc.zw,true);
  let noTail=cloudShadowPCF(uv,top,distanceOffset,radius,layer,q.misc.zw,false);
  cloudTestResults[offset]=vec4f(tail,noTail,cloudReadShadowOpticalDepth(uv,top,distanceOffset,layer,true),cloudReadShadowOpticalDepth(uv,top,distanceOffset,layer,false));
  cloudTestResults[offset+1u]=vec4f(f32(cloudFadedCascade(q.directionNear.x,q.directionNear.y)),0,0,0);return;
 }
 if(mode==3u){
  let point=cloudMappedPoint(CloudPosition(q.high.xyz,q.low.xyz));
  cloudTestResults[offset]=vec4f(cloudDistanceToShadowTop(point.height,point.normal,q.directionNear.xyz),point.height,0,0);return;
 }
 if(mode==4u){
  let position=CloudPosition(q.high.xyz,q.low.xyz);let normal=cloudStructureNormal(q.directionNear.xyz,q.high.w);
  let planes=cloudStructuredPlanes(position,q.directionNear.xyz,normal,q.low.w);
  cloudTestResults[offset]=vec4f(cloudPositionPlaneRemainder(position,normal,q.low.w),planes,dot(q.directionNear.xyz,normal));
  cloudTestResults[offset+1u]=vec4f(normal,0);return;
 }
 var origin=CloudPosition(q.high.xyz,q.low.xyz);
 if(mode==5u){origin=cloudPositionFromEcef(q.high.xyz,q.low.xyz);}
 let result=cloudMarchRadiance(origin,q.directionNear.xyz,vec2f(q.directionNear.w,q.misc.x),q.high.w,q.low.w,q.misc.zw);
 cloudTestResults[offset]=vec4f(result.luminance,result.opacity);
 cloudTestResults[offset+1u]=vec4f(result.frontDistance,result.transmittance,f32(result.samples),0);
}
