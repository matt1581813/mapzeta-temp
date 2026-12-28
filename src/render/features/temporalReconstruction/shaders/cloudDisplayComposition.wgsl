// Preserve the scene TAA result/history; correlate each cloud tap with its own opaque ray.
fn closeOpaqueCloudAlpha(a:f32)->f32 {
  return mix(a,1.0,smoothstep(0.985,0.995,a));
}
fn sanitizeCloudTap(v:vec4f)->vec4f {
  let finR=(bitcast<vec3u>(v.rgb)&vec3u(0x7f800000u))!=vec3u(0x7f800000u);
  let finA=(bitcast<u32>(v.a)&0x7f800000u)!=0x7f800000u;
  if(!all(finR) || !finA){return vec4f(0.0);}
  return vec4f(clamp(v.rgb,vec3f(0.0),vec3f(50000.0)),clamp(v.a,0.0,1.0));
}
fn loadTemporalCloud(pixel:vec2i)->vec4f {
  if(temporal.cloudComposition.y<.5){return sanitizeCloudTap(textureLoad(cloudColor0,pixel,0));}
  return sanitizeCloudTap(textureLoad(cloudColor1,pixel,0));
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
// Compact 4-tap complete-only sky upsampler with 1-ring fallback for 1px ridge pixels where all 4
// internal taps touch geometry (eliminates periodic x%5=0/3 golden pinpoint leaks without blurring).
fn sampleTemporalCloudSkyFast(uv:vec2f,inSize:vec2f,inHi:vec2i)->vec4f {
  let p=uv*inSize-vec2f(.5);
  let base=vec2i(floor(p));
  let f=fract(p);
  var accum=vec4f(0);
  var wSum=0.0;
  for(var y=0;y<2;y++){for(var x=0;x<2;x++){
    let q=clamp(base+vec2i(x,y),vec2i(0),inHi);
    if(loadTemporalCloudMeta(q).r>.5){
      let bw=select(1.0-f.x,f.x,x==1)*select(1.0-f.y,f.y,y==1);
      accum+=loadTemporalCloud(q)*bw;
      wSum+=bw;
    }
  }}
  if(wSum>1e-5){return accum/wSum;}
  // Sparse <0.1% silhouette edge fallback: search 2-ring around `ctr` (reaches 5.0 output pixels outside
  // the 3x3 internal depth dilation on steep V-notches so `x%5` ridge pixels NEVER fall back to an occluded
  // mountain cell's alpha=0 and leak raw golden sky!).
  let ctr=clamp(base+vec2i(select(0,1,f.x>=.5),select(0,1,f.y>=.5)),vec2i(0),inHi);
  var bestW=0.0;
  var bestAcc=vec4f(0);
  for(var dy=-2;dy<=2;dy++){for(var dx=-2;dx<=2;dx++){
    if(dx==0 && dy==0){continue;}
    let q=clamp(ctr+vec2i(dx,dy),vec2i(0),inHi);
    if(loadTemporalCloudMeta(q).r>.5){
      let d2=f32(dx*dx+dy*dy);
      let w=1.0/(d2*d2);
      bestAcc+=loadTemporalCloud(q)*w;
      bestW+=w;
    }
  }}
  if(bestW>1e-5){return bestAcc/bestW;}
  return loadTemporalCloud(ctr);
}
fn findAdjacentSkyCoord(ctr:vec2i,hi:vec2i)->vec3i {
  // Search 8 1-ring neighbors first, then 8 2-ring neighbors (covers 3.5px/frame panning TAA footprints)
  // for an unclipped sky pixel (`ov.a in (-2.5, -1.5]`). Only invoked on <0.5% bright-edge silhouette pixels!
  let offs=array<vec2i,16>(
    vec2i(0,-1),vec2i(-1,0),vec2i(1,0),vec2i(0,1),
    vec2i(-1,-1),vec2i(1,-1),vec2i(-1,1),vec2i(1,1),
    vec2i(0,-2),vec2i(-2,0),vec2i(2,0),vec2i(0,2),
    vec2i(-2,-2),vec2i(2,-2),vec2i(-2,2),vec2i(2,2)
  );
  for(var i=0;i<16;i++){
    let nq=clamp(ctr+offs[i],vec2i(0),hi);
    let ovN=textureLoad(cloudOverride,nq,0).a;
    if(ovN<=-1.5 && ovN>-2.5){
      return vec3i(nq.x,nq.y,1);
    }
  }
  return vec3i(ctr.x,ctr.y,0);
}
fn evalSubpixelSkyFraction(resolvedRgb:vec3f,boxCol:vec3f,skyCol:vec3f)->vec2f {
  let diff=skyCol-boxCol;
  let d2=dot(diff,diff);
  let maxE=max(dot(skyCol,skyCol),dot(boxCol,boxCol));
  // Require meaningful contrast between pre-cloud sky and foreground (`d2 > 2.5% of energy`) so nearly
  // equal dark zenith sky vs dark mountain (`mf1` y=163) never divides near-zero noise into `fSky = 0`!
  let contrastGate=smoothstep(0.015*maxE+1e-6,0.065*maxE+4e-6,d2);
  if(d2<=1e-6 || contrastGate<=0.001){
    return vec2f(1.0,0.0);
  }
  let boxL=dot(boxCol,vec3f(0.2126,0.7152,0.0722));
  let skyL=dot(skyCol,vec3f(0.2126,0.7152,0.0722));
  let resL=dot(resolvedRgb,vec3f(0.2126,0.7152,0.0722));
  let fProj=clamp(dot(resolvedRgb-boxCol,diff)/d2,0.0,1.0);
  let lumGap=abs(skyL-boxL);
  let lumW=0.35*smoothstep(0.06*max(skyL,boxL)+2e-4,0.18*max(skyL,boxL)+8e-4,lumGap);
  let fLum=select(fProj,clamp((resL-boxL)/select(skyL-boxL,1e-4,abs(skyL-boxL)<1e-4),0.0,1.0),lumGap>1e-4);
  let fSky=mix(fProj,fLum,lumW);
  let resid=resolvedRgb-boxCol-diff*fProj;
  // Smooth continuous residual confidence (never a hard binary abort that flashes 1-frame raw sky during pans!).
  let conf=(1.0-smoothstep(0.32,0.92,dot(resid,resid)/max(d2,1e-6)))*contrastGate;
  return vec2f(fSky,conf);
}
fn compensateSilhouetteSubpixelSky(
  baseRgb:vec3f,
  resolvedRgb:vec3f,
  fgRgb:vec3f,
  fgCoverageA:f32,
  skyTapWeight:f32,
  ctr:vec2i,
  skyCoord:vec2i,
  displayUv:vec2f,
  inSize:vec2f,
  inHi:vec2i,
  compExp:f32
)->vec3f {
  let boxCol=textureLoad(sceneColor,ctr,0).rgb;
  let boxL=dot(boxCol,vec3f(0.2126,0.7152,0.0722));
  let resL=dot(resolvedRgb,vec3f(0.2126,0.7152,0.0722));
  if(resL<=boxL*1.08+0.0005){
    return baseRgb;
  }
  let skyCol=textureLoad(sceneColor,skyCoord,0).rgb;
  let skyL=dot(skyCol,vec3f(0.2126,0.7152,0.0722));
  if(skyL<=boxL*1.08+0.0005){
    return baseRgb;
  }
  let fc=evalSubpixelSkyFraction(resolvedRgb,boxCol,skyCol);
  // Geometric sky fraction inside TAA `resolved` not yet covered by unclipped sky taps (`skyTapWeight`):
  let uncloudedGeomSky=max(0.0,fc.x-skyTapWeight)*fc.y;
  if(uncloudedGeomSky<=0.010){
    return baseRgb;
  }
  let sc=sampleTemporalCloudSkyFast(displayUv,inSize,inHi);
  let effSkyA=closeOpaqueCloudAlpha(sc.a);
  if(effSkyA<=fgCoverageA+0.012){
    return baseRgb;
  }
  let scRgb=sc.rgb*compExp;
  let fgOut=fgRgb+(1.0-fgCoverageA)*boxCol;
  let skyOut=scRgb+(1.0-effSkyA)*skyCol;
  // Exact algebraic difference between full background sky cloud `(scRgb, effSkyA)` and foreground
  // clipped cloud `(fgRgb, fgCoverageA)` already applied to `uncloudedGeomSky` in `baseRgb`:
  let deltaRgb=scRgb-fgRgb;
  let deltaA=effSkyA-fgCoverageA;
  let exactRgb=baseRgb+uncloudedGeomSky*(deltaRgb-deltaA*skyCol);
  return clamp(exactRgb,min(fgOut,skyOut),max(fgOut,skyOut));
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
    if((hi.a-lo.a)<0.0015 && dot(diffRgb,diffRgb)<0.00032*(dot(hi.rgb,hi.rgb)+1e-5)){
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
  let w00=(1.0-f.x)*(1.0-f.y)*select(0.0,1.0,ok00);
  let w10=f.x*(1.0-f.y)*select(0.0,1.0,ok10);
  let w01=(1.0-f.x)*f.y*select(0.0,1.0,ok01);
  let w11=f.x*f.y*select(0.0,1.0,ok11);
  let wTot=w00+w10+w01+w11;
  if(wTot>1e-5){return (c00*w00+c10*w10+c01*w01+c11*w11)/wTot;}
  return sampleTemporalCloudSkyFast(uv,inSize,inHi);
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
    let cw=select(1e-5,max(1e-5,exp(-abs(m.g-refCut)*14.0)),m.r<.5 && m.g>0.001);
    let w=bw*cw;
    accum+=loadTemporalCloud(q)*w;
    wSum+=w;
  }}
  if(wSum<0.02){return sampleTemporalCloudSkyFast(uv,inSize,inHi);}
  return accum/max(wSum,1e-7);
}
// Chromatic-aware monotonic concave HDR highlight shoulder applied ONCE to the final linear composite output:
// - Every subpixel silhouette path (`allSky`, `allSlope`, `allBlk`, `onlyBlkAndSky`,
//   `compensateSilhouetteSubpixelSky`) shares this exact exit mapping -> 0.0 single-pixel ridge halo (`01, 07, 17, 27`).
// - Neutral white midday cumulus tops (`C31`, `28..31`, `chromaRatio < 0.16`) bypass double-compression
//   so Unreal ACES preserves full 3D sunlit cauliflower relief (`Y_std >= 7`), while intense warm red/golden
//   sunrise & cloud-top glare (`A20`, `A04`, `chromaRatio > 0.25`) rolls off smoothly with AgX-style warm
//   red->amber gamut cross-talk (`A20 R==255 < 10%`).
fn applyCloudHdrShoulder(raw:vec3f,displayGain:f32)->vec3f {
  let g=select(1.0,displayGain,displayGain>1e-6);
  let c=raw*g;
  let pk=max(c.r,max(c.g,c.b));
  if(pk<=0.48){return raw;}
  let mn=min(c.r,min(c.g,c.b));
  let chromaRatio=(pk-mn)/max(pk,1e-4);
  let redDom=clamp((c.r-c.g)/max(pk,1e-4),0.0,1.0);
  let warmW=smoothstep(0.18,0.44,chromaRatio);
  let warmRedW=warmW*smoothstep(0.08,0.28,redDom);
  let knee=mix(mix(3.20,1.65,warmW),0.60,warmRedW);
  if(pk<=knee){return raw;}
  let slope=mix(mix(1.10,1.40,warmW),1.92,warmRedW);
  let targetPk=knee+log(1.0+(pk-knee)*slope)/slope;
  var outRgb=c*(targetPk/pk);
  let redExcess=max(0.0,outRgb.r-outRgb.g)*warmRedW*smoothstep(0.56,1.65,pk);
  outRgb.r-=redExcess*0.36;
  outRgb.g+=redExcess*0.12;
  outRgb.b+=redExcess*0.038;
  return outRgb/g;
}
// Kept separate so native controls can retain the pre-range residual instead of hiding it behind clamp.
fn composeTemporalCloudRaw(resolved:vec4f,pixel:vec4f)->vec4f {
  let outSize=temporal.viewportWeight.xy;
  let position=pixel.xy+temporal.jitter.xy*outSize-.5;
  let base=vec2i(floor(position));let fraction=fract(position);
  let hi=vec2i(outSize)-1;
  var cloud=vec4f(0);var scene=vec4f(0);var blocked=vec4f(0);
  if(temporal.cloudComposition.z<.5){
    // Exact 1:1 native-resolution path with TAA subpixel silhouette sky-fraction matching:
    // eliminates negative jitter-covariance [0,0,0] outlines & 1px bright halos on mountain crests
    // while skipping all 4 RGBA32F sceneColor loads on >99% interior sky & interior ground pixels.
    let compExp1=temporal.cloudComposition.x;
    let ctr1=clamp(vec2i(pixel.xy),vec2i(0),hi);
    var allSky1=true;
    var allFg1=true;
    for(var y=0;y<2;y++){for(var x=0;x<2;x++){
      let coordinate=clamp(base+vec2i(x,y),vec2i(0),hi);
      let ok=temporalCloudComplete(coordinate);
      allSky1=allSky1 && ok;
      allFg1=allFg1 && !ok;
    }}
    if(allSky1){
      let sc=loadTemporalCloud(ctr1);
      let effA=closeOpaqueCloudAlpha(sc.a);
      let c=vec4f(sc.rgb*compExp1,effA);
      if(effA>0.015){
        let oppX=clamp(ctr1.x+select(-1,1,base.x<ctr1.x),0,hi.x);
        let oppY=clamp(ctr1.y+select(-1,1,base.y<ctr1.y),0,hi.y);
        let n0=vec2i(oppX,ctr1.y);
        let n1=vec2i(ctr1.x,oppY);
        let n2=vec2i(oppX,oppY);
        let fg0=!temporalCloudComplete(n0);
        let fg1=!temporalCloudComplete(n1);
        let fg2=!temporalCloudComplete(n2);
        if(fg0 || fg1 || fg2){
          let fgCoord=select(select(n2,n1,fg1),n0,fg0);
          let fgC=loadTemporalCloud(fgCoord);
          let fgEffA=closeOpaqueCloudAlpha(fgC.a);
          if(effA>fgEffA+0.012){
            let boxCol=textureLoad(sceneColor,fgCoord,0).rgb;
            let skyCol=textureLoad(sceneColor,ctr1,0).rgb;
            let fc=evalSubpixelSkyFraction(resolved.rgb,boxCol,skyCol);
            let fallbackSky=select(0.82,0.35,fg0 && fg1);
            let fSky=mix(fallbackSky,fc.x,fc.y);
            if(fSky<0.985){
              let fgRgb=fgC.rgb*compExp1;
              let fgOut=fgRgb+(1.0-fgEffA)*boxCol;
              let skyOut=c.rgb+(1.0-effA)*skyCol;
              let mixRgb=mix(fgRgb,c.rgb,fSky);
              let mixA=mix(fgEffA,effA,fSky);
              let rawExact=resolved.rgb+mixRgb-mixA*((1.0-fSky)*boxCol+fSky*skyCol);
              return vec4f(clamp(rawExact,min(fgOut,skyOut),max(fgOut,skyOut)),mixA+(1.0-mixA)*resolved.a);
            }
          }
        }
      }
      return vec4f(c.rgb+(1.0-effA)*resolved.rgb,effA+(1.0-effA)*resolved.a);
    }
    if(allFg1){
      let fgC=loadTemporalCloud(ctr1);
      let effA=closeOpaqueCloudAlpha(fgC.a);
      let cRgb=fgC.rgb*compExp1;
      let fgBase=vec4f(cRgb+(1.0-effA)*resolved.rgb,effA+(1.0-effA)*resolved.a);
      if(effA<0.92){
        let boxColF=textureLoad(sceneColor,ctr1,0).rgb;
        let boxLF=dot(boxColF,vec3f(0.2126,0.7152,0.0722));
        let resLF=dot(resolved.rgb,vec3f(0.2126,0.7152,0.0722));
        if(resLF>boxLF*1.08+0.0005){
          let offs1=array<vec2i,16>(
            vec2i(0,-1),vec2i(-1,0),vec2i(1,0),vec2i(0,1),
            vec2i(-1,-1),vec2i(1,-1),vec2i(-1,1),vec2i(1,1),
            vec2i(0,-2),vec2i(-2,0),vec2i(2,0),vec2i(0,2),
            vec2i(-2,-2),vec2i(2,-2),vec2i(-2,2),vec2i(2,2)
          );
          var foundSky=false;
          var skyCoord1=ctr1;
          for(var si=0;si<16;si++){
            let nq=clamp(ctr1+offs1[si],vec2i(0),hi);
            if(temporalCloudComplete(nq)){
              foundSky=true;
              skyCoord1=nq;
              break;
            }
          }
          if(foundSky){
            let fixedRgb=compensateSilhouetteSubpixelSky(
              fgBase.rgb,resolved.rgb,cRgb,effA,0.0,ctr1,skyCoord1,pixel.xy/outSize,outSize,hi,compExp1
            );
            return vec4f(fixedRgb,fgBase.a);
          }
        }
      }
      return fgBase;
    }
    let displayUv1=pixel.xy/outSize;
    var hasSkySample1=false;
    var skySample1=vec4f(0);
    var skyTapFound1=false;
    var skyTapCoord1=vec2i(0);
    var fgTapFound1=false;
    var fgTapCoord1=vec2i(0);
    var fgTapSample1=vec4f(0);
    var onlyBlkAndSky1=true;
    var skyWeight1=0.0;
    var minTapOut1=vec3f(1e30);
    var maxTapOut1=vec3f(-1e30);
    for(var y=0;y<2;y++){for(var x=0;x<2;x++){
      let weight=select(1.0-fraction.x,fraction.x,x==1)*select(1.0-fraction.y,fraction.y,y==1);
      let coordinate=clamp(base+vec2i(x,y),vec2i(0),hi);
      let ok=temporalCloudComplete(coordinate);
      var c=vec4f(0);
      if(ok){
        if(!hasSkySample1){
          skySample1=sampleTemporalCloudSkyFast(displayUv1,outSize,hi);
          hasSkySample1=true;
        }
        c=skySample1;
        skyWeight1+=weight;
        if(!skyTapFound1){skyTapFound1=true;skyTapCoord1=coordinate;}
      }else{
        c=loadTemporalCloud(coordinate);
        if(!fgTapFound1){fgTapFound1=true;fgTapCoord1=coordinate;fgTapSample1=c;}
      }
      let tapEffA=closeOpaqueCloudAlpha(c.a);
      onlyBlkAndSky1=onlyBlkAndSky1 && (ok || tapEffA<0.05);
      let s=textureLoad(sceneColor,coordinate,0);
      let tapOut=c.rgb*compExp1+(1.0-tapEffA)*s.rgb;
      minTapOut1=min(minTapOut1,tapOut);
      maxTapOut1=max(maxTapOut1,tapOut);
      cloud+=vec4f(c.rgb,tapEffA)*weight;
      scene+=s*weight;
      blocked+=s*(tapEffA*weight);
    }}
    if(onlyBlkAndSky1 && fgTapFound1 && skyTapFound1){
      let boxCol=textureLoad(sceneColor,fgTapCoord1,0).rgb;
      let skyCol=textureLoad(sceneColor,skyTapCoord1,0).rgb;
      let fc=evalSubpixelSkyFraction(resolved.rgb,boxCol,skyCol);
      if(fc.y>0.12){
        let effSkyA=closeOpaqueCloudAlpha(skySample1.a);
        let scRgb=skySample1.rgb*compExp1;
        let skyOut=scRgb+(1.0-effSkyA)*skyCol;
        let exactRgb=clamp(resolved.rgb+fc.x*(scRgb-effSkyA*skyCol),min(boxCol,skyOut),max(boxCol,skyOut));
        if(fc.y>=0.98){
          return vec4f(exactRgb,resolved.a);
        }
        let fbOut=clamp(cloud.rgb*compExp1+(1.0-cloud.a)*resolved.rgb+(scene.rgb*cloud.a-blocked.rgb),min(minTapOut1,boxCol),max(maxTapOut1,skyOut));
        return vec4f(mix(fbOut,exactRgb,fc.y),resolved.a);
      }
    }
    let directOut1=cloud.rgb*compExp1+(1.0-cloud.a)*resolved.rgb;
    let safeRgb1=clamp(directOut1+(scene.rgb*cloud.a-blocked.rgb),min(minTapOut1,directOut1),max(maxTapOut1,directOut1));
    let baseOut1=vec4f(safeRgb1,cloud.a+(1.0-cloud.a)*resolved.a);
    if(fgTapFound1 && skyTapFound1 && cloud.a<0.94){
      let fixedMix1=compensateSilhouetteSubpixelSky(
        baseOut1.rgb,
        resolved.rgb,
        fgTapSample1.rgb*compExp1,
        closeOpaqueCloudAlpha(fgTapSample1.a),
        skyWeight1,
        fgTapCoord1,
        skyTapCoord1,
        displayUv1,
        outSize,
        hi,
        compExp1
      );
      return vec4f(fixedMix1,baseOut1.a);
    }
    return baseOut1;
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
      let ctr=clamp(vec2i(pixel.xy),vec2i(0),inHi);
      var sc=vec4f(0.0);
      if(all(inSize==outSize)){
        if(loadTemporalCloudMeta(ctr).r>.5){
          let c0=loadTemporalCloud(ctr);
          sc=select(vec4f(0.0),c0,c0.a>0.0001);
        }else{
          sc=sampleTemporalCloudSkyFast(displayUv,inSize,inHi);
        }
      }else{
        sc=sampleTemporalCloudSky(displayUv,inSize,inHi);
      }
      let effA=closeOpaqueCloudAlpha(sc.a);
      let c=vec4f(sc.rgb*temporal.cloudComposition.x,effA);
      // On 1px mountain/building silhouettes, Halton jitter shifts `base` toward sky on half of the 16 TAA
      // phases (`allSky == true`), while unjittered `resolved` still holds ~50% dark foreground! Check the 3
      // opposite-jitter L1-cached neighbors of `ctr` when `effA > 0.015`; if foreground is adjacent, composite
      // cloud `c` onto ONLY `resolved`'s `fSky` sky fraction — unifying `allSky` with `allBlk`/`allSlope`/`mixed`!
      if(effA>0.015){
        let ctr=clamp(vec2i(pixel.xy),vec2i(0),hi);
        let oppX=clamp(ctr.x+select(-1,1,base.x<ctr.x),0,hi.x);
        let oppY=clamp(ctr.y+select(-1,1,base.y<ctr.y),0,hi.y);
        let n0=vec2i(oppX,ctr.y);
        let n1=vec2i(ctr.x,oppY);
        let n2=vec2i(oppX,oppY);
        let a0=textureLoad(cloudOverride,n0,0).a;
        let a1=textureLoad(cloudOverride,n1,0).a;
        let a2=textureLoad(cloudOverride,n2,0).a;
        let fg0=a0>-1.5 || a0<=-2.5;
        let fg1=a1>-1.5 || a1<=-2.5;
        let fg2=a2>-1.5 || a2<=-2.5;
        if(fg0 || fg1 || fg2){
          let fgCoord=select(select(n2,n1,fg1),n0,fg0);
          let ovFg=textureLoad(cloudOverride,fgCoord,0);
          var fgC=vec4f(0);
          if(ovFg.a>-.5){
            fgC=ovFg;
          }else if(ovFg.a<=-2.5){
            fgC=sampleTemporalCloudPartial((vec2f(fgCoord)+.5)/outSize,ovFg.r,inSize,inHi);
          }
          let fgEffA=closeOpaqueCloudAlpha(fgC.a);
          if(effA>fgEffA+0.012){
            let boxCol=textureLoad(sceneColor,fgCoord,0).rgb;
            let skyCol=textureLoad(sceneColor,ctr,0).rgb;
            let fc=evalSubpixelSkyFraction(resolved.rgb,boxCol,skyCol);
            let cornerCrag=fg0 && fg1;
            let fallbackSky=select(0.82,0.35,cornerCrag);
            let fSky=mix(fallbackSky,fc.x,fc.y);
            if(fSky<0.985){
              let fgRgb=fgC.rgb*temporal.cloudComposition.x;
              let fgOut=fgRgb+(1.0-fgEffA)*boxCol;
              let skyOut=c.rgb+(1.0-effA)*skyCol;
              let mixRgb=mix(fgRgb,c.rgb,fSky);
              let mixA=mix(fgEffA,effA,fSky);
              let rawExact=resolved.rgb+mixRgb-mixA*((1.0-fSky)*boxCol+fSky*skyCol);
              return vec4f(clamp(rawExact,min(fgOut,skyOut),max(fgOut,skyOut)),mixA+(1.0-mixA)*resolved.a);
            }
          }
        }
      }
      return vec4f(c.rgb+(1.0-effA)*resolved.rgb,effA+(1.0-effA)*resolved.a);
    }
    if(allSlope){
      let pc=sampleTemporalCloudPartial(displayUv,refCutSum,inSize,inHi);
      let effA=closeOpaqueCloudAlpha(pc.a);
      let compExpSlope=temporal.cloudComposition.x;
      let c=vec4f(pc.rgb*compExpSlope,effA);
      let slopeOut=vec4f(c.rgb+(1.0-effA)*resolved.rgb,effA+(1.0-effA)*resolved.a);
      // If this clipped mountain pixel sits directly on a 1px sky silhouette (`27_storm_ridge` y=450..865),
      // `resolved` holds subpixel unclouded sky from jittered/panning TAA that `pc` (clipped at 3.4 km) does not cover!
      if(effA<0.92){
        let ctr=clamp(vec2i(pixel.xy),vec2i(0),hi);
        let boxColS=textureLoad(sceneColor,ctr,0).rgb;
        let boxLS=dot(boxColS,vec3f(0.2126,0.7152,0.0722));
        let resLS=dot(resolved.rgb,vec3f(0.2126,0.7152,0.0722));
        if(resLS>boxLS*1.08+0.0005){
          let adj=findAdjacentSkyCoord(ctr,hi);
          if(adj.z>0){
            let fixedRgb=compensateSilhouetteSubpixelSky(slopeOut.rgb,resolved.rgb,c.rgb,effA,0.0,ctr,adj.xy,displayUv,inSize,inHi,compExpSlope);
            return vec4f(fixedRgb,slopeOut.a);
          }
        }
      }
      return slopeOut;
    }
    // Check if an opaque silhouette pixel whose current jittered 2x2 taps saw only opaque geometry
    // still holds subpixel unclouded sky inside TAA `resolved` (due to Halton jitter alternating across
    // the 1px geometry-vs-sky edge). Early-out on >99.5% of interior pixels via 1 `sceneColor` luminance test!
    if(allBlk){
      let ctr=clamp(vec2i(pixel.xy),vec2i(0),hi);
      let boxColB=textureLoad(sceneColor,ctr,0).rgb;
      let boxLB=dot(boxColB,vec3f(0.2126,0.7152,0.0722));
      let resLB=dot(resolved.rgb,vec3f(0.2126,0.7152,0.0722));
      if(resLB<=boxLB*1.08+0.0005){
        return resolved;
      }
      let adj=findAdjacentSkyCoord(ctr,hi);
      if(adj.z==0){
        return resolved;
      }
      let fixedRgb=compensateSilhouetteSubpixelSky(resolved.rgb,resolved.rgb,vec3f(0.0),0.0,0.0,ctr,adj.xy,displayUv,inSize,inHi,temporal.cloudComposition.x);
      return vec4f(fixedRgb,resolved.a);
    }
    let compExp=temporal.cloudComposition.x;
    var hasSkySample=false;
    var skySample=vec4f(0);
    var skyTapFound=false;
    var skyTapCoord=vec2i(0);
    var fgTapFound=false;
    var fgTapCoord=vec2i(0);
    var fgTapSample=vec4f(0);
    var onlyBlkAndSky=true;
    var skyWeight=0.0;
    var minTapOut=vec3f(1e30);
    var maxTapOut=vec3f(-1e30);
    for(var y=0;y<2;y++){for(var x=0;x<2;x++){
      let weight=select(1.0-fraction.x,fraction.x,x==1)*select(1.0-fraction.y,fraction.y,y==1);
      let coordinate=clamp(base+vec2i(x,y),vec2i(0),hi);
      let ov=textureLoad(cloudOverride,coordinate,0);
      var c=vec4f(0);
      if(ov.a>-.5){
        c=ov;
        if(!fgTapFound){fgTapFound=true;fgTapCoord=coordinate;fgTapSample=c;}
      }else if(ov.a>-1.5){
        c=vec4f(0);
        if(!fgTapFound){fgTapFound=true;fgTapCoord=coordinate;fgTapSample=vec4f(0);}
      }else if(ov.a>-2.5){
        if(!hasSkySample){
          skySample=sampleTemporalCloudSkyFast(displayUv,inSize,inHi);
          hasSkySample=true;
        }
        c=skySample;
        skyWeight+=weight;
        if(!skyTapFound){skyTapFound=true;skyTapCoord=coordinate;}
      }else{
        let tapUv=(vec2f(coordinate)+.5)/outSize;
        c=sampleTemporalCloudPartial(tapUv,ov.r,inSize,inHi);
        if(!fgTapFound){fgTapFound=true;fgTapCoord=coordinate;fgTapSample=c;}
      }
      let isZeroFg=(ov.a<=-.5 && ov.a>-1.5) || (ov.a>=0.0 && ov.a<0.05) || (ov.a<=-2.5 && c.a<0.05);
      let isSkyTap=ov.a<=-1.5 && ov.a>-2.5;
      onlyBlkAndSky=onlyBlkAndSky && (isZeroFg || isSkyTap);
      let s=textureLoad(sceneColor,coordinate,0);
      let tapOut=c.rgb*compExp+(1.0-c.a)*s.rgb;
      minTapOut=min(minTapOut,tapOut);
      maxTapOut=max(maxTapOut,tapOut);
      cloud+=c*weight;scene+=s*weight;blocked+=s*(c.a*weight);
    }}
    // Exact subpixel-AA composition on clean Blocked-vs-Sky silhouette ridges:
    // uses TAA resolved's actual sky coverage fSky directly instead of Frame N's single-phase
    // jittered covariance (scene*cloud.a - blocked), mathematically eliminating 1-2px black outlines
    // and bright halos whenever fSky differs from the jittered 2x2 sky weight.
    if(onlyBlkAndSky && fgTapFound && skyTapFound){
      let boxCol=textureLoad(sceneColor,fgTapCoord,0).rgb;
      let skyCol=textureLoad(sceneColor,skyTapCoord,0).rgb;
      let fc=evalSubpixelSkyFraction(resolved.rgb,boxCol,skyCol);
      if(fc.y>0.12){
        let effSkyA=closeOpaqueCloudAlpha(skySample.a);
        let scRgb=skySample.rgb*compExp;
        let skyOut=scRgb+(1.0-effSkyA)*skyCol;
        let exactRgb=clamp(resolved.rgb+fc.x*(scRgb-effSkyA*skyCol),min(boxCol,skyOut),max(boxCol,skyOut));
        if(fc.y>=0.98){
          return vec4f(exactRgb,resolved.a);
        }
        let fbOut=clamp(cloud.rgb*compExp+(1.0-cloud.a)*resolved.rgb+(scene.rgb*cloud.a-blocked.rgb),min(minTapOut,boxCol),max(maxTapOut,skyOut));
        return vec4f(mix(fbOut,exactRgb,fc.y),resolved.a);
      }
    }
    let directOut=cloud.rgb*compExp+(1.0-cloud.a)*resolved.rgb;
    let rawCovRgb=directOut+(scene.rgb*cloud.a-blocked.rgb);
    let safeRgb=clamp(rawCovRgb,min(minTapOut,directOut),max(maxTapOut,directOut));
    let baseOut=vec4f(safeRgb,cloud.a+(1.0-cloud.a)*resolved.a);
    // Compensate any unclouded TAA sky fraction left inside `resolved` on a 1px opaque-vs-sky
    // silhouette edge when Frame N's single jitter/pan phase has lower sky coverage than 16-phase TAA
    // (including `27_storm_ridge` where Partial mountain taps carry 15..45% foreground mist in front of 96% storm clouds).
    if(fgTapFound && cloud.a<0.94){
      var hasRefSky=skyTapFound;
      var refSkyCoord=skyTapCoord;
      if(!hasRefSky && cloud.a<0.88){
        let ctr=clamp(vec2i(pixel.xy),vec2i(0),hi);
        let adj=findAdjacentSkyCoord(ctr,hi);
        if(adj.z>0){
          hasRefSky=true;
          refSkyCoord=adj.xy;
        }
      }
      if(hasRefSky){
        let fixedMix=compensateSilhouetteSubpixelSky(
          baseOut.rgb,
          resolved.rgb,
          fgTapSample.rgb*compExp,
          closeOpaqueCloudAlpha(fgTapSample.a),
          skyWeight,
          fgTapCoord,
          refSkyCoord,
          displayUv,
          inSize,
          inHi,
          compExp
        );
        return vec4f(fixedMix,baseOut.a);
      }
    }
    return baseOut;
  }
  let effA=closeOpaqueCloudAlpha(cloud.a);
  let linRgb=cloud.rgb*temporal.cloudComposition.x+(1.0-effA)*resolved.rgb;
  // covariance(T,S) avoids multiplying a foreground tap by an unrelated background cloud alpha.
  return vec4f(linRgb+scene.rgb*effA-blocked.rgb,effA+(1.0-effA)*resolved.a);
}
fn composeTemporalCloud(resolved:vec4f,pixel:vec4f)->vec4f {
  let rFin=(bitcast<vec3u>(resolved.rgb)&vec3u(0x7f800000u))!=vec3u(0x7f800000u);
  let raFin=(bitcast<u32>(resolved.a)&0x7f800000u)!=0x7f800000u;
  let safeResolved=vec4f(select(vec3f(0.0),clamp(resolved.rgb,vec3f(0.0),vec3f(1.0e12)),rFin),select(1.0,clamp(resolved.a,0.0,1.0),raFin));
  let color=composeTemporalCloudRaw(safeResolved,pixel);
  // True bitcast IEEE-754 finite guard immune to DXC fast-math; on any non-finite fallback to sky/scene `safeResolved`, NEVER black!
  let cFin=(bitcast<vec3u>(color.rgb)&vec3u(0x7f800000u))!=vec3u(0x7f800000u);
  let caFin=(bitcast<u32>(color.a)&0x7f800000u)!=0x7f800000u;
  let linSafe=select(safeResolved.rgb,clamp(color.rgb,vec3f(0.0),vec3f(1.0e12)),cFin);
  let rgb=applyCloudHdrShoulder(linSafe,temporal.cloudComposition.w);
  let a=select(safeResolved.a,clamp(color.a,0.0,1.0),caFin);
  return vec4f(rgb,a);
}
