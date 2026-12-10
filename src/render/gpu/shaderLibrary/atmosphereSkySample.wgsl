fn atm_skySample(uv:vec2f)->vec4f {
  let size=vec2i(textureDimensions(skyTexture));let xy=clamp(uv,vec2f(0.0),vec2f(1.0))*vec2f(size-vec2i(1));
  let a=vec2i(floor(xy));let b=min(a+vec2i(1),size-vec2i(1));let f=fract(xy);
  return mix(mix(textureLoad(skyTexture,a,0),textureLoad(skyTexture,vec2i(b.x,a.y),0),f.x),mix(textureLoad(skyTexture,vec2i(a.x,b.y),0),textureLoad(skyTexture,b,0),f.x),f.y);
}
