
fn atm_loadT(uv: vec2f) -> vec3f {
  let size = vec2i(textureDimensions(transmittanceTexture));
  let xy = clamp(uv,vec2f(0.0),vec2f(1.0))*vec2f(size-vec2i(1));
  let a=vec2i(floor(xy)); let b=min(a+vec2i(1),size-vec2i(1)); let f=fract(xy);
  return mix(mix(textureLoad(transmittanceTexture,a,0).rgb,textureLoad(transmittanceTexture,vec2i(b.x,a.y),0).rgb,f.x),mix(textureLoad(transmittanceTexture,vec2i(a.x,b.y),0).rgb,textureLoad(transmittanceTexture,b,0).rgb,f.x),f.y);
}
fn atm_lightT(position: vec3f, height: f32, direction: vec3f) -> vec3f {
  let r = atmosphere.radii.x+height;
  let mu = dot(position,direction)/r;
  let horizon = -sqrt(max(0.0,height*(2.0*atmosphere.radii.x+height)))/r;
  if (mu < horizon) { return vec3f(0.0); }
  return atm_loadT(atm_transmittanceUv(height,mu));
}
