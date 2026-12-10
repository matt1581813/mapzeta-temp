struct PlanetCloudRayResult {luminance:vec3f,opacity:f32,frontDistance:f32}
struct PlanetCloudLight {direct:vec3f,indirect:vec3f,bounce:vec3f}
fn planetIncident(p:vec3f,light:vec4f,color:vec4f)->PlanetCloudLight {
 let n=normalize(p);
 let h=max(.01,(length(p)-cloudParameters.rows[18].w)*.001);
 let sky=cloudSkyUnitResponse(h,dot(n,light.xyz))*color.rgb*light.w;
 let sun=cloudAirLightT(n*(atmosphere.radii.x+h),h,light.xyz)*color.rgb*light.w;
 return PlanetCloudLight(sun,sky,sun);
}
fn planetScattering(p:vec3f,view:vec3f,light:vec4f,color:vec4f,lunar:bool,g:f32,footprint:f32)->vec3f {
 let sun=light.xyz;
 let broad=smoothstep(42.,170.,footprint);
 let normal=normalize(p);
 let hemi=max(0.,dot(normal,sun));
 // At the terminator, Earth can shadow the ray entry while a distant crown
 // still sees the Sun. Use the same receiver for atmosphere and cloud shadow.
 var incident=planetIncident(p,light,color);
 if(lunar){
  let luma=vec3f(.2126,.7152,.0722);
  incident.bounce=vec3f(dot(incident.direct,luma));
  incident.indirect=mix(incident.indirect,vec3f(dot(incident.indirect,luma)),.5*smoothstep(.25,.75,hemi));
 }
 // Low-angle direct light keeps its atmospheric tint. Light diffused through the
 // deck gives shaded faces a less saturated fill at the same linear luminance.
 let diffuseFraction=.66*(1.-smoothstep(.10,.36,hemi));
 let fillLight=mix(incident.bounce,vec3f(dot(incident.bounce,vec3f(.2126,.7152,.0722))),diffuseFraction);
 var envelope=vec3f(0.);
 if(broad>0.){
  let local=planetBillows(p,footprint);
  let sunward=planetBillows(p+sun*1700.,footprint);
  let relief=clamp(1.+(.42*local+.80*(local-sunward))*cloudGlobalMap.lighting.x,.58,1.23);
  let litFace=smoothstep(.58,1.23,relief);
  envelope=(incident.direct*(.22*hemi)+mix(fillLight,incident.bounce,litFace)*.14)*relief+incident.indirect*.47;
 }
 if(broad>=1.){return envelope;}
 let d0=planetExtinction(p+sun*63.,g,footprint);
 let d1=planetExtinction(p+sun*215.,g,footprint);
 let d2=planetExtinction(p+sun*514.,g,footprint);
 let d3=planetExtinction(p+sun*1030.,g,footprint);
 let depth=(d0*124.+d1*216.+d2*391.+d3*630.)*cloudGlobalMap.lighting.x;
 let direct=exp(-depth);
 let bounce=exp(-.29*depth);
 let mu=dot(view,sun);
 let forward=.09/pow(max(.3,1.36-1.2*mu),1.5);
 let up=normalize(p);
 let overhead=planetExtinction(p+up*148.,g,footprint)*205.+planetExtinction(p+up*490.,g,footprint)*415.;
 let skyOpen=exp(-.65*overhead);
 let sunScatter=incident.direct*((.115+forward)*direct);
 let cloudFill=mix(fillLight,incident.bounce,direct)*(.085*bounce+.027+.014*exp(-.095*depth));
 let resolved=sunScatter+cloudFill+incident.indirect*(.18+.24*skyOpen);
 return mix(resolved,envelope,broad);
}
// Optical depth and the front moment use the same quadrature as radiance.
struct PlanetCrownIntegral {
 radiance:vec3f,
 transmittance:f32,
 moment:f32
}
fn planetAccumulateCrown(state:ptr<function,PlanetCrownIntegral>,sample:vec4f,width:f32,offset:f32) {
 let absorbed=(*state).transmittance*(1.-exp(-sample.a*width));
 (*state).radiance+=absorbed*sample.rgb;
 (*state).moment+=absorbed*offset;
 (*state).transmittance-=absorbed;
}
fn planetIntegrateCrown(base:vec3f,t:f32,dir:vec3f,spacing:f32,count:u32,phase:f32,
 coverageEnds:vec2f,left:f32,coverageSpan:f32,footprint:f32)->PlanetCrownIntegral {
 let sun=atmosphere.sunDirectionLux;
 let moon=atmosphere.moonDirectionLux;
 var state=PlanetCrownIntegral(vec3f(0),1.,0.);
 for(var j=0u;j<count;j+=2u){
  let pairCount=min(2u,count-j);
  let firstOffset=(f32(j)+phase)*spacing;
  var evaluations=pairCount;
  var coarse=PlanetCrownIntegral(vec3f(0),1.,0.);
  var fine=PlanetCrownIntegral(vec3f(0),1.,0.);
  var firstLuminance=0.;
  var refinement=0.;
  for(var k=0u;k<evaluations;k++){
   var offset=firstOffset+f32(k)*spacing;
   var width=spacing;
   if(k>=2u){
    width=.5*spacing;
    offset=(f32(j)+.5*(f32(k-2u)+phase))*spacing;
   }
   let p=base+dir*(t+offset);
   let coverage=mix(coverageEnds.x,coverageEnds.y,clamp((t+offset-left)/coverageSpan,0.,1.));
   let sigma=planetExtinction(p,coverage,footprint);
   var light=vec3f(0);
   if(sigma>.000002){
    if(sun.w>0.){light=planetScattering(p,dir,sun,atmosphere.sunColor,false,coverage,footprint);}
    if(moon.w>0.){light+=planetScattering(p,dir,moon,atmosphere.moonColor,true,coverage,footprint);}
    let point=vec4f(light,sigma);
    if(k<2u){planetAccumulateCrown(&coarse,point,width,offset);}
    else{planetAccumulateCrown(&fine,point,width,offset);}
   }
   let luminance=dot(light,vec3f(.2126,.7152,.0722));
   if(k==0u){firstLuminance=luminance;}
   if(k==1u){
    let contrast=abs(firstLuminance-luminance)/max(1e-8,max(firstLuminance,luminance));
    // Reintegrate the whole pair: its sunward boundary can precede the first sample.
    refinement=smoothstep(.12,.32,contrast);
    if(refinement>0.){evaluations=6u;}
   }
  }
  state.radiance+=state.transmittance*mix(coarse.radiance,fine.radiance,refinement);
  state.moment+=state.transmittance*mix(coarse.moment,fine.moment,refinement);
  state.transmittance*=mix(coarse.transmittance,fine.transmittance,refinement);
 }
 return state;
}
fn cloudMarchRadianceWithFootprint(origin:CloudPosition,dir:vec3f,interval:vec2f,jitter:f32,texels:f32,pixel:vec2f,slope:f32)->PlanetCloudRayResult {
 if(cloudGlobalMap.densityScale==0.){return PlanetCloudRayResult(vec3f(0),0.,0.);}
 let base=origin.high+origin.low;
 let sun=atmosphere.sunDirectionLux;let moon=atmosphere.moonDirectionLux;
 let extent=interval.y;
 let camera=(cloudCoordinates.rows[1].xyz+cloudCoordinates.rows[2].xyz)*cloudCoordinates.rows[0].xyz;
 let entryFootprint=select(length(base-camera)*slope*75.,texels*75.,texels>1.);
 var broadSource=vec3f(0.);var sourceDistance=-1.e6;
 let looksDown=dot(dir,normalize(base))<-.15;
 var t=0.;var T=1.;var L=vec3f(0);var firstMoment=0.;
 var left=0.;var right=0.;var g0=planetCoverage(base,entryFootprint);var g1=g0;
 let samplePhase=.5+(jitter-.5)*.27;
 // A sub-percent remainder is visible against an HDR disk. Resolve its path
 // down to the precision of the stored cloud opacity, including neighboring rays.
 let diskAlignment=max(select(-1.,dot(dir,sun.xyz),sun.w>0.),select(-1.,dot(dir,moon.xyz),moon.w>0.));
 let stopT=mix(.009,1e-7,smoothstep(.9998,.99995,diskAlignment));
 for(var i=0u;i<160u;i++){
  if(t>=extent||T<stopT){break;}
  let footprint=entryFootprint+slope*75.*t;
  var spacing=min(1450.,max(32.+t*.041,footprint*.44));
  if(t>25000.){spacing=max(spacing,(extent-t)/f32(160u-i));}
  if(entryFootprint>=170.){spacing=min(spacing,max(extent/32.,32.));}
  let step=min(extent-t,spacing);
  // The finest erosion cells span about 63 m. Long intervals need multiple density
  // samples while that detail is visible. The unresolved orbital column needs only one.
  let detailWeight=1.-smoothstep(42.,170.,footprint);
  let resolvedSamples=step/(56.+footprint*.85);
  let sampleCount=u32(clamp(ceil(mix(1.,resolvedSamples,detailWeight)),1.,6.));
  let sampleSpacing=step/f32(sampleCount);
  let coveragePosition=select(t+step*.5,t+step*samplePhase,sampleCount==1u);
  if(coveragePosition>=right){
   left=right;g0=g1;right=min(extent,coveragePosition+max(1250.,step*2.));
   g1=planetCoverage(base+dir*right,footprint);
  }
  let coverageSpan=max(1.,right-left);
  // Resolve the lit crown above the connected deck at its existing density positions.
  let segmentStart=base+dir*t;
  if(sampleCount>1u && footprint<42. && (looksDown || length(segmentStart+dir*(.5*step))-cloudParameters.rows[18].w>1150.)){
   let crown=planetIntegrateCrown(base,t,dir,sampleSpacing,sampleCount,samplePhase,
    vec2f(g0,g1),left,coverageSpan,footprint);
   L+=T*crown.radiance;
   firstMoment+=T*(t*(1.-crown.transmittance)+crown.moment);
   T*=crown.transmittance;
   t+=step;
   continue;
  }
  var segmentTransmittance=1.;
  var segmentMoment=0.;
  for(var j=0u;j<sampleCount;j++){
   let offset=(f32(j)+samplePhase)*sampleSpacing;
   let coverage=mix(g0,g1,clamp((t+offset-left)/coverageSpan,0.,1.));
   let sigma=planetExtinction(base+dir*(t+offset),coverage,footprint);
   if(sigma>.000002){
    let absorbed=segmentTransmittance*(1.-exp(-sigma*sampleSpacing));
    segmentMoment+=absorbed*offset;
    segmentTransmittance-=absorbed;
   }
  }
  let opacity=1.-segmentTransmittance;
  if(opacity>0.){
   // Evaluate lighting once, at the absorption-weighted distance also used for reprojection.
   let x=t+segmentMoment/opacity;
   let p=base+dir*x;
   let coverage=mix(g0,g1,clamp((x-left)/coverageSpan,0.,1.));
   let weight=T*opacity;
   var scatter=broadSource;
   if(footprint<170. || x-sourceDistance>max(550.,footprint)){
    scatter=vec3f(0.);
    if(sun.w>0.){scatter=planetScattering(p,dir,sun,atmosphere.sunColor,false,coverage,footprint);}
    if(moon.w>0.){scatter+=planetScattering(p,dir,moon,atmosphere.moonColor,true,coverage,footprint);}
    if(footprint>=170.){broadSource=scatter;sourceDistance=x;}
   }
   L+=weight*scatter;firstMoment+=weight*x;T-=weight;
  }
  t+=step;
 }
 return PlanetCloudRayResult(L,1.-T,firstMoment/max(.000001,1.-T));
}
