@group(2) @binding(0) var outputTexture:texture_storage_2d<rgba16float,write>;
@compute @workgroup_size(8,8,1)
fn atmosphereComputeMain(@builtin(global_invocation_id) id:vec3u) {
  let size=textureDimensions(outputTexture);
  let pixel=vec2u(id.x,id.y+u32(atmosphere.dispatch.x));
  if(any(pixel>=size) || id.y>=u32(atmosphere.dispatch.y)) {return;}
  let coordinates=atm_transmittancePoint(vec2f(pixel)/vec2f(size-vec2u(1)));
  let ray=AtmosphereRay(vec3f(0.0,0.0,atmosphere.radii.x+coordinates.x),vec3f(sqrt(max(0.0,1.0-coordinates.y*coordinates.y)),0.0,coordinates.y),coordinates.x);
  let T=atm_integrateT(ray,atm_topDistance(coordinates.x,coordinates.y),u32(atmosphere.dispatch.z));
  textureStore(outputTexture,vec2i(pixel),vec4f(T,1.0));
}
