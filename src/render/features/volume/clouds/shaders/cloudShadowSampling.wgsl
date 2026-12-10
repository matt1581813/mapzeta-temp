// C1 compatibility wrappers; both cloud self-shadow and real surface use the same PCF/BSM kernel.
fn cloudShadowPCF(uv:vec2f,distanceTop:f32,distanceOffset:f32,radius:f32,slice:i32,screenCoordinate:vec2f,includeTail:bool)->f32 {
 return cloudShadowPCFKernel(uv,distanceTop,distanceOffset,radius,slice,screenCoordinate,includeTail,u32(cloudRadiance.rows[5].w));
}
fn cloudDistanceToShadowTop(height:f32,normal:vec3f,lightDirection:vec3f)->f32 {
 let layers=cloudFieldLayers();
 return cloudDistanceToShadowTopKernel(height,normal,lightDirection,layers.w,layers.z);
}
fn cloudShadowRelative(position:CloudPosition)->vec3f {
 return (position.high-cloudShadow.anchorHigh.xyz)+(position.low-cloudShadow.anchorLow.xyz);
}
fn cloudSampleShadowOpticalDepth(position:CloudPosition,point:CloudWorldPoint,lightDirection:vec3f,lightIndex:u32,distanceOffset:f32,radius:f32,jitter:f32,screenCoordinate:vec2f,includeTail:bool)->f32 {
 let layers=cloudFieldLayers();
 return cloudSampleShadowRelative(cloudShadowRelative(position),point.height,point.normal,lightDirection,lightIndex,distanceOffset,radius,jitter,screenCoordinate,includeTail,layers.w,layers.z,u32(cloudRadiance.rows[5].w));
}
