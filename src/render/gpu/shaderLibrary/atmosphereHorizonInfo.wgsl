fn atm_horizonInfo(u:f32)->vec2f {
  let p0=atmosphere.inverseProjection*vec4f(u*2.0-1.0,1.0,1.0,1.0);
  let p1=atmosphere.inverseProjection*vec4f(u*2.0-1.0,-1.0,1.0,1.0);
  let n0=p0.xyz/p0.w;let n1=p1.xyz/p1.w;
  var A=0.0;var B=0.0;var C=0.0;
  if(atmosphere.displayOptions.z>.5) {
    let ray=atm_pixelRay(vec2f(u,0.0));
    let step=(atmosphere.inverseViewRotation*vec4f(n1.xy-n0.xy,0.0,0.0)).xyz*atmosphere.mapScale.xyz;
    let b0=dot(ray.origin,ray.direction);let b1=dot(step,ray.direction);
    A=b1*b1-dot(step,step);B=2.0*(b0*b1-dot(ray.origin,step));
    C=b0*b0-ray.height*(2.0*atmosphere.radii.x+ray.height);
  } else {
    let q0=(atmosphere.inverseViewRotation*vec4f(n0,0.0)).xyz*atmosphere.mapScale.xyz;
    let step=(atmosphere.inverseViewRotation*vec4f(n1-n0,0.0)).xyz*atmosphere.mapScale.xyz;
    let b0=dot(atmosphere.observer.xyz,q0);let b1=dot(atmosphere.observer.xyz,step);
    let c=atmosphere.observer.w*(2.0*atmosphere.radii.x+atmosphere.observer.w);
    A=b1*b1-c*dot(step,step);B=2.0*(b0*b1-c*dot(q0,step));C=b0*b0-c*dot(q0,q0);
  }
  let scale=max(max(abs(A),abs(B)),max(abs(C),1.0e-20));A/=scale;B/=scale;C/=scale;
  var roots=vec2f(-2.0);
  if(abs(A)<1.0e-7) {
    if(abs(B)>1.0e-7) {roots=vec2f(-C/B);}
  } else {
    let discriminant=B*B-4.0*A*C;
    if(discriminant>=0.0) {
      let q=-.5*(B+select(-1.0,1.0,B>=0.0)*sqrt(discriminant));
      if(abs(q)>1.0e-10) {roots=vec2f(q/A,C/q);} else {roots=vec2f(-B/(2.0*A));}
    }
  }
  var centre=.5;var nearest=2.0;var valid=0.0;
  for(var i=0u;i<2u;i++) {
    let y=roots[i];
    if(y>=0.0 && y<=1.0 && abs(y-.5)<nearest) {
      let ray=atm_pixelRay(vec2f(u,y));
      if(dot(ray.origin,ray.direction)<0.0) {centre=y;nearest=abs(y-.5);valid=1.0;}
    }
  }
  return vec2f(clamp(centre,.0001,.9999),valid);
}
