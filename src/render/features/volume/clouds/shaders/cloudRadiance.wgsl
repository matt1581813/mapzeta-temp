// Fixed fork createMarchClouds/createMarchOpticalDepth,MIT,2024 Shota Matsuda.
// Geometry and coefficients are mapped m / mapped m^-1. L is unexposed RGB.
struct CloudSecondaryDepth {opticalDepth:f32,rayDistance:f32,exitExtinction:f32}
fn cloudSecondaryOpticalDepth(origin:CloudPosition,direction:vec3f,maxIterations:i32,mip:f32,jitter:f32,column:vec4f,liquid:bool)->CloudSecondaryDepth {
 if(maxIterations==0){return CloudSecondaryDepth(0,0,0);}
 let first=f32(maxIterations+1);let nearCount=i32(max(1.0,mip*(1.0-first)+first-jitter));
 let observerHeight=cloudCoordinates.rows[1].w;
 let orbital=smoothstep(.70,2.25,mip);
 let lowObserver=cloudFieldOrdinaryGlobal()&&observerHeight<22000.0;
 let nearOrdinary=lowObserver&&mip<1.25;
 // The ordinary atlas handles long-range occlusion. Resolve additional local
 // probes where direct sunlight crosses the sculpted liquid volume.
 let liquidProbe=nearOrdinary&&liquid;
 let ordinaryCount=select(1,min(4,maxIterations),liquidProbe);
 let count=select(select(nearCount,3,mip>=1.25||observerHeight>=22000.0),ordinaryCount,lowObserver);
 // Near the observer a secondary ray spans a small fraction of a weather
 // texel. Keep its exact 3D sample positions and reuse the horizontal column.
 let sharedColumn=nearOrdinary||(cloudUsesGlobalMap()&&mip<.8&&observerHeight<14000.0);
 let layers=cloudFieldLayers();
 let nearStep=cloudRadiance.rows[7].w/f32(count);
 var step=mix(select(nearStep,nearStep*1.95,nearOrdinary&&count==1),max(90.0,(layers.y-layers.x)*.085),orbital);
 // Resolve the neighbouring sunlit lobe and the deck above it before
 // using the shadow atlas for the remainder of the column.
 if(liquidProbe){step=max(step,240.0/f32(count))/max(.35,dot(direction,normalize(origin.high+origin.low)));}
 var depth=0.0;var distance=0.0;var exitExtinction=0.0;
 // Suppress per-pixel stochastic jitter on smooth orbital sun-march steps to prevent sandpaper grain.
 let secSmooth=max(orbital*.94,smoothstep(14000.0,28000.0,observerHeight)*.78);
 let secJitter=select(select(jitter,mix(jitter,.5,secSmooth),cloudUsesGlobalMap()),mix(.44,.66,jitter),nearOrdinary);
 var next=step*secJitter;
 for(var i=0;i<count;i++){
  distance=next;
  let position=cloudPositionOffset(origin,direction,distance);
  let point=cloudFieldOpticalPoint(position);
  var weather:CloudWeatherSample;
  if(sharedColumn){weather=cloudFieldColumnWeather(point,mip,column);}
  else{weather=cloudFieldWeather(point,mip);}
  exitExtinction=0.0;
  if(weather.cyclone.x>0.0||any(weather.density>vec4f(0))){
   let media=cloudFieldSunMedia(position,weather,point,mip,jitter);
   depth+=media.extinction*step;
   exitExtinction=media.extinction;
  }
  next+=step;
  step*=cloudRadiance.rows[8].x;
 }
 return CloudSecondaryDepth(depth,distance,exitExtinction);
}
struct CloudLightCache {groundSun:vec3f,groundSky:vec3f,minSun:vec3f,minSky:vec3f,maxSun:vec3f,maxSky:vec3f}
fn cloudMakeLightCache(observerNormal:vec3f,observerHeight:f32,light:vec4f,color:vec4f)->CloudLightCache {
 let p=cloudFieldLayers();let position=observerNormal*((p.w+observerHeight)*.001);
 let ground=cloudSplitOneLight(position,observerHeight*.001,observerNormal,true,light,color);
 let lo=cloudSplitOneLight(observerNormal*((p.w+p.x)*.001),p.x*.001,observerNormal,true,light,color);
 let hi=cloudSplitOneLight(observerNormal*((p.w+p.y)*.001),p.y*.001,observerNormal,true,light,color);
 return CloudLightCache(ground.direct,ground.indirect,lo.direct,lo.indirect,hi.direct,hi.indirect);
}
fn cloudRadianceOneLight(position:CloudPosition,point:CloudWorldPoint,direction:vec3f,weather:CloudWeatherSample,media:CloudMediaSample,mip:f32,jitter:f32,light:vec4f,color:vec4f,lightIndex:u32,cache:CloudLightCache,groundDepth:f32,screenCoordinate:vec2f,column:vec4f,nearGlobal:bool)->vec3f {
 // Zero physical contribution must not incur phase,secondary march or BSM.
 if(light.w==0.0){return vec3f(0);}
 let p=cloudRadiance.rows;let layers=cloudFieldLayers();let normal=point.normal;
 var lighting=CloudSplitLight(vec3f(0),vec3f(0));
 if(p[4].z!=0.0&&(!nearGlobal||mip>=1.8)){lighting=cloudSplitOneLight(normal*((layers.w+point.height)*.001),point.height*.001,normal,true,light,color);}
 else {let alpha=clamp((point.height-layers.x)/(layers.y-layers.x),0.0,1.0);lighting=CloudSplitLight(mix(cache.minSun,cache.maxSun,alpha),mix(cache.minSky,cache.maxSky,alpha));}
 let sunHeight=dot(light.xyz,normal);
 if(cloudUsesGlobalMap()&&color.w>.5){
  lighting.indirect*=smoothstep(-.24,-.062,sunHeight);
 }
 var L=vec3f(0);
 if(any(lighting.direct>vec3f(0))){
  let liquid=nearGlobal&&cloudSatelliteLiquidAt(point.height);
  var opticalDepth=0.0;
  var remainingDepth=0.0;
  var rayDistance=0.0;
  // Thin translucent high-altitude cirrus never casts strong 3D self-shadows; skip secondary probe.
  let skipThinCirrus=nearGlobal&&media.extinction<.0008&&point.height>6500.0;
  if(!skipThinCirrus){
   let marched=cloudSecondaryOpticalDepth(position,light.xyz,i32(p[1].w),mip,jitter,column,liquid);
   opticalDepth=marched.opticalDepth;
   rayDistance=marched.rayDistance;
   if(nearGlobal&&mip<1.4){
    let remTop=dot((vec4f(1.0)-weather.heightFraction)*cloudFieldLayerThickness(),media.weight);
    remainingDepth=media.extinction*remTop*.24*(1.0-smoothstep(.5,1.4,mip))/max(.28,sunHeight);
    if(liquid&&mip<1.25){
     let beyond=max(0.0,remTop/max(.28,sunHeight)-rayDistance);
     // Once the sun ray has emerged from a crown, only the shadow atlas
     // accounts for distant clouds. Extending the eye sample darkens exposed rims.
     let resolve=(1.0-smoothstep(.55,2.0,mip))*(1.0-smoothstep(6000.0,18000.0,cloudCoordinates.rows[1].w));
     let tail=mix(media.extinction,min(media.extinction,marched.exitExtinction),resolve);
     remainingDepth=tail*beyond*.24*(1.0-smoothstep(.5,1.4,mip));
    }
   }
  }
  let localShadow=cloudFieldLocalShadowWeight();
  if(localShadow>0.0&&p[5].y!=0.0&&point.height<layers.z){
   let shadowFilterRadius=p[5].z*clamp((sunHeight-.1)/(-.1),0.0,1.0);
   // Both estimates cover the column beyond the near sun probe. The atlas
   // already subtracts rayDistance; retain the canopy estimate as a fallback.
   remainingDepth=max(remainingDepth,localShadow*cloudSampleShadowOpticalDepth(position,point,light.xyz,lightIndex,rayDistance,shadowFilterRadius,jitter,screenCoordinate,true));
  }
  var relief=vec2f(0,1);
  if(lightIndex==0u&&!skipThinCirrus){relief=cloudGlobalRelief(point,light.xyz,mip);}
  let tau=opticalDepth+remainingDepth+relief.x;
  var scatter=cloudMultipleScattering(tau,dot(light.xyz,direction));
  if(cloudUsesGlobalMap()){
   // Approximate the diffuse escape of higher scattering orders on the
   // upper face of a high-albedo deck with a C-infinity smooth transition
   // across horizontal viewElevation=0 (zero horizon crease line inside a hurricane eye!).
   let viewElevation=-dot(normal,direction);
   let upperBlend=smoothstep(-.22,.28,viewElevation);
   let orbitEscape=smoothstep(.45,1.8,mip);
   let upperAmp=pow(max(0.0,viewElevation),.42);
   let lowerAmp=sqrt(max(0.0,-viewElevation));
   let rawEscape=.35*upperAmp*exp(-.18*tau)+.13*lowerAmp*exp(-.25*tau);
   let smoothEscape=mix(.13*exp(-.25*tau),.33*exp(-.18*tau),upperBlend)*mix(.58,1.0,abs(viewElevation));
   let sunFacing=mix(.34,1.0,pow(max(0.0,sunHeight),.45));
   let heightLift=mix(.74,1.14,dot(weather.heightFraction,media.weight));
   let cycloneWeight=select(0.0,media.weight.z,weather.cyclone.x>0.0);
   let cycloneAO=pow(clamp(weather.cyclone.z,.08,1.0),1.35);
   let cycloneReliefScale=mix(1.0,mix(.14,.86,cycloneAO)*exp(-.32*tau),cycloneWeight);
   let nearEscape=mix(.63,1.0,smoothstep(.5,2.1,mip));
   scatter+=sunFacing*heightLift*mix(smoothEscape,rawEscape,orbitEscape)*cycloneReliefScale*select(1.0,nearEscape,nearGlobal);
  }
  if(cloudFieldOrdinaryGlobal()){
   // Diffuse sunlight transmitted through the liquid layers is isotropic. Use
   // the sample's depth within those layers even when looking along the horizon.
   let lowerLiquid=dot(media.weight.xy,vec2f(1)-smoothstep(vec2f(.25),vec2f(.75),weather.heightFraction.xy));
   let sigmaS=cloudParameters.rows[13].w;
   if(lowerLiquid>0.0 && sunHeight>0.0 && sigmaS>0.0){
    let columnTau=sunHeight*tau;
    // Use the material's absorption directly. On a conservative liquid a GPU
    // reciprocal can round scattering/extinction above one before the square root.
    let sigmaA=cloudParameters.rows[14].w;
    let absorption=sigmaA/(sigmaS+sigmaA);
    // Liquid droplet transport anisotropy g=0.85. Two-stream slab transmission
    // falls algebraically with transport depth for nearly conservative scatter.
    let transportTau=columnTau*(.15+.85*absorption);
    // Daylight look for the shaded liquid deck. Lift diffuse midtones while
    // retaining unit transmission at zero depth and zero at infinite depth.
    let daylight=select(0.0,smoothstep(.08,.50,sunHeight),color.w>.5);
    let lift=mix(1.0,3.0,daylight);
    let diffuse=sunHeight*CLOUD_INV_PI*lift/(lift+.75*transportTau)
     *exp(-sqrt(3.0*absorption*columnTau*transportTau));
    // The finite orders and the slab describe the same incident solar flux.
    let bulk=smoothstep(1.0,4.0,transportTau)*max(0.0,diffuse-scatter);
    var transmitted=bulk;
    if(liquid&&color.w>.5){
     // P(two or more collisions) turns on diffuse transmission continuously:
     // a modestly thick liquid deck already redirects daylight into its shadow.
     let multi=(1.0-(1.0+tau)*exp(-tau))*(1.0-exp(-1.6*transportTau));
     let slab=sunHeight*CLOUD_INV_PI/(1.0+.75*transportTau)
      *exp(-sqrt(3.0*absorption*columnTau*transportTau));
     let local=(1.0-smoothstep(9000.0,22000.0,cloudCoordinates.rows[1].w))*daylight;
     transmitted=mix(bulk,multi*max(0.0,slab-scatter),local);
    }
    scatter+=lowerLiquid*transmitted;
   }
  }
  L=lighting.direct*scatter*relief.y;
 }
 if(p[4].w!=0.0&&point.height<layers.z&&mip<.5){
  var ground=CloudSplitLight(cache.groundSun,cache.groundSky);
  if(p[4].z!=0.0&&!nearGlobal){ground=cloudSplitOneLight(normal*(layers.w*.001),0.0,normal,false,light,color);}
  // Original empirical albedo .3 and isotropic bounce 1/(4pi),not a GI solve.
  let bounce=(ground.indirect+(1.0-cloudParameters.rows[15].w)*ground.direct)*(.3*CLOUD_INV_PI)*exp(-groundDepth);
  L+=bounce*CLOUD_INV_PI4*p[2].z;
 }
 let cycloneMask=select(0.0,media.weight.z,weather.cyclone.x>0.0);
 let gradient=mix(dot(weather.heightFraction*.5+.5,media.weight),.5+.5*weather.cyclone.w,cycloneMask);
 // Subtle atmospheric storm-indigo shadow tint inside deep recessed vortex canyons (unit on Phase A clouds).
 let cavityTint=mix(vec3f(1.0),mix(vec3f(.76,.85,1.08),vec3f(1.0),clamp(weather.cyclone.z,0.0,1.0)),cycloneMask);
 // lighting.indirect is the explicit fork2pi*E_sky heuristic; apply 1/(4pi) once.
 let nearMix=select(0.0,(1.0-smoothstep(.40,1.65,mip))*(1.0-smoothstep(9000.0,22000.0,cloudCoordinates.rows[1].w)),cloudFieldOrdinaryGlobal());
 let skyTint=mix(vec3f(1.0),vec3f(.76,.86,1.0),nearMix*(1.0-.45*gradient));
 L+=lighting.indirect*CLOUD_INV_PI4*gradient*p[2].y*media.ambient*cavityTint*skyTint;
 return L;
}
 // regional-sea-view-begin
struct CloudSeaLight {
 phase:f32,
 cosine:f32,
 highSun:f32,
 daylight:f32,
}

fn cloudSeaLightForRay(light:vec4f,direction:vec3f,normal:vec3f)->CloudSeaLight {
 let elevation=dot(normal,light.xyz);
 let daylight=smoothstep(.05,.17,elevation);
 let highSun=smoothstep(.18,.45,elevation);
 let cosine=clamp(dot(direction,light.xyz),-1.0,1.0);
 let phase=cloudRegionalSeaPhase(cosine,mix(.79,.24,daylight*(1.0-highSun)));
 return CloudSeaLight(phase,cosine,highSun,daylight);
}

fn cloudSeaIrradiance(cache:CloudLightCache,heightMix:f32)->CloudSplitLight {
 return CloudSplitLight(mix(cache.minSun,cache.maxSun,heightMix),mix(cache.minSky,cache.maxSky,heightMix));
}

fn cloudSeaOneLight(cache:CloudLightCache,light:CloudSeaLight,irradiance:CloudSplitLight,
                    optical:vec4f,sunDepth:vec2f,profile:vec2f,height01:f32)->vec3f {
 let p=cloudRadiance.rows;
 let solar=cloudRegionalSeaSunScatter(
  sunDepth,profile.x,profile.y,optical.a,light.phase,
  smoothstep(.88,.995,light.cosine),saturate(light.cosine*1.11111)
 );
 let skyT=.12+.88*exp(-mix(.65,.55,light.highSun)*optical.g);
 let skyFloor=mix(.20,mix(.09,.32,light.highSun),light.daylight);
 let heightGain=mix(mix(.32,.73,light.highSun),1.22,smoothstep(.08,.64,height01));
 let skyVis=(1.0-.72*profile.x)*optical.a;
 let lowDaylight=light.daylight*(1.0-light.highSun);
 let tint=mix(vec3f(1),vec3f(.67,1.16,1.56),lowDaylight);
 let valleyTint=mix(vec3f(1),vec3f(.76,.88,1.06),lowDaylight*(1.0-skyVis));
 let ambient=irradiance.indirect*heightGain*mix(skyFloor,1.0,skyVis*skyT)*p[2].y*tint*valleyTint;
 var bounce=vec3f(0);
 if(p[4].w!=0.0){
  bounce=(cache.groundSky+(1.0-cloudParameters.rows[15].w)*cache.groundSun)
   *(.3*CLOUD_INV_PI)*exp(-optical.b*.75)*p[2].z;
 }
 // Align Stage 2 4pi*HG solar & sky scatter to MapZeta's Bruneton multiple-scattering deck luminance.
 return (irradiance.direct*solar*3.05+ambient*1.45+bounce*1.35)*CLOUD_INV_PI4;
}

fn cloudSeaCirrusLight(irradiance:CloudSplitLight,light:CloudSeaLight)->vec3f {
 let tint=mix(vec3f(1),vec3f(.67,1.16,1.56),light.daylight*(1.0-light.highSun));
 return mix(irradiance.indirect*tint*.82*cloudRadiance.rows[2].y,irradiance.direct*(.28+.14*light.phase)*2.2,.42)*CLOUD_INV_PI4;
}

fn cloudSeaSphereHits(entryHeight:f32,radialCosine:f32,planetR:f32,h:f32)->vec2f {
 let b=.5*radialCosine;
 let c=(entryHeight-h)*(2.0*planetR+entryHeight+h);
 let disc=b*b-c;
 if(disc<=0.0){return vec2f(1e20,-1e20);}
 let s=sqrt(disc);
 let q=-b-select(-s,s,b>=0.0);
 let other=c/q;
 return vec2f(min(q,other),max(q,other));
}

fn cloudSeaCirrusSpan(entryHeight:f32,radialCosine:f32,planetR:f32,extent:f32)->vec2f {
 let outer=cloudSeaSphereHits(entryHeight,radialCosine,planetR,8000.0);
 let inner=cloudSeaSphereHits(entryHeight,radialCosine,planetR,7500.0);
 let a=max(0.0,outer.x);
 let b=min(extent,outer.y);
 if(b<=a){return vec2f(0.0);}
 if(inner.x>=inner.y){return vec2f(a,b);}
 let s0=vec2f(a,min(b,inner.x));
 let s1=vec2f(max(a,inner.y),b);
 return select(s1,s0,s0.y>s0.x);
}

fn cloudSeaShellSegments(entryHeight:f32,radialCosine:f32,planetR:f32,lowH:f32,highH:f32,limit:f32)->vec4f {
 let outer=cloudSeaSphereHits(entryHeight,radialCosine,planetR,highH);
 let inner=cloudSeaSphereHits(entryHeight,radialCosine,planetR,lowH);
 let a=max(0.0,outer.x);
 let b=min(limit,outer.y);
 if(b<=a){return vec4f(0.0);}
 if(inner.x>=inner.y){return vec4f(a,b,0.0,0.0);}
 return vec4f(a,min(b,inner.x),max(a,inner.y),b);
}

fn cloudSeaFastColumn(normal:vec3f,mip:f32)->vec4f {
 if(cloudRegionalSea.seaInfo.y<=0.0){return vec4f(1.0);}
 let lod=max(.36,mip+cloudGlobalMap.geometry.y);
 return cloudGlobalLayers(cloudGlobalCoverage(cloudApplyGlobalDrift(normal),cloudCoordinates.rows[0].xyz,lod));
}

struct CloudSeaMarchState {L:vec3f,T:f32,weighted:f32,weights:f32,frontWeight:f32,samples:u32}

// Dedicated tight-step Stage-2-style cumulus sea march (28-36 m near steps -> zero horizontal slicing,
// continuous bilinear globalMap modulation -> zero 820 m cliff cutoffs, exact SDF skip -> fast GPU).
fn cloudSeaMarchSegment(
 stateIn:CloudSeaMarchState,interval:vec2f,direction:vec3f,radialOrigin:vec3f,
 entryHeight:f32,entryRadius:f32,radialCosine:f32,relEnu0:vec3f,dirEnu:vec3f,relDistCoeff:vec2f,
 seaBand:vec2f,seaLayerMix:vec2f,seaAlbedos:f32,observerHeight:f32,observerRadius:f32,planetRadius:f32,
 rayStartTexelsPerPixel:f32,footprintSlope:f32,jitter:f32,stopT:f32,
 cacheA:CloudLightCache,seaLightA:CloudSeaLight,lightA:vec4f,lightB:vec4f,colorB:vec4f,hasMoon:bool
)->CloudSeaMarchState {
 var st=stateIn;
 let width=interval.y-interval.x;
 if(width<=0.0||st.T<=stopT){return st;}
 let count=clamp(ceil(width/52.0),1.0,74.0);
 let a=min(40.0,width/count);
 let b=max(0.0,(width/count-a)/count);
 let sdfEnabled=cloudRegionalSea.controls.x>.5;
 let shellScale=min(1.0,(seaBand.y-seaBand.x)/1600.0);
 let shadowJitter=mix(.23,.77,fract(jitter+.618034));
 let sun=cloudRegionalSea.sunLocal.xyz;
 let sunStep=sun*vec3f(vec2f(cloudRegionalSea.detailPhase.z),cloudRegionalSea.shell.y);
 let noiseStep=sun*vec3f(vec2f(cloudRegionalSea.detailPhase.w),1.0/512.0);
 let detailDenom=512.0*cloudParameters.rows[13].x;
 let extMul=cloudRegionalSea.seaInfo.w*cloudRegionalSea.seaInfo.z;
 let microMul=cloudRegionalSea.controls.z*cloudRegionalSea.seaInfo.z;
 let minExt=max(cloudRadiance.rows[1].y,.0003);
 var col=vec4f(1.0);
 var colDist=-1000.0;
 var i=0.0;
 while(i<count&&st.T>stopT){
  let start=i*(a+b*i);
  let step=a+b*(2.0*i+1.0);
  // Full [0,1) STBN jitter integrates uniformly across 16 TAA frames with zero Venetian-blind step banding.
  let localDist=start+jitter*step;
  let sampleDistance=interval.x+localDist;
  let rayDistance=sqrt(max(0.0,fma(sampleDistance,relDistCoeff.y+sampleDistance,relDistCoeff.x)));
  if(rayDistance>=95000.0){break;}
  let delta=sampleDistance*(radialCosine+sampleDistance);
  let radius=sqrt(fma(entryRadius,entryRadius,delta));
  let invRadius=1.0/radius;
  let h=entryHeight+delta/(radius+entryRadius);
  let normalZ=(radialOrigin.z+direction.z*sampleDistance)*invRadius;
  let seaWeight=cloudRegionalSeaFade(55000.0,95000.0,rayDistance)*cloudRegionalSeaFade(.961,.988,abs(normalZ));
  if(seaWeight<=0.0||h<seaBand.x||h>seaBand.y){i+=1.0;continue;}
  let enu=relEnu0+dirEnu*sampleDistance;
  let coords=cloudRegionalSeaFastCoords(enu.x,enu.y,enu.z,h,observerRadius,planetRadius);
  let rawModel=textureSampleLevel(cloudSeaModeling,cloudSeaSampler,coords.uvw,0.0);
  if(rawModel.r<=1e-4||rawModel.b<=.0032){
   if(sdfEnabled){
    let clearance=.94*cloudRegionalSeaDecodeSdf(rawModel.a)*shellScale;
    if(clearance>step*1.35){
     let safeEnd=min(width,localDist+clearance);
     let jumped=floor(2.0*safeEnd/(a+sqrt(a*a+4.0*b*safeEnd)));
     i=max(i+1.0,jumped);
     continue;
    }
   }
   i+=1.0;
   continue;
  }
  if(sampleDistance-colDist>=240.0){
   let mip=log2(max(1.0,rayStartTexelsPerPixel+sampleDistance*footprintSlope));
   let normal=fma(direction,vec3f(sampleDistance),radialOrigin)*invRadius;
   col=cloudSeaFastColumn(normal,mip);
   colDist=sampleDistance;
  }
  let model=cloudRegionalSeaModulateModel(rawModel.rgb,col);
  if(model.r>1e-4&&model.b>.0032){
   let footprint=(rayStartTexelsPerPixel+sampleDistance*footprintSlope)/detailDenom;
   let detailLod=max(0.0,log2(1.0+footprint)-1.05);
   let detailNoise=cloudRegionalSeaSampleDetail(coords.detailUvw,detailLod,rayDistance);
   let seaDensity=model.a*cloudRegionalSeaDetailDensity(model.rgb,detailNoise,rayDistance);
   let nearRamp=1.0-exp(-.045*rayDistance);
   let eyeFade=nearRamp*mix(.045,1.0,smoothstep(52.0,190.0,rayDistance));
   let thinExt=mix(1.58,1.0,smoothstep(.13,.45,model.b));
   let seaExt=seaDensity*eyeFade*thinExt*extMul*seaWeight;
   if(seaExt>minExt){
    var optical=textureSampleLevel(cloudSeaLighting,cloudSeaSampler,coords.uvw,0.0);
    optical=vec4f(optical.rgb*mix(.55,1.0,model.a),optical.a);
    var sunDepth=vec2f(optical.r);
    if(lightA.w>0.0&&microMul>0.0&&st.T>.28){
     if(rayDistance>30.0&&rayDistance<1600.0&&optical.r<6.0){
      let fidelity=smoothstep(.28,.54,st.T)*smoothstep(30.0,105.0,rayDistance)
       *(1.0-smoothstep(1200.0,1600.0,rayDistance));
      let microWeight=(1.0-smoothstep(3.8,6.0,optical.r))*smoothstep(.28,.38,st.T)
       *smoothstep(30.0,85.0,rayDistance)*(1.0-smoothstep(1150.0,1600.0,rayDistance));
      let metres=cloudRegionalSeaNearSunDepth(coords.uvw,coords.detailUvw,sunStep,noiseStep,
       rayDistance,detailLod+.25,shadowJitter,fidelity,col);
      sunDepth+=metres*microMul*vec2f(1.0,.35)*microWeight;
     }else if(rayDistance>=1600.0&&rayDistance<7200.0&&optical.r<4.6&&st.T>.40){
      let midWeight=(1.0-smoothstep(4800.0,7200.0,rayDistance))*(1.0-smoothstep(2.8,4.6,optical.r))
       *smoothstep(.40,.58,st.T);
      let metres=cloudRegionalSeaMidSunDepth(model,coords.detailUvw,noiseStep,rayDistance,detailLod);
      sunDepth+=metres*microMul*vec2f(1.0,.32)*midWeight;
     }
    }
    let heightMix=saturate((h-seaLayerMix.x)*seaLayerMix.y);
    let profile=vec2f(model.r*model.b,seaDensity);
    var seaRadiance=vec3f(0);
    if(lightA.w>0.0){
     seaRadiance=cloudSeaOneLight(cacheA,seaLightA,cloudSeaIrradiance(cacheA,heightMix),
      optical,sunDepth,profile,coords.uvw.z);
    }
    if(hasMoon){
     let normal=fma(direction,vec3f(sampleDistance),radialOrigin)*invRadius;
     let cacheB=cloudMakeLightCache(cloudCoordinates.rows[3].xyz,observerHeight,lightB,colorB);
     let lunarDepth=optical.g/max(.25,dot(lightB.xyz,normal));
     seaRadiance+=cloudSeaOneLight(cacheB,cloudSeaLightForRay(lightB,direction,cloudCoordinates.rows[3].xyz),
      cloudSeaIrradiance(cacheB,heightMix),optical,vec2f(lunarDepth),profile,coords.uvw.z);
    }
    let segT=exp(-seaExt*step);
    let weight=st.T*(1.0-segT);
    st.L+=seaRadiance*(seaAlbedos*weight);
    st.T*=segT;
    let fw=st.frontWeight*(1.0-segT);
    st.frontWeight*=segT;
    st.weighted+=sampleDistance*fw;
    st.weights+=fw;
    st.samples++;
   }
  }
  i+=1.0;
 }
 return st;
}

// Directional conservative vertical bound so entering rays jump freely across empty air.
fn cloudSeaSafeJump(point:CloudWorldPoint,direction:vec3f,clearance:f32,band:vec2f,
                    rayDistance:f32,remaining:f32,column:vec4f)->f32 {
 let height=point.height;
 let radius=cloudCoordinates.rows[0].w;
 let radial=dot(point.normal,direction);
 let maxUpSlope=radial+.5*clearance/radius;
 var upLimit=select(1e9,max(0.0,band.y-height)/max(maxUpSlope,1e-5),maxUpSlope>0.0);
 if(column.y>.001&&height<1850.0&&maxUpSlope>0.0){
  upLimit=min(upLimit,max(0.0,1850.0-height)/max(maxUpSlope,1e-5));
 }
 let downLimit=select(1e9,max(0.0,height-band.x)/max(-radial,1e-5),radial<0.0);
 var jump=min(clearance,min(upLimit,downLimit));
 for(var i=2u;i<4u;i++){
  let lo=cloudGlobalMap.lower[i];
  let hi=cloudGlobalMap.upper[i];
  if(hi>lo){
   let dVert=max(lo-height,height-hi);
   if(dVert<=0.0){return 0.0;}
   jump=min(jump,dVert/max(abs(radial)+clearance/radius,1e-5));
  }
 }
 if(cloudHasCyclones()){
  for(var i=0u;i<u32(cloudCyclones.volumeInfo.x);i++){
   let bounds=cloudCyclones.cyclones[i].bounds;
   let dVert=max(bounds.x-height,height-bounds.y);
   if(dVert<=0.0){return 0.0;}
   jump=min(jump,dVert/max(abs(radial)+clearance/radius,1e-5));
  }
 }
 let polarLimit=(.961-abs(point.normal.z))*(.5*radius);
 return min(jump,min(polarLimit,min(55000.0-rayDistance,remaining)));
}

 // regional-sea-view-end
struct CloudRadianceResult {luminance:vec3f,opacity:f32,frontDistance:f32,transmittance:f32,samples:u32}
fn cloudMarchRadiance(origin:CloudPosition,direction:vec3f,nearFar:vec2f,jitter:f32,rayStartTexelsPerPixel:f32,screenCoordinate:vec2f)->CloudRadianceResult {
 return cloudMarchRadianceWithFootprint(origin,direction,nearFar,jitter,rayStartTexelsPerPixel,screenCoordinate,0.0);
}
fn cloudMarchRadianceWithFootprint(origin:CloudPosition,direction:vec3f,nearFar:vec2f,jitter:f32,rayStartTexelsPerPixel:f32,screenCoordinate:vec2f,texelsPerMetre:f32)->CloudRadianceResult {
 let p=cloudRadiance.rows;let lightA=atmosphere.sunDirectionLux;let lightB=atmosphere.moonDirectionLux;
 let colorA=atmosphere.sunColor;let colorB=atmosphere.moonColor;
 let extent=nearFar.y-nearFar.x;
 let global=cloudUsesGlobalMap();
 let observerHeight=cloudCoordinates.rows[1].w;
 let ordinaryNear=cloudFieldOrdinaryGlobal()&&observerHeight<22000.0;
 var seaObsFade=0.0;
 // regional-sea-view-begin
 seaObsFade=select(0.0,cloudRegionalSeaFade(10000.0,22000.0,observerHeight),cloudHasRegionalSea()&&global);
 // regional-sea-view-end
 let initialMip=log2(max(1.0,rayStartTexelsPerPixel));
 if(global&&cloudGlobalEmptySegment(origin,direction,extent,initialMip)){
  return CloudRadianceResult(vec3f(0),0.0,-1.0,1.0,0u);
 }
 var cacheA=CloudLightCache(vec3f(0),vec3f(0),vec3f(0),vec3f(0),vec3f(0),vec3f(0));
 if(p[4].z==0.0||ordinaryNear||seaObsFade>0.0){
  // Anchor irradiance at the actual camera, where the near field shares the same local sky.
  let normal=cloudCoordinates.rows[3].xyz;
  let height=cloudCoordinates.rows[1].w;
  if(lightA.w>0.0){cacheA=cloudMakeLightCache(normal,height,lightA,colorA);}
 }
 let hasMoon=lightB.w>0.0;
 var L=vec3f(0);var T=1.0;var weighted=0.0;var weights=0.0;var frontWeight=1.0;var samples=0u;
 var step=p[0].y+(p[0].w-1.0)*nearFar.x;
 var orbitQuad=0.0;
 if(global){
  let orbit=smoothstep(.55,3.5,initialMip);
  orbitQuad=smoothstep(1.8,3.2,initialMip);
  // Use constant vertical-slice count (extent/26, capped at 900 m on grazing limbs)
  // in orbital views so thin low decks get >=5 oblique samples (zero oblique stepping streaks
  // in 400 km LEO and zero nadir moire rings over the poles).
  let orbitalStep=min(extent/26.0,900.0);
  step=max(mix(step,orbitalStep,orbit),extent/mix(300.0,42.0,orbit));
 }
 var distance=select(step*jitter*2.0,0.0,global);
 let radialOrigin=origin.high+origin.low;
 var entryHeight=0.0;
 var entryRadius=0.0;
 var radialCosine=0.0;
 if(ordinaryNear||seaObsFade>0.0){
  entryHeight=cloudFieldOpticalPoint(origin).height;
  entryRadius=cloudCoordinates.rows[0].w+cloudCoordinates.rows[8].w+entryHeight;
  radialCosine=2.0*dot(radialOrigin,direction);
 }
 let nearStepFloor=min(step,152.0);
 let stopT=select(p[1].z,select(max(p[1].z,.04),max(p[1].z,.032),seaObsFade>0.0),ordinaryNear);
 let footprintSlope=select(1.0e-5,texelsPerMetre,global);
 // Narrow primary cell jitter moderately in orbital views (zero sandpaper grain)
 // while keeping clean blue-noise dithering to eliminate oblique stepping streaks.
 let cellPhase=mix(mix(.12,.88,jitter),mix(.24,.76,jitter),orbitQuad);
 // The 4K column varies over kilometres. Cache its cubic reconstruction along the ray,
 // while evaluating the exact height and 3D field on every occupied integration cell.
 var column=vec4f(0);
 var columnDistance=-1000.0;
 var columnMip=-1.0;
 var skippedFrom=-1.0;
 var skipKind=0u;
 var fineUntil=0.0;
 var emptyExtStreak=0u;
 // regional-sea-view-begin
 var relEnu0=vec3f(0);
 var dirEnu=vec3f(0);
 var relDistCoeff=vec2f(0);
 var seaBand=vec2f(0);
 var seaLightA=CloudSeaLight(0,0,0,0);
 var seaLayerMix=vec2f(0,1);
 var skipPlanetaryLoop=false;
 var seaAlreadyMarched=false;
 let planetRadius=cloudCoordinates.rows[0].w;
 let exactPlanetRadius=planetRadius+cloudCoordinates.rows[8].w;
 let observerRadius=cloudCoordinates.rows[2].w;
 let cirrusEnabled=cloudRegionalSea.controls.y>.5;
 let seaAlbedos=cloudParameters.rows[13].w/max(cloudParameters.rows[13].w+cloudParameters.rows[14].w,1.0e-6);
 if(seaObsFade>0.0){
  let rows=cloudCoordinates.rows;
  let observer=cloudPositionFromEcef(rows[1].xyz,rows[2].xyz);
  let rayOriginRel=cloudRelativeHighLow(origin.high,origin.low,observer.high,observer.low);
  relEnu0=vec3f(dot(rayOriginRel,cloudRegionalSea.eastBasis.xyz),dot(rayOriginRel,cloudRegionalSea.northBasis.xyz),dot(rayOriginRel,cloudRegionalSea.upBasis.xyz));
  dirEnu=vec3f(dot(direction,cloudRegionalSea.eastBasis.xyz),dot(direction,cloudRegionalSea.northBasis.xyz),dot(direction,cloudRegionalSea.upBasis.xyz));
  relDistCoeff=vec2f(dot(rayOriginRel,rayOriginRel),2.0*dot(rayOriginRel,direction));
  seaBand=vec2f(cloudRegionalSea.shell.x,cloudRegionalSea.shell.x+1.0/cloudRegionalSea.shell.y);
  seaLightA=cloudSeaLightForRay(lightA,direction,rows[3].xyz);
  let layers=cloudFieldLayers();
  seaLayerMix=vec2f(layers.x,1.0/max(layers.y-layers.x,1.0));
  if(cirrusEnabled&&observerHeight>7750.0){
   let cSpan=cloudSeaCirrusSpan(entryHeight,radialCosine,exactPlanetRadius,extent);
   if(cSpan.y>cSpan.x){
    let tMid=.5*(cSpan.x+cSpan.y);
    let cRel=rayOriginRel+direction*tMid;
    let cDist=length(cRel);
    let cNormal=normalize(fma(direction,vec3f(tMid),radialOrigin));
    let cBlend=seaObsFade*cloudRegionalSeaFade(.961,.988,abs(cNormal.z));
    if(cBlend>0.0&&cDist<92000.0){
     let cTau=cBlend*cloudRegionalSeaCirrusDensity(cRel,7750.0,observerRadius,planetRadius,cDist,cSpan.y-cSpan.x);
     if(cTau>1e-5){
      let cMix=saturate((7750.0-seaLayerMix.x)*seaLayerMix.y);
      var cRad=vec3f(0);
      if(lightA.w>0.0){cRad=cloudSeaCirrusLight(cloudSeaIrradiance(cacheA,cMix),seaLightA);}
      if(hasMoon){
       let cacheB=cloudMakeLightCache(rows[3].xyz,observerHeight,lightB,colorB);
       cRad+=cloudSeaCirrusLight(cloudSeaIrradiance(cacheB,cMix),cloudSeaLightForRay(lightB,direction,rows[3].xyz));
      }
      let segT=exp(-cTau);
      L+=cRad*seaAlbedos*(1.0-segT)*T;T*=segT;
      let fw=frontWeight*(1.0-segT);frontWeight*=segT;
      weighted+=tMid*fw;weights+=fw;samples++;
     }
    }
   }
  }
  if(seaObsFade>=.995&&!cloudHasCyclones()&&T>stopT){
   let camStartDist=sqrt(max(0.0,relDistCoeff.x));
   let maxSeaExtent=min(extent,max(0.0,95000.0-camStartDist));
   let farStart=max(0.0,55000.0-camStartDist);
   let seaSegs=cloudSeaShellSegments(entryHeight,radialCosine,exactPlanetRadius,seaBand.x,seaBand.y,maxSeaExtent);
   var hasPreUpper=false;
   if(observerHeight>seaBand.y&&seaSegs.y>seaSegs.x&&seaSegs.x>10000.0){
    // Only defer to the unified pre-sea march when a genuinely tall convective storm dome (>2.5 km) lies ahead.
    let t1=seaSegs.x*.25;let t2=seaSegs.x*.55;let t3=seaSegs.x*.85;
    let d1=t1*(radialCosine+t1);let r1=sqrt(fma(entryRadius,entryRadius,d1));let h1=entryHeight+d1/(r1+entryRadius);
    let d2=t2*(radialCosine+t2);let r2=sqrt(fma(entryRadius,entryRadius,d2));let h2=entryHeight+d2/(r2+entryRadius);
    let d3=t3*(radialCosine+t3);let r3=sqrt(fma(entryRadius,entryRadius,d3));let h3=entryHeight+d3/(r3+entryRadius);
    let c1=cloudSeaFastColumn(normalize(fma(direction,vec3f(t1),radialOrigin)),initialMip).y;
    let c2=cloudSeaFastColumn(normalize(fma(direction,vec3f(t2),radialOrigin)),initialMip).y;
    let c3=cloudSeaFastColumn(normalize(fma(direction,vec3f(t3),radialOrigin)),initialMip).y;
    let hit1=c1>.32&&h1<1200.0+8000.0*(.04+.48*c1);
    let hit2=c2>.32&&h2<1200.0+8000.0*(.04+.48*c2);
    let hit3=c3>.32&&h3<1200.0+8000.0*(.04+.48*c3);
    hasPreUpper=hit1||hit2||hit3;
   }
   if(!hasPreUpper){
    seaAlreadyMarched=true;
    var st=CloudSeaMarchState(L,T,weighted,weights,frontWeight,samples);
    if(seaSegs.y>seaSegs.x){
     st=cloudSeaMarchSegment(st,seaSegs.xy,direction,radialOrigin,entryHeight,entryRadius,radialCosine,
      relEnu0,dirEnu,relDistCoeff,seaBand,seaLayerMix,seaAlbedos,observerHeight,observerRadius,planetRadius,
      rayStartTexelsPerPixel,footprintSlope,jitter,stopT,cacheA,seaLightA,lightA,lightB,colorB,hasMoon);
    }
    if(seaSegs.w>seaSegs.z&&st.T>stopT){
     st=cloudSeaMarchSegment(st,seaSegs.zw,direction,radialOrigin,entryHeight,entryRadius,radialCosine,
      relEnu0,dirEnu,relDistCoeff,seaBand,seaLayerMix,seaAlbedos,observerHeight,observerRadius,planetRadius,
      rayStartTexelsPerPixel,footprintSlope,jitter,stopT,cacheA,seaLightA,lightA,lightB,colorB,hasMoon);
    }
    L=st.L;T=st.T;weighted=st.weighted;weights=st.weights;frontWeight=st.frontWeight;samples=st.samples;
    if(T<=stopT){
     skipPlanetaryLoop=true;
    }else{
     var postStart=0.0;
     var exitedBelowSea=false;
     if(seaSegs.y>seaSegs.x){
      let seaExit=select(seaSegs.y,seaSegs.w,seaSegs.w>seaSegs.z);
      let dExit=seaExit*(radialCosine+seaExit);
      let rExit=sqrt(fma(entryRadius,entryRadius,dExit));
      let hExit=entryHeight+dExit/(rExit+entryRadius);
      let nExit=normalize(fma(direction,vec3f(seaExit),radialOrigin));
      exitedBelowSea=hExit<=seaBand.x+2.0&&dot(nExit,direction)<0.0&&seaExit<=farStart;
      postStart=min(seaExit,farStart);
     }
     if(exitedBelowSea||postStart>=extent){
      skipPlanetaryLoop=true;
     }else if(extent<=farStart){
      let spanRem=extent-postStart;
      let q1=normalize(fma(direction,vec3f(postStart+spanRem*.28),radialOrigin));
      let q2=normalize(fma(direction,vec3f(postStart+spanRem*.72),radialOrigin));
      let c1=cloudSeaFastColumn(q1,initialMip);
      let c2=cloudSeaFastColumn(q2,initialMip);
      let needUpper=max(c1.y,c2.y)>.28||(!cirrusEnabled&&max(c1.z,c2.z)>.005);
      if(!needUpper){skipPlanetaryLoop=true;}else{distance=postStart;}
     }else{
      distance=postStart;
     }
    }
   }
  }
 }
 // regional-sea-view-end
 for(var i=0u;i<u32(p[0].x);i++){
  // regional-sea-view-begin
  if(skipPlanetaryLoop){break;}
  // regional-sea-view-end
  if(distance>extent){break;}
  if(ordinaryNear){
   // Preserve small entry cells even when the grazing interval spans the shell.
   step=max(nearStepFloor,min(880.0,p[0].y+distance*.014));
  }else if(global){
   step=max(step,min(900.0,p[0].y+distance*.017));
  }
  // regional-sea-view-begin
  if(seaAlreadyMarched&&distance>=50000.0){step=max(step,280.0);}
  // regional-sea-view-end
  var cell=select(step,min(step,extent-distance),global);
 // regional-sea-view-begin
  if(seaObsFade>0.0&&!seaAlreadyMarched){
   let coupledClear=cloudRegionalSea.seaInfo.y>=.99&&columnMip>=0.0&&max(column.x,column.y)<=.003;
   if(!coupledClear){
    let rayStartDistance=sqrt(max(0.0,fma(distance,relDistCoeff.y+distance,relDistCoeff.x)));
    if(rayStartDistance<95000.0+cell){
     let delta=distance*(radialCosine+distance);
     let radius=sqrt(fma(entryRadius,entryRadius,delta));
     let height=entryHeight+delta/(radius+entryRadius);
     if(height>=seaBand.x-cell&&height<=seaBand.y+cell){
      let polarFade=cloudRegionalSeaFade(.961,.988,abs((radialOrigin.z+direction.z*distance)/radius));
      let fade=seaObsFade*cloudRegionalSeaFade(55000.0,95000.0,rayStartDistance)*polarFade;
      if(fade>0.0){
       let nearStep=clamp(38.0+rayStartDistance*.016,38.0,160.0);
       let seaStep=mix(nearStep,max(nearStep,480.0),smoothstep(24000.0,55000.0,rayStartDistance));
       step=mix(step,seaStep,fade);
       cell=min(step,extent-distance);
      }
     }
    }
   }
  }
 // regional-sea-view-end
  if(cell<=0.0){break;}
  let sampleDistance=distance+select(0.0,cell*cellPhase,global);
  var position=origin;
  var point:CloudWorldPoint;
  if(ordinaryNear||seaObsFade>0.0){
   // Restore only the radial increment here. The near ray entry retains paired
   // precision, and occupied cells still use compensated positions for 3D phase.
   let delta=sampleDistance*(radialCosine+sampleDistance);
   let radius=sqrt(fma(entryRadius,entryRadius,delta));
   let normal=normalize(fma(direction,vec3f(sampleDistance),radialOrigin));
   point=CloudWorldPoint(vec3f(0),normal,entryHeight+delta/(radius+entryRadius),vec3f(0),vec3f(0));
  }else{
   position=cloudPositionOffset(origin,direction,sampleDistance);
   point=cloudFieldOpticalPoint(position);
  }
  let mip=log2(max(1.0,rayStartTexelsPerPixel+sampleDistance*footprintSlope));
  var permitOrdinarySkip=ordinaryNear;
 // regional-sea-view-begin
  var rayDistance=0.0;
  var seaWeight=0.0;
  var inSeaBand=false;
  if(seaObsFade>0.0){
   let h=point.height;
   let margin=4.0*step;
   if(h>=seaBand.x-margin&&h<=seaBand.y+margin){
    rayDistance=sqrt(max(0.0,fma(sampleDistance,relDistCoeff.y+sampleDistance,relDistCoeff.x)));
    if(rayDistance<95000.0){
     let polarFade=cloudRegionalSeaFade(.961,.988,abs(point.normal.z));
     seaWeight=seaObsFade*cloudRegionalSeaFade(55000.0,95000.0,rayDistance)*polarFade;
     inSeaBand=!seaAlreadyMarched&&seaWeight>0.0&&h>=seaBand.x&&h<=seaBand.y;
    }
    permitOrdinarySkip=ordinaryNear&&(seaAlreadyMarched||rayDistance>=95000.0+margin||(cloudRegionalSea.seaInfo.y>=.99&&columnMip>=0.0&&max(column.x,column.y)<=.003));
   }
  }
 // regional-sea-view-end
  if(cloudFieldInGap(point.height)){
   if(permitOrdinarySkip&&distance>=fineUntil&&distance+2.6*step<extent){
    skippedFrom=distance+step;
    skipKind=1u;
    distance+=2.6*step;
    columnMip=-1.0;
   }else if(global){skipKind=0u;distance+=step;}else{step*=p[0].w;distance+=mix(step,p[0].z,min(1.0,mip));}
   continue;
  }
  if(!ordinaryNear||sampleDistance-columnDistance>=820.0||abs(mip-columnMip)>=.24){
   column=cloudFieldColumn(point,mip);
   columnDistance=sampleDistance;
   columnMip=mip;
  }
  var seaExt=0.0;
  var seaSource=vec3f(0);
  var weather=CloudWeatherSample(vec4f(0),vec4f(0),vec4f(0));
  var pureSeaCell=false;
 // regional-sea-view-begin
  if(seaObsFade>0.0&&inSeaBand){
   let coupledClear=cloudRegionalSea.seaInfo.y>=.99&&max(column.x,column.y)<=.003;
   if(coupledClear){
    permitOrdinarySkip=ordinaryNear;
    pureSeaCell=column.z<=.001&&!cloudHasCyclones();
   }else{
    let h=point.height;
    pureSeaCell=seaWeight>=.995&&column.y<=.001&&!cloudHasCyclones();
    let enu=relEnu0+dirEnu*sampleDistance;
    let coords=cloudRegionalSeaFastCoords(enu.x,enu.y,enu.z,h,observerRadius,planetRadius);
    let rawModel=textureSampleLevel(cloudSeaModeling,cloudSeaSampler,coords.uvw,0.0);
    if(rawModel.r<=1e-4||rawModel.b<=.0032){
     if(cloudRegionalSea.controls.x>.5&&seaWeight>=.995&&seaObsFade==1.0&&
        !cloudCycloneCoversHeight(h)&&(h<1850.0||column.y<=.001)){
      let clearance=.92*cloudRegionalSeaDecodeSdf(rawModel.a)*min(1.0,(seaBand.y-seaBand.x)/1600.0);
      if(clearance>step*1.35){
       let jump=cloudSeaSafeJump(point,direction,clearance,seaBand,rayDistance,extent-distance,column);
       if(jump>step*1.35){distance+=jump;skipKind=0u;continue;}
      }
     }
    }else{
     let seaCol=cloudSeaFastColumn(point.normal,mip);
     let model=cloudRegionalSeaModulateModel(rawModel.rgb,seaCol);
     if(model.r>1e-4&&model.b>.0032){
      let footprint=(rayStartTexelsPerPixel+sampleDistance*footprintSlope)/(512.0*cloudParameters.rows[13].x);
      let detailLod=max(0.0,log2(1.0+footprint)-.55);
      let detailNoise=cloudRegionalSeaSampleDetail(coords.detailUvw,detailLod,rayDistance);
      let seaDensity=model.a*cloudRegionalSeaDetailDensity(model.rgb,detailNoise,rayDistance);
      let nearRamp=1.0-exp(-.045*rayDistance);
      let eyeFade=nearRamp*mix(.045,1.0,smoothstep(52.0,190.0,rayDistance));
      let thinExt=mix(1.58,1.0,smoothstep(.13,.45,model.b));
      seaExt=seaDensity*eyeFade*thinExt*cloudRegionalSea.seaInfo.w*cloudRegionalSea.seaInfo.z*seaWeight;
      if(seaExt>p[1].y){
       var optical=textureSampleLevel(cloudSeaLighting,cloudSeaSampler,coords.uvw,0.0);
       optical=vec4f(optical.rgb*mix(.55,1.0,model.a),optical.a);
       var sunDepth=vec2f(optical.r);
       if(lightA.w>0.0&&cloudRegionalSea.controls.z>0.0&&T>.14){
        let sun=cloudRegionalSea.sunLocal.xyz;
        let sunStep=sun*vec3f(vec2f(cloudRegionalSea.detailPhase.z),cloudRegionalSea.shell.y);
        let noiseStep=sun*vec3f(vec2f(cloudRegionalSea.detailPhase.w),1.0/512.0);
        if(rayDistance>30.0&&rayDistance<1600.0&&optical.r<6.5){
         let fidelity=smoothstep(.19,.45,T)*smoothstep(30.0,105.0,rayDistance)
          *(1.0-smoothstep(1200.0,1600.0,rayDistance));
         let microWeight=(1.0-smoothstep(4.0,6.5,optical.r))*smoothstep(.14,.25,T)
          *smoothstep(30.0,85.0,rayDistance)*(1.0-smoothstep(1150.0,1600.0,rayDistance));
         let metres=cloudRegionalSeaNearSunDepth(coords.uvw,coords.detailUvw,sunStep,noiseStep,
          rayDistance,detailLod+.25,mix(.23,.77,fract(jitter+.618034)),fidelity,seaCol);
         sunDepth+=metres*cloudRegionalSea.controls.z*cloudRegionalSea.seaInfo.z*vec2f(1.0,.35)*microWeight;
        }else if(rayDistance>=1600.0&&rayDistance<12000.0&&optical.r<5.0&&T>.30){
         let midWeight=(1.0-smoothstep(7500.0,12000.0,rayDistance))*(1.0-smoothstep(3.2,5.0,optical.r))
          *smoothstep(.30,.46,T);
         let metres=cloudRegionalSeaMidSunDepth(model,coords.detailUvw,noiseStep,rayDistance,detailLod);
         sunDepth+=metres*cloudRegionalSea.controls.z*cloudRegionalSea.seaInfo.z*vec2f(1.0,.30)*midWeight;
        }
       }
       let heightMix=saturate((h-seaLayerMix.x)*seaLayerMix.y);
       let profile=vec2f(model.r*model.b,seaDensity);
       var seaRadiance=vec3f(0);
       if(lightA.w>0.0){
        seaRadiance=cloudSeaOneLight(cacheA,seaLightA,cloudSeaIrradiance(cacheA,heightMix),
          optical,sunDepth,profile,coords.uvw.z);
       }
       if(hasMoon){
        let cacheB=cloudMakeLightCache(cloudCoordinates.rows[3].xyz,observerHeight,lightB,colorB);
        let lunarDepth=optical.g/max(.25,dot(lightB.xyz,point.normal));
        seaRadiance+=cloudSeaOneLight(cacheB,cloudSeaLightForRay(lightB,direction,cloudCoordinates.rows[3].xyz),
          cloudSeaIrradiance(cacheB,heightMix),optical,vec2f(lunarDepth),profile,coords.uvw.z);
       }
       seaSource=seaRadiance*(seaExt*seaAlbedos);
      }else{seaExt=0.0;}
     }
    }
   }
  }
 // regional-sea-view-end
  if(!pureSeaCell){
   weather=cloudFieldColumnWeather(point,mip,column);
 // regional-sea-view-begin
   if(seaObsFade>0.0){
    if(seaWeight>0.0){
     weather.density.x*=1.0-seaWeight;
     weather.density.y*=mix(1.0,smoothstep(1850.0,2500.0,point.height),seaWeight);
    }
    if(cirrusEnabled&&point.height>=7400.0){
     let cDist=sqrt(max(0.0,fma(sampleDistance,relDistCoeff.y+sampleDistance,relDistCoeff.x)));
     let cBlend=seaObsFade*cloudRegionalSeaFade(.961,.988,abs(point.normal.z));
     weather.density.z*=1.0-cBlend*(1.0-smoothstep(42000.0,92000.0,cDist));
    }
   }
 // regional-sea-view-end
  }
  let planetOccupied=weather.cyclone.x>p[1].x||any(weather.density>vec4f(p[1].x));
  let occupied=planetOccupied||seaExt>p[1].y;
  if(ordinaryNear&&skipKind==1u&&occupied){
   // A cloud boundary fell inside the coarse empty-air jump. Replay at the fine
   // step from the first skipped cell before integrating the first hit.
   fineUntil=distance+step*.5;
   distance=skippedFrom;
   skippedFrom=-1.0;
   skipKind=0u;
   emptyExtStreak=0u;
   columnMip=-1.0;
   continue;
  }
  if(!occupied){
   emptyExtStreak=0u;
   let clearCol=all(column<=vec4f(0));
   let midEmpty=point.height>2600.0&&point.height<7400.0&&column.y<=.001&&!cloudHasCyclones();
   let skipMult=select(select(2.5,3.5,clearCol),4.2,midEmpty);
   if(permitOrdinarySkip&&distance>=fineUntil&&distance+skipMult*step<extent){
    skippedFrom=distance+step;
    skipKind=1u;
    distance+=skipMult*step;
    columnMip=-1.0;
   }else if(global){
    skippedFrom=-1.0;
    skipKind=0u;
    distance+=step;
   }else{step*=p[0].w;distance+=mix(step,p[0].z,min(1.0,mip));}
   continue;
  }
  // Wispy high-altitude cirrus deck above 7.4 km spans several km smoothly; double its step cleanly.
  let cirrusOnly=ordinaryNear&&point.height>7400.0&&weather.density.x<=0.0&&weather.density.y<=0.0;
  let stepScale=select(1.0,2.0,cirrusOnly);
  let effCell=min(cell*stepScale,extent-distance);
  var media=CloudMediaSample(vec4f(0),0.0,0.0,1.0);
  if(planetOccupied){
   if(ordinaryNear||seaObsFade>0.0){position=cloudPositionOffset(origin,direction,sampleDistance);}
   media=cloudFieldMedia(position,weather,point,mip,jitter);
  }
  let totalExt=media.extinction+seaExt;
  if(totalExt>p[1].y){
   if(ordinaryNear&&skipKind==2u){
    fineUntil=distance+step*.5;
    distance=skippedFrom;
    skippedFrom=-1.0;
    skipKind=0u;
    emptyExtStreak=0u;
    columnMip=-1.0;
    continue;
   }
   emptyExtStreak=0u;
   skipKind=0u;
   var source=vec3f(0);
   if(media.extinction>p[1].y){
    var groundDepth=0.0;
   if((lightA.w>0.0||hasMoon)&&p[4].w!=0.0&&point.height<cloudFieldLayers().z&&mip<.5&&p[2].x>0.0){
    if(cloudFieldOrdinaryGlobal()){
     let depth=dot(weather.heightFraction*cloudFieldLayerThickness(),media.weight);
     groundDepth=.45*media.extinction*depth;
    }else{
     groundDepth=cloudSecondaryOpticalDepth(position,-point.normal,i32(p[2].x),mip,jitter,column,false).opticalDepth;
    }
   }
    source=cloudRadianceOneLight(position,point,direction,weather,media,mip,jitter,lightA,colorA,0u,cacheA,groundDepth,screenCoordinate,column,ordinaryNear);
    if(hasMoon){
     var cacheB=CloudLightCache(vec3f(0),vec3f(0),vec3f(0),vec3f(0),vec3f(0),vec3f(0));
     if(p[4].z==0.0||ordinaryNear||seaObsFade>0.0){cacheB=cloudMakeLightCache(cloudCoordinates.rows[3].xyz,observerHeight,lightB,colorB);}
     source+=cloudRadianceOneLight(position,point,direction,weather,media,mip,jitter,lightB,colorB,1u,cacheB,groundDepth,screenCoordinate,column,ordinaryNear);
    }
   source*=media.scattering;
   // Calibrate powder attenuation to the global deck's lower mapped extinction
   // and fade it out at orbital footprints so high-albedo cloud tops stay bright.
   if(p[5].x!=0.0){
    if(global){
     let powderEnd=select(2.2,3.4,weather.cyclone.x>0.0);
     let orbitFade=smoothstep(.65,powderEnd,mip);
     let nearPowder=1.0-p[2].w*.58*exp(-media.extinction*950.0);
     source*=mix(nearPowder,1.0,orbitFade);
    }else{
     source*=1.0-p[2].w*exp(-media.extinction*p[3].x);
    }
   }
   }
   source+=seaSource;
   let segmentT=exp(-totalExt*effCell);
   L+=(source-source*segmentT)/max(totalExt,1.0e-7)*T;T*=segmentT;
   // Common first-sample T cancels from the front-depth ratio. Normalize its
   // weight to1 so a genuine first-cell exp underflow cannot erase the front.
   if(samples>0u){frontWeight*=segmentT;}
   weighted+=sampleDistance*frontWeight;weights+=frontWeight;samples++;
  }else if(permitOrdinarySkip){
   emptyExtStreak+=1u;
   if(emptyExtStreak>=2u&&distance>=fineUntil&&distance+1.85*step<extent){
    skippedFrom=distance+step;
    skipKind=2u;
    distance+=1.85*step;
    continue;
   }
   skipKind=0u;
  }
  if(T<=stopT){break;}
  if(!global){step*=p[0].w;}
  distance+=step*stepScale;
 }
 // regional-sea-view-begin
 // Depth-sort cirrus: at or below 7.75 km looking up, integrate cirrus AFTER the cumulus march.
 if(seaObsFade>0.0&&cirrusEnabled&&observerHeight<=7750.0&&T>stopT){
  let cSpan=cloudSeaCirrusSpan(entryHeight,radialCosine,exactPlanetRadius,extent);
  if(cSpan.y>cSpan.x){
   let rows=cloudCoordinates.rows;
   let observer=cloudPositionFromEcef(rows[1].xyz,rows[2].xyz);
   let rayOriginRel=cloudRelativeHighLow(origin.high,origin.low,observer.high,observer.low);
   let tMid=.5*(cSpan.x+cSpan.y);
   let cRel=rayOriginRel+direction*tMid;
   let cDist=length(cRel);
   let cNormal=normalize(fma(direction,vec3f(tMid),radialOrigin));
   let cBlend=seaObsFade*cloudRegionalSeaFade(.961,.988,abs(cNormal.z));
   if(cBlend>0.0&&cDist<92000.0){
    let cTau=cBlend*cloudRegionalSeaCirrusDensity(cRel,7750.0,observerRadius,planetRadius,cDist,cSpan.y-cSpan.x);
    if(cTau>1e-5){
     let cMix=saturate((7750.0-seaLayerMix.x)*seaLayerMix.y);
     var cRad=vec3f(0);
     if(lightA.w>0.0){cRad=cloudSeaCirrusLight(cloudSeaIrradiance(cacheA,cMix),seaLightA);}
     if(hasMoon){
      let cacheB=cloudMakeLightCache(rows[3].xyz,observerHeight,lightB,colorB);
      cRad+=cloudSeaCirrusLight(cloudSeaIrradiance(cacheB,cMix),cloudSeaLightForRay(lightB,direction,rows[3].xyz));
     }
     let segT=exp(-cTau);
     L+=cRad*seaAlbedos*(1.0-segT)*T;T*=segT;
     let fw=frontWeight*(1.0-segT);frontWeight*=segT;
     weighted+=tMid*fw;weights+=fw;samples++;
    }
   }
  }
 }
 // regional-sea-view-end
 var front=-1.0;if(samples>0u){front=weighted/weights;}
 // The same stop threshold controls composited opacity, including the unattenuated HDR sun disk.
 return CloudRadianceResult(L,clamp((T-1.0)/(stopT-1.0),0.0,1.0),front,T,samples);
}
