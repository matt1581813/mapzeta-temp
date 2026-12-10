// Synoptic displacement and coverage change on kilometre scales. Interpolate them along a short
// ray segment, retaining the original per-sample regional rotations and narrow chart blend belts.
struct RayChartPoint {
    coord:vec2f, base:f32, humidity:f32, growth:vec2f, equilibrium:f32, humidityMist:f32,
}
fn rayChartPoint(p:vec3f)->RayChartPoint {
    let n=weatherNormal(p);
    let world=n*6371000.;
    let syn=textureSampleLevel(noiseVolume,wrapSampler,world/168000.,0.);
    let mes=textureSampleLevel(noiseVolume,wrapSampler,world/78200.+vec3f(.20,.16,.72),0.);
    let xy=select(vec2f(-n.y,n.z),n.yz,n.x>0.)*(12742000./(1.+abs(n.x)));
    let coord=xy+vec2f(5116.81,3299.78)+v.wind.xy+(syn.rg-.5)*7900.+(mes.rg-.5)*1820.;
    var equilibrium=16000.;
    if(atlases.slots[0].source.w==5. || atlases.slots[1].source.w==5.){
        let delta=(n-vec3f(.999993277,-.0036667665,.00002727263))*6371000.;
        let heat=exp(-dot(delta,delta)/(29100.*29100.))+.18*(syn.b-.5);
        let regional=textureSampleLevel(noiseVolume,wrapSampler,world/537000.+vec3f(.37,.04,.58),0.);
        let mature=max(smoothstep(.27,.68,heat),smoothstep(.63,.87,dot(regional.rg,vec2f(.64,.36)))*smoothstep(112000.,197000.,length(delta)));
        equilibrium=3150.+(mes.g-.5)*1450.+mature*7900.;
    }
    var humidityMist=0.;
    if(v.weather.w>0.){humidityMist=textureSampleLevel(noiseVolume,wrapSampler,(v.up.xyz*6371000.+v.east.xyz*p.x+v.north.xyz*p.y)/69000.,0.).g;}
    return RayChartPoint(coord,(syn.g-.5)*255.+(mes.r-.5)*156.,1.15*smoothstep(.22,.58,.66*syn.r+.34*mes.g),
        vec2f((syn.r-.5)*.67,1.+(mes.g-.5)*.16),equilibrium,humidityMist);
}
fn rayRegionalTile(region:vec2i,map:vec2f,style:f32)->vec4f{
    let origin=vec2f(-3900.,1250.);
    if(all(region==vec2i(0))){return vec4f(origin+map*17400.,1.,0.);}
    let address=vec3i(19*region.x+37*region.y,23*region.y-11*region.x,7*region.x+17*region.y)&vec3i(63);
    let seed=textureLoad(noiseVolume,address,0);
    let angle=(seed.r-.5)*select(6.2831853,.89,style==2.);
    let cs=vec2f(cos(angle),sin(angle));
    let delta=(map-vec2f(region))*17400.;
    let basis=cs*(.84+.32*seed.a);
    return vec4f(origin+vec2f(dot(delta,vec2f(basis.x,-basis.y)),dot(delta.yx,basis))+(seed.gb-.5)*37600.,basis);
}
fn rayAtlasSample(a:RayChartPoint,b:RayChartPoint,t:f32,h:f32,detailWeight:f32,span:f32,verticalSpeed:f32)->WeatherSample {
    let coord=mix(a.coord,b.coord,t);
    let elevationShift=mix(a.base,b.base,t);
    let growth=mix(a.growth,b.growth,t);
    let humidity=mix(a.humidity,b.humidity,t);
    let blend=atlases.blendRainMistShear.x;
    let first=atlases.slots[0];let second=atlases.slots[1];
    let baseline=mix(vec4f(first.source.xy,first.address.w,first.optics.z),vec4f(second.source.xy,second.address.w,second.optics.z),blend);
    let cloudDelta=(v.march.w-baseline.z)*.65;
    let planeSpeed=length(b.coord-a.coord)/span;
    var m=vec2f(0.);var clearance=(1.-t)*span;var sunwardSigma=0.;
    for(var slot=u32(blend);slot<=u32(ceil(blend));slot++){
        let atlas=atlases.slots[slot];
        let fractionOfMix=select(1.-blend,blend,slot==1u);
        // Channel A already contains the three-octave eroded water field. As a chart fades
        // out, smoothly hand detail to that prefiltered field before integrating the other chart.
        let near=detailWeight*smoothstep(.50,.76,fractionOfMix);
        let kind=atlas.source.w;
        let broken=select(1.,.22,kind>=3.);
        let ground=select(1.,smoothstep(0.,500.,h),atlas.optics.y>.5);
        let floorH=atlas.source.x+v.source.x-baseline.x;
        let depth=atlas.source.y+v.source.y-baseline.y-floorH;
        let elev=(h-floorH-elevationShift*ground)/(depth*(growth.y+growth.x*broken));
        let nominalDepth=atlas.source.y-atlas.source.x;
        let dz=max(.55,growth.y+growth.x*broken);
        let baseSpeed=abs(b.base-a.base)/span;
        let topSpeed=depth*abs(dot(b.growth-a.growth,vec2f(broken,1.)))/span;
        let verticalRate=(verticalSpeed+baseSpeed+topSpeed)/dz;
        let outside=max(-elev,elev-1.)*nominalDepth-145.;
        if(outside>0.){clearance=min(clearance,outside/max(.01,verticalRate*nominalDepth/depth));continue;}
        let raySpeed=max(.01,length(vec2f(1.16*planeSpeed,verticalRate*nominalDepth/depth)));
        let raw=coord+atlas.address.xy;
        let map=(raw-vec2f(-3900.,1250.))/17400.;
        let fraction=fract(map);
        let w=smoothstep(vec2f(.40),vec2f(.60),fraction);
        let root=vec2i(floor(map));
        let tiled=kind<3.;
        let nx=select(1,2,tiled&&w.x>0.&&w.x<1.);
        let ny=select(1,2,tiled&&w.y>0.&&w.y<1.);
        let offset=vec2i(w);
        let supply=mix(1.,humidity,broken);
        var own=vec2f(0.);var sunward=vec2f(0.);
        for(var y=0;y<ny;y++){for(var x=0;x<nx;x++){
            var mapping=vec4f(raw,1.,0.);
            if(tiled){mapping=rayRegionalTile(root+offset+vec2i(x,y),map,kind);}
            let local=mapping.xy;
            var uv=vec3f(local/atlas.source.z,elev);
            var erosion=0.;var entrain=1.;var streak=1.;var strand=.5;
            let ice=select(0.,smoothstep(.53,.79,elev),kind==5.);
            if(near>0.){
                let eddy=vec3f(local*.00058,h*.00077);
                let detail=textureSampleLevel(noiseVolume,wrapSampler,eddy,0.);
                let curls=textureSampleLevel(noiseVolume,wrapSampler,eddy*2.83+detail.rga*.18,0.);
                let scale=select(1.,mix(.56,1.06,smoothstep(.4,.72,elev)),kind>=2. && kind<=4.);
                var brush=curls.gbra;
                if(near>.96){brush=textureSampleLevel(noiseVolume,wrapSampler,eddy*5.13+curls.gbr*.14,0.);}
                var warpXY=scale*((detail.rg-.5)*235.+(curls.gb-.5)*105.+(brush.ba-.5)*36.);
                var warpZ=scale*ground*((detail.g-.5)*146.+(curls.r-.5)*77.+(brush.a-.5)*25.);
                if(ice>0.){
                    let along=vec2f(-.164399,.986394);
                    let crossWind=vec2f(along.y,-along.x);
                    let fibre=textureSampleLevel(noiseVolume,wrapSampler,vec3f(dot(local,crossWind)*.00021,dot(local,along)*.000019,h*.00026),0.);
                    warpXY=mix(warpXY,crossWind*((fibre.r-.5)*26.),ice);
                    warpZ=mix(warpZ,(fibre.g-.5)*115.,ice);strand=smoothstep(.24,.73,fibre.b);
                }
                uv+=near*vec3f(warpXY/atlas.source.z,warpZ/depth);
                erosion=scale*max(0.,.089+.83*(.49*detail.b+.31*curls.g+.20*brush.b-.43)+broken*.22*(1.-supply));
                entrain=mix(.45,1.34,smoothstep(.23,.71,.56*curls.b+.44*brush.g));
            }
            let inside=uv.z>0. && uv.z<1.;
            uv.z=clamp(uv.z,.5/48.,1.-.5/48.);
            var voxel:vec4f;
            if(slot==0u){voxel=textureSampleLevel(shapeVolume,wrapSampler,uv,0.);}
            else{voxel=textureSampleLevel(detailVolume,wrapSampler,uv,0.);}
            clearance=min(clearance,voxel.b*atlas.address.z/raySpeed);
            if(!inside || voxel.r+voxel.g+voxel.a==0.){continue;}
            let coarseWater=max(0.,voxel.a+min(0.,cloudDelta)+max(0.,cloudDelta)*voxel.r);
            var liquid=coarseWater;
            if(near>0.){
                let mass=saturate(voxel.r+cloudDelta);
                let boundary=1.-smoothstep(.22,.87,mass);
                let vapour=mix(max(0.,mass-boundary*erosion),max(0.,mass*(.56+.66*strand)-.054*(1.-strand)*boundary),ice);
                liquid=mix(coarseWater,vapour*smoothstep(0.,mix(.14,.035,ice),vapour)*mix(1.,entrain,boundary*(1.-ice)),near);
            }
            let weight=select(1.,select(1.-w.x,w.x,x==1),nx==2)*select(1.,select(1.-w.y,w.y,y==1),ny==2);
            if(voxel.g>0. && near>0.){
                let rainUv=vec3f((local-atlases.cycloneWindQuality.yz*h*atlases.blendRainMistShear.w)*.0013,h*.00024);
                streak=mix(1.,.74+.52*textureSampleLevel(noiseVolume,wrapSampler,rainUv,0.).g,near);
            }
            own+=weight*vec2f(liquid,voxel.g*streak);
            var localLight=vec2f(liquid,voxel.g);
            // Use the same detail footprint for the 40 m light sample and the
            // camera ray. Distant and fading charts already contain filtered water.
            if(near>0. && liquid+voxel.g>0.){
                let sunlight=vec2f(dot(v.sun.xy,vec2f(mapping.z,-mapping.w)),dot(v.sun.yx,mapping.zw));
                var lightUv=uv+v.march.y*vec3f(sunlight/atlas.source.z,v.sun.z/(depth*dz));
                lightUv.z=clamp(lightUv.z,.5/48.,1.-.5/48.);
                var next:vec4f;
                if(slot==0u){next=textureSampleLevel(shapeVolume,wrapSampler,lightUv,0.);}
                else{next=textureSampleLevel(detailVolume,wrapSampler,lightUv,0.);}
                localLight=mix(localLight,vec2f(max(0.,liquid+next.r-voxel.r),next.g),near);
            }
            sunward+=weight*localLight;
        }}
        if(tiled){let edge=min(abs(fraction-.4),abs(fraction-.6))*17400.;clearance=min(clearance,min(edge.x,edge.y)/max(.01,planeSpeed));}
        if(kind==5.){let eq=mix(a.equilibrium,b.equilibrium,t);own.x*=1.-smoothstep(eq-900.,eq+630.,h);}
        let coefficients=fractionOfMix*vec2f(atlas.optics.x*v.weather.z*supply,select(.00155,.00205,kind==5.)*v.wind.w/max(1.,baseline.w)*atlases.blendRainMistShear.y);
        m+=coefficients*own;
        sunwardSigma+=dot(coefficients,sunward);
    }
    return WeatherSample(m,clearance,vec2f(0.),sunwardSigma);
}
