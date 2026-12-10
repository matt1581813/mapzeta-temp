fn atm_fineColumn(x:i32,size:vec3i,uv:vec2f,viewDistance:f32,base:vec4f)->vec4f {
  let u=f32(x)/f32(size.x-1);let info=atm_horizonInfo(u);
  // Generation skips exactly these columns; never sample their stale voxels.
  if(info.y==0.0) {return base;}
  let bounds=atm_fineBounds(info,f32(size.y));let row=atm_horizonLutYFromInfo(info,uv.y);
  let pad=(bounds.y-bounds.x)/f32(size.y-1);
  let coverage=smoothstep(bounds.x,bounds.x+pad,row)*(1.0-smoothstep(bounds.y-pad,bounds.y,row));
  if(coverage<=0.0) {return base;}
  let value=atm_mappedColumn(horizonTexture,x,size,uv,viewDistance,info,bounds);
  if(coverage<1.0) {return mix(base,value,coverage);}
  return value;
}
fn atm_horizonSample(uv:vec2f,viewDistance:f32,base:vec4f)->vec4f {
  let size=vec3i(textureDimensions(horizonTexture));let x=clamp(uv.x,0.0,1.0)*f32(size.x-1);
  let a=i32(floor(x));let b=min(a+1,size.x-1);
  return mix(atm_fineColumn(a,size,uv,viewDistance,base),atm_fineColumn(b,size,uv,viewDistance,base),fract(x));
}
fn atm_horizonWeight(uv:vec2f)->f32 {
  let info=atm_horizonInfo(uv.x);
  return info.y*(1.0-smoothstep(atmosphere.aerialPerspective.z*.5,atmosphere.aerialPerspective.z,abs(uv.y-info.x)));
}
