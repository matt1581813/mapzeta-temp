struct CloudShadowProducer {
 inverseMatrices:array<mat4x4f,8>,originHigh:array<vec4f,8>,originLow:array<vec4f,8>,axisLowU:array<vec4f,8>,axisLowV:array<vec4f,8>,dispatch:vec4f
}
@group(3) @binding(2) var<uniform> cloudShadowProducer:CloudShadowProducer;
@group(2) @binding(11) var cloudShadowDestination:texture_storage_3d<rgba32float,write>;
// The wide GEO map's xy axes can themselves be millions of mapped metres.
// Keep their CPU residuals too;preserving only the plane translation would
// still round texel positions before their fixed-world noise/height queries.
fn cloudShadowTexelPlane(matrixIndex:u32,xy:vec2f)->CloudPosition {
 var position=CloudPosition(cloudShadowProducer.originHigh[matrixIndex].xyz,cloudShadowProducer.originLow[matrixIndex].xyz);
 for(var axis=0u;axis<3u;axis++){
  let u=cloudPairMultiply(vec2f(cloudShadowProducer.inverseMatrices[matrixIndex][0][axis],cloudShadowProducer.axisLowU[matrixIndex][axis]),vec2f(xy.x,0));
  let v=cloudPairMultiply(vec2f(cloudShadowProducer.inverseMatrices[matrixIndex][1][axis],cloudShadowProducer.axisLowV[matrixIndex][axis]),vec2f(xy.y,0));
  let p=cloudPairAdd(vec2f(position.high[axis],position.low[axis]),cloudPairAdd(u,v));position.high[axis]=p.x;position.low[axis]=p.y;
 }
 return position;
}
@compute @workgroup_size(8,8,1)
fn cloudShadowMain(@builtin(global_invocation_id) id:vec3u){
 let count=u32(cloudShadowProducer.dispatch.y);
 let packedLayers=u32(cloudShadowProducer.dispatch.w);
 let layer=(packedLayers>>(3u*id.z))&7u;
 let lightIndex=layer/count;let cascade=layer%count;
 let destination=vec3i(vec2i(id.xy),i32(layer));
 if(id.x>=u32(cloudShadowProducer.dispatch.x)||id.y>=u32(cloudShadowProducer.dispatch.x)||lightIndex>=2u){return;}
 if((u32(cloudShadowProducer.dispatch.z)&(1u<<lightIndex))==0u){return;}
 let matrixIndex=lightIndex*4u+cascade;let xy=(vec2f(id.xy)+.5)/cloudShadowProducer.dispatch.x*2.0-1.0;
 let plane=cloudShadowTexelPlane(matrixIndex,xy);
 let direction=-select(atmosphere.sunDirectionLux.xyz,atmosphere.moonDirectionLux.xyz,lightIndex==1u);
 let layers=cloudFieldLayers();
 let top=cloudSceneSphere(plane,direction,layers.z);
 if(!top.valid||top.near.x<0.0){textureStore(cloudShadowDestination,destination,vec4f(0));return;}
 let bottom=cloudSceneSphere(plane,direction,layers.x);
 var end=top.far;if(bottom.valid&&bottom.near.x>=0.0){end=bottom.near;}
 let difference=cloudPairAdd(end,-top.near);let length=max(0.0,difference.x+difference.y);
 let origin=cloudScenePositionAlong(plane,direction,top.near);let mip=array<f32,4>(0,.5,1,2)[cascade];
 let result=cloudMarchBSM(origin,direction,length,cloudGetSTBN(vec2i(id.xy),0),mip);
 textureStore(cloudShadowDestination,destination,result);
}
