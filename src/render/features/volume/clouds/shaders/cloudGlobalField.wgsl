fn cloudFieldTexelsPerMetre(mapping:vec3f)->f32 {
 let repeat=cloudParameters.rows[13].xyz;
 return max(mapping.x,max(mapping.y,mapping.z))*max(repeat.x,max(repeat.y,repeat.z))*128.;
}
fn cloudFieldLayers()->vec4f {
 let p=cloudParameters.rows[18];
 let global=cloudUsesGlobalMap();
 let defaultGlobal=global&&cloudGlobalMap.lighting.z>.5;
 var bounds=cloudGlobalMap.geometry.zw;
 var shadowTop=select(p.z,cloudGlobalMap.upper.y,defaultGlobal);
 // Above the regional fade or in the legacy pipeline, recover the original ray shell.
 if(global&&!cloudHasRegionalSea()){
  bounds=select(p.xy,vec2f(cloudGlobalMap.lower.x,select(cloudGlobalMap.upper.z,cloudGlobalMap.upper.w,cloudGlobalMap.source.y>=5.0)),defaultGlobal);
  if(cloudHasCyclones()){
   for(var i=0u;i<u32(cloudCyclones.volumeInfo.x);i++){
    let cyclone=cloudCyclones.cyclones[i].bounds;
    bounds=vec2f(min(bounds.x,cyclone.x),max(bounds.y,cyclone.y));
   }
  }
 }
 if(cloudHasRegionalSea()&&global){
  shadowTop=max(shadowTop,cloudRegionalSea.shell.x+1.0/cloudRegionalSea.shell.y);
 }
 if(cloudHasCyclones()){shadowTop=max(shadowTop,bounds.y);}
 return vec4f(bounds,shadowTop,p.w);
}
fn cloudFieldInGap(height:f32)->bool {
 if(cloudCycloneCoversHeight(height)){return false;}
 if(cloudUsesGlobalMap()&&cloudHasRegionalSea()&&cloudRegionalSeaCoversHeight(height)){return false;}
 if(!cloudUsesGlobalMap()||cloudGlobalMap.lighting.z<.5){return cloudInsideLayerIntervals(height);}
 let above=vec4f(height)>cloudGlobalMap.lower;
 let below=vec4f(height)<cloudGlobalMap.upper;
 return !any(above&below);
}
fn cloudFieldPoint(position:CloudPosition)->CloudWorldPoint {return cloudMappedPoint(position);}
fn cloudFieldOrdinaryGlobal()->bool {return cloudUsesGlobalMap()&&!cloudHasCyclones();}
fn cloudFieldLayerThickness()->vec4f {return max(vec4f(0),cloudGlobalMap.upper-cloudGlobalMap.lower);}
fn cloudFieldOpticalPoint(position:CloudPosition)->CloudWorldPoint {
 if(!cloudUsesGlobalMap()){return cloudMappedPoint(position);}
 let rows=cloudCoordinates.rows;
 let height=cloudPositionHeight(position,vec2f(rows[0].w,rows[8].w));
 return CloudWorldPoint(vec3f(0),normalize(position.high+position.low),height,vec3f(0),vec3f(0));
}
fn cloudFieldPlaneRemainder(position:CloudPosition,normal:vec3f,period:f32)->f32 {
 return cloudPositionPlaneRemainder(position,normal,period);
}
// Dedicated isotropic tileable 1024虏 mipmapped high-altitude cloud detail atlas:
// R: laminar frontal sheet & anvil billows  G: multi-directional organic cirrus wisps
// B: cohesive stratosphere cloud waves      A: broad macro cloud-deck envelope
@group(2) @binding(16) var cloudHighAltDetail:texture_2d<f32>;

// Seamless 1:1 isotropic spherical triplanar sampling (zero lat/lon stretch, zero horizontal
// striping, zero atan2/asin trig, zero antimeridian/polar seams).
fn cloudGlobalSampleHighAlt(normal:vec3f,scale:f32,lod:f32)->vec4f {
 let drift=cloudCyclones.motion.yz;
 let an=abs(normal);
 var w=an*an*an*an;
 w/=w.x+w.y+w.z;
 var out=vec4f(0.0);
 if(w.x>.02){out+=textureSampleLevel(cloudHighAltDetail,cloudLinear,normal.yz*scale+drift,lod)*w.x;}
 if(w.y>.02){out+=textureSampleLevel(cloudHighAltDetail,cloudLinear,normal.zx*scale+drift,lod)*w.y;}
 if(w.z>.02){out+=textureSampleLevel(cloudHighAltDetail,cloudLinear,normal.xy*scale+drift,lod)*w.z;}
 return out;
}
fn cloudGlobalCoarseShape3D(normal:vec3f,height:f32,freq:f32,vScale:f32)->f32 {
 let p=normal*freq+normal*(height*vScale)+cloudDetailDrift()*vScale;
 return textureSampleLevel(cloudShape,cloudLinear,p,0.0).r;
}
fn cloudFieldColumn(point:CloudWorldPoint,mip:f32)->vec4f {
 if(!cloudUsesGlobalMap()){return vec4f(0);}
 let scale=cloudCoordinates.rows[0].xyz;
 let lod=mip+cloudGlobalMap.geometry.y;
 let uvNormal=cloudApplyGlobalDrift(point.normal);
 return cloudGlobalLayers(cloudGlobalCoverage(uvNormal,scale,lod))
  *cloudCycloneEyeClearFactor(point.normal);
}
fn cloudGlobalDome(normal:vec3f,mip:f32)->f32 {
 let observerHeight=cloudCoordinates.rows[1].w;
 let domeIn=max(smoothstep(6000.0,18000.0,observerHeight),smoothstep(.9,2.2,mip));
 let domeGate=domeIn*(1.0-smoothstep(4.5,5.3,mip));
 if(domeGate<=0.0){return .50;}
 // Isotropic spherical triplanar domes (~106 km/tile in stratosphere, ~304 km/tile in LEO).
 let leoBlend=smoothstep(1.6,3.2,mip);
 let scale=mix(52.0,21.0,leoBlend);
 let lod=max(.20,mip-mix(2.2,3.4,leoBlend));
 let hi=cloudGlobalSampleHighAlt(normal,scale,lod);
 let dome=mix(hi.b,hi.r,leoBlend);
 return mix(.50,dome,domeGate);
}
fn cloudFieldCyclone(point:CloudWorldPoint)->vec4f {
 let cy=cloudCycloneSampleAt(point.normal,point.height);
 return vec4f(cy.density,cy.convective,cy.ambient,cy.heightFrac);
}
fn cloudFieldLocalWeather(point:CloudWorldPoint,mip:f32)->CloudWeatherSample {
 var weather=cloudWorldWeather(point,mip);
 weather.density*=cloudCycloneEyeClearFactor(point.normal);
 weather.cyclone=cloudFieldCyclone(point);
 return weather;
}
// The orbital colour-map decomposition defines the liquid envelope. Regional,
// cyclone and explicit RGBA layer profiles have their own authoring contracts.
fn cloudUsesSatelliteLiquid()->bool {
 // Keep the separate regional shader free of the satellite liquid sampler at compile time.
 return !CLOUD_REGIONAL_SEA_ENABLED&&cloudFieldOrdinaryGlobal()&&cloudGlobalMap.lighting.z>.5&&cloudGlobalMap.source.y!=5.0;
}
fn cloudSatelliteLiquidAt(height:f32)->bool {
 return height<cloudGlobalMap.lower.z&&cloudUsesSatelliteLiquid();
}
fn cloudFieldColumnWeather(point:CloudWorldPoint,mip:f32,column:vec4f)->CloudWeatherSample {
 if((!CLOUD_REGIONAL_SEA_ENABLED||CLOUD_REGIONAL_SEA_SHADOW_ONLY)&&!cloudUsesGlobalMap()){return cloudFieldLocalWeather(point,mip);}
 let cyclone=cloudFieldCyclone(point);
 let p=cloudParameters.rows;
 let base=cloudGlobalMap.lower;
 let top=cloudGlobalMap.upper;
 let height=clamp((vec4f(point.height)-base)/max(vec4f(1.0e-3),top-base),vec4f(0),vec4f(1));
 var coverage=column;
 if(cloudGlobalMap.lighting.z<.5){coverage=select(vec4f(0),pow(coverage,p[5]),coverage>vec4f(0));}
 if(p[22].z!=0.0){
  coverage*=select(p[21],vec4f(1,1,0,0),cloudGlobalMap.lighting.z>.5);
 }
 if(!any(coverage>vec4f(1.0e-5))){return CloudWeatherSample(height,vec4f(0),cyclone);}
 // Natural Earth-scale cloud aspect ratio: low-lying stratocumulus decks (0.8-2.4 km)
 // and gradual, soft-domed storm cores (2.5-6.5 km) without abrupt cliff walls.
 var domeLift=0.0;
 if(!cloudFieldOrdinaryGlobal()){domeLift=(cloudGlobalDome(point.normal,mip)-.50)*cloudGlobalMap.cleanup.w;}
 let tops=clamp(
  vec4f(.60,.16,.62,.78)+vec4f(.28,.48,.26,.14)*clamp(coverage,vec4f(0),vec4f(1))+vec4f(.14,.20,.10,.08)*domeLift,
  vec4f(.22),vec4f(.96)
 );
 let close=(1.0-smoothstep(9000.0,22000.0,cloudCoordinates.rows[1].w))*(1.0-smoothstep(1.3,2.5,mip));
 let depth=select(0.0,close,cloudFieldOrdinaryGlobal()&&cloudGlobalMap.lighting.z>.5&&!cloudUsesSatelliteLiquid());
 let baseFade=smoothstep(vec4f(0),mix(vec4f(.14,.22,.30,.22),vec4f(.09,.12,.30,.22),depth),height);
 var topFade=1.0-smoothstep(tops-mix(vec4f(.42,.48,.38,.30),vec4f(.32,.37,.38,.30),depth),tops,height);
 // Leave room above the common liquid base for the individual crowns. Only
 // their near-field material consumes this taller profile.
 if(cloudUsesSatelliteLiquid()){
  let resolved=(1.0-smoothstep(.55,2.0,mip))*(1.0-smoothstep(6000.0,18000.0,cloudCoordinates.rows[1].w))*cloudGlobalMap.cleanup.w;
  topFade.x=mix(topFade.x,1.0-smoothstep(.48,.82,height.x),resolved);
 }
 return CloudWeatherSample(height,coverage*baseFade*topFade,cyclone);
}
fn cloudFieldWeather(point:CloudWorldPoint,mip:f32)->CloudWeatherSample {
 if((!CLOUD_REGIONAL_SEA_ENABLED||CLOUD_REGIONAL_SEA_SHADOW_ONLY)&&!cloudUsesGlobalMap()){return cloudFieldLocalWeather(point,mip);}
 let cyclone=cloudFieldCyclone(point);
 let p=cloudParameters.rows;
 let base=cloudGlobalMap.lower;
 let top=cloudGlobalMap.upper;
 let height=clamp((vec4f(point.height)-base)/max(vec4f(1.0e-3),top-base),vec4f(0),vec4f(1));
 // Secondary sun-march probes use fast single-tap hardware trilinear (lod >= 0.36).
 let shadowLod=max(.36,mip+cloudGlobalMap.geometry.y);
 let uvNormal=cloudApplyGlobalDrift(point.normal);
 var coverage=cloudGlobalLayers(cloudGlobalCoverage(uvNormal,cloudCoordinates.rows[0].xyz,shadowLod))
  *cloudCycloneEyeClearFactor(point.normal);
 if(mip<3.20&&cloudSatelliteLiquidAt(point.height)){
  return cloudFieldColumnWeather(point,mip,coverage);
 }
 if(cloudGlobalMap.lighting.z<.5){coverage=select(vec4f(0),pow(coverage,p[5]),coverage>vec4f(0));}
 if(p[22].z!=0.0){
  coverage*=select(p[21],vec4f(1,1,0,0),cloudGlobalMap.lighting.z>.5);
 }
 if(!any(coverage>vec4f(1.0e-5))){return CloudWeatherSample(height,vec4f(0),cyclone);}
 let tops=vec4f(.60,.16,.62,.78)+vec4f(.28,.48,.26,.14)*clamp(coverage,vec4f(0),vec4f(1));
 let baseFade=smoothstep(vec4f(0),vec4f(.14,.22,.30,.22),height);
 let topFade=1.0-smoothstep(tops-vec4f(.42,.48,.38,.30),tops,height);
 return CloudWeatherSample(height,coverage*baseFade*topFade,cyclone);
}
fn cloudDetailDrift()->vec3f {
 return -cloudCyclones.motion.w*vec3f(.87,.44,.23);
}
fn cloudDriftPhases(point:CloudWorldPoint)->CloudWorldPoint {
 var advected=point;
 let drift=cloudDetailDrift();
 advected.shapePhase+=drift*cloudCoordinates.rows[6].xyz;
 advected.detailPhase+=drift*cloudCoordinates.rows[7].xyz;
 return advected;
}
// Value erosion consumes the soft coverage ramp before sharpening its surviving interior.
fn cloudValueErosion(profile:vec4f,noise:vec4f)->vec4f {
 return saturate((profile-noise)/max(vec4f(1.0)-noise,vec4f(1.0e-4)));
}
fn cloudOrdinaryPhase(position:CloudPosition,repeat:vec3f,offset:vec3f)->vec3f {
 var phase=vec3f(0);
 for(var i=0u;i<3u;i++){
  phase[i]=cloudPairPhase(vec2f(position.high[i],position.low[i]),repeat[i],offset[i]);
 }
 return phase;
}
fn cloudCycloneDensity(position:CloudPosition,cy:vec4f,point:CloudWorldPoint,mip:f32)->f32 {
 let observerHeight=cloudCoordinates.rows[1].w;
 // Nubis3-style Dimensional-Profile 3D cauliflower up-rezzing:
 // NOTE: shape.bin / shape_detail.bin live in ~[0.52, 0.84], so remap to [0, 1] before eroding!
 let close=(1.0-smoothstep(14000.0,28000.0,observerHeight))*(1.0-smoothstep(2.6,4.3,mip));
 let stratoBand=smoothstep(14000.0,26000.0,observerHeight)*(1.0-smoothstep(58000.0,120000.0,observerHeight));
 let convection=smoothstep(.24,.70,cy.y);
 var detail=1.0;
 if(close*convection>0.0){
  let phases=cloudDriftPhases(cloudMappedPoint(position));
  let sLo=clamp((textureSampleLevel(cloudShape,cloudLinear,phases.shapePhase*.32,0).r-.52)*3.33,0.0,1.0);
  let sMid=clamp((textureSampleLevel(cloudShape,cloudLinear,phases.shapePhase*.95,0).r-.52)*3.33,0.0,1.0);
  let sFine=clamp((textureSampleLevel(cloudDetail,cloudLinear,phases.detailPhase*.75,0).r-.55)*3.33,0.0,1.0);
  let macroBillow=clamp((cloudGlobalCoarseShape3D(point.normal,point.height,240.0,.00018)-.52)*3.33,0.0,1.0);
  let worley=sLo*.38+sMid*.28+macroBillow*.22+sFine*.12;
  // Carve dramatic billowing cauliflower cliffs across the full wall (dense core stays solid,
  // outer 65% of the profile erodes crisply into towering 3D cumulus puffs & cavities!).
  let erode=mix(.68,.26,smoothstep(.04,.92,cy.x));
  let carved=smoothstep(erode-.18,erode+.24,worley);
  detail=mix(1.0,mix(.03,1.62,carved),close*convection);
 }else if(stratoBand>0.0){
  let hi=cloudGlobalSampleHighAlt(point.normal,92.0,max(0.0,mip-2.1));
  let s=clamp((cloudGlobalCoarseShape3D(point.normal,point.height,260.0,.00018)-.52)*3.33,0.0,1.0);
  let domeTex=s*.58+hi.b*.24+hi.r*.18;
  let erode=mix(.62,.24,smoothstep(.06,.90,cy.x));
  let carved=smoothstep(erode-.18,erode+.24,domeTex);
  detail=mix(1.0,mix(.16,1.55,carved),stratoBand*mix(.55,.98,convection));
 }else if(mip<5.4){
  // Feather translucent outer cirrus streaks while keeping baked 384^3 cauliflower supercells sharp.
  let closeOrbital=1.0-smoothstep(3.9,5.4,mip);
  let wisp=cloudGlobalSampleHighAlt(point.normal,28.0,max(0.0,mip-3.2));
  detail=mix(1.0,mix(.42+1.05*wisp.g,.82+.36*wisp.r,convection),closeOrbital);
 }
 let silken=mix(.00022,.00125,convection)*mix(1.48,1.0,smoothstep(.9,2.4,mip));
 return cy.x*silken*detail;
}
fn cloudCombineCyclone(media:CloudMediaSample,cycloneDensity:f32,stadiumAmbient:f32)->CloudMediaSample {
 let p=cloudParameters.rows;
 let scatter=cycloneDensity*p[13].w;
 let extinction=cycloneDensity*(p[13].w+p[14].w);
 let totalScatter=media.scattering+scatter;
 let fraction=scatter/max(totalScatter,1.0e-12);
 return CloudMediaSample(
  media.weight*(1.0-fraction)+vec4f(0,0,fraction,0),
  totalScatter,media.extinction+extinction,mix(1.0,mix(.18,1.28,stadiumAmbient),fraction)
 );
}
fn cloudFieldMedia(position:CloudPosition,weather:CloudWeatherSample,point:CloudWorldPoint,mip:f32,jitter:f32)->CloudMediaSample {
 return cloudFieldMediaSample(position,weather,point,mip,jitter,true);
}
fn cloudFieldSunMedia(position:CloudPosition,weather:CloudWeatherSample,point:CloudWorldPoint,mip:f32,jitter:f32)->CloudMediaSample {
 return cloudFieldMediaSample(position,weather,point,mip,jitter,false);
}
// The same frontal ridges and gaps anchor both the distant deck and its near liquid volume.
fn cloudOrbitalPattern(normal:vec3f,mip:f32,smallLobes:bool)->vec4f {
 let hi=cloudGlobalSampleHighAlt(normal,38.0,max(0.0,mip-4.3));
 var fine=hi;
 if(smallLobes){fine=cloudGlobalSampleHighAlt(normal,118.0,max(0.0,mip-5.1));}
 let frontal=hi.r*.40+fine.r*.26+hi.g*.16+hi.a*.18;
 let wisps=hi.g*.58+fine.g*.42;
 return vec4f(frontal,hi.r*.62+fine.r*.38,wisps,hi.a*.66+fine.b*.34);
}
fn cloudOrbitalBody(profile:vec4f,pattern:vec4f)->vec4f {
  let threshold=mix(vec4f(.06),vec4f(.54,.56,.62,.52),1.0-pattern);
  // Cap below 1.0 so ValueErosion carves crisp filamentous ridges inside thick decks too.
  let raised=min(vec4f(.88),pow(profile,vec4f(.82))*vec4f(1.26,1.40,1.46,1.46));
  let carved=pow(cloudValueErosion(raised,threshold),vec4f(.62));
  let filament=mix(vec4f(.52),vec4f(1.24),smoothstep(vec4f(.18),vec4f(.82),pattern));
  return carved*filament*vec4f(.88,.82,.72,.84);
}
fn cloudFieldMediaSample(position:CloudPosition,weather:CloudWeatherSample,point:CloudWorldPoint,mip:f32,jitter:f32,smallLobes:bool)->CloudMediaSample {
 let cy=weather.cyclone;
 if((!CLOUD_REGIONAL_SEA_ENABLED||CLOUD_REGIONAL_SEA_SHADOW_ONLY)&&!cloudUsesGlobalMap()){
  var local=CloudMediaSample(vec4f(0),0.0,0.0,1.0);
  if(any(weather.density>vec4f(0))){local=cloudWorldMedia(weather,cloudDriftPhases(point),mip,jitter);}
  if(cy.x>0.0){
   // Use the empty initial medium when the local sampler carved away all density.
   local.weight=select(vec4f(0),local.weight,local.extinction>0.0);
   return cloudCombineCyclone(local,cloudCycloneDensity(position,cy,point,mip),cy.z);
  }
  return local;
 }
 var seaWeight=0.0;
 var seaExt=0.0;
 if(CLOUD_REGIONAL_SEA_SHADOW_ONLY&&cloudHasRegionalSea()){
  let rows=cloudCoordinates.rows;
  let observer=cloudPositionFromEcef(rows[1].xyz,rows[2].xyz);
  let rel=cloudRelativeHighLow(position.high,position.low,observer.high,observer.low);
  seaWeight=cloudRegionalSeaWeight(rows[1].w,length(rel),point.normal.z);
  if(seaWeight>0.0&&cloudRegionalSeaCoversHeight(point.height)){
   seaExt=cloudRegionalSeaBsmExtinction(position,point,cloudFieldColumn(point,mip));
  }
 }
 if(!any(weather.density>vec4f(0))&&cy.x>0.0&&seaExt==0.0){
  return cloudCombineCyclone(CloudMediaSample(vec4f(0),0.0,0.0,1.0),cloudCycloneDensity(position,cy,point,mip),cy.z);
 }
 let p=cloudParameters.rows;
 let defaultLayers=cloudGlobalMap.lighting.z>.5;
 let observerHeight=cloudCoordinates.rows[1].w;
 var body=weather.density;
 let nearAlt=1.0-smoothstep(9000.0,22000.0,observerHeight);
 let breakup=cloudGlobalMap.cleanup.w;
 let handoff=max(1.0-nearAlt,smoothstep(.55,1.35,mip));
 let detailWeight=breakup*(1.0-handoff);
 let orbital=smoothstep(2.15,3.55,mip)*(1.0-nearAlt);
 let stratoWeight=breakup*handoff*(1.0-orbital)*(1.0-smoothstep(4.8,5.65,mip));
 let leoWeight=breakup*handoff*orbital*(1.0-smoothstep(5.25,6.35,mip))
  *(1.0-smoothstep(470000.0,1050000.0,observerHeight));
 // Fade local geometry by projected sample size, including when crossing a
 // distant cloud band horizontally at low altitude.
 let liquidWeight=select(0.0,1.0-smoothstep(2.15,3.20,mip),cloudSatelliteLiquidAt(point.height));
 if(stratoWeight>0.0&&liquidWeight<1.0){
  let hi=cloudGlobalSampleHighAlt(point.normal,68.0,max(0.0,mip-1.55));
  var coarse=hi.b;
  if(smallLobes||nearAlt>.5){coarse=saturate((cloudGlobalCoarseShape3D(point.normal,point.height,78.0,.00010)-.62)/.30);}
  let sheet=hi.b*.54+hi.r*.32+hi.a*.14;
  let ridge=mix(sheet,coarse,mix(.35,.62,nearAlt));
  let anvil=weather.heightFraction.y;
  let crownRise=.35*smoothstep(.18,.62,anvil)*nearAlt;
  let horizonNoise=vec4f(.13+(1.0-ridge)*.27,.15+(1.0-ridge)*(.46+crownRise),.12+(1.0-hi.g)*.50,.13+(1.0-ridge)*.48);
  let sheetNoise=vec4f(.08)+(1.0-vec4f(ridge,hi.r,hi.g,ridge))*vec4f(.62,.62,.58,.52);
  let threshold=mix(sheetNoise,horizonNoise,nearAlt);
  let horizonProfile=pow(weather.density,vec4f(.65,.88,.81,.81))*vec4f(1.17,1.65,1.28,1.3);
  let sheetProfile=weather.density*vec4f(1.64,2.3,1.68,1.7);
  var raised=saturate(mix(sheetProfile,horizonProfile,nearAlt));
  let crown=mix(.30,.88,smoothstep(.26,.82,ridge));
  raised.y*=1.0-nearAlt*smoothstep(crown-.22,crown,anvil);
  let carved=pow(smoothstep(vec4f(0),vec4f(.80),cloudValueErosion(raised,threshold)),vec4f(.62));
  body=mix(body,carved*vec4f(.52,.46,.60,.65),stratoWeight);
 }
 if((!CLOUD_REGIONAL_SEA_ENABLED||CLOUD_REGIONAL_SEA_SHADOW_ONLY)&&leoWeight>0.0&&liquidWeight<1.0){
  // Frontal billows and wisps remain continuous at the polar and antimeridian boundaries.
  let pattern=cloudOrbitalPattern(point.normal,mip,smallLobes);
  body+=(cloudOrbitalBody(weather.density,pattern)-weather.density)*leoWeight*.95;
 }
 if(detailWeight>0.0&&liquidWeight<1.0){
  let drift=cloudDetailDrift();
  let repeat=cloudCoordinates.rows[6].xyz;
  let repeatBank=repeat*.22;
  // Slightly wider horizontal aspect ratio for plump cumulus domes (no vertical stalactite stretch).
  let aspect=point.normal*point.height*.26;
  let bankPhase=cloudOrdinaryPhase(position,repeatBank,p[14].xyz+(drift+aspect)*repeatBank);
  let bank=saturate((textureSampleLevel(cloudShape,cloudLinear,bankPhase,0).r-.60)/.32);
  let shapeAmount=select(clamp(p[3],vec4f(0),vec4f(1)),vec4f(1,1,.85,1),defaultLayers);
  let coverageShape=smoothstep(.34,.70,bank);
  let domeRound=vec4f(1.0)-vec4f(.44,.32,.18,.18)*pow(max(vec4f(0.0),weather.heightFraction*2.0-1.0),vec4f(2.0));
  let raised=min(vec4f(.82,.86,.80,.84),pow(weather.density,vec4f(.50,.60,.66,.66))*vec4f(1.70,1.76,1.15,1.38))*mix(.58,1.12,coverageShape)*domeRound;
  let profile=select(saturate(weather.density*vec4f(1.28,2.45,1.30,1.45)),saturate(raised),defaultLayers);
  // Early-out before secondary 3D lobe/detail fetches when bank alone guarantees full erosion.
  let maxStructure=bank*.72+.28;
  let minErosion=mix(vec4f(.12,.16,.18,.20),vec4f(.78,.76,.74,.78),1.0-maxStructure);
  var volume=vec4f(0);
  if(any(profile>minErosion-vec4f(.09))){
   var structure=bank*.76+.55*.24;
   if(smallLobes&&mip<1.15){
    let lobePhase=bankPhase*2.75+vec3f(.31,.72,.19);
    let lobe=saturate((textureSampleLevel(cloudShape,cloudLinear,lobePhase,0).r-.60)/.32);
    structure=bank*.72+lobe*.28;
   }
   var erosion=mix(vec4f(.12,.16,.18,.20),vec4f(.78,.76,.74,.78),1.0-structure);
   if(smallLobes&&mip<.52&&p[22].x!=0.0&&any(profile>erosion-vec4f(.09))){
    let repeatDetail=cloudCoordinates.rows[7].xyz*.38;
    let detailPhase=cloudOrdinaryPhase(position,repeatDetail,p[16].xyz+drift*repeatDetail);
    let fine=saturate((textureSampleLevel(cloudDetail,cloudLinear,detailPhase,0).r-.52)/.36);
    let fineAmount=select(clamp(p[4],vec4f(0),vec4f(1)),vec4f(1,.85,.45,.70),defaultLayers);
    erosion+=(.55-fine)*.16*fineAmount*(1.0-smoothstep(.14,.52,mip));
   }
   volume=pow(smoothstep(vec4f(0),vec4f(.62),cloudValueErosion(profile,erosion)),vec4f(.62));
  }
  // Both erosion bands blend from the original profile so the handoff has no density bump.
  body+=(volume-weather.density)*shapeAmount*detailWeight;
  body=max(body,vec4f(0));
 }
 // Keep low-altitude & stratosphere 3D cloud decks bright and substantial while giving
 // orbital storm towers softer upper tapering and natural thin-deck translucency.
 let nearBoost=mix(1.0,3.7,nearAlt*(1.0-smoothstep(.25,2.0,mip)));
 let orbitTranslucency=mix(1.0,.82,smoothstep(2.0,5.0,mip));
 let strength=select(
  p[2]*cloudLayerDensity(weather.heightFraction),
  vec4f(.0105*nearBoost*orbitTranslucency,.0042*nearBoost,.00050,.0016),
  defaultLayers
 );
 if(seaWeight>0.0){
  body.x*=1.0-seaWeight;
  body.y*=mix(1.0,smoothstep(1850.0,2500.0,point.height),seaWeight);
 }
 var density=body*strength;
 var skyVisibility=1.0;
 if(liquidWeight>0.0){
  let deck=cloudSatelliteDeck(position,point,weather,mip);
  skyVisibility=mix(1.0,deck.skyVisibility,liquidWeight);
  density=mix(density,deck.density*vec4f(.0105*orbitTranslucency,.0042,0,0),liquidWeight);
 }
 let sum=dot(density,vec4f(1));
 let scattering=sum*p[13].w;
 let seaScattering=seaExt*p[13].w/max(p[13].w+p[14].w,1.0e-6);
 let media=CloudMediaSample(density/max(sum,1.0e-12),scattering+seaScattering,sum*p[14].w+scattering+seaExt,skyVisibility);
 if(cy.x>0.0){return cloudCombineCyclone(media,cloudCycloneDensity(position,cy,point,mip),cy.z);}
 return media;
}
fn cloudGlobalEmptySegment(origin:CloudPosition,direction:vec3f,span:f32,mip:f32)->bool {
 if(cloudHasRegionalSea()&&cloudCoordinates.rows[1].w<22000.0&&cloudRegionalSea.seaInfo.y<.99){return false;}
 let maxSkip=select(42000.0,150000.0,mip>=2.0);
 if(mip<1.0||span>maxSkip){return false;}
 let coarseOrigin=origin.high+origin.low;
 let middle=coarseOrigin+direction*(span*.5);
 let near=coarseOrigin+direction*(span*.12);
 let far=coarseOrigin+direction*(span*.88);
 if(cloudHasCyclones()&&(cloudCycloneNearBounds(normalize(middle))
  ||cloudCycloneNearBounds(normalize(near))||cloudCycloneNearBounds(normalize(far)))){return false;}
 if(cloudGlobalMap.geometry.x==0.0){return true;}
 let scale=cloudCoordinates.rows[0].xyz;
 let lod=max(1.5,mip+cloudGlobalMap.geometry.y+1.15);
 let floor=min(.006,cloudGlobalMap.source.w+.004);
 let clear=vec4f(floor);
 return all(cloudGlobalCoverage(cloudApplyGlobalDrift(middle),scale,lod)<=clear)
  &&all(cloudGlobalCoverage(cloudApplyGlobalDrift(near),scale,lod)<=clear)
  &&all(cloudGlobalCoverage(cloudApplyGlobalDrift(far),scale,lod)<=clear);
}
fn cloudFieldLocalShadowWeight()->f32 {
 if(!cloudUsesGlobalMap()){return 1.0;}
 return cloudGlobalLocalShadowWeight(cloudCoordinates.rows[1].w);
}
fn cloudGlobalReliefHeight(world:vec3f,scale:vec3f,lod:f32,mip:f32)->f32 {
 let normal=normalize(world);
 let cyclone=cloudCycloneReliefHeight(normal);
 if(!cloudUsesGlobalMap()){return cyclone;}
 let layers=cloudGlobalLayers(cloudGlobalCoverage(cloudApplyGlobalDrift(normal),scale,max(.36,lod)))
  *cloudCycloneEyeClearFactor(normal);
 let macroH=dot(layers,vec4f(.24,.46,.10,.08));
 let presence=smoothstep(.18,.76,layers.x+layers.y);
 let dome=cloudGlobalDome(normal,mip)*presence*cloudGlobalMap.cleanup.w;
 return max(macroH+dome*.18,cyclone);
}
fn cloudGlobalRelief(point:CloudWorldPoint,light:vec3f,mip:f32)->vec2f {
 if(!cloudUsesGlobalMap()&&!cloudHasCyclones()){return vec2f(0,1);}
 let observerHeight=cloudCoordinates.rows[1].w;
 let reliefGate=max(smoothstep(.75,2.6,mip),smoothstep(14000.0,28000.0,observerHeight)*.75);
 let strength=cloudGlobalMap.lighting.x*reliefGate;
 let sunHeight=dot(point.normal,light);
 let highSunEnd=select(.84,.95,cloudHasCyclones());
 let range=smoothstep(-.025,.08,sunHeight)*(1.0-smoothstep(highSunEnd,1.0,sunHeight));
 if(strength*range<=0.0){return vec2f(0,1);}
 let scale=cloudCoordinates.rows[0].xyz;
 let origin=point.normal*(cloudParameters.rows[18].w+point.height);
 let tangent=(light-point.normal*sunHeight)*mix(1.55,.55,clamp(sunHeight,0.0,1.0));
 let lod=max(.36,mip+cloudGlobalMap.geometry.y);
 let base=cloudGlobalReliefHeight(origin,scale,lod,mip);
 let near=cloudGlobalReliefHeight(origin+tangent*4500.0,scale,lod,mip);
 let far=cloudGlobalReliefHeight(origin+tangent*11000.0,scale,lod+.35,mip);
 let sunPos=max(0.0,sunHeight);
 let blocker=max(near-base-sunPos*.18,far-base-sunPos*.34);
 // Keep midday cloud relief gentle & natural on Phase A; enhance 3D cauliflower turret relief when cyclones are active.
 let grazing=1.0-smoothstep(.16,.72,sunHeight);
 let cycloneReliefBoost=select(1.0,1.55,cloudHasCyclones());
 let shade=mix(.95,2.25,grazing)*cycloneReliefBoost*strength*range*max(0.0,blocker);
 let highlight=mix(.18,.40,grazing)*cycloneReliefBoost*strength*range*max(0.0,base-mix(near,far,.35));
 return vec2f(shade,1.0+highlight);
}
