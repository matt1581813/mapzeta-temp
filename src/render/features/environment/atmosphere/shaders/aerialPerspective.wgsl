struct AtmosphereUniforms {
  radii: vec4f,
  rayleigh: vec4f,
  mieScatter: vec4f,
  mieExtinction: vec4f,
  absorption: vec4f,
  ozone: vec4f,
  groundAlbedo: vec4f,
  observer: vec4f,
  mapScale: vec4f,
  localUp: vec4f,
  localX: vec4f,
  localY: vec4f,
  sunDirectionLux: vec4f,
  sunColor: vec4f,
  moonDirectionLux: vec4f,
  moonColor: vec4f,
  viewport: vec4f,
  dispatch: vec4f,
  display: vec4f,
  colorBalance: vec4f,
  displayOptions: vec4f,
  background: vec4f,
  solarGlow: vec4f,
  aerialPerspective: vec4f,
  inverseProjection: mat4x4f,
  inverseViewRotation: mat4x4f,
};
@group(1) @binding(0) var<uniform> atmosphere: AtmosphereUniforms;

const ATM_PI: f32 = 3.141592653589793;
struct AtmosphereRay { origin: vec3f, direction: vec3f, height: f32 };
struct AtmosphereSegment { entry: f32, end: f32, ground: bool };
/* ATM_HEIGHT */
/* ATM_RAY_INTERSECTIONS */
fn atm_density(height: f32) -> vec3f {
  if (height < -0.001 || height > atmosphere.radii.y-atmosphere.radii.x) { return vec3f(0.0); }
  let h = max(height,0.0);
  let ozone = max(0.0, min((h-atmosphere.ozone.x)/(atmosphere.ozone.y-atmosphere.ozone.x), (atmosphere.ozone.z-h)/(atmosphere.ozone.z-atmosphere.ozone.y)));
  return vec3f(exp(-h/atmosphere.radii.z), exp(-h/atmosphere.radii.w), ozone);
}
fn atm_extinction(density: vec3f) -> vec3f {
  return atmosphere.rayleigh.rgb*density.x + atmosphere.mieExtinction.rgb*density.y + atmosphere.absorption.rgb*density.z;
}
/* ATM_SOURCE_INTEGRAL */
fn atm_rayleighPhase(cosine: f32) -> f32 { return 3.0*(1.0+cosine*cosine)/(16.0*ATM_PI); }
fn atm_miePhase(cosine: f32) -> f32 {
  let g = atmosphere.rayleigh.w;
  let gg = g*g;
  return 3.0*(1.0-gg)*(1.0+cosine*cosine)/(8.0*ATM_PI*(2.0+gg)*pow(max(1.0+gg-2.0*g*cosine,1.0e-6),1.5));
}
fn atm_topDistance(height: f32, mu: f32) -> f32 {
  let r = atmosphere.radii.x+height;
  let difference = atmosphere.radii.y-r;
  return max(0.0, sqrt(max(0.0, r*r*mu*mu+difference*(atmosphere.radii.y+r)))-r*mu);
}
fn atm_transmittanceUv(height: f32, mu: f32) -> vec2f {
  let r = atmosphere.radii.x+height;
  let H = sqrt((atmosphere.radii.y-atmosphere.radii.x)*(atmosphere.radii.y+atmosphere.radii.x));
  let rho = sqrt(max(0.0,height*(2.0*atmosphere.radii.x+height)));
  let d = atm_topDistance(height,mu);
  let dmin = atmosphere.radii.y-r;
  return clamp(vec2f((d-dmin)/max(rho+H-dmin,1.0e-6),rho/H),vec2f(0.0),vec2f(1.0));
}
fn atm_transmittancePoint(uv: vec2f) -> vec2f {
  let H = sqrt((atmosphere.radii.y-atmosphere.radii.x)*(atmosphere.radii.y+atmosphere.radii.x));
  let rho = H*uv.y;
  let r = sqrt(rho*rho+atmosphere.radii.x*atmosphere.radii.x);
  let h = rho*rho/(r+atmosphere.radii.x);
  let dmin = atmosphere.radii.y-r;
  let d = dmin+uv.x*(rho+H-dmin);
  let mu = select((H*H-rho*rho-d*d)/max(2.0*r*d,1.0e-10),1.0,d<=1.0e-6);
  return vec2f(h,clamp(mu,-1.0,1.0));
}
fn atm_integrateT(ray: AtmosphereRay, distance: f32, steps: u32) -> vec3f {
  var opticalDepth = vec3f(0.0);
  for (var i=0u; i<steps; i++) {
    let a = distance*pow(f32(i)/f32(steps),2.0);
    let b = distance*pow(f32(i+1u)/f32(steps),2.0);
    let h = atm_height(ray.origin,ray.height,ray.direction*((a+b)*.5));
    opticalDepth += atm_extinction(atm_density(h))*(b-a);
  }
  return exp(-opticalDepth);
}
@group(2) @binding(0) var transmittanceTexture:texture_2d<f32>;
@group(2) @binding(1) var multipleScatteringTexture:texture_2d<f32>;
@group(2) @binding(2) var outputTexture:texture_storage_3d<rgba16float,write>;
@group(2) @binding(3) var physicalColumnOutput:texture_storage_2d<rgba32float,write>;
@group(0) @binding(0) var lutSampler:sampler;
override ATM_COLUMN_STEPS:u32=24u;

struct AtmosphereRayCtx {
  R: f32,
  Rtop: f32,
  atmoH: f32,
  invAtmoH: f32,
  H: f32,
  invH: f32,
  invRayH: f32,
  invMieH: f32,
  invOzLow: f32,
  invOzHigh: f32,
  tScale: vec2f,
  tBias: vec2f,
  msScale: vec2f,
  msBias: vec2f,
  originLen: f32,
  twoDotOriginDir: f32,
  hasSun: bool,
  solar: bool,
  dotOriginSun: f32,
  sunCos: f32,
  sunRayPhase: vec3f,
  sunMiePhase: vec3f,
  sunRad: vec3f,
  hasMoon: bool,
  dotOriginMoon: f32,
  moonCos: f32,
  moonRayPhase: vec3f,
  moonMiePhase: vec3f,
  moonRad: vec3f,
};

fn atm_buildRayCtx(ray:AtmosphereRay) -> AtmosphereRayCtx {
  let R=atmosphere.radii.x;
  let Rtop=atmosphere.radii.y;
  let atmoH=Rtop-R;
  let H=sqrt(atmoH*(Rtop+R));
  let tSize=vec2f(textureDimensions(transmittanceTexture));
  let msSize=vec2f(textureDimensions(multipleScatteringTexture));
  let hasSun=atmosphere.sunDirectionLux.w>0.0;
  let solar=atmosphere.sunColor.w>0.5;
  var dotOriginSun=0.0;
  var sunCos=0.0;
  var sunRayPhase=vec3f(0.0);
  var sunMiePhase=vec3f(0.0);
  var sunRad=vec3f(0.0);
  if (hasSun) {
    let light=atmosphere.sunDirectionLux.xyz;
    dotOriginSun=dot(ray.origin,light);
    sunCos=dot(ray.direction,light);
    sunRayPhase=atmosphere.rayleigh.rgb*atm_rayleighPhase(sunCos);
    sunMiePhase=atmosphere.mieScatter.rgb*atm_miePhase(sunCos);
    sunRad=atmosphere.sunColor.rgb*atmosphere.sunDirectionLux.w*(1.0+atmosphere.displayOptions.w);
  }
  let hasMoon=atmosphere.moonDirectionLux.w>0.0;
  var dotOriginMoon=0.0;
  var moonCos=0.0;
  var moonRayPhase=vec3f(0.0);
  var moonMiePhase=vec3f(0.0);
  var moonRad=vec3f(0.0);
  if (hasMoon) {
    let light=atmosphere.moonDirectionLux.xyz;
    dotOriginMoon=dot(ray.origin,light);
    moonCos=dot(ray.direction,light);
    moonRayPhase=atmosphere.rayleigh.rgb*atm_rayleighPhase(moonCos);
    moonMiePhase=atmosphere.mieScatter.rgb*atm_miePhase(moonCos);
    moonRad=atmosphere.moonColor.rgb*atmosphere.moonDirectionLux.w;
  }
  return AtmosphereRayCtx(
    R,Rtop,atmoH,1.0/atmoH,H,1.0/H,
    1.0/atmosphere.radii.z,1.0/atmosphere.radii.w,
    1.0/(atmosphere.ozone.y-atmosphere.ozone.x),1.0/(atmosphere.ozone.z-atmosphere.ozone.y),
    (tSize-vec2f(1.0))/tSize,vec2f(0.5)/tSize,
    (msSize-vec2f(1.0))/msSize,vec2f(0.5)/msSize,
    length(ray.origin),2.0*dot(ray.origin,ray.direction),
    hasSun,solar,dotOriginSun,sunCos,sunRayPhase,sunMiePhase,sunRad,
    hasMoon,dotOriginMoon,moonCos,moonRayPhase,moonMiePhase,moonRad
  );
}

fn atm_densityFast(height:f32,ctx:AtmosphereRayCtx) -> vec3f {
  if (height < -0.001 || height > ctx.atmoH) { return vec3f(0.0); }
  let h=max(height,0.0);
  let ozone=max(0.0,min((h-atmosphere.ozone.x)*ctx.invOzLow,(atmosphere.ozone.z-h)*ctx.invOzHigh));
  return vec3f(exp(-h*ctx.invRayH),exp(-h*ctx.invMieH),ozone);
}

fn atm_lightTFast(height:f32,dotPosLight:f32,ctx:AtmosphereRayCtx) -> vec3f {
  let rho=sqrt(max(0.0,height*(2.0*ctx.R+height)));
  if (dotPosLight < -rho) { return vec3f(0.0); }
  let r=ctx.R+height;
  let diff=ctx.Rtop-r;
  let d=max(0.0,sqrt(max(0.0,dotPosLight*dotPosLight+diff*(ctx.Rtop+r)))-dotPosLight);
  let uv=clamp(vec2f((d-diff)/max(rho+ctx.H-diff,1.0e-6),rho*ctx.invH),vec2f(0.0),vec2f(1.0));
  return textureSampleLevel(transmittanceTexture,lutSampler,uv*ctx.tScale+ctx.tBias,0.0).rgb;
}

fn atm_loadMSFast(height:f32,mu:f32,ctx:AtmosphereRayCtx) -> vec3f {
  let uv=clamp(vec2f((1.0+sign(mu)*sqrt(abs(mu)))*0.5,sqrt(max(0.0,height*ctx.invAtmoH))),vec2f(0.0),vec2f(1.0));
  return textureSampleLevel(multipleScatteringTexture,lutSampler,uv*ctx.msScale+ctx.msBias,0.0).rgb;
}
/* ATM_PIXEL_RAY */
/* ATM_VIEW_DISTANCE */
fn atm_viewSourceFast(height:f32,t:f32,density:vec3f,ctx:AtmosphereRayCtx) -> vec3f {
  var source=vec3f(0.0);
  let sigmaS=atmosphere.rayleigh.rgb*density.x+atmosphere.mieScatter.rgb*density.y;
  let invR=1.0/(ctx.R+height);
  if (ctx.hasSun) {
    let dotPosLight=ctx.dotOriginSun+t*ctx.sunCos;
    let phase=ctx.sunRayPhase*density.x+ctx.sunMiePhase*density.y;
    var T=vec3f(1.0);
    var MS=vec3f(0.0);
    if (ctx.solar) {
      T=atm_lightTFast(height,dotPosLight,ctx);
      MS=atm_loadMSFast(height,dotPosLight*invR,ctx);
    }
    source+=(phase*T+sigmaS*MS)*ctx.sunRad;
  }
  if (ctx.hasMoon) {
    let dotPosLight=ctx.dotOriginMoon+t*ctx.moonCos;
    let phase=ctx.moonRayPhase*density.x+ctx.moonMiePhase*density.y;
    let T=atm_lightTFast(height,dotPosLight,ctx);
    let MS=atm_loadMSFast(height,dotPosLight*invR,ctx);
    source+=(phase*T+sigmaS*MS)*ctx.moonRad;
  }
  return source;
}

fn atm_nearTerminator(prevH:f32,endH:f32,prevT:f32,endT:f32,ctx:AtmosphereRayCtx) -> bool {
  let r0=ctx.R+prevH;
  let r1=ctx.R+endH;
  let h0=-sqrt(max(0.0,prevH*(2.0*ctx.R+prevH)))/r0;
  let h1=-sqrt(max(0.0,endH*(2.0*ctx.R+endH)))/r1;
  if (ctx.hasSun && ctx.solar) {
    let m0=(ctx.dotOriginSun+prevT*ctx.sunCos)/r0-h0;
    let m1=(ctx.dotOriginSun+endT*ctx.sunCos)/r1-h1;
    if (min(m0,m1)<0.025 && max(m0,m1)>-0.015) { return true; }
  }
  if (ctx.hasMoon) {
    let m0=(ctx.dotOriginMoon+prevT*ctx.moonCos)/r0-h0;
    let m1=(ctx.dotOriginMoon+endT*ctx.moonCos)/r1-h1;
    if (min(m0,m1)<0.025 && max(m0,m1)>-0.015) { return true; }
  }
  return false;
}

fn atm_integrateViewSegment(
  ray:AtmosphereRay,
  segment:AtmosphereSegment,
  ctx:AtmosphereRayCtx,
  absoluteDistance:f32,
  steps:u32
) -> vec4f {
  let distance=max(0.0,min(segment.end,absoluteDistance)-segment.entry);
  if (distance<=0.0) { return vec4f(0.0,0.0,0.0,1.0); }
  var T=vec3f(1.0); var L=vec3f(0.0);
  let maxCells=steps/ATM_VOLUME_STEPS;
  if (distance<=5.0) {
    for (var j=0u;j<4u;j++) {
      let node=ATM_GAUSS4[j];
      let ds=distance*node.y;
      let t=segment.entry+distance*node.x;
      let position=ray.origin+ray.direction*t;
      let height=ray.height+(t*(ctx.twoDotOriginDir+t))/(ctx.originLen+length(position));
      let density=atm_densityFast(height,ctx);
      let extinction=atm_extinction(density);
      let source=atm_viewSourceFast(height,t,density,ctx);
      L+=T*source*atm_sourceIntegral(extinction,ds);
      T*=exp(-extinction*ds);
    }
    return vec4f(L/65536.0,(T.x+T.y+T.z)/3.0);
  }
  var cells=maxCells;
  if (distance<=15.0) { cells=1u; }
  else if (distance<=60.0) { cells=min(2u,maxCells); }
  let piOverCells=ATM_PI/f32(cells);
  var a=0.0;
  for (var cell=0u;cell<cells;cell++) {
    let b=distance*(1.0-cos(piOverCells*f32(cell+1u)))*0.5;
    let span=b-a;
    for (var j=0u;j<ATM_VOLUME_STEPS;j++) {
      let node=atm_volumeIntegrationNode(j);
      let ds=span*node.y;
      let t=segment.entry+a+span*node.x;
      let position=ray.origin+ray.direction*t;
      let height=ray.height+(t*(ctx.twoDotOriginDir+t))/(ctx.originLen+length(position));
      let density=atm_densityFast(height,ctx);
      let extinction=atm_extinction(density);
      let source=atm_viewSourceFast(height,t,density,ctx);
      L+=T*source*atm_sourceIntegral(extinction,ds);
      T*=exp(-extinction*ds);
    }
    a=b;
  }
  return vec4f(L/65536.0,(T.x+T.y+T.z)/3.0);
}
fn atm_integrateViewDistance(ray:AtmosphereRay, absoluteDistance:f32, steps:u32) -> vec4f {
  let segment=atm_segment(ray);
  let distance=max(0.0,min(segment.end,absoluteDistance)-segment.entry);
  if (distance<=0.0) { return vec4f(0.0,0.0,0.0,1.0); }
  return atm_integrateViewSegment(ray,segment,atm_buildRayCtx(ray),absoluteDistance,steps);
}
fn atm_integrateView(ray:AtmosphereRay, fraction:f32, steps:u32) -> vec4f {
  let segment=atm_segment(ray);
  let endDist=segment.entry+(segment.end-segment.entry)*fraction;
  if (min(segment.end,endDist)<=segment.entry) { return vec4f(0.0,0.0,0.0,1.0); }
  return atm_integrateViewSegment(ray,segment,atm_buildRayCtx(ray),endDist,steps);
}

/* ATM_HORIZON_INFO */
/* ATM_HORIZON_MAPPING */
/* ATM_FINE_BOUNDS */
@compute @workgroup_size(8,8,1)
fn atmosphereComputeMain(@builtin(global_invocation_id) id:vec3u) {
  let size=textureDimensions(outputTexture);
  let packedSize=textureDimensions(physicalColumnOutput);
  let columnSize=vec2u(packedSize.x,packedSize.y/2u);
  let pixel=id.xy; if(any(pixel>=columnSize)) {return;}
  if(atmosphere.dispatch.w<.5 && atmosphere.displayOptions.z<.5 && atmosphere.observer.w>0.0){
    let h=atmosphere.observer.w;let R=atmosphere.radii.x;
    let t=f32(pixel.y)/f32(columnSize.y-1u);let incidence=t*t;
    let phi=2.0*ATM_PI*f32(pixel.x)/f32(columnSize.x);
    let horizontal=cos(phi)*atmosphere.localX.xyz+sin(phi)*atmosphere.localY.xyz;
    let c=h*(2.0*R+h);let b=sqrt(c+R*R*incidence*incidence);
    let d=(horizontal*(R*sqrt(1.0-incidence*incidence))-atmosphere.localUp.xyz*b)/(R+h);
    let ray=AtmosphereRay(atmosphere.observer.xyz,d,h);
    textureStore(physicalColumnOutput,vec2i(pixel+vec2u(0u,columnSize.y)),atm_integrateViewDistance(ray,c/(b+R*incidence),ATM_COLUMN_STEPS));
  }
  var uv=vec2f(pixel)/vec2f(columnSize-vec2u(1));
  if(atmosphere.aerialPerspective.y>.5) {uv.y=atm_horizonScreenY(uv.x,uv.y);}
  var ray=atm_pixelRay(uv);
  var segment=atm_segment(ray);
  var ctx=atm_buildRayCtx(ray);
  textureStore(physicalColumnOutput,vec2i(pixel),atm_integrateViewSegment(ray,segment,ctx,segment.end,ATM_COLUMN_STEPS));
  if(any(pixel>=size.xy)) {return;}
  if(any(columnSize!=size.xy)) {
    uv=vec2f(pixel)/vec2f(size.xy-vec2u(1));
    if(atmosphere.aerialPerspective.y>.5) {uv.y=atm_horizonScreenY(uv.x,uv.y);}
    ray=atm_pixelRay(uv);
    segment=atm_segment(ray);
    ctx=atm_buildRayCtx(ray);
  }
  var previous=segment.entry;
  var T=vec3f(1.0);var L=vec3f(0.0);
  let plane=(atmosphere.inverseViewRotation*vec4f(0.0,0.0,-1.0,0.0)).xyz/atmosphere.mapScale.xyz;
  let rangeScale=atmosphere.aerialPerspective.x/max(dot(plane,ray.direction),1.0e-6);
  let invMaxZ=1.0/f32(size.z-1u);
  let invStorageScale=1.0/max(atmosphere.aerialPerspective.w,1.0e-6);
  let entryPos=ray.origin+ray.direction*previous;
  var prevH=ray.height+(previous*(ctx.twoDotOriginDir+previous))/(ctx.originLen+length(entryPos));
  textureStore(outputTexture,vec3i(vec2i(pixel),0),vec4f(0.0,0.0,0.0,1.0));
  for(var z=1u;z<size.z;z++) {
    let uz=f32(z)*invMaxZ;
    let end=max(segment.entry,min(segment.end,rangeScale*uz*uz));
    let span=end-previous;
    if(span>0.0) {
      let endPos=ray.origin+ray.direction*end;
      let endH=ray.height+(end*(ctx.twoDotOriginDir+end))/(ctx.originLen+length(endPos));
      let midT=previous+0.5*span;
      let midPos=ray.origin+ray.direction*midT;
      let midH=ray.height+(midT*(ctx.twoDotOriginDir+midT))/(ctx.originLen+length(midPos));
      let dh=max(abs(endH-prevH),2.0*abs(midH-0.5*(prevH+endH)));
      let minH=min(prevH,min(midH,endH));
      let nearTerm=atm_nearTerminator(prevH,endH,previous,end,ctx);
      let allow1=(!nearTerm) && ((span<=1.2 && dh<=0.25) || (minH>10.0 && span<=4.0 && dh<=0.9));
      let allow2=(!nearTerm) && ((span<=16.0 && dh<=1.8) || (minH>10.0 && span<=48.0 && dh<=7.5));
      if(allow1) {
        let density=atm_densityFast(midH,ctx);
        let extinction=atm_extinction(density);
        let source=atm_viewSourceFast(midH,midT,density,ctx);
        L+=T*source*atm_sourceIntegral(extinction,span);
        T*=exp(-extinction*span);
      } else if(allow2) {
        for(var i=0u;i<2u;i++) {
          let node=ATM_GAUSS2[i];let ds=span*node.y;
          let t=previous+span*node.x;
          let pos=ray.origin+ray.direction*t;
          let height=ray.height+(t*(ctx.twoDotOriginDir+t))/(ctx.originLen+length(pos));
          let density=atm_densityFast(height,ctx);
          let extinction=atm_extinction(density);
          let source=atm_viewSourceFast(height,t,density,ctx);
          L+=T*source*atm_sourceIntegral(extinction,ds);
          T*=exp(-extinction*ds);
        }
      } else if(ATM_VOLUME_STEPS<=4u || (!nearTerm && span<=36.0 && dh<=4.0) || (nearTerm && span<=6.0 && dh<=1.5)) {
        for(var i=0u;i<4u;i++) {
          let node=ATM_GAUSS4[i];let ds=span*node.y;
          let t=previous+span*node.x;
          let pos=ray.origin+ray.direction*t;
          let height=ray.height+(t*(ctx.twoDotOriginDir+t))/(ctx.originLen+length(pos));
          let density=atm_densityFast(height,ctx);
          let extinction=atm_extinction(density);
          let source=atm_viewSourceFast(height,t,density,ctx);
          L+=T*source*atm_sourceIntegral(extinction,ds);
          T*=exp(-extinction*ds);
        }
      } else {
        for(var i=0u;i<8u;i++) {
          let node=ATM_GAUSS8[i];let ds=span*node.y;
          let t=previous+span*node.x;
          let pos=ray.origin+ray.direction*t;
          let height=ray.height+(t*(ctx.twoDotOriginDir+t))/(ctx.originLen+length(pos));
          let density=atm_densityFast(height,ctx);
          let extinction=atm_extinction(density);
          let source=atm_viewSourceFast(height,t,density,ctx);
          L+=T*source*atm_sourceIntegral(extinction,ds);
          T*=exp(-extinction*ds);
        }
      }
      prevH=endH;
    }
    previous=end;
    textureStore(outputTexture,vec3i(vec2i(pixel),i32(z)),vec4f(L*invStorageScale,(T.x+T.y+T.z)/3.0));
  }
}
