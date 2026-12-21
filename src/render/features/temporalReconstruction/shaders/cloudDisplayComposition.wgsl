// Preserve the scene TAA result/history; correlate each cloud tap with its own opaque ray.
fn loadTemporalCloud(pixel:vec2i)->vec4f {
  if(temporal.cloudComposition.y<.5){return textureLoad(cloudColor0,pixel,0);}
  return textureLoad(cloudColor1,pixel,0);
}
fn loadTemporalCloudMeta(pixel:vec2i)->vec4f {
  if(temporal.cloudComposition.y<.5){return textureLoad(cloudComplete0,pixel,0);}
  return textureLoad(cloudComplete1,pixel,0);
}
fn temporalCloudComplete(pixel:vec2i)->bool {
  return loadTemporalCloudMeta(pixel).r>.5;
}
fn sampleTemporalCloudSky(uv:vec2f,inSize:vec2f,inHi:vec2i)->vec4f {
  let p=uv*inSize-vec2f(.5);
  let base=vec2i(floor(p));
  let f=fract(p);
  var accum=vec4f(0);
  var wSum=0.0;
  for(var y=0;y<2;y++){for(var x=0;x<2;x++){
    let q=clamp(base+vec2i(x,y),vec2i(0),inHi);
    let bw=select(1.0-f.x,f.x,x==1)*select(1.0-f.y,f.y,y==1);
    let cw=select(.001,1.0,loadTemporalCloudMeta(q).r>.5);
    let w=bw*cw;
    accum+=loadTemporalCloud(q)*w;
    wSum+=w;
  }}
  return accum/max(wSum,1e-6);
}
fn sampleTemporalCloudPartial(uv:vec2f,refCut:f32,inSize:vec2f,inHi:vec2i)->vec4f {
  let p=uv*inSize-vec2f(.5);
  let base=vec2i(floor(p));
  let f=fract(p);
  var accum=vec4f(0);
  var wSum=0.0;
  for(var y=0;y<2;y++){for(var x=0;x<2;x++){
    let q=clamp(base+vec2i(x,y),vec2i(0),inHi);
    let bw=select(1.0-f.x,f.x,x==1)*select(1.0-f.y,f.y,y==1);
    let m=loadTemporalCloudMeta(q);
    let cw=select(.001,max(.001,exp(-abs(m.g-refCut)*28.0)),m.r<.5);
    let w=bw*cw;
    accum+=loadTemporalCloud(q)*w;
    wSum+=w;
  }}
  return accum/max(wSum,1e-6);
}
// Kept separate so native controls can retain the pre-range residual instead of hiding it behind clamp.
fn composeTemporalCloudRaw(resolved:vec4f,pixel:vec4f)->vec4f {
  let outSize=temporal.viewportWeight.xy;
  let position=pixel.xy+temporal.jitter.xy*outSize-.5;
  let base=vec2i(floor(position));let fraction=fract(position);
  let hi=vec2i(outSize)-1;
  var cloud=vec4f(0);var scene=vec4f(0);var blocked=vec4f(0);
  if(temporal.cloudComposition.z<.5){
    // Exact 1:1 path (reference and non-decoupled resolutions).
    let center=vec2i(pixel.xy);
    let complete=temporalCloudComplete(center);
    let stable=loadTemporalCloud(center);
    for(var y=0;y<2;y++){for(var x=0;x<2;x++){
      let weight=select(1.0-fraction.x,fraction.x,x==1)*select(1.0-fraction.y,fraction.y,y==1);
      let coordinate=clamp(base+vec2i(x,y),vec2i(0),hi);
      var c=stable;
      if(any(coordinate!=center) && !(complete && temporalCloudComplete(coordinate))){c=loadTemporalCloud(coordinate);}
      let s=textureLoad(sceneColor,coordinate,0);
      cloud+=c*weight;scene+=s*weight;blocked+=s*(c.a*weight);
    }}
  }else{
    // Decoupled resolution: 3-state full-res override (Partial / Blocked / Complete) + depth-aware bilateral upsample.
    let inSize=vec2f(textureDimensions(cloudColor0));
    let inHi=vec2i(inSize)-1;
    let displayUv=pixel.xy/outSize;
    var hasSkySample=false;
    var skySample=vec4f(0);
    for(var y=0;y<2;y++){for(var x=0;x<2;x++){
      let weight=select(1.0-fraction.x,fraction.x,x==1)*select(1.0-fraction.y,fraction.y,y==1);
      let coordinate=clamp(base+vec2i(x,y),vec2i(0),hi);
      let ov=textureLoad(cloudOverride,coordinate,0);
      var c=vec4f(0);
      if(ov.a>-.5){
        c=ov;
      }else if(ov.a>-1.5){
        c=vec4f(0);
      }else{
        let tapUv=(vec2f(coordinate)+.5)/outSize;
        let tapIpx=clamp(vec2i(tapUv*inSize),vec2i(0),inHi);
        let tapMeta=loadTemporalCloudMeta(tapIpx);
        if(tapMeta.r>.5){
          if(!hasSkySample){
            skySample=sampleTemporalCloudSky(displayUv,inSize,inHi);
            hasSkySample=true;
          }
          c=skySample;
        }else{
          c=sampleTemporalCloudPartial(tapUv,tapMeta.g,inSize,inHi);
        }
      }
      let s=textureLoad(sceneColor,coordinate,0);
      cloud+=c*weight;scene+=s*weight;blocked+=s*(c.a*weight);
    }}
  }
  let c=vec4f(cloud.rgb*temporal.cloudComposition.x,cloud.a);
  // covariance(T,S) avoids multiplying a foreground tap by an unrelated background cloud alpha.
  return c+(1.0-cloud.a)*resolved+scene*cloud.a-blocked;
}
fn composeTemporalCloud(resolved:vec4f,pixel:vec4f)->vec4f {
  let color=composeTemporalCloudRaw(resolved,pixel);
  // A temporal scene residual can leave the physical range, especially over transparent backgrounds.
  return vec4f(max(color.rgb,vec3f(0)),clamp(color.a,0.0,1.0));
}
