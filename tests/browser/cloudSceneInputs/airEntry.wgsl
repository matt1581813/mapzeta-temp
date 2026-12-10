struct AirQuery {geometry:vec4f,direction:vec4f}
@group(3) @binding(0) var<storage,read> airQueries:array<AirQuery>;
@group(3) @binding(1) var<storage,read_write> airResults:array<vec4f>;
@compute @workgroup_size(1)
fn cloudAirQueryMain(@builtin(global_invocation_id) id:vec3u){
 let q=airQueries[id.x];let mode=u32(q.geometry.z);let offset=id.x*4u;
 if(mode==1u||mode==4u){
  let sigma=select(vec3f(.02,.05,.11),vec3f(0),mode==4u);let source=vec3f(.4,.3,.2);let distance=q.geometry.y;
  airResults[offset]=vec4f(cloudAirCell(source,sigma,distance),1);
  airResults[offset+1u]=vec4f(exp(-sigma*distance),0);return;
 }
 if(mode==2u){
  var integral=0.0;for(var j=0u;j<16u;j++){for(var i=0u;i<32u;i++){integral+=cloudSkyQuadrature(j,i).w;}}
  airResults[offset]=vec4f(integral);return;
 }
 let height=q.geometry.x;let origin=vec3f(0,0,atmosphere.radii.x+height);
 if(mode==3u){
  airResults[offset]=vec4f(cloudSkyUnitResponse(height,q.geometry.w),1);
  let split=cloudSplitLight(origin,height,vec3f(0,0,1),true);
  airResults[offset+1u]=vec4f(split.direct,0);airResults[offset+2u]=vec4f(split.indirect,0);return;
 }
 let ray=AtmosphereRay(origin,q.direction.xyz,height);let air=cloudAirToPoint(ray,q.geometry.y,vec2f(0));
 airResults[offset]=vec4f(air.luminance,select(0.0,1.0,air.valid));
 airResults[offset+1u]=vec4f(air.transmittance,select(0.0,1.0,air.ground));
 airResults[offset+2u]=vec4f(air.entry,air.end,0,0);
}
