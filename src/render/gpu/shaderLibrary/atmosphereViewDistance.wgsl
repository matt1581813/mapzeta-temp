// Same physical camera-depth plane for generation and reconstruction. The
// covector uses inverse mapScale; applying the ray scale here is incorrect.
fn atm_viewDistance(ray:AtmosphereRay,viewDepth:f32)->f32 {
  let plane=(atmosphere.inverseViewRotation*vec4f(0.0,0.0,-1.0,0.0)).xyz/atmosphere.mapScale.xyz;
  return viewDepth/max(dot(plane,ray.direction),1.0e-6);
}
