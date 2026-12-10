@group(2) @binding(18) var sunOrders3D:texture_3d<f32>;
@group(2) @binding(6) var skyVis3D:texture_3d<f32>;
// Empty voxels contribute zero weight. Normalized trilinear interpolation keeps a clear cell
// from injecting an artificial unit solar transmission into a shaded neighbouring cloud.
fn cachedLighting(p:vec3f,h:f32)->LightingTargets{
    let uv=contextUv(p,h);
    let sky=textureSampleLevel(skyVis3D,contextSampler,uv,0.);
    if(sky.a>=.02){
        let sun=textureSampleLevel(sunOrders3D,contextSampler,uv,0.);
        return LightingTargets(0.,saturate(sun/sky.a),saturate(sky.rgb/sky.a));
    }
    let c0=coarse(p,h);
    let s0=probe(p,v.sun.xyz,250.);
    let s1=probe(p,v.sun.xyz,750.);
    let s2=probe(p,v.sun.xyz,1900.);
    let tau=.001*(400.*s0.r+750.*s1.r+1600.*s2.r);
    let fallbackSun=vec4f(exp(-tau),exp(-.38*tau),exp(-.14*tau),exp(-.05*tau));
    let skyTau=max(0.,c0.g);
    let fallbackSky=vec3f(exp(-skyTau*.65),exp(-skyTau*.32),exp(-skyTau*.16));
    if(sky.a<=.0005){return LightingTargets(0.,fallbackSun,fallbackSky);}
    let sun=textureSampleLevel(sunOrders3D,contextSampler,uv,0.);
    let blend=smoothstep(.0005,.02,sky.a);
    return LightingTargets(0.,mix(fallbackSun,saturate(sun/sky.a),blend),mix(fallbackSky,saturate(sky.rgb/sky.a),blend));
}
fn weatherTargets(p:vec3f,h:f32,local:WeatherSample)->LightingTargets{
    let light=cachedLighting(p,h);
    let toward=p+v.sun.xyz*v.march.y;
    let coarseDensity=coarse(toward,heightOf(toward)).r*.001;
    var sigma=local.sunwardSigma;
    if(sigma<0.){
        let next=weatherField(toward,heightOf(toward),false).medium;
        sigma=next.x+next.y;
    }
    // Replace the cache's first 40 m of optical depth with the chart observation. Each
    // scattering order sees the same path with the Teacher's respective diffusion length.
    let delta=(coarseDensity-.5*(sigma+local.medium.x+local.medium.y))*v.march.y;
    let micro=exp(delta*vec4f(1.,.46,.20,.081));
    let cellHeight=(slabCeiling()-contextFloor())/f32(textureDimensions(densityContext).z);
    let localCoarse=coarse(p,h).r*.001;
    let diffuseDelta=(localCoarse-local.medium.x-local.medium.y)*min(140.,40.+.5*cellHeight);
    let sky=min(vec3f(1.),light.skyVis*exp(diffuseDelta*vec3f(1.,.30,.082)));
    return LightingTargets(0.,min(vec4f(1.),light.sunOrders*micro),sky);
}
