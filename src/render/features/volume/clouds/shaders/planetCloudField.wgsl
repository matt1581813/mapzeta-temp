struct CloudParameters { rows:array<vec4f,24> }
struct CloudCoordinates { rows:array<vec4f,9> }
struct PlanetMotion { volumeInfo:vec4f, motion:vec4f }
@group(1) @binding(0) var<uniform> cloudParameters:CloudParameters;
@group(1) @binding(4) var<uniform> planetMotion:PlanetMotion;
@group(3) @binding(0) var<uniform> cloudCoordinates:CloudCoordinates;
@group(2) @binding(0) var cloudLinear:sampler;
@group(2) @binding(2) var planetWeather:texture_2d<f32>;
@group(2) @binding(4) var planetParcel:texture_3d<f32>;
@group(2) @binding(5) var planetDetail:texture_3d<f32>;
@group(2) @binding(6) var cloudSTBN:texture_3d<f32>;
@group(2) @binding(17) var planetShape:texture_3d<f32>;
struct CloudWorldPoint { normal:vec3f, height:f32 }
fn cloudPositionFromEcef(high:vec3f,low:vec3f)->CloudPosition {
 return cloudPositionFromEcefWithMapping(high,low,cloudCoordinates.rows[0].xyz,cloudCoordinates.rows[8].xyz);
}
fn cloudFieldOpticalPoint(position:CloudPosition)->CloudWorldPoint {
 return CloudWorldPoint(normalize(position.high+position.low),cloudPositionHeight(position,vec2f(cloudCoordinates.rows[0].w,cloudCoordinates.rows[8].w)));
}
fn cloudFieldLayers()->vec4f {return vec4f(cloudGlobalMap.geometry.zw,cloudGlobalMap.geometry.w,cloudParameters.rows[18].w);}
fn cloudFieldTexelsPerMetre(mapping:vec3f)->f32 {return 1.0/75.0;}

// Kilometre-scale variations survive the orbital pixel footprint. Noise coordinates use
// the spherical surface, so a column casts the same relief at every sampled height.
fn planetBillows(p:vec3f,footprint:f32)->f32 {
 let world=normalize(p)*cloudParameters.rows[18].w;
 let drift=vec3f(planetMotion.motion.yz,0.);
 let roll=textureSampleLevel(planetParcel,cloudLinear,world/301000.+drift,0.).g;
 let curl=vec3f(.16,-.12,.07)*roll;
 let bank=textureSampleLevel(planetParcel,cloudLinear,world/119000.+curl+drift,0.).g;
 let crown=textureSampleLevel(planetParcel,cloudLinear,world/46000.+curl+drift,0.).g;
 let folds=textureSampleLevel(planetParcel,cloudLinear,world/19900.+curl+drift,0.).g;
 return (.53-roll)*.32+(.53-bank)*.53+(.53-crown)*.60*(1.-smoothstep(600.,2100.,footprint))
       +(.53-folds)*.28*(1.-smoothstep(260.,950.,footprint));
}
fn planetCoverage(position:vec3f,footprint:f32)->f32 {
 let radial=normalize(position);
 let azimuth=planetMotion.motion.x*2.*ATM_PI;
 let cs=cos(azimuth);let sn=sin(azimuth);
 let n=vec3f(cs*radial.x+sn*radial.y,cs*radial.y-sn*radial.x,radial.z);
 let mapLod=log2(max(1.,footprint*f32(textureDimensions(cloudGlobalImage).x)/(2.*ATM_PI*cloudParameters.rows[18].w)));
 let g=cloudGlobalCoverage(n,cloudCoordinates.rows[0].xyz,mapLod).x;
 var cover=g*cloudGlobalMap.geometry.x*2.5;
 let broad=smoothstep(42.,170.,footprint);
 if(broad>0.){cover+=broad*.34*planetBillows(position,footprint)*smoothstep(.02,.24,cover);}
 return clamp(cover,0.,1.);
}
// Three area-preserving horizontal shears break the repetition of 12 km parcels.
fn planetParcelUv(uv:vec2f)->vec2f {
 let a=uv+vec2f(.20*sin(2.49*uv.y+.55*sin(1.17*uv.y)),0.);
 let axis=vec2f(.8660254,.5);
 let b=a+vec2f(-axis.y,axis.x)*(.21*sin(2.63*dot(a,axis)));
 let across=dot(b,vec2f(axis.x,-axis.y));
 return b+axis.yx*(.19*sin(3.19*across+.48*sin(1.37*across)));
}
struct PlanetCrownColumn { anchor:vec3f, parcelHeight:f32, lift:f32 }
fn planetCrownColumn(n:vec3f,h:f32)->PlanetCrownColumn {
 let anchor=n*(cloudParameters.rows[18].w/12000.);
 var parcelAnchor=anchor;
 var parcelHeight=h;
 let crown=cloudGlobalMap.crown;
 let lift=1.-textureSampleLevel(planetParcel,cloudLinear,anchor/3.+vec3f(planetMotion.motion.yz,0.),0.).g;
 if(h>1150. && crown.x!=crown.y){
  // One world-fixed lift value per column. Stretch only above the connected deck;
  // this inverse remap fixes both the shoulder and the top of the ray-marched shell.
  let stretch=mix(crown.x,crown.y,smoothstep(crown.z,crown.w,lift));
  let above=h-1150.;
  parcelHeight=1150.+above/mix(stretch,1.,above/1800.);
  if(cloudGlobalMap.crownShear>0.){
   // An idealized wind shear leans the upper lobes. Keep the regional lift,
   // basal gaps and deck fixed, using the same displaced parcel for light and view rays.
   let east=cross(vec3f(0.,0.,1.),n);
   let downwind=east+.35*cross(n,east);
   let offset=above*smoothstep(0.,600.,above)*cloudGlobalMap.crownShear*mix(.65,1.25,lift);
   parcelAnchor-=downwind*(offset/12000.);
  }
 }
 return PlanetCrownColumn(parcelAnchor,parcelHeight,lift);
}
fn planetProjectionWeights(n:vec3f)->vec3f {
 let a=abs(n);
 let b=a*a*a*a; let v=b*b;
 return v/(v.x+v.y+v.z);
}
// Warp each unwrapped projection before the repeat sampler.
fn planetBoundary(n:vec3f,h:f32,coverage:f32,column:PlanetCrownColumn)->f32 {
 let anchor=n*(cloudParameters.rows[18].w/12000.);
 let parcelAnchor=column.anchor;
 let lift=column.lift;
 let w=planetProjectionWeights(n);
 let wind=planetMotion.motion.yz+vec2f(.8,.9);
 let z=clamp((column.parcelHeight-750.)/2200.,.008,.992);
 var s=vec3f(0.);
 if(w.x>.001){s+=w.x*textureSampleLevel(planetParcel,cloudLinear,vec3f(planetParcelUv(parcelAnchor.yz)+wind,z),0.).rba;}
 if(w.y>.001){s+=w.y*textureSampleLevel(planetParcel,cloudLinear,vec3f(planetParcelUv(parcelAnchor.zx)+wind+vec2f(.17,.43),z),0.).rba;}
 if(w.z>.001){s+=w.z*textureSampleLevel(planetParcel,cloudLinear,vec3f(planetParcelUv(parcelAnchor.xy)+wind+vec2f(.59,.27),z),0.).rba;}
 // Weakly covered columns lose the sheet between updrafts first. A regional lift
 // fluctuation clusters the openings and stays coherent from cloud base to top.
 let broken=1.-smoothstep(.39,.60,coverage+(lift-.5)*.32);
 // In thick banks the condensation deck bridges the gaps between higher shoulders.
 let deckBridge=smoothstep(.50,.75,coverage)*(1.-smoothstep(1080.,1530.,h));
 let distance=(s.xy-.5)*740.-vec2f(395.*s.z*(1.-deckBridge));
 if(broken==0.){return distance.x;}
 // In broken decks, subsiding air can clear an entire column between moist cores.
 // A horizontal slice of cellular noise gives kilometre-scale spacing at all heights.
 let betweenCores=textureSampleLevel(planetParcel,cloudLinear,anchor*.96+vec3f(.31,.26,.69)+vec3f(planetMotion.motion.yz,0.),0.).g;
 let drying=broken*430.*smoothstep(.45,.75,betweenCores);
 return max(distance.x-350.*broken,distance.y-35.*broken)-drying;
}
// The two weather channels and their height-dependent coverage filter follow
// three-geospatial (MIT, Shota Matsuda; see cloudSampling.wgsl). The satellite
// sets the moisture budget. The repeating field supplies only the local layout.
fn planetWeatherSheet(p:vec3f,n:vec3f,h:f32,coverage:f32,footprint:f32,column:PlanetCrownColumn)->f32 {
 let weatherPeriod=48000.;
 let parcelDrift=vec3f(planetMotion.motion.yz,0.);
 let uv=(column.anchor+parcelDrift)*(12000./weatherPeriod);
 let aspect=vec2f(.85,1.20);
 let weights=max(planetProjectionWeights(n)-.015,vec3f(0.));
 let w=weights/(weights.x+weights.y+weights.z);
 // Low-pass the weather field at the scale of a shoulder before the separate
 // 3D erosion. Tiny weather islands would otherwise become separate columns.
 let lod=log2(max(4.,footprint*f32(textureDimensions(planetWeather).x)*aspect.y/weatherPeriod));
 var weather=vec2f(0.);
 if(w.x>0.){weather+=w.x*textureSampleLevel(planetWeather,cloudLinear,uv.yz*aspect,lod).rg;}
 if(w.y>0.){weather+=w.y*textureSampleLevel(planetWeather,cloudLinear,uv.zx*aspect,lod).rg;}
 if(w.z>0.){weather+=w.z*textureSampleLevel(planetWeather,cloudLinear,uv.xy*aspect,lod).rg;}
 // A moist upper column also feeds its lower deck. Dry margins retain holes.
 let upper=max(weather.y,weather.x*mix(.3,.93,smoothstep(.30,.75,column.lift)));
 weather=vec2f(min(1.,weather.x+.78*weather.y),upper);
 let baseShift=170.*(column.lift-.5);
 let depth=vec2f(600.+205.*weather.x,820.+980.*smoothstep(.16,.83,upper));
 let heights=clamp((vec2f(h,mix(h,column.parcelHeight,.60))-vec2f(890.,990.)-baseShift)/depth,vec2f(0.),vec2f(1.));
 let x=2.*pow(heights,vec2f(.42,.52))-1.;
 let humidity=smoothstep(.14,.77,coverage+.34*(column.lift-.5));
 let lowerHumidity=smoothstep(.085,.72,coverage+.28*(column.lift-.5));
 // Weak lift can open a shallow sheet, while a saturated satellite column
 // keeps the shared deck even between updrafts.
 let subsidence=(1.-smoothstep(.31,.57,column.lift))*(1.-smoothstep(.50,.70,coverage));
 let amount=vec2f(mix(.16,.93,lowerHumidity),mix(.10,.82,humidity))*(1.-vec2f(.28,.18)*subsidence);
 let threshold=1.-amount*(1.-x*x);
 let body=clamp((mix(weather,vec2f(1.),.6)-threshold)/.6,vec2f(0.),vec2f(1.));
 if(max(body.x,body.y)==0.){return 0.;}
 let advected=p+parcelDrift*12000.;
 let shape=textureSampleLevel(planetShape,cloudLinear,advected*.00030,0.).r;
 let erosion=.96*(1.-shape)*cloudGlobalMap.cleanup.w;
 var density=clamp((body-erosion)/(1.-erosion),vec2f(0.),vec2f(1.));
 let detailWeight=cloudGlobalMap.cleanup.w*(1.-smoothstep(10.,45.,footprint));
 if(detailWeight>0. && max(density.x,density.y)>0.){
  let detail=textureSampleLevel(planetDetail,cloudLinear,advected*.006,0.).r;
  let cut=.24*detailWeight*mix(vec2f(pow(detail,6.)),vec2f(1.-detail),clamp((heights-.2)/.2,vec2f(0.),vec2f(1.)));
  density=clamp((density-cut)/(1.-cut),vec2f(0.),vec2f(1.));
 }
 let sheet=smoothstep(.045,.44,density.x+.88*density.y);
 return .012*sheet*smoothstep(.025,.17,coverage);
}
fn planetExtinction(p:vec3f,coverage:f32,footprint:f32)->f32 {
 if(coverage<=.025){return 0.;}
 let radius=length(p);let h=radius-cloudParameters.rows[18].w;
 if(h<750. || h>2950.){return 0.;}
 let nearWeight=1.-smoothstep(42.,170.,footprint);
 let wet=smoothstep(.03,.65,coverage);
 // Below a pixel, the satellite column fixes the mean optical thickness. Integrating the
 // beta profile through the full vertical span gives exactly the column optical depth.
 let profile=planetColumnProfile(coverage);
 let z=clamp((h-875.)/profile.x,0.,1.);
 let climate=6.*z*(1.-z)*profile.y/profile.x;
 if(nearWeight==0.){return climate;}
 let n=p/radius;
 let column=planetCrownColumn(n,h);
 if(cloudGlobalMap.localWeatherCoverage>0.){
  let sheet=planetWeatherSheet(p,n,h,coverage,footprint,column);
  return mix(climate,sheet*cloudGlobalMap.densityScale,nearWeight);
 }
 var boundary=planetBoundary(n,h,coverage,column) - mix(155.,-28.,wet);
 let roughness=cloudGlobalMap.cleanup.w;
 let wind=vec3f(planetMotion.motion.yz,0.);
 let coarse=textureSampleLevel(planetParcel,cloudLinear,p/3600.+wind,0.).g;
 let fine=textureSampleLevel(planetParcel,cloudLinear,p/1250.+vec3f(.21,.73,.13)+wind,0.).g;
 let ripples=textureSampleLevel(planetParcel,cloudLinear,p/507.+wind,0.).g;
 boundary+=roughness*((.55-coarse)*160.+(.54-fine)*98.+(.53-ripples)*46.)*(1.-smoothstep(75.,370.,footprint));
 let edge=28.+min(100.,footprint*.38);
 let density=smoothstep(-edge,edge*1.45,boundary);
 let resolved=.012*density*(.30+.70*wet)*smoothstep(.025,.17,coverage);
 return mix(climate,resolved*cloudGlobalMap.densityScale,nearWeight);
}

