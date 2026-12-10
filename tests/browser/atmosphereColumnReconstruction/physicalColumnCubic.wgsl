// Diagnostic candidate, 2026-11-07: interpolate physical L/T with shared nodal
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
fn atm_cubicColumnAt(x:i32,size:vec2i,uv:vec2f)->vec4f {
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
fn atm_cubicColumnSample(uv:vec2f)->vec4f {
  let size=vec2i(textureDimensions(physicalColumnTexture));let sampleUv=clamp(uv,vec2f(0.0),vec2f(1.0));
  let x=sampleUv.x*f32(size.x-1);let a=min(i32(floor(x)),size.x-2);let b=a+1;
  let A=atm_cubicColumnAt(a,size,sampleUv);let B=atm_cubicColumnAt(b,size,sampleUv);
  let secant=B-A;var da=secant;var db=secant;
  if(a>0){da=atm_columnSlope(A-atm_cubicColumnAt(a-1,size,sampleUv),secant,1.0,1.0);}
  if(b<size.x-1){db=atm_columnSlope(secant,atm_cubicColumnAt(b+1,size,sampleUv)-B,1.0,1.0);}
  return atm_columnHermite(A,B,da,db,1.0,x-f32(a));
}
