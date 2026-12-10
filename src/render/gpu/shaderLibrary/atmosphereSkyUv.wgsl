fn atm_skyUv(ray:AtmosphereRay,uv:vec2f)->vec2f {
  if(atmosphere.displayOptions.z>.5) {return uv;}
  let r=atmosphere.radii.x+atmosphere.observer.w;
  let horizon=-sqrt(max(0.0,atmosphere.observer.w*(2.0*atmosphere.radii.x+atmosphere.observer.w)))/r;
  let mu=dot(ray.direction,atmosphere.localUp.xyz);
  var phi=atan2(dot(ray.direction,atmosphere.localY.xyz),dot(ray.direction,atmosphere.localX.xyz))/(2.0*ATM_PI);
  if(phi<0.0) {phi+=1.0;}
  let v=select(.5-.5*sqrt(clamp((horizon-mu)/max(1.0+horizon,1.0e-6),0.0,1.0)),.5+.5*sqrt(clamp((mu-horizon)/max(1.0-horizon,1.0e-6),0.0,1.0)),mu>=horizon);
  return vec2f(phi,v);
}
