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
// True Catmull-Rom (B=0, C=0.5) cubic kernel paired with 2x2 [lo, hi] neighborhood clamp:
// preserves crisp single-pixel cirrus filaments without ringing or Mitchell softening.
fn lcCloudCatmullWeights(t:f32)->vec4f {
  let t2=t*t; let t3=t2*t;
  return vec4f(
    -t3+2.0*t2-t,
    3.0*t3-5.0*t2+2.0,
    -3.0*t3+4.0*t2+t,
    t3-t2
  )*0.5;
}
fn loadCompleteOrFallback(q:vec2i,fallback:vec4f,inHi:vec2i)->vec4f {
  let c=clamp(q,vec2i(0),inHi);
  return select(fallback,loadTemporalCloud(c),loadTemporalCloudMeta(c).r>.5);
}
// Compact 4-tap complete-only sky upsampler used on sparse silhouette edge pixels (keeps VGPR count minimal).
fn sampleTemporalCloudSkyFast(uv:vec2f,inSize:vec2f,inHi:vec2i)->vec4f {
  let p=uv*inSize-vec2f(.5);
  let base=vec2i(floor(p));
  let f=fract(p);
  var accum=vec4f(0);
  var wSum=0.0;
  for(var y=0;y<2;y++){for(var x=0;x<2;x++){
    let q=clamp(base+vec2i(x,y),vec2i(0),inHi);
    let bw=select(1.0-f.x,f.x,x==1)*select(1.0-f.y,f.y,y==1);
    let cw=select(1e-5,1.0,loadTemporalCloudMeta(q).r>.5);
    let w=bw*cw;
    accum+=loadTemporalCloud(q)*w;
    wSum+=w;
  }}
  return accum/max(wSum,1e-7);
}
// Single-call-site 12-tap cross Mitchell-Netravali cubic upsampler with low-contrast bilinear fast path
// and single-accumulator VGPR layout (zero register spill inside TemporalDisplayResolve).
fn sampleTemporalCloudSky(uv:vec2f,inSize:vec2f,inHi:vec2i)->vec4f {
  let p=uv*inSize-vec2f(.5);
  let base=vec2i(floor(p));
  let f=fract(p);
  let q00=clamp(base,vec2i(0),inHi);
  let q10=clamp(base+vec2i(1,0),vec2i(0),inHi);
  let q01=clamp(base+vec2i(0,1),vec2i(0),inHi);
  let q11=clamp(base+vec2i(1,1),vec2i(0),inHi);
  let ok00=loadTemporalCloudMeta(q00).r>.5;
  let ok10=loadTemporalCloudMeta(q10).r>.5;
  let ok01=loadTemporalCloudMeta(q01).r>.5;
  let ok11=loadTemporalCloudMeta(q11).r>.5;
  let c00=loadTemporalCloud(q00);
  let c10=loadTemporalCloud(q10);
  let c01=loadTemporalCloud(q01);
  let c11=loadTemporalCloud(q11);
  if(ok00 && ok10 && ok01 && ok11){
    let lo=min(min(c00,c10),min(c01,c11));
    let hi=max(max(c00,c10),max(c01,c11));
    if(hi.a<=0.0001){return vec4f(0.0);}
    let bilin=mix(mix(c00,c10,f.x),mix(c01,c11,f.x),f.y);
    let diffRgb=hi.rgb-lo.rgb;
    if((hi.a-lo.a)<0.008 && dot(diffRgb,diffRgb)<0.0012*(dot(hi.rgb,hi.rgb)+1e-5)){
      return bilin;
    }
    let wx=lcCloudCatmullWeights(f.x);
    let wy=lcCloudCatmullWeights(f.y);
    var acc=(c00*wx.y+c10*wx.z)*wy.y+(c01*wx.y+c11*wx.z)*wy.z;
    acc+=loadCompleteOrFallback(base+vec2i(0,-1),bilin,inHi)*(wx.y*wy.x);
    acc+=loadCompleteOrFallback(base+vec2i(1,-1),bilin,inHi)*(wx.z*wy.x);
    acc+=loadCompleteOrFallback(base+vec2i(-1,0),bilin,inHi)*(wx.x*wy.y);
    acc+=loadCompleteOrFallback(base+vec2i(2,0),bilin,inHi)*(wx.w*wy.y);
    acc+=loadCompleteOrFallback(base+vec2i(-1,1),bilin,inHi)*(wx.x*wy.z);
    acc+=loadCompleteOrFallback(base+vec2i(2,1),bilin,inHi)*(wx.w*wy.z);
    acc+=loadCompleteOrFallback(base+vec2i(0,2),bilin,inHi)*(wx.y*wy.w);
    acc+=loadCompleteOrFallback(base+vec2i(1,2),bilin,inHi)*(wx.z*wy.w);
    let w12=max(1e-5,1.0-(wx.x+wx.w)*(wy.x+wy.w));
    return clamp(acc/w12,max(vec4f(0.0),lo),vec4f(hi.rgb,min(1.0,hi.a)));
  }
  let w00=(1.0-f.x)*(1.0-f.y)*select(1e-5,1.0,ok00);
  let w10=f.x*(1.0-f.y)*select(1e-5,1.0,ok10);
  let w01=(1.0-f.x)*f.y*select(1e-5,1.0,ok01);
  let w11=f.x*f.y*select(1e-5,1.0,ok11);
  return (c00*w00+c10*w10+c01*w01+c11*w11)/max(w00+w10+w01+w11,1e-7);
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
    let cw=select(1e-5,max(1e-5,exp(-abs(m.g-refCut)*28.0)),m.r<.5);
    let w=bw*cw;
    accum+=loadTemporalCloud(q)*w;
    wSum+=w;
  }}
  return accum/max(wSum,1e-7);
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
    // Decoupled resolution: 4-state full-res override (Partial / Blocked / Unclipped Sky / Clipped Slope).
    // Constant-state 2x2 regions satisfy scene*cloud.a - blocked == 0 identically, skipping all 4 RGBA32F
    // sceneColor loads using only 4 scalar registers (avoiding VGPR bloat inside TemporalDisplayResolve).
    let inSize=vec2f(textureDimensions(cloudColor0));
    let inHi=vec2i(inSize)-1;
    let displayUv=pixel.xy/outSize;
    var allSky=true;
    var allBlk=true;
    var allSlope=true;
    var refCutSum=0.0;
    for(var y=0;y<2;y++){for(var x=0;x<2;x++){
      let coordinate=clamp(base+vec2i(x,y),vec2i(0),hi);
      let ov=textureLoad(cloudOverride,coordinate,0);
      allSky=allSky && (ov.a<=-1.5 && ov.a>-2.5);
      allBlk=allBlk && (ov.a<=-.5 && ov.a>-1.5);
      allSlope=allSlope && (ov.a<=-2.5);
      let weight=select(1.0-fraction.x,fraction.x,x==1)*select(1.0-fraction.y,fraction.y,y==1);
      refCutSum+=ov.r*weight;
    }}
    if(allSky){
      let sc=sampleTemporalCloudSky(displayUv,inSize,inHi);
      let c=vec4f(sc.rgb*temporal.cloudComposition.x,sc.a);
      return c+(1.0-c.a)*resolved;
    }
    if(allSlope){
      let pc=sampleTemporalCloudPartial(displayUv,refCutSum,inSize,inHi);
      let c=vec4f(pc.rgb*temporal.cloudComposition.x,pc.a);
      return c+(1.0-c.a)*resolved;
    }
    // Check if an opaque silhouette pixel whose current jittered 2x2 taps saw only opaque geometry
    // still holds subpixel unclouded sky inside TAA `resolved` (due to Halton jitter alternating across
    // the 1px geometry-vs-sky edge). Recover exact sky fraction from the adjacent sky pixel and apply clouds.
    if(allBlk){
      let ctr=clamp(vec2i(pixel.xy),vec2i(0),hi);
      let ox=select(-1,1,base.x<ctr.x);
      let oy=select(-1,1,base.y<ctr.y);
      let nx=clamp(ctr+vec2i(ox,0),vec2i(0),hi);
      let ny=clamp(ctr+vec2i(0,oy),vec2i(0),hi);
      let ovX=textureLoad(cloudOverride,nx,0).a;
      let ovY=textureLoad(cloudOverride,ny,0).a;
      let skyX=ovX<=-1.5 && ovX>-2.5;
      let skyY=ovY<=-1.5 && ovY>-2.5;
      if(!skyX && !skyY){
        return resolved;
      }
      let skyCoord=select(ny,nx,skyX);
      let boxCol=textureLoad(sceneColor,ctr,0).rgb;
      let skyCol=textureLoad(sceneColor,skyCoord,0).rgb;
      let diff=skyCol-boxCol;
      let d2=dot(diff,diff);
      if(d2>1e-7){
        let inStep=select(vec2i(0,oy),vec2i(ox,0),skyX);
        let inCoord=clamp(ctr-inStep,vec2i(0),hi);
        let ovIn=textureLoad(cloudOverride,inCoord,0).a;
        var texturedFg=false;
        if(ovIn<=-.5 && ovIn>-1.5){
          let inDiff=textureLoad(sceneColor,inCoord,0).rgb-boxCol;
          texturedFg=dot(inDiff,inDiff)>0.06*d2;
        }
        let fSky=clamp(dot(resolved.rgb-boxCol,diff)/d2,0.0,1.0);
        let resid=resolved.rgb-boxCol-diff*fSky;
        let tol=max(abs(diff)*0.12,vec3f(0.008));
        let inSpan=all(resolved.rgb>=min(boxCol,skyCol)-tol) && all(resolved.rgb<=max(boxCol,skyCol)+tol);
        if(!texturedFg && inSpan && fSky>0.02 && dot(resid,resid)<0.065*d2){
          let sc=sampleTemporalCloudSkyFast(displayUv,inSize,inHi);
          if(sc.a>0.015){
            let scRgb=sc.rgb*temporal.cloudComposition.x;
            return vec4f(resolved.rgb+fSky*(scRgb-sc.a*skyCol),resolved.a);
          }
        }
      }
      return resolved;
    }
    var hasSkySample=false;
    var skySample=vec4f(0);
    var skyTapFound=false;
    var skyTapCoord=vec2i(0);
    var fgTapFound=false;
    var fgTapCoord=vec2i(0);
    for(var y=0;y<2;y++){for(var x=0;x<2;x++){
      let weight=select(1.0-fraction.x,fraction.x,x==1)*select(1.0-fraction.y,fraction.y,y==1);
      let coordinate=clamp(base+vec2i(x,y),vec2i(0),hi);
      let ov=textureLoad(cloudOverride,coordinate,0);
      var c=vec4f(0);
      if(ov.a>-.5){
        c=ov;
        if(!fgTapFound && ov.a<.1){fgTapFound=true;fgTapCoord=coordinate;}
      }else if(ov.a>-1.5){
        c=vec4f(0);
        if(!fgTapFound){fgTapFound=true;fgTapCoord=coordinate;}
      }else if(ov.a>-2.5){
        if(!hasSkySample){
          skySample=sampleTemporalCloudSkyFast(displayUv,inSize,inHi);
          hasSkySample=true;
        }
        c=skySample;
        if(!skyTapFound){skyTapFound=true;skyTapCoord=coordinate;}
      }else{
        let tapUv=(vec2f(coordinate)+.5)/outSize;
        c=sampleTemporalCloudPartial(tapUv,ov.r,inSize,inHi);
        if(!fgTapFound && c.a<.1){fgTapFound=true;fgTapCoord=coordinate;}
      }
      let s=textureLoad(sceneColor,coordinate,0);
      cloud+=c*weight;scene+=s*weight;blocked+=s*(c.a*weight);
    }}
    let baseOut=vec4f(cloud.rgb*temporal.cloudComposition.x,cloud.a)+(1.0-cloud.a)*resolved+scene*cloud.a-blocked;
    // Compensate any unclouded TAA sky fraction left inside `resolved` on a 1px opaque-vs-sky
    // silhouette edge when Frame N's single jitter phase has lower sky coverage than 16-phase TAA.
    if(fgTapFound && cloud.a<0.92){
      var hasRefSky=skyTapFound;
      var refSkyCoord=skyTapCoord;
      if(!hasRefSky && cloud.a<0.15){
        let ctr=clamp(vec2i(pixel.xy),vec2i(0),hi);
        let ox=select(-1,1,base.x<ctr.x);
        let oy=select(-1,1,base.y<ctr.y);
        let nx=clamp(ctr+vec2i(ox,0),vec2i(0),hi);
        let ny=clamp(ctr+vec2i(0,oy),vec2i(0),hi);
        let ovX=textureLoad(cloudOverride,nx,0).a;
        let ovY=textureLoad(cloudOverride,ny,0).a;
        let skyX=ovX<=-1.5 && ovX>-2.5;
        let skyY=ovY<=-1.5 && ovY>-2.5;
        if(skyX || skyY){
          hasRefSky=true;
          refSkyCoord=select(ny,nx,skyX);
        }
      }
      if(hasRefSky){
        let boxCol=textureLoad(sceneColor,fgTapCoord,0).rgb;
        let skyCol=textureLoad(sceneColor,refSkyCoord,0).rgb;
        let diff=skyCol-boxCol;
        let d2=dot(diff,diff);
        if(d2>1e-7){
          let fSky=clamp(dot(resolved.rgb-boxCol,diff)/d2,0.0,1.0);
          let resid=resolved.rgb-boxCol-diff*fSky;
          let tol=max(abs(diff)*0.12,vec3f(0.008));
          let inSpan=all(resolved.rgb>=min(boxCol,skyCol)-tol) && all(resolved.rgb<=max(boxCol,skyCol)+tol);
          let missingSky=max(0.0,fSky-cloud.a);
          if(inSpan && missingSky>0.02 && dot(resid,resid)<0.065*d2){
            if(!hasSkySample){
              skySample=sampleTemporalCloudSkyFast(displayUv,inSize,inHi);
            }
            if(skySample.a>0.015){
              let scRgb=skySample.rgb*temporal.cloudComposition.x;
              return vec4f(baseOut.rgb+missingSky*(scRgb-skySample.a*skyCol),baseOut.a);
            }
          }
        }
      }
    }
    return baseOut;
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
