@group(2) @binding(2) var cloudSkyOutput:texture_storage_2d<rgba16float,write>;
@compute @workgroup_size(8,1,1)
fn cloudSkyIrradianceMain(@builtin(global_invocation_id) id:vec3u){
 if(id.x>=32u){return;}
 let row=u32(atmosphere.dispatch.x);let mu=2.0*f32(id.x)/31.0-1.0;
 let hUnit=f32(row)/15.0;
 let height=(atmosphere.radii.y-atmosphere.radii.x)*hUnit*hUnit;
 let origin=vec3f(0,0,atmosphere.radii.x+height);let light=vec4f(sqrt(max(0.0,1.0-mu*mu)),0,mu,1);
 var E=vec3f(0);
 // Midpoint quadrature of L*cos(theta)*dOmega over the upper hemisphere.
 // E is already irradiance / incident lux; no pi or 2pi is baked elsewhere.
 for(var j=0u;j<16u;j++){
  for(var i=0u;i<32u;i++){
   let node=cloudSkyQuadrature(j,i);let direction=node.xyz;
   let ray=AtmosphereRay(origin,direction,height);
   let air=cloudAirIntegrate(ray,1.0e8,48u,light,vec4f(1),vec4f(0),vec4f(0),vec2f(0));
   E+=air.luminance*node.w;
  }
 }
 textureStore(cloudSkyOutput,vec2i(i32(id.x),i32(row)),vec4f(E,1));
}
