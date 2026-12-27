@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
  let xy=vec2i(pixel.xy);/* ATM_HDR_SCENE_COLOR */
  let uv=(pixel.xy-atmosphere.viewport.xy)/atmosphere.viewport.zw;
/* ATM_SCENE_DEPTH_AERIAL */
  var ground=vec3f(0.0);
  var surfPosW=vec3f(0.0);
  if(validSurface) {
    surfPosW=(atmosphere.inverseViewRotation*vec4f(surfPosEC,0.0)).xyz;
    let cleanSrc=max(source.rgb,vec3f(0.0));
    if(atmosphere.display.w>.5 && atmosphere.display.w<2.5) {
      if(atmosphere.display.w>1.5) {
        ground=cleanSrc;
      } else {
        ground=atm_inverseReinhard(max(source.rgb/max(source.a,1.0e-20),vec3f(0.0)))*coverage;
      }
    } else {
      ground=cleanSrc*atmosphere.display.x;
    }
  }
  var surfCloudSh=1.0;
/* ATM_VOLUMETRIC_SURFACE_SHADOW */
  if(validSurface && atmosphere.displayOptions.y>.5) {
    let surfScaledKm=surfPosW*atmosphere.mapScale.xyz;
    let surfAltKm=atm_height(atmosphere.observer.xyz,atmosphere.observer.w,surfScaledKm);
    let oceanMask=1.0-smoothstep(0.0025,0.010,abs(surfAltKm));
    if(oceanMask>0.001) {
      let surfDir=surfScaledKm/max(length(surfScaledKm),1.0e-6);
      let rObs=atmosphere.radii.x+atmosphere.observer.w;
      let horizon=-sqrt(max(0.0,atmosphere.observer.w*(2.0*atmosphere.radii.x+atmosphere.observer.w)))/rObs;
      let muView=dot(surfDir,atmosphere.localUp.xyz);
      let dep=max(0.0,horizon-muView);
      var phi=atan2(dot(surfDir,atmosphere.localY.xyz),dot(surfDir,atmosphere.localX.xyz))/(2.0*ATM_PI);
      if(phi<0.0) {phi+=1.0;}
      let sunElevO=select(-0.1,dot(atmosphere.localUp.xyz,atmosphere.sunDirectionLux.xyz),atmosphere.sunDirectionLux.w>0.0);
      let twiOceanW=1.0-smoothstep(-0.008,0.016,sunElevO);
      let dayHighSunW=smoothstep(0.18,0.65,sunElevO);
      // Band-limited 3-octave world-space wind-wave slope on the ocean surface (fades before Nyquist distance so moving cameras never alias).
      let enWave=vec2f(dot(surfPosW,atmosphere.localX.xyz),dot(surfPosW,atmosphere.localY.xyz));
      let pxFootM=max(0.5,surfDistM*0.00085);
      let wFade1=1.0-smoothstep(14.0,58.0,pxFootM);
      let wFade2=1.0-smoothstep(45.0,185.0,pxFootM);
      let wFade3=1.0-smoothstep(160.0,680.0,pxFootM);
      var waveSlope=vec2f(0.0);
      if(wFade3>0.005) {
        let p1=enWave*0.072;
        let p2=vec2f(enWave.x*0.80+enWave.y*0.60,-enWave.x*0.60+enWave.y*0.80)*0.023;
        let p3=vec2f(enWave.x*0.56-enWave.y*0.83,enWave.x*0.83+enWave.y*0.56)*0.0068;
        let warp2=vec2f(sin(p3.y*1.7+0.4),cos(p3.x*1.5-0.3))*0.85;
        waveSlope+=vec2f(cos(p1.x+sin(p1.y*0.7+p2.x*0.4)),cos(p1.y*1.15-sin(p1.x*0.6+p2.y*0.4)))*(0.0062*wFade1);
        waveSlope+=vec2f(cos(p2.x*1.1+warp2.x+0.7),sin(p2.y*0.95+warp2.y+1.3))*(0.0048*wFade2);
        waveSlope+=vec2f(sin(p3.x+0.55*cos(p3.y*1.3)),cos(p3.y-0.55*sin(p3.x*1.2)))*(0.0034*wFade3);
      }
      let upSurf=normalize(atmosphere.localUp.xyz+surfScaledKm/max(atmosphere.radii.x,1.0));
      let nWave=normalize(upSurf+atmosphere.localX.xyz*waveSlope.x+atmosphere.localY.xyz*waveSlope.y);
      let vFromCam=surfPosW/max(surfDistM,1.0);
      let cosInc=clamp(-dot(vFromCam,nWave),0.0,1.0);
      let oneMinusCos=1.0-cosInc;
      let o2=oneMinusCos*oneMinusCos;
      let schlickF=0.021+0.979*(o2*o2*oneMinusCos);
      // Remap overly electric ultramarine base globe tint (`28_sunny`, `31_sunny`) to physical deep-ocean seawater absorption (deep teal-navy).
      let groundLum=dot(ground,vec3f(0.2126,0.7152,0.0722));
      let electricBlue=max(0.0,ground.b-max(ground.r,ground.g)*1.35);
      let deepSeaBody=mix(ground,vec3f(groundLum*0.24,groundLum*0.66+electricBlue*0.18,groundLum*0.92+electricBlue*0.30),dayHighSunW*0.86);
      let reflMu=clamp(horizon+dep*mix(0.28,0.26,twiOceanW)+waveSlope.y*0.25+mix(0.010,0.016,twiOceanW),horizon+0.004,0.92);
      let reflV=0.5+0.5*sqrt(clamp((reflMu-horizon)/max(1.0-horizon,1.0e-6),0.0,1.0));
      let skyScaleO=atmosphere.dispatch.xyz*(atmosphere.displayOptions.w*atmosphere.displayOptions.y);
      let reflSky=atm_skySample(vec2f(phi,reflV)).rgb*skyScaleO;
      let domeSky=atm_skySample(vec2f(phi,0.72)).rgb*skyScaleO;
      let dayFresnel=clamp(mix(schlickF,0.032+0.78*exp(-dep*4.8),0.45),0.022,0.88);
      let twiFresnel=0.016+0.068*exp(-dep*5.2);
      let lowSunDayW=(1.0-twiOceanW)*(1.0-smoothstep(0.02,0.20,sunElevO));
      let fresnel=mix(mix(dayFresnel,dayFresnel*0.38,lowSunDayW),twiFresnel,twiOceanW);
      let waterScatter=domeSky*vec3f(0.010,0.022,0.034)*mix(0.42,1.0,twiOceanW)*(1.0-0.75*lowSunDayW);
      var sunGlint=vec3f(0.0);
      if(atmosphere.sunDirectionLux.w>0.0 && sunElevO>0.01) {
        let hVec=normalize(atmosphere.sunDirectionLux.xyz-vFromCam);
        let ndh=max(0.0,dot(nWave,hVec));
        let rough2=mix(0.026,0.052,1.0-wFade2);
        let denom=ndh*ndh*(rough2-1.0)+1.0;
        let ggxD=rough2/(ATM_PI*max(denom*denom,1.0e-5));
        let glintRad=min(ggxD*0.018,0.85)*surfCloudSh*smoothstep(0.01,0.16,sunElevO);
        sunGlint=domeSky*vec3f(1.35,1.28,1.15)*glintRad;
      }
      let cloudShRefl=mix(mix(0.42,0.88,twiOceanW),1.0,surfCloudSh);
      let oceanSurface=deepSeaBody*(1.0-fresnel*oceanMask)+((reflSky*fresnel*vec3f(0.90,0.94,0.99)+waterScatter)*cloudShRefl+sunGlint)*oceanMask;
      ground=max(oceanSurface,vec3f(0.0));
    }
  }
  var background=vec3f(0.0);
  var alpha=1.0;
  var viewRay=AtmosphereRay(vec3f(0.0),vec3f(0.0),0.0);
  var hasViewRay=false;
  if(coverage<1.0) {
    viewRay=atm_pixelRay(uv);
    hasViewRay=true;
    var sun=vec4f(0.0);
    if(atmosphere.display.y>0.0) {sun=textureLoad(sunColor,xy,0);}
    var moon=vec4f(0.0);
    if(atmosphere.display.z>0.0) {moon=textureLoad(moonColor,xy,0);}
    let sky=atm_skySample(atm_skyUv(viewRay,uv)).rgb*atmosphere.dispatch.xyz+atm_celestialAureoles(viewRay,coverage);
    let bodies=sun.rgb*atmosphere.display.y*(1.0-moon.a)+moon.rgb*atmosphere.display.z;
    var bgBase=atmosphere.background.rgb;
    if(atmosphere.display.w<=1.5) {bgBase=atm_inverseReinhard(bgBase);}
    background=bgBase*atmosphere.background.a+sky*atmosphere.displayOptions.w*atmosphere.displayOptions.y+bodies;
/* ATM_BACKGROUND_ALPHA */
  }
  var apScale=1.0;
  if(validSurface && atmosphere.sunDirectionLux.w>0.0) {
    let pSurfDir=surfPosW/max(length(surfPosW),1e-6);
    let sunElev=dot(atmosphere.localUp.xyz,atmosphere.sunDirectionLux.xyz);
    let cosSun=dot(pSurfDir,atmosphere.sunDirectionLux.xyz);
    // Calm unoccluded forward-Mie AP glare and studio fill on close backlit grazing mountain silhouettes (<12 km).
    let lowBacklitNear=smoothstep(0.80,0.99,cosSun)*(1.0-smoothstep(0.01,0.13,sunElev))*(1.0-smoothstep(4200.0,14000.0,surfDistM));
    apScale=mix(1.0,0.06,lowBacklitNear)*mix(0.45,1.0,surfCloudSh);
    let extremeBacklit=lowBacklitNear*(1.0-smoothstep(0.015,0.085,sunElev));
    let depthTone=mix(0.72,1.12,smoothstep(900.0,4800.0,surfDistM));
    ground*=mix(1.0,0.22*depthTone,extremeBacklit);
  }
  var combined=max(ground*AP.a+AP.rgb*(atmosphere.displayOptions.w*coverage*apScale)+background*(1.0-coverage),vec3f(0.0));
/* ATM_VOLUMETRIC_FROXEL_APPLY */
  let cFin=(bitcast<vec3u>(combined)&vec3u(0x7f800000u))!=vec3u(0x7f800000u);
  let aFin=(bitcast<u32>(alpha)&0x7f800000u)!=0x7f800000u;
  let combSafe=select(vec3f(0.0),clamp(combined,vec3f(0.0),vec3f(1.0e12)),cFin);
  let alphaSafe=select(1.0,clamp(alpha,0.0,1.0),aFin);
  return vec4f(combSafe,alphaSafe);
}
