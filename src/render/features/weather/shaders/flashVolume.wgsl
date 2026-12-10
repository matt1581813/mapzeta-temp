@group(2) @binding(20) var scatterOut:texture_storage_3d<rgba16float,write>;
@group(2) @binding(8) var scatterField:texture_3d<f32>;
@group(2) @binding(10) var reducedFlash:texture_2d<f32>;

// Spatial factorization: each cell evaluates every finite emitter with the trained student.
// This field is overwritten in this command buffer on every pulse frame, including a frozen clock.
@compute @workgroup_size(4,4,4)
fn flashIncident(@builtin(global_invocation_id) id:vec3u){
    let size=textureDimensions(scatterOut);
    if(any(id>=size)){return;}
    let uv=(vec3f(id)+.5)/vec3f(size);
    let p=mix(flashLow(),flashHigh(),uv);
    let m=mediumAt(p);
    let sigma=m.x+m.y+m.z;
    var source=vec3f(0.);
    if(sigma>1e-10){
        source=volumeFlash(p,normalize(p-film.eye.xyz),m.xy,m.z)/sigma;
    }
    textureStore(scatterOut,id,vec4f(source,0.));
}
fn integrateFlash(pixel:vec2f)->vec3f{
    let ray=flashRay(pixel);
    let low=flashLow(); let high=flashHigh();
    let span=flashSpan(ray);
    let begin=span.x;let end=min(ray.limit,span.y);
    if(end<=begin){return vec3f(0.);}
    var trans=1.;
    if(begin>10.){
        var depth=0.;
        for(var i=0u;i<8u;i++){
            let m=mediumAt(ray.origin+ray.dir*(begin*(f32(i)+.5)*.125));
            depth+=dot(m,vec3f(1.));
        }
        trans=exp(-depth*begin*.125);
    }
    let stepSize=(end-begin)/f32(FLASH_STEPS);
    var light=vec3f(0.);
    for(var j=0u;j<FLASH_STEPS;j++){
        if(trans<.002){break;}
        let p=ray.origin+ray.dir*(begin+(f32(j)+.5)*stepSize);
        let medium=mediumAt(p);
        let stepT=exp(-dot(medium,vec3f(1.))*stepSize);
        let uv=(p-low)/(high-low);
        let edge=smoothstep(0.,.095,min(min(min(uv.x,uv.y),uv.z),min(min(1.-uv.x,1.-uv.y),1.-uv.z)));
        if(stepT<1.){
            light+=trans*(1.-stepT)*edge*sampleFlashSource(p,ray.dir,medium,uv);
        }
        trans*=stepT;
    }
    return light*film.radiometry.x;
}
@fragment fn flashVolume(@builtin(position) frag:vec4f)->@location(0) vec4f{
    let pixel=min(floor(frag.xy*FLASH_STRIDE)+.5,film.film.xy-.5);
    return vec4f(integrateFlash(pixel),flashGuide(vec2i(pixel)));
}
@fragment fn flashReference(@builtin(position) frag:vec4f)->@location(0) vec4f{
    return vec4f(integrateFlash(frag.xy),0.);
}
@fragment fn flashUpsample(@builtin(position) frag:vec4f)->@location(0) vec4f{
    let dims=vec2i(textureDimensions(reducedFlash));
    let p=(frag.xy-.5)/FLASH_STRIDE-.5;
    let base=vec2i(floor(p));let f=fract(p);let guide=flashGuide(vec2i(frag.xy));
    if(guide==-64.){return vec4f(0.);}
    var light=vec3f(0.);var total=0.;
    for(var y=0;y<2;y++){for(var x=0;x<2;x++){
        let tap=textureLoad(reducedFlash,clamp(base+vec2i(x,y),vec2i(0),dims-1),0);
        let delta=abs(tap.a-guide);
        // A shorter opaque integration cannot leak emission from behind the receiving surface.
        let compatible=(tap.a<0.)==(guide<0.) && (guide>=0. || tap.a<=guide || delta<.15);
        let bilateral=select(0.,1./(1.+24.*delta*delta), compatible && tap.a!= -64.);
        let w=select(1.-f.x,f.x,x!=0)*select(1.-f.y,f.y,y!=0)*bilateral;
        total+=w;light+=w*tap.rgb;
    }}
    if(total>1e-5){return vec4f(light/total,0.);}
    // At subpixel silhouettes all four bilinear weights may vanish. Use the nearest
    // compatible shorter ray; a farther sky tap must never shine through foreground geometry.
    var best=1e8;var edgeLight=vec3f(0.);
    for(var y=-1;y<=2;y++){for(var x=-1;x<=2;x++){
        let offset=vec2i(x,y);
        let tap=textureLoad(reducedFlash,clamp(base+offset,vec2i(0),dims-1),0);
        if(tap.a==-64. || (guide<0. && (tap.a>=0. || tap.a>guide+.15))){continue;}
        let d=vec2f(offset)-f;
        let cost=dot(d,d)+min(abs(tap.a-guide),16.);
        if(cost<best){best=cost;edgeLight=tap.rgb;}
    }}
    return vec4f(edgeLight,0.);
}
