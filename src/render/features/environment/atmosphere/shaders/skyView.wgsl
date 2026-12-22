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
@group(2) @binding(2) var outputTexture:texture_storage_2d<rgba32float,write>;
@group(0) @binding(0) var lutSampler:sampler;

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
  solarGlowFactor: vec3f,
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
  var solarGlowFactor=vec3f(0.0);
  if (hasSun) {
    let light=atmosphere.sunDirectionLux.xyz;
    dotOriginSun=dot(ray.origin,light);
    sunCos=dot(ray.direction,light);
    sunRayPhase=atmosphere.rayleigh.rgb*atm_rayleighPhase(sunCos);
    sunMiePhase=atmosphere.mieScatter.rgb*atm_miePhase(sunCos);
    sunRad=atmosphere.sunColor.rgb*atmosphere.sunDirectionLux.w*(1.0+atmosphere.displayOptions.w);
    if (solar && (atmosphere.solarGlow.x>0.0 || atmosphere.solarGlow.w>0.0)) {
      let cosine=clamp(sunCos,-1.0,1.0);
      let elevation=dot(atmosphere.localUp.xyz,light);
      let radius=0.004675*mix(7.0,72.0,atmosphere.solarGlow.y/6.0);
      let exponent=mix(2.8,1.1,atmosphere.solarGlow.z/3.0);
      let glare=exp(-pow(acos(cosine)/radius,exponent));
      let lowSun=smoothstep(-0.11,-0.015,elevation)*(1.0-smoothstep(0.08,0.24,elevation));
      let highTrim=mix(1.0,0.18,smoothstep(0.42,0.9,elevation));
      let glareTint=mix(vec3f(1.0,0.64,0.28),vec3f(1.0,0.96,0.9),smoothstep(0.02,0.34,elevation));
      let glarePhase=8.0*atmosphere.solarGlow.x*glare*mix(1.0,1.55,lowSun)*highTrim;
      let rObs=R+atmosphere.observer.w;
      let horizon=-sqrt(max(0.0,atmosphere.observer.w*(2.0*R+atmosphere.observer.w)))/rObs;
      let sunAboveHorizon=elevation-horizon;
      let viewAboveHorizon=dot(atmosphere.localUp.xyz,ray.direction)-horizon;
      let offset=viewAboveHorizon-clamp(sunAboveHorizon*0.35,-0.018,0.018);
      let coreOffset=offset/0.028;
      let wideOffset=offset/0.062;
      let core=exp(-coreOffset*coreOffset);
      let wide=exp(-wideOffset*wideOffset);
      let horizonMask=max(core,wide*0.62)*smoothstep(-0.065,0.01,viewAboveHorizon)*(1.0-smoothstep(0.095,0.19,viewAboveHorizon));
      let forward=smoothstep(0.972,0.989,cosine)*0.55+smoothstep(0.987,0.996,cosine)*0.45;
      let edgeLowSun=smoothstep(-0.075,-0.005,elevation)*(1.0-smoothstep(0.08,0.24,elevation));
      let edgePhase=24.0*atmosphere.solarGlow.w*edgeLowSun*horizonMask*forward;
      let edgeTint=mix(vec3f(1.65,0.29,0.045),vec3f(1.18,0.62,0.17),core*0.35);
      solarGlowFactor=atmosphere.mieScatter.rgb*atmosphere.sunColor.rgb*atmosphere.sunDirectionLux.w*(glareTint*glarePhase+edgeTint*edgePhase);
    }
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
    hasSun,solar,dotOriginSun,sunCos,sunRayPhase,sunMiePhase,sunRad,solarGlowFactor,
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
fn atm_skyRay(uv:vec2f) -> AtmosphereRay {
  let r=atmosphere.radii.x+atmosphere.observer.w;
  let horizon=-sqrt(max(0.0,atmosphere.observer.w*(2.0*atmosphere.radii.x+atmosphere.observer.w)))/r;
  let signedY=2.0*uv.y-1.0;
  let mu=select(horizon-(1.0+horizon)*signedY*signedY,horizon+(1.0-horizon)*signedY*signedY,signedY>=0.0);
  let phi=2.0*ATM_PI*uv.x;
  let horizontal=sqrt(max(0.0,1.0-mu*mu));
  let direction=atmosphere.localUp.xyz*mu+(atmosphere.localX.xyz*cos(phi)+atmosphere.localY.xyz*sin(phi))*horizontal;
  return AtmosphereRay(atmosphere.observer.xyz,direction,atmosphere.observer.w);
}

fn atm_skyViewSource(height:f32,t:f32,density:vec3f,ctx:AtmosphereRayCtx) -> vec3f {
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
    source+=(phase*T+sigmaS*MS)*ctx.sunRad+ctx.solarGlowFactor*(density.y*T);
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

// Styled Sky retains its spherical mapping and source budget. Physical ground
// transport is produced separately on the AP screen grid, without this glow.
fn atm_integrateViewDistance(ray:AtmosphereRay, absoluteDistance:f32, steps:u32) -> vec4f {
  let segment=atm_segment(ray);
  let distance=max(0.0,min(segment.end,absoluteDistance)-segment.entry);
  if (distance<=0.0) { return vec4f(0.0,0.0,0.0,1.0); }
  let ctx=atm_buildRayCtx(ray);
  var T=vec3f(1.0); var L=vec3f(0.0);
  let cells=steps/ATM_VOLUME_STEPS;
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
      let source=atm_skyViewSource(height,t,density,ctx);
      L+=T*source*atm_sourceIntegral(extinction,ds);
      T*=exp(-extinction*ds);
    }
    a=b;
  }
  let transmission=(T.x+T.y+T.z)/3.0;
  return vec4f(L/65536.0,transmission);
}
fn atm_integrateView(ray:AtmosphereRay, fraction:f32, steps:u32) -> vec4f {
  let segment=atm_segment(ray);
  return atm_integrateViewDistance(ray,segment.entry+(segment.end-segment.entry)*fraction,steps);
}
@compute @workgroup_size(8,8,1)
fn atmosphereComputeMain(@builtin(global_invocation_id) id:vec3u) {
  let size=textureDimensions(outputTexture);if(any(id.xy>=size)) {return;}
  let uv=vec2f(id.xy)/vec2f(size-vec2u(1));
  var ray=atm_skyRay(uv);
  if(atmosphere.displayOptions.z>.5) {ray=atm_pixelRay(uv);}
  textureStore(outputTexture,vec2i(id.xy),atm_integrateView(ray,1.0,u32(atmosphere.dispatch.z)));
}
