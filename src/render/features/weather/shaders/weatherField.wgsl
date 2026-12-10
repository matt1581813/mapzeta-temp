// WeatherStateUniform occupies 16 vec4 rows. Coordinates are mapped metres in the grid anchor's ENU frame.
struct WeatherState {
    source: vec4f, sun: vec4f, weather: vec4f, wind: vec4f,
    east: vec4f, north: vec4f, up: vec4f, anchorHigh: vec4f,
    anchorLow: vec4f, mapping: vec4f, grid: vec4f, light: vec4f,
    march: vec4f, mapOptions: vec4f, mapPolar: vec4f, spare: vec4f,
}
struct WeatherZoneRecord { center:vec4f, shell:vec4f, density:vec4f, optical:vec4f }
@group(0) @binding(0) var<uniform> v:WeatherState;
@group(0) @binding(1) var<uniform> weatherZones:array<WeatherZoneRecord,8>;
@group(2) @binding(0) var wrapSampler:sampler;
@group(2) @binding(1) var contextSampler:sampler;
@group(2) @binding(2) var shapeVolume:texture_3d<f32>;
@group(2) @binding(3) var detailVolume:texture_3d<f32>;
@group(2) @binding(5) var noiseVolume:texture_3d<f32>;
@group(2) @binding(17) var cycloneVolume:texture_3d<f32>;
struct WeatherAtlas { source:vec4f, address:vec4f, optics:vec4f }
struct WeatherAtlases { slots:array<WeatherAtlas,2>, blendRainMistShear:vec4f, cycloneWindQuality:vec4f, vortex:array<vec4f,4> }
@group(0) @binding(2) var<uniform> atlases:WeatherAtlases;
@group(2) @binding(7) var weatherMap:texture_2d<f32>;
struct WeatherSample { medium:vec2f, clearance:f32, indicators:vec2f, sunwardSigma:f32 }
fn heightOf(p:vec3f)->f32 {
    let R=v.up.w;
    let q=2.*R*p.z+dot(p,p);
    return q/(sqrt(R*R+q)+R);
}
fn shell(p:vec3f,d:vec3f,h:f32)->vec2f {
    let R=v.up.w;
    let b=dot(p,d)+R*d.z;
    let c=2.*R*(p.z-h)+dot(p,p)-h*h;
    let disc=b*b-c;
    if(disc<0.){return vec2f(1e10,-1e10);}
    let a=-b-select(-1.,1.,b>=0.)*sqrt(disc);
    let t=c/select(1e-10,a,abs(a)>1e-10);
    return vec2f(min(a,t),max(a,t));
}
fn slabCeiling()->f32{return v.grid.y;}
fn contextFloor()->f32{return v.grid.x;}
fn atAltitude(xy:vec2f,h:f32)->vec3f {
    let r=v.up.w+h;
    return vec3f(xy,h-dot(xy,xy)/(r+sqrt(r*r-dot(xy,xy))));
}
fn expandHorizontal(q:vec2f)->vec2f { return v.grid.w*q/(1.-(1.-v.grid.w/625000.)*abs(q)); }
fn contextUv(p:vec3f,h:f32)->vec3f {
    return vec3f(.5+.5*p.xy/(v.grid.w+(1.-v.grid.w/625000.)*abs(p.xy)),(h-contextFloor())/(slabCeiling()-contextFloor()));
}
fn toChart(d:vec3f)->vec3f{return vec3f(dot(d,v.east.xyz),dot(d,v.north.xyz),dot(d,v.up.xyz));}
fn weatherNormal(p:vec3f)->vec3f{return normalize(v.up.xyz*(v.up.w+p.z)+v.east.xyz*p.x+v.north.xyz*p.y);}
fn chartMaterial(coord:vec2f,h:f32,synoptic:vec4f,meso:vec4f,slot:u32,source:vec4f,controls:vec4f,fine:bool)->vec3f {
    let atlas=atlases.slots[slot];
    let kind=source.w;
    let broken=select(1.,.22,kind>=3.);
    let baseDelta=(synoptic.g-.5)*255.+(meso.r-.5)*156.;
    let growth=1.+(synoptic.r-.5)*broken*.67+(meso.g-.5)*.16;
    let terrainWeight=select(1.,smoothstep(0.,500.,h),atlas.optics.y>.5);
    let elevation=(h-source.x-baseDelta*terrainWeight)/((source.y-source.x)*growth);
    let humidity=synoptic.r*.66+meso.g*.34;
    let supply=mix(1.15*smoothstep(.22,.58,humidity),1.,1.-broken);
    if(!fine){
        let uv=vec3f(coord/source.z,clamp(elevation,.5/48.,1.-.5/48.));
        var voxel:vec4f;
        if(slot==0u){voxel=textureSampleLevel(shapeVolume,wrapSampler,uv,0.);}
        else{voxel=textureSampleLevel(detailVolume,wrapSampler,uv,0.);}
        var liquid=atlas.optics.x*controls.y*supply*max(0.,voxel.a+min(0.,controls.x)+max(0.,controls.x)*voxel.r);
        var rain=voxel.g*select(.00155,.00205,kind==5.)*controls.z*atlases.blendRainMistShear.y;
        if(elevation<0. || elevation>1.){liquid=0.;rain=0.;}
        return vec3f(liquid,rain,voxel.b*atlas.address.z);
    }
    let eddyPos=vec3f(coord*.00058,h*.00077);
    let detail=textureSampleLevel(noiseVolume,wrapSampler,eddyPos,0.);
    let curls=textureSampleLevel(noiseVolume,wrapSampler,eddyPos*2.83+detail.rga*.18,0.);
    let iceFraction=select(0.,smoothstep(.53,.79,elevation),kind==5.);
    var billowScale=1.;
    if(kind==2. || kind==3. || kind==4.){
        billowScale=mix(.56,1.06,smoothstep(.40,.72,elevation));
    }
    var brush=curls.gbra;
    if(fine){brush=textureSampleLevel(noiseVolume,wrapSampler,eddyPos*5.13+curls.gbr*.14,0.);}
    var warpXY=billowScale*((detail.rg-.5)*235.+(curls.gb-.5)*105.+(brush.ba-.5)*36.);
    var warpZ=billowScale*terrainWeight*((detail.g-.5)*146.+(curls.r-.5)*77.+(brush.a-.5)*25.);
    var fibre=.5;
    if(iceFraction>0.){
        // Match the (-1950,11700) m atlas transport used by spread_storm_ice.
        let along=vec2f(-.164399,.986394);
        let crossWind=vec2f(along.y,-along.x);
        let streak=textureSampleLevel(noiseVolume,wrapSampler,
            vec3f(dot(coord,crossWind)*.00021,dot(coord,along)*.000019,h*.00026),0.);
        warpXY=mix(warpXY,crossWind*((streak.r-.5)*26.),iceFraction);
        warpZ=mix(warpZ,(streak.g-.5)*115.,iceFraction);
        fibre=streak.b;
    }
    let uv=vec3f((coord+warpXY)/source.z,elevation+warpZ/(source.y-source.x));
    let sampleUv=vec3f(uv.xy,clamp(uv.z,.5/48.,1.-.5/48.));
    var voxel:vec4f;
    if(slot==0u){voxel=textureSampleLevel(shapeVolume,wrapSampler,sampleUv,0.);}
    else{voxel=textureSampleLevel(detailVolume,wrapSampler,sampleUv,0.);}
    let clearance=voxel.b*atlas.address.z;
    if(uv.z<=0. || uv.z>=1. || (voxel.r+voxel.g)==0.){return vec3f(0.,0.,clearance);}
    let mass=saturate(voxel.r+controls.x);
    let lobe=.49*detail.b+.31*curls.g+.20*brush.b;
    let boundary=1.-smoothstep(.22,.87,mass);
    let erosion=max(0.,.089+.83*(lobe-.43)+broken*.22*(1.-supply));
    let strand=smoothstep(.24,.73,fibre);
    let iceVapour=max(0.,mass*(.56+.66*strand)-.054*(1.-strand)*boundary);
    let vapour=mix(max(0.,mass-billowScale*boundary*erosion),iceVapour,iceFraction);
    let entrainment=mix(.45,1.34,smoothstep(.23,.71, .56*curls.b+.44*brush.g));
    let liquid=atlas.optics.x*controls.y*supply*vapour*smoothstep(0.,mix(.14,.035,iceFraction),vapour)*
        mix(1.,entrainment,boundary*(1.-iceFraction));
    var rainfall=0.;
    if(atlas.optics.z>0.){
        let streak=.74+.52*textureSampleLevel(noiseVolume,wrapSampler,
            vec3f((coord-atlases.cycloneWindQuality.yz*h*atlases.blendRainMistShear.w)*.0013,h*.00024),0.).g;
        rainfall=voxel.g*select(.00155,.00205,kind==5.)*controls.z*atlases.blendRainMistShear.y*streak;
    }
    return vec3f(liquid,rainfall,clearance);
}
fn marineMaterial(coord:vec2f,h:f32,synoptic:vec4f,meso:vec4f,slot:u32,source:vec4f,controls:vec4f,fine:bool)->vec3f {
    if(source.w>=3.){return chartMaterial(coord,h,synoptic,meso,slot,source,controls,fine);}
    let spacing=17400.;
    let origin=vec2f(-3900.,1250.);
    let map=(coord-origin)/spacing;
    let start=vec2i(floor(map));
    let blend=smoothstep(vec2f(.40),vec2f(.60),fract(map));
    var amount=vec2f(0.);
    // Stop before another rotated chart starts contributing across the blend band.
    let f=fract(map);
    let edge=min(abs(f-.4),abs(f-.6))*spacing;
    var clearance=min(edge.x,edge.y);
    for(var j=0;j<2;j++){
        let wy=select(1.-blend.y,blend.y,j==1);
        if(wy==0.){continue;}
        for(var i=0;i<2;i++){
            let w=wy*select(1.-blend.x,blend.x,i==1);
            if(w==0.){continue;}
            let region=start+vec2i(i,j);
            var uv=coord;
            if(any(region!=vec2i(0))){
                let address=vec3i(19*region.x+37*region.y,23*region.y-11*region.x,
                                  7*region.x+17*region.y) & vec3i(63);
                let sample=textureLoad(noiseVolume,address,0);
                // The sheet retains its prevailing roll direction through the
                // local changes of wind. Cumulus clusters can turn freely.
                let radians=(sample.r-.5)*select(6.2831853,.89,source.w==2.);
                let c=cos(radians);
                let s=sin(radians);
                let local=(map-vec2f(region))*spacing;
                let rotated=vec2f(c*local.x-s*local.y,s*local.x+c*local.y);
                uv=origin+rotated*(.84+.32*sample.a)+(sample.gb-.5)*37600.;
            }
            let m=chartMaterial(uv,h,synoptic,meso,slot,source,controls,fine);
            amount+=w*m.xy;
            clearance=min(clearance,m.z);
        }
    }
    return vec3f(amount,clearance);
}

// Chart and cache share the same world-space material, including both projections in their overlap.
fn styleMaterial(n:vec3f,h:f32,syn:vec4f,mes:vec4f,slot:u32,shape:vec4f,baseline:vec4f,rate:f32,fine:bool)->vec3f {
    let a=atlases.slots[slot];
    let source=vec4f(a.source.xy+shape.xy-baseline.xy,a.source.zw);
    let controls=vec4f((shape.z-baseline.z)*.65,shape.w,rate/max(1.,baseline.w),0.);
    let shift=vec2f(5116.81,3299.78)+a.address.xy+v.wind.xy+(syn.rg-.5)*7900.+(mes.rg-.5)*1820.;
    let belt=smoothstep(-.24,.24,n.x);
    var m=vec3f(0.,0.,1.e8);
    if(belt>0.){
        let xy=n.yz*(12742000./(1.+n.x));
        m=marineMaterial(xy+shift,h,syn,mes,slot,source,controls,fine);
        m=vec3f(m.xy*belt,m.z);
    }
    if(belt<1.){
        let xy=vec2f(-n.y,n.z)*(12742000./(1.-n.x));
        let b=marineMaterial(xy+shift,h,syn,mes,slot,source,controls,fine);
        m=vec3f(m.xy+(1.-belt)*b.xy,min(m.z,b.z));
    }
    if(source.w==5. && h>1800.){
        let delta=(n-vec3f(.999993277,-.0036667665,.00002727263))*6371000.;
        let separation=length(delta);
        let heat=exp(-dot(delta,delta)/(29100.*29100.))+.18*(syn.b-.5);
        let regional=textureSampleLevel(noiseVolume,wrapSampler,n*(6371000./537000.)+vec3f(.37,.04,.58),0.);
        let maturity=max(smoothstep(.27,.68,heat),smoothstep(.63,.87,dot(regional.rg,vec2f(.64,.36)))*smoothstep(112000.,197000.,separation));
        let equilibrium=3150.+(mes.g-.5)*1450.+maturity*7900.;
        m.x*=1.-smoothstep(equilibrium-900.,equilibrium+630.,h);
    }
    return m;
}
fn weatherMapCoverage(n:vec3f)->f32 {
    // The equirectangular image is geodetic, while the weather chart is on the atmosphere's mapped sphere.
    let normal=normalize(n*v.mapping.xyz);
    let parallel=length(normal.xy);
    let lon=atan2(normal.y,select(normal.x,1.,parallel==0.));
    let lat=atan2(normal.z,parallel);
    let halfRow=.5/f32(textureDimensions(weatherMap).y);
    let uv=vec2f(.5+lon*.1591549431-v.mapOptions.x,clamp(.5-lat*.3183098862,halfRow,1.-halfRow));
    let rgba=textureSampleLevel(weatherMap,wrapSampler,uv,0.);
    let channel=u32(v.mapOptions.w);
    var scalar=dot(rgba.rgb,vec3f(.2126,.7152,.0722));
    if(channel<4u){scalar=rgba[channel];}
    var coverage=pow(saturate((scalar-v.mapOptions.y)/(1.-v.mapOptions.y)),v.mapOptions.z);
    if(v.mapPolar.y>0. && v.mapPolar.x<1.5707963){
        coverage*=1.-v.mapPolar.y*smoothstep(v.mapPolar.x,min(1.5707963,v.mapPolar.x+.26),abs(lat));
    }
    return coverage;
}
// Distribute a mapped column through a cloud layer in metres. The integral of
// 6*z*(1-z) over the unit interval is one, so a taller layer does not gain water
// just because the same image pixel is spread over a larger physical depth.
fn mappedMaterial(material:vec3f,h:f32,shape:vec4f,coverage:f32,syn:vec4f,mes:vec4f,extinction:f32)->vec3f {
    let base=shape.x+((syn.g-.5)*255.+(mes.r-.5)*156.)*smoothstep(0.,500.,shape.x);
    let depth=(shape.y-shape.x)*(.32+.68*coverage)*(.63+.74*mix(syn.r,mes.g,.4));
    let z=saturate((h-base)/depth);
    let profile=6.*z*(1.-z);
    let tau=3.5*coverage*coverage/(1.1-.95*coverage)*shape.z*shape.w;
    let local=material.x/(extinction*shape.w);
    let liquid=tau*(profile*(.68+.64*mes.b)/depth+5.*local/(shape.y-shape.x));
    // Atlas empty-space distances do not bound the additional water in a mapped column.
    return vec3f(liquid,material.y*coverage*coverage,0.);
}
fn weatherField(p:vec3f,h:f32,fine:bool)->WeatherSample {
    let n=weatherNormal(p);
    var shape=vec4f(v.source.xy,v.march.w,v.weather.z);
    var blend=atlases.blendRainMistShear.x;
    var rate=v.wind.w;
    for(var i=0u;i<u32(v.wind.z);i++){
        let zone=weatherZones[i];
        let separation=2.*v.up.w*asin(min(1.,.5*length(n-zone.center.xyz)));
        let t=clamp((separation-zone.center.w)/(zone.shell.x-zone.center.w),0.,1.);
        let w=1.-t*t*t*(10.+t*(6.*t-15.));
        shape=mix(shape,vec4f(zone.shell.yzw,zone.density.x),w);
        rate=mix(rate,zone.density.z,w);
        if(zone.density.y==atlases.slots[1].source.w){blend=mix(blend,1.,w);}
        else if(zone.density.y==atlases.slots[0].source.w){blend=mix(blend,0.,w);}
    }
    if(shape.z*shape.w<=0.){return WeatherSample(vec2f(0.),6400.,vec2f(0.),-1.);}
    let a=atlases.slots[0];let b=atlases.slots[1];
    let baseline=mix(vec4f(a.source.xy,a.address.w,a.optics.z),vec4f(b.source.xy,b.address.w,b.optics.z),blend);
    let world=n*6371000.;
    let syn=textureSampleLevel(noiseVolume,wrapSampler,world/168000.,0.);
    let mes=textureSampleLevel(noiseVolume,wrapSampler,world/78200.+vec3f(.20,.16,.72),0.);
    var m=vec3f(0.,0.,1.e8);
    if(blend<1.){let s=styleMaterial(n,h,syn,mes,0u,shape,baseline,rate,fine);m=vec3f(s.xy*(1.-blend),s.z);}
    if(blend>0.){let s=styleMaterial(n,h,syn,mes,1u,shape,baseline,rate,fine);m=vec3f(m.xy+s.xy*blend,min(m.z,s.z));}
    if(v.march.z>.5){
        m=mappedMaterial(m,h,shape,weatherMapCoverage(n),syn,mes,mix(a.optics.x,b.optics.x,blend));
    }
    if(atlases.cycloneWindQuality.x>.5){
        let c=atlases.vortex;
        let radial=dot(n,c[0].xyz);
        if(radial>c[0].w && h>=c[3].x && h<c[3].y){
            let xy=vec2f(dot(n,c[1].xyz),dot(n,c[2].xyz)*c[2].w)*c[1].w;
            let z=(h-c[3].x)/(c[3].y-c[3].x);
            let hurricane=textureSampleLevel(cycloneVolume,contextSampler,vec3f(xy*.5+.5,z),0.);
            m.x=max(m.x*(1.-c[3].w*(1.-smoothstep(.22,.85,length(xy)))),hurricane.r*c[3].z*v.sun.w);
            m.z=0.;
        }
    }
    let total=m.x+m.y;
    let indicator=vec2f(m.x/max(total,1.e-8),saturate((h-shape.x)/(shape.y-shape.x)));
    // Convert atlas distance into world distance under stereographic magnification, regional dilation and vertical growth.
    return WeatherSample(m.xy,m.z*.10,indicator,-1.);
}
