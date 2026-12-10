struct WeatherCoordinates {rows:array<vec4f,9>}
@group(3) @binding(0) var<uniform> weatherCoords:WeatherCoordinates;
struct CloudViewParameters {inverseProjection:mat4x4f,inverseViewRotation:mat4x4f,viewport:vec4f,photometry:vec4f}
@group(3) @binding(2) var<uniform> cloudView:CloudViewParameters;
@group(2) @binding(10) var weatherNoise:texture_3d<f32>;
@group(2) @binding(11) var cloudSceneColor:texture_2d<f32>;
@group(2) @binding(12) var cloudOpaqueCoverage:texture_2d<f32>;
@group(2) @binding(13) var cloudSceneDepth:texture_depth_2d;
@vertex fn cloudVertexMain(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {
    let vertices=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(vertices[index],0,1);
}
struct CloudSceneRay {origin:vec3f,direction:vec3f,enter:f32,end:f32,truncatedLimit:f32}
fn cloudRayForCoverage(pixel:vec2f,covered:bool)->CloudSceneRay{
    let uv=pixel/cloudView.viewport.xy;
    let nearH=cloudView.inverseProjection*vec4f(uv*vec2f(2,-2)+vec2f(-1,1),1,1);
    let near=nearH.xyz/nearH.w;
    let ortho=cloudView.viewport.z>.5;
    let originEC=select(vec3f(0.),vec3f(near.xy,0.),ortho);
    let directionEC=select(normalize(near),vec3f(0.,0.,-1.),ortho);
    let offset=(cloudView.inverseViewRotation*vec4f(originEC,0.)).xyz;
    let relative=(weatherCoords.rows[1].xyz-v.anchorHigh.xyz)+(weatherCoords.rows[2].xyz-v.anchorLow.xyz);
    let origin=toChart((relative+offset)*v.mapping.xyz);
    let scaled=toChart((cloudView.inverseViewRotation*vec4f(directionEC,0.)).xyz*v.mapping.xyz);
    let k=length(scaled);
    let d=scaled/k;
    let top=shell(origin,d,slabCeiling());
    let bottom=shell(origin,d,select(contextFloor(),0.,v.weather.w*atlases.blendRainMistShear.z>0.));
    var begin=max(top.x, max(0.,dot(near-originEC,directionEC)*k));
    var end=top.y;
    if(bottom.x>begin){end=min(end,bottom.x);}else if(bottom.y>begin){begin=bottom.y;}
    let ground=shell(origin,d,0.);
    if(ground.x>=0.){end=min(end,ground.x);}
    var truncated=-1.;
    if(covered){
        let surface=MZ_reconstructSceneDepth(pixel,textureLoad(cloudSceneDepth,vec2i(pixel),0),vec4f(0,0,cloudView.viewport.xy),cloudView.inverseProjection,true);
        if(surface.valid){
            let limit=dot(surface.positionEC-originEC,directionEC)*k;
            if(limit<end){end=limit;truncated=limit;}
        }
    }
    return CloudSceneRay(origin,d,begin,end,truncated);
}
fn cloudSceneRay(pixel:vec2f)->CloudSceneRay{
    return cloudRayForCoverage(pixel,textureLoad(cloudOpaqueCoverage,vec2i(pixel),0).a>0.);
}
struct CloudLayerSignal{color:vec4f,front:f32}
const WEATHER_MIN_STEP=30.;
const WEATHER_STEP_GROWTH=.0155;
const WEATHER_MAX_STEP=420.;
fn weatherPhase(mu:f32,g:f32)->f32{
    let d=max(.001,1.+g*g-2.*g*mu);
    return (1.-g*g)/(12.56637*d*sqrt(d));
}

fn wetMist(p:vec3f,h:f32,rain:f32)->f32 {
    if(v.weather.w<=0. || h>4200.){return 0.;}
    let pos=(v.up.xyz*6371000.+v.east.xyz*p.x+v.north.xyz*p.y)/69000.;
    let humid=textureSampleLevel(noiseVolume,wrapSampler,pos,0.).g;
    return atlases.blendRainMistShear.z*v.weather.w*(.000006+.000031*humid+.00010*smoothstep(0.,.0011,rain))*exp(-max(0.,h)/990.);
}
fn weatherAirCover(p:vec3f,h:f32)->vec2f {
    if(h>=slabCeiling()){return vec2f(1.);}
    // The cache stores vertical optical depth to the cloud top. Integrate two altitude
    // intervals at their sunward midpoints to account for gaps in a slanted rain curtain.
    let halfDepth=.5*max(0.,slabCeiling()-h);
    let mu=max(.08,v.sun.z);
    let shift=vec3f(v.sun.xy*(.5*halfDepth/mu),0.);
    let middle=h+halfDepth;
    let lower=max(0.,coarse(p+shift,h).g-coarse(p+shift,middle).g);
    let upper=coarse(p+3.*shift,middle).g;
    return vec2f(exp(-(lower+upper)/mu),.24+.76*exp(-.27*coarse(p,h).g));
}
// Integrate in mapped km as in AtmosphereMedium. Sample cloud cover in the same
// earth-fixed metre chart as the wet mist, separately for beam and diffuse sky.
fn weatherAirToCloud(airRay:AtmosphereRay,chartRay:CloudSceneRay,rangeKm:f32)->CloudAirTransfer {
    let segment=atm_segment(airRay);
    let end=min(segment.end,rangeKm);
    let span=max(0.,end-segment.entry);
    // span excludes the vacuum before atmosphere entry. Grazing rays cross hundreds of
    // kilometres of stratified air; two near-field samples leave distant cloud edges unattenuated.
    let count=min(64u,max(select(2u,8u,WEATHER_REFERENCE),u32(ceil(span/12.))));
    var trans=vec3f(1.);
    var light=vec3f(0.);
    var start=segment.entry;
    for(var i=1u;i<=count;i++){
        let next=segment.entry+.5*span*(1.-cos(ATM_PI*f32(i)/f32(count)));
        let ds=next-start;
        let t=.5*(start+next);
        let delta=airRay.direction*t;
        let h=atm_height(airRay.origin,airRay.height,delta);
        let position=airRay.origin+delta;
        let density=atm_density(h);
        let extinction=atm_extinction(density);
        let cover=weatherAirCover(chartRay.origin+chartRay.direction*(1000.*t),1000.*h);
        // The direct beam is shadowed. Light returned by the cloud deck arrives
        // from many directions; the angular mean of a normalized phase is 1/(4*pi).
        let sigmaS=atmosphere.rayleigh.rgb*density.x+atmosphere.mieScatter.rgb*density.y;
        let daylight=smoothstep(-.13,.02,dot(position,atmosphere.sunDirectionLux.xyz)/(atmosphere.radii.x+h));
        let deck=sigmaS*v.light.rgb*(v.weather.y*(1.-cover.x)*cover.y*daylight/(4.*ATM_PI));
        let source=cloudAirOneSource(position,h,airRay.direction,density,atmosphere.sunDirectionLux,atmosphere.sunColor,cover.x)
                 +cloudAirOneSource(position,h,airRay.direction,density,atmosphere.moonDirectionLux,atmosphere.moonColor,1.)+deck;
        light+=trans*cloudAirCell(source,extinction,ds);
        trans*=exp(-extinction*ds);
        start=next;
    }
    return CloudAirTransfer(light,trans,segment.entry,max(end,segment.entry),segment.ground&&rangeKm>=segment.end,span>0.);
}
fn weatherCloudSource(m:vec2f,h:f32,mu:f32,phase:vec4f,targetLight:LightingTargets,sun:vec3f,skylight:vec3f,sunHeight:f32,daylight:f32)->vec3f {
    let wet=m.y/max(m.x+m.y,1.e-8);
    let omega=mix(v.weather.y,.962,wet);
    let g=mix(.72,.82,wet);
    var p0=phase.x;
    if(wet>0.){p0=.87*weatherPhase(mu,g)+.13*weatherPhase(mu,-.27); }
    let solar=targetLight.sunOrders;
    let oct=.46*p0*solar.x+.26*omega*phase.y*solar.y
            +.18*omega*omega*phase.z*solar.z+.10*omega*omega*omega*phase.w*solar.w;
    let sky=targetLight.skyVis;
    let orders=dot(sky,vec3f(.38,.36,.26));
    let diffuse=skylight*(.062+.90*orders);
    let bounce=vec3f(.046,.056,.061)*(.35+.65*sky.z)*daylight;
    var fill=1.;
    if(v.source.w>=4.9 && sunHeight>.17){
        fill-=.25*smoothstep(.17,.48,sunHeight)*(1.-smoothstep(.20,.82,orders))*(1.-smoothstep(850.,2800.,h))*(1.-wet);
    }
    // Hemispherical illumination uses the Scene sky irradiance calibration at EV100 15.
    return omega*(sun*oct+1.65*(diffuse+bounce)*fill);
}
fn cloudEvaluateLayerForRay(ray:CloudSceneRay,pixel:vec2f,slice:i32)->CloudLayerSignal{
    let span=ray.end-ray.enter;
    if(span<=0.){return CloudLayerSignal(vec4f(0.),-1.);}
    let jitter=textureLoad(weatherNoise,vec3i(vec2i(pixel)%128,slice%64),0).r;
    let realtime=!WEATHER_REFERENCE;
    let minStep=select(18.,WEATHER_MIN_STEP,realtime);
    let maxStep=select(150.,WEATHER_MAX_STEP,realtime);
    let growth=select(.004,WEATHER_STEP_GROWTH,realtime);
    let mu=dot(ray.direction,v.sun.xyz);
    let dryPrimary=.87*weatherPhase(mu,.72)+.13*weatherPhase(mu,-.27);
    let phase=vec4f(dryPrimary,weatherPhase(mu,.47),weatherPhase(mu,.21),weatherPhase(mu,.07));
    var distance=ray.enter;
    var trans=1.;
    var radiance=vec3f(0.);
    var front=-1.;
    var weightedDistance=0.;
    var mistLight=vec2f(1.);
    var nextMistLight=ray.enter;
    let chart=realtime && v.march.z<.5 && v.wind.z==0. && atlases.cycloneWindQuality.x<.5 && abs(weatherNormal(ray.origin).x)>.29;
    var start=ray.enter;var end=start;
    var a:RayChartPoint;var b:RayChartPoint;
    if(chart){b=rayChartPoint(ray.origin+ray.direction*start);}
    for(var i=0u;i<512u;i++){
        if(distance>=ray.end || trans<v.march.x){break;}
        let step=min(ray.end-distance,min(maxStep,minStep+growth*distance));
        let noise=fract(jitter+f32(i)*.61803399)-.5;
        let t=distance+step*(.5+select(.30,.43,realtime)*noise);
        let p=ray.origin+ray.direction*t;
        let h=heightOf(p);
        var material:WeatherSample;
        var mist=0.;
        if(chart){
            if(t>=end){
                start=end;a=b;
                end=max(t,end)+clamp(550.+.055*t,550.,2600.);
                b=rayChartPoint(ray.origin+ray.direction*end);
            }
            let u=(t-start)/(end-start);
            let pathSlope=abs(dot(p+vec3f(0.,0.,v.up.w),ray.direction)/(v.up.w+h))+(end-start)/v.up.w;
            material=rayAtlasSample(a,b,u,h,1.-smoothstep(8500.,36000.,t),end-start,pathSlope);
            if(v.weather.w>0. && h<4200.){
                let humid=mix(a.humidityMist,b.humidityMist,u);
                mist=atlases.blendRainMistShear.z*v.weather.w*(.000006+.000031*humid+.00010*smoothstep(0.,.0011,material.medium.y))*exp(-max(0.,h)/990.);
            }
        }else{
            material=weatherField(p,h,WEATHER_REFERENCE || t<8500.);
            mist=wetMist(p,h,material.medium.y);
        }
        let m=material.medium;
        let sigma=m.x+m.y;
        var ds=step;
        if(sigma<=1.e-7){ds=min(ray.end-distance,max(step,material.clearance));}
        let extinction=sigma+mist;
        if(extinction>1.e-8){
            // In orbit the cloud and the observer can be on opposite sides of the terminator.
            // Use this scattering point's spherical normal in the same ENU chart as the solar direction.
            let up=(p+vec3f(0.,0.,v.up.w))/(v.up.w+h);
            let hKm=max(0.,h*.001);
            let sunHeight=dot(up,v.sun.xyz);
            let daylight=smoothstep(-.13,.02,sunHeight);
            let direct=cloudAirLightT(up*(atmosphere.radii.x+hKm),hKm,v.sun.xyz)*vec3f(14.,13.75,13.2);
            var source=vec3f(0.);
            if(sigma>1.e-7){
                let lighting=weatherTargets(p,h,material);
                let incidentSky=cloudSkyUnitResponse(hKm,sunHeight);
                let skyScale=clamp(.82+2.*dot(incidentSky,vec3f(.2126,.7152,.0722)),.82,1.28);
                let skylight=mix(vec3f(.23,.29,.42),vec3f(.48,.62,.85),smoothstep(.015,.43,sunHeight))*skyScale*daylight;
                source=sigma*weatherCloudSource(m,h,mu,phase,lighting,direct,skylight,sunHeight,daylight);
            }
            if(mist>0.){
                if(t>=nextMistLight){
                    mistLight=weatherAirCover(p,h);
                    nextMistLight=t+clamp(175.+.012*t,175.,1250.);
                }
                source+=mist*(.40*vec3f(.42,.49,.58)*mistLight.y*daylight+direct*weatherPhase(mu,.62)*mistLight.x);
            }
            let alpha=1.-exp(-extinction*ds);
            let weight=trans*alpha;
            radiance+=weight*(source/extinction);
            weightedDistance+=weight*t;
            if(front<0. && 1.-trans+weight>.012){front=t;}
            trans*=1.-alpha;
        }
        distance+=ds;
    }
    let opacity=1.-trans;
    if(opacity<=1.e-6){return CloudLayerSignal(vec4f(0.),-1.);}
    let representative=weightedDistance/opacity;
    let observerHeight=heightOf(ray.origin)*.001;
    let n=weatherNormal(ray.origin);
    let worldDir=v.east.xyz*ray.direction.x+v.north.xyz*ray.direction.y+v.up.xyz*ray.direction.z;
    let airRay=AtmosphereRay(n*(atmosphere.radii.x+observerHeight),worldDir,observerHeight);
    let air=weatherAirToCloud(airRay,ray,representative*.001);
    let color=(radiance*v.light.rgb*.215*air.transmittance+air.luminance*opacity*(1.+atmosphere.displayOptions.w))*cloudView.photometry.x;
    return CloudLayerSignal(vec4f(color,opacity),select(representative,front,front>=0.));
}
@fragment fn cloudFragmentMain(@builtin(position) p:vec4f)->@location(0) vec4f {
    let signal=cloudEvaluateLayerForRay(cloudSceneRay(p.xy),p.xy,0);
    let background=textureLoad(cloudSceneColor,vec2i(p.xy),0);
    return signal.color+background*(1.-signal.color.a);
}
struct WeatherLayerOutput {@location(0) color:vec4f,@location(1) front:f32}
@fragment fn cloudLayerFragmentMain(@builtin(position) p:vec4f)->WeatherLayerOutput {
    let signal=cloudEvaluateLayerForRay(cloudSceneRay(p.xy),p.xy,0);
    return WeatherLayerOutput(signal.color,signal.front);
}
