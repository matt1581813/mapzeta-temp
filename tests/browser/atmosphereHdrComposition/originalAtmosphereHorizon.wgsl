// Original common-HDR vertex-buffer reference with MapZeta depth helper naming (Apache-2.0).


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


struct CesiumSceneDepthPosition {
  positionEC: vec3<f32>,
  valid: bool,
};

// Pixel coordinates and viewport are physical, top-left-origin values.
// covered is mandatory: orthographic far=0 cannot itself identify background.
// Perspective background has homogeneous w=0 and never becomes a finite point.
fn MZ_reconstructSceneDepth(
  pixel: vec2<f32>,
  rawDepth: f32,
  viewport: vec4<f32>,
  inverseProjection: mat4x4<f32>,
  covered: bool,
) -> CesiumSceneDepthPosition {
  if (!covered || rawDepth < 0.0 || rawDepth > 1.0 ||
      viewport.z <= 0.0 || viewport.w <= 0.0) {
    return CesiumSceneDepthPosition(vec3<f32>(0.0), false);
  }
  let uv = (pixel - viewport.xy) / viewport.zw;
  let clip = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, rawDepth, 1.0);
  let homogeneous = inverseProjection * clip;
  if (homogeneous.w == 0.0) {
    return CesiumSceneDepthPosition(vec3<f32>(0.0), false);
  }
  return CesiumSceneDepthPosition(homogeneous.xyz / homogeneous.w, true);
}

@group(2) @binding(0) var sceneColor:texture_2d<f32>;
@group(2) @binding(1) var sunColor:texture_2d<f32>;
@group(2) @binding(2) var moonColor:texture_2d<f32>;
@group(2) @binding(3) var skyTexture:texture_2d<f32>;
@group(2) @binding(4) var aerialTexture:texture_3d<f32>;
@group(2) @binding(5) var sceneDepth:texture_depth_2d;
@group(2) @binding(6) var aerialSampler:sampler;
@group(2) @binding(7) var horizonTexture:texture_3d<f32>;
@vertex fn displayVertexMain(@location(0) position:vec2f)->@builtin(position) vec4f {return vec4f(position,0.0,1.0);}
fn atm_skyUv(ray:AtmosphereRay,uv:vec2f)->vec2f {
  if(atmosphere.displayOptions.z>.5) {return uv;}
  let r=atmosphere.radii.x+atmosphere.observer.w;
  let horizon=-sqrt(max(0.0,atmosphere.observer.w*(2.0*atmosphere.radii.x+atmosphere.observer.w)))/r;
  let mu=dot(ray.direction,atmosphere.localUp.xyz);
  var phi=atan2(dot(ray.direction,atmosphere.localY.xyz),dot(ray.direction,atmosphere.localX.xyz))/(2.0*ATM_PI);
  if(phi<0.0) {phi+=1.0;}
  let v=select(.5-.5*sqrt(clamp((horizon-mu)/max(1.0+horizon,1.0e-6),0.0,1.0)),.5+.5*sqrt(clamp((mu-horizon)/max(1.0-horizon,1.0e-6),0.0,1.0)),mu>=horizon);
  return vec2f(phi,v);
}
fn atm_skySample(uv:vec2f)->vec4f {
  let size=vec2i(textureDimensions(skyTexture));let xy=clamp(uv,vec2f(0.0),vec2f(1.0))*vec2f(size-vec2i(1));
  let a=vec2i(floor(xy));let b=min(a+vec2i(1),size-vec2i(1));let f=fract(xy);
  return mix(mix(textureLoad(skyTexture,a,0),textureLoad(skyTexture,vec2i(b.x,a.y),0),f.x),mix(textureLoad(skyTexture,vec2i(a.x,b.y),0),textureLoad(skyTexture,b,0),f.x),f.y);
}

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
fn atm_horizonScreenYFromInfo(info:vec2f,v:f32)->f32 {
  let s=2.0*v-1.0;
  let y=select(info.x*(1.0-s*s),info.x+(1.0-info.x)*s*s,s>=0.0);
  return mix(v,y,info.y);
}
fn atm_horizonLutYFromInfo(info:vec2f,y:f32)->f32 {
  let d=y-info.x;
  let v=select(.5-.5*sqrt(clamp(-d/info.x,0.0,1.0)),.5+.5*sqrt(clamp(d/(1.0-info.x),0.0,1.0)),d>=0.0);
  return mix(y,v,info.y);
}
fn atm_horizonScreenY(u:f32,v:f32)->f32 {
  return atm_horizonScreenYFromInfo(atm_horizonInfo(u),v);
}
// Guard two compact rows beyond the consumed band. Queries near a rolled or
// clipped column's guard blend back to the base volume before leaving coverage.
fn atm_fineBounds(info:vec2f,rows:f32)->vec2f {
  let width=atmosphere.aerialPerspective.z;let pad=2.0/(rows-1.0);
  return vec2f(max(0.0,atm_horizonLutYFromInfo(info,max(0.0,info.x-width))-pad),
               min(1.0,atm_horizonLutYFromInfo(info,min(1.0,info.x+width))+pad));
}

fn atm_mappedColumn(volume:texture_3d<f32>,x:i32,size:vec3i,uv:vec2f,viewDistance:f32,info:vec2f,bounds:vec2f)->vec4f {
  let u=f32(x)/f32(size.x-1);
  let lattice=clamp((atm_horizonLutYFromInfo(info,uv.y)-bounds.x)/(bounds.y-bounds.x),0.0,1.0)*f32(size.y-1);
  let a=i32(floor(lattice));let b=min(a+1,size.y-1);
  let yA=atm_horizonScreenYFromInfo(info,mix(bounds.x,bounds.y,f32(a)/f32(size.y-1)));
  let yB=atm_horizonScreenYFromInfo(info,mix(bounds.x,bounds.y,f32(b)/f32(size.y-1)));
  let rayA=atm_pixelRay(vec2f(u,yA));let rayB=atm_pixelRay(vec2f(u,yB));
  let zA=atm_aerialDepthCoordinate(rayA,size,viewDistance);let zB=atm_aerialDepthCoordinate(rayB,size,viewDistance);
  let A=textureSampleLevel(volume,aerialSampler,(vec3f(f32(x),f32(a),zA)+.5)/vec3f(size),0.0);
  let B=textureSampleLevel(volume,aerialSampler,(vec3f(f32(x),f32(b),zB)+.5)/vec3f(size),0.0);
  return mix(A,B,clamp((uv.y-yA)/max(yB-yA,1.0e-7),0.0,1.0));
}
fn atm_volumeColumn(volume:texture_3d<f32>,x:i32,size:vec3i,uv:vec2f,viewDistance:f32)->vec4f {
  let info=atm_horizonInfo(f32(x)/f32(size.x-1));
  return atm_mappedColumn(volume,x,size,uv,viewDistance,info,vec2f(0.0,1.0));
}
fn atm_volumeSample(volume:texture_3d<f32>,uv:vec2f,viewDistance:f32)->vec4f {
  let size=vec3i(textureDimensions(volume));let x=clamp(uv.x,0.0,1.0)*f32(size.x-1);let a=i32(floor(x));let b=min(a+1,size.x-1);
  return mix(atm_volumeColumn(volume,a,size,uv,viewDistance),atm_volumeColumn(volume,b,size,uv,viewDistance),fract(x));
}

fn atm_aerialDepthCoordinate(ray:AtmosphereRay,size:vec3i,viewDistance:f32)->f32 {
  let segment=atm_segment(ray);
  let plane=(atmosphere.inverseViewRotation*vec4f(0.0,0.0,-1.0,0.0)).xyz/atmosphere.mapScale.xyz;
  let divisor=max(dot(plane,ray.direction),1.0e-6);
  let range=atmosphere.aerialPerspective.x;
  let extent=f32(size.z-1);let lattice=sqrt(clamp(viewDistance/range,0.0,1.0))*extent;
  let a=floor(lattice);let b=min(a+1.0,extent);
  let length=max(0.0,segment.end-segment.entry);
  let da=clamp(range*a*a/(extent*extent)/divisor-segment.entry,0.0,length);
  let db=clamp(range*b*b/(extent*extent)/divisor-segment.entry,0.0,length);
  let d=clamp(viewDistance/divisor-segment.entry,0.0,length);
  let weight=clamp((d-da)/max(db-da,1.0e-6),0.0,1.0);
  return a+(b-a)*weight;
}
fn atm_aerialColumn(xy:vec2i,size:vec3i,viewDistance:f32)->vec4f {
  let ray=atm_pixelRay(vec2f(xy)/vec2f(size.xy-vec2i(1)));
  let z=atm_aerialDepthCoordinate(ray,size,viewDistance);
  return textureSampleLevel(aerialTexture,aerialSampler,(vec3f(vec2f(xy),z)+.5)/vec3f(size),0.0);
}
fn atm_aerialSample(uv:vec2f,viewDistance:f32)->vec4f {
  if(atmosphere.aerialPerspective.y>.5) {return atm_volumeSample(aerialTexture,uv,viewDistance);}
  let size=vec3i(textureDimensions(aerialTexture));let xy=clamp(uv,vec2f(0.0),vec2f(1.0))*vec2f(size.xy-vec2i(1));
  let a=vec2i(floor(xy));let b=min(a+vec2i(1),size.xy-vec2i(1));let f=fract(xy);
  return mix(mix(atm_aerialColumn(a,size,viewDistance),atm_aerialColumn(vec2i(b.x,a.y),size,viewDistance),f.x),mix(atm_aerialColumn(vec2i(a.x,b.y),size,viewDistance),atm_aerialColumn(b,size,viewDistance),f.x),f.y);
}

fn atm_fineColumn(x:i32,size:vec3i,uv:vec2f,viewDistance:f32,base:vec4f)->vec4f {
  let u=f32(x)/f32(size.x-1);let info=atm_horizonInfo(u);
  // Generation skips exactly these columns; never sample their stale voxels.
  if(info.y==0.0) {return base;}
  let bounds=atm_fineBounds(info,f32(size.y));let row=atm_horizonLutYFromInfo(info,uv.y);
  let pad=(bounds.y-bounds.x)/f32(size.y-1);
  let coverage=smoothstep(bounds.x,bounds.x+pad,row)*(1.0-smoothstep(bounds.y-pad,bounds.y,row));
  if(coverage<=0.0) {return base;}
  let value=atm_mappedColumn(horizonTexture,x,size,uv,viewDistance,info,bounds);
  if(coverage<1.0) {return mix(base,value,coverage);}
  return value;
}
fn atm_horizonSample(uv:vec2f,viewDistance:f32,base:vec4f)->vec4f {
  let size=vec3i(textureDimensions(horizonTexture));let x=clamp(uv.x,0.0,1.0)*f32(size.x-1);
  let a=i32(floor(x));let b=min(a+1,size.x-1);
  return mix(atm_fineColumn(a,size,uv,viewDistance,base),atm_fineColumn(b,size,uv,viewDistance,base),fract(x));
}
fn atm_horizonWeight(uv:vec2f)->f32 {
  let info=atm_horizonInfo(uv.x);
  return info.y*(1.0-smoothstep(atmosphere.aerialPerspective.z*.5,atmosphere.aerialPerspective.z,abs(uv.y-info.x)));
}
fn atm_inverseReinhard(linear:vec3f)->vec3f {return linear/max(vec3f(1.0)-linear,vec3f(1.0e-6));}
fn atm_aerialResolved(uv:vec2f,viewDistance:f32)->vec4f {
  var value=atm_aerialSample(uv,viewDistance);
  let weight=atm_horizonWeight(uv);if(weight>0.0) {value=mix(value,atm_horizonSample(uv,viewDistance,value),weight);}
  return vec4f(value.rgb*(atmosphere.aerialPerspective.w/65536.0),value.a);
}
@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
  let xy=vec2i(pixel.xy);let source=textureLoad(sceneColor,xy,0);let sun=textureLoad(sunColor,xy,0);let moon=textureLoad(moonColor,xy,0);
  let uv=(pixel.xy-atmosphere.viewport.xy)/atmosphere.viewport.zw;let ray=atm_pixelRay(uv);
  let depth=textureLoad(sceneDepth,xy,0);
  let reconstructed=MZ_reconstructSceneDepth(pixel.xy,depth,atmosphere.viewport,atmosphere.inverseProjection,source.a>0.0);
  let coverage=select(0.0,clamp(source.a,0.0,1.0),reconstructed.valid);
  var AP=vec4f(0.0,0.0,0.0,1.0);
  if(reconstructed.valid) {
    AP=atm_aerialResolved(uv,max(0.0,-reconstructed.positionEC.z));
  }
  let sky=atm_skySample(atm_skyUv(ray,uv));
  let ground=select(max(source.rgb,vec3f(0.0))*atmosphere.display.x,select(atm_inverseReinhard(max(source.rgb/max(source.a,1.0e-20),vec3f(0.0)))*coverage,max(source.rgb,vec3f(0.0)),atmosphere.display.w>1.5),atmosphere.display.w>.5 && atmosphere.display.w<2.5)*select(0.0,1.0,reconstructed.valid);
  let bodies=sun.rgb*atmosphere.display.y*(1.0-moon.a)+moon.rgb*atmosphere.display.z;
  let background=select(atm_inverseReinhard(atmosphere.background.rgb),atmosphere.background.rgb,atmosphere.display.w>1.5)*atmosphere.background.a+sky.rgb*atmosphere.displayOptions.w*atmosphere.displayOptions.y+bodies;
  var combined=max(ground*AP.a+AP.rgb*atmosphere.displayOptions.w*coverage+background*(1.0-coverage),vec3f(0.0));
  var backgroundAlpha=atmosphere.background.a;
  if(any(bodies>vec3f(0.0)) || (atmosphere.displayOptions.y>.5 && any(sky.rgb>vec3f(0.0)))) {backgroundAlpha=1.0;}
  let alpha=coverage+backgroundAlpha*(1.0-coverage);
  return vec4f(combined,alpha);
}
