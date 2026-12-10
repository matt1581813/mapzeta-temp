struct StrokePixel {
    @builtin(position) pos:vec4f,
    @location(0) @interpolate(flat) index:u32,
    @location(1) @interpolate(flat) bendA:vec3f,
    @location(2) @interpolate(flat) bendB:vec3f,
}
@vertex fn channelVertex(@builtin(vertex_index) vertex:u32,@builtin(instance_index) instance:u32)->StrokePixel {
    let line=flash.channels[instance];
    var a=(film.chartToEye*vec4f(line.a.xyz-film.eye.xyz,0.)).xyz;
    var b=(film.chartToEye*vec4f(line.b.xyz-film.eye.xyz,0.)).xyz;
    let near=-film.eye.w;
    if(flash.counts.w!=0u){
        // One world-space cubic per uploaded reach. Its control hull bounds the
        // full curve, including the corona and any intersection of the near plane.
        let chord=line.b.xyz-line.a.xyz;
        let direction=normalize(chord);
        let basis=normalize(cross(direction,select(vec3f(0.,0.,1.),vec3f(1.,0.,0.),abs(direction.z)>.75)));
        let normal=cross(direction,basis);
        let coeff=fract((f32(instance)+1.)*vec4f(.754878,.569840,.438447,.618034));
        let az=6.2831853*coeff.x;let bz=az+1.35+2.65*coeff.y;
        let scale=min(length(chord),150.);
        let u=(cos(az)*basis+sin(az)*normal)*scale*(.10+.23*coeff.z);
        let v2=(cos(bz)*basis+sin(bz)*normal)*scale*(.11+.22*coeff.w);
        let c=mix(a,b,1./3.)+(film.chartToEye*vec4f(u,0.)).xyz;
        let d=mix(a,b,2./3.)+(film.chartToEye*vec4f(v2,0.)).xyz;
        let margin=vec3f(28.*line.b.w);
        let lo=min(min(a,b),min(c,d))-margin;let hi=max(max(a,b),max(c,d))+margin;
        if(lo.z>near){return StrokePixel(vec4f(-2.,-2.,0.,1.),instance,u,v2);}
        let corner=array<vec2f,6>(vec2f(0.,0.),vec2f(1.,0.),vec2f(1.,1.),vec2f(0.,0.),vec2f(1.,1.),vec2f(0.,1.))[vertex];
        let side=mix(lo.xy,hi.xy,corner);
        let p=film.proj*vec4f(side,lo.z,1.);let q=film.proj*vec4f(side,min(near,hi.z),1.);
        let s=p.xy/p.w;let h=q.xy/q.w;
        let xy=mix(min(s,h),max(s,h),corner)+(2.*corner-1.)*4./film.film.xy;
        return StrokePixel(vec4f(xy,0.,1.),instance,u,v2);
    }
    if(min(a.z,b.z)>near){return StrokePixel(vec4f(-2.,-2.,0.,1.),instance,vec3f(0.),vec3f(0.));}
    if(a.z>near){a=mix(a,b,(near-a.z)/(b.z-a.z));}
    if(b.z>near){b=mix(b,a,(near-b.z)/(a.z-b.z));}
    let clipA=film.proj*vec4f(a,1.);let clipB=film.proj*vec4f(b,1.);
    let pxA=.5*film.film.xy*clipA.xy/clipA.w;let pxB=.5*film.film.xy*clipB.xy/clipB.w;
    let delta=pxB-pxA;let axis=select(vec2f(1.,0.),delta/max(length(delta),1e-5),length(delta)>1e-5);
    let corners=array<vec2f,6>(vec2f(0.,-1.),vec2f(1.,-1.),vec2f(1.,1.),vec2f(0.,-1.),vec2f(1.,1.),vec2f(0.,1.));
    let corner=corners[vertex];
    let clip=mix(clipA,clipB,corner.x);
    let halo=7.*line.b.w*.5*film.film.y*film.proj[1].y/clip.w;
    let width=4.*sqrt(halo*halo+1./12.)+1.;
    let xy=mix(pxA,pxB,corner.x)+width*((corner.x*2.-1.)*axis+corner.y*vec2f(-axis.y,axis.x));
    return StrokePixel(vec4f(xy*2./film.film.xy,0.,1.),instance,vec3f(0.),vec3f(0.));
}
fn normalCdf(x:f32)->f32 {
    let z=abs(x);let q=1./(1.+.2316419*z);
    let poly=q*(.31938153+q*(-.35656378+q*(1.78147794+q*(-1.82125598+1.33027443*q))));
    let tail=.39894228*exp(-.5*z*z)*poly;return select(tail,1.-tail,x>=0.);
}
fn lineProfile(across2:f32,along:f32,extent:f32,sigma:f32)->f32 {
    return exp(-.5*across2/(sigma*sigma))*(normalCdf(along/sigma)-normalCdf((along-extent)/sigma));
}
fn channelBend(t:f32,a:vec3f,b:vec3f)->vec3f{return 3.*t*(1.-t)*mix(a,b,t);}
fn channelBendSlope(t:f32,a:vec3f,b:vec3f)->vec3f{return 3.*((1.-t)*(1.-3.*t)*a+t*(2.-3.*t)*b);}
@fragment fn channelLight(input:StrokePixel)->@location(0) vec4f {
    let ray=flashRay(input.pos.xy);let dir=ray.dir;
    let ch=flash.channels[input.index];let start=ch.a.xyz-ray.origin;let axis=ch.b.xyz-ch.a.xyz;
    let inPlane=axis-dir*dot(axis,dir);var extent=max(1e-4,length(inPlane));
    let projected=start-dir*dot(start,dir);var along=-dot(projected,inPlane)/extent;
    var nearest=start+clamp(along/extent,0.,1.)*axis;
    var side=projected+inPlane*(along/extent);
    var pathSpeed=length(axis);
    if(flash.counts.w!=0u){
        let a=input.bendA-dir*dot(input.bendA,dir);let b=input.bendB-dir*dot(input.bendB,dir);
        // A view nearly along a reach can project a fold. Bracket its closest point
        // on the finite cubic: extrapolating an unconverged tangent produces detached white flecks.
        var bestT=0.;var bestD=dot(projected,projected);
        for(var j=1u;j<=8u;j++){
            let q=f32(j)*.125;let delta=projected+q*inPlane+channelBend(q,a,b);
            let d=dot(delta,delta);
            if(d<bestD){bestD=d;bestT=q;}
        }
        var lo=max(0.,bestT-.125);var hi=min(1.,bestT+.125);
        for(var j=0u;j<6u;j++){
            let q=.5*(lo+hi);let delta=projected+q*inPlane+channelBend(q,a,b);
            let slope=inPlane+channelBendSlope(q,a,b);
            if(dot(delta,slope)<0.){lo=q;}else{hi=q;}
        }
        var t=.5*(lo+hi);
        let atMid=projected+t*inPlane+channelBend(t,a,b);
        let midSlope=inPlane+channelBendSlope(t,a,b);
        t=clamp(t-dot(atMid,midSlope)/max(1e-8,dot(midSlope,midSlope)),lo,hi);
        let trial=projected+t*inPlane+channelBend(t,a,b);
        if(dot(trial,trial)>bestD){t=bestT;}
        nearest=start+t*axis+channelBend(t,input.bendA,input.bendB);
        let delta=nearest-dir*dot(nearest,dir);
        let tangent=axis+channelBendSlope(t,input.bendA,input.bendB);
        let across=tangent-dir*dot(tangent,dir);
        let speed=max(1e-4,length(across));
        let accel=(18.*t-12.)*a+(6.-18.*t)*b;
        let pitch=ray.pitch*select(dot(nearest,dir),1.,film.film.z>.5);
        let footprint=sqrt(ch.b.w*ch.b.w+pitch*pitch/12.);
        // A finite pixel integrates through a projected turning point. The local
        // quadratic term sets its finite width even when the tangent is end-on.
        extent=sqrt(speed*speed+.5*footprint*length(accel));
        side=delta;
        along=t*extent;
        if(t==0. || t==1.){
            let shift=-dot(delta,across)/speed;
            if((t==0. && shift<0.) || (t==1. && shift>0.)){
                side=delta+across*(shift/speed);
                along+=shift;
            }
        }
        pathSpeed=length(tangent);
    }
    let at=dot(nearest,dir);
    if(at<=0. || at>=ray.limit){discard;}
    let radius=ch.b.w;let halo=radius*7.;
    let pitch=ray.pitch*select(at,1.,film.film.z>.5);
    let widths=sqrt(vec2f(radius*radius,halo*halo)+pitch*pitch/12.);
    let off=nearest-at*dir;
    if(dot(off,off)>16.*widths.y*widths.y){discard;}
    let across2=dot(side,side);
    let core=lineProfile(across2,along,extent,widths.x)*radius/widths.x;
    let corona=lineProfile(across2,along,extent,widths.y)*halo/widths.y;
    var tau=0.;
    for(var j=0u;j<CHANNEL_STEPS;j++){
        let m=mediumAt(ray.origin+dir*(at*(f32(j)+.5)/f32(CHANNEL_STEPS)));
        tau+=dot(m,vec3f(1.));
    }
    let energy=ch.a.w*pathSpeed/extent*exp(-tau*at/f32(CHANNEL_STEPS))*film.radiometry.x;
    return vec4f(energy*(core*STROKE_SPECTRUM+.010*corona*CAVITY_SPECTRUM),0.);
}
