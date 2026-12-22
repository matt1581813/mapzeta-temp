// Physical column reconstruction, Codex 2026-11-07: interpolate physical L/T with shared nodal
// derivatives instead of C0 bilinear cells. This changes only column sampling.
// Weighted harmonic PCHIP slopes keep each channel between its neighbouring
// samples, without a radiance floor, negative lobes, or a post-sample blur.
fn atm_columnSlope(left:vec4f,right:vec4f,leftWidth:f32,rightWidth:f32)->vec4f {
  let same=((left>vec4f(0.0))&(right>vec4f(0.0)))|((left<vec4f(0.0))&(right<vec4f(0.0)));
  let w0=2.0*rightWidth+leftWidth;let w1=rightWidth+2.0*leftWidth;
  // A zero/sign-changing secant has the PCHIP derivative zero. Select finite
  // operands before division; select itself does not short-circuit WGSL math.
  let a=select(vec4f(1.0),left,same);let b=select(vec4f(1.0),right,same);
  let r=b/a;
  return select(vec4f(0.0),vec4f(w0+w1)*b/(w0*r+vec4f(w1)),same);
}
fn atm_columnSlopeUniform(left:vec4f,right:vec4f)->vec4f {
  let same=((left>vec4f(0.0))&(right>vec4f(0.0)))|((left<vec4f(0.0))&(right<vec4f(0.0)));
  let a=select(vec4f(1.0),left,same);let b=select(vec4f(1.0),right,same);
  let r=b/a;
  return select(vec4f(0.0),(2.0*b)/(r+vec4f(1.0)),same);
}
fn atm_columnHermite(a:vec4f,b:vec4f,da:vec4f,db:vec4f,width:f32,t:f32)->vec4f {
  let omt=1.0-t;
  return a+(b-a)*(t*t*(3.0-2.0*t))+width*t*omt*(omt*da-t*db);
}
fn atm_physicalColumnAtUniform(x:i32,a:i32,b:i32,has0:bool,has3:bool,h01:f32,h10:f32,h11:f32)->vec4f {
  let A=textureLoad(physicalColumnTexture,vec2i(x,a),0);
  let B=textureLoad(physicalColumnTexture,vec2i(x,b),0);
  let secant=B-A;var da=secant;var db=secant;
  if(has0){da=atm_columnSlopeUniform(A-textureLoad(physicalColumnTexture,vec2i(x,a-1),0),secant);}
  if(has3){db=atm_columnSlopeUniform(secant,textureLoad(physicalColumnTexture,vec2i(x,b+1),0)-B);}
  return A+secant*h01+da*h10+db*h11;
}
fn atm_physicalColumnAt(x:i32,size:vec2i,uv:vec2f)->vec4f {
  let u=f32(x)/f32(size.x-1);
  let info=atm_horizonInfo(u);
  if(info.y==0.0) {
    let y=uv.y*f32(size.y-1);let a=min(i32(floor(y)),size.y-2);let b=a+1;
    let t=clamp(y-f32(a),0.0,1.0);let omt=1.0-t;let h01=t*t*(3.0-2.0*t);
    return atm_physicalColumnAtUniform(x,a,b,a>0,b<size.y-1,h01,t*omt*omt,-t*t*omt);
  }
  let invRows=1.0/f32(size.y-1);
  let c=info.x;let omc=1.0-c;
  let d=uv.y-c;
  let lutY=select(.5-.5*sqrt(clamp(-d/c,0.0,1.0)),.5+.5*sqrt(clamp(d/omc,0.0,1.0)),d>=0.0);
  let lattice=lutY*f32(size.y-1);
  let a=min(i32(floor(lattice)),size.y-2);let b=a+1;
  let ds=2.0*invRows;
  let sA=f32(a)*ds-1.0;let sB=sA+ds;
  let yA=select(c*(1.0-sA*sA),c+omc*sA*sA,sA>=0.0);
  let yB=select(c*(1.0-sB*sB),c+omc*sB*sB,sB>=0.0);
  let A=textureLoad(physicalColumnTexture,vec2i(x,a),0);let B=textureLoad(physicalColumnTexture,vec2i(x,b),0);
  let width=yB-yA;let secant=(B-A)/width;var da=secant;var db=secant;
  if(a>0){let s0=sA-ds;let y0=select(c*(1.0-s0*s0),c+omc*s0*s0,s0>=0.0);let p0=textureLoad(physicalColumnTexture,vec2i(x,a-1),0);da=atm_columnSlope((A-p0)/(yA-y0),secant,yA-y0,width);}
  if(b<size.y-1){let s3=sB+ds;let y3=select(c*(1.0-s3*s3),c+omc*s3*s3,s3>=0.0);let p3=textureLoad(physicalColumnTexture,vec2i(x,b+1),0);db=atm_columnSlope(secant,(p3-B)/(y3-yB),width,y3-yB);}
  return atm_columnHermite(A,B,da,db,width,clamp((uv.y-yA)/width,0.0,1.0));
}
fn atm_physicalColumnSample(uv:vec2f)->vec4f {
  let packed=vec2i(textureDimensions(physicalColumnTexture));
  let size=vec2i(packed.x,packed.y/2);let sampleUv=clamp(uv,vec2f(0.0),vec2f(1.0));
  let x=sampleUv.x*f32(size.x-1);let a=min(i32(floor(x)),size.x-2);let b=a+1;
  if(atmosphere.aerialPerspective.y<=.5) {
    let y=sampleUv.y*f32(size.y-1);let ya=min(i32(floor(y)),size.y-2);let yb=ya+1;
    let ty=clamp(y-f32(ya),0.0,1.0);let omty=1.0-ty;
    let h01=ty*ty*(3.0-2.0*ty);let h10=ty*omty*omty;let h11=-ty*ty*omty;
    let has0=ya>0;let has3=yb<size.y-1;
    let A=atm_physicalColumnAtUniform(a,ya,yb,has0,has3,h01,h10,h11);
    let B=atm_physicalColumnAtUniform(b,ya,yb,has0,has3,h01,h10,h11);
    let secant=B-A;var da=secant;var db=secant;
    if(a>0){da=atm_columnSlopeUniform(A-atm_physicalColumnAtUniform(a-1,ya,yb,has0,has3,h01,h10,h11),secant);}
    if(b<size.x-1){db=atm_columnSlopeUniform(secant,atm_physicalColumnAtUniform(b+1,ya,yb,has0,has3,h01,h10,h11)-B);}
    return atm_columnHermite(A,B,da,db,1.0,x-f32(a));
  }
  let A=atm_physicalColumnAt(a,size,sampleUv);let B=atm_physicalColumnAt(b,size,sampleUv);
  let secant=B-A;var da=secant;var db=secant;
  if(a>0){da=atm_columnSlopeUniform(A-atm_physicalColumnAt(a-1,size,sampleUv),secant);}
  if(b<size.x-1){db=atm_columnSlopeUniform(secant,atm_physicalColumnAt(b+1,size,sampleUv)-B);}
  return atm_columnHermite(A,B,da,db,1.0,x-f32(a));
}
// Integrate only the finite final cell's remaining extinction. Ground-clipped
// pixels return before this work; stratified density must not be linearized over
// an orbital cell hundreds of kilometres wide. All lengths here are kilometres.
fn atm_columnOpticalDepth(ray:AtmosphereRay,start:f32,end:f32)->f32 {
  let distance=max(0.0,end-start);
  if(distance<=0.0){return 0.0;}
  let originLen=length(ray.origin);
  let twoDot=2.0*dot(ray.origin,ray.direction);
  let invRayH=1.0/atmosphere.radii.z;
  let invMieH=1.0/atmosphere.radii.w;
  let invOzLow=1.0/(atmosphere.ozone.y-atmosphere.ozone.x);
  let invOzHigh=1.0/(atmosphere.ozone.z-atmosphere.ozone.y);
  let rayS=(atmosphere.rayleigh.r+atmosphere.rayleigh.g+atmosphere.rayleigh.b)/3.0;
  let mieS=(atmosphere.mieExtinction.r+atmosphere.mieExtinction.g+atmosphere.mieExtinction.b)/3.0;
  let absS=(atmosphere.absorption.r+atmosphere.absorption.g+atmosphere.absorption.b)/3.0;
  var result=0.0;
  if(distance<=2.0) {
    let nodes2=array<vec2f,2>(vec2f(.2113248654,.5),vec2f(.7886751346,.5));
    for(var i=0u;i<2u;i++) {
      let t=start+distance*nodes2[i].x;
      let pos=ray.origin+ray.direction*t;
      let height=max(0.0,ray.height+(t*(twoDot+t))/(originLen+length(pos)));
      let ozone=max(0.0,min((height-atmosphere.ozone.x)*invOzLow,(atmosphere.ozone.z-height)*invOzHigh));
      result+=nodes2[i].y*(rayS*exp(-height*invRayH)+mieS*exp(-height*invMieH)+absS*ozone);
    }
  } else if(distance<=12.0) {
    let nodes4=array<vec2f,4>(vec2f(.0694318442,.1739274226),vec2f(.3300094782,.3260725774),vec2f(.6699905218,.3260725774),vec2f(.9305681558,.1739274226));
    for(var i=0u;i<4u;i++) {
      let t=start+distance*nodes4[i].x;
      let pos=ray.origin+ray.direction*t;
      let height=max(0.0,ray.height+(t*(twoDot+t))/(originLen+length(pos)));
      let ozone=max(0.0,min((height-atmosphere.ozone.x)*invOzLow,(atmosphere.ozone.z-height)*invOzHigh));
      result+=nodes4[i].y*(rayS*exp(-height*invRayH)+mieS*exp(-height*invMieH)+absS*ozone);
    }
  } else {
    let nodes8=array<vec2f,8>(vec2f(.0198550717512319,.0506142681451881),vec2f(.101666761293187,.111190517226687),vec2f(.237233795041836,.156853322938944),vec2f(.408282678752175,.181341891689181),vec2f(.591717321247825,.181341891689181),vec2f(.762766204958164,.156853322938944),vec2f(.898333238706813,.111190517226687),vec2f(.980144928248768,.0506142681451881));
    for(var i=0u;i<8u;i++) {
      let t=start+distance*nodes8[i].x;
      let pos=ray.origin+ray.direction*t;
      let height=max(0.0,ray.height+(t*(twoDot+t))/(originLen+length(pos)));
      let ozone=max(0.0,min((height-atmosphere.ozone.x)*invOzLow,(atmosphere.ozone.z-height)*invOzHigh));
      result+=nodes8[i].y*(rayS*exp(-height*invRayH)+mieS*exp(-height*invMieH)+absS*ozone);
    }
  }
  return result*distance;
}
fn atm_groundEndpoint(uv:vec2f,ray:AtmosphereRay)->vec4f {
  if(atmosphere.displayOptions.z>.5 || ray.height<=0.0){return atm_physicalColumnSample(uv);}
  let packed=vec2i(textureDimensions(physicalColumnTexture));let rows=packed.y/2;
  let R=atmosphere.radii.x;let r=R+ray.height;
  let tangent=sqrt(ray.height*(2.0*R+ray.height));
  let b=-dot(ray.origin,ray.direction);
  let horizontal=vec2f(dot(ray.direction,atmosphere.localX.xyz),dot(ray.direction,atmosphere.localY.xyz));
  let sinMargin=(b/r)*(R/r)-length(horizontal)*(tangent/r);
  // The cubic screen reconstruction uses up to two neighbours on each axis. Use its angular
  // footprint, not an observer-height switch, to identify rays that can borrow vacuum or far-side radiance.
  let cell=2.0*length(vec2f(atmosphere.inverseProjection[0].x,atmosphere.inverseProjection[1].y)/vec2f(vec2i(packed.x,rows)-1));
  let screenWeight=smoothstep(cell,3.0*cell,sinMargin);
  if(screenWeight>=1.0){return atm_physicalColumnSample(uv);}
  let incidence=sqrt(max(0.0,(b-tangent)*(b+tangent)))/R;
  let phi=atan2(horizontal.y,select(horizontal.x,1.0,all(horizontal==vec2f(0.0))));
  let q=vec2f(fract(phi/(2.0*ATM_PI))*f32(packed.x),sqrt(min(1.0,incidence))*f32(rows-1));
  let a=vec2i(floor(q));let x=(a.x+1)%packed.x;let y=a.y+rows;let yn=min(y+1,packed.y-1);let f=fract(q);
  let lo=mix(textureLoad(physicalColumnTexture,vec2i(a.x,y),0),textureLoad(physicalColumnTexture,vec2i(x,y),0),f.x);
  let hi=mix(textureLoad(physicalColumnTexture,vec2i(a.x,yn),0),textureLoad(physicalColumnTexture,vec2i(x,yn),0),f.x);
  let ground=mix(lo,hi,f.y);
  if(screenWeight==0.0){return ground;}
  return mix(ground,atm_physicalColumnSample(uv),screenWeight);
}
// Preserve the existing view-plane sampler away from the final ground cell.
// Within that cell, transport ends at a physical full-column boundary, not at
// four unrelated neighbour planes. Optical-depth interpolation also keeps a
// finite object just above ground continuous with the clipped boundary.
fn atm_sceneAerialResolved(uv:vec2f,viewDistance:f32)->vec4f {
  let ray=atm_pixelRay(uv);let segment=atm_segment(ray);
  if(!segment.ground){return atm_aerialResolved(uv,viewDistance);}
  let plane=-atmosphere.inverseViewRotation[2].xyz/atmosphere.mapScale.xyz;
  let divisor=max(dot(plane,ray.direction),1.0e-6);
  let distance=viewDistance/divisor;
  if(distance>=segment.end-0.002){return atm_groundEndpoint(uv,ray);}
  let groundDepth=segment.end*divisor;
  let extent=f32(textureDimensions(aerialTexture).z-1u);let range=atmosphere.aerialPerspective.x;
  let previous=max(0.0,ceil(sqrt(clamp(groundDepth/range,0.0,1.0))*extent)-1.0);
  let lowerDepth=range*previous*previous/(extent*extent);let lowerDistance=max(segment.entry,lowerDepth/divisor);
  if(distance<=lowerDistance){return atm_aerialResolved(uv,viewDistance);}
  let endpoint=atm_groundEndpoint(uv,ray);
  var lower=vec4f(0.0,0.0,0.0,1.0);
  if(lowerDistance>segment.entry){lower=atm_aerialResolved(uv,lowerDepth);}
  let total=atm_columnOpticalDepth(ray,lowerDistance,segment.end);
  // The real vacuum profile has exactly zero extinction and scattering.
  if(total==0.0){return endpoint;}
  let remaining=atm_columnOpticalDepth(ray,distance,segment.end);
  let fraction=clamp(remaining/total,0.0,1.0);
  // Dense columns can underflow to T=0; the log floor contributes <1e-30.
  let transmission=exp(mix(log(max(endpoint.a,1.0e-30)),log(max(lower.a,1.0e-30)),fraction));
  var radianceFraction=1.0-fraction;let opacity=lower.a-endpoint.a;
  // Equal FP16 endpoints have no resolvable attenuation difference to divide by.
  if(abs(opacity)>1.0e-6){radianceFraction=(lower.a-transmission)/opacity;}
  return vec4f(mix(lower.rgb,endpoint.rgb,clamp(radianceFraction,0.0,1.0)),transmission);
}
