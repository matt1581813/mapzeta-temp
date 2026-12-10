struct LightingFeatures { groups: array<vec4f,8>, }
fn encodeSigma(s:vec4f)->vec4f {return log2(1.+s)*.23;}
fn encodeColumn(t:vec4f)->vec4f {return log2(1.+t)*.15;}
fn lightingFeatures(p:vec3f,h:f32,m:vec2f)->LightingFeatures {
    let center=coarse(p,h);
    let sun=v.sun.xyz;
    let s0=probe(p,sun,125.);
    let s1=probe(p,sun,380.);
    let s2=probe(p,sun,900.);
    let s3=probe(p,sun,2600.);
    // Integrate coarse optical depth along the full curved solar ray through the slab so low-elevation
    // grazing paths see distant frontal banks and convective towers beyond 2.6 km.
    let endD=clamp(shell(p,sun,slabCeiling()).y,0.,160000.);
    let d0=min(250.,endD);
    let d1=min(600.,endD);
    let d2=min(1450.,endD);
    let d3=min(3400.,endD);
    let tauNear=.001*(d0*s0.r+max(0.,d1-d0)*s1.r+max(0.,d2-d1)*s2.r+max(0.,d3-d2)*s3.r);
    var tauMidFar=0.;
    var tauDeepFar=0.;
    if(endD>3400.){
        var lastD=3400.;
        let span=endD-3400.;
        for(var k=1u;k<=10u;k++){
            let u=f32(k)*.1;
            let nextD=3400.+span*u*u;
            let seg=.001*(nextD-lastD)*probe(p,sun,.5*(lastD+nextD)).r;
            if(k<=5u){tauMidFar+=seg;}else{tauDeepFar+=seg;}
            lastD=nextD;
            if(tauNear+tauMidFar+tauDeepFar>80.){break;}
        }
    }
    let tauTotal=tauNear+tauMidFar+tauDeepFar;
    // Oblique samples see exposed flanks that a vertical column alone cannot resolve.
    let a=probe(p,vec3f(.878,.361,.316),420.);
    let b=probe(p,vec3f(-.719,.388,.577),650.);
    let c=probe(p,vec3f(.285,-.517,.807),1050.);
    let wind=select(vec2f(-.164399,.986394),vec2f(.158972,.987283),v.source.w==4.);
    let skyEstimate=(a.g+b.g+c.g)/3.;
    var f:LightingFeatures;
    f.groups[0]=vec4f((h-v.source.x)/(v.source.y-v.source.x),h*.0001,sqrt(m.x/v.sun.w),sqrt(m.y/.00205));
    f.groups[1]=vec4f(sun,dot(sun.xy,wind));
    f.groups[2]=vec4f(50.*v.sun.w,100.*(1.-v.weather.y),v.weather.w,v.source.w*.2);
    // The Student was trained with these specific two world-noise channels.
    let world=weatherNormal(p)*6371000.;
    let syn=textureSampleLevel(noiseVolume,wrapSampler,world/168000.,0.).r;
    let mes=textureSampleLevel(noiseVolume,wrapSampler,world/78200.+vec3f(.20,.16,.72),0.).g;
    f.groups[3]=vec4f(encodeSigma(center.rrrr).x,encodeColumn(center.gggg).x,syn,mes);
    f.groups[4]=encodeSigma(vec4f(s0.r,s1.r,s2.r,s3.r));
    f.groups[5]=encodeColumn(vec4f(s2.g,s3.g,tauMidFar,tauDeepFar));
    f.groups[6]=vec4f(encodeSigma(vec4f(a.r,b.r,c.r,0.)).xyz,encodeColumn(vec4f(tauTotal)).x);
    f.groups[7]=encodeColumn(vec4f(a.g,b.g,c.g,skyEstimate));
    return f;
}
