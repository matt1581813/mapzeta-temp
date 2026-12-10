// Analytic integration of bounded homogeneous media, with world-metre path lengths.
struct VolumeParameters {
  inverseProjection:mat4x4f,
  inverseViewRotation:mat4x4f,
  cameraHigh:vec4f,
  cameraLow:vec4f,
  viewport:vec4f,
  illumination:vec4f,
  background:vec4f,
  inverseModels:array<mat4x4f,4>,
  anchorHigh:array<vec4f,4>,
  anchorLow:array<vec4f,4>,
  boxExtinction:array<vec4f,4>,
  albedo:array<vec4f,4>,
};
@group(1) @binding(0) var<uniform> volume:VolumeParameters;
@group(2) @binding(0) var sourceColor:texture_2d<f32>;
@group(2) @binding(1) var surfaceColor:texture_2d<f32>;
@group(2) @binding(2) var sceneDepth:texture_depth_2d;

@vertex fn displayVertexMain(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {
  let positions=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
  return vec4f(positions[index],0,1);
}

// Parallel rays must not divide by zero: their slab either excludes the ray
// or imposes no bound. This also handles an origin exactly on a box face.
fn intersectBox(origin:vec3f,direction:vec3f,halfSize:vec3f,limit:f32)->vec2f {
  var entry=0.0;var exit=limit;
  for(var axis=0u;axis<3u;axis++) {
    if(direction[axis]==0.0) {
      if(abs(origin[axis])>halfSize[axis]) {return vec2f(0);}
    } else {
      let a=(-halfSize[axis]-origin[axis])/direction[axis];
      let b=(halfSize[axis]-origin[axis])/direction[axis];
      entry=max(entry,min(a,b));exit=min(exit,max(a,b));
    }
  }
  return vec2f(entry,exit);
}

// The small-optical-depth series avoids subtracting two nearly equal floats.
fn extinctionFraction(tau:f32)->f32 {
  if(tau<.001) {return tau*(1.0-tau*(.5-tau/6.0));}
  return 1.0-exp(-tau);
}

@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
  let coordinate=vec2i(pixel.xy);let hdr=textureLoad(sourceColor,coordinate,0);
  let base=hdr+(1.0-hdr.a)*volume.background;
  let uv=pixel.xy/volume.viewport.xy;
  let nearH=volume.inverseProjection*vec4f(uv*vec2f(2,-2)+vec2f(-1,1),1,1);
  let near=nearH.xyz/nearH.w;
  let orthographic=volume.viewport.z>.5;
  let originEC=select(vec3f(0),vec3f(near.xy,0),orthographic);
  let directionEC=select(normalize(near),vec3f(0,0,-1),orthographic);
  let originOffset=(volume.inverseViewRotation*vec4f(originEC,0)).xyz;
  let direction=(volume.inverseViewRotation*vec4f(directionEC,0)).xyz;
  let covered=textureLoad(surfaceColor,coordinate,0).a>0.0;
  let surface=MZ_reconstructSceneDepth(pixel.xy,textureLoad(sceneDepth,coordinate,0),vec4f(0,0,volume.viewport.xy),volume.inverseProjection,covered);
  var limit=1e30;
  if(surface.valid) {limit=max(0.0,dot(surface.positionEC-originEC,directionEC));}
  var intervals:array<vec2f,4>;var events:array<f32,8>;var eventCount=0u;
  let count=u32(volume.viewport.w);
  for(var i=0u;i<count;i++) {
    // Subtract the high and low components separately, before local rotation.
    let relative=(volume.cameraHigh.xyz-volume.anchorHigh[i].xyz)+(volume.cameraLow.xyz-volume.anchorLow[i].xyz)+originOffset;
    let localOrigin=(volume.inverseModels[i]*vec4f(relative,0)).xyz;
    let localDirection=(volume.inverseModels[i]*vec4f(direction,0)).xyz;
    let interval=intersectBox(localOrigin,localDirection,volume.boxExtinction[i].xyz,limit);
    intervals[i]=interval;
    if(interval.y>interval.x && volume.boxExtinction[i].w>0.0) {
      events[eventCount]=interval.x;events[eventCount+1u]=interval.y;eventCount+=2u;
    }
  }
  // A maximum of eight boundary events. Integrating each overlap interval is
  // independent of object order and never alpha-sorts intersecting volumes.
  for(var i=1u;i<eventCount;i++) {
    let value=events[i];var j=i;
    loop {if(j==0u) {break;}if(events[j-1u]<=value) {break;}events[j]=events[j-1u];j--;}
    events[j]=value;
  }
  var transmittance=1.0;var radiance=vec3f(0);
  for(var i=1u;i<eventCount;i++) {
    let length=events[i]-events[i-1u];if(length<=0.0) {continue;}
    let centre=.5*(events[i]+events[i-1u]);var sigma=0.0;var scattering=vec3f(0);
    for(var j=0u;j<count;j++) {
      if(centre>=intervals[j].x && centre<=intervals[j].y) {
        let extinction=volume.boxExtinction[j].w;sigma+=extinction;
        scattering+=extinction*volume.albedo[j].rgb;
      }
    }
    if(sigma==0.0) {continue;}
    let fraction=extinctionFraction(sigma*length);
    radiance+=transmittance*fraction*(scattering/sigma)*volume.illumination.rgb;
    transmittance*=1.0-fraction;
  }
  return vec4f(radiance+transmittance*base.rgb,1.0-transmittance*(1.0-base.a));
}
