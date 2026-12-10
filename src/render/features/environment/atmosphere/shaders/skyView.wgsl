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

fn atm_loadT(uv: vec2f) -> vec3f {
  let size = vec2i(textureDimensions(transmittanceTexture));
  let xy = clamp(uv,vec2f(0.0),vec2f(1.0))*vec2f(size-vec2i(1));
  let a=vec2i(floor(xy)); let b=min(a+vec2i(1),size-vec2i(1)); let f=fract(xy);
  return mix(mix(textureLoad(transmittanceTexture,a,0).rgb,textureLoad(transmittanceTexture,vec2i(b.x,a.y),0).rgb,f.x),mix(textureLoad(transmittanceTexture,vec2i(a.x,b.y),0).rgb,textureLoad(transmittanceTexture,b,0).rgb,f.x),f.y);
}
fn atm_lightT(position: vec3f, height: f32, direction: vec3f) -> vec3f {
  let r = atmosphere.radii.x+height;
  let mu = dot(position,direction)/r;
  let horizon = -sqrt(max(0.0,height*(2.0*atmosphere.radii.x+height)))/r;
  if (mu < horizon) { return vec3f(0.0); }
  return atm_loadT(atm_transmittanceUv(height,mu));
}

fn atm_loadMS(height:f32, mu:f32) -> vec3f {
  let size=vec2i(textureDimensions(multipleScatteringTexture));
  // This is the inverse of MS generation, not a clamp of the camera position.
  let uv=clamp(vec2f((1.0+sign(mu)*sqrt(abs(mu)))*.5,sqrt(max(0.0,height/(atmosphere.radii.y-atmosphere.radii.x)))),vec2f(0.0),vec2f(1.0));
  let xy=uv*vec2f(size-vec2i(1)); let a=vec2i(floor(xy)); let b=min(a+vec2i(1),size-vec2i(1)); let f=fract(xy);
  return mix(mix(textureLoad(multipleScatteringTexture,a,0).rgb,textureLoad(multipleScatteringTexture,vec2i(b.x,a.y),0).rgb,f.x),mix(textureLoad(multipleScatteringTexture,vec2i(a.x,b.y),0).rgb,textureLoad(multipleScatteringTexture,b,0).rgb,f.x),f.y);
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
fn atm_viewSource(position:vec3f,height:f32,viewDirection:vec3f,density:vec3f) -> vec3f {
  var source=vec3f(0.0);
  let sigmaS=atmosphere.rayleigh.rgb*density.x+atmosphere.mieScatter.rgb*density.y;
  if (atmosphere.sunDirectionLux.w>0.0) {
    let light=atmosphere.sunDirectionLux.xyz;
    let phase=atmosphere.rayleigh.rgb*density.x*atm_rayleighPhase(dot(viewDirection,light))+atmosphere.mieScatter.rgb*density.y*atm_miePhase(dot(viewDirection,light));
    let solar=atmosphere.sunColor.w>.5;
    let T=select(vec3f(1.0),atm_lightT(position,height,light),solar);
    let MS=select(vec3f(0.0),atm_loadMS(height,dot(position,light)/(atmosphere.radii.x+height)),solar);
    source+=(phase*T+sigmaS*MS)*atmosphere.sunColor.rgb*atmosphere.sunDirectionLux.w*(1.+atmosphere.displayOptions.w);
  }
  if (atmosphere.moonDirectionLux.w>0.0) {
    let light=atmosphere.moonDirectionLux.xyz;
    let phase=atmosphere.rayleigh.rgb*density.x*atm_rayleighPhase(dot(viewDirection,light))+atmosphere.mieScatter.rgb*density.y*atm_miePhase(dot(viewDirection,light));
    let MS=atm_loadMS(height,dot(position,light)/(atmosphere.radii.x+height));
    source+=(phase*atm_lightT(position,height,light)+sigmaS*MS)*atmosphere.moonColor.rgb*atmosphere.moonDirectionLux.w;
  }
  return source;
}

fn atm_solarGlowSource(position:vec3f,height:f32,viewDirection:vec3f,density:vec3f) -> vec3f {
  if (atmosphere.sunColor.w<.5 || atmosphere.sunDirectionLux.w<=0.0 ||
      (atmosphere.solarGlow.x<=0.0 && atmosphere.solarGlow.w<=0.0) || density.y<=0.0) {
    return vec3f(0.0);
  }
  let light=atmosphere.sunDirectionLux.xyz;
  let cosine=clamp(dot(viewDirection,light),-1.0,1.0);
  let elevation=dot(atmosphere.localUp.xyz,light);
  let radius=.004675*mix(7.0,72.0,atmosphere.solarGlow.y/6.0);
  let exponent=mix(2.8,1.1,atmosphere.solarGlow.z/3.0);
  let glare=exp(-pow(acos(cosine)/radius,exponent));
  let lowSun=smoothstep(-.11,-.015,elevation)*(1.0-smoothstep(.08,.24,elevation));
  let highTrim=mix(1.0,.18,smoothstep(.42,.9,elevation));
  let glareTint=mix(vec3f(1.0,.64,.28),vec3f(1.0,.96,.9),smoothstep(.02,.34,elevation));
  let glarePhase=8.0*atmosphere.solarGlow.x*glare*mix(1.0,1.55,lowSun)*highTrim;

  // Attach the enhancement to the actual camera-height tangent, not a flat
  // sea-level horizon. This avoids a floating band at orbit/near-ground views.
  let r=atmosphere.radii.x+atmosphere.observer.w;
  let horizon=-sqrt(max(0.0,atmosphere.observer.w*(2.0*atmosphere.radii.x+atmosphere.observer.w)))/r;
  let sunAboveHorizon=elevation-horizon;
  let viewAboveHorizon=dot(atmosphere.localUp.xyz,viewDirection)-horizon;
  let offset=viewAboveHorizon-clamp(sunAboveHorizon*.35,-.018,.018);
  // WGSL pow has an undefined negative-base domain even for exponent 2.
  // Explicit multiplication keeps both sides of the tangent finite.
  let coreOffset=offset/.028;
  let wideOffset=offset/.062;
  let core=exp(-coreOffset*coreOffset);
  let wide=exp(-wideOffset*wideOffset);
  let horizonMask=max(core,wide*.62)*smoothstep(-.065,.01,viewAboveHorizon)*(1.0-smoothstep(.095,.19,viewAboveHorizon));
  // SkyView resolves the broad band. The sub-degree lobe is evaluated by
  // the compositor from the full-resolution view ray.
  let forward=smoothstep(.972,.989,cosine)*.55+smoothstep(.987,.996,cosine)*.45;
  let edgeLowSun=smoothstep(-.075,-.005,elevation)*(1.0-smoothstep(.08,.24,elevation));
  let edgePhase=24.0*atmosphere.solarGlow.w*edgeLowSun*horizonMask*forward;
  let edgeTint=mix(vec3f(1.65,.29,.045),vec3f(1.18,.62,.17),core*.35);

  // The same physical lightT/earth shadow and local Mie density as the base
  // solver protect vacuum, zero lux and night-side samples. No disk is drawn.
  return atmosphere.mieScatter.rgb*density.y*atm_lightT(position,height,light)*
    atmosphere.sunColor.rgb*atmosphere.sunDirectionLux.w*(glareTint*glarePhase+edgeTint*edgePhase);
}
// Styled Sky retains its spherical mapping and source budget. Physical ground
// transport is produced separately on the AP screen grid, without this glow.
fn atm_integrateViewDistance(ray:AtmosphereRay, absoluteDistance:f32, steps:u32) -> vec4f {
  let segment=atm_segment(ray);
  // Empty vacuum before entry and points behind the first ground hit add no
  // optical path. In particular, never sample or integrate underground.
  let distance=max(0.0,min(segment.end,absoluteDistance)-segment.entry);
  if (distance<=0.0) { return vec4f(0.0,0.0,0.0,1.0); }
  var T=vec3f(1.0); var L=vec3f(0.0);
  let cells=steps/ATM_VOLUME_STEPS;
  for (var i=0u;i<steps;i++) {
    let cell=i/ATM_VOLUME_STEPS;let node=atm_volumeIntegrationNode(i%ATM_VOLUME_STEPS);
    let a=distance*(1.0-cos(ATM_PI*f32(cell)/f32(cells)))*.5;
    let b=distance*(1.0-cos(ATM_PI*f32(cell+1u)/f32(cells)))*.5;
    let ds=(b-a)*node.y;let t=segment.entry+a+(b-a)*node.x;
    let position=ray.origin+ray.direction*t;
    let height=atm_height(ray.origin,ray.height,ray.direction*t);
    let density=atm_density(height); let extinction=atm_extinction(density);
    let physicalSource=atm_viewSource(position,height,ray.direction,density);
    let source=physicalSource+atm_solarGlowSource(position,height,ray.direction,density);
    let integral=atm_sourceIntegral(extinction,ds);
    L+=T*source*integral;
    T*=exp(-extinction*ds);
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
