fn atm_pixelRay(uv:vec2f) -> AtmosphereRay {
  let clip=vec4f(uv.x*2.0-1.0,1.0-uv.y*2.0,1.0,1.0);
  let homogeneous=atmosphere.inverseProjection*clip;
  let nearPoint=homogeneous.xyz/homogeneous.w;
  if (atmosphere.displayOptions.z > .5) {
    let lateral=(atmosphere.inverseViewRotation*vec4f(nearPoint.xy,0.0,0.0)).xyz*atmosphere.mapScale.xyz;
    let direction=normalize((atmosphere.inverseViewRotation*vec4f(0.0,0.0,-1.0,0.0)).xyz*atmosphere.mapScale.xyz);
    return AtmosphereRay(atmosphere.observer.xyz+lateral,direction,atm_height(atmosphere.observer.xyz,atmosphere.observer.w,lateral));
  }
  let direction=normalize((atmosphere.inverseViewRotation*vec4f(nearPoint,0.0)).xyz*atmosphere.mapScale.xyz);
  return AtmosphereRay(atmosphere.observer.xyz,direction,atmosphere.observer.w);
}
