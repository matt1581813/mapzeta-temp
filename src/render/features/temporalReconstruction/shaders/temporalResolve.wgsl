// Adapted from accepted Cesium temporal resolve (Apache-2.0).
// Modification: Codex,2026-10-31 — explicit coverage markers preserve finite-orthographic far0;negative history depth denotes background.
struct TemporalParameters {
  inverseProjection: mat4x4<f32>,
  reprojection: mat4x4<f32>,
  jitter: vec4f,
  viewportWeight: vec4f,
  rejection: vec4f,
  options: vec4f,
};
@group(1) @binding(0) var<uniform> temporal: TemporalParameters;
@group(2) @binding(0) var sceneColor:texture_2d<f32>;
@group(2) @binding(1) var rawMotion:texture_2d<f32>;
@group(2) @binding(2) var surfaceData:texture_2d<f32>;
@group(2) @binding(3) var historyColor:texture_2d<f32>;
@group(2) @binding(4) var historyDepth:texture_2d<f32>;
struct TemporalOutput { @location(0) color:vec4f, @location(1) rawDepth:f32, };
@vertex fn displayVertexMain(@builtin(vertex_index) index:u32)->@builtin(position) vec4f { let x=f32((index<<1u)&2u);let y=f32(index&2u);return vec4f(x*2.-1.,y*2.-1.,0,1); }
fn toYCoCg(c:vec3f)->vec3f { return vec3f(dot(c,vec3f(.25,.5,.25)),.5*(c.r-c.b),dot(c,vec3f(-.25,.5,-.25))); }
fn fromYCoCg(c:vec3f)->vec3f { return vec3f(c.x+c.y-c.z,c.x+c.z,c.x-c.y-c.z); }
fn loadCurrent(q:vec2i)->vec4f { return textureLoad(sceneColor,clamp(q,vec2i(0),vec2i(temporal.viewportWeight.xy)-1),0); }
fn currentBilinear(uv:vec2f)->vec4f {
  let p=uv*temporal.viewportWeight.xy-.5; let q=vec2i(floor(p)); let f=fract(p);
  return mix(mix(loadCurrent(q),loadCurrent(q+vec2i(1,0)),f.x),mix(loadCurrent(q+vec2i(0,1)),loadCurrent(q+vec2i(1,1)),f.x),f.y);
}
// Depth remains on the raw raster grid. The sign/range also stores a tag
// on the color-history grid, so both histories can keep their original targets.
// Glass over depth (0,1] maps to [-.5,0); -.75 encodes orthographic depth0.
// Untagged and tagged background have distinct sentinels, -1 and -2.
fn hasDynamicGlassHistory(value:f32)->bool { return value < -2.5; }
fn hasGlassHistory(value:f32)->bool { return value < 0.0 && value != -1.0 && value >= -2.5; }
fn readHistoryDepth(q:vec2i, hasGlass:bool)->f32 {
  let value=textureLoad(historyDepth,q,0).x;
  if(hasDynamicGlassHistory(value)) { return -1.0; }
  if(!hasGlass || !hasGlassHistory(value)) { return value; }
  if(value==-2.0) { return -1.0; }
  return select(-2.0*value,0.0,value==-.75);
}
fn tagHistoryDepth(depth:f32)->f32 {
  if(depth<0.0) { return -2.0; }
  return select(-.5*depth,-.75,depth==0.0);
}
fn isGlassMotion(motion:vec2f)->bool { return motion.x==temporalTranslucentCoverage; }
fn isDynamicGlassMotion(motion:vec2f)->bool { return motion.x==temporalTranslucentCoverage && motion.y>0.5; }
// Static Nanite glass is fixed in world space; its front surface can be reprojected using camera transforms.
fn glassSurface(backing:vec2f, encoded:vec2f)->vec2f {
  if(isStaticGlassSample(encoded) && backing.y!=temporalInvalid) {
    return vec2f(ldexp(encoded.y,i32(encoded.x)+temporalGlassExponentBias),temporalStaticGlass);
  }
  return backing;
}
fn projectedGlass(pixel:vec2i,size:vec2f,depth:f32)->vec4f {
  let uv=(vec2f(pixel)+.5)/size;
  return temporal.reprojection*(temporal.inverseProjection*vec4f(uv*vec2f(2,-2)+vec2f(-1,1),depth,1));
}
fn glassMotion(clip:vec4f,pixel:vec2i,size:vec2f)->vec2f {
  return clip.xy/max(clip.w,1e-20)*vec2f(.5,-.5)+.5-((vec2f(pixel)+.5)/size-temporal.jitter.xy);
}
fn unpackMotion(motion:vec2f)->vec2f { return select(motion,vec2f(0.0),isGlassMotion(motion) || isStaticGlassSample(motion)); }

struct TemporalHistorySample { color:vec4f, hasGlass:bool, };
fn historyBilinear(uv:vec2f, scanGlass:bool)->TemporalHistorySample {
  let p=uv*temporal.viewportWeight.xy-.5; let q=vec2i(floor(p)); let f=fract(p);
  let hi=vec2i(temporal.viewportWeight.xy)-1;
  let qa=clamp(q,vec2i(0),hi);
  let qb=clamp(q+vec2i(1,0),vec2i(0),hi);
  let qc=clamp(q+vec2i(0,1),vec2i(0),hi);
  let qd=clamp(q+vec2i(1,1),vec2i(0),hi);
  var hasGlass=false;
  if(scanGlass) {
    hasGlass=hasGlassHistory(textureLoad(historyDepth,qa,0).x) ||
      (f.x>0.0 && hasGlassHistory(textureLoad(historyDepth,qb,0).x)) ||
      (f.y>0.0 && hasGlassHistory(textureLoad(historyDepth,qc,0).x)) ||
      (f.x>0.0 && f.y>0.0 && hasGlassHistory(textureLoad(historyDepth,qd,0).x));
  }
  let a=textureLoad(historyColor,qa,0);
  let b=textureLoad(historyColor,qb,0);
  let c=textureLoad(historyColor,qc,0);
  let d=textureLoad(historyColor,qd,0);
  return TemporalHistorySample(mix(mix(a,b,f.x),mix(c,d,f.x),f.y),hasGlass);
}
fn previousDistance(depth:f32)->f32 {
  if(temporal.rejection.w>0.0) { return temporal.rejection.w-depth*(temporal.rejection.w-temporal.rejection.z); }
  return temporal.rejection.z/max(depth,1e-20);
}

fn nearStaticRigidSurface(pixel:vec2i, hi:vec2i, depth:f32, size:vec2f)->bool {
  let expected=previousDistance(depth);
  let tolerance=max(temporal.rejection.y,abs(expected)*temporal.rejection.x);
  var matched=false;
  var invalid=false;
  for(var y=-1;y<=1;y++) {
    for(var x=-1;x<=1;x++) {
      let q=clamp(pixel+vec2i(x,y),vec2i(0),hi);
      let candidate=textureLoad(surfaceData,q,0).xy;
      invalid=invalid || candidate.y==temporalInvalid;
      if(candidate.y>0.0 && candidate.y<=1.0 && abs(previousDistance(candidate.y)-expected)<=tolerance) {
        let vector=unpackMotion(textureLoad(rawMotion,q,0).xy)*size;
        matched=matched || dot(vector,vector)<=.0625;
      }
    }
  }
  return matched && !invalid;
}

fn nearGlass(pixel:vec2i, hi:vec2i)->bool {
  for(var y=-1;y<=1;y++) {
    for(var x=-1;x<=1;x++) {
      let q=clamp(pixel+vec2i(x,y),vec2i(0),hi);
      let encoded=textureLoad(rawMotion,q,0).xy;
      if(isGlassMotion(encoded) || isStaticGlassSample(encoded)) { return true; }
    }
  }
  return false;
}

@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->TemporalOutput {
  let size=temporal.viewportWeight.xy;
  let uv=pixel.xy/size;
  let rasterUV=uv+temporal.jitter.xy;
  let hi=vec2i(size)-1;
  let q=clamp(vec2i(rasterUV*size),vec2i(0),hi);
  let current=currentBilinear(rasterUV);
  let flags=u32(temporal.options.w);
  let currentGlass=(flags&temporalCurrentTranslucency)!=0u;
  let previousGlass=(flags&temporalPreviousTranslucency)!=0u;
  let stationary=(flags&31u)==16u;
  var surface=textureLoad(surfaceData,q,0).xy;
  // Unify fixed-world static glass onto its own front surface depth across both moving and stationary frames
  // so 60Hz camera zoom steps interleaved with 240Hz frames never ping-pong between glass depth and backing opaque depth.
  let staticGlassActive=currentGlass;
  if(staticGlassActive){surface=glassSurface(surface,textureLoad(rawMotion,q,0).xy);}
  let centerCovered=surface.y!=temporalBackground;
  var surfacePixel=q;
  // Current color spans a bilinear footprint. At a subpixel silhouette its
  // center depth can be background while a contributing corner is geometry.
  // Use that footprint's nearest Reverse-Z surface and matching motion; a
  // single center sample otherwise discards valid static edge history.
  let footprint=vec2i(floor(rasterUV*size-.5));
  let fraction=fract(rasterUV*size-.5);
  var footprintInvalid=false;
  var footprintBackground=false;
  var footprintGlass=false;
  var footprintUnprojectedGlass=false;
  var footprintDynamicGlass=false;
  var minimumMotion=vec2f(1e30); var maximumMotion=vec2f(-1e30);
  for(var y=0;y<2;y++) { for(var x=0;x<2;x++) {
    let candidatePixel=clamp(footprint+vec2i(x,y),vec2i(0),hi);
    var candidate=textureLoad(surfaceData,candidatePixel,0).xy;
    let weight=select(1.0-fraction.x,fraction.x,x==1)*select(1.0-fraction.y,fraction.y,y==1);
    // All new geometry contributing color invalidates history, even when a
    // different surface is closer. Zero-weight neighbors contribute nothing.
    if(weight>0.0 && (currentGlass || candidate.y!=temporalBackground)) {
      let encodedMotion=textureLoad(rawMotion,candidatePixel,0).xy;
      let isDynGlass=isDynamicGlassMotion(encodedMotion);
      let isUnprojGlass=isGlassMotion(encodedMotion);
      footprintDynamicGlass=footprintDynamicGlass || isDynGlass;
      footprintUnprojectedGlass=footprintUnprojectedGlass || isUnprojGlass;
      footprintGlass=footprintGlass || isUnprojGlass || (stationary && isStaticGlassSample(encodedMotion));
      if(staticGlassActive){candidate=glassSurface(candidate,encodedMotion);}
      if(candidate.y!=temporalBackground) {
        var candidateMotion=unpackMotion(encodedMotion);
        if(candidate.y==temporalStaticGlass){
          candidateMotion=select(
            glassMotion(projectedGlass(candidatePixel,size,candidate.x),candidatePixel,size),
            vec2f(0.0),
            stationary
          );
        }
        minimumMotion=min(minimumMotion,candidateMotion); maximumMotion=max(maximumMotion,candidateMotion);
      }
    }
    footprintInvalid=footprintInvalid || (weight>0.0 && candidate.y==temporalInvalid);
    footprintBackground=footprintBackground || (weight>0.0 && candidate.y==temporalBackground);
    if(weight>0.0 && candidate.y!=temporalBackground && (surface.y==temporalBackground || candidate.x>surface.x)) { surface=candidate; surfacePixel=candidatePixel; }
  }}
  let prevDynamicGlass=hasDynamicGlassHistory(textureLoad(historyDepth,clamp(vec2i(pixel.xy),vec2i(0),hi),0).x);
  var motion=unpackMotion(textureLoad(rawMotion,surfacePixel,0).xy);
  var expectedDepth=surface.y;
  // A mixed glass/background color has no single predecessor during movement.
  // Dynamic moving glass shards bypass TAA history on entry and cleanly flush on exit without disturbing intact static facades.
  var valid=temporal.viewportWeight.w>.5 && !footprintInvalid && !footprintDynamicGlass && !prevDynamicGlass && (!footprintUnprojectedGlass || stationary);
  var stationaryEdge=false;
  var stationaryGlassEdge=false;
  var stationarySubpixel=false;
  let pureStatic=stationary && temporal.viewportWeight.w>.5 && !footprintInvalid && !footprintDynamicGlass && !prevDynamicGlass &&
    (currentGlass==previousGlass) &&
    (surface.y==temporalBackground || dot(motion*size,motion*size)<=.0625);
  // A single predecessor UV cannot represent two surfaces whose velocities
  // differ by more than half a history texel within this color footprint.
  if(surface.y!=temporalBackground && length((maximumMotion-minimumMotion)*size)>.5) { valid=false; }
  if(surface.y==temporalBackground) {
    let ray=temporal.inverseProjection*vec4f(rasterUV*vec2f(2,-2)+vec2f(-1,1),1e-6,1);
    var previous:vec4f;
    if(temporal.rejection.w>0.0) {
      // Parallel orthographic rays differ by camera-plane origin. Matching
      // that origin preserves lateral translation/roll without placing sky
      // on a fictitious far plane. Direction changes are rejected by flags.
      previous=temporal.reprojection*vec4f(ray.xy,0,1);
    } else {
      // Perspective sky is at infinity: only rotation moves its direction.
      previous=temporal.reprojection*vec4f(ray.xyz,0);
    }
    valid=valid && previous.w>0.0;
    motion=previous.xy/max(previous.w,1e-20)*vec2f(.5,-.5)+.5-uv;
    expectedDepth=0.0;
    if((u32(temporal.options.w)&2u)!=0u) { valid=false; }
  } else {
    if((u32(temporal.options.w)&4u)!=0u) { valid=false; }
    if(surface.y==temporalTerrain) {
      if((u32(temporal.options.w)&8u)!=0u) { valid=false; }
      // Terrain is static in ECEF. Compute its expected previous raw depth in
      // the previous projection, never compare unlike raw depth conventions.
      let p=temporal.inverseProjection*vec4f((vec2f(surfacePixel)+.5)/size*vec2f(2,-2)+vec2f(-1,1),surface.x,1);
      let previous=temporal.reprojection*p;
      valid=valid && previous.w>0.0;
      expectedDepth=previous.z/max(previous.w,1e-20);
    } else if(surface.y==temporalStaticGlass) {
      if(stationary) {
        expectedDepth=surface.x;
        motion=vec2f(0.0);
      } else {
        let previous=projectedGlass(surfacePixel,size,surface.x);
        valid=valid && previous.w>0.0;
        expectedDepth=previous.z/max(previous.w,1e-20);
        motion=glassMotion(previous,surfacePixel,size);
      }
    } else if((u32(temporal.options.w)&1u)!=0u) { valid=false; }
  }
  let previousUV=uv+motion;
  let previousRaster=previousUV+temporal.jitter.zw;
  valid=valid && all(previousUV>=vec2f(0)) && all(previousUV<=vec2f(1)) && all(previousRaster>=vec2f(0)) && all(previousRaster<=vec2f(1));
  if(valid) {
    let oldCenter=clamp(vec2i(previousRaster*size),vec2i(0),hi);
    let oldDepth=readHistoryDepth(oldCenter,previousGlass);
    let previousFootprint=vec2i(floor(previousRaster*size-.5));
    let previousFraction=fract(previousRaster*size-.5);
    if(surface.y==temporalBackground) {
      // A background center alone cannot prove that the sampled footprint
      // excludes the prior foreground. Ignore only genuinely zero-weight taps.
      var previousForeground=-1.0;
      for(var y=0;y<2;y++) { for(var x=0;x<2;x++) {
        let weight=select(1.0-previousFraction.x,previousFraction.x,x==1)*select(1.0-previousFraction.y,previousFraction.y,y==1);
        let d=readHistoryDepth(clamp(previousFootprint+vec2i(x,y),vec2i(0),hi),previousGlass);
        valid=valid && (weight<=0.0 || d<0.0);
        if(weight>0.0) { previousForeground=max(previousForeground,d); }
      }}
      // A thin edge can miss every current bilinear tap in one jitter phase.
      // Require a still-valid rigid surface within one texel at the same depth.
      if(!valid && stationary && previousForeground>0.0) {
        stationaryEdge=nearStaticRigidSurface(q,hi,previousForeground,size);
        valid=stationaryEdge;
      }
      if(!valid && pureStatic) {
        stationarySubpixel=true;
        valid=true;
      }
    }
    else {
      let expected=previousDistance(expectedDepth);
      let silhouette=!centerCovered && oldDepth<0.0;
      // The depth history is the raw jittered grid, unlike color history.
      // Accept a matching surface in its bilinear footprint, rather than
      // equating a center sample's coverage change with true disocclusion.
      var matched=false;
      for(var y=0;y<2;y++) { for(var x=0;x<2;x++) {
        let d=readHistoryDepth(clamp(previousFootprint+vec2i(x,y),vec2i(0),hi),previousGlass);
        let weight=select(1.0-previousFraction.x,previousFraction.x,x==1)*select(1.0-previousFraction.y,previousFraction.y,y==1);
        matched=matched || ((weight>0.0 || silhouette) && d>=0.0 && abs(previousDistance(d)-expected)<=max(temporal.rejection.y,abs(expected)*temporal.rejection.x));
      }}
      // The silhouette exception is only for missing center coverage. Never
      // borrow a neighboring match through another visible center surface.
      let tolerance=max(temporal.rejection.y,abs(expected)*temporal.rejection.x);
      let centerMatches=oldDepth<0.0 || abs(previousDistance(oldDepth)-expected)<=tolerance;
      let motionPixels=motion*size;
      stationaryEdge=stationary && surface.y>0.0 && surface.y<=1.0 &&
        dot(motionPixels,motionPixels)<=.0625 && (footprintBackground || oldDepth<0.0);
      // Glass at a fixed pose accumulates a mixture of thin foreground and backing
      // surfaces. The raster center can alternate between them across jitter phases.
      stationaryGlassEdge=stationary && currentGlass && previousGlass &&
        dot(motionPixels,motionPixels)<=.0625 &&
        (!matched || !centerMatches) &&
        hasGlassHistory(textureLoad(historyDepth,vec2i(pixel.xy),0).x) &&
        (footprintGlass || nearGlass(q,hi));
      if(!matched && ((stationaryEdge && oldDepth<0.0) || stationaryGlassEdge)) {
        for(var y=-1;y<=1;y++) { for(var x=-1;x<=1;x++) {
          let d=readHistoryDepth(clamp(oldCenter+vec2i(x,y),vec2i(0),hi),previousGlass);
          matched=matched || (d>0.0 && abs(previousDistance(d)-expected)<=tolerance);
        }}
      }
      // A narrow foreground can disappear from all prior taps. In that phase,
      // require the previous center surface to be present in the current neighborhood.
      if(!matched && stationaryGlassEdge && oldDepth>0.0) {
        matched=nearStaticRigidSurface(q,hi,oldDepth,size);
      }
      valid=expectedDepth>=0.0 && expectedDepth<=1.0 && (expectedDepth>0.0 || temporal.rejection.w>0.0) && matched && (centerMatches || stationaryGlassEdge);
      if(!valid && pureStatic && expectedDepth>=0.0 && expectedDepth<=1.0 && (expectedDepth>0.0 || temporal.rejection.w>0.0)) {
        let localGlassHist=hasGlassHistory(textureLoad(historyDepth,vec2i(pixel.xy),0).x);
        let glassRemovedLocally=localGlassHist && !footprintGlass && !nearGlass(q,hi);
        if(!glassRemovedLocally) {
          var subpixelEdge=oldDepth<0.0 || footprintBackground;
          if(!subpixelEdge) {
            var curMinD=surface.x; var curMaxD=surface.x;
            var histMinD=oldDepth; var histMaxD=oldDepth;
            for(var ey=-1;ey<=1;ey++) { for(var ex=-1;ex<=1;ex++) {
              let cq=clamp(q+vec2i(ex,ey),vec2i(0),hi);
              let ns=textureLoad(surfaceData,cq,0).xy;
              if(ns.y==temporalBackground) { subpixelEdge=true; }
              else if(ns.y!=temporalInvalid) { curMinD=min(curMinD,ns.x); curMaxD=max(curMaxD,ns.x); }
              let hq=clamp(oldCenter+vec2i(ex,ey),vec2i(0),hi);
              let hd=readHistoryDepth(hq,previousGlass);
              if(hd<0.0) { subpixelEdge=true; }
              else { histMinD=min(histMinD,hd); histMaxD=max(histMaxD,hd); }
            }}
            subpixelEdge=subpixelEdge ||
              ((curMaxD-curMinD)>curMaxD*0.005) ||
              ((histMaxD-histMinD)>histMaxD*0.005);
          }
          if(subpixelEdge) {
            stationarySubpixel=true;
            valid=true;
          }
        }
      }
    }
  }
  var result=current;
  var accumulatedGlass=footprintGlass;
  if(valid) {
    let oldSample=historyBilinear(previousUV,previousGlass);
    // Reject glass in sampled history when motion reveals a pure opaque layer; fixed-depth glass keeps its own history.
    // Opaque mullions sitting directly alongside static glass (nearGlass) already passed depth validation and are
    // strictly clamped to current 3x3 YCoCg variance bounds, so allowing them prevents mullion TAA dropouts during zoom.
    if(!oldSample.hasGlass || (stationary && currentGlass) || surface.y==temporalStaticGlass || (!stationary && currentGlass && nearGlass(q,hi)) || (pureStatic && stationarySubpixel && nearGlass(q,hi))) {
      let old=vec4f(oldSample.color.rgb*select(temporal.options.y,temporal.options.z,surface.y==temporalBackground),oldSample.color.a);
      var minimum=vec4f(1e30); var maximum=vec4f(-1e30); var mean=vec4f(0); var second=vec4f(0);
      for(var y=-1;y<=1;y++) { for(var x=-1;x<=1;x++) {
        let c=loadCurrent(q+vec2i(x,y)); let v=vec4f(toYCoCg(c.rgb),c.a);
        minimum=min(minimum,v); maximum=max(maximum,v); mean+=v; second+=v*v;
      }}
      mean/=9.; second/=9.; let deviation=sqrt(max(second-mean*mean,vec4f(0)));
      let currentValue=vec4f(toYCoCg(current.rgb),current.a);
      // The observed foreground/background extrema bound fractional coverage. The Gaussian
      // clamp can otherwise force a converged silhouette back to each phase's covered area.
      let stableGlass=stationary && (footprintGlass || stationaryGlassEdge) && oldSample.hasGlass &&
        dot(motion*size,motion*size)<=.0625;
      let stableStatic=pureStatic && (stationarySubpixel || stationaryEdge);
      let useExtrema=stationaryEdge || stableGlass || stableStatic;
      let lower=min(currentValue,select(max(minimum,mean-temporal.options.x*deviation),minimum,useExtrema));
      let upper=max(currentValue,select(min(maximum,mean+temporal.options.x*deviation),maximum,useExtrema));
      let historyValue=vec4f(toYCoCg(old.rgb),old.a);
      let bounded=clamp(historyValue,lower,upper);
      let clipped=select(bounded,historyValue,stableGlass || stableStatic);
      // Coverage can miss a thin exploded part or rail for one jitter phase. Blend smoothly
      // toward the 16-phase supersampled mean instead of snapping to a single jitter phase.
      let glassResponse=select(0.0,0.125,stableGlass && any(bounded!=historyValue));
      let staticResponse=select(0.0,0.0625,stableStatic && any(bounded!=historyValue));
      let weight=max(max(temporal.viewportWeight.z,max(glassResponse,staticResponse)),clamp(length(motion*size)*.01,0.,.28));
      result=mix(vec4f(max(fromYCoCg(clipped.rgb),vec3f(0)),clipped.a),current,weight);
      // Only carry glass history tag on pixels that are still covered by or adjacent to glass so
      // pure opaque neighbors never inherit a stale glass tag that later triggers glassRemovedLocally.
      accumulatedGlass=accumulatedGlass || (oldSample.hasGlass && weight<1.0 && (footprintGlass || nearGlass(q,hi)));
    }
  } else if(!stationary && temporal.viewportWeight.w>.5 && !footprintInvalid && !footprintUnprojectedGlass && !footprintDynamicGlass && !prevDynamicGlass && (flags&15u)==0u) {
    // Subpixel thin-edge anti-shimmer during real camera/object motion (> 0.25 px):
    // dilate closest-depth foreground velocity across the 3x3 neighborhood and blend history
    // clamped strictly to the current 3x3 YCoCg extrema so dense mullions & glass facades stop
    // sparkling across Halton jitter phases during zoom/orbit without ghosting or breaking disocclusion contracts.
    var bestDepth=-1.0;
    var minFgDepth=2.0;
    var hasBg=false;
    var hasFg=false;
    var hasStaticGlassInNeighborhood=false;
    var hasOpaqueInNeighborhood=false;
    var bestMotion=vec2f(0.0);
    for(var dy=-1;dy<=1;dy++) { for(var dx=-1;dx<=1;dx++) {
      let np=clamp(q+vec2i(dx,dy),vec2i(0),hi);
      var ns=textureLoad(surfaceData,np,0).xy;
      let enc=textureLoad(rawMotion,np,0).xy;
      if(staticGlassActive) { ns=glassSurface(ns,enc); }
      if(ns.y==temporalBackground) {
        hasBg=true;
      } else if(ns.y!=temporalInvalid) {
        hasFg=true;
        if(ns.y==temporalStaticGlass) { hasStaticGlassInNeighborhood=true; }
        else { hasOpaqueInNeighborhood=true; }
        minFgDepth=min(minFgDepth,ns.x);
        if(ns.x>bestDepth) {
          bestDepth=ns.x;
          if(ns.y==temporalStaticGlass) {
            let pg=projectedGlass(np,size,ns.x);
            if(pg.w>0.0) { bestMotion=glassMotion(pg,np,size); }
          } else {
            bestMotion=unpackMotion(enc);
          }
        }
      }
    }}
    let depthSpanEdge=hasFg && (hasBg || (bestDepth-minFgDepth)>bestDepth*0.0025 || (hasStaticGlassInNeighborhood && hasOpaqueInNeighborhood));
    let dilatedPx=bestMotion*size;
    if(depthSpanEdge && dot(dilatedPx,dilatedPx)>.0625) {
      let dilatedPrevUV=uv+bestMotion;
      if(all(dilatedPrevUV>=vec2f(0)) && all(dilatedPrevUV<=vec2f(1))) {
        let oldSample=historyBilinear(dilatedPrevUV,previousGlass);
        let old=vec4f(oldSample.color.rgb*select(temporal.options.y,temporal.options.z,surface.y==temporalBackground),oldSample.color.a);
        var minimum=vec4f(1e30); var maximum=vec4f(-1e30);
        for(var y=-1;y<=1;y++) { for(var x=-1;x<=1;x++) {
          let c=loadCurrent(q+vec2i(x,y)); let v=vec4f(toYCoCg(c.rgb),c.a);
          minimum=min(minimum,v); maximum=max(maximum,v);
        }}
        let currentValue=vec4f(toYCoCg(current.rgb),current.a);
        let clipped=clamp(vec4f(toYCoCg(old.rgb),old.a),min(currentValue,minimum),max(currentValue,maximum));
        let softWeight=clamp(max(0.12,length(dilatedPx)*.012),0.12,0.28);
        result=mix(vec4f(max(fromYCoCg(clipped.rgb),vec3f(0)),clipped.a),current,softWeight);
      }
    }
  }
  var output:TemporalOutput;
  output.color=vec4f(max(result.rgb,vec3f(0)),clamp(result.a,0.,1.));
  // This second target preserves the raw jittered raster grid, independently
  // of the unjittered color history grid used by the output above.
  var rasterSurface=textureLoad(surfaceData,vec2i(pixel.xy),0).xy;
  if(staticGlassActive){rasterSurface=glassSurface(rasterSurface,textureLoad(rawMotion,vec2i(pixel.xy),0).xy);}
  output.rawDepth=select(rasterSurface.x,-1.0,rasterSurface.y==temporalBackground);
  if(footprintDynamicGlass) { output.rawDepth=-4.0; }
  else if(accumulatedGlass) { output.rawDepth=tagHistoryDepth(output.rawDepth); }
  return output;
}
