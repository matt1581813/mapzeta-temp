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
  let invSteps = 1.0 / max(1.0, f32(steps));
  for (var i=0u; i<steps; i++) {
    let f0 = f32(i) * invSteps;
    let f1 = f32(i + 1u) * invSteps;
    let a = distance * f0 * f0;
    let b = distance * f1 * f1;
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
  twilightArchFactor: vec3f,
  twiMsTint: vec3f,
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
  var twilightArchFactor=vec3f(0.0);
  var twiMsTint=vec3f(1.0);
  if (hasSun) {
    let light=atmosphere.sunDirectionLux.xyz;
    dotOriginSun=dot(ray.origin,light);
    sunCos=dot(ray.direction,light);
    let elevation=dot(atmosphere.localUp.xyz,light);
    let rObs=R+atmosphere.observer.w;
    let horizon=-sqrt(max(0.0,atmosphere.observer.w*(2.0*R+atmosphere.observer.w)))/rObs;
    let viewAboveHorizon=dot(atmosphere.localUp.xyz,ray.direction)-horizon;
    let twiSoft=1.0-smoothstep(-0.045,0.012,elevation);
    let twiBelowOnly=1.0-smoothstep(-0.028,0.004,elevation);
    // Keep tangent-horizon spike suppression strictly to the sub-0.4 deg horizon sliver (~12 px) so
    // -1.8 deg civil twilight & +1 deg dawn retain a luminous warm horizon glow (brightest near horizon,
    // grading smoothly upward into deep blue-hour ozone cobalt — never muddy brown or pink!).
    let twiHorizonClean=mix(1.0,smoothstep(-0.0005,0.009,viewAboveHorizon),twiSoft);
    let twiMsHoriz=0.45+0.55*smoothstep(-0.002,0.008,viewAboveHorizon);
    let blueHourMs=mix(vec3f(0.84,0.68,0.50),vec3f(0.32,0.60,1.04),smoothstep(0.025,0.14,viewAboveHorizon));
    let antiShadowAz=smoothstep(-0.10,-0.86,clamp(sunCos,-1.0,1.0));
    let earthShadowW=smoothstep(-0.055,0.006,elevation)*(1.0-smoothstep(0.015,0.065,elevation))*antiShadowAz*smoothstep(-0.003,0.005,viewAboveHorizon)*(1.0-smoothstep(0.022,0.078,viewAboveHorizon));
    let baseTwiMs=mix(vec3f(1.0),blueHourMs*twiMsHoriz,twiBelowOnly)*mix(1.0,twiMsHoriz,twiSoft*(1.0-twiBelowOnly));
    twiMsTint=mix(baseTwiMs,baseTwiMs*vec3f(0.56,0.78,1.24),earthShadowW);
    let grazeBand=smoothstep(-0.015,0.008,elevation)*(1.0-smoothstep(0.035,0.12,elevation));
    let grazeZenCalm=mix(1.0,1.0-0.48*smoothstep(0.045,0.20,viewAboveHorizon),grazeBand);
    let chappuisBlueClean=mix(vec3f(1.0),vec3f(0.46,0.90,1.10),twiBelowOnly*smoothstep(0.020,0.14,viewAboveHorizon));
    sunRayPhase=atmosphere.rayleigh.rgb*chappuisBlueClean*atm_rayleighPhase(sunCos)*mix(1.0,twiHorizonClean,0.72);
    let rawMieP=atm_miePhase(sunCos);
    let effMieP=rawMieP/(1.0+grazeBand*0.36*rawMieP);
    sunMiePhase=atmosphere.mieScatter.rgb*effMieP*twiHorizonClean*grazeZenCalm;
    sunRad=atmosphere.sunColor.rgb*atmosphere.sunDirectionLux.w*(1.0+atmosphere.displayOptions.w);
    if (solar && (atmosphere.solarGlow.x>0.0 || atmosphere.solarGlow.w>0.0)) {
      let cosine=clamp(sunCos,-1.0,1.0);
      let lowSun=smoothstep(-0.11,-0.015,elevation)*(1.0-smoothstep(0.08,0.24,elevation));
      let radiusScale=mix(0.48,1.0,smoothstep(0.01,0.11,elevation));
      let radius=0.004675*mix(7.0,72.0,atmosphere.solarGlow.y/6.0)*radiusScale;
      let exponent=mix(2.8,1.1,atmosphere.solarGlow.z/3.0);
      let glareArg=acos(cosine)/max(radius,1.0e-6);
      let glare=exp(-select(0.0,pow(max(1.0e-6,glareArg),exponent),glareArg>0.0));
      // Physical Mie aerosol scale-height (`1.2 km`) altitude trim: observers above the boundary layer
      // (`04_cloud_top` at `2.4 km`) sit above 86% of Mie haze and never see a 900 px wide R=255 glare fireball!
      let altGlareTrim=exp(-max(0.0,atmosphere.observer.w-0.45)*0.88);
      let highTrim=mix(1.0,0.18,smoothstep(0.42,0.9,elevation))*altGlareTrim;
      let glareTint=mix(vec3f(0.84,0.80,0.58),vec3f(1.0,0.96,0.9),smoothstep(0.02,0.34,elevation));
      let sunAboveHorizon=elevation-horizon;
      let glareZenCalm=mix(1.0,1.0-0.78*smoothstep(0.035,0.16,viewAboveHorizon),lowSun);
      let lowGlareCalm=mix(0.44,1.0,smoothstep(0.02,0.16,elevation));
      let grazeGlareCalm=mix(1.0,0.22,grazeBand)*lowGlareCalm;
      let glarePhase=mix(3.8,2.6,lowSun)*atmosphere.solarGlow.x*glare*highTrim*glareZenCalm*grazeGlareCalm*twiHorizonClean;
      let offset=viewAboveHorizon-clamp(sunAboveHorizon*0.35,-0.010,0.018);
      let coreOffset=offset/mix(0.024,0.058,twiSoft);
      let wideOffset=offset/mix(0.048,0.125,twiSoft);
      let core=exp(-coreOffset*coreOffset);
      let wide=exp(-wideOffset*wideOffset);
      let horizLo=mix(-0.015,0.0005,twiBelowOnly);
      let horizonMask=max(core*mix(1.0,0.32,twiSoft),wide*mix(0.48,0.82,twiSoft))*smoothstep(horizLo,0.012,viewAboveHorizon)*(1.0-smoothstep(mix(0.052,0.11,twiSoft),mix(0.13,0.25,twiSoft),viewAboveHorizon));
      let forward=smoothstep(0.945,0.988,cosine)*0.55+smoothstep(0.984,0.996,cosine)*0.45;
      let edgeLowSun=smoothstep(-0.075,-0.005,elevation)*(1.0-smoothstep(0.08,0.24,elevation));
      let grazeEdgeCalm=mix(1.0,0.18,grazeBand);
      let edgePhase=4.2*atmosphere.solarGlow.w*edgeLowSun*horizonMask*forward*mix(1.0,0.38,twiSoft)*grazeEdgeCalm*twiHorizonClean;
      let edgeTintRaw=mix(vec3f(0.98,0.82,0.48),vec3f(0.96,0.86,0.56),core*0.45);
      let edgeTint=mix(edgeTintRaw,vec3f(1.08,0.88,0.52),twiSoft*0.78);
      solarGlowFactor=atmosphere.mieScatter.rgb*atmosphere.sunColor.rgb*atmosphere.sunDirectionLux.w*(glareTint*glarePhase+edgeTint*edgePhase);
    }
    if (solar) {
      // Decouple physical stratospheric twilight arch & Belt of Venus from solarGlow toggle;
      // natural restrained Blue Hour cobalt (no neon oversaturation) grading into warm horizon dusk.
      let cosine=clamp(sunCos,-1.0,1.0);
      let twiArchElev=smoothstep(-0.095,-0.016,elevation)*(1.0-smoothstep(0.004,0.052,elevation));
      let twiArchD=(viewAboveHorizon-0.018)/0.095;
      let twiArchVert=exp(-(twiArchD*twiArchD))*smoothstep(-0.002,0.008,viewAboveHorizon);
      let twiAzRaw=max(1.0e-5,cosine*0.5+0.5);
      let twiArchAz=pow(twiAzRaw,2.4)*0.78+0.22*smoothstep(-0.40,0.85,cosine);
      let twiLowTint=vec3f(1.18,0.82,0.48);
      let twiMidTint=vec3f(0.42,0.68,0.98);
      let twiHiTint=vec3f(0.26,0.52,0.98);
      let twiArchTint=mix(mix(twiLowTint,twiMidTint,smoothstep(0.024,0.095,viewAboveHorizon)),twiHiTint,smoothstep(0.095,0.22,viewAboveHorizon));
      let twiDomeBlue=twiHiTint*(0.88*twiArchElev*smoothstep(0.050,0.20,viewAboveHorizon));
      let twiArch=twiArchTint*(1.45*twiArchElev*twiArchVert*twiArchAz)+twiDomeBlue;
      let venusLowSun=smoothstep(-0.065,0.012,elevation)*(1.0-smoothstep(0.09,0.22,elevation));
      let antiAz=smoothstep(-0.15,-0.88,cosine);
      let venusD=(viewAboveHorizon-0.088)/0.078;
      let venusBand=exp(-(venusD*venusD))*smoothstep(0.014,0.055,viewAboveHorizon);
      let venusArch=vec3f(1.06,0.74,0.86)*(1.45*venusLowSun*antiAz*venusBand);
      let shadowBand=smoothstep(-0.002,0.008,viewAboveHorizon)*(1.0-smoothstep(0.022,0.072,viewAboveHorizon));
      let earthShadowArch=vec3f(0.28,0.52,0.96)*(0.92*venusLowSun*antiAz*shadowBand);
      twilightArchFactor=atmosphere.rayleigh.rgb*atmosphere.sunColor.rgb*atmosphere.sunDirectionLux.w*(twiArch+venusArch+earthShadowArch);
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
    // Deepen scotopic/mesopic nocturnal Rayleigh hue so moonlit clear-sky holes read as deep indigo night sky.
    let nightOnly=select(1.0,1.0-smoothstep(-0.14,-0.04,dot(atmosphere.localUp.xyz,atmosphere.sunDirectionLux.xyz)),hasSun);
    let moonSkyTint=mix(vec3f(1.0),vec3f(0.42,0.54,0.86),nightOnly);
    moonRayPhase=atmosphere.rayleigh.rgb*moonSkyTint*atm_rayleighPhase(moonCos);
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
    hasSun,solar,dotOriginSun,sunCos,sunRayPhase,sunMiePhase,sunRad,solarGlowFactor,twilightArchFactor,twiMsTint,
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
    let stratTwi=MS+vec3f(0.012*exp(-max(0.0,height)*0.10));
    source+=(phase*T+sigmaS*(MS*ctx.twiMsTint))*ctx.sunRad+ctx.solarGlowFactor*(density.y*T)+ctx.twilightArchFactor*(density.x*stratTwi);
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
fn atm_integrateViewSegment(ray:AtmosphereRay, segment:AtmosphereSegment, absoluteDistance:f32, steps:u32) -> vec4f {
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
fn atm_integrateViewDistance(ray:AtmosphereRay, absoluteDistance:f32, steps:u32) -> vec4f {
  return atm_integrateViewSegment(ray,atm_segment(ray),absoluteDistance,steps);
}
fn atm_integrateView(ray:AtmosphereRay, fraction:f32, steps:u32) -> vec4f {
  let segment=atm_segment(ray);
  return atm_integrateViewSegment(ray,segment,segment.entry+(segment.end-segment.entry)*fraction,steps);
}
@compute @workgroup_size(8,8,1)
fn atmosphereComputeMain(@builtin(global_invocation_id) id:vec3u) {
  let size=textureDimensions(outputTexture);if(any(id.xy>=size)) {return;}
  let uv=vec2f(id.xy)/vec2f(size-vec2u(1));
  var ray=atm_skyRay(uv);
  let customScreen=atmosphere.displayOptions.z>.5;
  if(customScreen) {ray=atm_pixelRay(uv);}
  let steps=u32(atmosphere.dispatch.z);
  let res=atm_integrateView(ray,1.0,steps);
  textureStore(outputTexture,vec2i(id.xy),res);
}
