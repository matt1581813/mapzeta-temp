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
  return select(vec4f(0.0),vec4f(w0+w1)/(w0/a+w1/b),same);
}
fn atm_columnHermite(a:vec4f,b:vec4f,da:vec4f,db:vec4f,width:f32,t:f32)->vec4f {
  return a+(b-a)*(t*t*(3.0-2.0*t))+width*t*(1.0-t)*((1.0-t)*da-t*db);
}
fn atm_physicalColumnAt(x:i32,size:vec2i,uv:vec2f)->vec4f {
  let u=f32(x)/f32(size.x-1);var info=vec2f(.5,0.0);
  if(atmosphere.aerialPerspective.y>.5){info=atm_horizonInfo(u);}
  let lattice=atm_horizonLutYFromInfo(info,uv.y)*f32(size.y-1);
  let a=min(i32(floor(lattice)),size.y-2);let b=a+1;
  let yA=atm_horizonScreenYFromInfo(info,f32(a)/f32(size.y-1));
  let yB=atm_horizonScreenYFromInfo(info,f32(b)/f32(size.y-1));
  let A=textureLoad(physicalColumnTexture,vec2i(x,a),0);let B=textureLoad(physicalColumnTexture,vec2i(x,b),0);
  let width=yB-yA;let secant=(B-A)/width;var da=secant;var db=secant;
  // At the image edge only one secant exists. Interior nodes always use the
  // same two adjacent physical-screen intervals on both sides of the node.
  if(a>0){let y0=atm_horizonScreenYFromInfo(info,f32(a-1)/f32(size.y-1));let p0=textureLoad(physicalColumnTexture,vec2i(x,a-1),0);da=atm_columnSlope((A-p0)/(yA-y0),secant,yA-y0,width);}
  if(b<size.y-1){let y3=atm_horizonScreenYFromInfo(info,f32(b+1)/f32(size.y-1));let p3=textureLoad(physicalColumnTexture,vec2i(x,b+1),0);db=atm_columnSlope(secant,(p3-B)/(y3-yB),width,y3-yB);}
  return atm_columnHermite(A,B,da,db,width,clamp((uv.y-yA)/width,0.0,1.0));
}
fn atm_physicalColumnSample(uv:vec2f)->vec4f {
  let packed=vec2i(textureDimensions(physicalColumnTexture));
  let size=vec2i(packed.x,packed.y/2);let sampleUv=clamp(uv,vec2f(0.0),vec2f(1.0));
  let x=sampleUv.x*f32(size.x-1);let a=min(i32(floor(x)),size.x-2);let b=a+1;
  let A=atm_physicalColumnAt(a,size,sampleUv);let B=atm_physicalColumnAt(b,size,sampleUv);
  let secant=B-A;var da=secant;var db=secant;
  if(a>0){da=atm_columnSlope(A-atm_physicalColumnAt(a-1,size,sampleUv),secant,1.0,1.0);}
  if(b<size.x-1){db=atm_columnSlope(secant,atm_physicalColumnAt(b+1,size,sampleUv)-B,1.0,1.0);}
  return atm_columnHermite(A,B,da,db,1.0,x-f32(a));
}
// Integrate only the finite final cell's remaining extinction. Ground-clipped
// pixels return before this work; stratified density must not be linearized over
// an orbital cell hundreds of kilometres wide. All lengths here are kilometres.
fn atm_columnOpticalDepth(ray:AtmosphereRay,start:f32,end:f32)->f32 {
  let nodes=array<vec2f,8>(vec2f(.0198550717512319,.0506142681451881),vec2f(.101666761293187,.111190517226687),vec2f(.237233795041836,.156853322938944),vec2f(.408282678752175,.181341891689181),vec2f(.591717321247825,.181341891689181),vec2f(.762766204958164,.156853322938944),vec2f(.898333238706813,.111190517226687),vec2f(.980144928248768,.0506142681451881));
  let distance=max(0.0,end-start);var result=0.0;
  for(var i=0u;i<8u;i++) {
    let height=max(0.0,atm_height(ray.origin,ray.height,ray.direction*(start+distance*nodes[i].x)));
    let ozone=max(0.0,min((height-atmosphere.ozone.x)/(atmosphere.ozone.y-atmosphere.ozone.x),(atmosphere.ozone.z-height)/(atmosphere.ozone.z-atmosphere.ozone.y)));
    let extinction=atmosphere.rayleigh.rgb*exp(-height/atmosphere.radii.z)+atmosphere.mieExtinction.rgb*exp(-height/atmosphere.radii.w)+atmosphere.absorption.rgb*ozone;
    result+=nodes[i].y*(extinction.x+extinction.y+extinction.z)/3.0;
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
  let distance=atm_viewDistance(ray,viewDistance);
  let endpoint=atm_groundEndpoint(uv,ray);
  if(distance>=segment.end){return endpoint;}
  let plane=(atmosphere.inverseViewRotation*vec4f(0.0,0.0,-1.0,0.0)).xyz/atmosphere.mapScale.xyz;
  let divisor=max(dot(plane,ray.direction),1.0e-6);let groundDepth=segment.end*divisor;
  let extent=f32(textureDimensions(aerialTexture).z-1u);let range=atmosphere.aerialPerspective.x;
  let previous=max(0.0,ceil(sqrt(clamp(groundDepth/range,0.0,1.0))*extent)-1.0);
  let lowerDepth=range*previous*previous/(extent*extent);let lowerDistance=max(segment.entry,atm_viewDistance(ray,lowerDepth));
  if(distance<=lowerDistance){return atm_aerialResolved(uv,viewDistance);}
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
