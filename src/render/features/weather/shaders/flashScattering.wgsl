const PI=3.14159265;
const CAVITY_SPECTRUM=vec3f(1.18,.875,1.19);
const DIFFUSE_SPECTRUM=vec3f(.91,.90,1.16);
const STROKE_SPECTRUM=vec3f(1.035,.985,1.065);
fn volumeFlash(p:vec3f,rd:vec3f,m:vec2f,mist:f32)->vec3f {
    let sigma=m.x+m.y;
    let wet=m.y/max(sigma,1e-9);
    let omega=mix(v.weather.y,.962,wet);
    let g=mix(.72,.82,wet);
    let fogAlbedo=.975;
    var emiss=vec3f(0.);
    for(var k=0u;k<flash.counts.y;k++){
        let node=flash.nodes[k];
        var lightPos=node.positionPower.xyz;
        var vL=lightPos-p;
        let rr=dot(vL,vL);
        let soft2=node.sizeKind.x*node.sizeKind.x;
        var irradiance=node.positionPower.w/(rr+soft2);
        var phaseRange2=rr;
        if(node.sizeKind.y>.5){
            // This CG node terminates a uniformly emitting reach. Integrate the softened
            // inverse-square source along it; a shared endpoint carries no separate point light.
            let start=flash.nodes[k-1u].positionPower.xyz;
            let segment=lightPos-start;
            let invLength=inverseSqrt(dot(segment,segment));
            let axis=segment*invLength;
            let delta=start-p;
            let s0=dot(delta,axis);
            let s1=dot(vL,axis);
            let lateral=delta-axis*s0;
            let height=sqrt(dot(lateral,lateral)+soft2);
            let angle=atan2(height/invLength,height*height+s0*s1);
            irradiance=node.positionPower.w*angle*invLength/height;
            // Half the subtended angle gives a representative direction and student path for this span.
            let da=sqrt(dot(delta,delta)+soft2);
            let db=sqrt(rr+soft2);
            lightPos=start+segment*(da/(da+db));
            vL=lightPos-p;
            phaseRange2=dot(vL,vL)+soft2;
        }
        let mu=clamp(dot(rd,vL)*inverseSqrt(max(phaseRange2,1e-8)),-1.,1.);
        let hg0w=hg(mu,g);
        let hg0f=hg(mu,.62);
        let hg1=hg(mu,.46);
        let hg2=hg(mu,.20);
        let hg3=hg(mu,.06);
        let tauL=localSegment(p,lightPos,m,mist);
        let t=exp(-tauL*vec4f(1.,.46,.20,.14));
        let tail=.042/(4.*PI)*exp(-tauL*.096);
        let firstScatter=.29*hg1*t.y;
        let broad=.205*hg2*t.z;
        let diffuse=.068*hg3*t.w;
        let waterNear=.395*hg0w*t.x+omega*firstScatter;
        let fogNear=.395*hg0f*t.x+fogAlbedo*firstScatter;
        let waterFar=omega*omega*(broad+omega*(diffuse+omega*tail));
        let fogFar=fogAlbedo*fogAlbedo*(broad+fogAlbedo*(diffuse+fogAlbedo*tail));
        let inner=mix(CAVITY_SPECTRUM,STROKE_SPECTRUM,node.sizeKind.y);
        let outer=mix(DIFFUSE_SPECTRUM,STROKE_SPECTRUM,node.sizeKind.y);
        emiss+=irradiance*(inner*(sigma*omega*waterNear+mist*fogAlbedo*fogNear)
                        +outer*(sigma*omega*waterFar+mist*fogAlbedo*fogFar));
    }
    return emiss;
}
