fn atm_mappedColumn(volume:texture_3d<f32>,x:i32,size:vec3i,uv:vec2f,viewDistance:f32,info:vec2f,bounds:vec2f)->vec4f {
  let u=f32(x)/f32(size.x-1);
  let lattice=clamp((atm_horizonLutYFromInfo(info,uv.y)-bounds.x)/(bounds.y-bounds.x),0.0,1.0)*f32(size.y-1);
  let a=i32(floor(lattice));let b=min(a+1,size.y-1);
  let yA=atm_horizonScreenYFromInfo(info,mix(bounds.x,bounds.y,f32(a)/f32(size.y-1)));
  let yB=atm_horizonScreenYFromInfo(info,mix(bounds.x,bounds.y,f32(b)/f32(size.y-1)));
  let rayA=atm_pixelRay(vec2f(u,yA));let rayB=atm_pixelRay(vec2f(u,yB));
  let zA=atm_aerialDepthCoordinate(rayA,size,viewDistance);let zB=atm_aerialDepthCoordinate(rayB,size,viewDistance);
  let A=textureSampleLevel(volume,aerialSampler,(vec3f(f32(x),f32(a),zA)+.5)/vec3f(size),0.0);
  let B=textureSampleLevel(volume,aerialSampler,(vec3f(f32(x),f32(b),zB)+.5)/vec3f(size),0.0);
  return mix(A,B,clamp((uv.y-yA)/max(yB-yA,1.0e-7),0.0,1.0));
}
fn atm_volumeColumn(volume:texture_3d<f32>,x:i32,size:vec3i,uv:vec2f,viewDistance:f32)->vec4f {
  let info=atm_horizonInfo(f32(x)/f32(size.x-1));
  return atm_mappedColumn(volume,x,size,uv,viewDistance,info,vec2f(0.0,1.0));
}
fn atm_volumeSample(volume:texture_3d<f32>,uv:vec2f,viewDistance:f32)->vec4f {
  let size=vec3i(textureDimensions(volume));let x=clamp(uv.x,0.0,1.0)*f32(size.x-1);let a=i32(floor(x));let b=min(a+1,size.x-1);
  return mix(atm_volumeColumn(volume,a,size,uv,viewDistance),atm_volumeColumn(volume,b,size,uv,viewDistance),fract(x));
}

fn atm_aerialDepthCoordinate(ray:AtmosphereRay,size:vec3i,viewDistance:f32)->f32 {
  let segment=atm_segment(ray);
  let plane=(atmosphere.inverseViewRotation*vec4f(0.0,0.0,-1.0,0.0)).xyz/atmosphere.mapScale.xyz;
  let divisor=max(dot(plane,ray.direction),1.0e-6);
  let range=atmosphere.aerialPerspective.x;
  let extent=f32(size.z-1);let lattice=sqrt(clamp(viewDistance/range,0.0,1.0))*extent;
  let a=floor(lattice);let b=min(a+1.0,extent);
  let length=max(0.0,segment.end-segment.entry);
  let da=clamp(range*a*a/(extent*extent)/divisor-segment.entry,0.0,length);
  let db=clamp(range*b*b/(extent*extent)/divisor-segment.entry,0.0,length);
  let d=clamp(viewDistance/divisor-segment.entry,0.0,length);
  let weight=clamp((d-da)/max(db-da,1.0e-6),0.0,1.0);
  return a+(b-a)*weight;
}
fn atm_aerialColumn(xy:vec2i,size:vec3i,viewDistance:f32)->vec4f {
  let ray=atm_pixelRay(vec2f(xy)/vec2f(size.xy-vec2i(1)));
  let z=atm_aerialDepthCoordinate(ray,size,viewDistance);
  return textureSampleLevel(aerialTexture,aerialSampler,(vec3f(vec2f(xy),z)+.5)/vec3f(size),0.0);
}
fn atm_aerialSample(uv:vec2f,viewDistance:f32)->vec4f {
  if(atmosphere.aerialPerspective.y>.5) {return atm_volumeSample(aerialTexture,uv,viewDistance);}
  let size=vec3i(textureDimensions(aerialTexture));let xy=clamp(uv,vec2f(0.0),vec2f(1.0))*vec2f(size.xy-vec2i(1));
  let a=vec2i(floor(xy));let b=min(a+vec2i(1),size.xy-vec2i(1));let f=fract(xy);
  return mix(mix(atm_aerialColumn(a,size,viewDistance),atm_aerialColumn(vec2i(b.x,a.y),size,viewDistance),f.x),mix(atm_aerialColumn(vec2i(a.x,b.y),size,viewDistance),atm_aerialColumn(b,size,viewDistance),f.x),f.y);
}
