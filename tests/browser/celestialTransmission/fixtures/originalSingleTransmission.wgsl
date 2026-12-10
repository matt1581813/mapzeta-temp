// Original Cesium atmospheric disk transmission (Apache-2.0).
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
fn atm_height(origin: vec3f, originHeight: f32, delta: vec3f) -> f32 {
  return originHeight + (2.0 * dot(origin, delta) + dot(delta, delta)) / (length(origin) + length(origin + delta));
}
fn atm_sphere(origin: vec3f, direction: vec3f, height: f32, sphere: f32) -> vec2f {
  let b = dot(origin, direction);
  let difference = (atmosphere.radii.x - sphere) + height;
  let c = difference * (atmosphere.radii.x + sphere + height);
  let discriminant = b*b-c;
  if (discriminant < 0.0) { return vec2f(-1.0); }
  let root = sqrt(max(0.0, discriminant));
  return vec2f(-b-root, -b+root);
}
fn atm_segment(ray: AtmosphereRay) -> AtmosphereSegment {
  let shell = atm_sphere(ray.origin, ray.direction, ray.height, atmosphere.radii.y);
  if (shell.y <= 0.0 || ray.height < -0.001) { return AtmosphereSegment(0.0, 0.0, false); }
  let entry = max(shell.x, 0.0);
  var end = shell.y;
  var ground = false;
  let earth = atm_sphere(ray.origin, ray.direction, ray.height, atmosphere.radii.x);
  if (dot(ray.origin, ray.direction) < 0.0 && earth.x >= entry-0.0001 && earth.y >= 0.0) {
    end = max(entry, earth.x); ground = true;
  }
  return AtmosphereSegment(entry, max(entry,end), ground);
}
fn atm_density(height: f32) -> vec3f {
  if (height < -0.001 || height > atmosphere.radii.y-atmosphere.radii.x) { return vec3f(0.0); }
  let h = max(height,0.0);
  let ozone = max(0.0, min((h-atmosphere.ozone.x)/(atmosphere.ozone.y-atmosphere.ozone.x), (atmosphere.ozone.z-h)/(atmosphere.ozone.z-atmosphere.ozone.y)));
  return vec3f(exp(-h/atmosphere.radii.z), exp(-h/atmosphere.radii.w), ozone);
}
fn atm_extinction(density: vec3f) -> vec3f {
  return atmosphere.rayleigh.rgb*density.x + atmosphere.mieExtinction.rgb*density.y + atmosphere.absorption.rgb*density.z;
}
fn atm_sourceIntegral(extinction: vec3f, distance: f32) -> vec3f {
  let tau = extinction*distance;
  // Series avoids catastrophic cancellation and 0/0 at zero extinction.
  let series = distance*(vec3f(1.0)-tau*.5+tau*tau/6.0);
  let quotient = (vec3f(1.0)-exp(-tau))/max(extinction,vec3f(1.0e-30));
  return select(quotient, series, tau < vec3f(.001));
}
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
// Same physical camera-depth plane for generation and reconstruction. The
// covector uses inverse mapScale; applying the ray scale here is incorrect.
fn atm_viewDistance(ray:AtmosphereRay,viewDepth:f32)->f32 {
  let plane=(atmosphere.inverseViewRotation*vec4f(0.0,0.0,-1.0,0.0)).xyz/atmosphere.mapScale.xyz;
  return viewDepth/max(dot(plane,ray.direction),1.0e-6);
}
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

@group(2) @binding(0) var bodyColor:texture_2d<f32>;
@group(2) @binding(1) var transmittanceTexture:texture_2d<f32>;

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
@vertex fn displayVertexMain(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {let positions=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(positions[index],0,1);}
@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
  let source=textureLoad(bodyColor,vec2i(pixel.xy),0);
  let uv=(pixel.xy-atmosphere.viewport.xy)/atmosphere.viewport.zw;let ray=atm_pixelRay(uv);let segment=atm_segment(ray);
  var T=vec3f(1.0);
  if(segment.end>segment.entry) {
    let point=ray.origin+ray.direction*segment.entry;
    let height=atm_height(ray.origin,ray.height,ray.direction*segment.entry);
    T=atm_lightT(point,max(height,0.0),ray.direction);
  }
  return vec4f(source.rgb*T,source.a);
}
