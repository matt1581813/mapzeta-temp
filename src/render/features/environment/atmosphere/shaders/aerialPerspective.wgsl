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
override ATM_COLUMN_STEPS:u32=24u;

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

fn atm_integrateViewDistance(ray:AtmosphereRay, absoluteDistance:f32, steps:u32) -> vec4f {
  let segment=atm_segment(ray);
  // Empty vacuum before entry and points behind the first ground hit add no
  // optical path. In particular, never sample or integrate underground.
  let distance=max(0.0,min(segment.end,absoluteDistance)-segment.entry);
  if (distance<=0.0) { return vec4f(0.0,0.0,0.0,1.0); }
  var T=vec3f(1.0); var L=vec3f(0.0);
  // The full ground column can cross the entire atmosphere inside one AP depth
  // cell. Retain the full-column cosine cells/Gauss budget instead of borrowing
  // that cell's less accurate finite-depth endpoint.
  let cells=steps/ATM_VOLUME_STEPS;
  for (var i=0u;i<steps;i++) {
    let cell=i/ATM_VOLUME_STEPS;let node=atm_volumeIntegrationNode(i%ATM_VOLUME_STEPS);
    let a=distance*(1.0-cos(ATM_PI*f32(cell)/f32(cells)))*.5;
    let b=distance*(1.0-cos(ATM_PI*f32(cell+1u)/f32(cells)))*.5;
    let ds=(b-a)*node.y;let t=segment.entry+a+(b-a)*node.x;
    let position=ray.origin+ray.direction*t;
    let height=atm_height(ray.origin,ray.height,ray.direction*t);
    let density=atm_density(height); let extinction=atm_extinction(density);
    let source=atm_viewSource(position,height,ray.direction,density);
    L+=T*source*atm_sourceIntegral(extinction,ds);
    T*=exp(-extinction*ds);
  }
  return vec4f(L/65536.0,(T.x+T.y+T.z)/3.0);
}
fn atm_integrateView(ray:AtmosphereRay, fraction:f32, steps:u32) -> vec4f {
  let segment=atm_segment(ray);
  return atm_integrateViewDistance(ray,segment.entry+(segment.end-segment.entry)*fraction,steps);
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
  if(atmosphere.displayOptions.z<.5 && atmosphere.observer.w>0.0){
    // A screen cell at the limb straddles two different paths: through the far atmosphere and to the ground.
    // Here every node ends on the surface, including the exact tangent (incidence cosine zero).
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
  // Ground transport uses this exact screen ray, never Sky's collapsed nadir
  // pole. The AP destination/proof owns both writes in the existing dispatch.
  textureStore(physicalColumnOutput,vec2i(pixel),atm_integrateView(ray,1.0,ATM_COLUMN_STEPS));
  // Both outputs share a dispatch/proof. Low/high keep the previous larger
  // full-column XY budget; only AP invocations continue into the depth volume.
  if(any(pixel>=size.xy)) {return;}
  if(any(columnSize!=size.xy)) {
    uv=vec2f(pixel)/vec2f(size.xy-vec2u(1));
    if(atmosphere.aerialPerspective.y>.5) {uv.y=atm_horizonScreenY(uv.x,uv.y);}
    ray=atm_pixelRay(uv);
  }
  let segment=atm_segment(ray);var previous=segment.entry;
  var T=vec3f(1.0);var L=vec3f(0.0);let steps=ATM_VOLUME_STEPS;
  textureStore(outputTexture,vec3i(vec2i(pixel),0),vec4f(0.0,0.0,0.0,1.0));
  for(var z=1u;z<size.z;z++) {
    let fraction=pow(f32(z)/f32(size.z-1u),2.0);
    let end=max(segment.entry,min(segment.end,atm_viewDistance(ray,atmosphere.aerialPerspective.x*fraction)));
    let length=end-previous;
    // Vacuum and already-ground-clipped cells copy L/T, with no source lookup.
    if(length>0.0) {
      for(var i=0u;i<steps;i++) {
        let node=atm_volumeIntegrationNode(i);let ds=length*node.y;
        let delta=ray.direction*(previous+length*node.x);let position=ray.origin+delta;
        let height=atm_height(ray.origin,ray.height,delta);let density=atm_density(height);
        let extinction=atm_extinction(density);let source=atm_viewSource(position,height,ray.direction,density);
        L+=T*source*atm_sourceIntegral(extinction,ds);T*=exp(-extinction*ds);
      }
    }
    previous=end;
    textureStore(outputTexture,vec3i(vec2i(pixel),i32(z)),vec4f(L/max(atmosphere.aerialPerspective.w,1.0e-6),(T.x+T.y+T.z)/3.0));
  }
}
